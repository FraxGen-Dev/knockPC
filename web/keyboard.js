// A full PC keyboard drawn on the phone. A key goes in when the finger lifts; until then it can slide to a neighbour.
// Which keys there are is in layouts.js.
// Kept under the finger it goes down for real, repeats like a PC keyboard, and comes up with the finger.
// Ctrl, Alt, Shift and Win go down the moment they are touched. A short tap leaves one down for the next key or click.
import { keyboard, translate } from '/layouts';

const MODS = { 29: 'Ctrl', 56: 'Alt', 42: 'Shift', 57435: 'Win', 54: 'Shift', 57373: 'Ctrl', 57400: 'Alt', 57436: 'Win' };
const TAP = 300, HOLD = 420, REPEAT = 45; // milliseconds
export function createKeyboard(root, say) {
  const keys = new Map(); // element -> { code, label }
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.hidden = true;
  let pc = 'us', langKey = [57435, 57]; // Win+Space
  function draw(layout, size) {
    keys.clear();
    root.replaceChildren();
    root.dataset.size = size;
    for (const [name, rows] of Object.entries(keyboard(layout, size))) {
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
          const face = document.createElement('span');
          const main = document.createElement('b');
          main.textContent = label;
          face.append(main);
          if (letter || shift) { const s = document.createElement('small'); s.textContent = letter || shift; face.append(s); }
          key.append(face);
          keys.set(key, info);
          r.append(key);
        }
        block.append(r);
      }
      root.append(block);
    }
    root.append(bubble);
  }

  const fingers = new Map(); // pointer -> { key, timer, code } or { mod, el, since, used }
  const latched = new Map(); // modifier left down by a tap -> 'once' | 'lock'
  const isDown = new Set(); // modifiers down on the PC because of this keyboard
  const touching = (m) => [...fingers.values()].some((f) => f.mod === m);
  const paint = () => {
    for (const [el, { code }] of keys) if (MODS[code]) {
      el.classList.toggle('once', latched.get(code) === 'once');
      el.classList.toggle('lock', latched.get(code) === 'lock');
    }
    root.classList.toggle('shift', isDown.has(42) || isDown.has(54));
  };
  const modDown = (m) => { if (!isDown.has(m)) { isDown.add(m); say(`kd ${m}`); } };
  const modUp = (m) => { latched.delete(m); if (isDown.delete(m)) say(`ku ${m}`); };
  /** A key or click went in: fingers resting on a modifier were holding it, and one-time ones come up. */
  function spend() {
    for (const f of fingers.values()) if (f.mod) f.used = true;
    for (const [m, how] of latched) if (how === 'once' && !touching(m)) modUp(m);
    paint();
  }
  const under = (e) => { const el = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('.key'); return el && root.contains(el) ? el : null; };

  /** What pressing this key means on this PC right now. */
  const meaning = (info) => translate(info, pc, { shift: isDown.has(42) || isDown.has(54), chord: [...isDown].some((m) => MODS[m] !== 'Shift') });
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
    bubble.textContent = (root.classList.contains('hangul') && info.letter) || (root.classList.contains('shift') && info.shift) || info.label;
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
    if (MODS[code]) { el.classList.add('on'); fingers.set(e.pointerId, { mod: code, el, since: performance.now(), used: false }); modDown(code); return paint(); }
    // Fast two-thumb typing: the earlier key goes in first even if its finger lifts later.
    for (const [id, f] of fingers) if (!f.mod) { finish(f, true); fingers.delete(id); }
    const f = { key: null, timer: 0, code: 0 };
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
    if (touching(f.mod)) return;
    const now = latched.get(f.mod), tap = e.type === 'pointerup' && !f.used && performance.now() - f.since < TAP;
    if (!tap || now === 'lock' || (now && MODS[f.mod] === 'Win')) modUp(f.mod); // Win twice: down and up alone opens Start
    else latched.set(f.mod, now ? 'lock' : 'once');
    paint();
  };
  root.addEventListener('pointerup', up);
  root.addEventListener('pointercancel', up);
  root.addEventListener('lostpointercapture', (e) => { if (fingers.has(e.pointerId)) up(e); });
  return {
    spend,
    reset() {
      for (const f of fingers.values()) if (f.mod) f.el.classList.remove('on'); else finish(f, false);
      fingers.clear();
      for (const m of [...isDown]) modUp(m);
      latched.clear();
      paint();
    },
    draw,
    /** From the PC: whether its input method is on, what its layout prints, and how it switches languages. */
    state({ hangul, keys: now = 'us', switcher }) { pc = now; if (switcher) langKey = switcher; root.classList.toggle('hangul', hangul || now === 'ru'); },
  };
}
