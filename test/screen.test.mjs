import assert from 'node:assert/strict';
import test from 'node:test';
import { isCommand, pace, splitter } from '../server/screen.mjs';
import { keyboard } from '../web/layouts.js';
import { platform } from '../server/platform/index.mjs';

test('only known commands pass', () => {
  for (const ok of ['n', 's', 's 0', 's 99', 'a 0 1079', 'd 0', 'u 2', 'w 1 -120', 'kd 57419', 't 6rCA', 'v 21', 'c 6rCA', 'p']) assert.ok(isCommand(ok), ok);
  for (const bad of ['', 'x', 'n\nkd 1', 'a -1 2', 'd 1', 'a 1', 't', 'c', 'p 1', 't a b', 'kd 1;', 'v 91', 'n ', 'n\n', 's ', 's -1', 's 100']) assert.ok(!isCommand(bad), JSON.stringify(bad));
});

test('Backspace and text stay apart, in order, and nothing is lost at the end', () => {
  let t = 1000;
  const got = [], due = [];
  const p = pace((line) => got.push(`${t} ${line}`), { now: () => t, later: (f, ms) => due.push([t + ms, f]) });
  const at = (ms) => { while (due.length && due[0][0] <= ms) { const [when, f] = due.shift(); t = when; f(); } t = ms; };
  for (const line of ['kd 14', 'ku 14', 't YQ==', 'a 1 1', 'n']) p.push(line);
  assert.deepEqual(got.splice(0), ['1000 kd 14', '1000 ku 14', '1000 n'], 'text waits, and so does what follows; a picture does not');
  at(1100);
  assert.deepEqual(got.splice(0), ['1045 t YQ==', '1045 a 1 1']);
  for (const line of ['t YQ==', 'kd 28', 'ku 28']) p.push(line);
  assert.equal(got.splice(0).length, 3, 'text after text goes at once');
  p.push('kd 14');
  p.push('t Yg==');
  assert.equal(got.length, 0);
  p.flush();
  assert.deepEqual(got.splice(0), ['1100 kd 14', '1100 t Yg==']);
  at(2000);
  assert.deepEqual(got, [], 'not a second time');
});

test('messages survive any split', () => {
  const pack = (s) => { const b = Buffer.from(s); const n = Buffer.alloc(4); n.writeUInt32LE(b.length); return Buffer.concat([n, b]); };
  const all = Buffer.concat([pack('abc'), pack('d'), pack('efghij')]);
  for (const size of [1, 3, 5, 100]) {
    const got = [];
    const feed = splitter((m) => got.push(m.toString()));
    for (let i = 0; i < all.length; i += size) feed(all.subarray(i, i + size));
    assert.deepEqual(got, ['abc', 'd', 'efghij']);
  }
});

test('the real helper reports and sends a whole picture, then exits', { skip: process.platform !== 'win32' }, async () => {
  await platform.prepare();
  const child = platform.startHelper();
  const t = Date.now();
  const got = {};
  await new Promise((ok, no) => {
    const limit = setTimeout(() => no(new Error(`got only ${Object.keys(got)}`)), 8000);
    child.stdout.on('data', splitter((m) => {
      if (m[0] === 2) got.status = JSON.parse(m.subarray(1));
      if (m[0] === 1) got.picture = m;
      if (got.status && (got.picture || !got.status.usable)) { clearTimeout(limit); ok(); }
    }));
    child.stdin.write('n\n');
  });
  console.log(got.status, got.picture ? `picture ${got.picture.readUInt16LE(1)}x${got.picture.readUInt16LE(3)}, ${Math.round(got.picture.length / 1024)} KB, ${Date.now() - t} ms from start` : 'no picture');
  child.stdin.end();
  assert.equal(await new Promise((ok) => child.on('close', ok)), 0);
});

test('every key the phone keyboard can send is a known command', () => {
  let n = 0;
  for (const layout of ['us', 'kr', 'jp', 'cn', 'ru']) for (const size of ['compact', 'tkl', '101', 'full']) for (const { code } of Object.values(keyboard(layout, size)).flat(2)) {
    if (['lang', 'shift'].includes(code)) continue; // made of other keys
    assert.ok(isCommand(typeof code === 'string' ? `v ${code.slice(1)}` : `kd ${code}`), String(code));
    n++;
  }
  assert.ok(n > 1000, String(n));
});
