// Draws the PC on a canvas and turns touches into mouse and keyboard input.
import { Backend, credentialsCallback, displayControl, init } from '/engine';
import { speak, t } from '/i18n';
import { createStay } from '/idle';
import { addKeys } from '/keys';

const IDLE_MS = 15 * 60_000;
const $ = (id) => document.getElementById(id);
const { DeviceEvent: Ev, InputTransaction, SessionBuilder, DesktopSize } = Backend;
const stage = $('stage');
let canvas = $('screen');
let session = null;
let login = null; // kept in this page's memory only, to reconnect after the phone sleeps
let lastTouch = Date.now();
let dragMode = false;
let view = { x: 0, y: 0, s: 1 };
let lastPoint = { x: 0, y: 0 };
const ready = init('WARN');

const me = await fetch('/me').then((r) => (r.ok ? r.json() : null)).catch(() => null);
if (!me) location.replace('/');
await speak(me?.prefs.lang);
$('user').value = me?.systemUser ?? '';
const stay = createStay(() => fetch('/active', { method: 'POST' }).catch(() => {}));

function note(message, ms = 1800) {
  $('note').textContent = message;
  $('note').hidden = false;
  clearTimeout(note.timer);
  if (ms) note.timer = setTimeout(() => { $('note').hidden = true; }, ms);
}

// --- view: fit, zoom, pan ---
const fit = () => Math.min(stage.clientWidth / canvas.width, stage.clientHeight / canvas.height);
function draw() {
  view.s = Math.min(4, Math.max(fit(), view.s));
  const place = (at, size, room) => (size <= room ? (room - size) / 2 : Math.min(0, Math.max(room - size, at)));
  view.x = place(view.x, canvas.width * view.s, stage.clientWidth);
  view.y = place(view.y, canvas.height * view.s, stage.clientHeight);
  canvas.style.transform = `translate(${view.x}px,${view.y}px) scale(${view.s})`;
}
function toRemote(x, y) {
  const r = stage.getBoundingClientRect();
  const clamp = (v, max) => Math.max(0, Math.min(max - 1, Math.round(v)));
  return { x: clamp((x - r.left - view.x) / view.s, canvas.width), y: clamp((y - r.top - view.y) / view.s, canvas.height) };
}
function wantedSize() {
  const even = (v) => Math.max(640, Math.min(2560, Math.round(v))) & ~1;
  return [even(stage.clientWidth * 2), even(stage.clientHeight * 2)];
}

// --- input ---
function input(...events) {
  if (!session) return;
  const t = new InputTransaction();
  for (const e of events) t.addEvent(e);
  try { session.applyInputs(t); } catch { /* the session is ending; run() reports it */ }
}
const move = (p) => { lastPoint = p; return Ev.mouseMove(p.x, p.y); };
const click = (p, button = 0) => input(move(p), Ev.mouseButtonPressed(button), Ev.mouseButtonReleased(button));
const press = (...codes) => input(...codes.map((c) => Ev.keyPressed(c)), ...codes.toReversed().map((c) => Ev.keyReleased(c)));
async function type(text) {
  const chars = [...text];
  for (let i = 0; i < chars.length; i += 20) {
    input(...chars.slice(i, i + 20).flatMap((c) => [Ev.unicodePressed(c), Ev.unicodeReleased(c)]));
    await new Promise((ok) => setTimeout(ok, 15));
  }
}

const touches = new Map();
let gesture = null;
stage.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  stage.setPointerCapture(e.pointerId);
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (touches.size === 1) {
    const p = toRemote(e.clientX, e.clientY);
    gesture = { kind: 'tap', x: e.clientX, y: e.clientY, p };
    gesture.hold = setTimeout(() => {
      if (gesture?.kind !== 'tap') return;
      gesture.kind = 'done';
      navigator.vibrate?.(20);
      click(p, 2);
    }, 550);
  } else {
    clearTimeout(gesture?.hold);
    if (gesture?.kind === 'drag') input(Ev.mouseButtonReleased(0));
    gesture = { kind: 'pinch', ...pinch() };
  }
});
function pinch() {
  const [a, b] = [...touches.values()];
  return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}
stage.addEventListener('pointermove', (e) => {
  if (!touches.has(e.pointerId) || !gesture) return;
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (gesture.kind === 'pinch' && touches.size >= 2) {
    const now = pinch();
    const r = stage.getBoundingClientRect();
    const s = Math.min(4, Math.max(fit(), view.s * (now.d / gesture.d)));
    view.x = now.x - r.left - ((gesture.x - r.left - view.x) / view.s) * s;
    view.y = now.y - r.top - ((gesture.y - r.top - view.y) / view.s) * s;
    view.s = s;
    Object.assign(gesture, now);
    return draw();
  }
  const dx = e.clientX - gesture.x;
  const dy = e.clientY - gesture.y;
  if (gesture.kind === 'tap' && Math.hypot(dx, dy) > 10) {
    clearTimeout(gesture.hold);
    gesture.kind = dragMode ? 'drag' : 'scroll';
    input(move(gesture.p), ...(dragMode ? [Ev.mouseButtonPressed(0)] : []));
  }
  if (gesture.kind === 'drag') input(move(toRemote(e.clientX, e.clientY)));
  if (gesture.kind === 'scroll' && Math.hypot(dx, dy) >= 6) {
    const vertical = Math.abs(dy) >= Math.abs(dx);
    const amount = Math.max(-240, Math.min(240, Math.round((vertical ? dy : -dx) * 3)));
    input(Ev.wheelRotations(vertical, amount, 0));
    gesture.x = e.clientX;
    gesture.y = e.clientY;
  }
});
function lift(e) {
  if (!touches.delete(e.pointerId) || !gesture) return;
  clearTimeout(gesture.hold);
  if (gesture.kind === 'tap' && e.type === 'pointerup') click(gesture.p);
  if (gesture.kind === 'drag') input(Ev.mouseButtonReleased(0));
  gesture = touches.size ? { kind: 'done' } : null;
}
stage.addEventListener('pointerup', lift);
stage.addEventListener('pointercancel', lift);
stage.addEventListener('contextmenu', (e) => e.preventDefault());

