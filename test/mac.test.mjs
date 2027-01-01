import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { BUNDLE_ID, makeMac, pluggedSleepMinutes } from '../server/platform/mac.mjs';
import { splitter } from '../server/screen.mjs';
import { keyboard } from '../web/layouts.js';

/** A Mac that only exists in memory. `answer` decides what each tool prints or whether it fails. */
function pretend({ files = {}, answer = () => '' } = {}) {
  const calls = [], said = [], started = [];
  const has = (p) => Object.keys(files).some((f) => f === p || f.startsWith(`${p}/`));
  const fs = {
    existsSync: has,
    statSync: (p) => files[p] ?? { mtimeMs: p.endsWith('Screen.swift') ? 100 : 0, mode: 0o40700 },
    readFileSync: (p) => files[p].text,
    writeFileSync: (p, text) => { files[p] = { text, mtimeMs: 200 }; },
    mkdirSync() {},
    rmSync: (p) => { for (const f of Object.keys(files)) if (f === p || f.startsWith(`${p}/`)) delete files[f]; },
    renameSync: (a, b) => { for (const f of Object.keys(files)) if (f.startsWith(`${a}/`)) { files[b + f.slice(a.length)] = files[f]; delete files[f]; } },
    chmodSync: (p, mode) => { files[p] = { mode: 0o40000 | mode }; },
  };
  const run = async (tool, args) => {
    calls.push([tool.split('/').at(-1), ...args]);
    const out = answer(tool.split('/').at(-1), args, files);
    if (out instanceof Error) throw out;
    return out;
  };
  const start = (tool, args) => { started.push([tool, ...args]); return { on() { return this; }, kill() {} }; };
  const mac = makeMac({ run, fs, start, env: {}, arch: 'arm64', data: '/k/data/', say: (line) => said.push(line) });
  return { mac, calls, said, started, files };
}

const HASH = 'A'.repeat(40);
const tools = (more = () => undefined) => (tool, args, files) => {
  const special = more(tool, args);
  if (special !== undefined) return special;
  if (tool === 'xcrun') files[args[args.indexOf('-o') + 1]] = { mtimeMs: 300 };
  if (tool === 'security' && args[0] === 'find-identity') return `  1) ${HASH} "KnockPC local signing" (CSSMERR_TP_NOT_TRUSTED)\n`;
  if (tool === 'security' && args[0] === 'list-keychains' && !args.includes('-s')) return '    "/Users/a/Library/Keychains/login.keychain-db"\n';
  if (tool === 'KnockPC') return '{"screen":false,"accessibility":true}';
  return '';
};

test('builds, signs with its own certificate, restores the keychain list and asks for permission', async () => {
  const m = pretend({ answer: tools() });
  await m.mac.prepare();
  const swiftc = m.calls.find((c) => c[0] === 'xcrun');
  assert.ok(swiftc.includes('arm64-apple-macos13.0'));
  const sign = m.calls.find((c) => c[0] === 'codesign');
  assert.deepEqual(sign.slice(1, 6), ['--force', '--identifier', BUNDLE_ID, '--sign', HASH]);
  const lists = m.calls.filter((c) => c[1] === 'list-keychains' && c.includes('-s'));
  assert.equal(lists.length, 2);
  assert.deepEqual(lists[1].slice(5), ['/Users/a/Library/Keychains/login.keychain-db']);
  assert.ok(m.files['/k/data/KnockPC.app/Contents/MacOS/KnockPC']);
  assert.ok(m.files['/k/data/KnockPC.app/Contents/Info.plist'].text.includes(BUNDLE_ID));
  assert.deepEqual(m.calls.at(-1), ['KnockPC', 'ask']);
  assert.match(m.said.at(-1), /permission/);
});

test('does not rebuild what is newer than its source', async () => {
  const m = pretend({ files: { '/k/data/KnockPC.app/Contents/MacOS/KnockPC': { mtimeMs: 500 } }, answer: tools() });
  await m.mac.prepare();
  assert.deepEqual(m.calls.map((c) => c[0]), ['KnockPC']);
});

test('says how to get the compiler', async () => {
  const m = pretend({ answer: (tool) => (tool === 'xcode-select' ? new Error('no') : '') });
  await assert.rejects(m.mac.prepare(), /xcode-select --install/);
});

test('falls back to an ad-hoc signature and says what that costs', async () => {
  const m = pretend({ answer: tools((tool) => (tool === 'openssl' ? new Error('broken') : undefined)) });
  await m.mac.prepare();
  assert.deepEqual(m.calls.find((c) => c[0] === 'codesign').slice(4, 6), ['--sign', '-']);
  assert.ok(m.said.some((line) => /again after every update/.test(line)));
});

