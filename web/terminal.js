// The terminal for a PC without a desktop: @xterm/xterm 6.0.0, loaded only for such a PC.
// The page needs no looser Content-Security-Policy: see allowStyles().
const MOST = 2900; // bytes in one `k` command; its base64 stays under the 4000 the PC accepts
const SMALL = 7, LARGE = 32, FONT = 'knockpc.font';

// Keys of our own that helper/terminal.py teaches tmux, whatever prefix the owner set.
const ACTIONS = { splitRight: 1, splitDown: 2, nextPane: 3, zoomPane: 4 };

/** Splits the PC's screen (right, down), moves to the next pane, or zooms the pane in and out. `send` takes protocol lines. */
export function tmuxActions(send) {
  return Object.fromEntries(Object.entries(ACTIONS).map(([name, n]) => [name, () => send(`k ${btoa(`\x1b[570${n}~`)}`)]));
}

/*
 * xterm colours itself with <style> elements and, for 24-bit colour, style="" attributes. style-src 'self' refuses
 * both. Style sheets made from script are allowed, and so is element.style set from script, so those two are routed
 * there, for the elements xterm creates. Only their look is affected. Check this again when xterm is updated.
 */
let allowed = false;
function allowStyles() {
  if (allowed) return;
  allowed = true;
  const create = document.createElement.bind(document);
  document.createElement = (tag, options) => {
    const name = String(tag).toLowerCase();
    // A <style> element is reported by the policy even when empty, so xterm gets an inert <template> to hold instead.
    const el = create(name === 'style' ? 'template' : tag, options);
    if (name === 'span') {
      const set = el.setAttribute.bind(el);
      el.setAttribute = (key, value) => { if (key === 'style') el.style.cssText = value; else set(key, value); };
    } else if (name === 'style') {
      const sheet = new CSSStyleSheet();
      let text = '';
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      Object.defineProperty(el, 'textContent', { get: () => text, set: (v) => { text = String(v); sheet.replaceSync(text); } });
      el.remove = () => { document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet); Element.prototype.remove.call(el); };
    }
    return el;
  };
}

let loading = null;
function load() {
  return (loading ??= (async () => {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = '/xterm.css';
    const ready = new Promise((ok, no) => { css.onload = ok; css.onerror = no; });
    document.head.append(css);
    allowStyles();
    const [{ Terminal }] = await Promise.all([import('/xterm'), ready]);
    return Terminal;
  })().catch((e) => { loading = null; throw e; }));
}

/**
 * Fills `root` (which needs a size of its own) with the PC's terminal.
 * `send` takes protocol lines (`k base64`, `z cols rows`, `w 1 n`); `write` takes the bytes of a type 5 message.
 */
