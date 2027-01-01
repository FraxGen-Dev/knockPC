//! Remote Desktop for a locked PC: the small opening exchange of IronRDP's browser client (RDCleanPath, DER), then bytes both ways over TLS.
use crate::{http::{bad, Got, Sock, Ws}, App};
use rustls::{client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier}, crypto::{ring, verify_tls12_signature, verify_tls13_signature, CryptoProvider}, pki_types::{CertificateDer, ServerName, UnixTime}, ClientConfig, ClientConnection, DigitallySignedStruct, SignatureScheme};
use serde_json::json;
use std::{io::{self, Read, Write}, net::{Shutdown, TcpStream}, sync::{Arc, Mutex}, time::Duration};

const HOST: &str = "127.0.0.1";
const VERSION: [u8; 4] = [0x02, 0x02, 0x0d, 0x3e]; // INTEGER 3390

fn tlv(tag: u8, parts: &[&[u8]]) -> Vec<u8> {
    let body = parts.concat();
    let n = body.len();
    let mut out = if n < 128 { vec![tag, n as u8] } else if n < 256 { vec![tag, 0x81, n as u8] } else { vec![tag, 0x82, (n >> 8) as u8, n as u8] };
    out.extend(body);
    out
}
/// One element and what follows it; nothing when more bytes are needed.
fn read_tlv(b: &[u8]) -> io::Result<Option<(u8, &[u8], &[u8])>> {
    if b.len() < 2 { return Ok(None); }
    let (mut n, mut at) = (b[1] as usize, 2);
    if n & 0x80 != 0 {
        let more = n & 0x7f;
        if !(1..=2).contains(&more) { return Err(bad("bad length")); }
        if b.len() < 2 + more { return Ok(None); }
        n = b[2..2 + more].iter().fold(0, |n, c| n << 8 | *c as usize);
        at += more;
    }
    Ok((b.len() >= at + n).then(|| (b[0], &b[at..at + n], &b[at + n..])))
}
/// The client's X.224 request, or nothing when the message is incomplete.
pub fn parse_request(b: &[u8]) -> io::Result<Option<Vec<u8>>> {
    if b.first().is_some_and(|c| *c != 0x30) { return Err(bad("not a request")); }
    let Some((_, mut body, rest)) = read_tlv(b)? else { return Ok(None) };
    if !rest.is_empty() { return Err(bad("trailing bytes")); }
    let (mut x224, mut version) = (None, false);
    while !body.is_empty() {
        let (tag, field, rest) = read_tlv(body)?.ok_or(bad("truncated field"))?;
        if tag == 0xa0 { version = field == VERSION; }
        if tag == 0xa6 { x224 = Some(read_tlv(field)?.filter(|f| f.0 == 4).ok_or(bad("bad x224 field"))?.1.to_vec()); }
        body = rest;
    }
    x224.filter(|_| version).map(Some).ok_or(bad("unsupported request"))
}
fn response(x224: &[u8], cert: &[u8]) -> Vec<u8> { tlv(0x30, &[&tlv(0xa0, &[&VERSION]), &tlv(0xa6, &[&tlv(4, &[x224])]), &tlv(0xa7, &[&tlv(0x30, &[&tlv(4, &[cert])])]), &tlv(0xa9, &[&tlv(0x0c, &[HOST.as_bytes()])])]) }
fn error(code: u8) -> Vec<u8> { tlv(0x30, &[&tlv(0xa0, &[&VERSION]), &tlv(0xa1, &[&tlv(0x30, &[&tlv(0xa0, &[&tlv(2, &[&[code]])])])])]) }

