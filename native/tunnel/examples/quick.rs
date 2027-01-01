//! End-to-end check. Serves only made-up test data.
//!   quick serve          the test server; prints its port
//!   quick tunnel <port>  a tunnel to it; stdin takes "drop", "stop"
//!   quick idle           does nothing, as the memory baseline

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("serve") => serve(),
        Some("idle") => {
            say("idle".into());
            let _ = std::io::stdin().read_line(&mut String::new());
        }
        Some("tunnel") => tunnel(args.get(1).and_then(|p| p.parse().ok()).expect("port")),
        _ => eprintln!("quick serve | quick tunnel <port>"),
    }
}

fn say(line: String) {
    println!("{line}");
    let _ = std::io::stdout().flush();
}

fn tunnel(port: u16) {
    let started = std::time::Instant::now();
    let tunnel = knock_tunnel::open(SocketAddr::from(([127, 0, 0, 1], port)), move |e| {
        say(format!("{:.2} {e:?}", started.elapsed().as_secs_f32()));
    });
    for line in std::io::stdin().lock().lines() {
        match line.as_deref() {
            Ok("drop") => tunnel.drop_connection(),
            _ => break,
        }
    }
    let at = std::time::Instant::now();
    tunnel.stop();
    say(format!("stopped in {} ms", at.elapsed().as_millis()));
    // Stay alive until told, so the caller can see the address is closed while we still run.
    std::thread::sleep(std::time::Duration::from_secs(15));
}

fn serve() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
    say(format!("port {}", listener.local_addr().expect("address").port()));
    std::thread::spawn(|| {
        // Ends with the caller.
        let mut sink = String::new();
        let _ = std::io::stdin().read_to_string(&mut sink);
        std::process::exit(0);
    });
    for stream in listener.incoming().flatten() {
        std::thread::spawn(move || answer(stream));
    }
}

/// Byte `i` of the test downloads.
fn pattern(from: usize, out: &mut [u8]) {
    for (i, b) in out.iter_mut().enumerate() {
        let n = from + i;
        *b = (n.wrapping_mul(31) ^ (n >> 11)) as u8;
    }
}

fn answer(stream: TcpStream) -> Option<()> {
    let mut read = BufReader::new(stream.try_clone().ok()?);
    let mut write = stream;
    let mut first = String::new();
    read.read_line(&mut first).ok()?;
    let mut headers = Vec::new();
    loop {
        let mut line = String::new();
        read.read_line(&mut line).ok()?;
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        let (k, v) = line.split_once(':')?;
        headers.push((k.to_ascii_lowercase(), v.trim().to_string()));
    }
    let header = |k: &str| headers.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
    let path = first.split(' ').nth(1)?.to_string();
    if let Some(key) = header("sec-websocket-key") {
        return echo(key, read, write);
    }
    // Never answers; reports when the caller hangs up.
    if path == "/hang" {
        let _ = read.read_to_end(&mut Vec::new());
        say("hang closed".into());
        return Some(());
    }
    // Promises more than it sends.
    if path == "/cut" {
        write!(write, "HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\nonly this").ok()?;
        return Some(());
    }
    // Takes an upload at about 640 KB/s.
    if path == "/slow-sink" {
        let mut piece = vec![0; 64 * 1024];
        while read.read(&mut piece).ok()? > 0 {
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        return Some(());
    }
    let mut body = Vec::new();
    if let Some(n) = header("content-length") {
        body.resize(n.parse().ok()?, 0);
        read.read_exact(&mut body).ok()?;
    } else if header("transfer-encoding").is_some() {
        loop {
            let mut size = String::new();
            read.read_line(&mut size).ok()?;
            let size = usize::from_str_radix(size.trim(), 16).ok()?;
            let from = body.len();
            body.resize(from + size + 2, 0);
            read.read_exact(&mut body[from..]).ok()?;
            body.truncate(from + size);
            if size == 0 {
                break;
            }
        }
    }
    let ok = "HTTP/1.1 200 OK\r\nConnection: close\r\nCache-Control: no-store\r\n";
    if let Some(n) = path.strip_prefix("/big/") {
        let total: usize = n.parse().ok()?;
        write!(write, "{ok}Content-Type: application/octet-stream\r\nContent-Length: {total}\r\n\r\n").ok()?;
        let mut piece = vec![0; 64 * 1024];
        let mut sent = 0;
        while sent < total {
            let n = piece.len().min(total - sent);
            pattern(sent, &mut piece[..n]);
            write.write_all(&piece[..n]).ok()?;
            sent += n;
        }
    } else if path == "/cookies" {
        write!(write, "{ok}Set-Cookie: a=1; Path=/\r\nSet-Cookie: b=2; Expires=Wed, 21 Oct 2030 07:28:00 GMT\r\nSet-Cookie: c=3; HttpOnly\r\nContent-Length: 2\r\n\r\nok").ok()?;
    } else if path == "/chunked" {
        write!(write, "{ok}Transfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n7\r\n chunks\r\n0\r\n\r\n").ok()?;
    } else {
        let mut sum = 0u32;
        for &b in &body {
            sum = sum.wrapping_mul(131).wrapping_add(b as u32);
        }
        let mut text = format!("{}got {} sum {sum}\n", first.replace('\r', ""), body.len());
        for (k, v) in &headers {
            text += &format!("{k}: {v}\n");
        }
        write!(write, "{ok}Content-Type: text/plain\r\nContent-Length: {}\r\n\r\n{text}", text.len()).ok()?;
    }
    Some(())
}

/// Websocket echo: unmasks each frame and sends it back.
fn echo(key: &str, mut read: BufReader<TcpStream>, mut write: TcpStream) -> Option<()> {
    let mut seed = key.as_bytes().to_vec();
    seed.extend_from_slice(b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
    let hash = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, &seed);
    let table = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut accept = String::new();
    for c in hash.as_ref().chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            accept.push(if i <= c.len() { table[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    write!(write, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n").ok()?;
    loop {
        let mut head = [0; 2];
        read.read_exact(&mut head).ok()?;
        let mut len = (head[1] & 127) as u64;
        if len >= 126 {
            let mut more = [0; 8];
            let n = if len == 126 { 2 } else { 8 };
            read.read_exact(&mut more[8 - n..]).ok()?;
            len = u64::from_be_bytes(more);
        }
        let mut mask = [0; 4];
        read.read_exact(&mut mask).ok()?;
        let mut data = vec![0; usize::try_from(len).ok().filter(|&n| n <= 4 << 20)?];
        read.read_exact(&mut data).ok()?;
        for (i, b) in data.iter_mut().enumerate() {
            *b ^= mask[i % 4];
        }
        let mut out = vec![head[0]];
        match data.len() {
            n @ 0..=125 => out.push(n as u8),
            n @ 126..=65535 => {
                out.push(126);
                out.extend((n as u16).to_be_bytes());
            }
            n => {
                out.push(127);
                out.extend((n as u64).to_be_bytes());
            }
        }
        out.extend_from_slice(&data);
        write.write_all(&out).ok()?;
        if head[0] & 15 == 8 {
            return Some(());
        }
    }
}
