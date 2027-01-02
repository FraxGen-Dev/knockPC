//! What is kept on disk: people, their choices, and the log. Files and their form are those of version 2, so an account carries over.
use crate::{now, Fail};
use serde_json::{json, Map, Value};
use std::{fs, io::Write, path::{Path, PathBuf}};
use unicode_normalization::UnicodeNormalization;

pub const LANGS: [&str; 5] = ["ko", "en", "ja", "zh", "ru"];
pub fn plain(name: &str) -> String { name.nfc().collect::<String>().to_lowercase() }

/// Whole or not at all, and readable by the owner only.
pub fn write(path: &Path, text: &str) -> Result<(), Fail> {
    let new = path.with_extension("json.new");
    let mut how = fs::OpenOptions::new();
    how.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut how, 0o600);
    how.open(&new).and_then(|mut f| { f.write_all(text.as_bytes())?; f.sync_all() }).and_then(|_| fs::rename(&new, path)).map_err(|_| Fail::Server)
}
pub fn read(path: &Path) -> Option<Value> { serde_json::from_slice(&fs::read(path).ok()?).ok() }

/// The file is locked by the system where it can (see `seal` in os.rs): it holds the keys of the authenticator apps.
pub struct Users { path: PathBuf, all: Vec<Value>, bare: bool, pub foreign: bool }
impl Users {
    /// An unreadable file stops the program rather than letting anyone set up a new root over it.
    pub fn open(path: PathBuf) -> Result<Self, String> {
        let (mut bare, mut foreign) = (false, false);
        let all = match fs::read(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => vec![],
            Err(e) => return Err(e.to_string()),
            Ok(b) => {
                let mut v: Value = serde_json::from_slice(&b).map_err(|e| format!("config.json: {e}"))?;
                bare = !v["sealed"].is_string();
                if let Some(s) = v["sealed"].as_str() {
                    match crate::auth::unhex(s).and_then(|b| crate::os::unseal(&b)) {
                        Some(b) => v = serde_json::from_slice(&b).map_err(|e| format!("config.json: {e}"))?,
                        // Made on another PC or by another Windows account: nobody can sign in with it here. Kept aside, and this PC starts fresh.
                        None => { fs::rename(&path, path.with_file_name("config-from-another-pc.json")).map_err(|e| e.to_string())?; foreign = true; v = json!({ "users": [] }); }
                    }
                }
                if let Some(list) = v["users"].as_array_mut() { std::mem::take(list) }
                else if v["user"].is_string() { v["role"] = "root".into(); v["access"] = "control".into(); v["made"] = now().into(); vec![v] } // the first version had one account
                else { return Err("config.json holds no account".into()); }
            }
        };
        if all.iter().any(|u| !u["user"].is_string() || !u["totp"].is_string()) { return Err("config.json is damaged".into()); }
        Ok(Self { path, all, bare, foreign })
    }
    fn save(&mut self, next: Vec<Value>) -> Result<(), Fail> {
        let text = json!({ "users": next }).to_string();
        write(&self.path, &json!({ "sealed": crate::auth::hex(&crate::os::seal(text.as_bytes()).ok_or(Fail::Server)?) }).to_string())?;
        (self.all, self.bare) = (next, false);
        Ok(())
    }
    /// A file from before it was locked.
    pub fn lock_up(&mut self) { if self.bare { let _ = self.save(self.all.clone()); } }
    pub fn find(&self, name: &str) -> Option<&Value> { let n = plain(name); self.all.iter().find(|u| plain(u["user"].as_str().unwrap_or("")) == n) }
    pub fn root(&self) -> Option<&Value> { self.all.iter().find(|u| u["role"] == "root") }
    /// Without anything secret.
    pub fn list(&self) -> Vec<Value> { self.all.iter().map(|u| json!({ "user": u["user"], "role": u["role"], "access": u["access"], "made": u["made"] })).collect() }
    fn person(&self, name: &str) -> Result<usize, Fail> {
        let n = plain(name);
        let i = self.all.iter().position(|u| plain(u["user"].as_str().unwrap_or("")) == n).ok_or(Fail::Told("no-user"))?;
        if self.all[i]["role"] == "root" { return Err(Fail::Told("root-fixed")); }
        Ok(i)
    }
    pub fn set_root(&mut self, user: &str, password: Value, totp: &str) -> Result<(), Fail> {
        if self.find(user).is_some_and(|u| u["role"] != "root") { return Err(Fail::Told("name-taken")); }
        let mut next = vec![json!({ "user": user, "password": password, "totp": totp, "role": "root", "access": "control", "made": now() })];
        next.extend(self.all.iter().filter(|u| u["role"] != "root").cloned());
        self.save(next)
    }
    pub fn add(&mut self, user: &str, password: Value, totp: &str, access: &str, system: &str) -> Result<(), Fail> {
        if self.find(user).is_some() { return Err(Fail::Told("name-taken")); }
        if self.all.len() >= 51 { return Err(Fail::Told("too-many")); }
        let mut next = self.all.clone();
        next.push(json!({ "user": user, "password": password, "totp": totp, "systemUser": system, "role": "user", "access": if access == "control" { "control" } else { "view" }, "made": now() }));
        self.save(next)
    }
    fn change(&mut self, name: &str, set: impl Fn(&mut Value)) -> Result<(), Fail> { let i = self.person(name)?; let mut next = self.all.clone(); set(&mut next[i]); self.save(next) }
    pub fn renew(&mut self, name: &str, password: Value, totp: &str) -> Result<(), Fail> { self.change(name, |u| { u["password"] = password.clone(); u["totp"] = totp.into(); }) }
    pub fn set_access(&mut self, name: &str, access: &str) -> Result<(), Fail> { if !["control", "view"].contains(&access) { return Err(Fail::Told("bad")); } self.change(name, |u| u["access"] = access.into()) }
    pub fn remove(&mut self, name: &str) -> Result<(), Fail> { let i = self.person(name)?; let mut next = self.all.clone(); next.remove(i); self.save(next) }
    pub fn reset(&mut self) { let _ = fs::remove_file(&self.path); self.all.clear(); }
}

