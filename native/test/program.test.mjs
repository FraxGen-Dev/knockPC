// The real program, started as a person would, and spoken to from outside. Needs a build with --features testing: KNOCKPC_EXE says where.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { codeAt, hashPassword, newSecret } from '../../server/auth.mjs';

const exe = process.env.KNOCKPC_EXE, wait = (ms) => new Promise((r) => setTimeout(r, ms)), step = () => Math.floor(Date.now() / 30_000);
const WORD = '한글 비밀번호 12', stored = await hashPassword(WORD);
const person = (user, role = 'root', access = 'control') => ({ user, role, access, made: 1, password: stored, totp: newSecret() });
const fake = `const o=process.stdout,say=(t,b)=>{const h=Buffer.alloc(5);h.writeUInt32LE(b.length+1);h[4]=t;o.write(Buffer.concat([h,b]))};say(2,Buffer.from('{}'));let s='';process.stdin.on('data',d=>{s+=d;let i;while((i=s.indexOf('\\n'))>=0){say(1,Buffer.from(s.slice(0,i)));s=s.slice(i+1)}}).on('end',()=>{require('fs').appendFileSync(process.env.OUT,'end\\n');process.exit(0)})`;

// Stand-ins: the clipboard is a file, and the sound is two pieces of silence.
const clip = `const fs=require('fs'),[,,what]=process.argv,d=process.env.CLIP;let s='';process.stdin.on('data',x=>s+=x).on('end',()=>{if(what==='get')process.stdout.write(fs.existsSync(d+'/clip')?fs.readFileSync(d+'/clip'):'n');else if(what==='folder')process.stdout.write(d);else{if(what==='image'&&!s.includes('.png'))process.exit(1);fs.writeFileSync(d+'/put',what+'\\n'+s)}})`;
const sound = `const m=Buffer.alloc(4+1+6+1920);m.writeUInt32LE(m.length-4);m[4]=7;process.stdout.write(Buffer.concat([Buffer.from([2,0,0,0,8,1]),m,m]));process.stdin.on('end',()=>process.exit(0)).resume()`;

async function start({ users = [person('대표')], env = {}, files = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'knock 한글 ')), helper = join(dir, 'fake.cjs');
  writeFileSync(helper, fake);
  writeFileSync(join(dir, 'clip.cjs'), clip);
  writeFileSync(join(dir, 'sound.cjs'), sound);
  if (users) writeFileSync(join(dir, 'config.json'), JSON.stringify({ users }));
  for (const [n, t] of Object.entries(files)) writeFileSync(join(dir, n), t);
  const child = spawn(exe, [], { env: { ...process.env, KNOCKPC_DATA: dir, KNOCKPC_NO_BROWSER: '1', KNOCKPC_TEST_HELPER: `${process.execPath}|${helper}`, OUT: join(dir, 'out.txt'), CLIP: dir, KNOCKPC_TEST_CLIP: `${process.execPath}|${join(dir, 'clip.cjs')}`, KNOCKPC_TEST_SOUND: `${process.execPath}|${join(dir, 'sound.cjs')}`, KNOCKPC_TEST_FOLDER: dir, ...env, ...Object.fromEntries(Object.entries(env).filter(([, v]) => v === undefined)) }, stdio: ['ignore', 'pipe', 'pipe'] });
  const gone = new Promise((r) => child.on('exit', r)), url = await new Promise((r) => { let t = ''; child.stdout.on('data', (d) => { t += d; if (/\n/.test(t)) r(t.trim()); }); gone.then(() => r('')); });
  const [own, key] = url.split('/#');
  const act = async (name, body = {}) => (await fetch(`${own}/do/${name}`, { method: 'POST', headers: { origin: own, 'x-key': key }, body: JSON.stringify(body) })).json();
  const gate = url && (await act('status')).localUrl;
  const post = (path, body, headers = {}) => fetch(gate + path, { method: 'POST', headers: { origin: gate, ...headers }, body: JSON.stringify(body) });
  const form = (u, s = step()) => ({ user: u.user, password: WORD, code: codeAt(u.totp, s) });
  const login = async (u, headers, s) => { const r = await post('/login', form(u, s), headers); return { status: r.status, body: await r.json(), set: r.headers.getSetCookie(), cookie: r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') }; };
  const ws = (path, headers) => new Promise((ok) => { const w = new WebSocket(gate.replace('http', 'ws') + path, { headers: { origin: gate, ...headers } }), got = []; w.on('message', (d) => got.push(d)); w.on('open', () => ok({ ws: w, got, closed: new Promise((r) => w.on('close', (c) => r(c))) })); w.on('unexpected-response', (_, r) => ok({ status: r.statusCode })); w.on('error', () => {}); });
  return { dir, child, gone, url, own, key, act, gate, post, form, login, ws, users, log: () => readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse), async stop() { if (child.exitCode === null) { await act('quit').catch(() => child.kill()); await Promise.race([gone, wait(3000)]); child.kill(); } await wait(50); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } };
}
const run = (name, options, body) => test(name, { concurrency: true }, async () => { const p = await start(options); try { await body(p); } finally { await p.stop(); } });
const raw = (gate, text) => new Promise((ok) => { const { hostname, port } = new URL(gate), s = connect(+port, hostname, () => s.write(text)); let t = ''; s.on('data', (d) => t += d).on('close', () => ok(t)).on('error', () => ok(t)); setTimeout(() => s.destroy(), 3000); });

