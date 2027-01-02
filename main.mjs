
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { createControl } from './server/control.mjs';
import { createEvents } from './server/events.mjs';
import { createGate } from './server/gate.mjs';
import { platform } from './server/platform/index.mjs';
import { createBlocked } from './server/blocked.mjs';
import { createPrefs } from './server/prefs.mjs';
import { checkShortcuts } from './server/shortcuts.mjs';
import { Told } from './server/told.mjs';
import { findCloudflared, openTunnel } from './server/tunnel.mjs';
import { createUsers } from './server/users.mjs';
import { createVault } from './server/vault.mjs';

const HOUR = 3600_000;
const CHOICES = [0, 1, 3, 6, 12, 24]; // hours to stay open; 0 = until closed by hand
const data = fileURLToPath(new URL('./data/', import.meta.url));
const configPath = `${data}config.json`;
mkdirSync(data, { recursive: true, mode: 0o700 });
process.env.KNOCKPC_DATA = data;

const show = (url) => (process.env.KNOCKPC_NO_BROWSER ? console.log(url) : platform.openBrowser(url));
// Runs without a window. Starting it again only brings back the page of the one already running.
const runningPath = `${data}running.json`;
async function running() {
  try {
    const { url } = JSON.parse(readFileSync(runningPath, 'utf8'));
    const [base, key] = url.split('/#');
    const res = await fetch(`${base}/do/status`, { method: 'POST', headers: { origin: base, 'x-key': key }, body: '{}', signal: AbortSignal.timeout(2000) });
    return res.ok ? url : null;
  } catch { return null; }
}
// Holding this name is what makes an instance the only one, even while it is still starting.
const only = net.createServer((s) => s.destroy());
const first = await new Promise((ok) => only.once('error', () => ok(false)).listen(platform.lockAddress(createHash('sha256').update(data.toLowerCase()).digest('hex').slice(0, 24)), () => ok(true)));
only.unref();
if (first) {
  const url = await running(); // one from before this check existed
  if (url) { show(url); await new Promise((ok) => setTimeout(ok, 500)); process.exit(0); }
}
if (!first) {
  for (let i = 0; i < 40; i++) {
    const url = await running();
    if (url) { show(url); break; }
    await new Promise((ok) => setTimeout(ok, 250));
  }
  await new Promise((ok) => setTimeout(ok, 500));
  process.exit(0);
}
rmSync(runningPath, { force: true });

const { log, history } = createEvents(`${data}events.jsonl`, `${data}log.txt`);
process.on('uncaughtException', (e) => { log('crash', { text: e.message }); console.error(e); process.exit(1); });
const folderState = await platform.closeFolder(fileURLToPath(new URL('./', import.meta.url)), `${data}acl.txt`).catch(() => 'open');
if (folderState !== 'fine') log(`folder.${folderState}`);
await platform.prepare();

const old = {}; // choices from before they belonged to a person
try { old.shortcuts = checkShortcuts(JSON.parse(readFileSync(`${data}shortcuts.json`, 'utf8'))); } catch { /* none */ }
try { const v = Number(readFileSync(`${data}speed.txt`, 'utf8')); if (v >= 1 && v <= 10) old.speed = Math.round(v); } catch { /* none */ }
const prefs = createPrefs(`${data}prefs.json`, old);
const blocked = createBlocked(`${data}blocked.json`);
const users = createUsers(configPath, createVault());
if (users.foreign) log('foreign');
try { users.lockUp(); } catch (e) { console.warn(`The account file could not be locked: ${e.message}`); }
let tunnel = null;
let publicUrl = null;
let closer = null;
let closesAt = null;
let problem = null; // why the last tunnel stopped by itself
let unreachable = false;
let awake = null;
let misses = 0;
const settingsPath = `${data}settings.json`;
let hours = 0;
try { const kept = JSON.parse(readFileSync(settingsPath, 'utf8')).hours; if (CHOICES.includes(kept)) hours = kept; } catch { /* first run */ }

