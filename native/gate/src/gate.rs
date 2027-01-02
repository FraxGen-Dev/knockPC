//! The only server the tunnel reaches. Before sign-in it answers with the sign-in page and nothing else.
use crate::{auth, http::*, now, store, App, Fail};
use serde_json::{json, Value};
use std::{io::{self, BufRead, Read, Write}, net::{TcpListener, TcpStream}, sync::{atomic::Ordering::SeqCst, Arc, OnceLock}, time::{Duration, Instant}};

include!(concat!(env!("OUT_DIR"), "/files.rs")); // FILES: (name, type, plain, brotli)

const JSON: &str = "application/json";

/// The only page a blocked device gets, in its own language. It brings its looks along, since nothing else is served to it.
fn shut_out(c: &mut Conn, req: &Request) -> io::Result<()> {
    let asked = req.head("accept-language").unwrap_or("").to_ascii_lowercase();
    let lang = asked.split(',').find_map(|l| store::LANGS.iter().find(|k| l.trim().starts_with(**k))).unwrap_or(&"en");
    let page = FILES.iter().find(|f| f.0 == "blocked.html").map_or(String::new(), |f| String::from_utf8_lossy(f.2).replacen("<html lang=\"en\">", &format!("<html lang=\"{lang}\">"), 1));
    c.reply(403, "text/html; charset=utf-8", "Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'\r\n", page.as_bytes(), false).and(Err(io::ErrorKind::ConnectionAborted.into()))
}

/// What anyone may fetch: the look and the words.
pub fn public(path: &str) -> Option<&'static str> {
    Some(match path { "/style" => "style.css", "/i18n" => "i18n.js", "/words/ko" => "words/ko.js", "/words/en" => "words/en.js", "/words/ja" => "words/ja.js", "/words/zh" => "words/zh.js", "/words/ru" => "words/ru.js",
        "/font/latin" => "font/latin.woff2", "/font/cyrillic" => "font/cyrillic.woff2", "/font/ko" => "font/ko.woff2", "/font/ko-more" => "font/ko-more.woff2", "/font/ja" => "font/ja.woff2", "/font/zh" => "font/zh.woff2", _ => return None })
}
/// Names come from the fixed lists here, never from the request.
pub fn file(c: &mut Conn, req: &Request, name: &str) -> io::Result<()> {
    let Some((_, kind, plain, packed)) = FILES.iter().find(|f| f.0 == name) else { return c.reply(404, "text/plain", "", b"", true) };
    let br = !packed.is_empty() && (plain.is_empty() || req.head("accept-encoding").is_some_and(|v| v.split(',').any(|e| e.trim() == "br")));
    let extra = match (br, name) { (true, "engine") => "Content-Encoding: br\r\nCache-Control: private, max-age=604800\r\n", (true, _) => "Content-Encoding: br\r\nVary: Accept-Encoding\r\n", _ if name.starts_with("font/") => "Cache-Control: private, max-age=604800\r\n", _ => "" };
    c.reply(200, kind, extra, if br { packed } else { plain }, true)
}
pub fn parse(body: &[u8]) -> Result<Value, Fail> { serde_json::from_slice::<Value>(body).ok().filter(|v| v.is_object() || v.is_array()).ok_or(Fail::Bad) }

