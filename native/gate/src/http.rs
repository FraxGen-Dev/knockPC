//! The little of HTTP/1.1 and WebSocket this program needs, on plain threads. Everything from outside is counted before it is kept.
use sha1::{Digest, Sha1};
use std::{io::{self, Read, Write}, net::{Shutdown, TcpStream}, sync::{atomic::{AtomicBool, Ordering::SeqCst}, Arc, Mutex}, time::{Duration, Instant}};

pub const SECURITY: &str = "Content-Security-Policy: default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; connect-src 'self' data:; img-src 'self' data: blob:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nX-Robots-Tag: noindex, nofollow\r\nCross-Origin-Opener-Policy: same-origin\r\nCross-Origin-Resource-Policy: same-origin\r\n";

pub fn bad(why: &'static str) -> io::Error { io::Error::new(io::ErrorKind::InvalidData, why) }

/// One connection, with bytes read too far kept for the next request.
pub struct Conn { pub stream: TcpStream, kept: Vec<u8> }
pub struct Request { pub method: String, pub url: String, heads: Vec<(String, String)>, length: usize }
impl Request {
    pub fn head(&self, name: &str) -> Option<&str> { self.heads.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str()) }
    pub fn length(&self) -> usize { self.length }
    pub fn path(&self) -> &str { self.url.split('?').next().unwrap_or("") }
}

impl Conn {
    pub fn new(stream: TcpStream) -> Self { let _ = stream.set_nodelay(true); let _ = stream.set_write_timeout(Some(Duration::from_secs(30))); Self { stream, kept: vec![] } }
    fn more(&mut self, until: Instant) -> io::Result<()> {
        let left = until.checked_duration_since(Instant::now()).filter(|d| !d.is_zero()).ok_or(io::ErrorKind::TimedOut)?;
        self.stream.set_read_timeout(Some(left))?;
        let mut b = [0; 2048];
        let n = self.stream.read(&mut b)?;
        if n == 0 { return Err(io::ErrorKind::UnexpectedEof.into()); }
        self.kept.extend_from_slice(&b[..n]);
        Ok(())
    }
    /// The next request's head. Waits a while for it to begin, then only briefly for it to end.
    pub fn request(&mut self) -> io::Result<Request> {
        if self.kept.is_empty() { self.more(Instant::now() + Duration::from_secs(20))?; }
        let until = Instant::now() + Duration::from_secs(10);
        let end = loop {
            if let Some(at) = self.kept.windows(4).position(|w| w == b"\r\n\r\n") { break at; }
            if self.kept.len() > 16 << 10 { return Err(bad("head too long")); }
            self.more(until)?;
        };
        let head = String::from_utf8_lossy(&self.kept[..end]).into_owned();
        self.kept.drain(..end + 4);
        let mut lines = head.split("\r\n");
        let mut first = lines.next().unwrap_or("").split(' ');
        let (Some(method), Some(url), Some("HTTP/1.1"), None) = (first.next(), first.next(), first.next(), first.next()) else { return Err(bad("first line")) };
        let mut heads = vec![];
        for l in lines {
            let (n, v) = l.split_once(':').ok_or(bad("header"))?;
            if n.is_empty() || n.bytes().any(|c| !(c.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&c))) || v.bytes().any(|c| c < 32 && c != 9 || c == 127) { return Err(bad("header")); }
            heads.push((n.to_ascii_lowercase(), v.trim().to_string()));
        }
        let once = |name: &str| heads.iter().filter(|(n, _)| n == name).count() < 2;
        // Two readings of where a request ends are how one is smuggled inside another.
        if !once("content-length") || !once("host") || heads.iter().any(|(n, _)| n == "transfer-encoding") { return Err(bad("length")); }
        let length = match heads.iter().find(|(n, _)| n == "content-length") { None => 0, Some((_, v)) if v.len() < 9 && v.bytes().all(|c| c.is_ascii_digit()) && !v.is_empty() => v.parse().unwrap_or(usize::MAX), _ => return Err(bad("length")) };
        // Several cookie headers are one list.
        let cookies = heads.iter().filter(|(n, _)| n == "cookie").map(|(_, v)| v.as_str()).collect::<Vec<_>>().join("; ");
        heads.retain(|(n, _)| n != "cookie");
        heads.push(("cookie".into(), cookies));
        Ok(Request { method: method.into(), url: url.into(), heads, length })
    }
    /// The body, unless it is larger than `max`. An error here ends the connection, so nothing unread is taken for a request.
    pub fn body(&mut self, req: &mut Request, max: usize) -> io::Result<Vec<u8>> {
        if req.length > max { return Err(bad("too large")); }
        let until = Instant::now() + Duration::from_secs(15);
        while self.kept.len() < req.length { self.more(until)?; }
        let rest = self.kept.split_off(req.length);
        req.length = 0;
        Ok(std::mem::replace(&mut self.kept, rest))
    }
    /// A body handed on as it comes, never kept whole. Each wait is limited, not the whole: a phone may be slow.
    pub fn pour(&mut self, req: &mut Request, mut to: impl FnMut(&[u8]) -> io::Result<()>) -> io::Result<()> {
        let n = self.kept.len().min(req.length);
        to(&self.kept[..n])?;
        self.kept.drain(..n);
        req.length -= n;
        let mut b = vec![0; 64 << 10];
        self.stream.set_read_timeout(Some(Duration::from_secs(30)))?;
        while req.length > 0 {
            let room = b.len().min(req.length);
            let n = self.stream.read(&mut b[..room])?;
            if n == 0 { return Err(io::ErrorKind::UnexpectedEof.into()); }
            to(&b[..n])?;
            req.length -= n;
        }
        Ok(())
    }
    /// The head of a long answer; the caller writes the body itself.
    pub fn begin(&mut self, kind: &str, extra: &str, length: u64) -> io::Result<()> { self.stream.write_all(format!("HTTP/1.1 200 OK\r\n{SECURITY}Cache-Control: no-store\r\nContent-Type: {kind}\r\nContent-Length: {length}\r\n{extra}\r\n").as_bytes()) }
    pub fn unread(&self, req: &Request) -> bool { req.length > 0 }
    /// `extra` are whole header lines.
    pub fn reply(&mut self, status: u16, kind: &str, extra: &str, body: &[u8], stay: bool) -> io::Result<()> {
        let word = match status { 200 => "OK", 400 => "Bad Request", 401 => "Unauthorized", 403 => "Forbidden", 404 => "Not Found", 405 => "Method Not Allowed", 429 => "Too Many Requests", _ => "Error" };
        let cache = if extra.contains("Cache-Control") { "" } else { "Cache-Control: no-store\r\n" };
        let security = if extra.contains("Content-Security-Policy") { SECURITY.split_once("\r\n").map_or("", |s| s.1) } else { SECURITY }; // a page with its own rules
        let mut out = format!("HTTP/1.1 {status} {word}\r\n{security}{cache}Content-Type: {kind}\r\nContent-Length: {}\r\n{extra}{}\r\n", body.len(), if stay { "" } else { "Connection: close\r\n" }).into_bytes();
        if body.len() < 4096 { out.extend_from_slice(body); return self.stream.write_all(&out); }
        self.stream.write_all(&out)?;
        self.stream.write_all(body)
    }
}

