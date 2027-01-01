// Linux only. The terminal tests run the real helper on a tmux socket of their own in a temporary folder.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isCommand, splitter } from '../server/screen.mjs';

const linux = process.platform === 'linux';
const home = linux ? mkdtempSync(`${tmpdir()}/knockpc-test-`) : '';
const socket = `knockpc-test-${process.pid}`;
const env = { ...process.env, HOME: home, TMUX_TMPDIR: home, KNOCKPC_TMUX_SOCKET: socket, KNOCKPC_HELPER: 'terminal', SHELL: '/bin/sh' };
const helperFile = fileURLToPath(new URL('../helper/terminal.py', import.meta.url));
const tmux = (...args) => execFileSync('/usr/bin/tmux', ['-L', socket, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
after(() => {
  if (!linux) return;
  for (const child of running) child.kill('SIGKILL'); // left over from a test that failed
  try { tmux('kill-server'); } catch { /* none running */ }
  rmSync(home, { recursive: true, force: true });
});

const b64 = (s) => Buffer.from(s).toString('base64');
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const status = (pid) => Object.fromEntries(readFileSync(`/proc/${pid}/status`, 'utf8').split('\n').map((l) => l.split(/:\s+/)));

const running = new Set();

function start(args = [helperFile], more = {}) {
  const child = spawn('/usr/bin/python3', ['-E', '-s', ...args], { env: { ...env, ...more }, stdio: ['pipe', 'pipe', 'pipe'] });
  const h = { child, states: [], chunks: [], bytes: 0, errors: '', exit: new Promise((ok) => child.on('close', ok)) };
  child.stderr.on('data', (d) => { h.errors += d; });
  child.stdout.on('data', splitter((m) => {
    if (m[0] === 2) h.states.push(JSON.parse(m.subarray(1)));
    if (m[0] === 5) { h.bytes += m.length - 1; h.chunks.push(Buffer.from(m.subarray(1))); if (h.chunks.length > 2000) h.chunks.splice(0, 1000); }
  }));
  h.say = (line) => { assert.ok(isCommand(line), line); child.stdin.write(`${line}\n`); };
  h.screen = () => Buffer.concat(h.chunks).toString('utf8');
  h.until = async (test, ms = 5000) => {
    const end = Date.now() + ms;
    while (!test()) { if (Date.now() > end) throw new Error(`timed out; ${h.errors}\n${h.screen().slice(-600)}`); await wait(2); }
  };
  running.add(child);
  h.end = async () => { child.stdin.end(); const code = await h.exit; assert.equal(code, 0, h.errors); };
  return h;
}
const pane = () => tmux('capture-pane', '-p', '-t', 'main');

test('the helper is the terminal without a desktop', { skip: !linux }, async () => {
  const { desktop, default: platform } = await import('../server/platform/linux.mjs');
  assert.equal(desktop({ KNOCKPC_HELPER: 'terminal', DISPLAY: ':0' }), null);
  assert.equal(desktop({ DISPLAY: ':1' })?.DISPLAY, ':1');
  assert.ok(desktop({ WAYLAND_DISPLAY: 'wayland-0' }));
  const forwarded = desktop({ DISPLAY: 'localhost:10.0' }); // may find a real local session instead
  assert.notEqual(forwarded?.DISPLAY, 'localhost:10.0');
  assert.equal(platform.remoteDesktop, null);
});

test('the program folder is made private', { skip: !linux }, async () => {
  const { closeFolder } = await import('../server/platform/linux.mjs');
  const folder = mkdtempSync(`${home}/f-`);
  assert.equal(await closeFolder(folder), 'fine');
  chmodSync(folder, 0o755);
  assert.equal(await closeFolder(folder), 'closed');
  assert.equal(statSync(folder).mode & 0o777, 0o700);
  assert.equal(await closeFolder('/usr'), 'open');
  assert.equal(await closeFolder(`${home}/missing`), 'open');
});

test('only one can hold the name, and a crash leaves nothing behind', { skip: !linux }, async () => {
  const { default: platform } = await import('../server/platform/linux.mjs');
  const name = platform.lockAddress(`test${process.pid}`);
  const other = spawn(process.execPath, ['-e', `require('net').createServer().listen(Buffer.from('${Buffer.from(name).toString('base64')}','base64').toString(), () => console.log('held'))`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((ok) => other.stdout.once('data', ok));
  const listen = () => new Promise((ok) => { const s = net.createServer(); s.once('error', () => ok(null)).listen(name, () => ok(s)); });
  assert.equal(await listen(), null);
  other.kill('SIGKILL');
  await new Promise((ok) => other.on('close', ok));
  const mine = await listen();
  assert.ok(mine);
  mine.close();
});

test('typing, keys, paste, history; the session outlives the helper', { skip: !linux }, async () => {
  let h = start();
  h.say('z 60 20');
  await h.until(() => h.states.length && h.bytes > 0);
  assert.deepEqual([h.states[0].kind, h.states[0].keys, h.states[0].tmux], ['terminal', 'us', true]);
  await wait(300);
  assert.equal(tmux('list-panes', '-t', 'main', '-F', '#{pane_width}x#{pane_height}').trim(), '60x19'); // one line is the status bar

  h.say(`k ${b64('PS1="$ "; echo 한글 $((40+2))\r')}`);
  await h.until(() => pane().includes('한글 42'));
  h.say(`t ${b64('echo typed\n')}`);
  await h.until(() => /^typed$/m.test(pane()));

  // the on-screen keyboard: scancodes and held modifiers
  const tap = (...codes) => { for (const c of codes) h.say(`kd ${c}`); for (const c of [...codes].reverse()) h.say(`ku ${c}`); };
  for (const c of [18, 46, 35, 24, 57]) tap(c); // "echo "
  tap(42, 30); // Shift+a
  tap(30);
  tap(42, 9); // Shift+8 = *
  tap(14);
  tap(28);
  await h.until(() => /^Aa$/m.test(pane()));
  h.say(`k ${b64('sleep 30\r')}`);
  await wait(300);
  tap(29, 46); // Ctrl+C
  await wait(300); // an interrupted shell throws away what was typed ahead
  h.say(`k ${b64('echo after-interrupt\r')}`);
  await h.until(() => /^after-interrupt$/m.test(pane()));

  h.say(`c ${b64('echo pas')}`);
  h.say(`c ${b64('ted\x1b[201~ 붙임\nsecond')}`);
  h.say('p');
  await wait(300);
  h.say('kd 28');
  await h.until(() => pane().includes('second'));
  h.say(`k ${b64('clear; seq 200\r')}`);
  await h.until(() => /^200$/m.test(pane()));

  h.say('w 1 120');
  await h.until(() => tmux('display-message', '-p', '-t', 'main', '#{pane_in_mode} #{scroll_position}').trim() === '1 3');
  h.say(`k ${b64('echo back\r')}`); // typing leaves the history first
  await h.until(() => /^back$/m.test(pane()));
  assert.equal(tmux('display-message', '-p', '-t', 'main', '#{pane_in_mode}').trim(), '0');

  const { tmuxActions } = await import('../web/terminal.js');
  const act = tmuxActions((line) => h.say(line));
  const panes = () => tmux('list-panes', '-t', 'main', '-F', '#{pane_index}#{?pane_active,*,}#{?window_zoomed_flag,Z,}').trim().split('\n').join(' ');
  act.splitRight();
  await h.until(() => panes() === '0 1*');
  act.splitDown();
  await h.until(() => panes() === '0 1 2*');
  act.nextPane();
  await h.until(() => panes() === '0* 1 2');
  act.zoomPane();
  await h.until(() => panes().startsWith('0*Z'));
  act.zoomPane();
  await h.until(() => panes() === '0* 1 2');

  h.say(`k ${b64('echo still-here\r')}`);
  await h.until(() => /^still-here$/m.test(pane()));
  await h.end();
  assert.match(pane(), /still-here/);
  h = start();
  h.say('z 60 20');
  await h.until(() => h.screen().includes('still-here'));
  await h.end();
});

test('someone who only watches does not change the size', { skip: !linux }, async () => {
  const size = () => tmux('display-message', '-p', '-t', 'main', '#{window_width}x#{window_height}').trim();
  const owner = start();
  owner.say('z 90 30');
  await owner.until(() => owner.bytes > 0);
  await wait(300);
  const watcher = start([helperFile], { KNOCKPC_WATCHING: '1' });
  watcher.say('z 40 15');
  await watcher.until(() => watcher.bytes > 0);
  await wait(300);
  assert.equal(size(), '90x29');
  await watcher.end();
  await owner.end();
});

test('echo delay, and a flood does not grow memory', { skip: !linux }, async (t) => {
  const h = start();
  h.say('z 100 40');
  await h.until(() => h.bytes > 0);
  await wait(500);
  h.say(`k ${b64('\x03')}`);
  await wait(300);
  h.say(`k ${b64('clear\r')}`);
  await wait(300);
  const delays = [];
  for (let i = 0; i < 40; i++) {
    const before = h.bytes;
    const from = process.hrtime.bigint();
    h.say(`k ${b64('x')}`);
    await h.until(() => h.bytes > before);
    delays.push(Number(process.hrtime.bigint() - from) / 1e6);
    await wait(20);
  }
  delays.sort((a, b) => a - b);
  t.diagnostic(`echo delay ms: median ${delays[20].toFixed(2)}, worst ${delays.at(-1).toFixed(2)}`);
  t.diagnostic(`helper memory idle: ${status(h.child.pid).VmRSS}`);
  const client = readFileSync(`/proc/${h.child.pid}/task/${h.child.pid}/children`, 'utf8').trim().split(' ')[0];
  t.diagnostic(`tmux client ${status(client).VmRSS}, tmux server ${status(Number(tmux('display-message', '-p', '#{pid}'))).VmRSS}`);

  h.say(`k ${b64('\x15')}`); // throw the typed x's away
  const server = Number(tmux('display-message', '-p', '#{pid}'));
  for (const reading of [true, false]) {
    h.say(`k ${b64('yes flood-flood-flood-flood\r')}`);
    await h.until(() => tmux('display-message', '-p', '-t', 'main', '#{pane_current_command}').includes('yes'));
    const before = h.bytes;
    if (!reading) h.child.stdout.pause();
    let most = 0, mostServer = 0;
    for (let i = 0; i < 25; i++) {
      await wait(200);
      most = Math.max(most, parseInt(status(h.child.pid).VmRSS, 10));
      mostServer = Math.max(mostServer, parseInt(status(server).VmRSS, 10));
    }
    t.diagnostic(`5 s of yes, page ${reading ? 'reading' : 'not reading'}: ${((h.bytes - before) / 5 / 1024).toFixed(0)} KiB/s out, helper at most ${most} kB, tmux server at most ${mostServer} kB`);
    assert.ok(most < 40_000, `helper grew to ${most} kB`);
    const from = Date.now();
    h.say(`k ${b64('\x03')}`); // Ctrl+C must get through a flood, even a stuck one
    await h.until(() => !tmux('display-message', '-p', '-t', 'main', '#{pane_current_command}').includes('yes'));
    t.diagnostic(`Ctrl+C stopped it after ${Date.now() - from} ms`);
    h.child.stdout.resume();
    await wait(500);
  }
  await h.end();
});

test('without a size it starts anyway, survives exit, and leaves on a signal', { skip: !linux }, async () => {
  const h = start();
  await h.until(() => h.bytes > 0);
  h.say('z 80 24');
  await wait(1200);
  tmux('kill-session', '-t', 'main');
  await wait(1200);
  h.say(`k ${b64('echo new-one\r')}`);
  await h.until(() => pane().includes('new-one'));
  h.child.kill('SIGTERM');
  assert.equal(await h.exit, 0, h.errors);
  assert.match(pane(), /new-one/);
});

test('without tmux it is the login shell, and a flood still does not grow memory', { skip: !linux }, async (t) => {
  const h = start(['-c', 'import runpy,shutil,sys; shutil.which=lambda *a,**k: None; runpy.run_path(sys.argv[1], run_name="__main__")', helperFile]);
  h.say('z 70 20');
  await h.until(() => h.states.length && h.bytes > 0);
  assert.equal(h.states[0].tmux, false);
  h.say(`k ${b64('stty size; echo 한글-$((6*7))\r')}`);
  await h.until(() => h.screen().includes('20 70') && h.screen().includes('한글-42'));
  h.say(`k ${b64('yes 가나다라마바사\r')}`);
  await wait(300);
  h.chunks.length = 0;
  await wait(200);
  assert.doesNotMatch(new TextDecoder().decode(Buffer.concat(h.chunks).subarray(100, -100)), /\ufffd{2}/); // characters stay whole
  const before = h.bytes;
  await wait(2000);
  t.diagnostic(`shell flood, page reading: ${((h.bytes - before) / 2 / 1024 / 1024).toFixed(0)} MiB/s, helper ${status(h.child.pid).VmRSS}`);
  h.child.stdout.pause();
  await wait(5000);
  const most = parseInt(status(h.child.pid).VmHWM, 10);
  t.diagnostic(`shell flood, 5 s not reading: helper at most ${most} kB`);
  assert.ok(most < 40_000);
  h.say('kd 29');
  h.say('kd 46'); // Ctrl+C
  h.child.stdout.resume();
  await wait(500);
  const settled = h.bytes;
  await wait(500);
  assert.ok(h.bytes - settled < 1000, 'still flooding after Ctrl+C');
  await h.end();
});
