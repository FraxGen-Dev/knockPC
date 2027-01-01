//! A Cloudflare quick tunnel without the cloudflared program: one thread, one connection to the edge,
//! every request handed to a plain HTTP/1.1 server on this PC.
//!
//! The protocol is cloudflared's (Apache-2.0, Copyright Cloudflare, Inc.); see ../NOTICE.
//! Certificates are always checked and there is no way to turn that off.

// rustls marks its ring provider as lacking post-quantum key exchange; aws-lc, which has it, is much heavier.
#![allow(deprecated)]

mod api;
mod edge;
mod proxy;
mod rpc;
mod tls;
mod util;

pub use api::Grant;

use std::net::{SocketAddr, ToSocketAddrs};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::sync::watch;
use tokio::time::{timeout, Instant};

/// Who we say we are. This is deliberately not a cloudflared version.
pub(crate) const AGENT: &str = concat!("knockpc-", env!("CARGO_PKG_VERSION"));

/// How long the first opening may take. A tunnel lost later is retried until it is turned off: whoever is away
/// cannot turn it on again, and the internet at home comes back, or the PC wakes up, sooner or later.
const OPEN_LIMIT: Duration = Duration::from_secs(60);
/// An address usually comes within five seconds. One request that hangs is dropped and asked again.
const ASK_LIMIT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    /// The public address, once requests can arrive.
    Url(String),
    Lost,
    Back,
    /// Stopped by itself; nothing follows. `code` is "slow" or "stopped".
    Ended { code: &'static str, text: String },
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Command {
    pub stop: bool,
    /// Stops without telling the edge that the tunnel is over: another process goes on with it.
    pub silent: bool,
    /// Raised to make the current connection break, for tests.
    pub drops: u32,
}

/// A running tunnel. Dropping it stops it.
pub struct Tunnel {
    commands: watch::Sender<Command>,
    thread: Option<std::thread::JoinHandle<()>>,
    grant: Arc<Mutex<Option<Grant>>>,
}

impl Tunnel {
    /// Unregisters from the edge and closes; returns once that is done.
    pub fn stop(self) {}

    /// What another process needs to go on with the same address. None before there is one.
    pub fn grant(&self) -> Option<Grant> {
        self.grant.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// Lets go of the address so that whoever has the grant can take it up.
    pub fn leave(self) {
        self.commands.send_modify(|c| c.silent = true);
    }

    /// Cuts the connection to the edge as a network failure would. For tests.
    #[doc(hidden)]
    pub fn drop_connection(&self) {
        self.commands.send_modify(|c| c.drops += 1);
    }
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        self.commands.send_modify(|c| c.stop = true);
        if let Some(t) = self.thread.take() {
            // Stopping from inside the event callback must not wait for itself.
            if t.thread().id() != std::thread::current().id() {
                let _ = t.join();
            }
        }
    }
}

/// Opens a quick tunnel leading to `target`, a plain HTTP/1.1 server on this PC.
pub fn open(target: SocketAddr, events: impl Fn(Event) + Send + 'static) -> Tunnel {
    start(target, None, events)
}

/// Goes on with an address that is already there. It counts as lost: Back comes once requests arrive again, never Url.
pub fn resume(target: SocketAddr, grant: Grant, events: impl Fn(Event) + Send + 'static) -> Tunnel {
    start(target, Some(grant), events)
}

fn start(target: SocketAddr, had: Option<Grant>, events: impl Fn(Event) + Send + 'static) -> Tunnel {
    let grant = Arc::new(Mutex::new(had.clone()));
    let kept = grant.clone();
    let (commands, receiver) = watch::channel(Command::default());
    // Shared so that a thread that cannot be started can still be reported.
    let events = Arc::new(Mutex::new(events));
    let report = events.clone();
    let emit = move |e: Event| (report.lock().unwrap_or_else(|p| p.into_inner()))(e);
    let work = move || {
        let ended = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
            Ok(rt) => rt.block_on(run(target, had, &kept, &emit, receiver)),
            Err(e) => Some(("stopped", e.to_string())),
        };
        if let Some((code, text)) = ended {
            emit(Event::Ended { code, text });
        }
    };
    match std::thread::Builder::new().name("tunnel".into()).stack_size(256 * 1024).spawn(work) {
        Ok(thread) => Tunnel { commands, thread: Some(thread), grant },
        Err(e) => {
            (events.lock().unwrap_or_else(|p| p.into_inner()))(Event::Ended { code: "stopped", text: e.to_string() });
            Tunnel { commands, thread: None, grant }
        }
    }
}

