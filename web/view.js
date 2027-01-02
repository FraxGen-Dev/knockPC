// Shows the PC's current screen next to whoever else is looking at it, with a touchpad, mouse buttons and a PC keyboard.
import { choices, guess, speak, t } from '/i18n';
import { createStay } from '/idle';
import { createKeyboard, createTyping } from '/keyboard';
import { layoutsFor, pickLayout } from '/layouts';

const $ = (id) => document.getElementById(id);
const me = await fetch('/me').then((r) => r.json()).catch(() => ({}));
const prefs = me.prefs ?? {};
await speak(prefs.lang);
const watching = me.access === 'view'; // may look, not touch; the PC enforces it too
const stage = $('stage'), canvas = $('screen'), paint = canvas.getContext('2d', { alpha: false });
let ws = null, asleep = false, started = false;
let home = false; // this page is open on the very PC it would show
let inside = false; // looking at the PC, rather than waiting in the lobby
const keepInside = (on) => { try { if (on) sessionStorage.setItem('inside', '1'); else sessionStorage.removeItem('inside'); } catch { /* private mode */ } }; // going back from another page returns to where one was
const barColor = () => { document.querySelector('meta[name=theme-color]').content = !inside && matchMedia('(prefers-color-scheme: light)').matches ? '#f4f5f6' : '#16181a'; }; // the phone's own bar around the page
const wasInside = () => { try { return !!sessionStorage.getItem('inside'); } catch { return false; } };
let beats = false; // whether this PC's program sends signs of life
let heard = 0, tries = 0; // when the PC last said anything; automatic reconnections in a row
let view = { x: 0, y: 0, s: 0 };
let cursor = { x: 0, y: 0 };
const withMouse = matchMedia('(hover: hover) and (pointer: fine)').matches; // another PC rather than a phone
let steering = 0; // until when this phone, not the PC, decides where the cursor is drawn
let typing = null; // what is being written with the phone's own keyboard
const share = { said() {}, key: () => false, copied() {}, stop() {}, quiet() {}, pasteHere: null }; // filled below where this PC can do it
const say = (line) => { share.said(line); if (/^(kd|d|v|p|c|t) /.test(`${line} `)) typing?.settle(); out(line); };
const out = (line) => { if ((!watching || ['n', 's', 'z'].includes(line[0])) && ws?.readyState === 1) ws.send(line); };
const post = (path, body = {}) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const stay = createStay(() => post('/active').catch(() => {}));
let touched = 0; // looking without touching the PC also counts as being here
for (const type of ['pointerdown', 'keydown']) document.addEventListener(type, () => {
  stay.hide();
  if (Date.now() - touched > 30_000) { touched = Date.now(); post('/active').catch(() => {}); }
}, true);

function note(message, ms = 1800) {
  $('note').textContent = message;
  $('note').hidden = false;
  clearTimeout(note.timer);
  note.timer = setTimeout(() => { $('note').hidden = true; }, ms);
}

// --- what is seen ---
const floats = () => getComputedStyle($('bar')).position === 'absolute'; // sideways, the controls lie on the picture
const covered = () => (floats() ? $('kbd').offsetHeight + $('deck').offsetHeight : 0);
const filling = () => Math.max(fit(), (floats() ? stage.clientWidth / canvas.width : 0), (stage.clientHeight / canvas.height) * 0.96);
const fit = () => Math.min(stage.clientWidth / canvas.width, stage.clientHeight / canvas.height);
function draw() {
  if (want !== null) return; // the other monitor is on its way
  view.s = Math.min(3, Math.max(fit(), view.s));
  // Room past the PC's edges, so the pointer stays visible there and clear of controls lying on the picture.
  const floating = floats();
  const padX = floating ? stage.clientWidth * 0.32 : 30, padY = floating ? Math.max(stage.clientHeight * 0.45, covered()) : 30;
  const place = (at, size, room, pad) => (size <= room + 1 ? (room - size) / 2 : Math.min(pad, Math.max(room - size - pad, at)));
  view.x = place(view.x, canvas.width * view.s, stage.clientWidth, padX);
  view.y = place(view.y, canvas.height * view.s, floating && covered() ? -1 : stage.clientHeight, padY);
  canvas.style.transform = `translate(${view.x}px,${view.y}px) scale(${view.s})`;
  $('cursor').style.transform = `translate3d(${Math.round(view.x + cursor.x * view.s)}px,${Math.round(view.y + cursor.y * view.s)}px,0)`;
  // The numbers step aside while the pointer is under them.
  const m = $('mons');
  if (!m.hidden && !withMouse && !watching) m.classList.toggle('aside', view.x + cursor.x * view.s < m.offsetLeft + m.offsetWidth + 6 && view.y + cursor.y * view.s < m.offsetTop + m.offsetHeight + 6);
}
// The view follows the pointer like a game camera: free in the middle, gliding when it nears a side.
function camera(ease = 1) {
  const low = covered();
  const pull = (at, room) => { const lo = room * 0.38, hi = room * 0.62; return at < lo ? lo - at : at > hi ? hi - at : 0; };
  view.x += pull(view.x + cursor.x * view.s, stage.clientWidth) * ease;
  view.y += pull(view.y + cursor.y * view.s, stage.clientHeight - low) * ease;
  draw();
}
function toPc(x, y) {
  const r = stage.getBoundingClientRect();
  const clamp = (v, max) => Math.max(0, Math.min(max - 1, v));
  return { x: clamp((x - r.left - view.x) / view.s, canvas.width), y: clamp((y - r.top - view.y) / view.s, canvas.height) };
}
function point(p) {
  cursor = p;
  steering = performance.now() + 1200;
  say(`a ${Math.round(p.x)} ${Math.round(p.y)}`);
}