const PMSET = (ac) => `Battery Power:\n sleep                1\nAC Power:\n displaysleep         10\n sleep                ${ac}\n`;

test('stays awake only when the plugged-in Mac would sleep', async () => {
  assert.equal(pluggedSleepMinutes(PMSET(0)), 0);
  assert.equal(pluggedSleepMinutes('AC Power:\n displaysleep 5\n'), null);
  const never = pretend({ answer: () => PMSET(0) });
  assert.equal(await never.mac.stayAwake(), null);
  const dozes = pretend({ answer: () => PMSET(10) });
  assert.ok(await dozes.mac.stayAwake());
  assert.deepEqual(dozes.started[0], ['/usr/bin/caffeinate', '-s', '-w', String(process.pid)]);
});

test('closes a folder others can read', async () => {
  const m = pretend({ files: { '/k/open': { mode: 0o40755 }, '/k/shut': { mode: 0o40700 } } });
  assert.equal(await m.mac.closeFolder('/k/open/'), 'closed');
  assert.equal(await m.mac.closeFolder('/k/shut'), 'fine');
});

test('the rest of the contract', () => {
  const { mac } = pretend();
  assert.equal(mac.name, 'mac');
  assert.equal(mac.remoteDesktop, null);
  assert.ok(mac.tunnelPlaces.every((p) => p.startsWith('/')));
  assert.ok(mac.lockAddress('a'.repeat(64)).endsWith(`/knockpc-${'a'.repeat(24)}.sock`));
});

// Text checks that keep the two languages honest where Swift cannot be compiled.
test('the Swift helper knows every key of the phone keyboard', () => {
  const swift = readFileSync(new URL('../helper/Screen.swift', import.meta.url), 'utf8');
  const table = swift.slice(swift.indexOf('let keyMap'), swift.indexOf('let arrowKeys'));
  const known = new Set([...table.matchAll(/(0x[0-9a-f]+):/g)].map((m) => Number(m[1])));
  const sent = ['us', 'kr', 'jp', 'cn', 'ru'].flatMap((layout) => Object.values(keyboard(layout, 'full')).flat(2)).map((k) => k.code).filter((c) => typeof c === 'number');
  assert.ok(sent.length > 50);
  assert.deepEqual(sent.filter((c) => c !== 0x46 && !known.has(c)), []); // Scroll Lock has no Mac key
});

// On a Mac only: the built helper with `fake`, which needs no permission and no screen.
test('the helper speaks the protocol and lets go when stdin closes', { skip: !process.env.KNOCKPC_HELPER }, async () => {
  const child = spawn(process.env.KNOCKPC_HELPER, ['fake'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const messages = [];
  let log = '';
  child.stderr.on('data', (d) => { log += d; });
  child.stdout.on('data', splitter((m) => messages.push(Buffer.from(m))));
  const until = async (ready) => {
    for (let i = 0; i < 200 && !ready(); i++) await new Promise((ok) => setTimeout(ok, 25));
    assert.ok(ready(), `timed out; stderr: ${log}`);
  };
  const pictures = () => messages.filter((m) => m[0] === 1);
  child.stdin.write('n\n');
  await until(() => pictures().length === 1);
  assert.equal(JSON.parse(messages.find((m) => m[0] === 2).subarray(1)).usable, true);
  const first = pictures()[0];
  assert.deepEqual([first.readUInt16LE(1), first.readUInt16LE(3), first.readUInt16LE(9)], [320, 200, 1]);
  assert.deepEqual([first.readUInt16LE(15), first.readUInt16LE(17)], [320, 200]);
  assert.equal(first.readInt32LE(19), first.length - 23);
  assert.deepEqual([...first.subarray(23, 25)], [0xff, 0xd8]);

  child.stdin.write(`n\nkd 29\nkd 46\nd 0\nc ${Buffer.from('붙임').toString('base64')}\nw 1 120\n`);
  await until(() => pictures().length === 2);
  const second = pictures()[1];
  assert.deepEqual([second.readUInt16LE(15), second.readUInt16LE(17)], [128, 128]);
  child.stdin.end();
  assert.equal(await new Promise((ok) => child.on('close', ok)), 0);
  assert.match(log, /key 59 down/);
  assert.match(log, /wheel 1 100/);
  assert.match(log, /key 8 up[\s\S]*key 59 up/); // C first, then Control
  assert.match(log, /mouse 2 /); // left button up
});
