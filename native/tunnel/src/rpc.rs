//! The few Cap'n Proto RPC messages of the control stream: register a connection, unregister it.
//! Layouts follow tunnelrpc/proto/tunnelrpc.capnp of cloudflared (Apache-2.0, Copyright Cloudflare, Inc.)
//! and rpc.capnp of Cap'n Proto (MIT); see ../NOTICE.

const REGISTRATION_SERVER: u64 = 0xf716_95ec_7fe8_5497;
const MOST: usize = 64 * 1024;

const MSG_UNIMPLEMENTED: u16 = 0;
const MSG_ABORT: u16 = 1;
const MSG_CALL: u16 = 2;
const MSG_RETURN: u16 = 3;
const MSG_FINISH: u16 = 4;
const MSG_BOOTSTRAP: u16 = 8;

/// One-segment message being written. A struct is (first data word, data words).
struct Build {
    b: Vec<u8>,
}

impl Build {
    fn alloc(&mut self, words: usize) -> usize {
        let at = self.b.len() / 8;
        self.b.resize(self.b.len() + words * 8, 0);
        at
    }
    fn put(&mut self, at_byte: usize, bytes: &[u8]) {
        self.b[at_byte..at_byte + bytes.len()].copy_from_slice(bytes);
    }
    fn pointer(&mut self, slot: usize, target: usize, kind: u32, high: u32) {
        let offset = (target as i64 - slot as i64 - 1) as i32;
        self.put(slot * 8, &(((offset << 2) as u32) | kind).to_le_bytes());
        self.put(slot * 8 + 4, &high.to_le_bytes());
    }
    fn structure(&mut self, slot: usize, data: usize, pointers: usize) -> usize {
        let at = self.alloc(data + pointers);
        self.pointer(slot, at, 0, data as u32 | (pointers as u32) << 16);
        at
    }
    fn bytes(&mut self, slot: usize, value: &[u8]) {
        let at = self.alloc(value.len().div_ceil(8));
        self.put(at * 8, value);
        self.pointer(slot, at, 1, 2 | (value.len() as u32) << 3);
    }
    fn text(&mut self, slot: usize, value: &str) {
        let mut v = value.as_bytes().to_vec();
        v.push(0);
        self.bytes(slot, &v);
    }
    /// Starts an rpc Message holding a struct of the given size; returns that struct's first word.
    fn message(kind: u16, data: usize, pointers: usize) -> (Build, usize) {
        let mut b = Build { b: Vec::with_capacity(512) };
        let root = b.alloc(1);
        let msg = b.structure(root, 1, 1);
        b.put(msg * 8, &kind.to_le_bytes());
        let inner = b.structure(msg + 1, data, pointers);
        (b, inner)
    }
    fn frame(self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.b.len() + 8);
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&((self.b.len() / 8) as u32).to_le_bytes());
        out.extend_from_slice(&self.b);
        out
    }
}

pub fn bootstrap(question: u32) -> Vec<u8> {
    let (mut b, at) = Build::message(MSG_BOOTSTRAP, 1, 1);
    b.put(at * 8, &question.to_le_bytes());
    b.frame()
}

/// A call on the capability that the bootstrap (question `boot`) will return.
fn call(question: u32, boot: u32, method: u16, data: usize, pointers: usize) -> (Build, usize) {
    let (mut b, at) = Build::message(MSG_CALL, 3, 3);
    b.put(at * 8, &question.to_le_bytes());
    b.put(at * 8 + 4, &method.to_le_bytes());
    b.put(at * 8 + 8, &REGISTRATION_SERVER.to_le_bytes());
    let target = b.structure(at + 3, 1, 1);
    b.put(target * 8 + 4, &1u16.to_le_bytes()); // promisedAnswer
    let promised = b.structure(target + 1, 1, 1);
    b.put(promised * 8, &boot.to_le_bytes());
    let payload = b.structure(at + 4, 0, 2);
    let params = b.structure(payload, data, pointers);
    (b, params)
}

