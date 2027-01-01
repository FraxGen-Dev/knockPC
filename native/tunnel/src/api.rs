//! Asking Cloudflare for a quick tunnel. Follows cmd/cloudflared/tunnel/quick_tunnel.go of
//! cloudflared (Apache-2.0, Copyright Cloudflare, Inc.); see ../NOTICE.

use crate::util::{base64_decode, Json};
use rustls::pki_types::ServerName;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;

const HOST: &str = "api.trycloudflare.com";
const MOST: u64 = 64 * 1024;

/// The right to one address. Whoever holds the secret can answer for it.
#[derive(Clone)]
pub struct Grant {
    pub id: [u8; 16],
    pub account: String,
    pub secret: Vec<u8>,
    pub hostname: String,
}

async fn connect(tls: Arc<rustls::ClientConfig>) -> Result<TlsStream<TcpStream>, String> {
    let tcp = crate::connect_name(HOST, 443).await?;
    let name = ServerName::try_from(HOST).map_err(|e| e.to_string())?;
    tokio_rustls::TlsConnector::from(tls).connect(name, tcp).await.map_err(|e| format!("{HOST}: {e}"))
}

pub async fn request() -> Result<Grant, String> {
    // The system's root list is enough almost always and costs little. If it is not (Windows adds
    // roots only when its own chain engine is asked), that engine checks the certificate instead.
    // Either way the certificate is checked.
    let mut s = match connect(crate::tls::listed_roots()?).await {
        Ok(s) => s,
        Err(_) => connect(crate::tls::system_verifier()?).await?,
    };
    let ask = format!(
        "POST /tunnel HTTP/1.1\r\nHost: {HOST}\r\nUser-Agent: {}\r\nContent-Type: application/json\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        crate::AGENT
    );
    s.write_all(ask.as_bytes()).await.map_err(|e| e.to_string())?;
    let mut all = Vec::new();
    // A missing TLS goodbye is tolerated: a cut reply cannot pass the JSON parser.
    let read = (&mut s).take(MOST).read_to_end(&mut all).await;
    if let (Err(e), true) = (read, all.is_empty()) {
        return Err(e.to_string());
    }
    parse(&all)
}

pub fn parse(reply: &[u8]) -> Result<Grant, String> {
    let mut heads = [httparse::EMPTY_HEADER; 64];
    let mut head = httparse::Response::new(&mut heads);
    let start = match head.parse(reply) {
        Ok(httparse::Status::Complete(n)) => n,
        _ => return Err("the tunnel service sent an unreadable reply".into()),
    };
    let status = head.code.unwrap_or(0);
    let mut body = reply[start..].to_vec();
    if head.headers.iter().any(|h| h.name.eq_ignore_ascii_case("transfer-encoding")) {
        body = dechunk(&body).ok_or("the tunnel service sent a broken reply")?;
    }
    let refused = || format!("the tunnel service answered {status}");
    let json = std::str::from_utf8(&body).ok().and_then(Json::parse).ok_or_else(refused)?;
    if let Some(Json::List(errors)) = json.get("errors") {
        if let Some(message) = errors.first().and_then(|e| e.get("message")).and_then(Json::text) {
            return Err(format!("{}: {message}", refused()).chars().take(200).collect());
        }
    }
    if !(200..300).contains(&status) || json.get("success") != Some(&Json::Bool(true)) {
        return Err(refused());
    }
    let result = json.get("result").ok_or_else(refused)?;
    let field = |k| result.get(k).and_then(Json::text).ok_or_else(refused);
    let hostname = field("hostname")?.trim_start_matches("https://").to_string();
    // The name goes to the caller as a link, so only a plain trycloudflare name is accepted.
    let plain = hostname.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.');
    if !plain || !hostname.ends_with(".trycloudflare.com") {
        return Err(refused());
    }
    let hex: String = field("id")?.chars().filter(|c| *c != '-').collect();
    if hex.len() != 32 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(refused());
    }
    let mut id = [0; 16];
    for (i, b) in id.iter_mut().enumerate() {
        *b = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).map_err(|_| refused())?;
    }
    Ok(Grant {
        id,
        account: field("account_tag")?.to_string(),
        secret: base64_decode(field("secret")?).ok_or_else(refused)?,
        hostname,
    })
}

fn dechunk(mut body: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let Ok(httparse::Status::Complete((at, size))) = httparse::parse_chunk_size(body) else { return None };
        if size == 0 {
            return Some(out);
        }
        let size = usize::try_from(size).ok()?;
        out.extend_from_slice(body.get(at..at.checked_add(size)?)?);
        body = body.get(at + size + 2..)?;
    }
}
