import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { createBlocked, place, shutOut } from '../server/blocked.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import test from 'node:test';
import { WebSocket } from 'ws';
import { Limiter, Sessions, codeAt, hashPassword, matchCode, newSecret } from '../server/auth.mjs';
import { createGate } from '../server/gate.mjs';
import { createPrefs } from '../server/prefs.mjs';
import { DEFAULTS, checkShortcuts } from '../server/shortcuts.mjs';
import { createUsers } from '../server/users.mjs';
import { parseRequest } from '../server/rdcleanpath.mjs';

const config = { user: '대표', password: await hashPassword('한글 비밀번호 12'), totp: newSecret(), };
const step = () => Math.floor(Date.now() / 30_000);
const post = (gate, path, body, headers = {}) => fetch(gate.url + path, { method: 'POST', headers: { origin: gate.url, ...headers }, body: JSON.stringify(body) });
const good = (s = step()) => ({ user: '대표', password: '한글 비밀번호 12', code: codeAt(config.totp, s) });
const owner = () => { const u = createUsers(); u.setRoot(config); return u; };
async function withGate(options, run) {
  const gate = await createGate({ users: owner(), rdp: { host: '127.0.0.1', port: 3389 }, ...options });
  try { await run(gate); } finally { gate.close(); }
}
const knock = (gate, headers, path = '/rdp') => new Promise((ok) => {
  const ws = new WebSocket(`${gate.url.replace('http', 'ws')}${path}`, { headers });
  ws.on('open', () => ok({ ws }));
  ws.on('unexpected-response', (_, res) => ok({ status: res.statusCode }));
  ws.on('error', () => {});
});

test('TOTP matches the RFC 6238 vector and refuses reuse', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(codeAt(secret, 1), '287082');
  assert.equal(matchCode(secret, '287082', 0, 59_000), 1);
  assert.equal(matchCode(secret, '287082', 1, 59_000), 0);
  assert.equal(matchCode(secret, '287082', 0, 200_000), 0);
});

test('before login only the login page is served', () => withGate({}, async (gate) => {
  for (const path of ['/engine', '/desk-script', '/me', '/rdp', '/view', '/solo', '/view-script', '/keys', '/admin-script', '/devices', '/layouts', '/../data/config.json', '/data/config.json']) assert.equal((await fetch(gate.url + path)).status, 404, path);
  assert.match(await (await fetch(gate.url)).text(), /data-hint="code6"/);
  assert.equal((await knock(gate, { origin: gate.url })).status, 403);
  assert.equal((await knock(gate, { origin: gate.url, cookie: 'knockpc=guess' })).status, 403);
}));

test('each wrong part is refused with the same answer', () => withGate({}, async (gate) => {
  for (const wrong of [{ user: 'x' }, { password: 'x' }, { code: '000000' }, { password: ['a'] }]) {
    const res = await post(gate, '/login', { ...good(), ...wrong });
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'wrong' });
    assert.equal(res.headers.get('set-cookie'), null);
  }
}));

test('login works once per code, and logout ends it', () => withGate({}, async (gate) => {
  const body = good();
  const res = await post(gate, '/login', body);
  assert.equal(res.status, 200);
  const set = res.headers.get('set-cookie');
  assert.match(set, /^knockpc=.*HttpOnly; SameSite=Strict/, 'this PC itself, over http');
  const cookie = set.split(';')[0];
  assert.equal((await post(gate, '/login', body)).status, 401, 'same code again');
  assert.equal((await fetch(`${gate.url}/me`, { headers: { cookie } })).status, 200);
  assert.equal((await knock(gate, { cookie, origin: 'https://evil.example' })).status, 403);
  assert.equal((await knock(gate, { cookie })).status, 403, 'no origin');
  const { ws } = await knock(gate, { cookie, origin: gate.url });
  const closed = new Promise((ok) => ws.on('close', ok));
  assert.equal((await post(gate, '/logout', {}, { cookie })).status, 200);
  await closed;
  assert.equal((await fetch(`${gate.url}/me`, { headers: { cookie } })).status, 404);
}));

test('five parallel failures lock it, even for the right answer', () => withGate({}, async (gate) => {
  await Promise.all(Array.from({ length: 5 }, () => post(gate, '/login', { ...good(), password: 'no' })));
  const res = await post(gate, '/login', good());
  assert.equal(res.status, 429);
  assert.equal((await res.json()).minutes, 5);
}));