pub struct Register<'a> {
    pub account: &'a str,
    pub secret: &'a [u8],
    pub tunnel: &'a [u8; 16],
    pub client_id: &'a [u8; 16],
    pub version: &'a str,
    pub arch: &'a str,
    pub local_ip: &'a [u8],
    pub attempts: u8,
}

pub fn register(question: u32, boot: u32, r: &Register) -> Vec<u8> {
    let (mut b, params) = call(question, boot, 0, 1, 3);
    // connIndex stays 0: a quick tunnel uses one connection.
    let auth = b.structure(params + 1, 0, 2);
    b.text(auth, r.account);
    b.bytes(auth + 1, r.secret);
    b.bytes(params + 2, r.tunnel);
    let options = b.structure(params + 3, 1, 2);
    b.put(options * 8 + 2, &[r.attempts]);
    let client = b.structure(options + 1, 0, 4);
    b.bytes(client, r.client_id);
    b.text(client + 2, r.version);
    b.text(client + 3, r.arch);
    b.bytes(options + 2, r.local_ip);
    b.frame()
}

pub fn unregister(question: u32, boot: u32) -> Vec<u8> {
    call(question, boot, 1, 0, 0).0.frame()
}

pub fn finish(question: u32) -> Vec<u8> {
    let (mut b, at) = Build::message(MSG_FINISH, 1, 0);
    b.put(at * 8, &question.to_le_bytes());
    b.frame()
}

/// Length of the first whole message in `buf`, None if more bytes are needed.
pub fn frame_len(buf: &[u8]) -> Result<Option<usize>, ()> {
    let Some(count) = word32(buf, 0) else { return Ok(None) };
    let count = count as usize + 1;
    if count > 16 {
        return Err(());
    }
    let mut total = (4 + 4 * count).div_ceil(8) * 8;
    for i in 0..count {
        let Some(words) = word32(buf, 4 + 4 * i) else { return Ok(None) };
        total = total.saturating_add((words as usize).saturating_mul(8));
    }
    if total > MOST {
        return Err(());
    }
    Ok((buf.len() >= total).then_some(total))
}

fn word32(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

/// A received message. Every read is bounds checked and a bad pointer reads as absent.
struct Message<'a> {
    segments: Vec<&'a [u8]>,
}

#[derive(Clone, Copy)]
struct Struct {
    seg: usize,
    data: usize,
    data_words: usize,
    pointers: usize,
}

