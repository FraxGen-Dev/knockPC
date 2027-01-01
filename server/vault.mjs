// Locks the account file with a key kept in this person's own folder, away from KnockPC's: a copy of the KnockPC folder alone opens nothing.
// The Windows program uses Windows' own lock for this (os.rs).
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const keyPath = (home = homedir()) => join(home, ...(process.platform === 'darwin' ? ['Library', 'Application Support', 'KnockPC'] : ['.config', 'knockpc']), 'key');

export function createVault(path = keyPath()) {
  let key = null;
  const load = () => {
    if (key) return key;
    const kept = Buffer.from(readFileSync(path, 'utf8').trim(), 'hex');
    if (kept.length !== 32) throw new Error(`${path} is damaged`);
    return (key = kept);
  };
  const make = () => {
    try { return load(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
    return load();
  };
  return {
    seal(text) {
      const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', make(), iv), body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
    },
    /** null when it was locked with another key. */
    open(sealed) {
      try {
        const b = Buffer.from(sealed, 'base64'), d = createDecipheriv('aes-256-gcm', load(), b.subarray(0, 12), { authTagLength: 16 });
        d.setAuthTag(b.subarray(12, 28));
        return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
      } catch { return null; }
    },
  };
}
