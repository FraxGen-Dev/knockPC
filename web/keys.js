// The row of keys a phone keyboard lacks. Codes are Windows keyboard scancodes.
const KEYS = [
  ['⏎', 0x1c], ['⌫', 0x0e], ['Esc', 0x01], ['↑', 0xe048], ['↓', 0xe050], ['←', 0xe04b], ['→', 0xe04d], ['Tab', 0x0f], ['Space', 0x39], ['Del', 0xe053], ['Home', 0xe047], ['End', 0xe04f],
];
export function addKeys(row, press, before = [], after = []) {
  const all = [...before, ...KEYS.map(([label, ...codes]) => [label, () => press(...codes)]), ...after];
  for (const [label, run] of all) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.addEventListener('click', () => { b.blur(); run(b); });
    row.append(b);
  }
}
