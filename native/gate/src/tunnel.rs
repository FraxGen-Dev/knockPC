//! The way in from outside: a Cloudflare quick tunnel, a random https address that leads to the gate for as long as it runs.
use crate::{os, App};
use serde_json::json;
use std::{io::{BufRead, BufReader}, process::Child, sync::{atomic::{AtomicBool, Ordering::SeqCst}, Arc, Mutex}, time::Duration};

pub struct Tunnel { child: Arc<Mutex<Option<Child>>>, over: Arc<AtomicBool> }
impl Tunnel { pub fn stop(self) { self.over.store(true, SeqCst); if let Some(mut c) = self.child.lock().unwrap().take() { let _ = c.kill(); let _ = c.wait(); } } }
pub fn ready() -> bool { os::cloudflared().is_some() }

fn address(line: &str) -> Option<String> {
    line.match_indices("https://").find_map(|(i, _)| {
        let url: String = line[i..].chars().take_while(|c| !c.is_whitespace() && !"|\"'<>".contains(*c)).collect();
        let name = url.strip_prefix("https://")?.strip_suffix(".trycloudflare.com")?;
        (name != "api" && !name.is_empty() && name.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')).then_some(url)
    })
}
pub fn open(app: Arc<App>, target: String) -> Tunnel {
    let (child, over) = (Arc::new(Mutex::new(None)), Arc::new(AtomicBool::new(false)));
    let (c, o) = (child.clone(), over.clone());
    crate::small(move || {
        // The problem is told only if this is still the tunnel in use.
        let end = |code: &str, text: String| { if o.swap(true, SeqCst) { return; } let why = json!({ "code": code, "text": text }); app.close_tunnel(); app.state().problem = why.clone(); app.log("tunnel.bad", why); };
        let mut made = match os::spawn_tunnel(&target, &app.dir) { Ok(m) => m, Err(e) if e.kind() == std::io::ErrorKind::NotFound => return end("missing", String::new()), Err(e) => return end("stopped", e.to_string()) };
        let Some(said) = made.stderr.take() else { return end("stopped", String::new()) };
        *c.lock().unwrap() = Some(made);
        if o.load(SeqCst) { if let Some(mut m) = c.lock().unwrap().take() { let _ = m.kill(); } return; }
        let found = Arc::new(AtomicBool::new(false));
        crate::small({ let (f, c, slow) = (found.clone(), c.clone(), Arc::downgrade(&o)); move || { for _ in 0..600 { std::thread::sleep(Duration::from_millis(100)); if f.load(SeqCst) || slow.upgrade().is_none_or(|o| o.load(SeqCst)) { return; } } if let Some(m) = c.lock().unwrap().as_mut() { let _ = m.kill(); } } });
        let mut why = String::new();
        for line in BufReader::with_capacity(1024, said).lines().map_while(Result::ok) {
            if !found.load(SeqCst) { if let Some(url) = address(&line) { found.store(true, SeqCst); let mut s = app.state(); if !o.load(SeqCst) { s.public = Some(url); drop(s); app.log("open", json!({})); } } }
            if [" ERR ", "error", "failed"].iter().any(|w| line.contains(w)) { why = line.split_once("Z ").map_or(&line[..], |x| x.1).trim().chars().take(200).collect(); }
        }
        if found.load(SeqCst) || !why.is_empty() { end("stopped", why) } else { end("slow", String::new()) }
    });
    Tunnel { child, over }
}
#[cfg(test)]
#[test]
fn addresses() {
    assert_eq!(address("INF |  https://a-b-1.trycloudflare.com   |").as_deref(), Some("https://a-b-1.trycloudflare.com"));
    for no in ["https://api.trycloudflare.com/tunnel", "https://api.trycloudflare.com", "https://x.trycloudflare.com.evil.example", "https://evil.example/?https://.trycloudflare.com"] { assert_eq!(address(no), None, "{no}"); }
}
