//! The way in from outside: a Cloudflare quick tunnel, a random https address that leads to the gate for as long as it runs.
//! Made by this program itself. If that fails before there is an address and cloudflared happens to be installed, it is tried instead.
use crate::{os, App};
use knock_tunnel::{Event, Grant};
use serde_json::json;
use std::{io::{BufRead, BufReader}, net::SocketAddr, process::Child, sync::{atomic::{AtomicBool, Ordering::SeqCst}, Arc, Mutex}, time::Duration};

#[derive(Clone, Default)]
pub struct Tunnel { own: Arc<Mutex<Option<knock_tunnel::Tunnel>>>, child: Arc<Mutex<Option<Child>>>, over: Arc<AtomicBool>, again: Arc<AtomicBool> } // again: made by itself after one that worked was lost
impl Tunnel {
    /// Lets go of the address without ending it, and gives what is needed to go on with it. None when it cannot be passed on.
    pub fn leave(self) -> Option<Grant> {
        self.over.store(true, SeqCst);
        let own = self.own.lock().unwrap().take();
        let grant = own.as_ref().and_then(|o| o.grant());
        if let Some(o) = own { o.leave(); }
        if let Some(mut c) = self.child.lock().unwrap().take() { let _ = c.kill(); let _ = c.wait(); }
        grant
    }
    pub fn grant(&self) -> Option<Grant> { self.own.lock().unwrap().as_ref().and_then(|o| o.grant()) }
    pub fn stop(self) {
        self.over.store(true, SeqCst);
        // Taken out first: stopping waits for the tunnel's thread, which may be in the middle of telling us something.
        let own = self.own.lock().unwrap().take();
        drop(own);
        if let Some(mut c) = self.child.lock().unwrap().take() { let _ = c.kill(); let _ = c.wait(); }
    }
}