const CTRL: u32 = 0x1d; const ALT: u32 = 0x38; const SHIFT: u32 = 0x2a;
/// The ready-made shortcut buttons; the page names them in the person's language ("sc." in web/words).
pub fn defaults() -> Vec<Value> {
    let k = |id: &str, seq: Value| json!({ "id": id, "seq": seq });
    vec![k("copy", json!([[CTRL, 0x2e]])), k("paste", json!([[CTRL, 0x2f]])), k("undo", json!([[CTRL, 0x2c]])), k("save", json!([[CTRL, 0x1f]])), k("window", json!([[ALT, 0x0f]])), k("desktop", json!([[0xe05b, 0x20]])),
        k("stop", json!([[1]])), k("kill", json!([[CTRL, 0x2e]])), k("mode", json!([[SHIFT, 0x0f]])), k("rewind", json!([[1], [1]])), k("detail", json!([[CTRL, 0x18]])),
        json!({ "id": "continue", "enter": true }), json!({ "id": "compact", "text": "/compact", "enter": true }),
        k("paneLeft", json!([[ALT, 0xe04b]])), k("paneRight", json!([[ALT, 0xe04d]])), k("tabLeft", json!([[CTRL, 0xe049]])), k("tabRight", json!([[CTRL, 0xe051]])),
        k("split", json!([[CTRL, SHIFT, 0x06]])), k("terminal", json!([[CTRL, 0x29]])), k("command", json!([[CTRL, SHIFT, 0x19]])), k("file", json!([[CTRL, 0x19]]))]
}
/// A clean copy, or nothing.
pub fn check_shortcuts(list: &Value) -> Option<Value> {
    let (list, ready) = (list.as_array().filter(|l| l.len() <= 60)?, defaults());
    let code = |c: &Value| c.as_u64().is_some_and(|c| (1..0x80).contains(&c) || (0xe001..0xe080).contains(&c));
    let some = |v: &Value, ok: &dyn Fn(&Value) -> bool| v.as_array().is_some_and(|a| (1..=5).contains(&a.len()) && a.iter().all(ok));
    list.iter().map(|item| {
        if let Some(d) = item["id"].as_str().and_then(|id| ready.iter().find(|d| d["id"] == id)) { return Some(d.clone()); }
        let name = item["name"].as_str().filter(|n| !n.trim().is_empty() && crate::auth::len16(n) <= 20)?;
        if let Some(text) = item["text"].as_str().filter(|t| !t.is_empty() && crate::auth::len16(t) <= 500) { return Some(json!({ "name": name, "text": text, "enter": item["enter"] == true })); }
        some(&item["seq"], &|k| some(k, &code)).then(|| json!({ "name": name, "seq": item["seq"] }))
    }).collect::<Option<Vec<_>>>().map(Value::from)
}

