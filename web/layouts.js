// National keyboards. A key: [label, code, width, { shift, letter }].
// code: a PC set 1 scancode, 'v21' a Windows virtual key, 'lang' the key that switches the input language.
// shift: the character with Shift. letter: the national letter on the key.
const k = (label, code, width = 1, more = {}) => ({ label, code, width, ...more });
const line = (text, from, letters = '') => [...text].map((c, i) => k(c, from + i, 1, letters[i] ? { letter: letters[i] } : {}));
const digits = (shifted) => [...'1234567890'].map((c, i) => k(c, 2 + i, 1, { shift: shifted[i] }));
const sym = (label, shift, code, letter, width = 1) => k(label, code, width, { shift, ...(letter && { letter }) });
const F = [...Array.from({ length: 10 }, (_, i) => k(`F${i + 1}`, 59 + i)), k('F11', 87), k('F12', 88)];
const UP = k('↑', 0xe048), LEFT = k('←', 0xe04b), DOWN = k('↓', 0xe050), RIGHT = k('→', 0xe04d);

// Kana keys as on a JIS keyboard, without and with Shift.
const KANA = { 1: 'ぬ', 2: 'ふ', 3: 'あぁ', 4: 'うぅ', 5: 'えぇ', 6: 'おぉ', 7: 'やゃ', 8: 'ゆゅ', 9: 'よょ', 0: 'わを', '-': 'ほ', '^': 'へ', '¥': 'ー', '@': '゛', '[': '゜「', ';': 'れ', ':': 'け', ']': 'む」', ',': 'ね、', '.': 'る。', '/': 'め・', '\\': 'ろ', E: 'いぃ', Z: 'つっ' };

const LETTERS = {
  jpk: ['たていすかんなにらせ', 'ちとしはきくまのり', 'つさそひこみも'],
  kr: ['ㅂㅈㄷㄱㅅㅛㅕㅑㅐㅔ', 'ㅁㄴㅇㄹㅎㅗㅓㅏㅣ', 'ㅋㅌㅊㅍㅠㅜㅡ', {}],
  ru: ['йцукенгшщз', 'фывапролд', 'ячсмить', { '`': 'ё', '[': 'х', ']': 'ъ', ';': 'ж', "'": 'э', ',': 'б', '.': 'ю' }],
};
const BOTTOM = {
  us: [k('Ctrl', 29, 1.4), k('Win', 0xe05b, 1.2), k('Alt', 56, 1.2), k('Space', 57, 4.4), k('Alt', 0xe038, 1.2), k('Ctrl', 0xe01d, 1.4)],
  kr: [k('Ctrl', 29, 1.4), k('Win', 0xe05b, 1.2), k('Alt', 56, 1.2), k('Space', 57, 3.4), k('한/영', 'v21', 1.5, { ime: true }), k('한자', 'v25', 1.2)],
  jp: [k('Ctrl', 29, 1.3), k('Win', 0xe05b, 1.1), k('Alt', 56, 1.1), k('無変換', 'v29', 1.3), k('Space', 57, 2.6), k('変換', 'v28', 1.2), k('かな', 0x70, 1.2)],
  get jpk() { return this.jp; },
  cn: [k('Ctrl', 29, 1.4), k('Win', 0xe05b, 1.2), k('Alt', 56, 1.2), k('Space', 57, 3.8), k('中/英', 'shift', 1.5, { ime: true }), k('Ctrl', 0xe01d, 1.2)],
  ru: [k('Ctrl', 29, 1.4), k('Win', 0xe05b, 1.2), k('Alt', 56, 1.2), k('Space', 57, 3.8), k('РУ/EN', 'lang', 1.5, { ime: true }), k('Ctrl', 0xe01d, 1.2)],
};
function letters(layout) {
  const rows = plain(layout);
  if (layout === 'jpk') for (const key of rows.flat()) if (KANA[key.label]) [key.letter, key.letterShift] = KANA[key.label];
  return rows;
}
function plain(layout) {
  const [top = '', home = '', low = '', odd = {}] = LETTERS[layout] ?? [];
  if (layout.startsWith('jp')) return [
    [k('半/全', 41, 1.1, { ime: true }), ...digits('!"#$%&\'()'), sym('-', '=', 12), sym('^', '~', 13), sym('¥', '|', 0x7d), k('⌫', 14, 1.2)],
    [k('Tab', 15, 1.3), ...line('QWERTYUIOP', 16, top), sym('@', '`', 26), sym('[', '{', 27)],
    [k('Caps', 58, 1.4), ...line('ASDFGHJKL', 30, home), sym(';', '+', 39), sym(':', '*', 40), sym(']', '}', 43), k('Enter', 28, 1.5)],
    [k('Shift', 42, 1.6), ...line('ZXCVBNM', 44, low), sym(',', '<', 51), sym('.', '>', 52), sym('/', '?', 53), sym('\\', '_', 0x73), UP, k('Shift', 54, 1.1)],
  ];
  return [
    [sym('`', '~', 41, odd['`']), ...digits('!@#$%^&*()'), sym('-', '_', 12), sym('=', '+', 13), k('⌫', 14, 1.4)],
    [k('Tab', 15, 1.3), ...line('QWERTYUIOP', 16, top), sym('[', '{', 26, odd['[']), sym(']', '}', 27, odd[']']), sym('\\', '|', 43, '', 1.1)],
    [k('Caps', 58, 1.5), ...line('ASDFGHJKL', 30, home), sym(';', ':', 39, odd[';']), sym("'", '"', 40, odd["'"]), k('Enter', 28, 1.9)],
    [k('Shift', 42, 1.7), ...line('ZXCVBNM', 44, low), sym(',', '<', 51, odd[',']), sym('.', '>', 52, odd['.']), sym('/', '?', 53), UP, k('Shift', 54, 1.3)],
  ];
}
/**
 * On a phone one thumb does most of the work, usually the right one. Every key stays where it is; those on the left edge
 * give room to the ones pressed most, and what only the left side had comes a second time within reach.
 */
