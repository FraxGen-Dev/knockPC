//! What passes between the PC and whoever may control it: what was copied, files both ways, and sound.
//! Files that arrive go into one folder among the downloads, under a name made safe here, marked as coming from the internet, and are never opened.
//! Out go only files that were copied on the PC and then asked for; the page names them by number, never by path.
use crate::{auth, gate::parse, http::*, now, os, App, Fail};
use serde_json::{json, Value};
use std::{fs, io::{self, Read, Write}, net::{Shutdown, TcpStream}, path::{Path, PathBuf}, sync::{atomic::{AtomicU32, Ordering::SeqCst}, Arc, Mutex}, time::{Duration, Instant}};
use unicode_normalization::UnicodeNormalization;

const PIECE: usize = 8 << 20; // a page sends a file in pieces, so a lost line costs little
const LEFT_ALONE: i64 = 10 * 60_000;

struct Coming { id: String, key: String, file: fs::File, part: PathBuf, name: String, size: u64, at: u64, touched: i64 }
impl Drop for Coming { fn drop(&mut self) { let _ = fs::remove_file(&self.part); } } // fails once it has its real name
struct Offer { id: String, key: String, files: Vec<PathBuf> }
#[derive(Default)]
pub struct Share { coming: Vec<Coming>, writing: Vec<(String, String, TcpStream)>, came: Vec<(String, String, PathBuf)>, offers: Vec<Offer>, folder: Option<PathBuf> }

fn lock(app: &App) -> std::sync::MutexGuard<'_, Share> { app.share.lock().unwrap_or_else(|e| e.into_inner()) }
/// Nothing stays for someone who signed out, nor half a file nobody goes on with.
pub fn sweep(app: &App) {
    let keys = app.state().sessions.keys();
    let mut s = lock(app);
    let t = now();
    s.coming.retain(|c| keys.contains(&c.key) && t - c.touched < LEFT_ALONE);
    s.came.retain(|c| keys.contains(&c.1));
    s.offers.retain(|o| keys.contains(&o.key));
}
/// Still signed in and still allowed to control; also keeps the sign-in from ending for idleness while something is on its way.
fn still(app: &App, key: &str) -> bool {
    let mut s = app.state();
    let Some(x) = s.sessions.get(key) else { return false };
    x.active = now();
    let user = x.user.clone();
    s.users.find(&user).is_some_and(|u| u["access"] == "control")
}

