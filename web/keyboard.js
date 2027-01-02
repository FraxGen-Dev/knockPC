// A full PC keyboard drawn on the phone. A key goes in when the finger lifts; until then it can slide to a neighbour.
// Which keys there are is in layouts.js.
// Kept under the finger it goes down for real, repeats like a PC keyboard, and comes up with the finger.
// Ctrl, Alt, Shift and Win go down the moment they are touched. A short tap leaves one down for the next key or click,
// except Win: it comes up with the finger, so a tap opens Start as on a real keyboard. Two quick taps on the same key
// keep it down; any press after that, on either side of the keyboard, lets it go. Hammering never leaves one down.
import { face, keyboard, keyFor, translate } from '/layouts';

const MODS = { 29: 'Ctrl', 56: 'Alt', 42: 'Shift', 57435: 'Win', 54: 'Shift', 57373: 'Ctrl', 57400: 'Alt', 57436: 'Win' };
const TAP = 300, QUICK = 400, HOLD = 420, REPEAT = 45; // milliseconds
export function createKeyboard(root, say) {
  const keys = new Map(); // element -> { code, label }
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.hidden = true;
  let pc = 'us', caps = false, on = false, kind = 'us', langKey = [57435, 57]; // Win+Space
  function draw(layout, size, thumb) {
    kind = layout;
    keys.clear();
    root.replaceChildren();
    root.dataset.size = size;
    for (const [name, rows] of Object.entries(keyboard(layout, size, thumb))) {
      const block = document.createElement('div');
      block.className = `block ${name}`;
      for (const line of rows) {
        const r = document.createElement('div');
        r.className = 'krow';
        for (const info of line) {
          const { label, code, width, shift, letter, ime } = info;
          const key = document.createElement('div');
          key.className = `key${label.length > 1 ? ' word' : ''}${MODS[code] ? ' mod' : ''}${letter ? ' ko' : ''}${ime ? ' ime' : ''}`;
          key.style.flexGrow = width;
          key.style.setProperty('--n', [...label].reduce((n, c) => n + (c > '\u1100' ? 1.05 : 0.62), 0)); // its length, so a long word shrinks to fit
          key.setAttribute('role', 'button');
          key.setAttribute('aria-label', label);
          const top = document.createElement('span');
          top.append(document.createElement('b'));
          if (letter || shift) top.append(document.createElement('small'));
          key.append(top);
          keys.set(key, info);
          r.append(key);
        }
        block.append(r);
      }
      root.append(block);
    }
    root.append(bubble);
    faces();
  }
  const shifted = () => isDown.has(42) || isDown.has(54);
  /** The keys show what they write with Shift and Caps Lock as they are now. */
  function faces() {
    for (const [el, info] of keys) {
      const { main, other } = face(info, { shift: shifted(), caps, on, layout: kind }), [b, small] = el.firstChild.children;
      if (b.textContent !== main) b.textContent = main;
      if (small && small.textContent !== other) small.textContent = other;
      if (info.code === 58) el.classList.toggle('lit', caps);
    }
  }

  const fingers = new Map(); // pointer -> { key, timer, code } or { mod, el, since, used }
  const latched = new Map(); // modifier left down by a tap -> 'once' | 'lock'
  const isDown = new Set(); // modifiers down on the PC because of this keyboard
  let series = { name: '', code: 0, at: 0, n: 0 }; // quick presses of one modifier in a row, left and right together
  const touching = (m) => [...fingers.values()].some((f) => f.mod === m);
  const paint = () => {
    for (const [el, { code }] of keys) if (MODS[code]) {
      el.classList.toggle('once', latched.get(code) === 'once');
      el.classList.toggle('lock', latched.get(code) === 'lock');
    }
    root.classList.toggle('shift', shifted());
    faces();
  };
  const modDown = (m) => { if (!isDown.has(m)) { isDown.add(m); say(`kd ${m}`); } };
  const modUp = (m) => { latched.delete(m); if (isDown.delete(m)) say(`ku ${m}`); };
  /** A key or click went in: fingers resting on a modifier were holding it, and one-time ones come up. */
  function spend() {
    series.n = 0;
    for (const f of fingers.values()) if (f.mod) f.used = true;
    for (const [m, how] of latched) if (how === 'once' && !touching(m)) modUp(m);
    paint();
  }
  const under = (e) => { const el = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('.key'); return el && root.contains(el) ? el : null; };

  /** What pressing this key means on this PC right now. */
  const meaning = (info) => translate(info, pc, { shift: shifted(), chord: [...isDown].some((m) => MODS[m] !== 'Shift') });
  const write = (text) => say(`t ${btoa(text)}`); // only the plain symbols of a keyboard come here
  function send(info) {
    const { code, text } = meaning(info);
    if (text) write(text);
    else if (code === 'lang') { langKey.forEach((c) => say(typeof c === 'string' ? `v ${c.slice(1)}` : `kd ${c}`)); langKey.toReversed().forEach((c) => typeof c === 'number' && say(`ku ${c}`)); }
    else if (code === 'shift') { say('kd 42'); say('ku 42'); }
    else if (typeof code === 'string') say(`v ${code.slice(1)}`);
    else { say(`kd ${code}`); say(`ku ${code}`); }
    spend();
  }
  function aim(f, el, type) {
    if (f.key === el) return;
    f.key?.classList.remove('on');
    clearTimeout(f.timer);
    clearInterval(f.timer);
    f.key = el;
    if (!el) { bubble.hidden = true; return; }
    el.classList.add('on');
    const info = keys.get(el);
    if (typeof info.code === 'number') f.timer = setTimeout(() => {
      const { code, text } = meaning(info);
      if (typeof code === 'string') return;
      f.code = code ?? -1; // -1: held, but typed as text
      const again = () => (text ? write(text) : say(`kd ${code}`));
      again();
      f.timer = setInterval(again, REPEAT);
    }, HOLD);
    if (type === 'mouse' || info.label.length > 1) { bubble.hidden = true; return; }
    const a = el.getBoundingClientRect(), b = root.getBoundingClientRect();
    const now = face(info, { shift: shifted(), caps, on, layout: kind });
    bubble.textContent = root.classList.contains('hangul') && info.letter ? now.other : now.main;
    bubble.style.left = `${Math.max(26, Math.min(b.width - 26, a.left - b.left + a.width / 2))}px`;
    bubble.style.top = `${a.top - b.top - 58}px`;
    bubble.hidden = false;
  }
  function finish(f, enter) {
    clearTimeout(f.timer);
    clearInterval(f.timer);
    f.key?.classList.remove('on');
    bubble.hidden = true;
    if (f.code) { if (f.code > 0) say(`ku ${f.code}`); f.code = 0; spend(); } else if (enter && f.key) send(keys.get(f.key));
  }
  root.addEventListener('pointerdown', (e) => {
    const el = under(e);
    if (!el) return;
    e.preventDefault();
    root.setPointerCapture(e.pointerId);
    navigator.vibrate?.(6);
    const { code } = keys.get(el);
    if (MODS[code]) {
      // Left and right at the same time: both are only held, neither stays down.
      const both = [...fingers.values()].filter((f) => f.mod && MODS[f.mod] === MODS[code]);
      for (const f of both) f.used = true;
      el.classList.add('on');
      fingers.set(e.pointerId, { mod: code, el, since: performance.now(), used: both.length > 0, touch: e.pointerType === 'touch' });
      modDown(code);
      return paint();
    }
    // Fast two-thumb typing: the earlier key goes in first even if its finger lifts later.
    for (const [id, f] of fingers) if (!f.mod) { finish(f, true); fingers.delete(id); }
    const f = { key: null, timer: 0, code: 0, touch: e.pointerType === 'touch' };
    fingers.set(e.pointerId, f);
    aim(f, el, e.pointerType);
  });
  root.addEventListener('pointermove', (e) => {
    const f = fingers.get(e.pointerId);
    if (!f || f.mod || f.code) return; // a key already held down stays that key
    const el = under(e);
    if (!el || !MODS[keys.get(el).code]) aim(f, el, e.pointerType);
  });
  const up = (e) => {
    const f = fingers.get(e.pointerId);
    if (!f) return;
    fingers.delete(e.pointerId);
    if (!f.mod) return finish(f, e.type === 'pointerup');
    f.el.classList.remove('on');
    const name = MODS[f.mod], now = performance.now(), row = series.name === name && series.n && now - series.at < QUICK;
    const again = row && series.code === f.mod, n = row ? series.n + 1 : 1;
    series = { name, code: f.mod, at: now, n };
    const same = Object.keys(MODS).map(Number).filter((m) => MODS[m] === name), stays = same.some((m) => latched.has(m));
    const tap = e.type === 'pointerup' && !f.used && now - f.since < TAP && name !== 'Win';
    if (tap && n === 2 && again && latched.get(f.mod) === 'once') latched.set(f.mod, 'lock');
    else if (tap && n < 3 && !stays) latched.set(f.mod, 'once');
    else for (const m of same) { latched.delete(m); if (!touching(m)) modUp(m); }
    paint();
  };
  root.addEventListener('pointerup', up);
  root.addEventListener('pointercancel', up);
  root.addEventListener('lostpointercapture', (e) => { if (fingers.has(e.pointerId)) up(e); });
  // A phone can lose the end of a touch when many fingers land at once. No finger on the glass: nothing is held.
  // Looked at a moment later, so that the ordinary end of the same touch always comes first.
  const lifted = (e) => {
    if (e.touches.length) return;
    const left = [...fingers].filter(([, f]) => f.touch);
    if (left.length) setTimeout(() => { for (const [id, f] of left) if (fingers.get(id) === f) up({ pointerId: id, type: 'pointercancel' }); }, 60);
  };
  for (const t of ['touchend', 'touchcancel']) addEventListener(t, lifted, { capture: true, passive: true });
  return {
    spend,
    /** Takes a character from the phone's own keyboard if it belongs to a held Ctrl, Alt or Win. */
    chord(c) {
      if (![...isDown].some((m) => MODS[m] !== 'Shift')) return false;
      const info = c === ' ' ? { label: 'Space', code: 57 } : keyFor(c);
      if (info) send(info); else spend();
      return true;
    },
    reset() {
      for (const f of fingers.values()) if (f.mod) f.el.classList.remove('on'); else finish(f, false);
      fingers.clear();
      for (const m of [...isDown]) modUp(m);
      latched.clear();
      paint();
    },
    draw,
    /** From the PC: whether its input method is on, what its layout prints, and how it switches languages. */
    state({ hangul, keys: now = 'us', caps: lock = false, switcher }) { pc = now; caps = lock; if (switcher) langKey = switcher; on = hangul || now === 'ru' || (now === 'other' && kind === 'ru'); root.classList.toggle('hangul', on); faces(); },
  };
}