function forThumb(rows, layout) {
  const wide = { Tab: 1.1, Caps: 1.1, '半/全': 1, Win: 0.95, 無変換: 1.1, 変換: 1.1 };
  return rows.map((row, r) => {
    const keys = row.map((key, i) => {
      const right = i > row.length / 2, { label } = key;
      const width = label === '⌫' ? 2 : label === 'Enter' ? 2.5 : label === 'Shift' ? (right ? 1.8 : 1.35) : label === 'Ctrl' ? (right ? 1.3 : 1.15) : label === 'Alt' ? 1 : '↑←↓→'.includes(label) ? 1.15 : /^F\d/.test(label) ? 0.85
        : wide[label] ?? (label === '`' ? 0.9 : key.width);
      return { ...key, width };
    });
    if (r === 0 && keys[0].label === 'Esc' && keys[1].label === 'F1') keys.push({ ...keys[0], width: 1.7 });
    if (layout === 'kr' && r === rows.length - 1) keys.splice(-3, 0, k('Ctrl', 0xe01d, 1.3));
    return keys;
  });
}
/** The blocks to draw: letters first, then everything else on a second page (beside it when there is room). */
export function keyboard(layout, size, thumb = false) {
  const whole = blocks(layout, size);
  return thumb && size !== 'phone' ? { ...whole, main: forThumb(whole.main, layout) } : whole;
}
function blocks(layout, size) {
  if (size === 'phone') return { // beside the phone's own keyboard: only what that one lacks
    main: [[k('Esc', 1), k('Tab', 15), k('Ctrl', 29), k('Alt', 56), k('Shift', 42, 1.15), k('Win', 0xe05b), LEFT, UP, DOWN, RIGHT]],
    more: [F, [k('PrtSc', 'v44'), k('Ins', 0xe052), k('Del', 0xe053), k('Home', 0xe047), k('End', 0xe04f), k('PgUp', 0xe049), k('PgDn', 0xe051), k('Menu', 0xe05d)]],
  };
  const win = (key) => size !== '101' || !['Win', 'RWin', 'Menu'].includes(key.label);
  const esc = k('Esc', 1, 1.2), top = [esc, ...F], low = [...BOTTOM[layout].filter(win), LEFT, DOWN, RIGHT];
  const main = [...(size === 'compact' ? [] : [top]), ...letters(layout), low];
  const nav = [[k('Ins', 0xe052), k('Home', 0xe047), k('PgUp', 0xe049)], [k('Del', 0xe053), k('End', 0xe04f), k('PgDn', 0xe051)]];
  if (size === 'compact') {
    const at = layout.startsWith('jp') ? 2 : 0; // a small keyboard has Esc where Caps or ` was
    main[at] = [k('Esc', 1, main[at][0].width), ...main[at].slice(1)];
    return { main, more: [F.slice(0, 6), F.slice(6), [k('PrtSc', 'v44'), ...nav[0], k('Menu', 0xe05d)], [layout.startsWith('jp') ? k('Caps', 58) : sym('`', '~', 41, LETTERS[layout]?.[3]['`']), ...nav[1], k('Pause', 'v19')]] };
  }
  const system = [k('PrtSc', 'v44'), k('ScrLk', 0x46), k('Pause', 'v19'), k('RWin', 0xe05c), k('Menu', 0xe05d), k('RAlt', 0xe038), k('RCtrl', 0xe01d)].filter(win);
  const more = size === 'tkl' ? [system.slice(0, 3), ...nav, system.slice(4), [k('⌫', 14), UP, k('Enter', 28)], [LEFT, DOWN, RIGHT]] : [
    system,
    [...nav[0], k('Num', 0x45), k('/', 0xe035), k('*', 0x37), k('-', 0x4a)],
    [...nav[1], k('7', 0x47), k('8', 0x48), k('9', 0x49), k('+', 0x4e)],
    [k('⌫', 14), UP, k('Enter', 28), k('4', 0x4b), k('5', 0x4c), k('6', 0x4d), k('Tab', 15)],
    [LEFT, DOWN, RIGHT, k('1', 0x4f), k('2', 0x50), k('3', 0x51), k('Ent', 0xe01c)],
    [k('Space', 57, 3), k('0', 0x52, 2), k('.', 0x53), k('Esc', 1)],
  ];
  return { main, more };
}

