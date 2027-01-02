//! KnockPC: use your own PC from a phone or another browser, behind your own sign-in. One small program.
#![cfg_attr(not(feature = "testing"), windows_subsystem = "windows")]
mod admin; mod auth; mod control; mod gate; mod handover; mod http; mod os; mod rdp; mod share; mod store; mod tunnel;
use serde_json::{json, Map, Value};
use std::{collections::HashMap, fs, io::{Read, Write}, net::{TcpListener, TcpStream}, path::{Path, PathBuf}, sync::{atomic::{AtomicBool, AtomicUsize}, Arc, Condvar, Mutex, MutexGuard}, thread::JoinHandle, time::{Duration, SystemTime}};

const HOUR: i64 = 3600_000;
const CHOICES: [u64; 6] = [0, 1, 3, 6, 12, 24]; // hours to stay open; 0 = until closed by hand

/// A mistake the person can fix (see "err." in web/words), a request that makes no sense, or trouble here.
#[derive(Debug)]
pub enum Fail { Told(&'static str), Bad, Server }

pub fn now() -> i64 { SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64) }
/// A thread with little room: this program keeps one for each connection.
pub fn small<T: Send + 'static>(run: impl FnOnce() -> T + Send + 'static) -> Option<JoinHandle<T>> { std::thread::Builder::new().stack_size(192 << 10).spawn(run).ok() }

pub struct State {
    users: store::Users, prefs: store::Prefs, sessions: auth::Sessions, known: auth::Known, limiter: auth::Limiter, root_limiter: auth::Limiter, blocked: store::Blocked,
    steps: HashMap<String, i64>, // authenticator key -> last step used
    solo: Option<Arc<http::Sock>>,
    at: String, public: Option<String>, // this PC's own address, and the one outside
    tunnel: Option<tunnel::Tunnel>, problem: Value, unreachable: bool, hours: u64, closes_at: Option<i64>, close_soon: Option<i64>,
}
impl State {
    fn origin(&self, host: &str) -> Option<String> { if host == self.at { Some(format!("http://{host}")) } else { self.public.clone().filter(|u| u.strip_prefix("https://") == Some(host)) } }
}
pub struct App {
    dir: PathBuf, url: String, lock: Mutex<Option<fs::File>>, leaving: AtomicBool, // its owner page; what makes it the only one; a newer one is taking over
    share: share::Room,
    s: Mutex<State>, events: store::Events, nobody: Value,
    slow: Mutex<()>, // password stretching takes 64 MB for a moment: one at a time
    waiting: AtomicUsize, open: AtomicUsize, helpers: (Mutex<usize>, Condvar),
}
impl App {
    pub fn state(&self) -> MutexGuard<'_, State> { self.s.lock().unwrap() }
    pub fn log(&self, e: &str, facts: Value) { self.events.log(e, facts); }
    fn status(&self) -> Value {
        let s = self.state();
        json!({ "root": s.users.root().is_some(), "cloudflared": true, "install": "", "localUrl": format!("http://{}", s.at), "publicUrl": s.public, "opening": s.tunnel.is_some() && s.public.is_none(), "hours": s.hours, "closesAt": s.closes_at, "problem": s.problem, "unreachable": s.unreachable, "watching": s.sessions.watching(), "lockedMinutes": s.limiter.minutes(false).max(s.root_limiter.minutes(true)), "rootFree": s.root_limiter.minutes(true) == 0, "qr": s.public.as_deref().map(admin::qr_of) })
    }
    /// Also works while open: the time then counts from now.
    fn set_hours(&self, next: Option<u64>) -> Result<Value, Fail> {
        let next = next.filter(|n| CHOICES.contains(n)).ok_or(Fail::Told("bad"))?;
        let mut s = self.state();
        store::write(&self.dir.join("settings.json"), &json!({ "hours": next }).to_string())?;
        s.hours = next;
        s.closes_at = (s.tunnel.is_some() && next > 0).then(|| now() + next as i64 * HOUR);
        Ok(json!({ "ok": true }))
    }
    fn open(me: &Arc<App>, next: Option<u64>) -> Result<Value, Fail> {
        {
            let mut s = me.state();
            if s.users.root().is_none() { return Err(Fail::Told("start-over")); }
            if !next.is_some_and(|n| CHOICES.contains(&n)) { return Err(Fail::Told("bad")); }
            if s.tunnel.is_none() { s.problem = Value::Null; s.tunnel = Some(tunnel::open(me.clone(), s.at.parse().map_err(|_| Fail::Server)?)); }
        }
        me.set_hours(next)
    }
    fn close_tunnel(&self) {
        let mut s = self.state();
        let open = s.tunnel.take();
        (s.public, s.closes_at, s.close_soon, s.unreachable) = (None, None, None, false);
        s.sessions.end_where(|_, _| true);
        drop(s);
        if let Some(t) = open { t.stop(); self.log("close", json!({})); }
    }
    fn say_where(&self) -> Result<(), Fail> { store::write(&self.dir.join("running.json"), &json!({ "url": self.url, "pid": std::process::id() }).to_string()) }
    fn quit(&self) -> ! {
        self.close_tunnel();
        let _ = fs::remove_file(self.dir.join("running.json"));
        self.end()
    }
    fn end(&self) -> ! {
        // Waits for the helpers to let go of held keys.
        let n = self.helpers.0.lock().unwrap();
        let _ = self.helpers.1.wait_timeout_while(n, Duration::from_millis(1500), |n| *n > 0);
        std::process::exit(0)
    }
    fn clock(&self) {
        let mut n = 0u32;
        loop {
            std::thread::sleep(Duration::from_secs(1));
            n = n.wrapping_add(1);
            let (due, soon, hours, open) = { let mut s = self.state(); s.sessions.sweep(); let t = now(); (s.closes_at.is_some_and(|c| c <= t), s.close_soon.is_some_and(|c| c <= t), s.hours, s.tunnel.is_some()) };
            if due { self.log("time", json!({ "hours": hours })); }
            if due || soon { self.close_tunnel(); }
            if n % 10 == 1 { os::awake(open); share::sweep(self); }
        }
    }
}