/// Language, keyboard, pointer speed and shortcut buttons of each person. `old` holds choices from before they belonged to anyone.
pub struct Prefs { path: PathBuf, all: Map<String, Value>, old: Map<String, Value> }
impl Prefs {
    pub fn open(path: PathBuf, old: Map<String, Value>) -> Self { let all = read(&path).and_then(|v| v.as_object().cloned()).unwrap_or_default(); Self { path, all, old } }
    pub fn get(&self, user: &str) -> Map<String, Value> {
        let mut out = Map::from_iter([("speed".to_string(), json!(5))]);
        out.extend(self.old.clone());
        if let Some(Value::Object(mine)) = self.all.get(&plain(user)) { out.extend(mine.clone()); }
        out
    }
    fn save(&self) -> Result<(), Fail> { write(&self.path, &Value::from(self.all.clone()).to_string()) }
    pub fn set(&mut self, user: &str, change: &Value) -> Result<(), Fail> {
        let mut next = self.all.get(&plain(user)).and_then(|v| v.as_object().cloned()).unwrap_or_default();
        for (name, v) in change.as_object().ok_or(Fail::Bad)? {
            let word = v.as_str().unwrap_or("");
            let ok = match name.as_str() {
                "shortcuts" => { next.insert(name.clone(), check_shortcuts(v).ok_or(Fail::Bad)?); continue; }
                "lang" => LANGS.contains(&word),
                "layout" => ["us", "kr", "jp", "jpk", "cn", "ru"].contains(&word),
                "keys" => ["pc", "phone"].contains(&word),
                "size" => ["compact", "tkl", "101", "full"].contains(&word),
                "speed" => v.as_u64().is_some_and(|n| (1..=10).contains(&n)),
                "seenTouch" | "seenMouse" => v == &Value::Bool(true), // the first-time tour; the address changes, so the browser forgets
                _ => false,
            };
            if !ok { return Err(Fail::Bad); }
            next.insert(name.clone(), v.clone());
        }
        self.all.insert(plain(user), next.into());
        self.save()
    }
    pub fn remove(&mut self, user: &str) { if self.all.remove(&plain(user)).is_some() { let _ = self.save(); } }
    pub fn reset(&mut self) { self.all.clear(); self.old.clear(); let _ = fs::remove_file(&self.path); }
}

