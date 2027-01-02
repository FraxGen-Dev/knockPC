//! Password hashing, one-time codes, attempt limiting and sign-ins. Same rules and same stored form as version 2.
use crate::{http::Sock, now, Fail};
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::Arc};
use unicode_normalization::UnicodeNormalization;

const B32: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

pub fn random<const N: usize>() -> [u8; N] {
    let mut b = [0; N];
    getrandom::fill(&mut b).expect("the system gives no random numbers"); // nothing here is safe without them
    b
}
pub fn hex(b: &[u8]) -> String { b.iter().map(|x| format!("{x:02x}")).collect() }
pub fn unhex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 || !s.is_ascii() { return None; }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok()).collect()
}
pub fn base64(b: &[u8], url: bool) -> String {
    let set: &[u8; 64] = if url { b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" } else { b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/" };
    let mut out = String::with_capacity(b.len() * 4 / 3 + 4);
    for c in b.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            if i <= c.len() { out.push(set[(n >> (18 - 6 * i) & 63) as usize] as char) } else if !url { out.push('=') }
        }
    }
    out
}
/// Takes the same time wherever the difference is.
pub fn same(a: &[u8], b: &[u8]) -> bool {
    let (a, b) = (Sha256::digest(a), Sha256::digest(b));
    a.iter().zip(b.iter()).fold(0, |d, (x, y)| d | std::hint::black_box(x ^ y)) == 0
}

fn stretch(password: &str, salt: &[u8]) -> [u8; 32] {
    let mut out = [0; 32];
    let word: String = password.nfc().collect();
    scrypt::scrypt(word.as_bytes(), salt, &scrypt::Params::new(16, 8, 1, 32).expect("fixed numbers"), &mut out).expect("fixed length");
    out
}
pub fn hash_password(password: &str) -> Value {
    let salt = random::<16>();
    json!({ "salt": hex(&salt), "hash": hex(&stretch(password, &salt)) })
}
pub fn check_password(password: &str, kept: &Value) -> bool {
    let part = |n: &str| kept[n].as_str().and_then(unhex).unwrap_or_default();
    let (salt, hash) = (part("salt"), part("hash"));
    let got = stretch(password, &salt); // also for a broken record, so the time tells nothing
    hash.len() == 32 && same(&got, &hash)
}

pub fn new_secret() -> String {
    let b = random::<20>();
    (0..32).map(|i| { let at = i * 5; let n = (b[at / 8] as u16) << 8 | *b.get(at / 8 + 1).unwrap_or(&0) as u16; B32[(n >> (11 - at % 8) & 31) as usize] as char }).collect()
}
fn from_base32(text: &str) -> Vec<u8> {
    let (mut out, mut have, mut bits) = (vec![], 0u32, 0);
    for c in text.bytes() {
        have = have << 5 | B32.iter().position(|x| *x == c).unwrap_or(0) as u32;
        bits += 5;
        if bits >= 8 { bits -= 8; out.push((have >> bits) as u8); have &= (1 << bits) - 1; }
    }
    out
}
pub fn code_at(secret: &str, step: i64) -> String {
    let mut mac = Hmac::<sha1::Sha1>::new_from_slice(&from_base32(secret)).expect("any length is fine");
    mac.update(&(step as u64).to_be_bytes());
    let m = mac.finalize().into_bytes();
    let at = (m[19] & 15) as usize;
    format!("{:06}", (u32::from_be_bytes([m[at], m[at + 1], m[at + 2], m[at + 3]]) & 0x7fff_ffff) % 1_000_000)
}
/// The matching time step, or 0. Steps at or before `after` were already used.
pub fn match_code(secret: &str, code: &str, after: i64, now: i64) -> i64 {
    if code.len() != 6 || !code.bytes().all(|c| c.is_ascii_digit()) { return 0; }
    let step = now / 30_000;
    let mut found = 0;
    for s in step - 1..=step + 1 { if same(code_at(secret, s).as_bytes(), code.as_bytes()) && s > after { found = s; } }
    found
}

