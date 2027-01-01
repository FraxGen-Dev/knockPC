// Shortcut buttons. Kept on the PC, because the phone sees a new address every time.
// Ready-made ones carry an id; the page names them in the person's language ("sc." in web/words).

const CTRL = 0x1d, ALT = 0x38, SHIFT = 0x2a, WIN = 0xe05b, ESC = 1;
// Everyday ones first; after them those for terminals, editors and AI chats.
export const DEFAULTS = [
  { id: 'copy', seq: [[CTRL, 0x2e]] },
  { id: 'paste', seq: [[CTRL, 0x2f]] },
  { id: 'undo', seq: [[CTRL, 0x2c]] },
  { id: 'save', seq: [[CTRL, 0x1f]] },
  { id: 'window', seq: [[ALT, 0x0f]] },
  { id: 'desktop', seq: [[WIN, 0x20]] },
  { id: 'stop', seq: [[ESC]] },
  { id: 'kill', seq: [[CTRL, 0x2e]] },
  { id: 'mode', seq: [[SHIFT, 0x0f]] },
  { id: 'rewind', seq: [[ESC], [ESC]] },
  { id: 'detail', seq: [[CTRL, 0x18]] },
  { id: 'continue', enter: true },
  { id: 'compact', text: '/compact', enter: true },
  { id: 'paneLeft', seq: [[ALT, 0xe04b]] },
  { id: 'paneRight', seq: [[ALT, 0xe04d]] },
  { id: 'tabLeft', seq: [[CTRL, 0xe049]] },
  { id: 'tabRight', seq: [[CTRL, 0xe051]] },
  { id: 'split', seq: [[CTRL, SHIFT, 0x06]] },
  { id: 'terminal', seq: [[CTRL, 0x29]] },
  { id: 'command', seq: [[CTRL, SHIFT, 0x19]] },
  { id: 'file', seq: [[CTRL, 0x19]] },
];

const isCode = (c) => Number.isInteger(c) && ((c > 0 && c < 0x80) || (c > 0xe000 && c < 0xe080));
/** Returns a clean copy, or throws. */
export function checkShortcuts(list) {
  if (!Array.isArray(list) || list.length > 60) throw new Error('bad list');
  return list.map((item) => {
    const ready = typeof item?.id === 'string' && DEFAULTS.find((d) => d.id === item.id);
    if (ready) return ready;
    const name = item?.name;
    if (typeof name !== 'string' || !name.trim() || name.length > 20) throw new Error('bad name');
    if (typeof item.text === 'string' && item.text && item.text.length <= 500) return { name, text: item.text, enter: item.enter === true };
    const ok = Array.isArray(item.seq) && item.seq.length > 0 && item.seq.length <= 5 && item.seq.every((k) => Array.isArray(k) && k.length > 0 && k.length <= 5 && k.every(isCode));
    if (!ok) throw new Error('bad keys');
    return { name, seq: item.seq };
  });
}