test('the program', { concurrency: 4 }, async (t) => {
  const go = (name, options, body) => t.test(name, async () => { const p = await start(options); try { await body(p); } finally { await p.stop(); } });
  await Promise.all([
    go('a newer one takes over, also when the older one is slow to leave', { env: { KNOCKPC_TEST_VERSION: '9.0.0', KNOCKPC_TEST_SLOW: '5000' } }, async (p) => {
      const two = spawn(exe, [], { env: { ...process.env, KNOCKPC_DATA: p.dir, KNOCKPC_NO_BROWSER: '1', KNOCKPC_TEST_VERSION: '9.0.1' }, stdio: ['ignore', 'pipe', 'ignore'] });
      try {
        const url = await new Promise((ok) => { let t = ''; two.stdout.on('data', (d) => { t += d; if (/\n/.test(t)) ok(t.trim()); }); two.on('exit', () => ok('')); });
        assert.ok(url && url !== p.url, 'the new one shows its own page, not the old one');
        await Promise.race([p.gone, wait(5000)]);
        assert.notEqual(p.child.exitCode, null, 'the old one is gone');
        const [own, key] = url.split('/#');
        assert.equal((await fetch(`${own}/do/status`, { method: 'POST', headers: { origin: own, 'x-key': key }, body: '{}' })).status, 200);
      } finally { two.kill(); await new Promise((ok) => (two.exitCode === null && two.signalCode === null ? two.on('exit', ok) : ok())); }
    }),
    go('before sign-in only the sign-in page is served', {}, async (p) => {
      for (const path of ['/engine', '/desk-script', '/me', '/rdp', '/view', '/solo', '/view-script', '/keys', '/admin-script', '/account', '/devices', '/layouts', '/../data/config.json', '/data/config.json', '/words/../../data/config.json']) assert.equal((await fetch(p.gate + path)).status, 404, path);
      assert.match(await (await fetch(p.gate + '/admin')).text(), /login-script/);
      const r = await fetch(p.gate);
      assert.match(await r.text(), /data-hint="code6"/);
      for (const [n, v] of [['content-security-policy', /default-src 'none'/], ['cache-control', /no-store/], ['x-frame-options', /DENY/], ['x-content-type-options', /nosniff/]]) assert.match(r.headers.get(n), v);
      assert.equal((await p.ws('/view', {})).status, 403);
      assert.equal((await p.ws('/rdp', {})).status, 403);
      for (const f of ['/style', '/i18n', '/words/ko', '/words/ru', '/login-script']) assert.equal((await fetch(p.gate + f)).status, 200, f);
    }),
    go('each wrong part gets the same answer; a code works once; signing out ends it', {}, async (p) => {
      const [u] = p.users, good = p.form(u);
      for (const wrong of [{ user: 'x' }, { password: 'x' }, { code: '000000' }, { user: 5 }]) { const r = await p.post('/login', { ...good, ...wrong }); assert.deepEqual([r.status, await r.json()], [401, { error: 'wrong' }]); }
      const a = await p.login(u);
      assert.equal(a.status, 200);
      assert.ok(a.set.every((c) => /HttpOnly; SameSite=Strict/.test(c)) && a.set.length === 2);
      assert.equal((await p.login(u)).status, 401, 'used code');
      const me = await (await fetch(`${p.gate}/me`, { headers: { cookie: a.cookie } })).json();
      assert.deepEqual([me.user, me.role, me.access, me.prefs.speed, me.shortcuts.length], [u.user, 'root', 'control', 5, 21]);
      assert.equal((await p.post('/logout', {}, { cookie: a.cookie })).status, 200);
      assert.equal((await fetch(`${p.gate}/me`, { headers: { cookie: a.cookie } })).status, 404);
      assert.deepEqual(p.log().map((l) => l.e), ['login.bad', 'login.bad', 'login.bad', 'login.bad', 'login.ok', 'login.bad', 'logout']);
      assert.ok(!JSON.stringify(p.log()).includes(WORD));
    }),
    go('wrong tries at other names never keep root out; at root it is always five minutes', {}, async (p) => {
      const [root] = p.users, bad = (user) => Promise.all(Array.from({ length: 5 }, () => p.post('/login', { user, password: 'y', code: '123456' })));
      await bad('x');
      assert.equal((await p.post('/login', { user: 'x' })).status, 429);
      assert.equal((await p.login(root, {}, step() - 1)).status, 200, 'root comes in from a new device');
      assert.ok((await bad(root.user)).every((r) => r.status === 401));
      const r = await p.login(root);
      assert.deepEqual([r.status, r.body], [429, { error: 'locked', minutes: 5 }]);
    }),
    go('five failures at once lock strangers out, not a device that signed in before', { users: [person('root'), person('Kim', 'user', 'view')] }, async (p) => {
      const u = p.users[1], a = await p.login(u, {}, step() - 1), known = a.set.map((c) => c.split(';')[0]).find((c) => c.startsWith('known='));
      const all = await Promise.all(Array.from({ length: 5 }, () => p.post('/login', { user: 'x', password: 'y', code: '123456' })));
      assert.ok(all.every((r) => r.status === 401));
      const r = await p.login(u);
      assert.deepEqual([r.status, r.body], [429, { error: 'locked', minutes: 10 }]);
      assert.equal((await p.login(u, { cookie: known })).status, 200);
      assert.equal((await p.act('status')).lockedMinutes, 10);
    }),
    go('a device that goes wrong five times is shut out until root lets it in again', { users: [person('root'), person('Kim', 'user', 'view')] }, async (p) => {
      const [root, kim] = p.users, at = (ip) => ({ 'cf-connecting-ip': ip }), bad = (user, ip) => p.post('/login', { user, password: 'y', code: '123456' }, at(ip)), get = (path, h) => fetch(p.gate + path, { headers: h }).then(async (r) => [r.status, await r.text()]);
      const robots = await get('/robots.txt', {}); assert.deepEqual(robots, [200, 'User-agent: *\nDisallow: /\nDisallow: /*\n']);
      const r = await p.login(root, at('2001:db8:1:2::9'), step() - 1), R = { cookie: r.cookie }, status = async () => (await p.post('/admin/status', {}, R)).json();
      for (let i = 1; i <= 5; i++) assert.equal((await bad('x', `2001:db8:1:2::${i}`)).status, i < 5 ? 401 : 403, `try ${i}`);
      for (const path of ['/', '/style', '/login-script']) { const [code, text] = await get(path, at('2001:db8:1:2:ffff::1')); assert.equal(code, 403); assert.match(text, /<html lang="en">[^]*막혀[^]*blocked/); }
      const own = await fetch(p.gate, { headers: { ...at('2001:db8:1:2::1'), 'accept-language': 'fr;q=0.9, ja-JP, en' } }); assert.match(await own.text(), /<html lang="ja">/); assert.match(own.headers.get('content-security-policy'), /^default-src 'none'; style-src 'unsafe-inline'/); assert.match((await fetch(p.gate)).headers.get('content-security-policy'), /style-src 'self'/);
      assert.equal((await p.post('/login', p.form(root), at('2001:db8:1:2::7'))).status, 403, 'nothing gets in from there');
      assert.equal((await get('/', { ...at('2001:db8:1:2::9'), ...R }))[0], 200, 'someone signed in goes on from the same Wi-Fi');
      assert.equal((await get('/', { ...at('2001:db8:1:2::9'), cookie: r.cookie.split('; ').find((c) => c.startsWith('known=')) }))[0], 200, 'a device that signed in before');
      assert.equal((await get('/', at('2001:db8:1:3::1')))[0], 200, 'another place');
      const list = (await status()).blocked; assert.deepEqual(list.map((b) => b.from), ['2001:db8:1:2::']);
      assert.ok(readFileSync(join(p.dir, 'blocked.json'), 'utf8').includes('2001:db8:1:2::'));
      assert.equal((await p.post('/admin/unblock', { from: list[0].from })).status, 404, 'only root');
      assert.equal((await p.post('/admin/unblock', { from: list[0].from }, R)).status, 200);
      assert.equal((await get('/', at('2001:db8:1:2::1')))[0], 200);
      assert.deepEqual((await status()).blocked, []);
      for (let i = 0; i < 5; i++) assert.equal((await bad(root.user, '192.0.2.7')).status, 401); // at root's name: five minutes, not shut out
      assert.equal((await bad(root.user, '192.0.2.7')).status, 429);
      assert.equal((await get('/', at('192.0.2.7')))[0], 200);
      for (let i = 0; i < 6; i++) await bad('x', '127.0.0.1'); // what a page of this PC sends carries no such address
      assert.equal((await get('/', {}))[0], 200);
    }),
    go('a code used a moment ago is told apart, and never counts as a wrong try', {}, async (p) => {
      const [u] = p.users, at = { 'cf-connecting-ip': '192.0.2.30' }, now = step(); // the half minute may change on the way
      assert.equal((await p.login(u, {}, now)).status, 200);
      for (let i = 0; i < 7; i++) { const r = await p.login(u, at, now); assert.deepEqual([r.status, r.body], [401, { error: 'used' }]); }
      assert.deepEqual((await p.post('/login', { ...p.form(u, now), password: 'wrong password' }, at).then((r) => r.json())), { error: 'wrong' }, 'says nothing unless the password is right');
      assert.equal((await p.login(u, at, now + 1)).status, 200);
    }),
    go('the log is set aside when it grows, and still shown', { files: { 'events.jsonl': `${JSON.stringify({ t: 1, e: 'old', text: 'x'.repeat(1000) })}\n`.repeat(2200) } }, async (p) => {
      const r = await p.login(p.users[0]), { events } = await (await p.post('/admin/history', {}, { cookie: r.cookie })).json();
      assert.equal(events.length, 500);
      assert.deepEqual([events[0].e, events.at(-1).e], ['login.ok', 'old']);
      assert.ok(readFileSync(join(p.dir, 'events.jsonl'), 'utf8').length < 10_000);
    }),
    go('files come in by pieces, into one folder, never over another, and lie ready to be pasted', { users: [person('root'), person('Kim', 'user'), person('Lee', 'user', 'view')] }, async (p) => {
      const [root, kim, lee] = await Promise.all(p.users.map((u) => p.login(u))), C = (w) => ({ cookie: w.cookie }), json = async (r) => [r.status, await r.json()];
      const piece = (id, at, body, who = root, more = {}) => fetch(`${p.gate}/send/${id}/${at}`, { method: 'POST', headers: { origin: p.gate, ...C(who), ...more }, body }).then(json).catch(() => ['cut']);
      const big = Buffer.alloc(5 << 20, '가나다 ');
      const [, { id }] = await json(await p.post('/send', { name: '..\\..\\보고서 1.pdf', size: big.length }, C(root)));
      assert.deepEqual(await piece(id, 0, big.subarray(0, 2 << 20)), [200, { at: 2 << 20 }]);
      assert.deepEqual(await piece(id, 5, big.subarray(5, 9)), [200, { at: 2 << 20 }], 'says where to go on');
      assert.deepEqual(await piece(id, 2 << 20, Buffer.alloc(4 << 20)), [200, { at: 2 << 20 }], 'never more than was said');
      assert.deepEqual(await piece(id, 2 << 20, big.subarray(0, 5), kim).then((r) => r[0]), 404, 'nobody else adds to it');
      { const u = new URL(p.gate), lost = connect(+u.port, u.hostname, () => lost.write(`POST /send/${id}/${2 << 20} HTTP/1.1\r\nHost: ${u.host}\r\nOrigin: ${p.gate}\r\nCookie: ${root.cookie}\r\nContent-Length: 1000\r\n\r\n${'x'.repeat(0)}`)); lost.on('error', () => {}); await wait(200); } // a phone that lost its line in the middle
      assert.equal((await piece(id, 2 << 20, big.subarray(0, 5), root, { origin: 'https://evil.example' }))[0], 403);
      assert.deepEqual(await piece(id, 2 << 20, big.subarray(2 << 20)), [200, { at: big.length }]);
      const [, empty] = await json(await p.post('/send', { name: '보고서 1.pdf', size: 0 }, C(root)));
      assert.deepEqual(await json(await p.post('/sent', { ids: [id] }, C(kim))), [400, { error: 'bad' }]);
      assert.deepEqual(await json(await p.post('/sent', { ids: [id, empty.id] }, C(root))), [200, { ready: true, names: ['보고서 1.pdf', '보고서 1 (2).pdf'] }]);
      const at = join(p.dir, 'KnockPC');
      assert.ok(readFileSync(join(at, '보고서 1.pdf')).equals(big));
      assert.match(readFileSync(join(at, '보고서 1.pdf:Zone.Identifier'), 'utf8'), /ZoneId=3/);
      assert.equal(readFileSync(join(p.dir, 'put'), 'utf8'), `files\n${join(at, '보고서 1.pdf')}\n${join(at, '보고서 1 (2).pdf')}\n`);
      assert.deepEqual(readdirSync(at).sort(), ['보고서 1 (2).pdf', '보고서 1.pdf']);
      const [, pic] = await json(await p.post('/send', { name: 'x.png', size: 3 }, C(kim)));
      await piece(pic.id, 0, 'abc', kim);
      assert.equal((await json(await p.post('/sent', { ids: [pic.id], image: true }, C(kim))))[1].ready, true);
      assert.match(readFileSync(join(p.dir, 'put'), 'utf8'), /^image\n/);
      for (const path of ['/send', '/sent', '/clip', '/folder', `/send/${id}/0`]) { assert.equal((await p.post(path, { name: 'a', size: 1, ids: [] }, C(lee))).status, 404, `${path}: looks only`); assert.equal((await p.post(path, {})).status, 404, `${path}: a stranger`); }
      for (const bad of [{ name: 5, size: 1 }, { name: 'a', size: -1 }, { name: 'a' }]) assert.equal((await p.post('/send', bad, C(root))).status, 400);
      assert.deepEqual(await json(await p.post('/send', { name: 'a', size: 2 ** 52 }, C(root))), [400, { error: 'full' }]);
      await p.post('/send', { name: 'half.bin', size: 100 }, C(kim));
      assert.equal(readdirSync(at).filter((f) => f.endsWith('.part')).length, 1);
      await p.post('/logout', {}, C(kim));
      for (let i = 0; i < 60 && readdirSync(at).some((f) => f.endsWith('.part')); i++) await wait(250);
      assert.ok(!readdirSync(at).some((f) => f.endsWith('.part')), 'half a file goes with its sender');
      assert.deepEqual(p.log().filter((l) => l.e === 'file.in').map((l) => l.text), ['보고서 1.pdf', '보고서 1 (2).pdf', 'x.png']);
    }),
    go('what was copied on the PC goes only to who may control it, and only that', { users: [person('root'), person('Kim', 'user'), person('Lee', 'user', 'view')] }, async (p) => {
      const [root, kim, lee] = await Promise.all(p.users.map((u) => p.login(u))), C = (w) => ({ cookie: w.cookie }), set = (b) => writeFileSync(join(p.dir, 'clip'), b), get = (path, w) => fetch(p.gate + path, { headers: w ? C(w) : {} });
      assert.deepEqual(await (await p.post('/clip', {}, C(root))).json(), {});
      set('t한글 <b>\r\n');
      let r = await p.post('/clip', {}, C(root));
      assert.deepEqual([r.headers.get('content-type'), await r.text()], ['text/plain; charset=utf-8', '한글 <b>\r\n']);
      set('i\x89PNG');
      assert.equal((await p.post('/clip', {}, C(root))).headers.get('content-type'), 'image/png');
      const big = Buffer.alloc(3 << 20, 'abc '), name = '자료 (최종) "1".bin'.replaceAll('"', "'");
      writeFileSync(join(p.dir, name), big);
      set(`f${big.length}\t${join(p.dir, name)}\n-\t${p.dir}\n`);
      const offer = await (await p.post('/clip', {}, C(root))).json();
      assert.deepEqual(offer.files.map((f) => [f.name, f.size]), [[name, big.length], [basename(p.dir), null]]);
      r = await get(`/file/${offer.id}/0`, root);
      assert.match(r.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''%EC/);
      assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
      assert.equal(decodeURIComponent(r.headers.get('content-disposition').split("''")[1]), name);
      assert.ok(Buffer.from(await r.arrayBuffer()).equals(big));
      for (const [path, who] of [[`/file/${offer.id}/1`, root], [`/file/${offer.id}/2`, root], [`/file/${offer.id}/-1`, root], [`/file/x/0`, root], [`/file/${offer.id}/0`, kim], [`/file/${offer.id}/0`, lee], [`/file/${offer.id}/0`, null], [`/file/${offer.id}/../0`, root]]) assert.equal((await get(path, who)).status, 404, path);
      await p.post('/clip', {}, C(root));
      assert.equal((await get(`/file/${offer.id}/0`, root)).status, 404, 'an older list is over');
      assert.deepEqual([(await (await get('/me', root)).json()).share, (await (await get('/me', lee)).json()).share], [true, false]);
    }),
    ...(process.env.GITHUB_ACTIONS ? [go('the real clipboard, both ways', { env: { KNOCKPC_TEST_HELPER: undefined, KNOCKPC_TEST_CLIP: undefined } }, async (p) => { // only there: nobody's own clipboard is at stake
      const root = await p.login(p.users[0]), C = { cookie: root.cookie }, w = await p.ws('/view', C), ps = (c) => execFileSync('powershell', ['-NoProfile', '-Sta', '-Command', c]).toString().trim();
      await wait(1500);
      ps("Set-Clipboard -Value 'from the PC'");
      for (let i = 0; i < 40 && !w.got.some((m) => m[0] === 6); i++) await wait(100);
      assert.equal(w.got.filter((m) => m[0] === 6).at(-1)?.subarray(1).toString(), 'text');
      assert.equal(await (await p.post('/clip', {}, C)).text(), 'from the PC');
      w.ws.send(`c ${Buffer.from('to the PC').toString('base64')}`); w.ws.send('q');
      await wait(700);
      assert.equal(ps('Get-Clipboard'), 'to the PC');
      const { id } = await (await p.post('/send', { name: 'a.txt', size: 2 }, C)).json();
      await fetch(`${p.gate}/send/${id}/0`, { method: 'POST', headers: { origin: p.gate, ...C }, body: 'hi' });
      assert.equal((await (await p.post('/sent', { ids: [id] }, C)).json()).ready, true);
      assert.equal(realpathSync.native(ps('(Get-Clipboard -Format FileDropList).FullName')), realpathSync.native(join(p.dir, 'KnockPC', 'a.txt')));
      w.ws.close();
    })] : []),
    go('the sound goes to who may control, and ends with the sign-in', { users: [person('root'), person('Lee', 'user', 'view')] }, async (p) => {
      const [root, lee] = await Promise.all(p.users.map((u) => p.login(u)));
      assert.equal((await p.ws('/sound', { cookie: lee.cookie })).status, 403);
      assert.equal((await p.ws('/sound', {})).status, 403);
      assert.equal((await p.ws('/sound', { cookie: root.cookie, origin: 'https://evil.example' })).status, 403);
      const s = await p.ws('/sound', { cookie: root.cookie });
      await wait(600);
      assert.deepEqual(s.got.map((m) => [m[0], m.length]), [[8, 2], [7, 1927], [7, 1927]]);
      assert.equal((await p.act('status')).watching, 0, 'listening is not watching');
      await p.post('/logout', {}, { cookie: root.cookie });
      assert.equal(await s.closed, 1000);
    }),
    go('what was blocked stays blocked after a restart', { files: { 'blocked.json': JSON.stringify([{ from: '192.0.2.9', device: 'X', t: 1 }]) } }, async (p) => {
      assert.equal((await fetch(p.gate, { headers: { 'cf-connecting-ip': '192.0.2.9' } })).status, 403);
      assert.equal((await fetch(p.gate, { headers: { 'cf-connecting-ip': '::ffff:192.0.2.9' } })).status, 403);
    }),
    go('foreign pages, foreign names, huge and twisted requests are refused', {}, async (p) => {
      const host = new URL(p.gate).host, line = (h, b = '') => `POST /login HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${p.gate}\r\n${h}\r\n\r\n${b}`;
      assert.equal((await p.post('/login', {}, { origin: 'https://evil.example' })).status, 403);
      assert.match(await raw(p.gate, `GET / HTTP/1.1\r\nHost: evil.example\r\n\r\n`), /^HTTP\/1.1 404/);
      for (const bad of [line('Content-Length: 5000', 'x'.repeat(5000)), line('Content-Length: 2\r\nContent-Length: 3', '{}'), line('Transfer-Encoding: chunked', '0\r\n\r\n'), line('Content-Length: -1'), line('Content-Length: 99999999999'), line('Bad Header: 1'), 'GET / HTTP/1.0\r\n\r\n', 'GET  / HTTP/1.1\r\n\r\n', `GET / HTTP/1.1\r\n${'a: b\r\n'.repeat(9000)}\r\n`, '\0\0\0\0\r\n\r\n']) assert.doesNotMatch(await raw(p.gate, bad), /200 OK/, bad.slice(0, 90));
      assert.equal((await fetch(p.gate)).status, 200, 'still standing');
      assert.equal((await fetch(`${p.gate}/`, { method: 'DELETE' })).status, 405);
      assert.equal((await fetch(`${p.own}/do/status`, { method: 'POST', headers: { origin: p.own, 'x-key': 'x' }, body: '{}' })).status, 403);
      assert.equal((await fetch(`${p.own}/do/status`, { method: 'POST', headers: { origin: 'https://evil.example', 'x-key': p.key }, body: '{}' })).status, 403);
    }),
    go('a phone and another PC watch together; nothing passes after signing out; the helper ends by itself', {}, async (p) => {
      const [u] = p.users, a = await p.login(u, {}, step() - 1), b = await p.login(u);
      const one = await p.ws('/view', { cookie: a.cookie }), two = await p.ws('/view', { cookie: b.cookie });
      assert.equal((await p.ws('/view', { cookie: a.cookie, origin: 'https://evil.example' })).status, 403);
      for (const l of ['n', 'a 5 6', 'kd 30']) one.ws.send(l);
      two.ws.send('w 1 -120');
      await wait(300);
      assert.deepEqual([one.got, two.got].map((g) => g.filter((m) => m[0] === 1).map((m) => m.subarray(1).toString())), [['n', 'a 5 6', 'kd 30'], ['w 1 -120']]);
      assert.equal((await p.act('status')).watching, 2);
      const list = await (await fetch(`${p.gate}/devices`, { headers: { cookie: a.cookie } })).json();
      assert.ok(list.length === 1 && list[0].watching);
      one.ws._receiver.removeAllListeners('conclude'); // a page that ignores the close
      await p.post('/logout', {}, { cookie: a.cookie });
      try { one.ws.send('kd 31'); } catch { /* closed already */ }
      await wait(1200);
      assert.equal(readFileSync(join(p.dir, 'out.txt'), 'utf8'), 'end\n');
      two.ws.send('not a command');
      assert.equal(await two.closed, 1008);
    }),
    go('large and split messages arrive whole, unmasked ones and giants are refused', {}, async (p) => {
      const a = await p.login(p.users[0]), v = await p.ws('/view', { cookie: a.cookie }), long = `t ${'A'.repeat(3996)}`;
      v.ws.send(long.slice(0, 1000), { fin: false }); v.ws.ping('x'); v.ws.send(long.slice(1000), { fin: true });
      await wait(200);
      assert.equal(v.got.at(-1).subarray(1).toString(), long);
      v.ws.send('x'.repeat(2 << 20));
      assert.notEqual(await v.closed, 1000);
      const w = await p.ws('/view', { cookie: a.cookie });
      w.ws._socket.write(Buffer.from([0x81, 1, 110]));
      assert.ok(await w.closed);
    }),
    go('each person keeps their own choices, and bad ones are refused', {}, async (p) => {
      const a = await p.login(p.users[0]), h = { cookie: a.cookie }, me = async () => (await fetch(`${p.gate}/me`, { headers: h })).json();
      assert.equal((await p.post('/prefs', { lang: 'ja', layout: 'jpk', size: 'tkl', speed: 7, shortcuts: [{ id: 'stop' }, { name: '내 것', text: 'ls', enter: true }] }, h)).status, 200);
      const m = await me();
      assert.deepEqual([m.prefs, m.shortcuts], [{ speed: 7, lang: 'ja', layout: 'jpk', size: 'tkl' }, [{ id: 'stop', seq: [[1]] }, { name: '내 것', text: 'ls', enter: true }]]);
      for (const bad of [{ lang: 'xx' }, { speed: 11 }, { speed: 1.5 }, { __proto__x: 1 }, { shortcuts: [{ name: 'a', seq: [[0]] }] }, { shortcuts: 'x' }]) assert.equal((await p.post('/prefs', bad, h)).status, 400, JSON.stringify(bad));
      assert.deepEqual((await me()).prefs, m.prefs);
    }),
    go('only root manages; rights change at once; a removed person is out', { users: [person('root'), person('Kim', 'user', 'view')] }, async (p) => {
      const [root, kim] = p.users, r = await p.login(root), k = await p.login(kim), R = { cookie: r.cookie }, K = { cookie: k.cookie }, admin = async (n, b = {}, h = R) => { const x = await p.post(`/admin/${n}`, b, h); return [x.status, await x.json()]; };
      assert.equal((await admin('status', {}, K))[0], 404);
      assert.equal((await fetch(`${p.gate}/admin`, { headers: K })).status, 404);
      assert.equal((await fetch(`${p.gate}/admin`, { headers: R })).status, 200);
      assert.equal((await p.ws('/rdp', K)).status, 403);
      const v = await p.ws('/view', K);
      for (const l of ['n', 'kd 30', 's', 'd 0', 't YQ==', 'z 80 24']) v.ws.send(l);
      await wait(300);
      assert.deepEqual(v.got.filter((m) => m[0] === 1).map((m) => m.subarray(1).toString()), ['n', 's', 'z 80 24'], 'only looks');
      const [, s] = await admin('status');
      assert.deepEqual([s.users.map((x) => [x.user, x.role, x.access]), s.sessions.length, JSON.stringify(s).includes('totp')], [[['root', 'root', 'control'], ['Kim', 'user', 'view']], 2, false]);
      const his = async () => (await admin('status'))[1].sessions.find((x) => x.user === 'Kim');
      assert.equal((await his()).left, null);
      await fetch(`${p.gate}/left`, { method: 'POST', headers: { origin: p.gate, ...K } });
      assert.ok((await his()).left > 0, 'gone back from');
      await fetch(`${p.gate}/me`, { headers: K });
      assert.equal((await his()).left, null, 'and here again');
      assert.equal((await admin('access', { user: 'kim', access: 'control' }))[0], 200);
      await v.closed;
      assert.equal((await fetch(`${p.gate}/me`, { headers: K })).status, 404);
      for (const [n, b, e] of [['access', { user: 'root', access: 'view' }, 'root-fixed'], ['remove', { user: 'nobody' }, 'no-user'], ['confirm', { code: '1' }, 'start-over'], ['reset', { word: 'x' }, 'type-reset'], ['begin', { kind: 'add', user: 'KIM', password: 'abcdefghij', again: 'abcdefghij' }, 'name-taken'], ['begin', { kind: 'add', user: 'new', password: 'short', again: 'short' }, 'pass-short']]) assert.deepEqual(await admin(n, b), [400, { error: e }], n);
      assert.equal((await admin('constructor'))[0], 404);
      const [, made] = await admin('begin', { kind: 'add', user: 'Lee', password: 'abcdefghij', again: 'abcdefghij', access: 'view' });
      assert.match(made.qr, /^data:image\/svg/);
      assert.deepEqual(await admin('confirm', { code: '000000' }), [400, { error: 'wrong-code' }]);
      const totp = made.secret.replaceAll(' ', '');
      assert.equal((await admin('confirm', { code: codeAt(totp, step()) }))[0], 200);
      assert.equal((await p.post('/login', { user: 'lee', password: 'abcdefghij', code: codeAt(totp, step()) })).status, 200);
      assert.equal((await p.post('/login', { user: 'lee', password: 'abcdefghij', code: codeAt(root.totp, step() + 1) })).status, 401, "another's code");
      assert.equal((await admin('remove', { user: 'Lee' }))[0], 200);
      assert.equal((await admin('status'))[1].users.length, 2);
      const kept = readFileSync(join(p.dir, 'config.json'), 'utf8');
      assert.ok(JSON.parse(kept).sealed && !kept.includes(root.totp) && !/totp|root/.test(kept), 'the account file can be read');
      assert.equal((await admin('kick'))[0], 200);
      assert.equal((await admin('status'))[1].sessions.length, 1);
      assert.ok((await admin('history'))[1].events.some((e) => e.e === 'user.add'));
    }),
    go('first setup, then starting over', { users: null }, async (p) => {
      assert.equal((await p.act('status')).root, false);
      assert.deepEqual(await p.act('open', { hours: 0 }), { error: 'start-over' });
      const made = await p.act('begin', { user: ' 나 ', password: 'abcdefghij', again: 'abcdefghij' });
      assert.deepEqual(await p.act('confirm', { code: codeAt(made.secret.replaceAll(' ', ''), step()) }), { ok: true });
      assert.deepEqual(await p.act('begin', { user: 'x', password: 'abcdefghij', again: 'abcdefghij' }), { error: 'already' });
      assert.deepEqual(await p.act('hours', { hours: 2 }), { error: 'bad' });
      assert.deepEqual(await p.act('hours', { hours: 3 }), { ok: true });
      assert.deepEqual(await p.act('reset', { word: 'RESET' }), { ok: true });
      assert.ok(!existsSync(join(p.dir, 'config.json')) && (await p.act('status')).root === false);
    }),
    go('a minute before signing out the page is told, a touch takes it back; an untouched one is signed out', { env: { KNOCKPC_TEST_IDLE: '63000' } }, async (p) => {
      const a = await p.login(p.users[0]), v = await p.ws('/view', { cookie: a.cookie });
      await wait(5400);
      const warn = v.got.find((m) => m[0] === 4);
      assert.ok(warn && warn[1] > 50 && warn[1] <= 60, String(warn && [...warn]));
      assert.ok(v.got.some((m) => m[0] === 3));
      await p.post('/active', {}, { cookie: a.cookie });
      await wait(2500); await p.post('/active', {}, { cookie: a.cookie }); await wait(2600);
      assert.equal(v.got.filter((m) => m[0] === 4).at(-1)[1], 0);
    }),
    go('a view nobody touches is signed out', { env: { KNOCKPC_TEST_IDLE: '700' } }, async (p) => {
      const a = await p.login(p.users[0]), v = await p.ws('/view', { cookie: a.cookie }), beat = setInterval(() => v.ws.readyState === 1 && v.ws.send('n'), 100);
      assert.equal(await v.closed, 1000); clearInterval(beat);
      assert.equal((await fetch(`${p.gate}/me`, { headers: { cookie: a.cookie } })).status, 404);
    }),
    go('closing waits until held keys are let go; a second start only shows the first', {}, async (p) => {
      const a = await p.login(p.users[0]), v = await p.ws('/view', { cookie: a.cookie });
      v.ws.send('kd 30'); await wait(150);
      const again = spawn(exe, [], { env: { ...process.env, KNOCKPC_DATA: p.dir, KNOCKPC_NO_BROWSER: '1' }, stdio: ['ignore', 'pipe', 'inherit'] }); let t = ''; again.stdout.on('data', (d) => t += d); await new Promise((r) => again.on('exit', r));
      assert.equal(t.trim(), p.url);
      await p.act('quit'); assert.equal(await p.gone, 0);
      assert.ok(readFileSync(join(p.dir, 'out.txt'), 'utf8').includes('end') && !existsSync(join(p.dir, 'running.json')));
    }),
    go('the one account of version 1 becomes root, with its old choices', { users: null, files: { 'config.json': JSON.stringify({ user: 'old', password: stored, totp: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', windowsUser: 'PC\\old' }), 'speed.txt': '8', 'log.txt': '2026-12-30 10:00:00 로그인 성공\n' } }, async (p) => {
      const a = await p.login({ user: 'old', totp: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' }), me = await (await fetch(`${p.gate}/me`, { headers: { cookie: a.cookie } })).json();
      assert.deepEqual([me.role, me.access, me.prefs.speed, me.systemUser], ['root', 'control', 8, 'PC\\old']);
      const { events } = await (await p.post('/admin/history', {}, { cookie: a.cookie })).json();
      assert.ok(events.at(-1).e === 'old' && events.at(-1).text === '로그인 성공');
    }),
    t.test('a damaged account file stops the program instead of opening setup to anyone', async () => {
      const p = await start({ users: null, files: { 'config.json': '{"users": [' } });
      assert.equal(p.url, ''); assert.equal(await p.gone, 1);
      assert.equal(readFileSync(join(p.dir, 'config.json'), 'utf8'), '{"users": ['); rmSync(p.dir, { recursive: true, force: true });
    }),
    go('an account file from another PC opens nothing, and is kept', { users: null, files: { 'config.json': JSON.stringify({ sealed: '01000000d08c9ddf0115d1118c7a00c04fc297eb00' }) } }, async (p) => {
      assert.equal((await p.act('status')).root, false);
      assert.ok(existsSync(join(p.dir, 'config-from-another-pc.json')) && !existsSync(join(p.dir, 'config.json')));
    }),
    go('packed pages are the same pages', {}, async (p) => {
      const get = (enc) => new Promise((ok) => http.get(`${p.gate}/style`, { headers: { 'accept-encoding': enc } }, (r) => { const b = []; r.on('data', (d) => b.push(d)).on('end', () => ok([r.headers['content-encoding'], Buffer.concat(b)])); }));
      const [a, x] = await get('gzip, br'), [b, y] = await get('identity'), { brotliDecompressSync } = await import('node:zlib');
      assert.ok(a === 'br' && b === undefined && brotliDecompressSync(x).equals(y) && x.length < y.length / 3, `${x.length} of ${y.length}`);
    }),
  ]);
});