/// A name from outside made into one that is only a name: no folders, no Windows device, nothing that hides its real ending.
pub fn clean(name: &str) -> String {
    let last = name.rsplit(['/', '\\']).next().unwrap_or("");
    let text: String = last.nfc().filter(|c| !matches!(*c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')).map(|c| if c.is_control() || "<>:\"|?*".contains(c) { '_' } else { c }).collect();
    let text = text.trim_matches(|c: char| c == ' ' || c == '.' && !text.starts_with('.')).trim_end_matches(['.', ' ']);
    let (stem, end) = match text.rfind('.') { Some(i) if i > 0 && text.len() - i <= 16 => text.split_at(i), _ => (text, "") };
    let mut short = String::new();
    for c in stem.chars() { if auth::len16(&short) >= 120 { break; } short.push(c); }
    let first = short.split('.').next().unwrap_or("").trim_end().to_uppercase();
    let device = ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"].contains(&first.as_str()) || ["COM", "LPT"].iter().any(|d| first.strip_prefix(d).is_some_and(|n| n.chars().count() == 1 && n.chars().all(|c| c.is_numeric())));
    if short.is_empty() { return format!("file{end}"); }
    format!("{}{short}{end}", if device { "_" } else { "" })
}
/// Takes a name nobody has yet, "report (2).pdf" if need be. An empty file holds it until the real one takes its place.
fn free(dir: &Path, name: &str) -> io::Result<PathBuf> {
    let (stem, end) = match name.rfind('.') { Some(i) if i > 0 => name.split_at(i), _ => (name, "") };
    for n in 1..1000 {
        let path = dir.join(if n == 1 { name.to_string() } else { format!("{stem} ({n}){end}") });
        match fs::OpenOptions::new().write(true).create_new(true).open(&path) { Ok(_) => return Ok(path), Err(e) if e.kind() == io::ErrorKind::AlreadyExists || path.exists() => {} Err(e) => return Err(e) }
    }
    Err(io::ErrorKind::AlreadyExists.into())
}
fn folder(app: &App) -> Option<PathBuf> {
    if let Some(f) = lock(app).folder.clone().filter(|f| f.is_dir()) { return Some(f); }
    let dir = os::downloads()?.join("KnockPC");
    fs::create_dir_all(&dir).ok()?;
    // What a crash or a power cut left half done.
    for f in fs::read_dir(&dir).ok()?.flatten() {
        let old = f.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|d| d > Duration::from_secs(24 * 3600));
        if old && f.file_name().to_string_lossy().starts_with("knockpc-") && f.file_name().to_string_lossy().ends_with(".part") { let _ = fs::remove_file(f.path()); }
    }
    lock(app).folder = Some(dir.clone());
    Some(dir)
}
fn finish(app: &App, c: Coming) -> Result<(), Fail> {
    c.file.sync_all().map_err(|_| Fail::Told("save"))?; // first, so the empty file with the real name is there for a moment only
    let path = free(c.part.parent().ok_or(Fail::Server)?, &c.name).map_err(|_| Fail::Told("save"))?;
    if fs::rename(&c.part, &path).is_err() { let _ = fs::remove_file(&path); return Err(Fail::Told("save")); }
    os::from_outside(&path);
    let mut s = lock(app);
    s.came.retain(|(id, ..)| *id != c.id);
    s.came.push((c.id.clone(), c.key.clone(), path));
    Ok(())
}
fn begin(app: &App, key: &str, form: &Value) -> Result<Value, Fail> {
    let (name, size) = (form["name"].as_str().filter(|n| n.len() <= 4096).ok_or(Fail::Bad)?, form["size"].as_u64().ok_or(Fail::Bad)?);
    let dir = folder(app).ok_or(Fail::Told("save"))?;
    if os::room(&dir).is_some_and(|r| r < size.saturating_add(200 << 20)) { return Err(Fail::Told("full")); }
    let id = auth::hex(&auth::random::<12>());
    let part = dir.join(format!("knockpc-{id}.part"));
    let file = fs::OpenOptions::new().write(true).create_new(true).open(&part).map_err(|_| Fail::Told("save"))?;
    let c = Coming { id: id.clone(), key: key.into(), file, part, name: clean(name), size, at: 0, touched: now() };
    if size == 0 { finish(app, c)?; return Ok(json!({ "id": id, "at": 0 })); }
    let mut s = lock(app);
    if s.coming.iter().filter(|c| c.key == key).count() >= 8 || s.coming.len() >= 32 { return Err(Fail::Told("busy")); }
    s.coming.push(c);
    Ok(json!({ "id": id, "at": 0 }))
}
/// One piece of a file. The answer says how far the file has come, so the page knows where to go on.
fn piece(app: &App, c: &mut Conn, req: &mut Request, key: &str, id: &str, at: u64) -> io::Result<Result<Value, Fail>> {
    // Taken out while it is written to: a second piece at the same time finds nothing.
    let n = req.length() as u64;
    let mut mine = None;
    for _ in 0..60 {
        {
            let mut s = lock(app);
            if let Some(i) = s.coming.iter().position(|x| x.id == id && x.key == key) { mine = Some(s.coming.swap_remove(i)); s.writing.push((id.into(), key.into(), c.stream.try_clone()?)); break; }
            // The line was lost and the page is back, while the old connection still waits for more: that one gives way.
            match s.writing.iter().find(|w| w.0 == id && w.1 == key) { Some(w) => { let _ = w.2.shutdown(Shutdown::Both); } None => break }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let Some(mut f) = mine else { c.reply(404, "application/json", "", br#"{"error":"none"}"#, false)?; return Err(bad("no such file")) };
    struct Done<'a>(&'a App, &'a str);
    impl Drop for Done<'_> { fn drop(&mut self) { lock(self.0).writing.retain(|w| w.0 != self.1); } }
    let _done = Done(app, id);
    if f.at != at || n > f.size - f.at || n as usize > PIECE { let at = f.at; lock(app).coming.push(f); if n as usize > PIECE { return Err(bad("too large")); } c.pour(req, |_| Ok(()))?; return Ok(Ok(json!({ "at": at }))); }
    let mut full = false;
    let got = c.pour(req, |b| f.file.write_all(b).map(|_| f.at += b.len() as u64).inspect_err(|_| full = true));
    f.touched = now();
    if full { let _ = c.reply(400, "application/json", "", br#"{"error":"full"}"#, false); return Err(bad("disk")); } // what came so far goes
    if let Err(e) = got { lock(app).coming.push(f); return Err(e); }
    let at = f.at;
    if at < f.size { lock(app).coming.push(f); } else if let Err(e) = finish(app, f) { return Ok(Err(e)); }
    Ok(Ok(json!({ "at": at })))
}
/// All have arrived: they lie on the clipboard, ready to be pasted into any folder, or as a picture into any program.
fn arrived(app: &App, key: &str, form: &Value) -> Result<Value, Fail> {
    let ids: Vec<&str> = form["ids"].as_array().ok_or(Fail::Bad)?.iter().filter_map(|v| v.as_str()).collect();
    let paths: Vec<PathBuf> = { let mut s = lock(app); let all = ids.iter().filter_map(|id| s.came.iter().find(|c| c.0 == *id && c.1 == key).map(|c| c.2.clone())).collect(); s.came.retain(|c| c.1 != key || !ids.contains(&c.0.as_str())); all };
    if paths.is_empty() { return Err(Fail::Bad); }
    let list = paths.iter().map(|p| format!("{}\n", p.display())).collect::<String>();
    let ready = form["image"] == true && os::clip("image", &list).is_some() || os::clip("files", &list).is_some();
    Ok(json!({ "ready": ready, "names": paths.iter().filter_map(|p| p.file_name()).map(|n| n.to_string_lossy()).collect::<Vec<_>>() }))
}
/// What was last copied on the PC.
fn copied(app: &App, c: &mut Conn, key: &str) -> io::Result<()> {
    let got = os::clip("get", "").unwrap_or_default();
    let (kind, body) = got.split_first().unwrap_or((&b'n', &[]));
    match kind {
        b't' => c.reply(200, "text/plain; charset=utf-8", "", body, true),
        b'i' => c.reply(200, "image/png", "", body, true),
        b'f' => {
            let text = String::from_utf8_lossy(body);
            let all: Vec<(Option<u64>, PathBuf)> = text.lines().take(200).filter_map(|l| l.split_once('\t')).map(|(n, p)| (n.parse().ok(), p.into())).collect();
            let id = auth::hex(&auth::random::<12>());
            let list: Vec<Value> = all.iter().map(|(n, p)| json!({ "name": p.file_name().map(|f| f.to_string_lossy()), "size": n })).collect();
            let mut s = lock(app);
            s.offers.retain(|o| o.key != key);
            s.offers.push(Offer { id: id.clone(), key: key.into(), files: all.into_iter().map(|a| a.1).collect() });
            drop(s);
            c.reply(200, "application/json", "", json!({ "id": id, "files": list }).to_string().as_bytes(), true)
        }
        _ => c.reply(200, "application/json", "", b"{}", true),
    }
}
/// The name as every browser reads it.
fn attachment(name: &str) -> String {
    let pct: String = name.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect();
    format!("Content-Disposition: attachment; filename*=UTF-8''{pct}\r\n")
}
/// `/file/<offer>/<number>`
pub fn give(app: &App, c: &mut Conn, key: &str, user: &str, from: String, path: &str) -> io::Result<()> {
    let file = path.split_once('/').and_then(|(id, n)| { let n: usize = n.parse().ok()?; lock(app).offers.iter().find(|o| o.id == id && o.key == key)?.files.get(n).cloned() });
    let Some((path, mut f, size)) = file.and_then(|p| { let f = fs::File::open(&p).ok()?; let m = f.metadata().ok()?; m.is_file().then_some((p, f, m.len())) }) else { return c.reply(404, "text/plain", "", b"", true) };
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    app.log("file.out", json!({ "user": user, "from": from, "text": name }));
    c.begin("application/octet-stream", &attachment(&name), size)?;
    let (mut left, mut b, mut looked) = (size, vec![0; 64 << 10], Instant::now());
    while left > 0 {
        let n = f.read(&mut b)?.min(left as usize);
        if n == 0 { return Err(bad("the file became shorter")); }
        c.stream.write_all(&b[..n])?;
        left -= n as u64;
        if looked.elapsed() > Duration::from_secs(1) { looked = Instant::now(); if !still(app, key) { return Err(bad("signed out")); } }
    }
    Ok(())
}

/// Whoever asks may control the PC: the gate has looked.
pub fn post(app: &Arc<App>, c: &mut Conn, req: &mut Request, key: &str, user: &str, from: String) -> io::Result<()> {
    const J: &str = "application/json";
    let path = req.path().to_string();
    let answer = |c: &mut Conn, r: Result<Value, Fail>| match r { Ok(v) => c.reply(200, J, "", v.to_string().as_bytes(), true), Err(e) => c.reply(400, J, "", json!({ "error": if let Fail::Told(t) = e { t } else { "bad" } }).to_string().as_bytes(), true) };
    still(app, key);
    if let Some((id, at)) = path.strip_prefix("/send/").and_then(|p| p.split_once('/')) {
        let Ok(at) = at.parse() else { return Err(bad("where")) };
        let r = piece(app, c, req, key, id, at)?;
        return answer(c, r);
    }
    let form = parse(&c.body(req, 64 << 10)?);
    match path.as_str() {
        "/send" => answer(c, form.and_then(|f| begin(app, key, &f))),
        "/sent" => { let r = form.and_then(|f| arrived(app, key, &f)); if let Ok(v) = &r { for n in v["names"].as_array().into_iter().flatten() { app.log("file.in", json!({ "user": user, "from": from, "text": n })); } } answer(c, r) }
        "/clip" => copied(app, c, key),
        _ => { if let Some(f) = folder(app) { os::open_folder(&f); } answer(c, Ok(json!({ "ok": true }))) } // "/folder"
    }
}

/// Sound, for as long as the page listens.
pub fn sound(app: &Arc<App>, mut ws: Ws, key: &str) {
    let Ok(mut child) = os::sound() else { return };
    let (Some(input), Some(mut output)) = (child.stdin.take(), child.stdout.take()) else { let _ = child.kill(); return };
    let sock = ws.sock.clone();
    let pump = crate::small({ let sock = sock.clone(); move || {
        let (mut head, mut buf) = ([0; 4], vec![]);
        while output.read_exact(&mut head).is_ok() {
            let n = u32::from_le_bytes(head) as usize;
            if n == 0 || n > 64 << 10 { break; }
            buf.resize(n, 0);
            if output.read_exact(&mut buf).is_err() || sock.send(&[&buf]).is_err() { break; }
        }
        sock.close(1011, "");
    } });
    // It does not count as being there: a phone that only plays still signs itself out.
    let (a, k, s, beats) = (app.clone(), key.to_string(), sock.clone(), AtomicU32::new(0));
    let watch = crate::small(move || while !s.gone() {
        std::thread::sleep(Duration::from_millis(250));
        if beats.fetch_add(1, SeqCst) % 4 != 3 { continue; }
        let mut st = a.state();
        let user = st.sessions.get(&k).map(|x| x.user.clone());
        if !user.is_some_and(|u| st.users.find(&u).is_some_and(|u| u["access"] == "control")) { drop(st); s.close(1000, "signed out"); }
    });
    while ws.next().is_ok() {} // the page has nothing to say here
    sock.close(1011, "");
    drop(input);
    let _ = child.kill();
    let _ = child.wait();
    for t in [pump, watch].into_iter().flatten() { let _ = t.join(); }
}
pub type Room = Mutex<Share>;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn names() {
        for (given, safe) in [("보고서.pdf", "보고서.pdf"), ("../../evil.exe", "evil.exe"), ("C:\\Windows\\x.txt", "x.txt"), ("a:b?.txt", "a_b_.txt"), ("x.txt:Zone.Identifier", "x.txt_Zone.Identifier"), ("con.txt", "_con.txt"), ("LPT1", "_LPT1"), ("com¹.log", "_com¹.log"), ("nul .txt", "_nul .txt"), ("", "file"), ("..", "file"), ("name. . ", "name"), (".env", ".env"), ("photo\u{202e}gpj.exe", "photogpj.exe"), ("\u{1112}\u{1161}\u{11ab}.txt", "한.txt"), ("a\nb", "a_b")] { assert_eq!(clean(given), safe, "{given:?}"); }
        let long = clean(&format!("{}.jpeg", "가".repeat(400)));
        assert!(auth::len16(&long) <= 130 && long.ends_with(".jpeg"));
    }
    #[test]
    fn never_over_another() {
        let d = std::env::temp_dir().join(format!("knock free {}", std::process::id()));
        fs::create_dir_all(&d).unwrap();
        let got: Vec<String> = (0..3).map(|_| free(&d, "a b.tar.gz").unwrap().file_name().unwrap().to_string_lossy().into()).collect();
        assert_eq!(got, ["a b.tar.gz", "a b.tar (2).gz", "a b.tar (3).gz"]);
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn attached() { assert_eq!(attachment("가 \"b\r\n.txt"), "Content-Disposition: attachment; filename*=UTF-8''%EA%B0%80%20%22b%0D%0A.txt\r\n"); }
}