// --- more than one monitor ---
const ALL = 99; // all of them in one picture
let areas = [], shownAt = 0, want = null, met = false; // want: asked for and not here yet; until it is, nothing else is painted
let together = true, along = false; // along: the pointer was taken to another monitor and its first picture is not here yet
const inPicture = (a) => ({ w: a[4] ?? a[2], h: a[5] ?? a[3] }); // a Mac's picture is finer than its own measure
const size = () => { const a = areas[want ?? shownAt]; return a && (want !== null || !started) ? inPicture(a) : { w: canvas.width, h: canvas.height }; };
const lastSeen = { get() { try { return localStorage.getItem('monitor'); } catch { return null; } }, set(v) { try { localStorage.setItem('monitor', v); } catch { /* private mode */ } } };
function look2(i, at) {
  if (i === (want ?? shownAt)) return;
  want = i;
  say(`s ${i}`);
  lastSeen.set(i === ALL ? 'all' : areas[i].join());
  along = !!at;
  if (at) { cursor = at; point(at); }
  monitors();
}
function monitors() {
  const box = $('mons'), now = want ?? shownAt;
  box.hidden = areas.length < 2;
  if (box.hidden) return box.replaceChildren();
  // In the order they stand in, from left to right; numbered so, whatever Windows calls them.
  const order = areas.map((a, i) => ({ a, i })).sort((p, q) => p.a[0] - q.a[0] || p.a[1] - q.a[1]);
  const fits = (w, h) => w * h <= 16_000_000 && w < 16_384; // more than an iPhone can show at once
  const l = Math.min(...areas.map((a) => a[0])), top = Math.min(...areas.map((a) => a[1])), w = Math.max(...areas.map((a) => a[0] + a[2])) - l, h = Math.max(...areas.map((a) => a[1] + a[3])) - top;
  const chips = order.map(({ a, i }, n) => [i, `${n + 1}`, t('v.monitor', { n: n + 1 }), a[2] / a[3]]);
  if (together && fits(w, h)) chips.push([ALL, '', t('v.monitors'), 0]);
  box.replaceChildren(...chips.map(([i, text, name, ratio]) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', title: name }), face = Object.assign(document.createElement('i'), { textContent: text });
    b.setAttribute('aria-label', name);
    b.setAttribute('aria-pressed', i === now);
    if (i === ALL) face.dataset.icon = 'screens'; else if (ratio < 1) face.className = 'tall';
    b.append(face);
    // On a phone the pointer comes along, or there would be nothing to slide.
    b.addEventListener('click', () => { b.blur(); navigator.vibrate?.(8); look2(i, withMouse || watching || i === ALL ? null : { x: inPicture(areas[i]).w / 2, y: inPicture(areas[i]).h / 2 }); });
    return b;
  }));
}
/** From the PC: which monitors there are and which one the next pictures show. */
function placed(s) {
  const before = `${areas}|${shownAt}|${want}`;
  areas = s.areas ?? [];
  together = s.all !== false;
  if (s.shown !== undefined && s.shown !== shownAt) { shownAt = s.shown; started = false; }
  if (want === shownAt || (want !== ALL && !areas[want])) want = null;
  if (!met && areas.length) { // a new connection begins where this device last looked
    met = true;
    const last = lastSeen.get(), i = last === 'all' ? ALL : areas.findIndex((a) => a.join() === last);
    if (i >= 0 && areas.length > 1 && i !== shownAt && !watching) { want = i; say(`s ${i}`); }
  }
  if (before !== `${areas}|${shownAt}|${want}`) monitors();
}
let pushed = 0; // how far the finger went on at an edge
/** Pushed on over an edge with a monitor behind it, the pointer goes there, as on the PC itself. */
function cross(x, y, far) {
  const a = areas[want ?? shownAt], { w, h } = size();
  const over = Math.max(-x, x - w + 1, -y, y - h + 1);
  if (!a || over <= 0) { pushed = 0; return false; }
  pushed += far;
  if (pushed < 24 || want !== null) return false; // a little further than needed to reach what is at the edge
  const inside = (b, gx, gy) => gx >= b[0] && gx < b[0] + b[2] && gy >= b[1] && gy < b[1] + b[3];
  const kx = a[2] / w, ky = a[3] / h; // from the picture to the places of the monitors
  const gx = a[0] + (x < 0 ? -2 : x > w - 1 ? a[2] + 1 : x * kx), gy = a[1] + (y < 0 ? -2 : y > h - 1 ? a[3] + 1 : y * ky);
  const i = areas.findIndex((b) => b !== a && (inside(b, gx, gy) || inside(b, gx, a[1] + clampY(y) * ky) || inside(b, a[0] + clampX(x) * kx, gy)));
  if (i < 0) return false;
  pushed = 0;
  const b = areas[i], p = inPicture(b), keep = (v, max) => Math.max(0, Math.min(max - 1, v));
  look2(i, { x: keep((gx - b[0]) * p.w / b[2], p.w), y: keep((gy - b[1]) * p.h / b[3], p.h) });
  return true;
}

let zoomed = false; // by hand; until then the picture fills the height
let painting = Promise.resolve();
async function picture(data) {
  if (!inside) return;
  if (want !== null) return say('n');
  const v = new DataView(data);
  const w = v.getUint16(1, true), h = v.getUint16(3, true), count = v.getUint16(9, true);
  const pieces = [];
  for (let i = 0, at = 11; i < count; i++) {
    const size = v.getInt32(at + 8, true);
    pieces.push({ x: v.getUint16(at, true), y: v.getUint16(at + 2, true), image: createImageBitmap(new Blob([new Uint8Array(data, at + 12, size)], { type: 'image/jpeg' })) });
    at += 12 + size;
  }
  const images = await Promise.all(pieces.map((p) => p.image));
  const fresh = canvas.width !== w || canvas.height !== h || !started;
  if (along) { // said again, now that the real size is known and the PC surely shows it
    const was = size();
    along = false;
    point({ x: Math.min(w - 1, cursor.x * w / was.w), y: Math.min(h - 1, cursor.y * h / was.h) });
  }
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  images.forEach((image, i) => { paint.drawImage(image, pieces[i].x, pieces[i].y); image.close(); });
  if (performance.now() > steering) cursor = { x: v.getInt16(5, true), y: v.getInt16(7, true) };
  $('cursor').removeAttribute('hidden'); // an SVG element has no .hidden property
  if (fresh) {
    started = true;
    zoomed = false;
    view.s = withMouse ? 0 : filling(); // phone: fill the height, so letters start readable
    view.x = stage.clientWidth / 2 - cursor.x * view.s;
    view.y = stage.clientHeight / 2 - cursor.y * view.s;
    draw();
    if (!prefs[seen]) guide();
  } else draw();
  say('n');
}
function status(s) {
  $('power').hidden = s.plugged || s.battery < 0;
  $('power').textContent = t('v.battery', { n: s.battery });
  $('screens').hidden = s.screens < 2 || !!s.areas;
  placed(s);
  if (s.kind === 'terminal') { terminal(); term?.resize(); } // a new connection does not know the size yet
  if (`${s.langs ?? ''}` !== `${pcLangs}`) { // what the PC can type decides which keyboards there are
    const before = myLayout();
    pcLangs = s.langs ?? [];
    if (myLayout() !== before) { keyboard.reset(); look(); }
    if (!$('prefs').hidden) fillPrefs();
  }
  keyboard.state(s);
  if (s.usable) $('stop').hidden = true;
  else halt(t(s.why === 'permission' ? 'v.permission' : 'v.locked'), me.solo && s.why !== 'permission');
}
function halt(why, solo) {
  closeTour?.(); // it starts again with the next picture
  $('why').textContent = why;
  $('solo').hidden = !solo;
  $('again').hidden = !!solo;
  $('stop').hidden = false;
}