/// Remote Desktop uses a self-signed certificate. The hop stays on this PC, and the browser's own sign-in to Windows is bound to this certificate's key.
#[derive(Debug)]
struct OwnPc(Arc<CryptoProvider>);
impl ServerCertVerifier for OwnPc {
    fn verify_server_cert(&self, _: &CertificateDer, _: &[CertificateDer], _: &ServerName, _: &[u8], _: UnixTime) -> Result<ServerCertVerified, rustls::Error> { Ok(ServerCertVerified::assertion()) }
    fn verify_tls12_signature(&self, m: &[u8], c: &CertificateDer, d: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> { verify_tls12_signature(m, c, d, &self.0.signature_verification_algorithms) }
    fn verify_tls13_signature(&self, m: &[u8], c: &CertificateDer, d: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> { verify_tls13_signature(m, c, d, &self.0.signature_verification_algorithms) }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> { self.0.signature_verification_algorithms.supported_schemes() }
}
struct Target { tls: Mutex<ClientConnection>, out: Mutex<TcpStream> }
impl Target {
    /// Packed under one lock and sent under another, so a slow send never keeps the reader waiting.
    fn flush(&self) -> io::Result<()> {
        let mut out = self.out.lock().unwrap();
        let mut b = vec![];
        { let mut t = self.tls.lock().unwrap(); while t.wants_write() { t.write_tls(&mut b)?; } }
        out.write_all(&b)
    }
    fn send(&self, data: &[u8]) -> io::Result<()> { for part in data.chunks(32 << 10) { self.tls.lock().unwrap().writer().write_all(part)?; self.flush()?; } Ok(()) }
}

type Opened = (Arc<Target>, TcpStream, Vec<u8>, Vec<u8>);
/// Connects to Remote Desktop and finishes its opening exchange.
fn open(x224: &[u8]) -> Result<Opened, (u8, String)> {
    let far = |e: io::Error| (103, e.to_string());
    let mut raw = TcpStream::connect_timeout(&([127, 0, 0, 1], 3389).into(), Duration::from_secs(5)).map_err(far)?;
    let _ = raw.set_nodelay(true);
    raw.set_read_timeout(Some(Duration::from_secs(10))).map_err(far)?;
    raw.write_all(x224).map_err(far)?;
    let mut got = vec![0; 4];
    raw.read_exact(&mut got).map_err(far)?;
    let size = u16::from_be_bytes([got[2], got[3]]) as usize;
    if got[0] != 3 || !(7..=1024).contains(&size) { return Err((2, "unexpected reply".into())); }
    got.resize(size, 0);
    raw.read_exact(&mut got[4..]).map_err(far)?;
    // Byte 11 is 2 for an accepted negotiation; the protocol after it must not be plain RDP.
    if size < 19 || got[11] != 2 || got[15..19] == [0; 4] { return Err((2, "security negotiation refused".into())); }
    let bad_tls = |e: String| (105, e);
    #[allow(deprecated)] // the hop stays on this PC
    let ring = Arc::new(ring::default_provider());
    let mut config = ClientConfig::builder_with_provider(ring.clone()).with_safe_default_protocol_versions().map_err(|e| bad_tls(e.to_string()))?.dangerous().with_custom_certificate_verifier(Arc::new(OwnPc(ring))).with_no_client_auth();
    config.enable_sni = false;
    let mut tls = ClientConnection::new(Arc::new(config), ServerName::from(std::net::IpAddr::from([127, 0, 0, 1]))).map_err(|e| bad_tls(e.to_string()))?;
    while tls.is_handshaking() { tls.complete_io(&mut raw).map_err(|e| bad_tls(e.to_string()))?; }
    let cert = tls.peer_certificates().and_then(|c| c.first()).map(|c| c.to_vec()).ok_or((105, "no certificate".to_string()))?;
    raw.set_read_timeout(None).map_err(far)?;
    let out = raw.try_clone().map_err(far)?;
    Ok((Arc::new(Target { tls: Mutex::new(tls), out: Mutex::new(out) }), raw, got, cert))
}

pub fn relay(app: &App, mut ws: Ws) {
    let sock = ws.sock.clone();
    let mut first = vec![];
    let mut next = || ws.next().map(|m| match m { Got::Text(b) | Got::Bytes(b) => b });
    let x224 = loop {
        let Ok(data) = next() else { return };
        first.extend(data);
        if first.len() > 8192 { return sock.close(1009, ""); }
        match parse_request(&first) { Ok(None) => {} Ok(Some(x)) => break Ok(x), Err(e) => break Err((1, e.to_string())) }
    };
    // Another program could be waiting on the port of a Remote Desktop that is switched off.
    let opened = x224.and_then(|x| if crate::os::remote_desktop_runs() { open(&x) } else { Err((1, "the Remote Desktop service is not running".into())) });
    let (target, mut raw, x224, cert) = match opened {
        Ok(o) => o,
        Err((code, text)) => { app.log("solo.bad", json!({ "text": text })); let _ = sock.send(&[&error(code)]); return sock.close(1000, "") }
    };
    // The address in the request was ignored: this gate leads to this PC only.
    if sock.send(&[&response(&x224, &cert)]).is_err() { return; }
    let Ok(stop) = raw.try_clone() else { return };
    let back = crate::small({ let (target, sock) = (target.clone(), sock.clone()); move || { let _ = down(&target, &mut raw, &sock); sock.close(1000, ""); } });
    while let Ok(data) = next() { if target.send(&data).is_err() { break; } }
    let _ = stop.shutdown(Shutdown::Both);
    if let Some(b) = back { let _ = b.join(); }
}
fn down(target: &Target, raw: &mut TcpStream, sock: &Sock) -> io::Result<()> {
    let (mut packed, mut plain) = ([0; 16 << 10], vec![0; 32 << 10]);
    let mut n = 0; // the handshake may have brought data along
    loop {
        let mut part = &packed[..n];
        loop {
            let (had, answer) = {
                let mut t = target.tls.lock().unwrap();
                if !part.is_empty() { t.read_tls(&mut part)?; t.process_new_packets().map_err(|_| bad("tls"))?; }
                let had = match t.reader().read(&mut plain) { Ok(0) => return Ok(()), Ok(n) => n, Err(e) if e.kind() == io::ErrorKind::WouldBlock => 0, Err(e) => return Err(e) };
                (had, t.wants_write())
            };
            if answer { target.flush()?; }
            if had > 0 { sock.send(&[&plain[..had]])?; } else if part.is_empty() { break; }
        }
        n = raw.read(&mut packed)?;
        if n == 0 { return Ok(()); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn handshakes() {
        let ask = tlv(0x30, &[&tlv(0xa0, &[&VERSION]), &tlv(0xa2, &[&tlv(0x0c, &[b"evil:22"])]), &tlv(0xa6, &[&tlv(4, &[&[7; 200]])])]);
        assert_eq!(parse_request(&ask).unwrap().unwrap(), [7; 200]);
        for n in 0..ask.len() { assert!(parse_request(&ask[..n]).unwrap().is_none()); }
        let old = tlv(0x30, &[&tlv(0xa0, &[&[2, 1, 1]]), &tlv(0xa6, &[&tlv(4, &[&[1]])])]);
        for b in [&[0x31, 0][..], &[0x30, 0x84, 0, 0], &[0x30, 2, 0xa0, 9], &[0x30, 0], &[0x30, 0, 0], &old] { assert!(parse_request(b).is_err(), "{b:?}"); }
    }
}
