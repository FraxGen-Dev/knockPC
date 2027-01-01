//! The way in from outside: a Cloudflare quick tunnel, a random https address that leads to the gate for as long as it runs.
//! Made by this program itself. If that fails before there is an address and cloudflared happens to be installed, it is tried instead.
use crate::{os, App};
use knock_tunnel::Event;
use serde_json::json;
use std::{io::{BufRead, BufReader}, net::SocketAddr, process::Child, sync::{atomic::{AtomicBool, Ordering::SeqCst}, Arc, Mutex}, time::Duration};

#[derive(Clone, Default)]
pub struct Tunnel { own: Arc<Mutex<Option<knock_tunnel::Tunnel>>>, child: Arc<Mutex<Option<Child>>>, over: Arc<AtomicBool> }
impl Tunnel {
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
    let me = all.clone();
    crate::small(move || {
        let (t, a, named) = (me.clone(), app.clone(), AtomicBool::new(false));
        let made = knock_tunnel::open(at, move |event| {
            if t.over.load(SeqCst) { return; }
            match event {
                Event::Url(url) => { named.store(true, SeqCst); found(&a, &t.over, url); }
                Event::Lost => a.state().unreachable = true,
                Event::Back => a.state().unreachable = false,
                Event::Ended { .. } if !named.load(SeqCst) && os::cloudflared().is_some() => other(a.clone(), format!("http://{at}"), t.child.clone(), t.over.clone()),
                // On another thread: closing waits for this one.
                Event::Ended { code, text } => { let (a, o) = (a.clone(), t.over.clone()); crate::small(move || end(&a, &o, code, text)); }
            }
        });
        *me.own.lock().unwrap() = Some(made);
        if me.over.load(SeqCst) { let own = me.own.lock().unwrap().take(); drop(own); }
    });
    all
}
fn found(app: &App, over: &AtomicBool, url: String) {
    let mut s = app.state();
    if !over.load(SeqCst) { s.public = Some(url); drop(s); app.log("open", json!({})); }
}
/// The problem is told only if this is still the tunnel in use.
fn end(app: &App, over: &AtomicBool, code: &str, text: String) {
    if over.swap(true, SeqCst) { return; }
    let why = json!({ "code": code, "text": text });
    app.close_tunnel();
    app.state().problem = why.clone();
    app.log("tunnel.bad", why);
}
/// The same through cloudflared.
fn other(app: Arc<App>, target: String, c: Arc<Mutex<Option<Child>>>, o: Arc<AtomicBool>) {
    crate::small(move || {
        let end = |code: &str, text: String| end(&app, &o, code, text);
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
fn addresses() {
    assert_eq!(address("INF |  https://a-b-1.trycloudflare.com   |").as_deref(), Some("https://a-b-1.trycloudflare.com"));
    for no in ["https://api.trycloudflare.com/tunnel", "https://api.trycloudflare.com", "https://x.trycloudflare.com.evil.example", "https://evil.example/?https://.trycloudflare.com"] { assert_eq!(address(no), None, "{no}"); }
}