// --- connection ---
function connect() {
  ws?.close();
  $('stop').hidden = true;
  note(t('v.connecting'), 8000);
  started = met = false;
  want = null;
  const word = mark();
  const mine = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/view`);
  ws = mine;
  mine.binaryType = 'arraybuffer';
  heard = performance.now();
  mine.onopen = () => { heard = performance.now(); if (watching) note(t('v.viewOnly'), 3000); else $('note').hidden = true; if (word) say(`i ${word}`); say('n'); say('n'); };
  mine.onmessage = (e) => {
    heard = performance.now();
    const kind = new Uint8Array(e.data, 0, 1)[0];
    if (kind === 3) { tries = 0; beats = true; return; } // only a sign of life
    if (kind === 4) { const left = new Uint8Array(e.data)[1]; return left ? stay.show(left) : stay.hide(); }
    if (kind === 6) return share.copied(new TextDecoder().decode(new Uint8Array(e.data, 1)));
    if (kind === 5) { term?.write(new Uint8Array(e.data, 1)); return; }
    if (kind === 2) status(JSON.parse(new TextDecoder().decode(new Uint8Array(e.data, 1))));
    else painting = painting.then(() => picture(e.data)).catch((x) => { console.warn(x); say('n'); });
  };
  mine.onclose = async (e) => {
    if (ws !== mine) return;
    ws = null;
    release();
    if (e.code === 4001) { home = true; return lobby(); }
    const still = await fetch('/me').catch(() => null);
    if (still?.status === 404) { // signed out; any other error comes from the tunnel
      try { sessionStorage.setItem('why', '1'); } catch { /* private mode */ }
      return location.replace('/');
    }
    if (document.hidden) { asleep = true; return; }
    if (tries < 3) { note(t('v.retry'), 8000); setTimeout(() => { if (!ws && inside) connect(); }, 700 * 2 ** tries++); return; }
    halt(t(still?.ok ? 'v.dropped' : 'v.noReach'), false);
  };
}

/** A word in the title for a few seconds: a PC that finds it among its own windows is being asked to show itself. */
function mark() {
  if (me.system !== 'windows') return '';
  const word = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join(''), title = `KnockPC ${word}`;
  document.title = title;
  setTimeout(() => { if (document.title === title) document.title = 'KnockPC'; }, 10_000);
  return word;
}

// A phone that changed networks may hold a dead connection without being told.
setInterval(() => { if (beats && ws?.readyState === 1 && !document.hidden && performance.now() - heard > 15_000) connect(); }, 3000);

// --- keyboard ---
const press = (...codes) => { codes.forEach((c) => say(`kd ${c}`)); codes.toReversed().forEach((c) => say(`ku ${c}`)); };
function paste(text) {
  if (!text) return note(t('v.pasteEmpty'));
  if (text.length > 100_000) return note(t('v.pasteLong'));
  keyboard.reset();
  send64('c', text);
  say('p');
}
function type(text) {
  keyboard.reset(); // text must not arrive as Ctrl+letters
  send64('t', text);
}
function send64(command, text, say_ = say) {
  const chars = [...text];
  for (let i = 0; i < chars.length; i += 200) {
    const bytes = new TextEncoder().encode(chars.slice(i, i + 200).join(''));
    say_(`${command} ${btoa(String.fromCharCode(...bytes))}`);
  }
}
const keyboard = createKeyboard($('kbd'), (line) => say(line));
const switcher = me.system === 'mac' ? ['v21'] : [57435, 57]; // how this system changes its input language
keyboard.state({ hangul: false, switcher });
const ownKeys = () => prefs.keys === 'phone' && !withMouse && !watching;
let pcLangs = []; // languages the PC can type, once it has said so
const myLayout = () => pickLayout(pcLangs, prefs.layout, prefs.lang ?? guess());
const look = () => { document.body.classList.toggle('ownkeys', ownKeys()); keyboard.draw(myLayout(), ownKeys() ? 'phone' : prefs.size ?? 'full', !withMouse && Math.min(screen.width, screen.height) < 600); };
look();
typing = createTyping($('typed'), { out, text: (text) => { keyboard.spend(); send64('t', text, out); }, chord: (c) => keyboard.chord(c) });
// Pressing the mouse, a key or the picture must not put the phone's keyboard away.
for (const id of ['bar', 'stage']) $(id).addEventListener('mousedown', (e) => { if (document.activeElement === $('typed') && !e.target.closest('input, textarea')) e.preventDefault(); });
for (const t of ['focus', 'blur']) $('typed').addEventListener(t, () => { layout(); for (const ms of [60, 400]) setTimeout(layout, ms); });

// --- a PC without a desktop shows its terminal instead of a picture ---
let term = null, asked = false;
async function terminal() {
  if (asked) return;
  asked = true;
  document.body.classList.add('terminal');
  $('term').hidden = false;
  const { createTerminal, tmuxActions } = await import('/terminal');
  term = createTerminal($('term'), { send: say, failedText: t('t.fail') });
  const actions = tmuxActions(say);
  for (const [name, icon] of [['splitRight', 'split'], ['splitDown', 'splitdown'], ['nextPane', 'on'], ['zoomPane', 'wide']]) { const b = document.createElement('button'); b.type = 'button'; b.dataset.icon = icon; b.className = 'bare'; b.title = b.textContent = t(`t.${name}`); b.addEventListener('click', () => { b.blur(); actions[name](); }); $('menu').append(b); }
  if (!withMouse) { // languages with an input method need the phone's own keyboard here
    const b = document.createElement('button');
    let own = false;
    b.type = 'button';
    b.dataset.icon = 'phone';
    b.textContent = t('k.phone');
    b.addEventListener('click', () => { own = !own; b.setAttribute('aria-pressed', own); if (own) toggleFn(); foldKeys(own); term.phoneKeyboard(own); });
    $('menu').append(b);
  }
  layout();
}
async function pasteHere() {
  if (share.pasteHere) return share.pasteHere();
  let text;
  try { text = await navigator.clipboard.readText(); } catch { return note(t('v.pasteBlocked')); }
  paste(text);
}
// The slim bar of another PC, and of whoever only watches. On a phone the row above the keyboard does this.
for (const [id, icon, label, run] of [['mfn', 'bolt', 'k.fn', () => toggleFn()], ['paste', 'paste', 'b.pasteHere', pasteHere], ['mwide', 'wide', 'b.wide', () => wide()], ['setup', 'more', 'b.more', () => openPrefs()]]) {
  const b = document.createElement('button');
  b.type = 'button';
  b.id = id;
  b.className = 'bare';
  b.dataset.icon = icon;
  b.textContent = t(label);
  b.addEventListener('click', () => { b.blur(); run(); });
  $('menu').append(b);
}
if (me.share) {
  const { createShare } = await import('/share');
  Object.assign(share, createShare({ say, post, paste, send64, press, note, withMouse }));
  $('swap').hidden = false;
  if (withMouse) $('paste').after($('swap'));
}
let talk = null;
$('say').addEventListener('click', async () => {
  $('say').blur();
  if (!talk) {
    const { createTalk } = await import('/talk').catch(() => ({}));
    if (!createTalk) return note(t('v.noReach'));
    talk ??= createTalk({ type, paste, press, note, ready: () => ws?.readyState === 1 && $('stop').hidden, quiet: (on) => share.quiet(on), active() { if (Date.now() - touched > 30_000) { touched = Date.now(); post('/active').catch(() => {}); } } });
  }
  keyboard.reset();
  if (inside) talk.open();
});
if (!withMouse && !watching) $('combo').prepend($('menu')); // there it only holds what a terminal adds
$('wide').hidden = $('mwide').hidden = !document.documentElement.requestFullscreen;
$('put').addEventListener('click', () => { $('put').blur(); pasteHere(); });

let level = prefs.speed ?? 5;
const keepPref = (change) => { Object.assign(prefs, change); return post('/prefs', change).then((r) => { if (!r.ok) throw r; }).catch(() => note(t('v.saveFail'))); };
function setSpeed(to) {
  level = Math.max(1, Math.min(10, to));
  $('pSpeed').value = level;
  $('pSpeedNow').textContent = `${level} / 10`;
  clearTimeout(setSpeed.timer);
  if (level !== prefs.speed) setSpeed.timer = setTimeout(() => keepPref({ speed: level }), 500);
}

// --- this person's own settings ---
const options = (select, prefix, values, value) => { select.replaceChildren(...values.map((v) => Object.assign(document.createElement('option'), { value: v, textContent: t(`${prefix}.${v}`) }))); select.value = value; };
function fillPrefs() {
  options($('pKeys'), 'ky', ['pc', 'phone'], prefs.keys ?? 'pc');
  const can = layoutsFor(pcLangs);
  $('pSize').parentElement.hidden = prefs.keys === 'phone';
  $('pLayout').parentElement.hidden = prefs.keys === 'phone' || can.length < 2; // nothing to choose
  options($('pLayout'), 'ly', can, myLayout());
  options($('pSize'), 'sz', ['compact', 'tkl', '101', 'full'], prefs.size ?? 'full');
}
async function myDevices() {
  const list = await fetch('/devices').then((r) => r.json()).catch(() => []);
  $('mineCount').textContent = list.length;
  $('mine').replaceChildren(...(list.length ? list.map((s) => {
    const li = document.createElement('li'), name = document.createElement('div'), b = document.createElement('button');
    name.textContent = `${s.device} · ${s.from} · ${new Date(s.born).toLocaleTimeString(document.documentElement.lang, { hour: '2-digit', minute: '2-digit' })}`;
    b.type = 'button';
    b.textContent = t('kick');
    b.addEventListener('click', async () => { b.disabled = true; await post('/devices/end', { id: s.id }).catch(() => {}); myDevices(); });
    li.append(name, b);
    return li;
  }) : [Object.assign(document.createElement('li'), { textContent: t('v.mine.none') })]));
}
function openPrefs() { keyboard.reset(); fillPrefs(); setSpeed(level); myDevices(); $('prefs').hidden = false; }
$('more').addEventListener('click', () => { $('more').blur(); openPrefs(); });
$('wide').addEventListener('click', () => { $('prefs').hidden = true; wide(); });
$('screens').addEventListener('click', () => { $('prefs').hidden = true; started = false; say('s'); });
for (const id of ['exit', 'stopOut']) $(id).addEventListener('click', lobby);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('prefs').hidden) { e.stopImmediatePropagation(); $('prefs').hidden = true; } }, true);
$('prefsDone').addEventListener('click', () => { $('prefs').hidden = true; });
$('prefs').addEventListener('click', (e) => { if (e.target === $('prefs')) $('prefs').hidden = true; });
choices($('pLang'), async (l) => { await keepPref({ lang: l }); location.reload(); });
for (const [id, name] of [['pKeys', 'keys'], ['pLayout', 'layout'], ['pSize', 'size']]) $(id).addEventListener('change', () => { keyboard.reset(); keepPref({ [name]: $(id).value }); fillPrefs(); $('kbd').classList.remove('second'); if (folded) foldKeys(false); look(); pageName(); layout(); });
$('pSpeed').addEventListener('input', () => setSpeed(Number($('pSpeed').value)));
$('admin').hidden = me.role !== 'root';
$('pTouch').hidden = withMouse || watching;

// --- pointer and mouse buttons ---
const clampX = (v) => Math.max(0, Math.min(size().w - 1, v)), clampY = (v) => Math.max(0, Math.min(size().h - 1, v));
let moving = false;
let nudged = 0; // until when a finger on the picture is moving the pointer
function run() {
  if (moving) return;
  moving = true;
  let last = performance.now();
  const frame = () => {
    const now = performance.now(), dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    const before = view.x + view.y;
    camera(1 - Math.exp(-dt / 0.09));
    if (nudged > now || Math.abs(view.x + view.y - before) > 0.3) requestAnimationFrame(frame);
    else moving = false;
  };
  requestAnimationFrame(frame);
}

// Buttons go down and up with the thumb: hold one and slide on the picture to drag.
const held = new Set();
function button(b, on) {
  if (on === held.has(b)) return;
  // Clamped: the PC's own mouse may be on another monitor.
  if (on) { say(`a ${Math.round(clampX(cursor.x))} ${Math.round(clampY(cursor.y))}`); held.add(b); } else held.delete(b);
  say(`${on ? 'd' : 'u'} ${b}`);
  if (!on) keyboard.spend(); // Ctrl tapped, then a click: Ctrl comes up again
}
function hold(id, on, off) {
  const b = $(id);
  b.addEventListener('pointerdown', (e) => { e.preventDefault(); b.setPointerCapture(e.pointerId); b.classList.add('on'); navigator.vibrate?.(8); on(); });
  for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(t, () => { b.classList.remove('on'); off(); });
}
hold('left', () => button(0, true), () => button(0, false));
hold('right', () => button(2, true), () => button(2, false));
// The wheel turns with the finger, like the real one.
const wheel = $('wheel');
let roll = null, turned = 0;
wheel.addEventListener('pointerdown', (e) => { e.preventDefault(); wheel.setPointerCapture(e.pointerId); wheel.classList.add('on'); roll = { y: e.clientY, left: 0 }; });
wheel.addEventListener('pointermove', (e) => {
  if (!roll) return;
  roll.left += (roll.y - e.clientY) * 5;
  turned += e.clientY - roll.y;
  roll.y = e.clientY;
  wheel.style.setProperty('--turn', `${turned}px`);
  const amount = Math.trunc(Math.max(-1200, Math.min(1200, roll.left)));
  if (Math.abs(amount) < 15) return;
  say(`w 1 ${amount}`);
  roll.left -= amount;
});
for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) wheel.addEventListener(t, () => { if (roll) keyboard.spend(); roll = null; wheel.classList.remove('on'); });
function toggleFn() {
  const on = $('combo').hidden;
  $('combo').hidden = !on;
  for (const id of ['fn', 'mfn']) $(id).setAttribute('aria-pressed', on);
  $('bar').classList.toggle('open', on); // floats over the picture: nothing else moves
}
$('fn').addEventListener('click', toggleFn);
const pageName = () => { const size = prefs.size ?? 'full'; $('page').textContent = $('kbd').classList.contains('second') ? (ownKeys() ? 'Ctrl' : 'ABC') : ownKeys() ? 'F1–F12' : size === 'compact' ? 'F1–F12' : size === 'tkl' ? '↑ ↓ ← →' : '123 ↑↓'; };
pageName();
$('page').addEventListener('click', () => { $('kbd').classList.toggle('second'); pageName(); keyboard.reset(); });
let folded = false;
for (const b of document.querySelectorAll('.bare')) b.title = b.textContent; // buttons are pictures: the name is for whoever points at one
// The first time, a short moving tour on the real screen. Again from the settings.
const seen = withMouse ? 'seenMouse' : 'seenTouch';
let closeTour = null;
async function guide() {
  if ($('tour') || watching || term) return;
  const { tour } = await import('/tour');
  keyboard.reset();
  $('typed').blur();
  if (!$('combo').hidden) toggleFn();
  if (folded) foldKeys(false);
  if (!$('stop').hidden) return; // the connection went in the meantime
  closeTour = tour({ touch: !withMouse, done: () => { if (!prefs[seen]) keepPref({ [seen]: true }); } });
}
$('help').hidden = watching;
$('help').addEventListener('click', () => { $('prefs').hidden = true; guide(); });
function foldKeys(on) { folded = on; $('fold').setAttribute('aria-pressed', !on); $('page').disabled = on; keyboard.reset(); layout(); }
$('fold').addEventListener('click', () => {
  if (!ownKeys()) return foldKeys(!folded);
  if (document.activeElement === $('typed')) return $('typed').blur();
  document.body.classList.add('typing'); // shown first: a hidden field cannot be written in
  $('typed').focus();
});
function release() { keyboard.reset(); held.clear(); down.clear(); pressed.clear(); roll = null; }

// --- a real mouse and keyboard, when this page is open on another PC ---
const pressed = new Set(), down = new Set();
let sentAt = 0, later = 0;
function mouse(e) {
  clearTimeout(later);
  cursor = toPc(e.clientX, e.clientY);
  steering = performance.now() + 1200;
  draw();
  const wait = sentAt + 16 - performance.now();
  const go = () => { sentAt = performance.now(); point(cursor); };
  if (wait > 0 && e.type === 'pointermove') later = setTimeout(go, wait); else go();
}
// Pointer events report only the first and last button of a chord, so buttons come from mouse events.
stage.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse' && !e.target.closest('#mons')) mouse(e); });
stage.addEventListener('mousedown', (e) => {
  if (!withMouse || e.target.closest('#stop, #term, #mons') || ![0, 2].includes(e.button)) return;
  e.preventDefault();
  document.activeElement?.blur();
  mouse(e);
  pressed.add(e.button);
  say(`d ${e.button}`);
});
window.addEventListener('mouseup', (e) => { if (pressed.delete(e.button)) { mouse(e); say(`u ${e.button}`); } });
let rolled = { x: 0, y: 0 };
stage.addEventListener('wheel', (e) => {
  e.preventDefault();
  const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
  rolled.x += e.deltaX * unit;
  rolled.y -= e.deltaY * unit;
  for (const [axis, vertical] of [['y', 1], ['x', 0]]) {
    const amount = Math.max(-1200, Math.min(1200, Math.trunc(rolled[axis])));
    if (Math.abs(amount) >= 20) { say(`w ${vertical} ${amount}`); rolled[axis] = 0; }
  }
}, { passive: false });

const SCAN = { Escape: 1, Minus: 12, Equal: 13, Backspace: 14, Tab: 15, BracketLeft: 26, BracketRight: 27, Enter: 28, ControlLeft: 29, Semicolon: 39, Quote: 40, Backquote: 41, ShiftLeft: 42, Backslash: 43, Comma: 51, Period: 52, Slash: 53, ShiftRight: 54, NumpadMultiply: 55, AltLeft: 56, Space: 57, CapsLock: 58, F11: 87, F12: 88, NumLock: 0x45, ScrollLock: 0x46, Numpad7: 71, Numpad8: 72, Numpad9: 73, NumpadSubtract: 74, Numpad4: 75, Numpad5: 76, Numpad6: 77, NumpadAdd: 78, Numpad1: 79, Numpad2: 80, Numpad3: 81, Numpad0: 82, NumpadDecimal: 83, IntlBackslash: 86, KanaMode: 0x70, IntlRo: 0x73, Convert: 0x79, NonConvert: 0x7b, IntlYen: 0x7d,
  NumpadEnter: 0xe01c, ControlRight: 0xe01d, Lang2: 0xe01d, NumpadDivide: 0xe035, AltRight: 0xe038, Lang1: 0xe038, Home: 0xe047, ArrowUp: 0xe048, PageUp: 0xe049, ArrowLeft: 0xe04b, ArrowRight: 0xe04d, End: 0xe04f, ArrowDown: 0xe050, PageDown: 0xe051, Insert: 0xe052, Delete: 0xe053, MetaLeft: 0xe05b, MetaRight: 0xe05c, ContextMenu: 0xe05d };
[...'1234567890'].forEach((c, i) => { SCAN[`Digit${c}`] = 2 + i; });
[['QWERTYUIOP', 16], ['ASDFGHJKL', 30], ['ZXCVBNM', 44]].forEach(([row, from]) => [...row].forEach((c, i) => { SCAN[`Key${c}`] = from + i; }));
for (let i = 1; i <= 10; i++) SCAN[`F${i}`] = 58 + i;
window.addEventListener('keydown', (e) => {
  const code = SCAN[e.code];
  if (!code || !inside || ['INPUT', 'SELECT'].includes(document.activeElement?.tagName) || !$('stop').hidden || !$('prefs').hidden || !$('share').hidden || !$('talk').hidden || $('tour') || term) return;
  if (share.key(e)) return; // what was copied here comes along
  e.preventDefault();
  down.add(code);
  say(`kd ${code}`);
});
window.addEventListener('keyup', (e) => {
  const code = SCAN[e.code];
  if (!down.delete(code)) return;
  e.preventDefault();
  say(`ku ${code}`);
  if (e.key === 'Meta') for (const c of [...down]) { down.delete(c); say(`ku ${c}`); } // a Mac never reports keys let go while Command is down
});
// Leaving the window must not leave a key or button stuck on the PC.
window.addEventListener('blur', () => {
  for (const code of down) say(`ku ${code}`);
  for (const b of pressed) say(`u ${b}`);
  down.clear();
  pressed.clear();
});
async function wide() {
  if (document.fullscreenElement) return document.exitFullscreen();
  try { await document.documentElement.requestFullscreen(); await navigator.keyboard?.lock?.(); } catch { note(t('v.noWide')); }
  document.activeElement?.blur();
}
if (withMouse) document.body.classList.add('mouse');
if (withMouse && !watching) $('setup').before($('mons')); // in the bar, so nothing on the PC lies under it
if (watching) document.body.classList.add('watching');

// --- shortcuts: saved buttons, or Ctrl/Alt/Shift/Win plus a key ---
let saved = me.shortcuts ?? [];
let erasing = null, making = null; // erasing: the list as it will be once saved
const mods = new Set();
const NAMES = { 29: 'Ctrl', 56: 'Alt', 42: 'Shift', 57435: 'Win' };
/** A picture with its name below; one this person made shows its first letters instead. */
function tile(b, icon, label) {
  const face = document.createElement('small');
  if (icon) face.dataset.icon = icon; else face.textContent = [...label].slice(0, 2).join('');
  b.replaceChildren(face, Object.assign(document.createElement('span'), { textContent: label }));
}
function button2(label, onTap, parent, icon, under) {
  const b = document.createElement('button');
  b.type = 'button';
  if (under === undefined) b.textContent = label;
  else { tile(b, icon, label); b.title = under; } // the keys themselves: for whoever points at it
  b.addEventListener('click', () => { b.blur(); navigator.vibrate?.(8); onTap(); });
  parent.append(b);
}
// Ready-made ones are named in this person's language. On a Mac the everyday ones use Command (the Win key) instead of Ctrl or Alt.
const onMac = (item) => me.system === 'mac' && ['save', 'copy', 'paste', 'undo', 'command', 'file', 'window'].includes(item.id);
const nameOf = (item) => (item.id ? t(`sc.${item.id}`) : item.name);
const ICONS = { copy: 'copy', paste: 'paste', undo: 'undo', save: 'save', window: 'window', desktop: 'desktop', stop: 'stop', kill: 'kill', mode: 'mode', rewind: 'undo', detail: 'detail', continue: 'say', compact: 'small', paneLeft: 'back', paneRight: 'on', tabLeft: 'back', tabRight: 'on', split: 'split', terminal: 'terminal', command: 'find', file: 'find' };
/** The keys a shortcut presses, as written on the keyboard. */
function keysOf(item) {
  if (item.text || !item.seq) return item.id === 'compact' ? item.text : '';
  const mac = me.system === 'mac', names = mac ? { ...NAMES, 56: 'Option', 57435: 'Cmd' } : NAMES;
  const one = (c) => names[onMac(item) && (c === 29 || c === 56) ? 57435 : c] ?? LETTERS.find(([, code]) => code === c)?.[0] ?? '?';
  const said = [...new Set(item.seq.map((keys) => keys.map(one).join(' + ')))].join(', ') + (item.seq.length > 1 && new Set(item.seq.map(String)).size === 1 ? ` ×${item.seq.length}` : '');
  return said.replaceAll(' ', '') === item.name?.replaceAll(' ', '') ? '' : said;
}
async function play(item) {
  if (onMac(item)) item = { seq: item.seq.map((keys) => keys.map((c) => (c === 29 || c === 56 ? 57435 : c))) };
  if (item.id === 'continue') item = { text: t('sc.continue'), enter: true };
  if (item.text) { type(item.text); if (item.enter) press(0x1c); return; }
  keyboard.reset();
  for (const keys of item.seq) { press(...keys); await new Promise((ok) => setTimeout(ok, 60)); }
}
async function keep(next) {
  const res = await post('/prefs', { shortcuts: next }).catch(() => null);
  if (!res?.ok) { note(t('v.saveFail')); return false; }
  saved = next;
  list();
  return true;
}
function list() {
  const add = $('add'), edit = $('edit'); // kept: they are taken out with the rest just below
  $('list').replaceChildren();
  $('list').classList.toggle('erasing', !!erasing);
  for (const item of erasing ?? saved) button2(nameOf(item), () => { if (!erasing) return play(item); erasing = erasing.filter((x) => x !== item); list(); }, $('list'), erasing ? 'close' : ICONS[item.id], keysOf(item));
  edit.setAttribute('aria-pressed', !!erasing);
  tile(edit, erasing ? 'ok' : 'trash', t(erasing ? 'save' : 's.erase'));
  tile(add, erasing ? 'back' : 'plus', t(erasing ? 's.cancel' : 's.add'));
  $('list').append(add, edit);
}
const LETTERS = [...'1234567890'].map((c) => [c, SCAN[`Digit${c}`]]).concat([...'QWERTYUIOPASDFGHJKLZXCVBNM'].map((c) => [c, SCAN[`Key${c}`]]),
  [['`', 41], ['-', 12], ['=', 13], ['[', 26], [']', 27], ['\\', 43], [';', 39], ["'", 40], [',', 51], ['.', 52], ['/', 53]],
  [['Enter', 28], ['Tab', 15], ['Esc', 1], ['Space', 57], ['⌫', 14], ['Del', 0xe053], ['↑', 0xe048], ['↓', 0xe050], ['←', 0xe04b], ['→', 0xe04d], ['PgUp', 0xe049], ['PgDn', 0xe051], ['Home', 0xe047], ['End', 0xe04f]],
  Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, SCAN[`F${i + 1}`]]));
