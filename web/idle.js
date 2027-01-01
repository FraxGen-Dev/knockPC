// "You will be signed out": a question nobody can miss, with the seconds counting down.
import { t } from '/i18n';

export function createStay(stay) {
  const box = document.createElement('div'), words = document.createElement('p'), seconds = document.createElement('strong'), b = document.createElement('button');
  box.id = 'stay';
  box.setAttribute('role', 'alertdialog');
  box.hidden = true;
  b.type = 'button';
  b.className = 'main';
  b.addEventListener('click', () => { hide(); stay(); });
  box.append(words, seconds, b);
  document.body.append(box);
  let timer = 0, title = '';
  function hide() {
    if (box.hidden) return;
    box.hidden = true;
    clearInterval(timer);
    document.title = title;
  }
  return {
    hide,
    show(left = 60) {
      if (!box.hidden) return;
      const end = Date.now() + left * 1000;
      words.textContent = t('v.soon');
      b.textContent = t('v.stay');
      title = document.title;
      const tick = () => { const n = Math.max(0, Math.ceil((end - Date.now()) / 1000)); seconds.textContent = n; document.title = `(${n}) ${t('v.soon')}`; };
      tick();
      timer = setInterval(tick, 500);
      box.hidden = false;
      b.focus({ preventScroll: true });
      navigator.vibrate?.([80, 60, 80]);
    },
  };
}
