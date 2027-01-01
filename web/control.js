// The page on the PC itself: first setup, then opening and closing the way in.
import { openAccount } from '/account';
import { choices, lang, speak, t, told } from '/i18n';

const $ = (id) => document.getElementById(id);
const key = location.hash.slice(1);
let state = {};
let step = 0; // 1 to 3 while setting up
const put = (id, text) => { if ($(id).textContent !== text) $(id).textContent = text; }; // unchanged text keeps a selection
async function ask(action, body = {}) {
  const res = await fetch(`/do/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Key': key }, body: JSON.stringify(body) });
  return res.json();
}
async function act(action, body) { const r = await ask(action, body).catch(() => ({ error: 'server' })); put('error', r.error ? told(r.error) : ''); await refresh(); return r; }
function hoursRow() {
  const made = [0, 1, 3, 6, 12, 24].map((n) => {
    const label = document.createElement('label'), input = Object.assign(document.createElement('input'), { type: 'radio', name: 'hours', value: n }), span = document.createElement('span');
    span.textContent = n ? t('hours', { n }) : t('always');
    label.append(input, span);
    return label;
  });
  $('hours').replaceChildren($('hours').querySelector('legend'), ...made);
}
async function refresh() {
  try { state = await ask('status'); } catch { put('error', t('off')); $('ready').hidden = true; return; }
  if (!state.root && !step) return setup();
  $('setup').hidden = !step;
  $('ready').hidden = !!step;
  if (step) return step === 3 && checkTool();
  const open = !!state.publicUrl, until = state.closesAt && new Date(state.closesAt).toLocaleString(lang(), { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  $('state').dataset.is = open ? (state.unreachable ? 'bad' : 'open') : state.opening ? 'opening' : 'closed';
  put('title', t(open ? 'ti.open' : state.opening ? 'ti.opening' : 'ti.closed'));
  document.title = `${$('title').textContent} · KnockPC`;
  put('about', [
    !open && !state.opening && state.problem && t(`tu.${state.problem.code}`),
    state.unreachable && t('ab.unreachable'),
    state.lockedMinutes && t('locked', { n: state.lockedMinutes }),
    open && state.watching && t('ab.watching', { n: state.watching }),
    open && until && t('ab.until', { t: until }),
  ].filter(Boolean).join(' '));
  const picked = document.querySelector(`#hours input[value="${state.hours}"]`);
  if (!picked.checked) picked.checked = true;
  $('qr').hidden = $('link').hidden = !open;
  $('empty').hidden = open;
  if (open && $('qr').src !== state.qr) $('qr').src = state.qr;
  put('address', state.publicUrl ?? '');
  $('manage').href = `${state.localUrl}/?to=admin`;
  const on = open || state.opening;
  $('toggle').setAttribute('aria-checked', on);
  $('toggle').title = t(open ? 'close' : state.opening ? 'cancel' : 'openOut');
  $('toggle').setAttribute('aria-label', $('toggle').title);
  $('empty').disabled = state.opening;
  put('empty', t(state.opening ? 'ti.opening' : 'openOut'));
}
function go(to) {
  step = to;
  $('step3').hidden = to !== 3;
  [...$('steps').children].forEach((li, i) => { li.className = i + 1 < to ? 'done' : i + 1 === to ? 'now' : ''; if (i + 1 === to) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current'); });
  $('setup').hidden = !to;
  $('ready').hidden = !!to;
  if (to === 3) checkTool();
}
function setup() {
  openAccount($('account'), { kind: 'root', ask, step: go, done: () => go(3) });
}
function checkTool() {
  $('cf').className = state.cloudflared ? 'ok' : 'wait';
  put('cf', t(state.cloudflared ? 'done.tool' : 'done.wait'));
  $('command').firstElementChild.textContent = state.install;
  $('install').hidden = state.cloudflared;
  $('finish').disabled = !state.cloudflared;
}
async function language(l) {
  try { localStorage.setItem('lang', l); } catch { /* private mode */ }
  await speak(l);
  $('lang').value = $('lang2').value = l;
  hoursRow();
  if (step === 1 || step === 2) setup();
  for (const id of ['manage', 'quit', 'copy']) $(id).title = t(id);
  refresh();
}
const copy = async (b, text) => {
  try { await navigator.clipboard.writeText(text); b.textContent = t('copied'); if (b.dataset.icon) b.dataset.icon = 'ok'; } catch { getSelection().selectAllChildren(b.previousElementSibling); b.textContent = 'Ctrl+C'; }
  setTimeout(() => { b.textContent = t('copy'); if (b.dataset.icon) b.dataset.icon = 'copy'; }, 1500);
};
let kept = '';
try { kept = localStorage.getItem('lang') ?? ''; } catch { /* private mode */ }
await speak(kept);
for (const id of ['lang', 'lang2']) choices($(id), language);
hoursRow();
for (const id of ['manage', 'quit', 'copy']) $(id).title = t(id);
$('later').addEventListener('click', () => { go(0); refresh(); });
$('finish').addEventListener('click', async () => { go(0); await act('open', { hours: state.hours }); });
$('copycmd').addEventListener('click', () => copy($('copycmd'), state.install));
$('copy').addEventListener('click', () => copy($('copy'), state.publicUrl));
for (const id of ['toggle', 'empty']) $(id).addEventListener('click', () => act(state.publicUrl || state.opening ? 'close' : 'open', { hours: state.hours }));
$('hours').addEventListener('change', (e) => act('hours', { hours: Number(e.target.value) }));
let sure = 0;
$('quit').addEventListener('click', async () => {
  // While open, one stray press must not cut off whoever is outside.
  if (state.publicUrl && performance.now() > sure) {
    sure = performance.now() + 4000;
    const ask = (on) => { put('quit', t(on ? 'quit.sure' : 'quit')); $('quit').classList.toggle('bare', !on); $('quit').classList.toggle('danger', on); };
    ask(true);
    setTimeout(() => ask(false), 4000);
    return;
  }
  await ask('quit');
  setTimeout(refresh, 800);
});
$('word').addEventListener('input', () => { $('doreset').disabled = $('word').value.trim() !== 'RESET'; });
$('reset').addEventListener('submit', async (e) => { e.preventDefault(); const word = $('word').value.trim(); $('word').value = ''; $('doreset').disabled = true; await act('reset', { word }); });
refresh();
setInterval(() => { if (step !== 1 && step !== 2) refresh(); }, 2000); // typing is never disturbed