test('foreign origin, foreign host and huge bodies are refused', () => withGate({}, async (gate) => {
  assert.equal((await post(gate, '/login', good(), { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post(gate, '/login', { ...good(), pad: 'x'.repeat(9000) })).status, 400);
  const status = await new Promise((ok) => http.get(gate.url, { headers: { host: 'evil.example' } }, (r) => { r.resume(); ok(r.statusCode); }));
  assert.equal(status, 404);
}));

test('limiter doubles and sessions expire', () => {
  const l = new Limiter({ free: 1, baseMs: 100 });
  l.fail(0); assert.equal(l.waitMs(0), 100);
  l.fail(100); assert.equal(l.waitMs(100), 200);
  const long = new Limiter({ free: 1 }); for (let i = 0; i < 6; i++) long.fail(i);
  assert.equal(long.waitMs(5), 320 * 60_000); assert.equal(long.waitMs(5, true), 5 * 60_000, 'root');
  const s = new Sessions({ idleMs: 100, maxMs: 250 });
  const token = s.create({}, 0);
  assert.ok(s.get(token, true, 90)); assert.ok(s.get(token, true, 180)); assert.ok(s.get(token, true, 245));
  assert.equal(s.get(token, true, 251), null);
});

test('broken handshakes are refused, partial ones wait', () => {
  assert.equal(parseRequest(Buffer.from([0x30])), null);
  assert.equal(parseRequest(Buffer.from([0x30, 0x10, 0xa0])), null);
  for (const bad of [[0x41, 1, 0], [0x30, 0], [0x30, 0x84, 1, 1, 1, 1], [0x30, 2, 0xa0, 9]]) assert.throws(() => parseRequest(Buffer.from(bad)));
});

test('a phone and another PC watch together, and leave separately', () => withGate({ helper: () => spawn(process.execPath, ['-e', 'process.stdin.resume().on("end",()=>process.exit())'], { stdio: ['pipe', 'pipe', 'ignore'] }) }, async (gate) => {
  const enter = async (s) => (await post(gate, '/login', good(s))).headers.get('set-cookie').split(';')[0];
  const now = step();
  const phone = await enter(now), pc = await enter(now + 1);
  const a = (await knock(gate, { cookie: phone, origin: gate.url }, '/view')).ws;
  const b = (await knock(gate, { cookie: pc, origin: gate.url }, '/view')).ws;
  await new Promise((ok) => setTimeout(ok, 150));
  assert.equal(a.readyState, a.OPEN);
  assert.equal(gate.status().watching, 2);
  const gone = new Promise((ok) => a.on('close', ok));
  await post(gate, '/logout', {}, { cookie: phone });
  await gone;
  assert.equal(b.readyState, b.OPEN);
  assert.equal((await fetch(`${gate.url}/me`, { headers: { cookie: pc } })).status, 200);
  const shut = new Promise((ok) => b.on('close', ok));
  b.send('format c:');
  assert.equal(await shut, 1008, 'unknown command closes the connection');
}));

test('each person keeps their own language, keyboard, speed and shortcuts', () => {
  const people = owner(), secret = newSecret(), prefs = createPrefs();
  people.add({ user: 'b', password: config.password, totp: secret, access: 'view' });
  return withGate({ users: people, prefs }, async (gate) => {
    assert.equal((await post(gate, '/prefs', { lang: 'ja' })).status, 404);
    const a = cookies(await post(gate, '/login', good())), b = cookies(await post(gate, '/login', { user: 'b', password: '한글 비밀번호 12', code: codeAt(secret, step()) }));
    const me = async (cookie) => (await fetch(gate.url + '/me', { headers: { cookie } })).json();
    for (const bad of [{ lang: 'xx' }, { speed: 99 }, { size: 'big' }, { shortcuts: [{ name: 'x', seq: [[99999]] }] }, { __proto__x: 1 }, { role: 'root' }]) assert.equal((await post(gate, '/prefs', bad, { cookie: a })).status, 400, JSON.stringify(bad));
    assert.equal((await post(gate, '/prefs', { lang: 'ja', layout: 'jp', size: 'tkl', speed: 3, shortcuts: [{ id: 'save', name: 'x', seq: [[1]] }, { name: '내 것', text: '안녕', enter: true, extra: 1 }] }, { cookie: a })).status, 200);
    const mine = await me(a);
    assert.deepEqual(mine.prefs, { speed: 3, lang: 'ja', layout: 'jp', size: 'tkl' });
    assert.deepEqual(mine.shortcuts, [DEFAULTS.find((d) => d.id === 'save'), { name: '내 것', text: '안녕', enter: true }]);
    assert.deepEqual((await me(b)).prefs, { speed: 5 });
    assert.deepEqual(checkShortcuts(DEFAULTS), DEFAULTS);
  });
});

test('one ends own sign-ins elsewhere, never someone else\'s', () => {
  const people = owner(), secret = newSecret();
  people.add({ user: 'b', password: config.password, totp: secret, access: 'view' });
  return withGate({ users: people }, async (gate) => {
    const now = step(), here = cookies(await post(gate, '/login', good(now))), there = cookies(await post(gate, '/login', good(now + 1))), b = cookies(await post(gate, '/login', { user: 'b', password: '한글 비밀번호 12', code: codeAt(secret, now) }));
    const ok = async (cookie) => (await fetch(gate.url + '/me', { headers: { cookie } })).status === 200;
    const list = await (await fetch(gate.url + '/devices', { headers: { cookie: here } })).json();
    assert.equal(list.length, 1);
    await post(gate, '/devices/end', { id: list[0].id }, { cookie: b });
    assert.ok(await ok(there), 'b cannot end it');
    await post(gate, '/devices/end', { id: list[0].id }, { cookie: here });
    assert.deepEqual([await ok(here), await ok(there), await ok(b)], [true, false, true]);
  });
});

test('only root manages, and looking at the list does not keep root signed in', () => {
  const people = owner(), secret = newSecret(), asked = [];
  people.add({ user: 'b', password: config.password, totp: secret, access: 'control' });
  const app = { users: people, adminStatus: (self) => { asked.push(self); return { self }; }, setAccess: () => ({ ok: true }) };
  return withGate({ users: people, app }, async (gate) => {
    const a = cookies(await post(gate, '/login', good())), b = cookies(await post(gate, '/login', { user: 'b', password: '한글 비밀번호 12', code: codeAt(secret, step()) }));
    assert.equal((await post(gate, '/admin/status', {}, { cookie: b })).status, 404);
    assert.equal((await fetch(gate.url + '/admin', { headers: { cookie: b } })).status, 404);
    assert.equal((await post(gate, '/admin/status', {}, { cookie: a, origin: 'https://evil.example' })).status, 403);
    for (const odd of ['constructor', '__proto__', 'nothing']) assert.equal((await post(gate, `/admin/${odd}`, {}, { cookie: a })).status, 404);
    const before = [...gate.sessions.all.values()].find((s) => s.user === '대표');
    before.seen -= 5000;
    const seen = before.seen;
    assert.equal((await post(gate, '/admin/status', {}, { cookie: a })).status, 200);
    assert.equal(before.seen, seen);
    assert.match(asked[0], /^[0-9a-f]{16}$/);
    assert.equal((await post(gate, '/admin/remove', { user: '대표' }, { cookie: a })).status, 400);
  });
});

const fakeHelper = (lines, options = '') => () => {
  const child = spawn(process.execPath, ['-e', `require('readline').createInterface({input:process.stdin}).on('line',l=>console.error(l)).on('close',()=>{console.error('END');setTimeout(()=>process.exit(),50)});${options}`], { stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.on('data', (d) => lines.push(...d.toString().trim().split(/\r?\n/)));
  return child;
};
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const cookies = (res) => res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

/** Until the helper has read that much: starting it can take long on a busy machine. */
const got = async (lines, n) => { for (let i = 0; i < 100 && lines.length < n; i++) await wait(100); };

test('after signing out nothing more reaches the PC, even from a page that ignores the close', () => {
  const lines = [];
  return withGate({ helper: fakeHelper(lines) }, async (gate) => {
    const cookie = cookies(await post(gate, '/login', good()));
    const { ws } = await knock(gate, { cookie, origin: gate.url }, '/view');
    ws.send('kd 29');
    await got(lines, 1);
    assert.deepEqual(lines, ['kd 29']);
    ws._receiver.removeAllListeners('conclude'); // a client that never answers the close
    await post(gate, '/logout', {}, { cookie });
    ws.send('kd 30');
    const shut = new Promise((ok) => ws.on('close', ok));
    await Promise.race([shut, wait(3000).then(() => { throw new Error('still connected'); })]);
    await wait(200);
    assert.deepEqual(lines, ['kd 29', 'END']);
  });
});

test('closing the gate waits until held keys are let go', async () => {
  const lines = [];
  const gate = await createGate({ users: owner(), helper: fakeHelper(lines) });
  const cookie = cookies(await post(gate, '/login', good()));
  const { ws } = await knock(gate, { cookie, origin: gate.url }, '/view');
  ws.send('kd 29');
  await wait(500);
  await gate.close();
  assert.ok(lines.includes('END'), lines.join());
});

test('a device that goes wrong five times is shut out, and stays so', () => {
  const path = join(mkdtempSync(join(tmpdir(), '막음 ')), 'blocked.json'), at = (ip) => ({ 'cf-connecting-ip': ip }), blocked = createBlocked(path);
  return withGate({ blocked }, async (gate) => {
    assert.equal(await (await fetch(gate.url + '/robots.txt')).text(), 'User-agent: *\nDisallow: /\nDisallow: /*\n');
    const cookie = cookies(await post(gate, '/login', good(step() - 1), at('192.0.2.1')));
    for (let i = 1; i <= 5; i++) assert.equal((await post(gate, '/login', { ...good(), user: 'x' }, at('192.0.2.1'))).status, i < 5 ? 401 : 403);
    const see = async (h) => (await fetch(gate.url, { headers: h })).status;
    assert.deepEqual([await see(at('192.0.2.1')), await see({ ...at('192.0.2.1'), cookie }), await see(at('192.0.2.2')), await see({})], [403, 200, 200, 200]);
    assert.ok(createBlocked(path).has('192.0.2.1'));
    blocked.free('192.0.2.1');
    assert.equal(await see(at('192.0.2.1')), 200);
    for (let i = 0; i < 19; i++) assert.equal(blocked.wrong('192.0.2.3', 'X', true), false);
    assert.equal(blocked.wrong('192.0.2.3', 'X', true), true, 'even root\'s name has an end');
    assert.deepEqual(['2001:db8::1', '2001:0DB8:0:0:5::', '::ffff:1.2.3.4', '1.2.3.4'].map(place), ['2001:db8:0:0::', '2001:db8:0:0::', '1.2.3.4', '1.2.3.4']);
  });
});

test('a code used a moment ago is told apart, and never counts as a wrong try', () => withGate({}, async (gate) => {
  const at = { 'cf-connecting-ip': '192.0.2.30' }, now = step(), same = good(now); // the half minute may change on the way
  assert.equal((await post(gate, '/login', same)).status, 200);
  for (let i = 0; i < 7; i++) assert.deepEqual(await (await post(gate, '/login', same, at)).json(), { error: 'used' });
  assert.deepEqual(await (await post(gate, '/login', { ...same, password: 'no' }, at)).json(), { error: 'wrong' });
  assert.equal((await post(gate, '/login', good(now + 1), at)).status, 200);
}));

test('a blocked device is told in its own language', () => {
  for (const [asked, lang] of [['ko-KR,en;q=0.5', 'ko'], ['fr, zh-CN', 'zh'], ['fr', 'en'], [undefined, 'en']]) assert.ok(shutOut(asked)[0].includes(`<html lang="${lang}">`), lang);
});

test('wrong tries at other names never keep root out', () => withGate({}, async (gate) => {
  for (let i = 0; i < 5; i++) await post(gate, '/login', { ...good(), user: 'nobody' });
  assert.equal((await post(gate, '/login', { ...good(), user: 'nobody' })).status, 429);
  assert.equal((await post(gate, '/login', good())).status, 200);
  for (let i = 0; i < 5; i++) await post(gate, '/login', { ...good(), password: 'no' });
  const res = await post(gate, '/login', good());
  assert.deepEqual([res.status, await res.json()], [429, { error: 'locked', minutes: 5 }]);
}));

test('strangers cannot lock out a device that signed in before', () => withGate({}, async (gate) => {
  const now = step();
  const cookie = cookies(await post(gate, '/login', good(now))).split('; ').find((c) => c.startsWith('known'));
  for (let i = 0; i < 5; i++) await post(gate, '/login', { ...good(), password: 'no' });
  assert.equal((await post(gate, '/login', good(now + 1))).status, 429, 'a new device waits');
  assert.equal((await post(gate, '/login', { ...good(now + 1), password: 'no' }, { cookie })).status, 401, 'still needs the password');
  assert.equal((await post(gate, '/login', good(now + 1), { cookie })).status, 200);
  for (let i = 0; i < 5; i++) await post(gate, '/login', { ...good(), password: 'no' }, { cookie });
  assert.equal((await post(gate, '/login', good(), { cookie })).status, 429, 'its own guesses are limited too');
  gate.unlock();
  assert.equal(gate.status().lockedMinutes, 0);
}));

test('old failures are forgotten after a quiet day', () => {
  const l = new Limiter({ free: 2 }), day = 24 * 3600_000;
  l.fail(day); l.fail(3 * day);
  assert.equal(l.waitMs(3 * day), 0);
  l.fail(3 * day + 1);
  assert.ok(l.waitMs(3 * day + 1) > 0);
});

test('a minute before signing out the page is told, and a touch takes it back', () => withGate({ idleMs: 62_000, helper: fakeHelper([]) }, async (gate) => {
  const cookie = cookies(await post(gate, '/login', good()));
  const { ws } = await knock(gate, { cookie, origin: gate.url }, '/view');
  const told = [];
  ws.on('message', (m) => { if (m[0] === 4) told.push(m[1]); });
  await wait(5300);
  assert.ok(told[0] > 50 && told[0] <= 60, String(told));
  const keep = setInterval(() => post(gate, '/active', {}, { cookie }).catch(() => {}), 500);
  await wait(5000);
  clearInterval(keep);
  assert.deepEqual(told.slice(1), [0]);
}));

test('a remote desktop nobody touches is signed out', () => withGate({ idleMs: 300 }, async (gate) => {
  const cookie = cookies(await post(gate, '/login', good()));
  const { ws } = await knock(gate, { cookie, origin: gate.url });
  const began = Date.now();
  await Promise.race([new Promise((ok) => ws.on('close', ok)), wait(3000)]);
  assert.ok(Date.now() - began < 2500);
  assert.equal((await fetch(`${gate.url}/me`, { headers: { cookie } })).status, 404);
}));

test('a person who may only watch cannot touch anything, and rights change at once', async () => {
  const lines = [], people = createUsers(), secret = newSecret();
  people.setRoot(config);
  people.add({ user: 'Guest', password: config.password, totp: secret, access: 'view' });
  await withGate({ users: people, helper: fakeHelper(lines) }, async (gate) => {
    const cookie = cookies(await post(gate, '/login', { user: 'guest', password: '한글 비밀번호 12', code: codeAt(secret, step()) }));
    const me = await (await fetch(gate.url + '/me', { headers: { cookie } })).json();
    assert.deepEqual([me.user, me.access, me.role, me.solo], ['Guest', 'view', 'user', false]);
    assert.equal((await fetch(gate.url + '/solo', { headers: { cookie } })).status, 404);
    assert.equal((await knock(gate, { cookie, origin: gate.url })).status, 403, 'no remote desktop');
    const { ws } = await knock(gate, { cookie, origin: gate.url }, '/view');
    for (const l of ['n', 'kd 29', 'd 0', 't 6rCA', 'p', 'a 1 1', 's']) ws.send(l);
    await got(lines, 2);
    await wait(200); // and nothing else comes
    assert.deepEqual(lines, ['n', 's']);
    people.setAccess('guest', 'control');
    ws.send('kd 29');
    await got(lines, 3);
    assert.deepEqual(lines, ['n', 's', 'kd 29']);
    const shut = new Promise((ok) => ws.on('close', ok));
    const [one] = gate.status().sessions;
    assert.deepEqual([one.user, one.watching], ['Guest', true]);
    assert.ok(!JSON.stringify(one).includes(cookie.split('=')[1].slice(0, 20)), 'the list gives away no token');
    assert.equal(gate.endWhere((s) => s.id === one.id).length, 1);
    await shut;
    assert.equal((await fetch(gate.url + '/me', { headers: { cookie } })).status, 404);
  });
});

test('one person\'s code does not open another\'s account, and a removed one is refused', async () => {
  const people = createUsers(), secret = newSecret();
  people.setRoot(config);
  people.add({ user: 'b', password: config.password, totp: secret, access: 'view' });
  await withGate({ users: people }, async (gate) => {
    assert.equal((await post(gate, '/login', { ...good(), user: 'b' })).status, 401);
    people.remove('b');
    assert.equal((await post(gate, '/login', { user: 'b', password: '한글 비밀번호 12', code: codeAt(secret, step()) })).status, 401);
  });
});