/// "iPhone · Safari" from a browser's own description. Only words from here, so nothing sent by a stranger reaches the log.
pub fn device_name(agent: &str) -> String {
    let pick = |list: &[(&str, &'static str)]| list.iter().find(|(p, _)| agent.contains(p)).map(|(_, n)| *n);
    let what = pick(&[("iPhone", "iPhone"), ("iPad", "iPad"), ("Android", "Android"), ("Windows", "Windows"), ("Mac OS X", "Mac"), ("Linux", "Linux")]).unwrap_or("?");
    match pick(&[("Edg", "Edge"), ("SamsungBrowser", "Samsung Internet"), ("Whale", "Whale"), ("YaBrowser", "Yandex"), ("Firefox", "Firefox"), ("FxiOS", "Firefox"), ("Chrome", "Chrome"), ("CriOS", "Chrome"), ("Safari", "Safari")]) { Some(h) => format!("{what} · {h}"), None => what.into() }
}

/// The word a page has put in its title for a moment, so that the PC can tell whether it is looking at itself.
fn mark(l: &[u8]) -> Option<String> { let w = l.strip_prefix(b"i ")?; (w.len() == 12 && w.iter().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(c))).then(|| String::from_utf8_lossy(w).into_owned()) }

/// The commands a page may send to the helper. See docs/platform.md.
pub fn is_command(l: &[u8]) -> bool {
    let num = |b: &[u8], max: usize| (1..=max).contains(&b.len()) && b.iter().all(u8::is_ascii_digit);
    let pair = |b: &[u8], a: usize, c: usize| b.iter().position(|x| *x == b' ').is_some_and(|i| num(&b[..i], a) && num(&b[i + 1..], c));
    match l {
        b"n" | b"s" | b"p" | b"q" | b"d 0" | b"d 2" | b"u 0" | b"u 2" | b"v 19" | b"v 21" | b"v 25" | b"v 28" | b"v 29" | b"v 44" => true,
        [b's', b' ', r @ ..] => num(r, 2),
        [b'a', b' ', r @ ..] => pair(r, 5, 5),
        [b'z', b' ', r @ ..] => pair(r, 3, 3),
        [b'w', b' ', b'0' | b'1', b' ', r @ ..] => num(r.strip_prefix(b"-").unwrap_or(r), 4),
        [b'k', b'd' | b'u', b' ', r @ ..] => num(r, 5),
        [b't' | b'c' | b'k', b' ', r @ ..] => { let pad = r.iter().rev().take_while(|c| **c == b'=').count(); let body = &r[..r.len() - pad]; pad <= 2 && (1..=4000).contains(&body.len()) && body.iter().all(|c| c.is_ascii_alphanumeric() || b"+/".contains(c)) }
        _ => false,
    }
}

pub fn serve(app: Arc<App>, listener: TcpListener) {
    for stream in listener.incoming().flatten() {
        if app.open.fetch_add(1, SeqCst) >= 200 { app.open.fetch_sub(1, SeqCst); continue; }
        let a = app.clone();
        let run = move || { connection(&a, Conn::new(stream)); a.open.fetch_sub(1, SeqCst); };
        if crate::small(run).is_none() { app.open.fetch_sub(1, SeqCst); }
    }
}
fn connection(app: &Arc<App>, mut c: Conn) {
    loop {
        let Ok(mut req) = c.request() else { return };
        if req.head("upgrade").is_some() { return upgrade(app, c, req); }
        if one(app, &mut c, &mut req).is_err() { return; }
        if c.unread(&req) { return; } // a body nobody asked for
    }
}

struct Who { key: String, user: String, root: bool, access: String }
struct Asker<'a> { app: &'a App, req: &'a Request, origin: String }
impl Asker<'_> {
    fn local(&self) -> bool { self.origin.starts_with("http:") } // this PC's own address; Safari refuses Secure cookies there
    fn cookie(&self, name: &str) -> Option<&str> { self.req.head("cookie")?.split(';').filter_map(|c| c.trim().split_once('=')).find(|(n, _)| n.strip_prefix(if self.local() { "" } else { "__Host-" }) == Some(name)).map(|(_, v)| v) }
    fn set(&self, name: &str, value: &str, age: &str) -> String { format!("Set-Cookie: {}{name}={value}; {age}Path=/; {}HttpOnly; SameSite=Strict\r\n", if self.local() { "" } else { "__Host-" }, if self.local() { "" } else { "Secure; " }) }
    fn same_origin(&self) -> bool { self.req.head("origin") == Some(&self.origin) }
    /// Rights are looked up each time, so a change counts at once.
    fn who(&self, touch: bool) -> Option<Who> {
        let mut s = self.app.state();
        let key = s.sessions.find(self.cookie("knockpc"), touch)?;
        let user = s.sessions.get(&key)?.user.clone();
        let (root, access) = s.users.find(&user).map_or((false, String::new()), |u| (u["role"] == "root", u["access"].as_str().unwrap_or("").into()));
        Some(Who { key, user, root, access })
    }
    /// Shut out after too many wrong tries. Only what comes through the tunnel; someone signed in, or a device that was, goes on even from the same Wi-Fi.
    fn blocked(&self) -> bool {
        let Some(from) = self.req.head("cf-connecting-ip") else { return false };
        let mut s = self.app.state();
        s.blocked.has(&store::Blocked::place(from)) && s.known.limiter(self.cookie("known")).is_none() && s.sessions.find(self.cookie("knockpc"), false).is_none()
    }
    fn from(&self, c: &TcpStream) -> String {
        let seen = self.req.head("cf-connecting-ip").map(String::from).or_else(|| c.peer_addr().ok().map(|a| a.ip().to_string())).unwrap_or_default();
        seen.chars().filter(|c| c.is_ascii_alphanumeric() || "_.:".contains(*c)).take(45).collect()
    }
}
fn asker<'a>(app: &'a App, req: &'a Request) -> Option<Asker<'a>> { let origin = app.state().origin(req.head("host")?)?; Some(Asker { app, req, origin }) }