fn unescape(s: &str) -> String {
    let b = s.as_bytes();
    let (mut out, mut i) = (vec![], 0);
    while i < b.len() {
        let two = (b[i] == b'%').then(|| s.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok())).flatten();
        if let Some(c) = two { out.push(c); i += 3; } else { out.push(if b[i] == b'+' { b' ' } else { b[i] }); i += 1; }
    }
    String::from_utf8_lossy(&out).into_owned()
}
/// Reads a key typed by hand, or a whole otpauth:// address.
pub fn parse_secret(value: &str) -> Result<String, Fail> {
    let mut text = value.trim().to_string();
    let low = text.to_ascii_lowercase();
    if low.starts_with("otpauth-migration:") { return Err(Fail::Told("secret-export")); }
    if let Some(rest) = low.strip_prefix("otpauth:") {
        let get = |name: &str| text.split_once('?').and_then(|(_, q)| q.split('#').next().unwrap_or("").split('&').find_map(|p| p.split_once('=').filter(|(k, _)| *k == name).map(|(_, v)| unescape(v))));
        let usual = rest.starts_with("//totp/") && get("algorithm").is_none_or(|a| a.eq_ignore_ascii_case("SHA1")) && get("digits").is_none_or(|d| d == "6") && get("period").is_none_or(|p| p == "30");
        if !usual { return Err(Fail::Told("secret-kind")); }
        text = get("secret").unwrap_or_default();
    }
    let text: String = text.chars().filter(|c| !c.is_whitespace() && *c != '=' && *c != '-').collect::<String>().to_uppercase();
    if !(16..=128).contains(&text.len()) || !text.bytes().all(|c| B32.contains(&c)) { return Err(Fail::Told("secret-bad")); }
    Ok(text)
}
/// Lengths as JavaScript counts them, so the page and the PC agree.
pub fn len16(s: &str) -> usize { s.encode_utf16().count() }
/// A clean name and password, or an error the owner can act on.
pub fn check_account(form: &Value) -> Result<(String, String), Fail> {
    let (name, word) = (form["user"].as_str().unwrap_or("").trim(), form["password"].as_str().unwrap_or(""));
    let bad = |c| Err(Fail::Told(c));
    if name.is_empty() || len16(name) > 64 { return bad("name-empty"); }
    if len16(word) < 10 { return bad("pass-short"); }
    if len16(word) > 256 { return bad("pass-long"); }
    if word.chars().collect::<std::collections::HashSet<_>>().len() < 5 { return bad("pass-same"); }
    if len16(name) > 3 && word.to_lowercase().contains(&name.to_lowercase()) { return bad("pass-name"); }
    if form["again"].as_str() != Some(word) { return bad("pass-differ"); }
    Ok((name.into(), word.into()))
}

/// Counts failures. Strangers all share one; a device that signed in before has its own, so they cannot lock it out.
#[derive(Default)]
pub struct Limiter { fails: u32, rounds: u32, until: i64, last: i64 }
impl Limiter {
    pub fn wait(&self, now: i64) -> i64 { (self.until - now).max(0) }
    /// Root never waits longer than five minutes, however often it went wrong.
    pub fn wait_as(&self, root: bool, now: i64) -> i64 { let w = self.wait(now); if root { w.min((self.last + 300_000 - now).max(0)) } else { w } }
    pub fn minutes(&self, root: bool) -> i64 { (self.wait_as(root, now()) + 59_999) / 60_000 }
    pub fn fail(&mut self, now: i64) {
        if now - self.last.max(self.until) > 24 * 3600_000 { *self = Self::default(); }
        self.last = now;
        self.fails += 1;
        if self.fails < 5 { return; }
        self.fails = 0;
        self.until = now + (600_000i64 << self.rounds.min(10)).min(6 * 3600_000);
        self.rounds += 1;
    }
    pub fn ok(&mut self) { (self.fails, self.rounds, self.until) = (0, 0, 0); }
    pub fn pack(&self) -> Value { json!([self.fails, self.rounds, self.until, self.last]) }
    pub fn unpack(v: &Value) -> Self { let n = |i: usize| v[i].as_i64().unwrap_or(0); Self { fails: n(0) as u32, rounds: n(1) as u32, until: n(2), last: n(3) } }
}

fn token() -> (String, String) { let t = base64(&random::<32>(), true); let k = hex(&Sha256::digest(&t)); (t, k) }