addKeys($('keys'), press, [
  [t('d.drag'), (b) => { dragMode = !dragMode; b.setAttribute('aria-pressed', dragMode); note(t(dragMode ? 'd.drag.on' : 'd.drag.off')); }],
], [[t('b.exit'), () => leave()]]);
async function sendText(enter) {
  const value = $('text').value;
  $('text').value = '';
  await type(value);
  if (enter) press(0x1c);
}
$('typing').addEventListener('submit', (e) => { e.preventDefault(); sendText(true); });
$('send').addEventListener('click', () => sendText(false));

// --- connection ---
async function connect() {
  await ready;
  $('enter').hidden = true;
  $('app').hidden = false;
  layout();
  note(t('v.connecting'), 0);
  // A fresh canvas each time: the engine keeps hold of the previous one's drawing context.
  const fresh = canvas.cloneNode();
  canvas.replaceWith(fresh);
  canvas = fresh;
  const [w, h] = wantedSize();
  const cut = login.user.indexOf('\\');
  const account = { username: login.user.slice(cut + 1), password: login.password, ...(cut > 0 && { domain: login.user.slice(0, cut) }) };
  const opened = await new SessionBuilder()
    .destination('127.0.0.1:3389').proxyAddress(`${location.origin.replace(/^http/, 'ws')}/rdp`).authToken('cookie')
    .username(account.username).password('').desktopSize(new DesktopSize(w, h)).renderCanvas(canvas)
    .setCursorStyleCallbackContext(null).setCursorStyleCallback(() => {})
    .canvasResizedCallback(() => { view.s = 0; draw(); })
    .extension(credentialsCallback(() => account)).extension(displayControl(true))
    .connect();
  const size = opened.desktopSize();
  canvas.width = size.width;
  canvas.height = size.height;
  session = opened;
  view.s = 0;
  draw();
  note(t('d.ready'), 4000);
  try { await opened.run(); } finally { session = null; }
}
function back(message = '') {
  $('app').hidden = true;
  $('enter').hidden = false;
  $('go').disabled = false;
  $('error').textContent = message;
}
async function start() {
  let wasOpen = false;
  try {
    await connect();
    wasOpen = true;
  } catch (e) {
    wasOpen = !$('note').hidden && $('note').textContent !== t('v.connecting');
    const kind = typeof e?.kind === 'function' ? e.kind() : 0;
    console.warn(typeof e?.backtrace === 'function' ? e.backtrace() : e);
    if (!wasOpen) login = null;
    return back(t(kind >= 1 && kind <= 6 ? `d.${kind}` : 'v.dropped'));
  }
  back(t('d.end'));
}
$('form').addEventListener('submit', (e) => {
  e.preventDefault();
  $('go').disabled = true;
  $('error').textContent = '';
  const password = $('password').value;
  $('password').value = '';
  login = { user: $('user').value.trim(), password };
  start();
});
async function leave() {
  login = null;
  try { session?.shutdown(); } catch { /* already closed */ }
  await fetch('/logout', { method: 'POST' }).catch(() => {});
  location.replace('/');
}
$('leave').addEventListener('click', leave);
$('share').addEventListener('click', () => location.replace('/#go'));

// --- phone behaviour ---
function layout() {
  const v = window.visualViewport;
  $('app').style.height = `${v ? v.height : innerHeight}px`;
  window.scrollTo(0, 0);
  if (!session) return;
  // Keep the last touched spot in sight when the keyboard takes half the screen.
  view.y = stage.clientHeight / 2 - lastPoint.y * view.s;
  draw();
}
window.visualViewport?.addEventListener('resize', layout);
let width = innerWidth;
window.addEventListener('resize', () => {
  layout();
  if (innerWidth === width) return;
  width = innerWidth;
  clearTimeout(layout.timer);
  layout.timer = setTimeout(() => { if (session) session.resize(...wantedSize()); }, 400);
});
let told = 0;
for (const type of ['pointerdown', 'keydown', 'input']) document.addEventListener(type, () => {
  lastTouch = Date.now();
  stay.hide();
  if (lastTouch - told < 60_000) return;
  told = lastTouch; // the gate signs out a screen nobody touches
  fetch('/active', { method: 'POST' }).catch(() => {});
}, true);
setInterval(() => { const quiet = Date.now() - lastTouch; if (quiet > IDLE_MS) leave(); else if (quiet > IDLE_MS - 60_000) stay.show(Math.ceil((IDLE_MS - quiet) / 1000)); }, 5000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (Date.now() - lastTouch > IDLE_MS) return leave();
  if (login && !session && !$('enter').hidden) start();
});
