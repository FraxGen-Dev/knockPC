//! A newer KnockPC started next to this one takes over its address and its sign-ins, so an update does not cut anyone off.
//! Everything passes over this PC's own loopback, to whoever can read the owner's folder; nothing secret is written to disk.
//! The old one waits until the new one answers. If the new one does not come up, the old one goes on as before.
use crate::{auth, now, running, store, tunnel, App, Fail, State};
use serde_json::{json, Map, Value};
use std::{fs, io::{Read, Write}, net::TcpStream, path::Path, sync::{atomic::Ordering::SeqCst, Arc}, time::{Duration, Instant}};

pub fn version() -> String {
    if cfg!(feature = "testing") { if let Ok(v) = std::env::var("KNOCKPC_TEST_VERSION") { return v; } }
    env!("CARGO_PKG_VERSION").into()
}
fn newer(a: &str, b: &str) -> bool { let n = |v: &str| v.split('.').map(|p| p.parse::<u32>().ok()).collect::<Option<Vec<_>>>(); matches!((n(a), n(b)), (Some(a), Some(b)) if a > b) }

// --- the new one ---
/// What the running one hands over, if it is older and knows how. It starts to leave the moment it has answered.
pub fn ask(dir: &Path) -> Option<Value> {
    let url = store::read(&dir.join("running.json"))?["url"].as_str()?.to_string();
    let (host, key) = url.strip_prefix("http://")?.split_once("/#")?;
    // Only a program that can read this folder knows the word, so nobody else can answer in its place.
    let (word, note) = (auth::hex(&auth::random::<24>()), dir.join("handover.json"));
    store::write(&note, &json!({ "word": word }).to_string()).ok()?;
    let got = (|| {
        let mut s = TcpStream::connect_timeout(&host.parse().ok()?, Duration::from_secs(1)).ok()?;
        s.set_read_timeout(Some(Duration::from_secs(15))).ok()?;
        let body = json!({ "version": version() }).to_string();
        write!(s, "POST /do/handover HTTP/1.1\r\nHost: {host}\r\nOrigin: http://{host}\r\nX-Key: {key}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).ok()?;
        let (mut all, mut piece) = (vec![], [0; 4096]);
        loop {
            // The other side may keep the line open, so the end is where its length says.
            if let Some(at) = all.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = std::str::from_utf8(&all[..at]).ok()?;
                if !head.starts_with("HTTP/1.1 200") { return None; }
                let n: usize = head.lines().find_map(|l| l.strip_prefix("Content-Length: "))?.trim().parse().ok()?;
                if n > 1 << 20 { return None; }
                if all.len() >= at + 4 + n { return serde_json::from_slice::<Value>(&all[at + 4..at + 4 + n]).ok(); }
            }
            match s.read(&mut piece) { Ok(n) if n > 0 => all.extend_from_slice(&piece[..n]), _ => return None }
        }
    })();
    let _ = fs::remove_file(note);
    got.filter(|v| v["word"] == word.as_str())
}
fn grant(v: &Value) -> Option<knock_tunnel::Grant> {
    let bytes = |v: &Value| v.as_array()?.iter().map(|b| b.as_u64()?.try_into().ok()).collect::<Option<Vec<u8>>>();
    Some(knock_tunnel::Grant { id: bytes(&v["id"])?.try_into().ok()?, account: v["account"].as_str()?.into(), secret: bytes(&v["secret"])?, hostname: v["hostname"].as_str()?.into() })
}
pub fn take_up(app: &Arc<App>, v: &Value) {
    let mut s = app.state();
    s.limiter = auth::Limiter::unpack(&v["limiter"]);
    s.root_limiter = auth::Limiter::unpack(&v["rootLimiter"]);
    s.known = auth::Known::unpack(&v["known"]);
    s.steps = v["steps"].as_object().into_iter().flatten().filter_map(|(k, n)| Some((k.clone(), n.as_i64()?))).collect();
    if v["on"] == true {
        (s.closes_at, s.close_soon) = (v["closesAt"].as_i64(), v["closeSoon"].as_i64());
        match (grant(&v["grant"]), s.at.parse()) {
            (Some(g), Ok(at)) => { s.sessions.unpack(&v["sessions"]); go_on(app, &mut s, at, g); }
            (None, Ok(at)) => s.tunnel = Some(tunnel::open(app.clone(), at)), // made by cloudflared, or not there yet: a new address
            _ => {}
        }
    }
    drop(s);
    app.log("update", json!({ "version": version() }));
}
fn go_on(app: &Arc<App>, s: &mut State, at: std::net::SocketAddr, g: knock_tunnel::Grant) {
    (s.public, s.unreachable) = (Some(format!("https://{}", g.hostname)), true); // until the first sign of life
    s.tunnel = Some(tunnel::resume(app.clone(), at, g));
}

