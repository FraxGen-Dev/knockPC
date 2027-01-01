use crate::proxy::{request_head, response_head, Chunks};
use crate::util::{base64_decode, base64_into, Json};
use crate::{api, rpc};
use bytes::BytesMut;

/// A small repeatable generator, so a failure can be run again.
struct Noise(u64);

impl Noise {
    fn next(&mut self) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 as usize
    }
    /// A copy of `seed` with bytes changed, cut or added.
    fn spoil(&mut self, seed: &[u8]) -> Vec<u8> {
        let mut v = seed.to_vec();
        for _ in 0..1 + self.next() % 8 {
            let at = self.next() % (v.len() + 1);
            match self.next() % 4 {
                0 if at < v.len() => v[at] = self.next() as u8,
                1 => v.insert(at, self.next() as u8),
                2 => v.truncate(at),
                _ if at + 4 <= v.len() => v[at..at + 4].copy_from_slice(&(self.next() as u32).to_le_bytes()),
                _ => v.extend((0..self.next() % 64).map(|i| i as u8)),
            }
        }
        v
    }
}

const ROUNDS: usize = 100_000;

#[test]
fn base64_both_ways() {
    let mut s = String::new();
    base64_into(b"Set-Cookie", &mut s);
    assert_eq!(s, "U2V0LUNvb2tpZQ");
    assert_eq!(base64_decode(&s).unwrap(), b"Set-Cookie");
    assert_eq!(base64_decode("aGk=").unwrap(), b"hi");
    assert!(base64_decode("a").is_none() && base64_decode("!!!!").is_none());
}

#[test]
fn json_survives_anything() {
    let good = br#"{"success":true,"result":{"id":"a","n":[1,-2.5e3,null,"x\u00e9\n"]}}"#;
    assert!(Json::parse(std::str::from_utf8(good).unwrap()).is_some());
    assert!(Json::parse(&"[".repeat(100_000)).is_none());
    assert!(Json::parse("{\"a\":\"\\u12").is_none());
    let mut n = Noise(1);
    for _ in 0..ROUNDS {
        let _ = Json::parse(&String::from_utf8_lossy(&n.spoil(good)));
    }
}

fn service_reply(host: &str) -> Vec<u8> {
    let body = format!(
        r#"{{"success":true,"result":{{"id":"01234567-89ab-cdef-0123-456789abcdef","hostname":"{host}","account_tag":"t","secret":"aGVsbG8="}},"errors":[]}}"#
    );
    format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len()).into_bytes()
}

#[test]
fn service_replies() {
    let good = service_reply("a-b.trycloudflare.com");
    let grant = api::parse(&good).unwrap();
    assert_eq!((grant.hostname.as_str(), &grant.secret[..], grant.id[15]), ("a-b.trycloudflare.com", &b"hello"[..], 0xef));
    assert!(api::parse(&service_reply("evil.example/?.trycloudflare.com")).is_err());
    assert!(api::parse(b"HTTP/1.1 500 X\r\n\r\n<html>").is_err());
    let chunked = b"HTTP/1.1 429 X\r\nTransfer-Encoding: chunked\r\n\r\nffffffffffffffff\r\n";
    assert!(api::parse(chunked).is_err());
    let mut n = Noise(2);
    for _ in 0..ROUNDS / 4 {
        let _ = api::parse(&n.spoil(&good));
    }
}