const PAD = '\u200b', ROOM = 24; // unseen characters in front, so that Backspace in an empty field is noticed
const GROWS = /(\p{Script=Hangul}|[·‥ㆍ])$/u, WAIT = 700; // a Hangul letter may still change; taking it back on the PC is slow and some programs stumble over it
const ENDS = Array.from({ length: 30 }, (_, i) => String.fromCharCode(0x3131 + i)).filter((_, i) => ![7, 18, 24].includes(i)); // the consonants a syllable can end with
const graphemes = (text) => (Intl.Segmenter ? [...new Intl.Segmenter().segment(text)].length : [...text].length);
/** The end consonant a Hangul syllable got, as a letter of its own; nothing when it is no such step. */
function added(from, to) {
  const a = from?.normalize('NFD') ?? '', b = to?.normalize('NFD') ?? '';
  return a.length === 2 && b.length === 3 && b.startsWith(a) ? ENDS[b.charCodeAt(2) - 0x11a8] ?? '' : '';
}
/**
 * The phone's own keyboard, whichever it is. What stands in the field is kept the same on the PC: letters that change while
 * they are put together (suggestions, dictation) are taken back there and written again.
 * While someone writes, the field is never emptied from here: an iPhone remembers its last Hangul letter and would put it in front of the next.
 */
