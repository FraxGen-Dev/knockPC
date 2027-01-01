//! One connection to Cloudflare's edge: we dial, then the edge is the HTTP/2 client.
//! Follows connection/http2.go and control.go of cloudflared (Apache-2.0, Copyright Cloudflare, Inc.).

use crate::{api::Grant, proxy, rpc, tls::Tls, Command, AGENT};
use bytes::{Bytes, BytesMut};
use h2::{server::SendResponse, Ping, RecvStream, SendStream};
use http::{Request, Response};
use rustls::pki_types::ServerName;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinSet;
use tokio::time::{sleep, sleep_until, timeout, Instant};

/// The names are what the SRV record _v2-origintunneld._tcp.argotunnel.com points to.
const REGIONS: [&str; 2] = ["region1.v2.argotunnel.com", "region2.v2.argotunnel.com"];
const PORT: u16 = 7844;
const SERVER_NAME: &str = "h2.cftunnel.com";
const STEP: Duration = Duration::from_secs(10);

pub struct Ctx {
    pub grant: Grant,
    target: SocketAddr,
    tls: Tls,
    client_id: [u8; 16],
}

impl Ctx {
    pub fn new(grant: Grant, target: SocketAddr, tls: Tls) -> Result<Ctx, String> {
        let mut client_id = [0; 16];
        let random = rustls::crypto::ring::default_provider().secure_random;
        random.fill(&mut client_id).map_err(|_| "no random numbers".to_string())?;
        Ok(Ctx { grant, target, tls, client_id })
    }
}

pub async fn addresses() -> Vec<SocketAddr> {
    let [a, b] = REGIONS.map(|host| crate::resolve(host, PORT));
    // Alternate between the two regions so that a retry goes to the other one.
    let mut all: Vec<SocketAddr> = Vec::new();
    for i in 0..a.len().max(b.len()) {
        all.extend(a.get(i));
        all.extend(b.get(i));
    }
    // IPv6 only if there is nothing else.
    if all.iter().any(|x| x.is_ipv4()) {
        all.retain(|x| x.is_ipv4());
    }
    all
}

pub enum End {
    Stopped,
    Lost(String),
    Refused { cause: String, retry: bool },
}

enum Report {
    Registered,
    Refused(String, bool),
    Failed(String),
    Left,
}

pub async fn serve(ctx: &Arc<Ctx>, address: SocketAddr, attempts: u8, commands: &mut watch::Receiver<Command>, registered: &mut dyn FnMut()) -> End {
    let mut stopper = commands.clone();
    let dial = async {
        let tcp = timeout(STEP, TcpStream::connect(address)).await.map_err(|_| "timed out")?.map_err(|_| "could not connect")?;
        let _ = tcp.set_nodelay(true);
        let local = tcp.local_addr().map_err(|_| "no local address")?.ip();
        let name = ServerName::try_from(SERVER_NAME).map_err(|_| "bad server name")?;
        let connector = tokio_rustls::TlsConnector::from(ctx.tls.clone());
        let tls = timeout(STEP, connector.connect(name, tcp)).await.map_err(|_| "TLS timed out")?.map_err(|_| "TLS failed")?;
        // Bounded windows and buffers: a slow reader must hold the sender back, not fill memory here.
        // The stream window also caps upload speed (window / round trip), hence not smaller.
        let h2 = h2::server::Builder::new()
            .max_concurrent_streams(200)
            .initial_window_size(256 * 1024)
            .initial_connection_window_size(1024 * 1024)
            .max_send_buffer_size(32 * 1024)
            .max_frame_size(16 * 1024)
            .max_header_list_size(64 * 1024)
            .max_concurrent_reset_streams(20)
            .handshake::<_, Bytes>(tls);
        let conn = timeout(STEP, h2).await.map_err(|_| "HTTP/2 timed out")?.map_err(|_| "HTTP/2 failed")?;
        Ok::<_, &str>((conn, local))
    };
    let (mut conn, local) = tokio::select! {
        _ = crate::stopped(&mut stopper) => return End::Stopped,
        made = dial => match made {
            Ok(made) => made,
            Err(e) => return End::Lost(format!("edge {address}: {e}")),
        },
    };

    let Some(mut pinger) = conn.ping_pong() else { return End::Lost("no ping".into()) };
    // A network that vanishes sends nothing, so silence has to be noticed by asking.
    let alive = async move {
        loop {
            sleep(Duration::from_secs(10)).await;
            if !matches!(timeout(STEP, pinger.ping(Ping::opaque())).await, Ok(Ok(_))) {
                return;
            }
        }
    };
    tokio::pin!(alive);

    let (report, mut reports) = mpsc::channel(2);
    let (leave, leaving) = oneshot::channel();
    let mut control = Some((report, leaving));
    let mut leave = Some(leave);
    // Aborted as a whole when this function returns.
    let mut streams = JoinSet::new();
    let (mut up, mut stopping) = (false, false);
    let drops = commands.borrow().drops;
    let deadline = sleep_until(Instant::now() + Duration::from_secs(15));
    tokio::pin!(deadline);

    let end = loop {
        tokio::select! {
            accepted = conn.accept() => match accepted {
                Some(Ok((request, respond))) => {
                    // Only the very first stream, which the edge itself opens, may be the control stream:
                    // a visitor's request carrying the same header must never get the tunnel secret.
                    match control.take() {
                        Some((report, leaving)) => {
                            if !is_upgrade(&request, "control-stream") {
                                break End::Lost("the edge did not open a control stream".into());
                            }
                            streams.spawn(run_control(ctx.clone(), request, respond, local, attempts, report, leaving));
                        }
                        None => {
                            streams.spawn(proxy::handle(request, respond, ctx.target));
                        }
                    }
                }
                _ => break End::Lost("the edge closed the connection".into()),
            },
            Some(report) = reports.recv() => match report {
                Report::Registered => {
                    up = true;
                    registered();
                }
                Report::Refused(cause, retry) => break End::Refused { cause, retry },
                Report::Failed(text) => break End::Lost(text),
                Report::Left => break End::Stopped,
            },
            Some(_) = streams.join_next(), if !streams.is_empty() => {}
            _ = &mut alive => break End::Lost("the edge stopped answering".into()),
            changed = commands.changed(), if !stopping => {
                let now = *commands.borrow_and_update();
                if now.stop || changed.is_err() {
                    if !up || now.silent {
                        break End::Stopped;
                    }
                    stopping = true;
                    deadline.as_mut().reset(Instant::now() + Duration::from_secs(2));
                    if let Some(leave) = leave.take() {
                        let _ = leave.send(());
                    }
                } else if now.drops != drops {
                    break End::Lost("dropped for a test".into());
                }
            }
            _ = &mut deadline, if !up || stopping => {
                break if stopping { End::Stopped } else { End::Lost("registration timed out".into()) };
            }
        }
    };
    if matches!(end, End::Stopped) {
        // Say goodbye and give the last frames a moment to leave.
        conn.abrupt_shutdown(h2::Reason::NO_ERROR);
        let _ = timeout(Duration::from_millis(500), std::future::poll_fn(|cx| conn.poll_closed(cx))).await;
    }
    end
}