#[test]
fn control_messages() {
    let register = rpc::register(
        1,
        0,
        &rpc::Register {
            account: "acc",
            secret: b"secret",
            tunnel: &[1; 16],
            client_id: &[2; 16],
            version: "v",
            arch: "a",
            local_ip: &[10, 0, 0, 1],
            attempts: 0,
        },
    );
    for m in [rpc::bootstrap(0), register.clone(), rpc::unregister(2, 0), rpc::finish(1)] {
        assert_eq!(rpc::frame_len(&m), Ok(Some(m.len())));
        assert_eq!(rpc::frame_len(&m[..m.len() - 1]), Ok(None));
        assert_eq!(rpc::reply(&m, 1), Ok(rpc::Reply::Other));
    }
    assert_eq!(rpc::frame_len(&[0xff; 64]), Err(()));
    assert_eq!(rpc::frame_len(&[0, 0, 0, 0, 0xff, 0xff, 0xff, 0x7f]), Err(()));
    let mut n = Noise(3);
    for _ in 0..ROUNDS {
        let m = n.spoil(&register);
        let _ = rpc::frame_len(&m);
        let _ = rpc::reply(&m, 1);
        let random: Vec<u8> = (0..n.next() % 200).map(|_| n.next() as u8 & 0x0f).collect();
        let _ = rpc::reply(&random, 1);
    }
}

#[test]
fn request_heads() {
    let request = http::Request::builder()
        .method("POST")
        .uri("https://x.trycloudflare.com/a?b=1")
        .header("cookie", "a=1")
        .header("cookie", "b=2")
        .header("cf-connecting-ip", "203.0.113.7")
        .header("cf-cloudflared-proxy-connection-upgrade", "x")
        .header("connection", "close")
        .body(())
        .unwrap();
    let (head, chunked) = request_head(&request, false, true);
    let head = String::from_utf8(head).unwrap();
    assert!(chunked);
    assert!(head.starts_with("POST /a?b=1 HTTP/1.1\r\nHost: x.trycloudflare.com\r\n"), "{head}");
    assert!(head.contains("cookie: a=1; b=2\r\n") && head.contains("cf-connecting-ip: 203.0.113.7\r\n"));
    assert!(!head.contains("cf-cloudflared") && head.ends_with("\r\n\r\n"));
}

#[test]
fn response_heads() {
    let good = b"HTTP/1.1 200 OK\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\nContent-Length: 2\r\nCf-Cloudflared-Response-Meta: x\r\n\r\nhi";
    let mut buf = BytesMut::from(&good[..]);
    let head = response_head(&mut buf, false).unwrap().unwrap();
    assert_eq!((head.status, &buf[..]), (200, &b"hi"[..]));
    let packed = head.response.headers()["cf-cloudflared-response-headers"].to_str().unwrap();
    assert_eq!(packed.split(';').count(), 3);
    assert_eq!(head.response.headers()["cf-cloudflared-response-meta"], "{\"src\":\"origin\"}");
    assert!(response_head(&mut BytesMut::from(&vec![b'a'; 100_000][..]), false).is_err());
    let mut n = Noise(4);
    for _ in 0..ROUNDS {
        let _ = response_head(&mut BytesMut::from(&n.spoil(good)[..]), false);
    }
}

#[test]
fn chunked_bodies() {
    let good = b"4\r\nWiki\r\n5;x=y\r\npedia\r\n0\r\nT: 1\r\n\r\n";
    // Fed one byte at a time.
    let (mut chunks, mut buf, mut out) = (Chunks::default(), BytesMut::new(), Vec::new());
    for &b in good {
        buf.extend_from_slice(&[b]);
        while let Some(piece) = chunks.next(&mut buf).unwrap() {
            out.extend_from_slice(&piece);
        }
    }
    assert!(chunks.done && out == b"Wikipedia");
    let mut n = Noise(5);
    for _ in 0..ROUNDS {
        let (mut chunks, mut buf) = (Chunks::default(), BytesMut::from(&n.spoil(good)[..]));
        while let Ok(Some(_)) = chunks.next(&mut buf) {}
    }
}

#[test]
fn a_request_that_hangs_is_asked_again() {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let mut tries = 0;
    let got = rt.block_on(crate::patient(std::time::Duration::from_millis(20), || {
        tries += 1;
        let hang = tries < 3;
        async move { if hang { std::future::pending::<()>().await } "here" }
    }));
    assert_eq!((got, tries), ("here", 3));
}