impl<'a> Message<'a> {
    fn read(frame: &'a [u8]) -> Option<Self> {
        let count = word32(frame, 0)? as usize + 1;
        if count > 16 {
            return None;
        }
        let mut at = (4 + 4 * count).div_ceil(8) * 8;
        let mut segments = Vec::with_capacity(count);
        for i in 0..count {
            let len = (word32(frame, 4 + 4 * i)? as usize).checked_mul(8)?;
            segments.push(frame.get(at..at.checked_add(len)?)?);
            at += len;
        }
        Some(Message { segments })
    }
    fn word(&self, seg: usize, at: usize) -> Option<u64> {
        let s = self.segments.get(seg)?;
        let byte = at.checked_mul(8)?;
        Some(u64::from_le_bytes(s.get(byte..byte.checked_add(8)?)?.try_into().ok()?))
    }
    /// Resolves far pointers: gives the segment, the target word and the describing word.
    fn follow(&self, seg: usize, slot: usize) -> Option<(usize, usize, u64)> {
        let p = self.word(seg, slot)?;
        if p == 0 {
            return None;
        }
        let target = |at: usize, p: u64| {
            let t = at as i64 + 1 + ((p as u32 as i32) >> 2) as i64;
            usize::try_from(t).ok()
        };
        if p & 3 != 2 {
            return Some((seg, target(slot, p)?, p));
        }
        let (double, pad, other) = (p & 4 != 0, (p as u32 >> 3) as usize, (p >> 32) as usize);
        let first = self.word(other, pad)?;
        if !double {
            if first & 3 == 2 {
                return None;
            }
            return Some((other, target(pad, first)?, first));
        }
        let tag = self.word(other, pad + 1)?;
        if first & 7 != 2 {
            return None;
        }
        Some(((first >> 32) as usize, (first as u32 >> 3) as usize, tag))
    }
    fn structure(&self, seg: usize, slot: usize) -> Option<Struct> {
        let (seg, data, p) = self.follow(seg, slot)?;
        if p & 3 != 0 {
            return None;
        }
        let (data_words, pointers) = ((p >> 32) as u16 as usize, (p >> 48) as usize);
        let end = data.checked_add(data_words + pointers)?;
        (end <= self.segments.get(seg)?.len() / 8).then_some(Struct { seg, data, data_words, pointers })
    }
    fn child(&self, s: Struct, i: usize) -> Option<Struct> {
        (i < s.pointers).then(|| self.structure(s.seg, s.data + s.data_words + i))?
    }
    fn bytes(&self, s: Struct, i: usize) -> Option<&'a [u8]> {
        if i >= s.pointers {
            return None;
        }
        let (seg, at, p) = self.follow(s.seg, s.data + s.data_words + i)?;
        if p & 3 != 1 || (p >> 32) & 7 != 2 {
            return None;
        }
        let from = at.checked_mul(8)?;
        self.segments.get(seg)?.get(from..from.checked_add((p >> 35) as usize)?)
    }
    fn text(&self, s: Struct, i: usize) -> String {
        let b = self.bytes(s, i).unwrap_or_default();
        String::from_utf8_lossy(b.strip_suffix(&[0]).unwrap_or(b)).chars().take(200).collect()
    }
    /// Fields past the end of a struct read as zero, which is how Cap'n Proto grows.
    fn data(&self, s: Struct, word: usize) -> u64 {
        if word < s.data_words { self.word(s.seg, s.data + word).unwrap_or(0) } else { 0 }
    }
}

#[derive(Debug, PartialEq)]
pub enum Reply {
    /// Where the connection landed (an airport code).
    Registered(String),
    Refused { cause: String, retry: bool },
    /// A return for some question, with nothing of interest in it.
    Returned(u32),
    Other,
}

/// Reads one whole frame. `register` is the question number of the register call.
pub fn reply(frame: &[u8], register: u32) -> Result<Reply, String> {
    let bad = || "unreadable message on the control stream".to_string();
    let m = Message::read(frame).ok_or_else(bad)?;
    let msg = m.structure(0, 0).ok_or_else(bad)?;
    let inner = m.child(msg, 0);
    match m.data(msg, 0) as u16 {
        MSG_RETURN => {
            let r = inner.ok_or_else(bad)?;
            let head = m.data(r, 0);
            let answer = head as u32;
            match (head >> 48) as u16 {
                0 if answer == register => {
                    let payload = m.child(r, 0).ok_or_else(bad)?;
                    let results = m.child(payload, 0).ok_or_else(bad)?;
                    let response = m.child(results, 0).ok_or_else(bad)?;
                    let detail = m.child(response, 0).ok_or_else(bad)?;
                    match m.data(response, 0) as u16 {
                        1 => Ok(Reply::Registered(m.text(detail, 1))),
                        0 => Ok(Reply::Refused { cause: m.text(detail, 0), retry: m.data(detail, 1) & 1 != 0 }),
                        _ => Err(bad()),
                    }
                }
                1 if answer == register => {
                    let e = m.child(r, 0).ok_or_else(bad)?;
                    Ok(Reply::Refused { cause: m.text(e, 0), retry: true })
                }
                _ => Ok(Reply::Returned(answer)),
            }
        }
        MSG_ABORT => Err(format!("the edge aborted: {}", inner.map(|e| m.text(e, 0)).unwrap_or_default())),
        MSG_UNIMPLEMENTED => Err("the edge does not understand this client".into()),
        _ => Ok(Reply::Other),
    }
}
