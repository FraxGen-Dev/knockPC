// The only server the tunnel reaches. Before login it answers with the login page and nothing else.
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { constants, createBrotliCompress } from 'node:zlib';
import { WebSocketServer } from 'ws';
import { Known, Limiter, Sessions, checkPassword, hashPassword, matchCode, newSecret } from './auth.mjs';
import { DEFAULTS } from './shortcuts.mjs';
import { createBlocked, place, shutOut } from './blocked.mjs';
import { createUsers, deviceName } from './users.mjs';
import { createAdmin } from './admin.mjs';
import { platform } from './platform/index.mjs';
import { LANGS, createPrefs } from './prefs.mjs';
import { isCommand, pace, splitter } from './screen.mjs';
import { reply } from './told.mjs';
import { buildError, buildResponse, openRdp, parseRequest } from './rdcleanpath.mjs';

export const webFile = (p) => readFileSync(fileURLToPath(new URL(`../${p}`, import.meta.url)));
const ENGINE = fileURLToPath(new URL('../node_modules/@devolutions/iron-remote-desktop-rdp/iron-remote-desktop-rdp.js', import.meta.url));
async function packEngine() {
  const packed = fileURLToPath(new URL('../data/engine.br', import.meta.url));
  if (existsSync(packed) && statSync(packed).mtimeMs > statSync(ENGINE).mtimeMs) return packed;
  mkdirSync(new URL('../data/', import.meta.url), { recursive: true });
  const part = `${packed}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  await pipeline(createReadStream(ENGINE), createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 6 } }), createWriteStream(part));
  renameSync(part, packed);
  return packed;
}
const HTML = 'text/html; charset=utf-8';
const JS = 'text/javascript; charset=utf-8';
const CSS = 'text/css; charset=utf-8';
/** What anyone may fetch: the look and the words. */
export const PUBLIC = [['/style', [CSS, 'web/style.css']], ['/i18n', [JS, 'web/i18n.js']], ...LANGS.map((l) => [`/words/${l}`, [JS, `web/words/${l}.js`]]),
  ...['latin', 'cyrillic', 'ko', 'ko-more', 'ja', 'zh'].map((f) => [`/font/${f}`, ['font/woff2', `web/font/${f}.woff2`]])];
const COOKIE = '__Host-knockpc', KNOWN = '__Host-known', FLAGS = 'Path=/; Secure; HttpOnly; SameSite=Strict';

export const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; connect-src 'self' data:; img-src 'self' data: blob:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'X-Robots-Tag': 'noindex, nofollow',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

export async function readJson(req, max = 4096) {
  let size = 0;
  const parts = [];
  for await (const part of req) {
    if ((size += part.length) > max) throw new Error('too large');
    parts.push(part);
  }
  const value = JSON.parse(Buffer.concat(parts).toString('utf8'));
  if (!value || typeof value !== 'object') throw new Error('not an object');
  return value;
}

const text = (v, max = 256) => (typeof v === 'string' && v.length <= max ? v : '');

export async function createGate({ users = createUsers(), prefs = createPrefs(), blocked = createBlocked(), app = null, log = () => {}, rdp = platform.remoteDesktop, limiter = new Limiter(), sessions = new Sessions(), port = 0, helper = platform.startHelper, idleMs = 15 * 60_000 } = {}) {
  const rootFiles = new Map([['/admin-script', [JS, 'web/admin.js']], ['/account', [JS, 'web/account.js']]]);
  const open = new Map([
    ...PUBLIC,
    ['/login-script', [JS, 'web/login.js']],
  ]);
  const engine = rdp && await packEngine();
  const privateFiles = new Map([
    ['/view-script', [JS, 'web/view.js']],
    ['/desk-script', [JS, 'web/desk.js']],
    ['/share', [JS, 'web/share.js']], ['/talk', [JS, 'web/talk.js']], ['/keyboard', [JS, 'web/keyboard.js']],
    ['/idle', [JS, 'web/idle.js']],
    ['/tour', [JS, 'web/tour.js']],
    ['/terminal', [JS, 'web/terminal.js']],
    ['/xterm', [JS, 'node_modules/@xterm/xterm/lib/xterm.mjs']],
    ['/xterm.css', [CSS, 'node_modules/@xterm/xterm/css/xterm.css']],
    ['/layouts', [JS, 'web/layouts.js']],
    ['/keys', [JS, 'web/keys.js']],
  ]);

  const nobody = { password: await hashPassword(randomBytes(16).toString('hex')), totp: newSecret() }; // checked for unknown names, so the time taken tells nothing
  const origins = new Map(); // host -> origin
  const usedSteps = new Map(); // authenticator key -> last step used
  let queue = Promise.resolve();
  let waiting = 0;
  let solo = null; // Windows itself allows one Remote Desktop screen at a time

  const known = new Known(), rootLimiter = new Limiter();
  const cookie = (req, name) => (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(`${named(req, name)}=`))?.slice(named(req, name).length + 1);
  const may = (s) => users.find(s.user) ?? { access: 'none' }; // looked up each time, so a change counts at once
  const local = (req) => origins.get(req.headers.host)?.startsWith('http:'); // this PC's own address; Safari refuses Secure cookies there
  const named = (req, name) => (local(req) ? name.replace('__Host-', '') : name);
  const flags = (req) => (local(req) ? FLAGS.replace('Secure; ', '') : FLAGS);
  const session = (req, touch) => sessions.get(cookie(req, COOKIE), touch);
  const isRoot = (s) => may(s).role === 'root';
  const from = (req) => String(req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress).replace(/[^\w.:]/g, '').slice(0, 45);
  const send = (res, status, type, body, extra = {}) => res.writeHead(status, { ...HEADERS, 'Content-Type': type, ...extra }).end(body);
  const page = (res, type, name) => send(res, 200, type, webFile(name), type === 'font/woff2' ? { 'Cache-Control': 'private, max-age=604800' } : {}); // names come from the fixed lists here, never from the request
  const json = (res, status, value, extra) => send(res, status, 'application/json', JSON.stringify(value), extra);
  const sameOrigin = (req) => req.headers.origin !== undefined && req.headers.origin === origins.get(req.headers.host);

  async function login(req, res, body) {
    const before = known.limiter(cookie(req, KNOWN));
    const user = users.find(text(body.user, 64).trim()), root = user?.role === 'root';
    const limit = before ?? (root ? rootLimiter : limiter); // wrong tries at other names never keep root out
    const at = place(from(req)), strange = !before && req.headers['cf-connecting-ip'] !== undefined; // only what comes through the tunnel is ever blocked
    if (strange && blocked.has(at)) return json(res, 403, { error: 'blocked' }); // blocked while this one waited its turn
    const wait = limit.waitMs(Date.now(), root);
    if (wait) return json(res, 429, { error: 'locked', minutes: Math.ceil(wait / 60_000) });
    // Always do the slow check, so the reply time does not tell which part was wrong.
    const { password, totp } = user ?? nobody;
    const passOk = await checkPassword(text(body.password), password);
    const step = matchCode(totp, text(body.code), usedSteps.get(totp));
    const device = deviceName(req.headers['user-agent']);
    const still = user && passOk && users.find(user.user) === user;
    // All right, but the code let someone in already, as when two devices sign in within half a minute. Not a wrong try, and the owner is told to wait for the next one.
    if (still && !step && matchCode(totp, text(body.code))) {
      log('login.bad', { from: from(req), device });
      return json(res, 401, { error: 'used' });
    }
    if (!(still && step)) {
      limit.fail();
      log('login.bad', { from: from(req), device }); // not the name: people type passwords there by mistake
      if (strange && blocked.wrong(at, device, root)) {
        log('block', { from: at, device });
        return json(res, 403, { error: 'blocked' });
      }
      return json(res, 401, { error: 'wrong' });
    }
    usedSteps.set(totp, step);
    limit.ok();
    blocked.right(at);
    const token = sessions.create({ user: user.user, device, from: from(req) });
    log('login.ok', { user: user.user, from: from(req), device });
    json(res, 200, { ok: true }, { 'Set-Cookie': [`${named(req, COOKIE)}=${token}; ${flags(req)}`, ...(before ? [] : [`${named(req, KNOWN)}=${known.add()}; Max-Age=2592000; ${flags(req)}`])] });
  }

  const server = http.createServer({ connectionsCheckingInterval: 5000 }, async (req, res) => {
    try {
      if (!origins.has(req.headers.host)) return send(res, 404, 'text/plain', '');
      const path = req.url.split('?')[0];
      // Cloudflare puts "Allow: /" for everyone in front of this; the longer rule wins over it.
      if (path === '/robots.txt') return send(res, 200, 'text/plain', 'User-agent: *\nDisallow: /\nDisallow: /*\n');
      // Shut out after too many wrong tries. Someone signed in, or a device that was, goes on even from the same Wi-Fi.
      if (req.headers['cf-connecting-ip'] !== undefined && blocked.has(place(from(req))) && !known.limiter(cookie(req, KNOWN)) && !session(req, false)) return send(res, 403, HTML, ...shutOut(req.headers['accept-language']));
      if (req.method === 'POST') {
        if (!sameOrigin(req)) return json(res, 403, { error: 'origin' });
        if (path === '/login') {
          if (waiting >= 5) return json(res, 429, { error: 'busy' });
          waiting++; // before reading, so slow senders count too
          let body;
          try { body = await readJson(req); } catch (e) { waiting--; throw e; }
          // One at a time: parallel guesses cannot slip past the limit.
          queue = queue.then(() => login(req, res, body)).catch(() => { if (!res.headersSent) json(res, 500, { error: 'server' }); }).finally(() => waiting--);
          return;
        }
        if (path.startsWith('/admin/')) {
          const s = session(req, path !== '/admin/status'); // the page's own refreshing does not keep root signed in
          if (!app || !s || !isRoot(s)) return json(res, 404, { error: 'none' });
          s.admin ??= createAdmin(app, { self: s.key.slice(0, 16) });
          const action = path.slice(7);
          if (!Object.hasOwn(s.admin, action)) return json(res, 404, { error: 'none' });
          return json(res, 200, await s.admin[action](await readJson(req)));
        }
        if (path === '/prefs' && session(req)) {
          prefs.set(session(req).user, await readJson(req, 64 * 1024));
          return json(res, 200, { ok: true });
        }
        if (path === '/left' && session(req)) { // the page was closed or gone back from; the sign-in waits its 15 minutes
          session(req).left = Date.now();
          return json(res, 200, { ok: true });
        }
        if (path === '/active' && session(req)) {
          session(req).active = Date.now();
          return json(res, 200, { ok: true });
        }
        if (path === '/devices/end' && session(req)) { // one's own, signed in somewhere else
          const mine = session(req), { id } = await readJson(req);
          for (const s of sessions.endWhere((x) => x.id === id && x.user === mine.user && x.id !== mine.key.slice(0, 16))) log('kick', { user: s.user, from: s.from });
          return json(res, 200, { ok: true });
        }
        const leaving = path === '/logout' && session(req);
        if (leaving) {
          sessions.end(leaving);
          log('logout', { user: leaving.user, from: from(req) });
          return json(res, 200, { ok: true });
        }
        return json(res, 404, { error: 'none' });
      }
      if (req.method !== 'GET') return send(res, 405, 'text/plain', '');
      if (open.has(path)) return page(res, ...open.get(path));
      const user = session(req);
      if (path === '/') return page(res, HTML, user ? 'web/view.html' : 'web/login.html');
      if (path === '/admin' && !user) return page(res, HTML, 'web/login.html'); // signed out meanwhile and reloaded
      if (user && path === '/me') {
        const { systemUser, windowsUser, access, role } = may(user);
        const { shortcuts = DEFAULTS, ...mine } = prefs.get(user.user);
        return json(res, 200, { user: user.user, role, access, prefs: mine, shortcuts, system: platform.name, systemUser: systemUser ?? windowsUser ?? platform.user, solo: !!rdp && access === 'control' });
      }
      if (user && path === '/devices') return json(res, 200, sessions.list().filter((s) => s.user === user.user && s.id !== user.key.slice(0, 16)));
      if (user && isRoot(user) && path === '/admin') return page(res, HTML, 'web/admin.html');
      if (user && isRoot(user) && rootFiles.has(path)) return page(res, ...rootFiles.get(path));
      if (user) {
        if (privateFiles.has(path)) return page(res, ...privateFiles.get(path));
        if (!rdp || may(user).access !== 'control') return send(res, 404, 'text/plain', '');
        if (path === '/solo') return page(res, HTML, 'web/desk.html');
        if (path === '/engine') {
          res.writeHead(200, { ...HEADERS, 'Content-Type': JS, 'Content-Encoding': 'br', 'Cache-Control': 'private, max-age=604800' });
          return createReadStream(engine).on('error', () => res.destroy()).pipe(res);
        }
      }
      send(res, 404, 'text/plain', '');
    } catch (e) {
      if (!res.headersSent) json(res, 400, e.code && e.more ? reply(e) : { error: 'bad' });
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.maxConnections = 200;

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const user = origins.has(req.headers.host) && sameOrigin(req) && ['/rdp', '/view'].includes(req.url) ? session(req) : null;
    const { access } = user ? may(user) : {};
    if (!user || (req.url === '/view' ? !['control', 'view'].includes(access) : access !== 'control' || !rdp)) return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n', () => socket.destroy());
    wss.handleUpgrade(req, socket, head, (ws) => {
      user.sockets.add(ws);
      const how = req.url === '/view' ? 'view' : 'solo';
      log(`${how}.start`, { user: user.user, from: from(req), id: user.key.slice(0, 8) });
      keepAlive(ws);
      if (req.url === '/view') share(ws, user);
      else {
        solo?.close(1000, 'replaced');
        solo = ws;
        relay(ws, user);
      }
      ws.on('close', () => {
        user.sockets.delete(ws);
        user.seen = Date.now();
        if (solo === ws) solo = null;
        log(`${how}.end`, { user: user.user, from: from(req), id: user.key.slice(0, 8) });
      });
    });
  });

  function keepAlive(ws) {
    let alive = true;
    const beat = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, 30_000);
    ws.on('pong', () => { alive = true; });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => clearInterval(beat));
  }

  const helpers = new Map(); // child -> promise of its exit
  function share(ws, user) {
    const child = helper({ watching: may(user).access !== 'control' });
    helpers.set(child, new Promise((ok) => child.on('close', () => { helpers.delete(child); ok(); })));
    let said = '';
    child.stderr?.on('data', (d) => { said = (said + d).slice(-300); });
    user.active = Date.now();
    let warned = false;
    // A sign of life the page can see, and a word before signing out.
    const pulse = setInterval(() => {
      if (ws.readyState !== ws.OPEN) return;
      ws.send(Buffer.from([3]));
      const left = idleMs - (Date.now() - user.active), soon = left < 60_000;
      if (soon !== warned) ws.send(Buffer.from([4, soon ? Math.max(1, Math.round(left / 1000)) : 0])); // seconds left, 0: no longer
      warned = soon;
    }, 5000);
    // Counted here as well as on the phone: a phone left open, or lost, signs itself out.
    const idle = setInterval(() => { if (Date.now() - user.active > idleMs) sessions.end(user); }, Math.min(idleMs, 10_000));
    // A slow line makes the helper wait instead of filling this program's memory.
    child.stdout.on('data', splitter((message) => {
      if (ws.readyState !== ws.OPEN) return;
      ws.send(message, () => { if (child.stdout.isPaused() && ws.bufferedAmount < 1 << 20) child.stdout.resume(); });
      if (ws.bufferedAmount > 4 << 20) child.stdout.pause();
    }));
    child.stdin.on('error', () => {});
    const lines = pace((line) => { if (child.stdin.writable) child.stdin.write(`${line}\n`); });
    child.on('error', (e) => { log('helper.bad', { text: e.message }); ws.close(1011); });
    child.on('close', (code) => { if (code) log('helper.bad', { text: `${code} ${said.replace(/\s+/g, ' ').trim()}` }); ws.close(1011); });
    ws.on('message', (data, binary) => {
      if (ws.readyState !== ws.OPEN) return; // signed out: nothing more goes through
      const line = binary ? '' : data.toString('latin1');
      if (/^i [0-9a-f]{12}$/.test(line)) return; // only the Windows program looks for itself
      if (!isCommand(line)) return ws.close(1008);
      if (line !== 'n') user.active = Date.now();
      if (may(user).access !== 'control' && line !== 'n' && !['s', 'z'].includes(line[0])) return; // watching only
      lines.push(line);
    });
    ws.on('close', () => {
      clearInterval(idle);
      clearInterval(pulse);
      lines.flush();
      child.stdin.end(); // the helper lets go of held keys, then exits
      setTimeout(() => child.kill(), 1000).unref();
    });
  }

  function relay(ws, user) {
    user.active = Date.now(); // the page reports real touches; Remote Desktop chatters by itself
    const idle = setInterval(() => { if (Date.now() - user.active > idleMs) sessions.end(user); }, Math.min(idleMs, 10_000));
    let target = null;
    let opening = false;
    let first = Buffer.alloc(0);
    const giveUp = setTimeout(() => { if (!target) ws.close(1008); }, 20_000);
    ws.on('close', () => { clearTimeout(giveUp); clearInterval(idle); target?.destroy(); });
    ws.on('message', async (data) => {
      if (ws.readyState !== ws.OPEN) return;
      if (target) {
        if (!target.write(data)) { ws.pause(); target.once('drain', () => ws.resume()); }
        return;
      }
      if (opening) return ws.close(1008);
      try {
        first = Buffer.concat([first, data]);
        if (first.length > 8192) return ws.close(1009);
        const x224 = parseRequest(first);
        if (!x224) return;
        opening = true;
        if (rdp.ready && !await rdp.ready()) throw new Error('the Remote Desktop service is not running'); // another program could be waiting on its port
        // The address in the request is ignored: this gate leads to this PC only.
        const rdpSide = await openRdp({ ...rdp, x224 });
        if (ws.readyState !== ws.OPEN) return rdpSide.socket.destroy();
        target = rdpSide.socket;
        ws.send(buildResponse(rdp.host, rdpSide.x224, rdpSide.certs));
        target.on('data', (chunk) => {
          ws.send(chunk, () => { if (target.isPaused() && ws.bufferedAmount < 1 << 20) target.resume(); });
          if (ws.bufferedAmount > 4 << 20) target.pause();
        });
        target.on('close', () => ws.close(1000));
      } catch (e) {
        log('solo.bad', { text: e.message });
        if (ws.readyState === ws.OPEN) ws.send(buildError(e.code ?? 1));
        ws.close(1000);
      }
    });
  }

  await new Promise((ok, no) => server.once('error', no).listen(port, '127.0.0.1', ok));
  const at = `127.0.0.1:${server.address().port}`;
  origins.set(at, `http://${at}`);
  const sweeper = setInterval(() => sessions.sweep(), 10_000);

  return {
    url: `http://${at}`,
    limiter,
    sessions,
    unlock: () => { limiter.ok(); rootLimiter.ok(); },
    endWhere: (test) => sessions.endWhere(test),
    setPublic(url) {
      for (const host of origins.keys()) if (host !== at) origins.delete(host);
      if (url) origins.set(new URL(url).host, url);
    },
    status: () => ({ watching: wss.clients.size, sessions: sessions.list(), lockedMinutes: Math.ceil(Math.max(limiter.waitMs(), rootLimiter.waitMs(Date.now(), true)) / 60_000), rootFree: !rootLimiter.waitMs(Date.now(), true) }),
    async close() {
      clearInterval(sweeper);
      for (const child of helpers.keys()) child.stdin.end();
      const quiet = Promise.race([Promise.all(helpers.values()), new Promise((ok) => setTimeout(ok, 1000).unref())]);
      sessions.endAll();
      for (const ws of wss.clients) ws.terminate();
      server.close();
      server.closeAllConnections();
      await quiet;
    },
  };
}