for (const [label, code] of LETTERS) button2(label, () => {
  const keys = [...mods, code];
  const text = [...[...mods].map((m) => NAMES[m]), label].join(' + ');
  if (making) { making.seq = [keys]; $('chosen').textContent = text; if (!$('name').value) $('name').value = text.replaceAll(' ', '').slice(0, 20); return; }
  press(...keys);
  note(text, 900);
  mods.clear();
  panel();
}, $('letters'));
function panel() {
  for (const b of $('mods').children) b.setAttribute('aria-pressed', mods.has(Number(b.dataset.code)));
  $('make').hidden = !making;
  $('letters').hidden = !making && !mods.size;
  $('list').hidden = !$('letters').hidden;
  $('tools').hidden = !!making || !!mods.size;
  $('mods').hidden = !withMouse && !making; // the keyboard below has its own Ctrl, Alt, Shift and Win
  if (!withMouse) $('menu').hidden = !!making;
}
for (const b of $('mods').children) b.addEventListener('click', () => {
  const code = Number(b.dataset.code);
  if (!mods.delete(code)) mods.add(code);
  panel();
});
$('add').addEventListener('click', () => {
  if (erasing) { erasing = null; return list(); }
  making = { seq: null };
  $('name').value = $('words').value = '';
  $('chosen').textContent = t('s.pick');
  list();
  panel();
});
const doneMaking = () => { document.activeElement?.blur(); making = null; mods.clear(); panel(); layout(); };
$('cancel').addEventListener('click', doneMaking);
$('make').addEventListener('submit', async (e) => {
  e.preventDefault();
  const words = $('words').value, name = ($('name').value.trim() || words.trim()).slice(0, 20);
  if (!name || (!words && !making.seq)) return note(t('s.need'));
  if (!await keep([{ name, ...(words ? { text: words, enter: true } : { seq: making.seq }) }, ...saved])) return;
  document.activeElement?.blur();
  doneMaking();
});
$('edit').addEventListener('click', async () => {
  if (!erasing) { erasing = [...saved]; return list(); }
  const next = erasing;
  if (next.length !== saved.length && !await keep(next)) return;
  erasing = null;
  list();
});
list();
panel();