const app = {
  users,
  systemUser: platform.user,
  status: () => ({ root: !!users.root(), cloudflared: !!findCloudflared(), install: platform.tunnelInstall, localUrl: gate.url, publicUrl, opening: !!tunnel && !publicUrl, hours, closesAt, problem, unreachable, watching: gate.status().watching, lockedMinutes: gate.status().lockedMinutes }),
  adminStatus: (self) => ({ users: users.list(), sessions: gate.status().sessions.map((s) => ({ ...s, self: s.id === self })), blocked: blocked.list(), lockedMinutes: gate.status().lockedMinutes, open: !!publicUrl, closesAt }),
  history,
  register({ kind, ...next }) {
    const before = users.root()?.user;
    if (kind === 'add') users.add(next);
    else if (kind === 'renew') users.renew(next.user, next);
    else users.setRoot(next);
    if (kind !== 'add') gate.endWhere((s) => s.user === next.user || (kind === 'root' && s.user === before)); // old sign-ins end with the old password
    log(`user.${kind}`, { user: next.user });
  },
  setAccess(user, access) {
    users.setAccess(user, access);
    log(`user.${access}`, { user });
    gate.endWhere((s) => s.user === user); // their page starts again with the new rights
    return { ok: true };
  },
  removeUser(user) {
    users.remove(user);
    prefs.remove(user);
    gate.endWhere((s) => s.user === user);
    log('user.remove', { user });
    return { ok: true };
  },
  kick(which) {
    for (const s of gate.endWhere(which)) log('kick', { user: s.user, from: s.from });
    return { ok: true };
  },
  /** Back to the first start. The log stays, so what happened before is not hidden. */
  reset() {
    log('reset');
    users.reset();
    prefs.reset();
    blocked.reset();
    for (const name of ['shortcuts.json', 'speed.txt', 'settings.json']) rmSync(`${data}${name}`, { force: true });
    hours = 0;
    setTimeout(() => app.closeTunnel(), 300); // after the answer has gone out
    return { ok: true };
  },
  unblock(from) { blocked.free(from); log('unblock', { from }); return { ok: true }; },
  unlock() { gate.unlock(); log('unlock'); return { ok: true }; },
  /** Also works while open: the time then counts from now. */
  setHours(next) {
    if (!CHOICES.includes(next)) throw new Told('bad');
    hours = next;
    writeFileSync(settingsPath, JSON.stringify({ hours }));
    clearTimeout(closer);
    closesAt = null;
    if (tunnel && hours) {
      closesAt = Date.now() + hours * HOUR;
      closer = setTimeout(() => { log('time', { hours }); app.closeTunnel(); }, hours * HOUR);
    }
    return { ok: true };
  },
  open(next) {
    if (!users.root()) throw new Told('start-over');
    if (!CHOICES.includes(next)) throw new Told('bad');
    if (tunnel) return app.setHours(next);
    problem = null;
    const mine = tunnel = openTunnel({
      target: gate.url,
      folder: data,
      onUrl(url) {
        publicUrl = url;
        gate.setPublic(url);
        log('open');
      },
      onEnd(reason) {
        if (tunnel !== mine) return;
        app.closeTunnel();
        problem = reason;
        log(reason.code === 'stopped' ? 'tunnel.bad' : 'tunnel.bad.start', reason);
      },
    });
    platform.stayAwake().then((child) => { if (tunnel === mine) awake = child; else child?.kill(); }).catch(() => {});
    return app.setHours(next);
  },
  closeTunnel() {
    const open = tunnel;
    tunnel = null;
    publicUrl = null;
    clearTimeout(closer);
    closesAt = null;
    gate.setPublic(null);
    gate.sessions.endAll();
    awake?.kill();
    awake = null;
    unreachable = false;
    misses = 0;
    if (open) { open.stop(); log('close'); }
    return { ok: true };
  },
  async quit() {
    app.closeTunnel();
    await gate.close(); // waits for the helpers to let go of held keys
    control.close();
    process.exit(0);
  },
};

const gate = await createGate({ blocked, users, prefs, app, log });
const control = await createControl({ app });
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => app.quit());
process.on('exit', () => { tunnel?.stop(); awake?.kill(); rmSync(runningPath, { force: true }); });
// Cloudflare can lose a tunnel without cloudflared noticing, for example after a long sleep.
setInterval(async () => {
  const url = publicUrl;
  if (!url) return;
  const ok = await fetch(`${url}/style`, { signal: AbortSignal.timeout(10_000) }).then((r) => r.ok, () => false);
  if (url !== publicUrl) return;
  misses = ok ? 0 : misses + 1;
  if (misses === 3) log('lost');
  if (unreachable && ok) log('back');
  unreachable = misses >= 3;
}, 60_000).unref();
writeFileSync(runningPath, JSON.stringify({ url: control.url, pid: process.pid }));
show(control.url);
