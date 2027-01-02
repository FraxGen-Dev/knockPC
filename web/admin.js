// Root's page: who is signed in, who may sign in, what happened. Works on the phone too.
import { openAccount } from '/account';
import { choices, lang, speak, t, told } from '/i18n';
import { createStay } from '/idle';

const $ = (id) => document.getElementById(id);
const post = (path, body = {}) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const leave = () => location.replace('/?to=admin');
async function ask(action, body) {
  const res = await post(`/admin/${action}`, body);
  if (res.status === 404) { leave(); return new Promise(() => {}); } // signed out
  return res.json();
}
async function act(action, body) { const r = await ask(action, body).catch(() => ({ error: 'server' })); $('error').textContent = r.error ? told(r.error) : ''; await refresh(); return r; }
const me = await fetch('/me').then((r) => (r.ok ? r.json() : null)).catch(() => null);
if (!me) leave();
await speak(me?.prefs.lang);

try { $('toPc').hidden = location.protocol === 'http:' || !!sessionStorage.getItem('home'); } catch { /* private mode */ } // on the PC itself there is nothing to go and see
let state = { users: [], sessions: [] }, tab = 'devices', editing = false, lost = false;
async function refresh() {
  if (editing) return;
  try { state = await ask('status'); } catch { lost = true; $('error').textContent = t('v.noReach'); return; }
  if (lost) { lost = false; $('error').textContent = ''; }
  $('ready').hidden = false;
  devices();
  people(); blocked();
  if (tab === 'history') await history();
}
function openTab(name) {
  tab = name;
  for (const b of $('tabs').children) { if (b.dataset.tab === name) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); }
  for (const s of document.querySelectorAll('.tab')) s.hidden = s.id !== name;
  if (name === 'history') history();
}
const make = (tag, text, cls) => { const e = document.createElement(tag); if (text) e.textContent = text; if (cls) e.className = cls; return e; };
const button = (label, run) => { const b = make('button', label); b.type = 'button'; b.addEventListener('click', run); return b; };
/** A button that asks once more before it acts. */
function careful(label, sureLabel, run) {
  let sure = false;
  let timer = 0;
  const ask = (on) => { clearTimeout(timer); sure = on; b.textContent = on ? sureLabel : label; b.classList.toggle('danger', on); if (on) timer = setTimeout(() => ask(false), 4000); };
  const b = button(label, async () => {
    if (!sure) return ask(true);
    b.disabled = true;
    await run();
    b.disabled = false; // it did not work, or this row is gone by now
    ask(false);
  });
  return b;
}
const since = (at) => { const m = Math.floor((Date.now() - at) / 60_000); return m < 1 ? t('ago.now') : m < 60 ? t('ago.m', { n: m }) : m < 1440 ? t('ago.h', { n: Math.floor(m / 60) }) : t('ago.d', { n: Math.floor(m / 1440) }); };
const drawn = {};
const changed = (what, value) => { const text = JSON.stringify([lang(), value]); if (drawn[what] === text) return false; drawn[what] = text; return true; }; // rows are rebuilt only when needed, so a press is never lost
function row(title, about, ...buttons) {
  const li = make('li'), words = make('div');
  words.append(make('strong', title), make('span', about));
  li.append(words, ...buttons);
  return li;
}
function devices() {
  const list = state.sessions.toSorted((a, b) => !!a.left - !!b.left);
  $('count').textContent = list.filter((s) => !s.left).length;
  $('lockline').hidden = !state.lockedMinutes;
  $('lock').textContent = t(state.rootFree ? 'locked.others' : 'locked', { n: state.lockedMinutes });
  if (!changed('devices', [list, Math.floor(Date.now() / 60_000)])) return;
  $('kickall').replaceChildren(...(list.length > 2 ? [careful(t('kick.all'), t('kick.sure'), () => act('kick'))] : []));
  $('sessions').replaceChildren(...list.map((s) => { const li = row(`${s.user} · ${s.device}`, [s.self && t('de.this'), s.left ? t('de.left', { t: since(s.left) }) : t(s.watching ? 'de.watching' : 'de.idle'), t('de.since', { t: since(s.born) }), s.self && local(s.from) ? '' : place(s.from)].filter(Boolean).join(' · '), ...(s.self ? [] : [careful(t('kick'), t('kick.sure'), () => act('kick', { id: s.id }))])); li.classList.toggle('gone', !!s.left); return li; }));
}
function people() {
  if (!changed('users', state.users)) return;
  $('rule').hidden = state.users.length < 2;
  $('users').replaceChildren(...state.users.map((u) => {
    if (u.role === 'root') return row(u.user, t('pe.root'));
    const swap = (access) => act('access', { user: u.user, access });
    return row(u.user, t(`r.${u.access}`), u.access === 'view' ? careful(t('pe.allow'), t('pe.allow.sure'), () => swap('control')) : button(t('r.view'), () => swap('view')),
      button(t('ac.renew'), () => account('renew', u.user)), careful(t('pe.remove'), t('pe.remove.sure'), () => act('remove', { user: u.user })));
  }));
}
function blocked() {
  if (!changed('blocked', [state.blocked, Math.floor(Date.now() / 60_000)])) return;
  $('blocked').replaceChildren(...(state.blocked ?? []).map((b) => row(b.device, [b.from, since(b.t)].join(' · '), button(t('bl.free'), () => act('unblock', { from: b.from })))));
}
let filter = 'all';
const BAD = /^block|bad|lost|crash|folder\.open/, IN = /^(login\.ok|logout|view|solo\.(start|end)|kick)/;
const local = (from) => /^(127\.|::1$|::ffff:127\.)/.test(from ?? ''), place = (from) => (local(from) ? t('hi.here') : from);
/** Start and end of looking at the screen as one line; looks less than a minute apart, as after a reload, count as one. Newest first, as it came. */
function looks(rows) {
  const out = [], open = new Map();
  for (const x of rows.toReversed()) {
    const who = x.id ?? `${x.user} ${x.from}`, one = open.get(who);
    if (x.e === 'view.start') {
      if (one?.end && x.t - one.end < 60_000) { one.e = 'view.start'; delete one.end; } else { const look = { ...x }; open.set(who, look); out.push(look); }
    } else if (x.e === 'view.end' && one && !one.end) Object.assign(one, { e: 'view.done', end: x.t });
    else out.push(x);
  }
  // One without an end is going on, unless nobody is looking any more: KnockPC or the PC went off in the middle of it.
  for (const [who, x] of open) if (!x.end && state.sessions.some((s) => s.watching && (x.id ? s.id.startsWith(who) : s.user === x.user && s.from === x.from))) x.on = true;
  for (const x of out) if (x.e === 'view.start') x.e = x.on ? 'view.now' : 'view.done';
  return out.toReversed();
}
async function history() {
  const { events = [] } = await ask('history').catch(() => ({}));
  const rows = looks(events.filter((x) => filter === 'all' || (filter === 'bad' ? BAD : IN).test(x.e))).slice(0, 200);
  if (!changed('log', rows)) return;
  const day = new Intl.DateTimeFormat(lang(), { month: 'long', day: 'numeric', weekday: 'short' }), when = new Intl.DateTimeFormat(lang(), { hour: 'numeric', minute: '2-digit' });
  const long = (ms) => { const s = Math.max(1, Math.round(ms / 1000)), [n, unit] = s < 60 ? [s, 'second'] : s < 3600 ? [Math.round(s / 60), 'minute'] : [Math.round(s / 360) / 10, 'hour']; return new Intl.NumberFormat(lang(), { style: 'unit', unit, unitDisplay: 'short' }).format(n); };
  let last = '';
  $('log').replaceChildren(...(rows.length ? rows.flatMap((x) => {
    const li = make('li', '', BAD.test(x.e) ? 'bad' : ''), title = day.format(x.t), head = title === last ? [] : [make('li', title, 'day')];
    last = title;
    li.append(make('time', when.format(x.t)), make('span', x.e === 'old' ? x.text : [t(`ev.${x.e}`, x), x.end && long(x.end - x.t), x.user, x.device, place(x.from), x.text].filter(Boolean).join(' · ')));
    return [...head, li];
  }) : [make('li', t('hi.none'))]));
}
function account(kind, user) {
  editing = true;
  $('ready').hidden = true;
  $('account').hidden = false;
  const end = () => { editing = false; $('account').hidden = true; refresh(); };
  openAccount($('account'), { kind, user, ask, done: () => { if (kind === 'change') return leave(); end(); openTab('people'); }, cancel: end });
}
for (const b of $('tabs').children) b.addEventListener('click', () => openTab(b.dataset.tab));
for (const b of $('filter').children) b.addEventListener('click', () => { filter = b.dataset.f; for (const x of $('filter').children) x.setAttribute('aria-pressed', x === b); history(); });
$('unlock').addEventListener('click', () => act('unlock'));
$('add').addEventListener('click', () => account('add'));
$('change').addEventListener('click', () => account('change', me.user));
$('logout').addEventListener('click', async () => { await post('/logout').catch(() => {}); leave(); });
$('word').addEventListener('input', () => { $('doreset').disabled = $('word').value.trim() !== 'RESET'; });
$('reset').addEventListener('submit', async (e) => { e.preventDefault(); const r = await act('reset', { word: $('word').value.trim() }); if (!r.error) leave(); });
const IDLE = 15 * 60_000;
let touched = Date.now(), toldAt = Date.now();
const here = () => { toldAt = Date.now(); post('/active').catch(() => {}); };
const stay = createStay(here);
for (const type of ['pointerdown', 'keydown']) document.addEventListener(type, () => { touched = Date.now(); stay.hide(); if (touched - toldAt > 30_000) here(); }, true);
setInterval(() => { const left = IDLE - (Date.now() - touched); if (left < 60_000) stay.show(Math.max(1, Math.ceil(left / 1000))); }, 5000);
choices($('lang'), async (l) => { await speak(l); post('/prefs', { lang: l }).catch(() => {}); refresh(); });
// Closed or gone back from: the list on the PC says so at once. Asking again a little later undoes it when this was only a reload.
window.addEventListener('pagehide', () => navigator.sendBeacon?.('/left', ''));
const stillHere = () => setTimeout(() => fetch('/me').catch(() => {}), 1500);
window.addEventListener('pageshow', stillHere);
openTab('devices');
refresh();
setInterval(() => { if (!document.hidden) refresh(); }, 3000);
