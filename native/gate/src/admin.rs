//! What root may do, and the first setup on the PC itself.
use crate::{auth, now, App, Fail};
use serde_json::{json, Value};

/// An account waiting for the code that proves its authenticator key works.
pub struct Pending { kind: &'static str, user: String, password: Value, totp: String, access: String }

fn qr(text: &str) -> String {
    let Ok(q) = qrcodegen::QrCode::encode_text(text, qrcodegen::QrCodeEcc::Medium) else { return String::new() };
    let n = q.size();
    let mut d = String::new();
    for y in 0..n { for x in 0..n { if q.get_module(x, y) { d.push_str(&format!("M{} {}h1v1h-1z", x + 2, y + 2)); } } }
    let size = n + 4;
    let svg = format!("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"280\" height=\"280\" viewBox=\"0 0 {size} {size}\" shape-rendering=\"crispEdges\"><path fill=\"#fff\" d=\"M0 0h{size}v{size}H0z\"/><path d=\"{d}\"/></svg>");
    format!("data:image/svg+xml;base64,{}", auth::base64(svg.as_bytes(), false))
}
pub fn qr_of(text: &str) -> String { qr(text) }

fn escape(s: &str) -> String { s.bytes().map(|c| if c.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&c) { (c as char).to_string() } else { format!("%{c:02X}") }).collect() }

/// Checks an account and gives it an authenticator key. Nothing is stored yet.
pub fn begin(app: &App, form: &Value, only_root: bool) -> Result<(Pending, Value), Fail> {
    let kind = if only_root { "root" } else { match form["kind"].as_str() { Some("root") => "root", Some("renew") => "renew", _ => "add" } };
    let (user, word) = auth::check_account(form)?;
    {
        let s = app.state();
        if only_root && s.users.root().is_some() { return Err(Fail::Told("already")); }
        let root = s.users.find(&user).map(|u| u["role"] == "root");
        match (kind, root) { ("renew", None | Some(true)) => return Err(Fail::Told("no-user")), ("renew", _) | (_, None) | ("root", Some(true)) => {} _ => return Err(Fail::Told("name-taken")) }
    }
    let own = form["secret"].as_str().map(str::trim).filter(|s| !s.is_empty());
    let totp = match own { Some(s) => auth::parse_secret(s)?, None => auth::new_secret() };
    let password = { let _one = app.slow.lock().unwrap(); auth::hash_password(&word) };
    let answer = if own.is_some() { json!({ "ok": true }) } else {
        let uri = format!("otpauth://totp/{}?secret={totp}&issuer=KnockPC&algorithm=SHA1&digits=6&period=30", escape(&format!("KnockPC:{user}")));
        let parts: Vec<&str> = (0..totp.len()).step_by(4).map(|i| &totp[i..(i + 4).min(totp.len())]).collect();
        json!({ "ok": true, "qr": qr(&uri), "secret": parts.join(" ") })
    };
    Ok((Pending { kind, user, password, totp, access: form["access"].as_str().unwrap_or("").into() }, answer))
}
pub fn confirm(app: &App, slot: &mut Option<Pending>, form: &Value) -> Result<Value, Fail> {
    let p = slot.as_ref().ok_or(Fail::Told("start-over"))?;
    let code = match &form["code"] { Value::String(s) => s.clone(), Value::Number(n) => n.to_string(), _ => String::new() };
    if auth::match_code(&p.totp, &code, 0, now()) == 0 { return Err(Fail::Told("wrong-code")); }
    let p = slot.take().ok_or(Fail::Server)?;
    let mut s = app.state();
    let before = s.users.root().and_then(|u| u["user"].as_str()).unwrap_or("").to_string();
    match p.kind {
        "add" => s.users.add(&p.user, p.password, &p.totp, &p.access, &crate::os::user())?,
        "renew" => s.users.renew(&p.user, p.password, &p.totp)?,
        _ => s.users.set_root(&p.user, p.password, &p.totp)?,
    }
    // Old sign-ins end with the old password.
    let name = crate::store::plain(&p.user);
    if p.kind != "add" { s.sessions.end_where(|_, x| crate::store::plain(&x.user) == name || p.kind == "root" && x.user == before); }
    drop(s);
    app.log(&format!("user.{}", p.kind), json!({ "user": p.user }));
    Ok(json!({ "ok": true }))
}

/// One action from root's page. `key` is root's own sign-in.
pub fn act(app: &App, key: &str, action: &str, form: &Value) -> Result<Option<Value>, Fail> {
    let (me, name, ok) = (&key[..16], form["user"].as_str().unwrap_or(""), json!({ "ok": true }));
    let same = |x: &str| crate::store::plain(x) == crate::store::plain(name);
    Ok(Some(match action {
        "status" => {
            let mut s = app.state();
            let mut list = s.sessions.list();
            for x in &mut list { x["self"] = (x["id"] == me).into(); }
            json!({ "users": s.users.list(), "sessions": list, "blocked": s.blocked.list(), "lockedMinutes": s.limiter.minutes(false).max(s.root_limiter.minutes(true)), "rootFree": s.root_limiter.minutes(true) == 0, "open": s.public.is_some(), "closesAt": s.closes_at })
        }
        "begin" => { let (p, answer) = begin(app, form, false)?; app.state().sessions.get(key).ok_or(Fail::Bad)?.pending = Some(p); answer }
        "confirm" => {
            let mut slot = app.state().sessions.get(key).ok_or(Fail::Bad)?.pending.take();
            let done = confirm(app, &mut slot, form);
            if let Some(s) = app.state().sessions.get(key) { s.pending = slot; }
            done?
        }
        "access" => {
            let access = form["access"].as_str().unwrap_or("");
            let mut s = app.state();
            s.users.set_access(name, access)?;
            s.sessions.end_where(|_, x| same(&x.user)); // their page starts again with the new rights
            drop(s);
            app.log(&format!("user.{access}"), json!({ "user": name }));
            ok
        }
        "remove" => {
            let mut s = app.state();
            s.users.remove(name)?;
            s.prefs.remove(name);
            s.sessions.end_where(|_, x| same(&x.user));
            drop(s);
            app.log("user.remove", json!({ "user": name }));
            ok
        }
        "kick" => {
            let id = form["id"].as_str();
            let gone = app.state().sessions.end_where(|k, _| id.map_or(k != me, |i| k == i));
            for g in gone { app.log("kick", json!({ "user": g.user, "from": g.from })); }
            ok
        }
        "history" => json!({ "events": app.events.history() }),
        "unlock" => { { let mut s = app.state(); s.limiter.ok(); s.root_limiter.ok(); } app.log("unlock", json!({})); ok }
        "unblock" => { let from = form["from"].as_str().ok_or(Fail::Bad)?; app.state().blocked.free(from)?; app.log("unblock", json!({ "from": from })); ok }
        "close" => { app.close_tunnel(); ok }
        "reset" => reset(app, form)?,
        _ => return Ok(None),
    }))
}
/// Back to the first start. The log stays, so what happened before is not hidden.
pub fn reset(app: &App, form: &Value) -> Result<Value, Fail> {
    if form["word"] != "RESET" { return Err(Fail::Told("type-reset")); }
    app.log("reset", json!({}));
    let mut s = app.state();
    s.users.reset();
    s.prefs.reset();
    s.blocked.reset();
    s.hours = 0;
    s.closes_at = None;
    for n in ["shortcuts.json", "speed.txt", "settings.json"] { let _ = std::fs::remove_file(app.dir.join(n)); }
    s.close_soon = Some(now() + 300); // after the answer has gone out
    Ok(json!({ "ok": true }))
}
