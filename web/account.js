// The form that makes an account: name and password, then the authenticator. Used for the first setup and by root's page.
import { dress, sixDigits, t, told } from '/i18n';

const HTML = `<form class="one"><h1></h1><p class="about"></p>
<label for="user" data-t="user"></label><input id="user" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="64" required>
<label for="password" data-t="password"></label><div class="peek"><input id="password" type="password" autocomplete="new-password" maxlength="256" aria-describedby="hint" required><button type="button" class="bare" id="peek" data-icon="eye" aria-pressed="false" data-t="show"></button></div><p class="hint" id="hint"></p>
<label for="again" data-t="again"></label><input id="again" type="password" autocomplete="new-password" maxlength="256" aria-describedby="same" required><p class="hint" id="same"></p>
<fieldset id="rights"><legend data-t="rights"></legend><label><input type="radio" name="access" value="view" checked><span data-t="r.view"></span></label><label><input type="radio" name="access" value="control"><span data-t="r.control"></span></label></fieldset>
<details><summary data-t="more"></summary><label for="own" data-t="ownKey"></label><input id="own" autocomplete="off" spellcheck="false"></details>
<button class="main" data-t="next"></button><button type="button" class="back" id="stop1" data-t="cancel"></button></form>
<form class="two" hidden><h1 data-t="app.title"></h1><div id="newKey"><p data-t="app.about"></p><img class="qr" id="keyQr" data-alt="qr.app"><details><summary data-t="app.noScan"></summary><p class="hint" data-t="app.key"></p><code id="secret"></code></details></div>
<label for="code" data-t="code6"></label><input id="code" class="code" inputmode="numeric" maxlength="16" pattern="[0-9]{6}" autocomplete="off" required><button class="main" data-t="confirm"></button><button type="button" class="back" id="back" data-t="back"></button></form>
<div class="error" role="alert"></div>`;

/** kind: root (first), change, add or renew. Calls step(1 or 2) as it goes and done() at the end. */
export function openAccount(root, { kind, user = '', ask, step = () => {}, done, cancel }) {
  root.innerHTML = HTML; // fixed text from this file only
  dress(root);
  const $ = (id) => root.querySelector(`#${id}`), [one, two] = root.querySelectorAll('form'), error = root.querySelector('.error');
  const go = (n) => { error.textContent = ''; (n === 2 ? $('code') : one.querySelector('.main')).after(error); one.hidden = n !== 1; two.hidden = n !== 2; step(n); (n === 2 ? $('code') : $(kind === 'renew' ? 'password' : 'user')).focus(); };
  const send = async (action, body) => { const r = await ask(action, body).catch(() => ({ error: 'server' })); error.textContent = r.error ? told(r.error) : ''; if (r.error) error.scrollIntoView({ block: 'nearest' }); return r; };
  one.querySelector('h1').textContent = t(`ac.${kind}`);
  one.querySelector('.about').textContent = ['root', 'renew'].includes(kind) ? '' : t(`ac.${kind}.about`);
  $('user').value = user;
  $('user').readOnly = kind === 'renew';
  $('rights').hidden = kind !== 'add';
  $('stop1').hidden = !cancel;
  const hints = () => {
    const word = $('password').value, left = 10 - word.length, same = word === $('again').value;
    $('hint').textContent = !word ? t('pw.empty') : left > 0 ? t('pw.more', { n: left }) : t(word.length < 14 ? 'pw.ok' : 'pw.good');
    $('hint').classList.toggle('good', left <= 0);
    $('same').textContent = $('again').value ? t(same ? 'pw.same' : 'pw.differ') : '';
    $('same').classList.toggle('good', same);
  };
  for (const id of ['password', 'again']) $(id).addEventListener('input', hints);
  hints();
  $('peek').addEventListener('click', () => {
    const on = $('password').type === 'password';
    $('password').type = $('again').type = on ? 'text' : 'password';
    $('peek').textContent = t(on ? 'hide' : 'show');
    $('peek').setAttribute('aria-pressed', on);
  });
  one.addEventListener('submit', async (e) => {
    e.preventDefault();
    const r = await send('begin', { kind: kind === 'change' ? 'root' : kind, access: root.querySelector('#rights input:checked').value, user: $('user').value, password: $('password').value, again: $('again').value, secret: $('own').value });
    if (r.error) return;
    $('newKey').hidden = !r.qr;
    $('keyQr').src = r.qr ?? '';
    $('secret').textContent = r.secret ?? '';
    $('code').value = '';
    go(2);
  });
  let busy = false;
  const finish = async () => {
    if (busy) return;
    busy = true;
    const r = await send('confirm', { code: $('code').value.trim() });
    busy = false;
    if (r.error) { $('code').value = ''; $('code').focus(); return error.scrollIntoView({ block: 'nearest' }); }
    root.replaceChildren(); // nothing typed stays on the page
    done();
  };
  two.addEventListener('submit', (e) => { e.preventDefault(); finish(); });
  sixDigits($('code'));
  $('code').addEventListener('input', () => { if (/^\d{6}$/.test($('code').value)) finish(); });
  $('back').addEventListener('click', () => go(1));
  $('stop1').addEventListener('click', () => { root.replaceChildren(); cancel(); });
  go(1);
}