/// The page of the one already running, if it answers.
fn running(dir: &Path) -> Option<String> {
    let url = store::read(&dir.join("running.json"))?["url"].as_str()?.to_string();
    let (host, key) = url.strip_prefix("http://")?.split_once("/#")?;
    let mut s = TcpStream::connect_timeout(&host.parse().ok()?, Duration::from_secs(1)).ok()?;
    s.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    write!(s, "POST /do/status HTTP/1.1\r\nHost: {host}\r\nOrigin: http://{host}\r\nX-Key: {key}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}").ok()?;
    let mut b = [0; 12];
    s.read_exact(&mut b).ok()?;
    (&b == b"HTTP/1.1 200").then_some(url)
}
fn show(url: &str) { if std::env::var_os("KNOCKPC_NO_BROWSER").is_some() { println!("{url}"); } else { os::browse(url); } }

fn main() {
    let asked: Vec<String> = std::env::args().skip(1).take(2).collect();
    #[cfg(windows)]
    match asked.first().map(String::as_str) {
        Some("screen") => knock_screen::run(),
        Some("sound") => knock_screen::sound::run(),
        Some("clip") => std::process::exit(i32::from(!knock_screen::clip::run(asked.get(1).map_or("", |w| w)))),
        _ => {}
    }
    if !asked.is_empty() { std::process::exit(1); }
    if let Err(e) = start() {
        let dir = data_dir();
        let _ = fs::write(dir.join("start-error.txt"), format!("{e}\n"));
        eprintln!("{e}");
        std::process::exit(1);
    }
}
/// Next to the program, unless told otherwise.
fn data_dir() -> PathBuf { std::env::var_os("KNOCKPC_DATA").map(PathBuf::from).unwrap_or_else(|| std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.join("data"))).unwrap_or("data".into())) }