// --- the old one ---
pub fn give(app: &Arc<App>, form: &Value) -> Result<Value, Fail> {
    if !newer(form["version"].as_str().unwrap_or(""), &version()) { return Err(Fail::Bad); }
    let word = store::read(&app.dir.join("handover.json")).and_then(|v| v["word"].as_str().map(String::from)).ok_or(Fail::Bad)?;
    if app.leaving.swap(true, SeqCst) { return Err(Fail::Bad); }
    let s = app.state();
    let g = s.tunnel.as_ref().and_then(|t| t.grant());
    let all = json!({
        "word": word, "on": s.tunnel.is_some(), "closesAt": s.closes_at, "closeSoon": s.close_soon,
        "grant": g.map(|g| json!({ "id": g.id, "account": g.account, "secret": g.secret, "hostname": g.hostname })),
        "sessions": s.sessions.pack(), "known": s.known.pack(), "limiter": s.limiter.pack(), "rootLimiter": s.root_limiter.pack(),
        "steps": s.steps.iter().map(|(k, n)| (k.clone(), json!(n))).collect::<Map<_, _>>(),
    });
    drop(s);
    let app = app.clone();
    crate::small(move || { std::thread::sleep(Duration::from_millis(150)); leave(&app) }).ok_or(Fail::Server)?;
    Ok(all)
}
fn leave(app: &Arc<App>) {
    let (open, was_on, until) = { let mut s = app.state(); let t = s.tunnel.take(); let on = t.is_some(); (t, on, (s.closes_at.take(), s.close_soon.take())) };
    let g = open.and_then(|t| t.leave());
    #[cfg(feature = "testing")]
    if let Some(ms) = std::env::var("KNOCKPC_TEST_SLOW").ok().and_then(|v| v.parse().ok()) { std::thread::sleep(Duration::from_millis(ms)); } // a busy PC
    *app.lock.lock().unwrap() = None; // the new one waits for this
    let start = Instant::now();
    loop {
        std::thread::sleep(Duration::from_millis(200));
        if running(&app.dir).is_some_and(|u| u != app.url) { app.end() }
        // The new one holds the lock for as long as it lives.
        if start.elapsed() < Duration::from_secs(4) { continue; }
        let Ok(f) = fs::File::create(app.dir.join("lock")) else { continue };
        if f.try_lock().is_ok() { *app.lock.lock().unwrap() = Some(f); break; }
    }
    // It did not come up: back to work, at the same address.
    let _ = app.say_where();
    let mut s = app.state();
    if was_on {
        (s.closes_at, s.close_soon) = until;
        if let Ok(at) = s.at.parse() { match g { Some(g) => go_on(app, &mut s, at, g), None => { s.public = None; s.tunnel = Some(tunnel::open(app.clone(), at)); } } }
    }
    drop(s);
    app.leaving.store(false, SeqCst);
    app.log("update.bad", json!({ "at": now() }));
}

#[cfg(test)]
#[test]
fn versions() {
    assert!(newer("3.0.10", "3.0.9") && newer("3.1.0", "3.0.9"));
    for (a, b) in [("3.0.2", "3.0.2"), ("3.0.1", "3.0.2"), ("", "3.0.2"), ("x", "3.0.2")] { assert!(!newer(a, b), "{a} {b}"); }
}
#[cfg(test)]
#[test]
fn carried_over() {
    let mut a = auth::Sessions::new(60_000);
    let t = a.create("Kim".into(), "iPhone".into(), "1.2.3.4".into());
    let packed = a.pack();
    assert!(!packed.to_string().contains(&t)); // never the token itself
    let mut b = auth::Sessions::new(60_000);
    b.unpack(&packed);
    assert!(b.find(Some(&t), false).is_some() && b.find(Some("other"), false).is_none());
    b.unpack(&json!([["short", "x", "x", "x", 1, 1, 1], 5, null]));
    assert!(b.list().is_empty());
    let (mut l, now) = (auth::Limiter::default(), now());
    for _ in 0..5 { l.fail(now); }
    assert!(auth::Limiter::unpack(&l.pack()).wait(now) > 0);
    let mut k = auth::Known::default();
    let d = k.add();
    assert!(auth::Known::unpack(&k.pack()).limiter(Some(&d)).is_some());
}