/// Where too many wrong tries came from. Kept on disk, so turning KnockPC off and on does not let them back in.
pub struct Blocked { path: PathBuf, all: Vec<Value>, tries: Map<String, Value> }
impl Blocked {
    pub fn open(path: PathBuf) -> Self { let all = read(&path).and_then(|v| v.as_array().cloned()).unwrap_or_default(); Self { path, all, tries: Map::new() } }
    /// One home or phone gets a whole /64 of IPv6, so that is what counts as one place.
    pub fn place(from: &str) -> String {
        match from.parse::<std::net::IpAddr>() {
            Ok(std::net::IpAddr::V6(a)) if a.to_ipv4_mapped().is_none() => { let s = a.segments(); format!("{}::", s[..4].iter().map(|x| format!("{x:x}")).collect::<Vec<_>>().join(":")) }
            Ok(a) => a.to_canonical().to_string(),
            _ => from.into(),
        }
    }
    pub fn has(&self, place: &str) -> bool { self.all.iter().any(|b| b["from"] == place) }
    pub fn list(&self) -> Value { self.all.iter().rev().cloned().collect() }
    /// Counts a wrong try; true when this one got the place blocked. Root's name is given more room: its owner waits five minutes instead.
    pub fn wrong(&mut self, place: &str, device: &str, root: bool) -> bool {
        let t = crate::now();
        self.tries.retain(|_, v| t - v[2].as_i64().unwrap_or(0) < 24 * 3600_000);
        if self.tries.len() >= 5000 && !self.tries.contains_key(place) { self.tries.clear(); }
        let n = |i: usize| self.tries.get(place).and_then(|v| v[i].as_i64()).unwrap_or(0);
        let (others, all) = (n(0) + i64::from(!root), n(1) + 1);
        if others < 5 && all < 20 { self.tries.insert(place.into(), json!([others, all, t])); return false; }
        self.tries.remove(place);
        if self.all.len() >= 1000 { self.all.remove(0); }
        self.all.push(json!({ "from": place, "device": device, "t": t }));
        let _ = self.save();
        true
    }
    pub fn right(&mut self, place: &str) { self.tries.remove(place); }
    pub fn free(&mut self, place: &str) -> Result<(), Fail> { self.all.retain(|b| b["from"] != place); self.save() }
    fn save(&self) -> Result<(), Fail> { write(&self.path, &Value::from(self.all.clone()).to_string()) }
    pub fn reset(&mut self) { self.all.clear(); self.tries.clear(); let _ = fs::remove_file(&self.path); }
}

/// The log: one JSON line for each event, as a code and its facts, so any language can show it. See "ev." in web/words.
pub struct Events { path: PathBuf, before: PathBuf, older: PathBuf }
impl Events {
    pub fn open(dir: &Path) -> Self {
        Self { path: dir.join("events.jsonl"), before: dir.join("events-old.jsonl"), older: dir.join("log.txt") }
    }
    pub fn log(&self, e: &str, facts: Value) {
        if fs::metadata(&self.path).is_ok_and(|m| m.len() > 2 << 20) { let _ = fs::rename(&self.path, &self.before); } // it may stay on for months
        let mut line = Map::from_iter([("t".to_string(), json!(now())), ("e".to_string(), json!(e))]);
        if let Value::Object(f) = facts { line.extend(f); }
        let mut how = fs::OpenOptions::new();
        how.append(true).create(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut how, 0o600);
        if let Ok(mut f) = how.open(&self.path) { let _ = f.write_all(format!("{}\n", Value::from(line)).as_bytes()); }
    }
    /// Newest first. Lines from before this format are shown as they were written.
    pub fn history(&self) -> Vec<Value> {
        const MAX: usize = 500;
        let mut out: Vec<Value> = vec![];
        for path in [&self.path, &self.before] {
            if out.len() >= MAX { break; }
            let text = fs::read_to_string(path).unwrap_or_default();
            out.extend(text.lines().rev().take(MAX - out.len()).filter_map(|l| serde_json::from_str(l).ok()));
        }
        if out.len() < MAX {
            let old = fs::read_to_string(&self.older).unwrap_or_default();
            out.extend(old.lines().rev().take(MAX - out.len()).filter_map(|l| {
                let (date, time, what) = { let mut p = l.splitn(3, ' '); (p.next()?, p.next()?, p.next()?) };
                Some(json!({ "t": crate::os::local_time(date, time).unwrap_or(0), "e": "old", "text": what }))
            }));
        }
        out
    }
}