export function createTyping(field, { out, text, chord }) {
  let sent = '', mark = 0, pads = ROOM, timer = 0, tidying = 0, shrinking = false, composing = false, busy = false; // mark: how much of it was finished when something else happened on the PC
  const choosing = navigator.languages.some((l) => /^(ja|zh)/.test(l)); // there a word is chosen from a list before it counts
  const typed = () => field.value.replaceAll(PAD, '');
  const back = (n) => { for (; n > 0; n--) { out('kd 14'); out('ku 14'); } };
  const later = (ms, shrink = false) => { clearTimeout(timer); shrinking = shrink; timer = setTimeout(() => push(typed()), ms); };
  function clear() {
    clearTimeout(timer);
    clearTimeout(tidying);
    shrinking = false;
    sent = '';
    mark = 0;
    pads = ROOM;
    const here = document.activeElement === field;
    field.value = here ? PAD.repeat(ROOM) : ''; // empty it shows what it is for
    if (here) field.setSelectionRange(ROOM, ROOM);
  }
  /** Old text goes once nobody is writing and the keyboard holds no letter. */
  function tidy() {
    clearTimeout(tidying);
    if (sent && (mark || sent.includes('\n') || sent.length > 300) && !GROWS.test(sent)) tidying = setTimeout(() => { if (!composing && typed() === sent) clear(); }, 1500);
  }
  function push(want) {
    clearTimeout(timer);
    shrinking = false;
    const a = [...sent], b = [...want];
    let same = 0;
    while (same < a.length && a[same] === b[same]) same++;
    const more = same === mark - 1 ? added(a[same], b[same]) : '';
    if (more) { // a letter finished before a click grew on: only what is new belongs here
      if (b.length === mark) return;
      same = mark;
    } else back(graphemes(a.slice(same).join('')));
    sent = want;
    mark = Math.min(mark, b.length);
    (more + b.slice(same).join('')).split('\n').forEach((part, i) => { if (i) { out('kd 28'); out('ku 28'); } if (part) text(part); });
    tidy();
  }
  function changed() {
    clearTimeout(tidying);
    const now = typed(), left = field.value.length - now.length;
    if (!now && !sent && left < pads) { // Backspace with nothing of ours to delete; a long one may take many unseen ones at once
      back(1);
      pads = left;
      clearTimeout(timer);
      if (pads < 4) clear(); else timer = setTimeout(clear, 800);
      return;
    }
    pads = left;
    const more = now.startsWith(sent) ? now.slice(sent.length) : '';
    if ([...more].length === 1) { busy = true; const taken = chord(more); busy = false; if (taken) { clearTimeout(timer); sent = now; mark = [...now].length; return tidy(); } }
    if (now.includes('\n', sent.length)) return push(now);
    if (composing) { if (!choosing) later(WAIT); return; }
    if (now.length < sent.length && sent.startsWith(now)) { if (!shrinking) later(60, true); return; } // deleted, or only about to be written anew
    // The last Hangul letter may still grow: it waits a moment. What is before it goes at once.
    const growing = GROWS.test(now), ready = growing ? [...now].slice(0, -1).join('') : now;
    if (ready.length > sent.length && ready.startsWith(sent)) push(ready);
    if (sent !== now) later(growing ? WAIT : 40);
  }
  field.addEventListener('input', changed);
  field.addEventListener('compositionstart', () => { composing = true; });
  field.addEventListener('compositionend', () => { composing = false; changed(); });
  field.addEventListener('focus', () => { if (!typed()) clear(); });
  field.addEventListener('blur', () => { composing = false; settle(); clear(); });
  /** Something else is about to happen on the PC: finish what was typed. */
  function settle() {
    if (busy || !(typed() || sent)) return;
    push(typed());
    mark = [...sent].length;
    tidy();
  }
  clear();
  return { settle };
}