export function createTerminal(root, { send, onTitle = () => {}, failedText = '' }) {
  let term = null, gone = false, size = '', phone = matchMedia('(pointer: coarse)').matches, ownKeys = false, failed = null;
  const waiting = [];
  let font = Number(localStorage.getItem(FONT)) || 13;

  const bytes = (data) => {
    for (let i = 0; i < data.length; i += MOST) send(`k ${btoa(String.fromCharCode(...data.subarray(i, i + MOST)))}`);
  };
  const utf8 = new TextEncoder();
  const holder = document.createElement('div');
  holder.style.cssText = 'position:absolute;inset:0;overflow:hidden;touch-action:none';
  if (getComputedStyle(root).position === 'static') root.style.position = 'relative';
  root.append(holder);

  function fit() {
    if (!term || !holder.clientWidth || !holder.clientHeight) return;
    const screen = term.element.querySelector('.xterm-screen');
    const cellW = screen.offsetWidth / term.cols, cellH = screen.offsetHeight / term.rows;
    if (!cellW || !cellH) return;
    const cols = Math.max(2, Math.min(500, Math.floor(holder.clientWidth / cellW)));
    const rows = Math.max(2, Math.min(200, Math.floor(holder.clientHeight / cellH)));
    if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
    if (size !== `${cols} ${rows}`) send(`z ${size = `${cols} ${rows}`}`);
  }
  let frame = 0;
  const resize = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(fit); };
  const watch = new ResizeObserver(resize);
  watch.observe(holder);

  function setFont(next) {
    next = Math.round(Math.max(SMALL, Math.min(LARGE, next)));
    if (next === font) return;
    font = next;
    localStorage.setItem(FONT, font);
    if (term) { term.options.fontSize = font; resize(); }
  }
  // The phone's own keyboard stays away (the page draws one) until asked for, for example to write Korean.
  function keyboardMode() {
    if (term && phone) term.textarea.inputMode = ownKeys ? 'text' : 'none';
  }

  // One finger slides through the history, two change the letter size.
  const fingers = new Map();
  let pinch = null, slid = 0;
  const spread = () => { const [a, b] = [...fingers.values()]; return Math.hypot(a.x - b.x, a.y - b.y) || 1; };
  const scroll = (pixels) => { // positive goes back in time
    if (term.buffer.active.type === 'alternate') { // tmux: the history is on the PC
      slid += pixels * (120 / 3) / (font * 1.2);
      const amount = Math.max(-1200, Math.min(1200, Math.trunc(slid)));
      if (Math.abs(amount) >= 40) { send(`w 1 ${amount}`); slid -= amount; }
    } else {
      slid += pixels / (font * 1.2);
      const lines = Math.trunc(slid);
      if (lines) { term.scrollLines(-lines); slid -= lines; }
    }
  };
  holder.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY, moved: 0 });
    holder.setPointerCapture(e.pointerId);
    if (fingers.size === 2) pinch = { spread: spread(), font };
  });
  holder.addEventListener('pointermove', (e) => {
    const f = fingers.get(e.pointerId);
    if (!f || !term) return;
    const dy = e.clientY - f.y;
    f.moved += Math.abs(dy) + Math.abs(e.clientX - f.x);
    f.x = e.clientX;
    f.y = e.clientY;
    if (fingers.size === 2 && pinch) setFont(pinch.font * (spread() / pinch.spread));
    else if (fingers.size === 1 && !pinch) scroll(dy);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) holder.addEventListener(type, (e) => {
    const f = fingers.get(e.pointerId);
    if (!fingers.delete(e.pointerId)) return;
    if (!fingers.size) { if (type === 'pointerup' && !pinch && f.moved < 8) term?.focus(); pinch = null; }
  });
  // Nothing here is a touch on a picture of a screen: the page's own handlers must not see it.
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'mousedown', 'wheel', 'keydown', 'keyup']) holder.addEventListener(type, (e) => e.stopPropagation());

  load().then((Terminal) => {
    if (gone) return;
    term = new Terminal({ fontSize: font, fontFamily: 'ui-monospace, "Cascadia Code", Menlo, Consolas, "DejaVu Sans Mono", monospace', scrollback: 3000, theme: { background: '#101214', foreground: '#e6e9eb', cursor: '#62c4af' } });
    term.open(holder);
    term.onData((data) => bytes(utf8.encode(data)));
    term.onBinary((data) => bytes(Uint8Array.from(data, (c) => c.charCodeAt(0))));
    term.onTitleChange((title) => onTitle(title));
    term.attachCustomWheelEventHandler((e) => {
      if (term.buffer.active.type !== 'alternate') return true;
      e.preventDefault();
      scroll(-e.deltaY * (e.deltaMode === 1 ? 40 : 1));
      return false;
    });
    keyboardMode();
    for (const data of waiting.splice(0)) term.write(data);
    resize();
  }).catch((e) => { failed = e; holder.textContent = failedText; console.warn(e); });

  return {
    /** The bytes of one type 5 message. A character cut in two by the network is put together again. */
    write(data) {
      if (term) term.write(data);
      else if (!failed && !gone) waiting.push(data.slice());
    },
    /** Call after anything that changes the room for the terminal; a new connection also needs the size again. */
    resize() { size = ''; resize(); },
    focus() { term?.focus(); },
    /** Shows or hides the phone's own keyboard. */
    phoneKeyboard(on) {
      ownKeys = on;
      keyboardMode();
      if (term) { term.textarea.blur(); if (on) term.focus(); }
    },
    ...tmuxActions(send),
    dispose() {
      gone = true;
      watch.disconnect();
      cancelAnimationFrame(frame);
      term?.dispose();
      holder.remove();
    },
  };
}