fn start() -> Result<(), String> {
    let dir = data_dir();
    let say = |what: &'static str| move |e: std::io::Error| format!("{what}: {e}");
    fs::create_dir_all(&dir).map_err(say("data folder"))?;
    // Holding this lock is what makes an instance the only one, even while it is still starting. The system lets go of it with the process.
    let lock = fs::File::create(dir.join("lock")).map_err(say("lock"))?;
    let (mut mine, mut had) = (lock.try_lock().is_ok(), None);
    if !mine {
        had = handover::ask(&dir); // an older one makes room, on a busy PC only after some seconds
        if had.is_some() { for _ in 0..400 { mine = lock.try_lock().is_ok(); if mine { break; } std::thread::sleep(Duration::from_millis(50)); } }
    }
    if !mine {
        for _ in 0..40 { if let Some(u) = running(&dir) { show(&u); break; } std::thread::sleep(Duration::from_millis(250)); }
        return Ok(());
    }
    if had.is_none() { if let Some(u) = running(&dir) { show(&u); return Ok(()); } } // version 2, still running on the same data
    let _ = fs::remove_file(dir.join("running.json"));
    let _ = fs::remove_file(dir.join("start-error.txt"));

    let events = store::Events::open(&dir);
    let folder = std::env::current_exe().ok().and_then(|p| p.parent().map(PathBuf::from)).filter(|p| dir.starts_with(p)).unwrap_or(dir.clone());
    let how = os::close_folder(&folder, &dir.join("acl.txt"));
    if how != "fine" { events.log(&format!("folder.{how}"), json!({})); }
    let mut old = Map::new(); // choices from before they belonged to a person
    if let Some(s) = store::read(&dir.join("shortcuts.json")).and_then(|v| store::check_shortcuts(&v)) { old.insert("shortcuts".into(), s); }
    if let Some(v) = fs::read_to_string(dir.join("speed.txt")).ok().and_then(|t| t.trim().parse::<f64>().ok()).filter(|v| (1.0..=10.0).contains(v)) { old.insert("speed".into(), json!(v.round() as i64)); }
    let hours = store::read(&dir.join("settings.json")).and_then(|v| v["hours"].as_u64()).filter(|h| CHOICES.contains(h)).unwrap_or(0);

    let (front, own) = (TcpListener::bind("127.0.0.1:0").map_err(say("port"))?, TcpListener::bind("127.0.0.1:0").map_err(say("port"))?);
    let (at, key) = (front.local_addr().map_err(say("port"))?.to_string(), auth::base64(&auth::random::<24>(), true));
    let mut idle = 15 * 60_000;
    if cfg!(feature = "testing") { if let Some(i) = std::env::var("KNOCKPC_TEST_IDLE").ok().and_then(|v| v.parse().ok()) { idle = i; } }
    let url = format!("http://{}/#{key}", own.local_addr().map_err(say("port"))?);
    let app = Arc::new(App {
        url, lock: Mutex::new(Some(lock)), leaving: AtomicBool::new(false),
        s: Mutex::new(State { users: store::Users::open(dir.join("config.json"))?, prefs: store::Prefs::open(dir.join("prefs.json"), old), sessions: auth::Sessions::new(idle), known: Default::default(), limiter: Default::default(), root_limiter: Default::default(), blocked: store::Blocked::open(dir.join("blocked.json")), steps: HashMap::new(), solo: None, at, public: None, tunnel: None, problem: Value::Null, unreachable: false, hours, closes_at: None, close_soon: None }),
        // Checked for unknown names, so the time taken tells nothing. No password leads to random bytes.
        nobody: json!({ "password": { "salt": auth::hex(&auth::random::<16>()), "hash": auth::hex(&auth::random::<32>()) }, "totp": auth::new_secret() }),
        share: Default::default(), events, slow: Mutex::new(()), waiting: AtomicUsize::new(0), open: AtomicUsize::new(0), helpers: (Mutex::new(0), Condvar::new()), dir,
    });
    app.say_where().map_err(|_| "running.json cannot be written")?;
    let (a, b) = (app.clone(), app.clone());
    small(move || gate::serve(a, front)).ok_or("no thread")?;
    small(move || control::serve(b, own, key)).ok_or("no thread")?;
    if let Some(v) = had { handover::take_up(&app, &v); }
    if app.state().users.foreign { app.log("foreign", json!({})); }
    app.state().users.lock_up(); // last: until here an older one may have to go on with the file as it was
    show(&app.url);
    app.clock();
    Ok(())
}
