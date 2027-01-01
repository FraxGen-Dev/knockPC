//! Hands one stream from the edge to the local HTTP/1.1 server, with back-pressure both ways.
//! Header serialisation and the response meta header follow connection/header.go and http2.go of
//! cloudflared (Apache-2.0, Copyright Cloudflare, Inc.).

use crate::util::base64_into;
use bytes::{Buf, Bytes, BytesMut};
use h2::{server::SendResponse, RecvStream, SendStream};
use http::{header, Method, Request, Response};
use std::future::poll_fn;
use std::net::SocketAddr;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{
    tcp::{OwnedReadHalf, OwnedWriteHalf},
    TcpStream,
};
use tokio::time::timeout;

const HEAD_LIMIT: usize = 64 * 1024;
const PIECE: usize = 16 * 1024;
const META: &str = "cf-cloudflared-response-meta";
const HEADERS: &str = "cf-cloudflared-response-headers";

/// Which side broke: only a broken visitor side makes the answer pointless.
enum Broke {
    Visitor,
    Local,
}

pub async fn handle(request: Request<RecvStream>, mut respond: SendResponse<Bytes>, target: SocketAddr) {
    if pass(request, &mut respond, target).await.is_none() {
        // Nothing was sent yet if this succeeds; otherwise the stream is already reset.
        let mut failed = Response::new(());
        *failed.status_mut() = http::StatusCode::BAD_GATEWAY;
        failed.headers_mut().insert(META, http::HeaderValue::from_static("{\"src\":\"cloudflared\"}"));
        let _ = respond.send_response(failed, true);
    }
}

/// The HTTP/1.1 request head; the second value says whether the body must be sent chunked.
pub fn request_head<T>(request: &Request<T>, websocket: bool, has_body: bool) -> (Vec<u8>, bool) {
    let mut head = Vec::with_capacity(1024);
    let mut line = |name: &str, value: &[u8]| {
        head.extend_from_slice(name.as_bytes());
        head.extend_from_slice(b": ");
        head.extend_from_slice(value);
        head.extend_from_slice(b"\r\n");
    };
    let host = request.uri().authority().map(|a| a.as_str().as_bytes()).or_else(|| request.headers().get(header::HOST).map(|v| v.as_bytes()));
    line("Host", host.unwrap_or(b"localhost"));
    let mut cookies: Vec<u8> = Vec::new();
    for (name, value) in request.headers() {
        let name = name.as_str();
        if name == "cookie" {
            // HTTP/2 may split cookies into several fields; HTTP/1.1 wants one line.
            if !cookies.is_empty() {
                cookies.extend_from_slice(b"; ");
            }
            cookies.extend_from_slice(value.as_bytes());
        } else if !name.starts_with("cf-cloudflared-")
            && !matches!(name, "host" | "connection" | "keep-alive" | "proxy-connection" | "transfer-encoding" | "upgrade" | "te" | "expect")
            && !(websocket && matches!(name, "content-length" | "sec-websocket-version"))
        {
            line(name, value.as_bytes());
        }
    }
    if !cookies.is_empty() {
        line("cookie", &cookies);
    }
    let mut chunked = false;
    if websocket {
        line("Connection", b"Upgrade");
        line("Upgrade", b"websocket");
        line("Sec-WebSocket-Version", b"13");
    } else {
        line("Connection", b"close");
        if !request.headers().contains_key(header::CONTENT_LENGTH) {
            if has_body {
                chunked = true;
                line("Transfer-Encoding", b"chunked");
            } else if !matches!(*request.method(), Method::GET | Method::HEAD) {
                line("Content-Length", b"0");
            }
        }
    }
    let path = request.uri().path_and_query().map_or("/", |p| p.as_str());
    let mut all = format!("{} {} HTTP/1.1\r\n", request.method(), path).into_bytes();
    all.append(&mut head);
    all.extend_from_slice(b"\r\n");
    (all, chunked)
}

#[derive(Debug)]
pub enum Framing {
    None,
    Length(u64),
    Chunked(Chunks),
    UntilClose,
}

pub struct Head {
    pub status: u16,
    pub response: Response<()>,
    pub framing: Framing,
}

