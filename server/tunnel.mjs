// One Cloudflare quick tunnel: a random https address that leads to the gate for as long as it runs.
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute } from 'node:path';
import { platform } from './platform/index.mjs';


// Looked up in PATH here, because Windows would also accept one lying in the current folder.
export const findCloudflared = () => [...platform.tunnelPlaces, ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map((p) => `${p.replace(/"/g, '')}/cloudflared${process.platform === 'win32' ? '.exe' : ''}`)].find((p) => isAbsolute(p) && existsSync(p));

/** Calls onUrl(address) once it is open and onEnd(reason) once if it stops by itself. */
export function openTunnel({ target, folder, onUrl, onEnd, command = findCloudflared() ?? '/cloudflared-is-not-installed', before = [], limitMs = 60_000 }) {
  const args = [...before, 'tunnel', '--no-autoupdate', '--metrics', '127.0.0.1:0', '--url', target];
  // Someone's own named-tunnel settings would stop a quick tunnel from starting.
  if (['yml', 'yaml'].some((end) => existsSync(`${homedir()}/.cloudflared/config.${end}`))) {
    writeFileSync(`${folder}cloudflared.yml`, '');
    args.splice(before.length + 1, 0, '--config', `${folder}cloudflared.yml`);
  }
  const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let seen = '', found = null, over = false;
  const end = (reason) => {
    if (over) return;
    over = true;
    clearTimeout(limit);
    child.kill();
    if (reason) onEnd(reason);
  };
  const limit = setTimeout(() => end({ code: 'slow' }), limitMs);
  child.stderr.on('data', (chunk) => {
    seen = (seen + chunk).slice(-8192);
    if (found || over) return;
    found = seen.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com(?![\w.-])/g)?.find((u) => u !== 'https://api.trycloudflare.com');
    if (!found) return;
    clearTimeout(limit);
    onUrl(found);
  });
  child.on('error', (e) => end(e.code === 'ENOENT' ? { code: 'missing' } : { code: 'stopped', text: e.message }));
  child.on('close', () => {
    const why = seen.split('\n').filter((l) => /\b(ERR|error|failed)\b/i.test(l)).at(-1)?.replace(/^\S+Z\s+/, '').trim().slice(0, 200);
    // Without an address it was never on: Cloudflare gave none just now, or it was not reached at all.
    end({ code: found ? 'stopped' : /\b(429|1015)\b|quick ?tunnel/i.test(seen) ? 'busy' : 'slow', text: why ?? '' });
  });
  return { stop: () => end(null) };
}
