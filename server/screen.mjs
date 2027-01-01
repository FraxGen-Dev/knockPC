// The commands a page may send to the helper, and the helper's output cut into messages. See docs/platform.md.
const COMMAND = /^(?:n|s|a \d{1,5} \d{1,5}|[du] [02]|w [01] -?\d{1,4}|k[du] \d{1,5}|v (?:19|21|25|28|29|44)|p|z \d{1,3} \d{1,3}|[tck] [A-Za-z0-9+/]{1,4000}={0,2})$/;

export const isCommand = (line) => COMMAND.test(line);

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