/// Reads a reply head from the front of `buf`. Ok(None) means more bytes are needed.
pub fn response_head(buf: &mut BytesMut, head_request: bool) -> Result<Option<Head>, ()> {
    let mut slots = [httparse::EMPTY_HEADER; 100];
    let mut parsed = httparse::Response::new(&mut slots);
    let size = match parsed.parse(buf) {
        Ok(httparse::Status::Complete(n)) => n,
        Ok(httparse::Status::Partial) if buf.len() < HEAD_LIMIT => return Ok(None),
        _ => return Err(()),
    };
    let status = parsed.code.ok_or(())?;
    let switching = status == 101;
    let mut response = Response::new(());
    let mut packed = String::new();
    let (mut length, mut chunked) = (None, false);
    for h in parsed.headers.iter() {
        let name = h.name.to_ascii_lowercase();
        if name == "content-length" {
            length = Some(std::str::from_utf8(h.value).ok().and_then(|v| v.parse::<u64>().ok()).ok_or(())?);
        }
        chunked |= name == "transfer-encoding";
        let hop = matches!(name.as_str(), "connection" | "upgrade" | "keep-alive" | "transfer-encoding" | "proxy-connection" | "trailer");
        // Names the edge treats as its own must not be settable by the local server.
        let ours = name.starts_with("cf-int-") || name.starts_with("cf-cloudflared-") || name.starts_with("cf-proxy-");
        if ours || (hop && !(switching && matches!(name.as_str(), "connection" | "upgrade"))) {
            continue;
        }
        if !packed.is_empty() {
            packed.push(';');
        }
        base64_into(h.name.as_bytes(), &mut packed);
        packed.push(':');
        base64_into(h.value, &mut packed);
    }
    // HTTP/2 has no 101; the edge turns 200 back into it for websockets.
    *response.status_mut() = http::StatusCode::from_u16(if switching { 200 } else { status }).map_err(drop)?;
    let headers = response.headers_mut();
    if let (Some(n), false) = (length, chunked) {
        headers.insert(header::CONTENT_LENGTH, n.into());
    }
    headers.insert(HEADERS, http::HeaderValue::try_from(packed).map_err(drop)?);
    headers.insert(META, http::HeaderValue::from_static("{\"src\":\"origin\"}"));
    let framing = if head_request || status == 204 || status == 304 {
        Framing::None
    } else if chunked {
        Framing::Chunked(Chunks::default())
    } else {
        match length {
            Some(0) => Framing::None,
            Some(n) => Framing::Length(n),
            None => Framing::UntilClose,
        }
    };
    buf.advance(size);
    Ok(Some(Head { status, response, framing }))
}

/// Undoes chunked transfer coding piece by piece.
#[derive(Debug, Default)]
pub struct Chunks {
    left: u64,
    after: bool,
    pub done: bool,
}

impl Chunks {
    /// Takes the next run of body bytes out of `buf`; Ok(None) means more input is needed (or done).
    pub fn next(&mut self, buf: &mut BytesMut) -> Result<Option<Bytes>, ()> {
        loop {
            if self.done {
                return Ok(None);
            }
            if self.left > 0 {
                if buf.is_empty() {
                    return Ok(None);
                }
                let n = self.left.min(buf.len() as u64) as usize;
                self.left -= n as u64;
                self.after = self.left == 0;
                return Ok(Some(buf.split_to(n).freeze()));
            }
            if self.after {
                if buf.len() < 2 {
                    return Ok(None);
                }
                if &buf[..2] != b"\r\n" {
                    return Err(());
                }
                buf.advance(2);
                self.after = false;
            }
            match httparse::parse_chunk_size(buf) {
                Ok(httparse::Status::Complete((at, size))) => {
                    buf.advance(at);
                    self.left = size;
                    // Trailers are not passed on.
                    self.done = size == 0;
                }
                Ok(httparse::Status::Partial) if buf.len() < 1024 => return Ok(None),
                _ => return Err(()),
            }
        }
    }
}

/// None means the visitor should get a 502 (if nothing was sent yet).
async fn pass(request: Request<RecvStream>, respond: &mut SendResponse<Bytes>, target: SocketAddr) -> Option<()> {
    let websocket = crate::edge::is_upgrade(&request, "websocket");
    // Anything else the edge might ask for (TCP, configuration updates) is not offered.
    let other = request.headers().contains_key("cf-cloudflared-proxy-src")
        || (request.headers().contains_key("cf-cloudflared-proxy-connection-upgrade") && !websocket)
        || request.method() == Method::CONNECT;
    if other {
        return None;
    }
    let head_request = request.method() == Method::HEAD;
    let mut has_body = !request.body().is_end_stream();
    let (parts, mut body) = request.into_parts();
    // The edge often leaves a GET open for a moment before saying it has no body. Wait briefly, as
    // cloudflared does, so that such a request does not reach the local server as a chunked one.
    let mut first = None;
    let unsure = !matches!(parts.method, Method::POST | Method::PUT | Method::PATCH) && !parts.headers.contains_key(header::CONTENT_LENGTH);
    if has_body && unsure && !websocket {
        match timeout(Duration::from_millis(200), body.data()).await {
            Ok(None) => has_body = false,
            Ok(Some(data)) => {
                let data = data.ok()?;
                has_body = !(data.is_empty() && body.is_end_stream());
                first = Some(data);
            }
            Err(_) => {}
        }
    }
    let (head, chunked) = request_head(&Request::from_parts(parts, ()), websocket, has_body);

    let origin = timeout(Duration::from_secs(5), TcpStream::connect(target)).await.ok()?.ok()?;
    let _ = origin.set_nodelay(true);
    let (mut read, mut write) = origin.into_split();
    write.write_all(&head).await.ok()?;
    drop(head);

    let upload = upload(first, body, &mut write, chunked);
    let download = download(&mut read, respond, head_request);
    tokio::pin!(upload, download);
    tokio::select! {
        answered = &mut download => answered,
        sent = &mut upload => match sent {
            // The visitor finished sending: for a websocket that is its goodbye.
            Ok(()) if websocket => timeout(Duration::from_secs(5), download).await.ok()?,
            Ok(()) | Err(Broke::Local) => download.await,
            Err(Broke::Visitor) => None,
        }
    }
}

