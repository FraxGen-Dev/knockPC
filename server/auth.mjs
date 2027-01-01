// Password hashing, one-time codes, attempt limiting and login sessions.
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { Told } from './told.mjs';

const scryptAsync = promisify(scrypt);
const SCRYPT = { N: 1 << 16, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password.normalize('NFC'), salt, 32, SCRYPT);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

export async function checkPassword(password, { salt, hash }) {
  const got = await scryptAsync(password.normalize('NFC'), Buffer.from(salt, 'hex'), 32, SCRYPT);
  return timingSafeEqual(got, Buffer.from(hash, 'hex'));
}

const sha = (s) => createHash('sha256').update(s).digest();
export const sameText = (a, b) => timingSafeEqual(sha(a), sha(b));

export function newSecret() {
  let bits = '';
  for (const b of randomBytes(20)) bits += b.toString(2).padStart(8, '0');
  return bits.match(/.{5}/g).map((x) => B32[parseInt(x, 2)]).join('');
}

function fromBase32(text) {
  let bits = '';
  for (const c of text) bits += B32.indexOf(c).toString(2).padStart(5, '0');
  return Buffer.from(bits.match(/.{8}/g).map((x) => parseInt(x, 2)));
}

export function codeAt(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', fromBase32(secret)).update(counter).digest();
  const at = mac[19] & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** Reads a key typed by hand, or a whole otpauth:// address. */
export function parseSecret(value) {
  let text = value.trim();
  if (/^otpauth-migration:/i.test(text)) throw new Told('secret-export');
  if (/^otpauth:/i.test(text)) {
    const url = new URL(text);
    const q = url.searchParams;
    const usual = url.host === 'totp' && (q.get('algorithm') ?? 'SHA1').toUpperCase() === 'SHA1' && (q.get('digits') ?? '6') === '6' && (q.get('period') ?? '30') === '30';
    if (!usual) throw new Told('secret-kind');
    text = q.get('secret') ?? '';
  }
  text = text.replace(/[\s=-]/g, '').toUpperCase();
  if (!/^[A-Z2-7]{16,128}$/.test(text)) throw new Told('secret-bad');
  return text;
}

/** A clean account, or an error the owner can act on. */
export function checkAccount({ user, password, again }) {
  const name = typeof user === 'string' ? user.trim() : '', word = typeof password === 'string' ? password : '';
  if (!name || name.length > 64) throw new Told('name-empty');
  if (word.length < 10) throw new Told('pass-short');
  if (word.length > 256) throw new Told('pass-long');
  if (new Set(word).size < 5) throw new Told('pass-same');
  if (word.toLowerCase().includes(name.toLowerCase()) && name.length > 3) throw new Told('pass-name');
  if (word !== again) throw new Told('pass-differ');
  return { user: name, password: word };
}

/** Returns the matching time step, or 0. Steps at or before `after` were already used. */
export function matchCode(secret, code, after = 0, now = Date.now()) {
  if (!/^\d{6}$/.test(code)) return 0;
  const step = Math.floor(now / 30_000);
  let found = 0;
  for (const s of [step - 1, step, step + 1]) {
    if (sameText(codeAt(secret, s), code) && s > after) found = s;
  }
  return found;
}

/** Counts failures. Strangers all share one; a device that signed in before has its own, so they cannot lock it out. */
export class Limiter {
  constructor({ free = 5, baseMs = 10 * 60_000, maxMs = 6 * 3600_000, forgetMs = 24 * 3600_000 } = {}) {
    Object.assign(this, { free, baseMs, maxMs, forgetMs, fails: 0, rounds: 0, until: 0, last: 0 });
  }
  /** Root never waits longer than five minutes, however often it went wrong. */
  waitMs(now = Date.now(), root = false) { return Math.max(0, (root ? Math.min(this.until, this.last + 5 * 60_000) : this.until) - now); }
  fail(now = Date.now()) {
    if (now - Math.max(this.last, this.until) > this.forgetMs) this.ok();
    this.last = now;
    if (++this.fails < this.free) return;
    this.fails = 0;
    this.until = now + Math.min(this.maxMs, this.baseMs * 2 ** this.rounds++);
  }
  ok() { this.fails = 0; this.rounds = 0; this.until = 0; }
}

/** Every device signs in on its own; each one expires or signs out without touching the others. */
export class Sessions {
  constructor({ idleMs = 15 * 60_000, maxMs = Infinity } = {}) {
    Object.assign(this, { idleMs, maxMs, all: new Map() });
  }
  create(who = {}, now = Date.now()) {
    const token = randomBytes(32).toString('base64url');
    const key = sha(token).toString('hex'); // only a hash is kept, so lookups reveal nothing about tokens
    this.all.set(key, { ...who, key, born: now, seen: now, sockets: new Set() });
    return token;
  }
  /** `touch` false: only a look, which does not keep the session alive. */
  get(token, touch = true, now = Date.now()) {
    this.sweep(now);
    const s = token && this.all.get(sha(token).toString('hex'));
    if (!s) return null;
    if (touch) s.seen = now;
    s.left = null; // it asks for something, so a page is open
    return s;
  }
  sweep(now = Date.now()) {
    for (const s of this.all.values()) {
      if (s.sockets.size) s.seen = now;
      if (now - s.born > this.maxMs || now - s.seen > this.idleMs) this.end(s);
    }
  }
  end(s) {
    this.all.delete(s.key);
    for (const socket of s.sockets) {
      socket.close(1000, 'signed out');
      setTimeout(() => socket.terminate(), 1000).unref(); // does not wait for the other side to agree
    }
  }
  list() { this.sweep(); return [...this.all.values()].map((s) => ({ id: s.key.slice(0, 16), user: s.user, device: s.device, from: s.from, born: s.born, left: s.left ?? null, watching: s.sockets.size > 0 })); }
  /** Ends one by its public id, or everything of one user. */
  endWhere(test) { const found = [...this.all.values()].filter((s) => test({ id: s.key.slice(0, 16), user: s.user })); found.forEach((s) => this.end(s)); return found; }
  endAll() { for (const s of this.all.values()) this.end(s); }
}

/** Devices that have signed in since this program started. Knowing one still needs the password and the code. */
export class Known {
  constructor(max = 50) { Object.assign(this, { max, all: new Map() }); }
  add() {
    const token = randomBytes(32).toString('base64url');
    this.all.set(sha(token).toString('hex'), new Limiter());
    if (this.all.size > this.max) this.all.delete(this.all.keys().next().value);
    return token;
  }
  limiter(token) { return token ? this.all.get(sha(token).toString('hex')) : undefined; }
}