pub fn is_upgrade<T>(request: &Request<T>, what: &str) -> bool {
    request.headers().get("cf-cloudflared-proxy-connection-upgrade").is_some_and(|v| v == what)
}

/// Reads the control stream until one whole message is there.
async fn next(body: &mut RecvStream, buf: &mut BytesMut) -> Result<Bytes, String> {
    loop {
        match rpc::frame_len(buf) {
            Ok(Some(n)) => return Ok(buf.split_to(n).freeze()),
            Err(()) => return Err("oversized message on the control stream".into()),
            Ok(None) => {}
        }
        let data = body.data().await.ok_or("the control stream ended")?.map_err(|e| e.to_string())?;
        let _ = body.flow_control().release_capacity(data.len());
        buf.extend_from_slice(&data);
    }
}

async fn run_control(
    ctx: Arc<Ctx>,
    request: Request<RecvStream>,
    mut respond: SendResponse<Bytes>,
    local: IpAddr,
    attempts: u8,
    report: mpsc::Sender<Report>,
    leaving: oneshot::Receiver<()>,
) {
    let mut body = request.into_body();
    let result = match respond.send_response(Response::new(()), false) {
        Ok(mut send) => talk(&ctx, &mut body, &mut send, local, attempts, &report, leaving).await,
        Err(e) => Err(e.to_string()),
    };
    let _ = report.send(match result {
        Ok(done) => done,
        Err(text) => Report::Failed(text),
    })
    .await;
    // Dropping the streams here would reset them before the connection is closed; wait for that.
    std::future::pending::<()>().await
}

async fn talk(
    ctx: &Ctx,
    body: &mut RecvStream,
    send: &mut SendStream<Bytes>,
    local: IpAddr,
    attempts: u8,
    report: &mpsc::Sender<Report>,
    mut leaving: oneshot::Receiver<()>,
) -> Result<Report, String> {
    const BOOT: u32 = 0;
    const REGISTER: u32 = 1;
    const UNREGISTER: u32 = 2;
    let local = match local {
        IpAddr::V4(a) => a.octets().to_vec(),
        IpAddr::V6(a) => a.octets().to_vec(),
    };
    let arch = format!("{}_{}", std::env::consts::OS, std::env::consts::ARCH);
    let mut first = rpc::bootstrap(BOOT);
    first.extend(rpc::register(
        REGISTER,
        BOOT,
        &rpc::Register {
            account: &ctx.grant.account,
            secret: &ctx.grant.secret,
            tunnel: &ctx.grant.id,
            client_id: &ctx.client_id,
            version: AGENT,
            arch: &arch,
            local_ip: &local,
            attempts,
        },
    ));
    let mut say = |m: Vec<u8>| send.send_data(m.into(), false).map_err(|e| e.to_string());
    say(first)?;
    let mut buf = BytesMut::new();
    loop {
        match rpc::reply(&next(body, &mut buf).await?, REGISTER)? {
            rpc::Reply::Registered(_) => break,
            rpc::Reply::Refused { cause, retry } => return Ok(Report::Refused(cause, retry)),
            _ => {}
        }
    }
    say(rpc::finish(REGISTER))?;
    let _ = report.send(Report::Registered).await;
    loop {
        tokio::select! {
            _ = &mut leaving => break,
            // Nothing is expected; reading keeps the stream's window open and notices its end.
            m = next(body, &mut buf) => { rpc::reply(&m?, REGISTER)?; }
        }
    }
    say(rpc::unregister(UNREGISTER, BOOT))?;
    while rpc::reply(&next(body, &mut buf).await?, REGISTER)? != rpc::Reply::Returned(UNREGISTER) {}
    say(rpc::finish(UNREGISTER))?;
    Ok(Report::Left)
}