async fn upload(mut first: Option<Bytes>, mut body: RecvStream, write: &mut OwnedWriteHalf, chunked: bool) -> Result<(), Broke> {
    loop {
        let data = match first.take() {
            Some(data) => data,
            None => match body.data().await {
                Some(data) => data.map_err(|_| Broke::Visitor)?,
                None => break,
            },
        };
        if !data.is_empty() {
            let local = |_| Broke::Local;
            if chunked {
                write.write_all(format!("{:x}\r\n", data.len()).as_bytes()).await.map_err(local)?;
            }
            write.write_all(&data).await.map_err(local)?;
            if chunked {
                write.write_all(b"\r\n").await.map_err(local)?;
            }
        }
        // Only now may the edge send more.
        let _ = body.flow_control().release_capacity(data.len());
    }
    if chunked {
        write.write_all(b"0\r\n\r\n").await.map_err(|_| Broke::Local)?;
    }
    Ok(())
}

/// Waits for the local server, giving up if the visitor goes away meanwhile.
async fn read_some(read: &mut OwnedReadHalf, buf: &mut BytesMut, send: Option<&mut SendStream<Bytes>>) -> Option<usize> {
    if buf.capacity() - buf.len() < 1024 {
        buf.reserve(PIECE);
    }
    let reading = read.read_buf(buf);
    match send {
        None => reading.await.ok(),
        Some(send) => tokio::select! {
            n = reading => n.ok(),
            _ = poll_fn(|cx| send.poll_reset(cx)) => None,
        },
    }
}

/// Sends only as fast as the visitor accepts.
async fn send_all(send: &mut SendStream<Bytes>, mut data: Bytes) -> Option<()> {
    while !data.is_empty() {
        send.reserve_capacity(data.len());
        let room = poll_fn(|cx| send.poll_capacity(cx)).await?.ok()?;
        let n = room.min(data.len());
        send.send_data(data.split_to(n), false).ok()?;
    }
    Some(())
}

async fn download(read: &mut OwnedReadHalf, respond: &mut SendResponse<Bytes>, head_request: bool) -> Option<()> {
    let mut buf = BytesMut::with_capacity(2048);
    let mut head = loop {
        match response_head(&mut buf, head_request).ok()? {
            // "100 Continue" and friends are not passed on.
            Some(h) if h.status < 200 && h.status != 101 => {}
            Some(h) => break h,
            None => {
                let reading = read_some(read, &mut buf, None);
                let n = tokio::select! {
                    n = reading => n?,
                    _ = poll_fn(|cx| respond.poll_reset(cx)) => return Some(()),
                };
                if n == 0 {
                    return None;
                }
            }
        }
    };
    if head.status == 101 {
        head.framing = Framing::UntilClose;
    }
    let empty = matches!(head.framing, Framing::None);
    let mut send = respond.send_response(head.response, empty).ok()?;
    if empty {
        return Some(());
    }
    // From here on a failure resets the stream, so a cut body never looks complete.
    if stream_body(read, &mut send, buf, head.framing).await.is_some() {
        let _ = send.send_data(Bytes::new(), true);
    } else {
        send.send_reset(h2::Reason::CANCEL);
    }
    Some(())
}

async fn stream_body(read: &mut OwnedReadHalf, send: &mut SendStream<Bytes>, mut buf: BytesMut, mut framing: Framing) -> Option<()> {
    loop {
        match &mut framing {
            Framing::None => return Some(()),
            Framing::Length(left) => {
                let n = (*left).min(buf.len() as u64) as usize;
                send_all(send, buf.split_to(n).freeze()).await?;
                *left -= n as u64;
                if *left == 0 {
                    return Some(());
                }
            }
            Framing::Chunked(chunks) => {
                while let Some(piece) = chunks.next(&mut buf).ok()? {
                    send_all(send, piece).await?;
                }
                if chunks.done {
                    return Some(());
                }
            }
            Framing::UntilClose => send_all(send, buf.split().freeze()).await?,
        }
        if read_some(read, &mut buf, Some(send)).await? == 0 {
            return matches!(framing, Framing::UntilClose).then_some(());
        }
    }
}