/// The writing side of a WebSocket, shared by everything that has something to say to the page.
pub struct Sock { out: Mutex<TcpStream>, raw: TcpStream, gone: AtomicBool }
impl Sock {
    pub fn gone(&self) -> bool { self.gone.load(SeqCst) }
    /// Waits while the line is slow; that is what makes the helper wait too.
    pub fn send(&self, parts: &[&[u8]]) -> io::Result<()> { if self.gone() { return Err(io::ErrorKind::NotConnected.into()); } self.frame(2, parts) }
    fn frame(&self, op: u8, parts: &[&[u8]]) -> io::Result<()> {
        let n: usize = parts.iter().map(|p| p.len()).sum();
        let mut h = [0x80 | op, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        let used = if n < 126 { h[1] = n as u8; 2 } else if n < 65536 { h[1] = 126; h[2..4].copy_from_slice(&(n as u16).to_be_bytes()); 4 } else { h[1] = 127; h[2..10].copy_from_slice(&(n as u64).to_be_bytes()); 10 };
        let mut out = self.out.lock().unwrap();
        let sent = if n < 1400 { let mut b = [0; 1410]; b[..used].copy_from_slice(&h[..used]); let mut at = used; for p in parts { b[at..at + p.len()].copy_from_slice(p); at += p.len(); } out.write_all(&b[..at]) }
            else { out.write_all(&h[..used]).and_then(|_| parts.iter().try_for_each(|p| out.write_all(p))) };
        if sent.is_err() { self.cut(); } // half a message cannot be taken back
        sent
    }
    pub fn cut(&self) { self.gone.store(true, SeqCst); let _ = self.raw.shutdown(Shutdown::Both); }
    /// Says goodbye and hangs up a second later, whether or not the other side agrees. From here on nothing more is taken from it.
    pub fn close(self: &Arc<Self>, code: u16, why: &'static str) {
        if self.gone.swap(true, SeqCst) { return; }
        let me = self.clone();
        let bye = move || {
            if let Ok(mut out) = me.out.try_lock() {
                let _ = out.set_write_timeout(Some(Duration::from_millis(500)));
                let mut m = vec![0x88, 2 + why.len() as u8];
                m.extend_from_slice(&code.to_be_bytes());
                m.extend_from_slice(why.as_bytes());
                let _ = out.write_all(&m);
            }
            std::thread::sleep(Duration::from_millis(700));
            me.cut();
        };
        if crate::small(bye).is_none() { self.cut(); }
    }
}

pub enum Got { Text(Vec<u8>), Bytes(Vec<u8>) }
/// The reading side. Gives whole messages; answers pings itself.
pub struct Ws { conn: Conn, pub sock: Arc<Sock>, max: usize }
impl Ws {
    pub fn accept(mut conn: Conn, req: &Request, max: usize) -> io::Result<Ws> {
        let key = req.head("sec-websocket-key").filter(|k| k.len() == 24).ok_or(bad("no key"))?;
        let has = |n: &str, w: &str| req.head(n).is_some_and(|v| v.split(',').any(|x| x.trim().eq_ignore_ascii_case(w)));
        if req.method != "GET" || !has("upgrade", "websocket") || !has("connection", "upgrade") || req.head("sec-websocket-version") != Some("13") { return Err(bad("not a websocket")); }
        let yes = crate::auth::base64(&Sha1::digest(format!("{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11")), false);
        conn.stream.write_all(format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {yes}\r\n\r\n").as_bytes())?;
        let sock = Arc::new(Sock { out: Mutex::new(conn.stream.try_clone()?), raw: conn.stream.try_clone()?, gone: AtomicBool::new(false) });
        Ok(Ws { conn, sock, max })
    }
    fn need(&mut self, n: usize) -> io::Result<()> {
        // A ping after half a minute of silence, the end after a whole one.
        let mut asked = false;
        while self.conn.kept.len() < n {
            match self.conn.more(Instant::now() + Duration::from_secs(30)) {
                Err(e) if matches!(e.kind(), io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock) && !asked => { asked = true; self.sock.frame(9, &[])?; }
                r => r?,
            }
        }
        Ok(())
    }
    pub fn next(&mut self) -> io::Result<Got> {
        let (mut whole, mut kind) = (vec![], 0);
        loop {
            self.need(2)?;
            let (a, b) = (self.conn.kept[0], self.conn.kept[1]);
            let (fin, op) = (a & 0x80 != 0, a & 15);
            if a & 0x70 != 0 || b & 0x80 == 0 { return Err(bad("frame")); } // a browser always masks
            let (mut head, mut n) = (2, (b & 127) as usize);
            if n == 126 { self.need(4)?; n = u16::from_be_bytes([self.conn.kept[2], self.conn.kept[3]]) as usize; head = 4; }
            else if n == 127 { self.need(10)?; n = usize::try_from(u64::from_be_bytes(self.conn.kept[2..10].try_into().unwrap())).map_err(|_| bad("frame"))?; head = 10; }
            if n > self.max || whole.len() + n > self.max || op >= 8 && (n > 125 || !fin) { return Err(bad("frame")); }
            self.need(head + 4 + n)?;
            let mask: [u8; 4] = self.conn.kept[head..head + 4].try_into().unwrap();
            let body: Vec<u8> = self.conn.kept[head + 4..head + 4 + n].iter().enumerate().map(|(i, c)| c ^ mask[i & 3]).collect();
            self.conn.kept.drain(..head + 4 + n);
            if self.sock.gone() { return Err(io::ErrorKind::NotConnected.into()); }
            match (op, kind) {
                (1 | 2, 0) => kind = op,
                (0, 1 | 2) => {}
                (8, _) => { self.sock.close(1000, ""); return Err(io::ErrorKind::ConnectionAborted.into()); }
                (9, _) => { self.sock.frame(10, &[&body])?; continue; }
                (10, _) => continue,
                _ => return Err(bad("frame")),
            }
            if whole.is_empty() { whole = body } else { whole.extend_from_slice(&body) }
            if fin { return Ok(if kind == 1 { Got::Text(whole) } else { Got::Bytes(whole) }); }
        }
    }
}