fn one(app: &Arc<App>, c: &mut Conn, req: &mut Request) -> io::Result<()> {
    let none = |c: &mut Conn| c.reply(404, JSON, "", br#"{"error":"none"}"#, false).and(Err(io::ErrorKind::ConnectionAborted.into()));
    let blank = |c: &mut Conn, status| c.reply(status, "text/plain", "", b"", true);
    let yes = |c: &mut Conn| c.reply(200, JSON, "", br#"{"ok":true}"#, true);
    let Some(a) = asker(app, req) else { return blank(c, 404).and(Err(io::ErrorKind::ConnectionAborted.into())) };
    let path = req.path().to_string();
    // Cloudflare puts "Allow: /" for everyone in front of this; the longer rule wins over it.
    if path == "/robots.txt" { return c.reply(200, "text/plain", "", b"User-agent: *\nDisallow: /\nDisallow: /*\n", false).and(Err(io::ErrorKind::ConnectionAborted.into())); }
    if a.blocked() { return shut_out(c, req); }
    if req.method == "POST" {
        if !a.same_origin() { return c.reply(403, JSON, "", br#"{"error":"origin"}"#, false).and(Err(io::ErrorKind::ConnectionAborted.into())); }
        if path == "/login" {
            if app.waiting.fetch_add(1, SeqCst) >= 5 { app.waiting.fetch_sub(1, SeqCst); return c.reply(429, JSON, "", br#"{"error":"busy"}"#, false); } // before reading, so slow senders count too
            let (known, from, device) = (a.cookie("known").map(String::from), a.from(&c.stream), device_name(req.head("user-agent").unwrap_or("")));
            let (origin, outside) = (a.origin.clone(), req.head("cf-connecting-ip").is_some());
            let done = c.body(req, 4096).map(|b| parse(&b).map(|form| login(app, &form, known.as_deref(), from, device, outside)));
            app.waiting.fetch_sub(1, SeqCst);
            return match done {
                Err(e) => { let _ = c.reply(400, JSON, "", br#"{"error":"bad"}"#, false); Err(e) }
                Ok(Err(_)) => c.reply(400, JSON, "", br#"{"error":"bad"}"#, true),
                Ok(Ok(Err((status, v)))) => c.reply(status, JSON, "", v.to_string().as_bytes(), true),
                Ok(Ok(Ok((token, device)))) => {
                    let a = Asker { app, req, origin };
                    let set = a.set("knockpc", &token, "") + &device.map_or(String::new(), |d| a.set("known", &d, "Max-Age=2592000; "));
                    c.reply(200, JSON, &set, br#"{"ok":true}"#, true)
                }
            };
        }
        let Some(me) = a.who(path != "/admin/status") else { return none(c) }; // the page's own refreshing does not keep root signed in
        let from = a.from(&c.stream);
        let max = if path == "/prefs" { 64 << 10 } else { 4096 };
        let answer = |c: &mut Conn, r: Result<Option<Value>, Fail>| match r {
            Ok(Some(v)) => c.reply(200, JSON, "", v.to_string().as_bytes(), true),
            Ok(None) => c.reply(404, JSON, "", br#"{"error":"none"}"#, true),
            Err(e) => c.reply(400, JSON, "", json!({ "error": if let Fail::Told(t) = e { t } else { "bad" } }).to_string().as_bytes(), true),
        };
        if let Some(action) = path.strip_prefix("/admin/") {
            if !me.root { return none(c); }
            let form = parse(&c.body(req, max)?);
            return answer(c, form.and_then(|f| crate::admin::act(app, &me.key, action, &f)));
        }
        match path.as_str() {
            "/prefs" => { let form = parse(&c.body(req, max)?); answer(c, form.and_then(|f| app.state().prefs.set(&me.user, &f)).map(|_| Some(json!({ "ok": true })))) }
            "/send" | "/sent" | "/clip" | "/folder" if crate::os::SHARES && me.access == "control" => crate::share::post(app, c, req, &me.key, &me.user, from),
            p if p.starts_with("/send/") && crate::os::SHARES && me.access == "control" => crate::share::post(app, c, req, &me.key, &me.user, from),
            "/left" => { c.body(req, max)?; if let Some(s) = app.state().sessions.get(&me.key) { s.left = Some(now()); } yes(c) } // the page was closed or gone back from; the sign-in waits its 15 minutes
            "/active" => { c.body(req, max)?; if let Some(s) = app.state().sessions.get(&me.key) { s.active = now(); } yes(c) }
            "/here" => { let form = parse(&c.body(req, max)?); answer(c, form.map(|f| Some(json!({ "here": mark(format!("i {}", f["word"].as_str().unwrap_or("")).as_bytes()).is_some_and(|w| crate::os::titled(&w)) })))) }
            "/devices/end" => { // one's own, signed in somewhere else
                let form = parse(&c.body(req, max)?);
                let gone = form.map(|f| { let id = f["id"].as_str().unwrap_or("").to_string(); app.state().sessions.end_where(|k, s| k == id && s.user == me.user && k != &me.key[..16]) });
                answer(c, gone.map(|g| { for x in g { app.log("kick", json!({ "user": x.user, "from": x.from })); } Some(json!({ "ok": true })) }))
            }
            "/logout" => { c.body(req, max)?; app.state().sessions.end_where(|k, _| k == &me.key[..16]); app.log("logout", json!({ "user": me.user, "from": from })); yes(c) }
            _ => none(c),
        }
    } else {
        if req.method != "GET" { return blank(c, 405).and(Err(io::ErrorKind::ConnectionAborted.into())); }
        if let Some(name) = public(&path).or((path == "/login-script").then_some("login.js")) { return file(c, req, name); }
        let me = a.who(true);
        if path == "/" { return file(c, req, if me.is_some() { "view.html" } else { "login.html" }); }
        if path == "/admin" && me.is_none() { return file(c, req, "login.html"); } // signed out meanwhile and reloaded
        let Some(me) = me else { return blank(c, 404) };
        let (rdp, control) = (crate::os::REMOTE_DESKTOP, me.access == "control");
        if let Some(p) = path.strip_prefix("/file/").filter(|_| control) { let from = a.from(&c.stream); return crate::share::give(app, c, &me.key, &me.user, from, p); }
        let name = match path.as_str() {
            "/me" => {
                let s = app.state();
                let mut prefs = s.prefs.get(&me.user);
                let shortcuts = prefs.remove("shortcuts").unwrap_or_else(|| store::defaults().into());
                let u = s.users.find(&me.user).cloned().unwrap_or_default();
                let system = [&u["systemUser"], &u["windowsUser"]].iter().find_map(|v| v.as_str()).map(String::from).unwrap_or_else(crate::os::user);
                drop(s);
                let v = json!({ "user": me.user, "role": u["role"], "access": u["access"], "prefs": prefs, "shortcuts": shortcuts, "system": crate::os::NAME, "systemUser": system, "solo": rdp && control, "share": crate::os::SHARES && control });
                return c.reply(200, JSON, "", v.to_string().as_bytes(), true);
            }
            "/devices" => {
                let list: Vec<Value> = app.state().sessions.list().into_iter().filter(|s| s["user"] == me.user && s["id"] != me.key[..16]).collect();
                return c.reply(200, JSON, "", Value::from(list).to_string().as_bytes(), true);
            }
            "/admin" if me.root => "admin.html", "/admin-script" if me.root => "admin.js", "/account" if me.root => "account.js",
            "/view-script" => "view.js", "/share" => "share.js", "/talk" => "talk.js", "/desk-script" => "desk.js", "/keyboard" => "keyboard.js", "/idle" => "idle.js", "/tour" => "tour.js", "/terminal" => "terminal.js", "/xterm" => "xterm.js", "/xterm.css" => "xterm.css", "/layouts" => "layouts.js", "/keys" => "keys.js",
            "/solo" if rdp && control => "desk.html", "/engine" if rdp && control => "engine",
            _ => return blank(c, 404),
        };
        file(c, req, name)
    }
}

/// Who counts the wrong tries: a device that signed in before, its own; strangers share one, and those who try root another, so wrong tries at other names never keep root out.
fn counter<'a>(s: &'a mut crate::State, known: Option<&str>, root: bool) -> &'a mut auth::Limiter {
    let crate::State { known: devices, limiter, root_limiter, .. } = s;
    devices.limiter(known).unwrap_or(if root { root_limiter } else { limiter })
}
type Signed = Result<(String, Option<String>), (u16, Value)>;
fn login(app: &App, form: &Value, known: Option<&str>, from: String, device: String, outside: bool) -> Signed {
    let _one = app.slow.lock().unwrap(); // one at a time: parallel guesses cannot slip past the limit
    let text = |n: &str, max| form[n].as_str().filter(|v| auth::len16(v) <= max).unwrap_or("");
    let (user, from_known) = {
        let mut s = app.state();
        let from_known = s.known.limiter(known).is_some();
        let user = s.users.find(text("user", 64).trim()).cloned();
        let root = user.as_ref().is_some_and(|u| u["role"] == "root");
        let limit = counter(&mut s, known, root).minutes(root);
        if outside && !from_known && s.blocked.has(&store::Blocked::place(&from)) { return Err((403, json!({ "error": "blocked" }))); } // blocked while this one waited its turn
        if limit > 0 { return Err((429, json!({ "error": "locked", "minutes": limit }))); }
        (user, from_known)
    };
    let root = user.as_ref().is_some_and(|u| u["role"] == "root");
    // Always do the slow check, so the reply time does not tell which part was wrong.
    let person = user.clone().unwrap_or_else(|| app.nobody.clone());
    let pass = auth::check_password(text("password", 256), &person["password"]);
    let mut s = app.state();
    let totp = person["totp"].as_str().unwrap_or("");
    let step = auth::match_code(totp, text("code", 16), s.steps.get(totp).copied().unwrap_or(0), now());
    let still = user.as_ref().is_some_and(|u| s.users.find(u["user"].as_str().unwrap_or("")) == Some(u));
    // All right, but the code let someone in already, as when two devices sign in within half a minute. Not a wrong try, and the owner is told to wait for the next one.
    if still && pass && step == 0 && auth::match_code(totp, text("code", 16), 0, now()) > 0 {
        drop(s);
        app.log("login.bad", json!({ "from": from, "device": device }));
        return Err((401, json!({ "error": "used" })));
    }
    if !(still && pass && step > 0) {
        counter(&mut s, known, root).fail(now());
        let place = store::Blocked::place(&from);
        let shut = outside && !from_known && s.blocked.wrong(&place, &device, root);
        drop(s);
        app.log("login.bad", json!({ "from": from, "device": device })); // not the name: people type passwords there by mistake
        if shut { app.log("block", json!({ "from": place, "device": device })); return Err((403, json!({ "error": "blocked" }))); }
        return Err((401, json!({ "error": "wrong" })));
    }
    s.steps.insert(totp.into(), step);
    counter(&mut s, known, root).ok();
    s.blocked.right(&store::Blocked::place(&from));
    let name = person["user"].as_str().unwrap_or("").to_string();
    let token = s.sessions.create(name.clone(), device.clone(), from.clone());
    let fresh = (!from_known).then(|| s.known.add());
    drop(s);
    app.log("login.ok", json!({ "user": name, "from": from, "device": device }));
    Ok((token, fresh))
}

fn upgrade(app: &Arc<App>, mut c: Conn, req: Request) {
    if req.url == "/sound" && crate::os::SHARES {
        let me = asker(app, &req).filter(|a| a.same_origin()).and_then(|a| a.who(true)).filter(|w| w.access == "control");
        let Some(me) = me else { let _ = c.reply(403, "text/plain", "", b"", false); return };
        let Ok(ws) = Ws::accept(c, &req, 1024) else { return };
        drop(req);
        return crate::share::sound(app, ws, &me.key);
    }
    let view = req.url == "/view";
    let me = asker(app, &req).filter(|a| a.same_origin() && (view || req.url == "/rdp")).and_then(|a| a.who(true).map(|w| (w, a.from(&c.stream))));
    let Some((me, from)) = me.filter(|(w, _)| w.access == "control" && (view || crate::os::REMOTE_DESKTOP) || view && w.access == "view") else { let _ = c.reply(403, "text/plain", "", b"", false); return };
    let Ok(ws) = Ws::accept(c, &req, 1 << 20) else { return };
    drop(req);
    let sock = ws.sock.clone();
    {
        let mut s = app.state();
        // Signed out between the two looks: nothing starts.
        let Some(mine) = s.sessions.get(&me.key) else { return sock.close(1000, "signed out") };
        mine.sockets.push(sock.clone());
        mine.active = now();
        if !view { if let Some(old) = s.solo.replace(sock.clone()) { old.close(1000, "replaced"); } } // Windows allows one Remote Desktop screen at a time
    }
    let (how, facts) = (if view { "view" } else { "solo" }, json!({ "user": me.user, "from": from, "id": me.key[..8] }));
    app.log(&format!("{how}.start"), facts.clone());
    let word = Arc::new(OnceLock::new());
    let ticker = { let (app, key, sock, word) = (app.clone(), me.key.clone(), sock.clone(), word.clone()); crate::small(move || tick(&app, &key, &sock, view, &word)) };
    if ticker.is_some() { if view { share(app, ws, &me, &word) } else { crate::rdp::relay(app, ws) } }
    if view { sock.close(1011, "") } else { sock.close(1000, "") }
    let mut s = app.state();
    if let Some(x) = s.sessions.get(&me.key) { x.sockets.retain(|w| !Arc::ptr_eq(w, &sock)); }
    if s.solo.as_ref().is_some_and(|w| Arc::ptr_eq(w, &sock)) { s.solo = None; }
    drop(s);
    app.log(&format!("{how}.end"), facts);
}

/// A sign of life the page can see, a word before signing out, and the signing out itself: a phone left open, or lost, signs itself out.
fn tick(app: &App, key: &str, sock: &Arc<Sock>, view: bool, word: &OnceLock<String>) {
    let (mut warned, mut n) = (false, 0u32);
    while !sock.gone() {
        std::thread::sleep(Duration::from_millis(250));
        n += 1;
        let left = { let mut s = app.state(); let idle = s.sessions.idle; let Some(x) = s.sessions.get(key) else { return }; let left = idle - (now() - x.active); if left < 0 { s.sessions.end_where(|k, _| k == &key[..16]); return; } left };
        if view && n < 40 && word.get().is_some_and(|w| crate::os::titled(w)) { return sock.close(4001, "here"); } // a picture of itself in itself, without end
        if !view || n % 20 != 0 { continue; }
        let soon = left < 60_000;
        if sock.send(&[&[3]]).is_err() || soon != warned && sock.send(&[&[4, if soon { (left / 1000).clamp(1, 255) as u8 } else { 0 }]]).is_err() { return; }
        warned = soon;
    }
}

/// One viewer and its helper.
fn share(app: &Arc<App>, mut ws: Ws, me: &Who, word: &OnceLock<String>) {
    let mut child = match crate::os::helper(me.access != "control") { Ok(c) => c, Err(e) => { app.log("helper.bad", json!({ "text": e.to_string() })); return } };
    let (Some(mut input), Some(mut output), Some(said)) = (child.stdin.take(), child.stdout.take(), child.stderr.take()) else { let _ = child.kill(); return };
    *app.helpers.0.lock().unwrap() += 1;
    let (sock, only_looks) = (ws.sock.clone(), me.access != "control");
    // A slow line makes the send wait, and with it the helper, instead of filling this program's memory.
    let pump = crate::small({ let sock = sock.clone(); move || {
        let mut buf = vec![];
        let mut head = [0; 4];
        while output.read_exact(&mut head).is_ok() {
            let n = u32::from_le_bytes(head) as usize;
            if n == 0 || n > 64 << 20 { break; }
            buf.resize(n, 0);
            if output.read_exact(&mut buf).is_err() { break; }
            if only_looks && buf[0] == 6 { continue; } // what was copied is not theirs to know
            if sock.send(&[&buf]).is_err() { break; }
            if buf.capacity() > 256 << 10 { buf = vec![]; } // a whole screen is rare: its room goes back
        }
        sock.close(1011, "");
    } });
    let words = crate::small(move || { let mut last = String::new(); for l in io::BufReader::with_capacity(512, said).lines().map_while(Result::ok) { last = l.chars().take(300).collect(); } last });
    while let Ok(Got::Text(line)) = ws.next() {
        if let Some(w) = mark(&line) { let _ = word.set(w); continue; }
        if !is_command(&line) { sock.close(1008, ""); break; }
        let still = {
            let mut s = app.state();
            let Some(x) = s.sessions.get(&me.key) else { break };
            if line != b"n" { x.active = now(); }
            s.users.find(&me.user).and_then(|u| u["access"].as_str()) == Some("control")
        };
        if !still && line != b"n" && !matches!(line[0], b's' | b'z') { continue; } // watching only
        if input.write_all(&[&line[..], b"\n"].concat()).is_err() { break; }
    }
    sock.close(1011, "");
    drop(input); // the helper lets go of held keys, then exits
    let until = Instant::now() + Duration::from_secs(1);
    let code = loop {
        match child.try_wait() { Ok(Some(c)) => break c.code(), _ if Instant::now() > until => { let _ = child.kill(); let _ = child.wait(); break None } _ => std::thread::sleep(Duration::from_millis(15)) }
    };
    if let Some(p) = pump { let _ = p.join(); }
    let why = words.and_then(|w| w.join().ok()).unwrap_or_default();
    if code.is_some_and(|c| c != 0) { app.log("helper.bad", json!({ "text": format!("{} {why}", code.unwrap_or(0)).trim() })); }
    *app.helpers.0.lock().unwrap() -= 1;
    app.helpers.1.notify_all();
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn commands() {
        for ok in ["n", "s", "s 0", "s 99", "a 0 99999", "d 0", "u 2", "w 1 -120", "w 0 5", "kd 57435", "ku 1", "v 21", "p", "q", "z 80 24", "t 7ZWc", "c YQ==", "k Gw=="] { assert!(is_command(ok.as_bytes()), "{ok}"); }
        for no in ["", "x", "n ", "s ", "s -1", "s 100", "s 1 2", "a 1", "a 1 2 3", "a 123456 1", "a -1 1", "d 1", "w 2 1", "w 1 --1", "w 1 ", "kd", "kd x", "v 20", "t ", "t ====", "t a===", "t a b", "n\nkd 1", "z 1000 1", "k "] { assert!(!is_command(no.as_bytes()), "{no}"); }
        assert!(!is_command(format!("t {}", "a".repeat(4001)).as_bytes()));
    }
    #[test]
    fn marks() {
        assert_eq!(mark(b"i 0123456789ab").as_deref(), Some("0123456789ab"));
        for no in ["i ", "i 0123", "i 0123456789aB", "i 0123456789abc", "n"] { assert!(mark(no.as_bytes()).is_none(), "{no}"); }
    }
    #[test]
    fn devices() { assert_eq!((device_name("Mozilla (iPhone; CPU iPhone OS like Mac OS X) Safari/1"), device_name("<script>")), ("iPhone · Safari".into(), "?".into())); }
}
