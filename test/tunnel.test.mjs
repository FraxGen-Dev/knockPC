import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeFolder, strangers } from '../server/platform/win-folder.mjs';
import { openTunnel } from '../server/tunnel.mjs';

const fake = (script, options = {}) => new Promise((ok) => {
  const got = {};
  const tunnel = openTunnel({ target: 'http://127.0.0.1:1', folder: `${tmpdir()}/`, command: process.execPath, before: ['-e', script, '--'], onUrl: (url) => { got.url = url; if (options.onUrl) ok({ ...got, tunnel }); }, onEnd: (reason) => ok({ ...got, reason }), ...options.more });
});
const SAY = (s) => `console.error(${JSON.stringify(s)});`;

test('the address is found, and not taken from look-alikes', async () => {
  const { url, tunnel } = await fake(SAY('x https://api.trycloudflare.com y https://a.trycloudflare.com.evil.example') + SAY('| https://two-words.trycloudflare.com |') + 'setInterval(()=>{},1e4)', { onUrl: true });
  tunnel.stop();
  assert.equal(url, 'https://two-words.trycloudflare.com');
});
test('a tunnel that stops, hangs or is missing says why', async () => {
  const [stopped, cut, busy, hung, missing] = await Promise.all([
    fake(SAY('2027-01-01T00:00:00Z ERR no such host') + 'process.exitCode=1'),
    fake(SAY('| https://two-words.trycloudflare.com |') + SAY('2027-01-01T00:00:00Z ERR gone')),
    fake(SAY('2027-01-01T00:00:00Z ERR Error unmarshaling QuickTunnel response: error code: 1015 status_code="429 Too Many Requests"')),
    fake('setInterval(()=>{},1e4)', { more: { limitMs: 700 } }),
    fake('', { more: { command: 'C:/no/such/cloudflared.exe' } }),
  ]);
  assert.equal(busy.reason.code, 'busy');
  assert.deepEqual([stopped.reason, cut.reason, hung.reason, missing.reason], [{ code: 'slow', text: 'ERR no such host' }, { code: 'stopped', text: 'ERR gone' }, { code: 'slow' }, { code: 'missing' }]);
});
test('strangers are told apart from the owner and the system', () => {
  assert.deepEqual(strangers('x\r\nD:AI(A;OICIID;0x1301bf;;;BU)(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;S-1-5-21-1)(D;;FA;;;WD)', 'S-1-5-21-1'), ['BU']);
});
test('a folder open to everyone here is closed, in a path with spaces and Hangul', { skip: process.platform !== 'win32' }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'rg '));
  const folder = join(base, '한글 폴더');
  mkdirSync(join(folder, 'inner'), { recursive: true });
  try {
    execFileSync('icacls.exe', [folder, '/grant', '*S-1-5-32-545:(OI)(CI)M', '*S-1-1-0:(OI)(CI)R'], { windowsHide: true });
    assert.equal(await closeFolder(`${folder}\\`, join(folder, 'acl.txt')), 'closed');
    assert.equal(await closeFolder(folder, join(folder, 'acl.txt')), 'fine');
    assert.equal(await closeFolder(join(folder, 'inner'), join(folder, 'acl.txt')), 'fine', 'what is inside follows');
  } finally { rmSync(base, { recursive: true, force: true }); }
});
