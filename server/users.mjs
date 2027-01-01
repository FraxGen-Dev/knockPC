// Who may sign in, and what each may do. Root controls the PC and manages the others. Passwords are kept only as hashes.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Told } from './told.mjs';

export const ACCESS = ['control', 'view'];
export const plain = (name) => name.normalize('NFC').toLowerCase();

export function createUsers(path, vault = null) {
  let all = [], bare = false, foreign = false;
  if (path && existsSync(path)) {
    let kept = JSON.parse(readFileSync(path, 'utf8'));
    bare = !kept.sealed;
    if (kept.sealed) {
      const text = vault?.open(kept.sealed) ?? null;
      if (text === null) { // locked on another PC or by another person: kept aside, and this PC starts fresh
        renameSync(path, join(dirname(path), 'config-from-another-pc.json'));
        foreign = true;
        kept = { users: [] };
      } else kept = JSON.parse(text);
    }
    all = kept.users ?? [{ ...kept, role: 'root', access: 'control', made: Date.now() }]; // the first version had one account
  }
  const save = (next) => {
    if (path) {
      const text = JSON.stringify({ users: next });
      writeFileSync(`${path}.new`, vault ? JSON.stringify({ sealed: vault.seal(text) }) : text, { mode: 0o600 });
      renameSync(`${path}.new`, path);
    }
    all = next;
    bare = false;
  };
  const find = (name) => all.find((u) => plain(u.user) === plain(name));
  const person = (name) => {
    const u = find(name);
    if (!u) throw new Told('no-user');
    if (u.role === 'root') throw new Told('root-fixed');
    return u;
  };
  return {
    find,
    foreign,
    /** A file from before it was locked. */
    lockUp() { if (bare && vault) save(all); },
    root: () => all.find((u) => u.role === 'root'),
    /** Without anything secret. */
    list: () => all.map(({ user, role, access, made }) => ({ user, role, access, made })),
    setRoot({ user, password, totp }) {
      if (find(user) && find(user).role !== 'root') throw new Told('name-taken');
      save([{ user, password, totp, role: 'root', access: 'control', made: Date.now() }, ...all.filter((u) => u.role !== 'root')]);
    },
    add({ user, password, totp, access, systemUser }) {
      if (find(user)) throw new Told('name-taken');
      if (all.length >= 51) throw new Told('too-many');
      save([...all, { user, password, totp, systemUser, role: 'user', access: ACCESS.includes(access) ? access : 'view', made: Date.now() }]);
    },
    renew(name, { password, totp }) { const u = person(name); save(all.map((x) => (x === u ? { ...u, password, totp } : x))); },
    setAccess(name, access) {
      if (!ACCESS.includes(access)) throw new Told('bad');
      const u = person(name);
      save(all.map((x) => (x === u ? { ...u, access } : x)));
    },
    remove(name) { const u = person(name); save(all.filter((x) => x !== u)); },
    reset() { if (path) rmSync(path, { force: true }); all = []; },
  };
}

/** "iPhone · Safari" from a browser's own description. Only words from here, so nothing sent by a stranger reaches the log. */
export function deviceName(agent = '') {
  const pick = (list) => list.find(([p]) => p.test(agent))?.[1];
  const what = pick([[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'], [/Windows/, 'Windows'], [/Mac OS X/, 'Mac'], [/Linux/, 'Linux']]) ?? '?';
  const how = pick([[/Edg/, 'Edge'], [/SamsungBrowser/, 'Samsung Internet'], [/Whale/, 'Whale'], [/YaBrowser/, 'Yandex'], [/Firefox|FxiOS/, 'Firefox'], [/Chrome|CriOS/, 'Chrome'], [/Safari/, 'Safari']]);
  return how ? `${what} · ${how}` : what;
}
