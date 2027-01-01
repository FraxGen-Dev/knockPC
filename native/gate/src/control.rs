//! The page on the PC itself: first setup, opening and closing the way in. Never tunnelled.
use crate::{admin, auth, gate::{file, parse}, http::Conn, App, Fail};
use serde_json::{json, Value};
use std::{net::TcpListener, sync::{Arc, Mutex}};

pub fn serve(app: Arc<App>, listener: TcpListener, key: String) {
    let host = format!("127.0.0.1:{}", listener.local_addr().map(|a| a.port()).unwrap_or(0));
    let pending = Arc::new(Mutex::new(None));
    for stream in listener.incoming().flatten() {
        let (app, host, key, pending) = (app.clone(), host.clone(), key.clone(), pending.clone());
        crate::small(move || { let mut c = Conn::new(stream); while one(&app, &mut c, &host, &key, &pending).is_ok() {} });
    }
}
fn one(app: &Arc<App>, c: &mut Conn, host: &str, key: &str, pending: &Mutex<Option<admin::Pending>>) -> std::io::Result<()> {
    let mut req = c.request()?;
    let no = |c: &mut Conn, status| c.reply(status, "text/plain", "", b"", false).and(Err(std::io::ErrorKind::ConnectionAborted.into()));
    if req.head("host") != Some(host) { return no(c, 404); }
    let path = req.path().to_string();
    if req.method == "GET" {
        let name = match path.as_str() { "/" => "control.html", "/script" => "control.js", "/account" => "account.js", p => match crate::gate::public(p) { Some(n) => n, None => return no(c, 404) } };
        return file(c, &req, name);
    }
    let Some(action) = path.strip_prefix("/do/").filter(|_| req.method == "POST") else { return no(c, 404) };
    if req.head("origin") != Some(&format!("http://{host}")) || !auth::same(req.head("x-key").unwrap_or("").as_bytes(), key.as_bytes()) { return no(c, 403); }
    let form = parse(&c.body(&mut req, 4096)?);
    let done = form.and_then(|f| act(app, action, &f, pending));
    match done {
        Ok(Some(v)) => c.reply(200, "application/json", "", v.to_string().as_bytes(), true),
        Ok(None) => no(c, 404),
        Err(e) => c.reply(400, "application/json", "", json!({ "error": if let Fail::Told(t) = e { t } else { "server" } }).to_string().as_bytes(), true),
    }
}
fn act(app: &Arc<App>, action: &str, form: &Value, pending: &Mutex<Option<admin::Pending>>) -> Result<Option<Value>, Fail> {
    Ok(Some(match action {
        "status" => app.status(),
        "begin" => { let (p, answer) = admin::begin(app, form, true)?; *pending.lock().unwrap() = Some(p); answer }
        "confirm" => admin::confirm(app, &mut pending.lock().unwrap(), form)?,
        "reset" => admin::reset(app, form)?, // the way back in when root's password is lost; whoever sits at this PC could delete the files anyway
        "open" => App::open(app, form["hours"].as_u64())?,
        "hours" => app.set_hours(form["hours"].as_u64())?,
        "handover" => crate::handover::give(app, form)?,
        "close" => { app.close_tunnel(); json!({ "ok": true }) }
        "quit" => { let app = app.clone(); crate::small(move || { std::thread::sleep(std::time::Duration::from_millis(200)); app.quit() }); json!({ "ok": true }) }
        _ => return Ok(None),
    }))
}