// --- fingers on the picture: one finger slides the pointer, two zoom and look around. Nothing clicks here ---
const touches = new Map();
let gesture = null;
const middle = () => { const [a, b] = [...touches.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
stage.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse' || e.target.closest('#stop, #term, #mons')) return;
  e.preventDefault();
  stage.setPointerCapture(e.pointerId);
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (touches.size > 1) { nudged = 0; gesture = { kind: 'zoom', ...middle() }; return; }
  gesture = { kind: 'slide', x: e.clientX, y: e.clientY };
});
stage.addEventListener('pointermove', (e) => {
  if (!touches.has(e.pointerId) || !gesture) return;
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (gesture.kind === 'zoom' && touches.size > 1) {
    const now = middle(), r = stage.getBoundingClientRect();
    const s = Math.min(3, Math.max(fit(), view.s * (now.d / gesture.d)));
    view.x = now.x - r.left - ((gesture.x - r.left - view.x) / view.s) * s;
    view.y = now.y - r.top - ((gesture.y - r.top - view.y) / view.s) * s;
    view.s = s;
    zoomed = true;
    Object.assign(gesture, now);
    return draw();
  }
  const dx = e.clientX - gesture.x, dy = e.clientY - gesture.y, far = Math.hypot(dx, dy);
  if (gesture.kind !== 'slide') return;
  const gain = Math.min(1.7, 0.75 + far * 0.03) * (level / 5) / view.s; // a slow finger is exact, a flick goes far
  const x = cursor.x + dx * gain, y = cursor.y + dy * gain;
  if (!cross(x, y, far)) { cursor = { x: clampX(x), y: clampY(y) }; point(cursor); }
  nudged = performance.now() + 100;
  run();
  gesture.x = e.clientX;
  gesture.y = e.clientY;
});
for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) stage.addEventListener(t, (e) => {
  if (!touches.delete(e.pointerId) || !gesture) return;
  gesture = touches.size ? { kind: 'done' } : null;
});
document.addEventListener('contextmenu', (e) => e.preventDefault());

