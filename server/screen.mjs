// The commands a page may send to the helper, and the helper's output cut into messages. See docs/platform.md.
const COMMAND = /^(?:n|s(?: \d{1,2})?|a \d{1,5} \d{1,5}|[du] [02]|w [01] -?\d{1,4}|k[du] \d{1,5}|v (?:19|21|25|28|29|44)|p|z \d{1,3} \d{1,3}|[tck] [A-Za-z0-9+/]{1,4000}={0,2})$/;

export const isCommand = (line) => COMMAND.test(line);

/**
 * Keeps Backspace and text 45 ms apart, in both directions. Some programs, Claude Code among them, drop text that arrives
 * together with a Backspace, and a phone's keyboard writes Hangul as just that. What is behind waits too: the order stays.
 */
export function pace(write, { apart = 45, now = () => performance.now(), later = setTimeout } = {}) {
  const kind = (line) => (line === 'kd 14' ? 'back' : line.startsWith('t ') || line === 'kd 28' ? 'text' : null);
  const queue = [];
  let last = null, at = 0, waiting = false;
  const go = () => {
    waiting = false;
    while (queue.length) {
      const k = kind(queue[0]);
      const left = k && last && k !== last ? at + apart - now() : 0;
      if (left > 0) { waiting = true; later(go, Math.ceil(left)); return; }
      if (k) { last = k; at = now(); }
      write(queue.shift());
    }
  };
  return {
    push(line) { if (line === 'n') return write(line); queue.push(line); if (!waiting) go(); }, // asking for a picture never waits
    /** Everything that still waits, at once: it was sent before the end. */
    flush() { while (queue.length) write(queue.shift()); },
  };
}

/** Splits the helper's output into whole messages. */
export function splitter(onMessage) {
  let parts = [];
  let size = 0;
  return (chunk) => {
    parts.push(chunk);
    size += chunk.length;
    while (size >= 4) {
      if (parts[0].length < 4) parts = [Buffer.concat(parts)];
      const need = 4 + parts[0].readUInt32LE(0);
      if (size < need) return;
      const all = parts.length > 1 ? Buffer.concat(parts) : parts[0];
      onMessage(all.subarray(4, need));
      parts = all.length > need ? [all.subarray(need)] : [];
      size -= need;
    }
  };
}
