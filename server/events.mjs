// The log: one JSON line for each event, as a code and its facts, so any language can show it. See "ev." in web/words.
import { appendFileSync, existsSync, readFileSync, renameSync, statSync } from 'node:fs';

export function createEvents(path, older) {
  const previous = path.replace(/(\.\w+)$/, '-old$1');
  const lines = (p) => { try { return readFileSync(p, 'utf8').trimEnd().split('\n'); } catch { return []; } };
  return {
    log(e, facts = {}) {
      if (existsSync(path) && statSync(path).size > 2 << 20) renameSync(path, previous); // it may stay on for months
      const line = JSON.stringify({ t: Date.now(), e, ...facts });
      appendFileSync(path, `${line}\n`, { mode: 0o600 });
      if (process.env.KNOCKPC_SHOW_LOG) console.log(line);
    },
    /** Newest first. Lines from before this format are shown as they were written. */
    history(max = 500) {
      const read = (p, n) => (n > 0 ? lines(p).slice(-n).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : []);
      const last = read(path, max), now = [...read(previous, max - last.length), ...last];
      const before = now.length < max && older ? lines(older).slice(now.length - max).flatMap((l) => { const m = l.match(/^(\S+ \S+) (.*)$/); return m ? [{ t: Date.parse(m[1].replace(' ', 'T')) || 0, e: 'old', text: m[2] }] : []; }) : [];
      return [...before, ...now].reverse();
    },
  };
}