async fn stopped(commands: &mut watch::Receiver<Command>) {
    while !commands.borrow_and_update().stop {
        if commands.changed().await.is_err() {
            return;
        }
    }
}

/// Asks again when there is no answer in time. An answer, even a refusal, is final; the caller limits the whole.
pub(crate) async fn patient<T, F: std::future::Future<Output = T>>(limit: Duration, mut ask: impl FnMut() -> F) -> T {
    loop {
        if let Ok(answer) = timeout(limit, ask()).await {
            return answer;
        }
    }
}

/// Returns why it ended, or None when it was asked to stop.
async fn run(target: SocketAddr, had: Option<Grant>, kept: &Mutex<Option<Grant>>, events: &dyn Fn(Event), mut commands: watch::Receiver<Command>) -> Option<(&'static str, String)> {
    let opened = Instant::now();
    let mut stop = commands.clone();
    let resumed = had.is_some();
    let start = async {
        let grant = match had {
            Some(grant) => grant,
            None => patient(ASK_LIMIT, api::request).await?,
        };
        edge::Ctx::new(grant, target, tls::edge()?)
    };
    let ctx = tokio::select! {
        _ = stopped(&mut stop) => return None,
        made = timeout(OPEN_LIMIT, start) => match made {
            Err(_) => return Some(("slow", String::new())),
            Ok(Err(text)) => return Some(("stopped", text)),
            Ok(Ok(ctx)) => Arc::new(ctx),
        },
    };
    let (mut named, mut up, mut refusals, mut retries, mut turn) = (resumed, false, 0, 0u32, 0usize);
    let mut why = String::new();
    loop {
        if !named && Instant::now() >= opened + OPEN_LIMIT {
            return Some(("slow", why));
        }
        let addresses = tokio::select! {
            _ = stopped(&mut stop) => return None,
            a = timeout(Duration::from_secs(10), edge::addresses()) => a.unwrap_or_default(),
        };
        let mut was_up = false;
        if !addresses.is_empty() {
            let address = addresses[turn % addresses.len()];
            turn += 1;
            let mut registered = || {
                was_up = true;
                if !named {
                    *kept.lock().unwrap_or_else(|p| p.into_inner()) = Some(ctx.grant.clone());
                    events(Event::Url(format!("https://{}", ctx.grant.hostname)));
                    named = true;
                } else if !up {
                    events(Event::Back);
                }
                up = true;
            };
            let end = edge::serve(&ctx, address, retries.min(255) as u8, &mut commands, &mut registered).await;
            match end {
                edge::End::Stopped => return None,
                edge::End::Lost(text) => why = text,
                edge::End::Refused { cause, retry } => {
                    // A refusal that says "do not retry" is believed after it repeats on other addresses.
                    refusals = if retry || cause.contains("EDUPCONN") { 0 } else { refusals + 1 };
                    why = cause;
                    if refusals >= 3 {
                        return Some(("stopped", why));
                    }
                }
            }
        } else {
            why = "the edge addresses could not be looked up".into();
        }
        if was_up {
            (up, refusals, retries) = (false, 0, 0);
            events(Event::Lost);
        }
        // 0.5 s, 1, 2, ... up to 32 s.
        let mut pause = Duration::from_millis(500 << retries.min(6));
        retries += 1;
        if !named {
            pause = pause.min(Duration::from_secs(5));
        }
        tokio::select! {
            _ = stopped(&mut stop) => return None,
            _ = tokio::time::sleep(pause) => {}
        }
    }
}

/// The system's resolver, on our own thread: it is only used while nothing is being served.
pub(crate) fn resolve(host: &str, port: u16) -> Vec<SocketAddr> {
    let mut found: Vec<SocketAddr> = (host, port).to_socket_addrs().map(Iterator::collect).unwrap_or_default();
    found.sort_by_key(|a| a.is_ipv6());
    found
}

pub(crate) async fn connect_name(host: &str, port: u16) -> Result<TcpStream, String> {
    let mut last = "name not found".to_string();
    for address in resolve(host, port) {
        match timeout(Duration::from_secs(10), TcpStream::connect(address)).await {
            Ok(Ok(s)) => return Ok(s),
            Ok(Err(e)) => last = e.to_string(),
            Err(_) => last = "timed out".into(),
        }
    }
    Err(format!("{host}: {last}"))
}

#[cfg(test)]
mod tests;
