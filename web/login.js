import { choices, lang, sixDigits, speak, t } from '/i18n';

const $ = (id) => document.getElementById(id);
const to = new URLSearchParams(location.search).get('to') === 'admin' || location.pathname === '/admin' ? '/admin' : '/';
let chosen = ''; // a language picked here becomes this person's own
await speak();
choices($('lang'), async (l) => { chosen = l; await speak(l); });
sixDigits($('code'));
$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('go').disabled = true;
  $('go').textContent = t('checking');
  $('error').textContent = '';
  const send = (path, body) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const res = await send('/login', { user: $('user').value.trim(), password: $('password').value, code: $('code').value.trim() });
    if (res.ok) {
      const mine = await fetch('/me').then((r) => r.json()).catch(() => ({}));
      if (chosen || !mine.prefs?.lang) await send('/prefs', { lang: lang() }).catch(() => {});
      return location.replace(mine.role === 'root' ? to : '/');
    }
    if (res.status === 403) return location.reload(); // blocked: the PC says so itself
    const reply = await res.json().catch(() => ({}));
    $('error').textContent = reply.error === 'locked' ? t('in.locked', { n: reply.minutes }) : reply.error === 'used' ? t('in.used') : reply.error === 'wrong' ? [t('in.wrong'), location.protocol === 'https:' && t('in.care')].filter(Boolean).join(' ') : t('in.later');
  } catch { $('error').textContent = t('in.noReach'); }
  $('code').value = '';
  $('go').disabled = false;
  $('go').textContent = t('login');
  $('code').focus();
});
$('go').disabled = false;
$('lost').hidden = location.protocol !== 'http:'; // only the PC itself can do this
$('peek').addEventListener('click', () => { const on = $('password').type === 'password'; $('password').type = on ? 'text' : 'password'; $('peek').dataset.t = on ? 'hide' : 'show'; $('peek').textContent = t($('peek').dataset.t); $('peek').setAttribute('aria-pressed', on); });
try { if (sessionStorage.getItem('why')) $('error').textContent = t('signedOut'); sessionStorage.removeItem('why'); sessionStorage.removeItem('inside'); } catch { /* private mode */ }