// --- phone behaviour ---
function layout() {
  const v = window.visualViewport;
  $('app').style.height = `${v ? Math.round(v.height * v.scale) : innerHeight}px`; // should Safari zoom the page, its own height shrinks
  // Only naming a new shortcut still calls the phone's own keyboard; it needs the room.
  const own = ['name', 'words'].includes(document.activeElement?.id) && !withMouse;
  const typingNow = document.activeElement === $('typed');
  document.body.classList.toggle('typing', typingNow);
  $('typed').hidden = !ownKeys();
  if (ownKeys()) $('fold').setAttribute('aria-pressed', typingNow);
  $('deck').hidden = own || watching;
  $('kbd').hidden = own || folded || watching;
  $('combo').style.bottom = withMouse || !floats() ? '' : `${$('bar').getBoundingClientRect().bottom - $('deck').getBoundingClientRect().top}px`;
  window.scrollTo(0, 0);
  if (started && !zoomed && !withMouse && !typingNow) view.s = filling(); // while writing the picture keeps its size, or nobody could read it
  if (started) camera();
  term?.resize();
}
window.visualViewport?.addEventListener('resize', layout);
window.addEventListener('resize', layout);
// Turned: fingers that were down may never be reported as lifted, and a zoom made for the other way no longer fits.
// Safari tells the new size late, so it is asked again a few times.
const upright = matchMedia('(orientation: portrait)');
upright.addEventListener('change', () => {
  if (withMouse) return;
  for (const b of [...held]) button(b, false);
  release();
  touches.clear();
  gesture = null;
  for (const el of document.querySelectorAll('#deck .on')) el.classList.remove('on');
  if (!['name', 'words', 'typed'].includes(document.activeElement?.id)) zoomed = false; // the phone's own keyboard also changes the shape
  layout();
  for (const ms of [120, 400, 900]) setTimeout(layout, ms);
});
for (const id of ['name', 'words']) for (const t of ['focus', 'blur']) $(id).addEventListener(t, () => setTimeout(layout, 60));
// The page itself never zooms, scrolls or bounces; only the button lists scroll. Safari needs each of these.
document.addEventListener('touchmove', (e) => { if (e.touches.length > 1 || !e.target.closest('#menu, #list, #letters, #prefs, #share, #talk, #term, input, textarea')) e.preventDefault(); }, { passive: false });
for (const t of ['gesturestart', 'gesturechange', 'dblclick']) document.addEventListener(t, (e) => e.preventDefault(), { passive: false });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { for (const b of [...held]) button(b, false); return keyboard.reset(); } // nothing stays pressed on the PC
  heard = performance.now() - 11_000; // ask for a sign of life soon
  if (asleep) { asleep = false; tries = 0; connect(); }
});
/** The waiting room: signed in, but not connected to the PC's screen. Coming back takes one press. */
function lobby() {
  $('lobbyGo').hidden = home;
  $('lobbyHere').hidden = !home;
  try { if (home) sessionStorage.setItem('home', '1'); } catch { /* private mode */ }
  inside = false;
  keepInside(false);
  asleep = false;
  closeTour?.();
  share.stop();
  talk?.close();
  for (const b of [...held]) button(b, false);
  release();
  const old = ws;
  ws = null; // first, so its end is not taken for a lost connection
  old?.close();
  stay.hide();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  for (const id of ['prefs', 'note', 'stop']) $(id).hidden = true;
  $('app').hidden = true;
  $('lobby').hidden = false;
  barColor();
  history.replaceState(null, '', '/');
}
function enter() {
  inside = true;
  keepInside(true);
  tries = 0;
  $('lobby').hidden = true;
  $('app').hidden = false;
  barColor();
  history.replaceState(null, '', '/#go'); // loaded again, it comes back to the screen
  layout();
  connect();
}
async function leave() {
  await fetch('/logout', { method: 'POST' }).catch(() => {});
  location.replace('/');
}
$('again').addEventListener('click', () => { tries = 0; connect(); });
$('solo').addEventListener('click', () => location.assign('/solo'));
$('lobbyAdmin').hidden = me.role !== 'root';
$('lobbyGo').addEventListener('click', enter);
$('lobbyOut').addEventListener('click', () => { $('lobbyOut').disabled = true; leave(); });
// Closed or gone back from: the list on the PC says so at once. Asking again a little later undoes it when this was only a reload.
window.addEventListener('pagehide', () => { const old = ws; ws = null; old?.close(); navigator.sendBeacon?.('/left', ''); });
const stillHere = () => setTimeout(() => fetch('/me').catch(() => {}), 1500);
window.addEventListener('pageshow', stillHere);
window.addEventListener('pageshow', (e) => { if (e.persisted && inside) { tries = 0; connect(); } }); // taken out of the browser's memory: its connection is long gone
for (const ms of withMouse && me.system === 'windows' ? [120, 350] : []) { // a screen showing itself never ends, so there it is not offered
  const word = mark();
  await new Promise((r) => setTimeout(r, ms));
  home = !!(await post('/here', { word }).then((r) => r.json()).catch(() => null))?.here;
  if (home) break;
}
if (!home && (location.hash === '#go' || wasInside())) enter(); else lobby(); // asked for the screen itself, as from the management page