fn address(line: &str) -> Option<String> {
    line.match_indices("https://").find_map(|(i, _)| {
        let url: String = line[i..].chars().take_while(|c| !c.is_whitespace() && !"|\"'<>".contains(*c)).collect();
        let name = url.strip_prefix("https://")?.strip_suffix(".trycloudflare.com")?;
        (name != "api" && !name.is_empty() && name.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')).then_some(url)
    })
}
/// Returns at once; called with the state locked, so everything happens on another thread.
pub fn open(app: Arc<App>, at: SocketAddr) -> Tunnel {
    let all = Tunnel::default();
    #[cfg(feature = "testing")]
    if let Some(u) = std::env::var("KNOCKPC_TEST_PUBLIC").ok() { crate::small(move || app.state().public = Some(u)); return all; }
    begin(app, at, all.clone(), Duration::ZERO, None);
    all
}
/// Goes on with an address another KnockPC had. If Cloudflare no longer knows it, a new one is made, as after a long sleep.
pub fn resume(app: Arc<App>, at: SocketAddr, grant: Grant) -> Tunnel {
    let all = Tunnel::default();
    begin(app, at, all.clone(), Duration::ZERO, Some(grant));
    all
}
fn begin(app: Arc<App>, at: SocketAddr, me: Tunnel, pause: Duration, had: Option<Grant>) {
    crate::small(move || {
        std::thread::sleep(pause);
        if me.over.load(SeqCst) { return; } // turned off in the meantime
        let (t, a, named) = (me.clone(), app.clone(), AtomicBool::new(had.is_some()));
        let tell = move |event| {
            if t.over.load(SeqCst) { return; }
            match event {
                Event::Url(url) => { named.store(true, SeqCst); found(&a, &t.over, url); }
                Event::Lost => a.state().unreachable = true,
                Event::Back => a.state().unreachable = false,
                Event::Ended { .. } if !named.load(SeqCst) && os::cloudflared().is_some() => other(a.clone(), format!("http://{at}"), t.clone()),
                // On another thread: closing waits for this one.
                Event::Ended { code, text } => { let (a, t) = (a.clone(), t.clone()); crate::small(move || end(&a, &t, code, text)); }
            }
        };
        let made = match had { Some(g) => knock_tunnel::resume(at, g, tell), None => knock_tunnel::open(at, tell) };
        *me.own.lock().unwrap() = Some(made);
        if me.over.load(SeqCst) { let own = me.own.lock().unwrap().take(); drop(own); }
    });
}
fn found(app: &App, over: &AtomicBool, url: String) {
    let mut s = app.state();
    if !over.load(SeqCst) { s.public = Some(url); drop(s); app.log("open", json!({})); }
}
/// What to tell about one that never had an address: Cloudflare gave none just now, or it was not reached at all.
fn unopened(code: &str, text: &str) -> &'static str {
    if code == "missing" { return "missing"; }
    if ["service answered", "429", "1015", "uickTunnel", "uick Tunnel"].iter().any(|w| text.contains(w)) { "busy" } else { "slow" }
}
/// The problem is told only if this is still the tunnel in use. After a long sleep or outage Cloudflare no longer knows
/// the old address. Remote access was left on, so it goes on with a new one until it is turned off or its time is up.
fn end(app: &Arc<App>, t: &Tunnel, code: &str, text: String) {
    if t.over.swap(true, SeqCst) { return; }
    let why = json!({ "code": code, "text": &text });
    let mut s = app.state();
    if !s.tunnel.as_ref().is_some_and(|now| Arc::ptr_eq(&now.over, &t.over)) { return; } // turned off this very moment
    let (worked, again) = (s.public.is_some(), t.again.load(SeqCst));
    let Some(at) = (worked || again).then(|| s.at.parse().ok()).flatten() else {
        drop(s);
        app.close_tunnel();
        let why = json!({ "code": unopened(code, &text), "text": text });
        app.state().problem = why.clone();
        return app.log("tunnel.bad.start", why);
    };
    let next = Tunnel::default();
    next.again.store(true, SeqCst);
    let old = s.tunnel.replace(next.clone());
    (s.public, s.unreachable) = (None, false);
    s.sessions.end_where(|_, _| true); // they belong to the old address
    drop(s);
    if worked { app.log("tunnel.bad", why); }
    if let Some(o) = old { o.stop(); }
    begin(app.clone(), at, next, if worked { Duration::ZERO } else { Duration::from_secs(60) }, None);
}
/// The same through cloudflared.
fn other(app: Arc<App>, target: String, t: Tunnel) {
    crate::small(move || {
        let (c, o) = (t.child.clone(), t.over.clone());
        let end = |code: &str, text: String| end(&app, &t, code, text);
        let mut made = match os::spawn_tunnel(&target, &app.dir) { Ok(m) => m, Err(e) if e.kind() == std::io::ErrorKind::NotFound => return end("missing", String::new()), Err(e) => return end("stopped", e.to_string()) };
        let Some(said) = made.stderr.take() else { return end("stopped", String::new()) };
        *c.lock().unwrap() = Some(made);
        if o.load(SeqCst) { if let Some(mut m) = c.lock().unwrap().take() { let _ = m.kill(); } return; }
        let named = Arc::new(AtomicBool::new(false));
        crate::small({ let (f, c, slow) = (named.clone(), c.clone(), Arc::downgrade(&o)); move || { for _ in 0..600 { std::thread::sleep(Duration::from_millis(100)); if f.load(SeqCst) || slow.upgrade().is_none_or(|o| o.load(SeqCst)) { return; } } if let Some(m) = c.lock().unwrap().as_mut() { let _ = m.kill(); } } });
        let mut why = String::new();
        for line in BufReader::with_capacity(1024, said).lines().map_while(Result::ok) {
            if !named.load(SeqCst) { if let Some(url) = address(&line) { named.store(true, SeqCst); found(&app, &o, url); } }
            if [" ERR ", "error", "failed"].iter().any(|w| line.contains(w)) { why = line.split_once("Z ").map_or(&line[..], |x| x.1).trim().chars().take(200).collect(); }
        }
        if named.load(SeqCst) || !why.is_empty() { end("stopped", why) } else { end("slow", String::new()) }
    });
}
#[cfg(test)]
#[test]
fn reasons() {
    for (code, text, told) in [("stopped", "the tunnel service answered 429", "busy"), ("stopped", "Error unmarshaling QuickTunnel response: error code: 1015", "busy"), ("stopped", "api.trycloudflare.com: name not found", "slow"), ("slow", "", "slow"), ("missing", "", "missing")] { assert_eq!(unopened(code, text), told, "{text}"); }
}
#[cfg(test)]
#[test]
fn addresses() {
    assert_eq!(address("INF |  https://a-b-1.trycloudflare.com   |").as_deref(), Some("https://a-b-1.trycloudflare.com"));
    for no in ["https://api.trycloudflare.com/tunnel", "https://api.trycloudflare.com", "https://x.trycloudflare.com.evil.example", "https://evil.example/?https://.trycloudflare.com"] { assert_eq!(address(no), None, "{no}"); }
}