/** The key that writes this character, for Ctrl and the like together with a letter from the phone's own keyboard. */
export const keyFor = (c) => ['us', 'kr', 'ru'].flatMap((l) => plain(l).flat()).find((x) => (x.label.length === 1 && x.label.toLowerCase() === c.toLowerCase()) || x.shift === c || x.letter === c);

// What a PC set to a US or a Japanese keyboard makes of each scancode: 'base' + 'with Shift'.
const made = (layout) => Object.fromEntries(letters(layout).flat().filter((x) => x.shift).map((x) => [x.code, x.label + x.shift]));
const PC = { us: made('us'), jis: made('jp') };
/** When the PC's own layout would print something else than the key shows: the code to press instead, or the character to type. */
export function translate(key, pc, { shift, chord }) {
  if (key.code === 41 && key.ime) return pc === 'us' ? { code: 'v25' } : { code: 41 };
  const table = PC[pc], wanted = shift ? key.shift : key.label;
  if (!table || !key.shift || table[key.code]?.[shift ? 1 : 0] === wanted) return { code: key.code };
  if (!chord) return wanted ? { text: wanted } : { code: key.code };
  const code = Object.keys(table).find((c) => table[c][0] === key.label);
  return { code: code ? Number(code) : key.code };
}
const DOUBLE = { ㅂ: 'ㅃ', ㅈ: 'ㅉ', ㄷ: 'ㄸ', ㄱ: 'ㄲ', ㅅ: 'ㅆ', ㅐ: 'ㅒ', ㅔ: 'ㅖ' };
// Signs an input method writes instead of the plain ones, while it is on. Two-letter ones are shown as one.
const JA = { '-': 'ー', '~': '〜', ',': '、', '.': '。', '/': '・', '[': '「', ']': '」' };
const ZH = { ',': '，', '.': '。', '<': '《', '>': '》', ';': '；', ':': '：', '?': '？', '!': '！', '(': '（', ')': '）', '\\': '、', '^': '…', $: '￥', _: '—', '[': '【', ']': '】', '{': '｛', '}': '｝', "'": '‘', '"': '“', '~': '～', '`': '·' };
const SIGNS = { jp: JA, jpk: JA, cn: ZH };
// The Russian layout of a PC puts other signs on these scancodes, without and with Shift.
const RU = { 3: '2"', 4: '3№', 5: '4;', 7: '6:', 8: '7?', 9: '8*', 43: '\\/', 53: '.,' };
/** What the key would write right now: `main` is the Latin letter or the sign, `other` the national letter or the sign with the other Shift. `on`: the input method, or the Russian layout, is on. */
export function face({ label, code, shift: sign, letter, letterShift }, { shift, caps, on = false, layout = '' }) {
  const latin = /^[A-Z]$/.test(label), big = shift !== caps; // Caps Lock turns Shift around, for letters only
  const [a, b] = (on && layout === 'ru' && RU[code]) || [label, sign], show = (c) => (on && SIGNS[layout]?.[c]) || c;
  return {
    main: latin ? (big ? label : label.toLowerCase()) : b ? show(shift ? b : a) : label,
    other: letter ? (shift && (letterShift || DOUBLE[letter])) || (big ? letter.toUpperCase() : letter) : b && show(shift ? a : b),
  };
}
export const ownLayout = { ko: 'kr', en: 'us', ja: 'jp', zh: 'cn', ru: 'ru' };
/** The keyboards worth offering on a PC that types these languages. A PC that does not say gets them all. */
export function layoutsFor(langs) {
  if (!langs?.length) return ['us', 'kr', 'jp', 'jpk', 'cn', 'ru'];
  return [...new Set(langs.flatMap((l) => (l === 'ja' ? ['jp', 'jpk'] : [ownLayout[l] ?? 'us'])))];
}
/** The one to draw: what the person chose, else that of their language, else the PC's first; never one the PC cannot type. */
export const pickLayout = (langs, chosen, lang) => { const can = layoutsFor(langs); return [chosen, ownLayout[lang]].find((l) => can.includes(l)) ?? can[0]; };