/// What a closing has to say about a sign-in that ended.
pub struct Ended { pub user: String, pub from: String }
pub struct Session { pub user: String, device: String, from: String, born: i64, seen: i64, pub left: Option<i64>, pub active: i64, pub sockets: Vec<Arc<Sock>>, pub pending: Option<crate::admin::Pending> }
/// Every device signs in on its own. Kept under a hash of its token, so lookups reveal nothing about tokens.
pub struct Sessions { pub idle: i64, all: Vec<(String, Session)> }
impl Sessions {
    pub fn new(idle: i64) -> Self { Self { idle, all: vec![] } }
    pub fn create(&mut self, user: String, device: String, from: String) -> String {
        let (t, k) = token();
        self.all.push((k, Session { user, device, from, born: now(), seen: now(), left: None, active: now(), sockets: vec![], pending: None }));
        t
    }
    /// The key of a sign-in. `touch` false: only a look, which does not keep it alive.
    pub fn find(&mut self, token: Option<&str>, touch: bool) -> Option<String> {
        self.sweep();
        let key = hex(&Sha256::digest(token?));
        let s = self.get(&key)?;
        if touch { s.seen = now(); }
        s.left = None; // it asks for something, so a page is open
        Some(key)
    }
    pub fn get(&mut self, key: &str) -> Option<&mut Session> { self.all.iter_mut().find(|(k, _)| k == key).map(|(_, s)| s) }
    pub fn sweep(&mut self) {
        let (t, idle) = (now(), self.idle);
        for (_, s) in &mut self.all { s.sockets.retain(|w| !w.gone()); if !s.sockets.is_empty() { s.seen = t; } }
        self.end_where(|_, s| t - s.seen > idle);
    }
    pub fn end_where(&mut self, test: impl Fn(&str, &Session) -> bool) -> Vec<Ended> {
        let mut out = vec![];
        self.all.retain_mut(|(k, s)| {
            if !test(&k[..16], s) { return true; }
            for w in s.sockets.drain(..) { w.close(1000, "signed out"); }
            out.push(Ended { user: std::mem::take(&mut s.user), from: std::mem::take(&mut s.from) });
            false
        });
        if self.all.is_empty() { self.all.shrink_to_fit(); }
        out
    }
    pub fn list(&mut self) -> Vec<Value> {
        self.sweep();
        self.all.iter().map(|(k, s)| json!({ "id": k[..16], "user": s.user, "device": s.device, "from": s.from, "born": s.born, "left": s.left, "watching": !s.sockets.is_empty() })).collect()
    }
    /// For the next version of this program. Only hashes of the tokens are here, so only hashes go.
    pub fn pack(&self) -> Value { self.all.iter().map(|(k, s)| json!([k, s.user, s.device, s.from, s.born, s.seen, s.active])).collect() }
    pub fn unpack(&mut self, v: &Value) {
        let text = |x: &Value| x.as_str().map(String::from);
        self.all = v.as_array().into_iter().flatten().filter_map(|x| {
            let key = text(&x[0]).filter(|k| k.len() == 64 && k.bytes().all(|c| c.is_ascii_hexdigit()))?;
            Some((key, Session { user: text(&x[1])?, device: text(&x[2])?, from: text(&x[3])?, born: x[4].as_i64()?, seen: x[5].as_i64()?, left: None, active: x[6].as_i64()?, sockets: vec![], pending: None }))
        }).collect();
    }
    pub fn keys(&self) -> Vec<String> { self.all.iter().map(|(k, _)| k.clone()).collect() }
    pub fn watching(&self) -> usize { self.all.iter().flat_map(|(_, s)| &s.sockets).filter(|w| !w.gone()).count() }
}

/// Devices that have signed in since this program started. Knowing one still needs the password and the code.
#[derive(Default)]
pub struct Known { order: Vec<String>, all: HashMap<String, Limiter> }
impl Known {
    pub fn add(&mut self) -> String {
        let (t, k) = token();
        self.all.insert(k.clone(), Limiter::default());
        self.order.push(k);
        if self.order.len() > 50 { self.all.remove(&self.order.remove(0)); }
        t
    }
    pub fn pack(&self) -> Value { self.order.iter().filter_map(|k| Some(json!([k, self.all.get(k)?.pack()]))).collect() }
    pub fn unpack(v: &Value) -> Self {
        let mut me = Self::default();
        for x in v.as_array().into_iter().flatten().take(50) { if let Some(k) = x[0].as_str() { me.order.push(k.into()); me.all.insert(k.into(), Limiter::unpack(&x[1])); } }
        me
    }
    pub fn limiter(&mut self, token: Option<&str>) -> Option<&mut Limiter> { self.all.get_mut(&hex(&Sha256::digest(token?))) }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn codes() {
        let s = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"; // RFC 6238
        assert_eq!(code_at(s, 1), "287082");
        assert_eq!((match_code(s, "287082", 0, 59_000), match_code(s, "287082", 1, 59_000), match_code(s, "287082", 0, 200_000)), (1, 0, 0));
        let n = new_secret();
        assert!(n.len() == 32 && parse_secret(&n).unwrap() == n && from_base32(&n).len() == 20);
    }
    #[test]
    fn secrets() {
        assert_eq!(parse_secret(" gezd gnbv-gy3t qojq ").unwrap(), "GEZDGNBVGY3TQOJQ");
        assert_eq!(parse_secret("otpauth://totp/A%20b:c?secret=GEZDGNBVGY3TQOJQ&issuer=x").unwrap(), "GEZDGNBVGY3TQOJQ");
        for (v, c) in [("otpauth-migration://x", "secret-export"), ("otpauth://hotp/a?secret=GEZDGNBVGY3TQOJQ", "secret-kind"), ("otpauth://totp/a?secret=GEZDGNBVGY3TQOJQ&digits=8", "secret-kind"), ("hello", "secret-bad"), ("%", "secret-bad")] {
            assert!(matches!(parse_secret(v), Err(Fail::Told(x)) if x == c), "{v}");
        }
    }
    #[test]
    fn limits() {
        let mut l = Limiter::default();
        for _ in 0..5 { l.fail(1); }
        assert_eq!(l.wait(1), 600_000);
        for _ in 0..5 { l.fail(700_000); }
        assert_eq!(l.wait(700_000), 1_200_000);
        for _ in 0..4 { l.fail(700_000 + 1_200_000 + 25 * 3600_000); }
        assert_eq!(l.wait(700_000 + 1_200_000 + 25 * 3600_000), 0);
    }
    #[test]
    fn base() { assert_eq!((base64(b"a", false), base64(b"ab", true), base64(&[255, 255, 254], false)), ("YQ==".into(), "YWI".into(), "///+".into())); }
}
