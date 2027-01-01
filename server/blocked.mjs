// Where too many wrong tries came from. Kept on disk, so turning KnockPC off and on does not let them back in.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isIPv6 } from 'node:net';

export const SAY = "<!doctype html><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><meta name='color-scheme' content='light dark'><title>KnockPC</title><h1>KnockPC</h1><p lang='ko'>5번 넘게 틀려 막힌 기기입니다. 주인에게 풀어 달라고 하세요.</p><p lang='en'>This device was blocked after too many wrong tries. Ask the owner to unblock it.</p><p lang='ja'>まちがいが続いたため、この機器はブロックされました。持ち主に解除を頼んでください。</p><p lang='zh'>此设备因多次输错已被阻止。请联系主人解除。</p><p lang='ru'>Устройство заблокировано: слишком много ошибок. Попросите владельца снять блокировку.</p>";

/** One home or phone gets a whole /64 of IPv6, so that is what counts as one place. */
export function place(from) {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(from);
  if (v4) return v4[1];
  if (!isIPv6(from)) return from;
  const [head, tail] = from.split('::').map((x) => x.split(':').filter(Boolean));
  const all = tail ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail] : head;
  return `${all.slice(0, 4).map((x) => parseInt(x, 16).toString(16)).join(':')}::`;
}

export function createBlocked(path) {
  let all = [];
  const tries = new Map();
  if (path) try { const kept = JSON.parse(readFileSync(path, 'utf8')); if (Array.isArray(kept)) all = kept; } catch { /* none yet */ }
  const save = () => {
    if (!path) return;
    writeFileSync(`${path}.new`, JSON.stringify(all), { mode: 0o600 });
    renameSync(`${path}.new`, path);
  };
  return {
    has: (at) => all.some((b) => b.from === at),
    list: () => all.toReversed(),
    /** Counts a wrong try; true when this one got the place blocked. Root's name is given more room: its owner waits five minutes instead. */
    wrong(at, device, root, t = Date.now()) {
      for (const [k, v] of tries) if (t - v.t > 24 * 3600_000) tries.delete(k);
      if (tries.size >= 5000 && !tries.has(at)) tries.clear();
      const was = tries.get(at) ?? { others: 0, all: 0 }, now = { others: was.others + !root, all: was.all + 1, t };
      if (now.others < 5 && now.all < 20) { tries.set(at, now); return false; }
      tries.delete(at);
      all = [...all.slice(-999), { from: at, device, t }];
      try { save(); } catch { /* still blocked until KnockPC is turned off */ }
      return true;
    },
    right: (at) => tries.delete(at),
    free(at) { all = all.filter((b) => b.from !== at); save(); },
    reset() { all = []; tries.clear(); if (path) rmSync(path, { force: true }); },
  };
}
