// The first time: a finger shows on the real screen how everything works. Loaded only then, or when asked for again.
import { t } from '/i18n';

const at = (id) => document.getElementById(id).getBoundingClientRect();
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const HAND = '<svg viewBox="0 0 32 40" width="48" height="60" aria-hidden="true"><path d="M11 22V6a3 3 0 0 1 6 0v11l7.5 1.8a4.5 4.5 0 0 1 3.4 5L26.5 32a7 7 0 0 1-7 6h-4a8 8 0 0 1-6.4-3.2L3.6 27.5a2.7 2.7 0 0 1 4-3.6z"/></svg>';
const ARROW = '<svg viewBox="0 0 16 22" width="26" height="36" aria-hidden="true"><path d="M1 1v17l4.4-4 2.8 6.6 2.8-1.2-2.8-6.4H14z"/></svg>';

/** touch: a phone or tablet. done() is called at the end or when skipped. Gives back a way to take it away unfinished. */
export function tour({ touch, done }) {
  const root = document.createElement('div');
  root.id = 'tour';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.innerHTML = `<div class="hole"></div><div class="pick"></div><div class="arrow">${ARROW}</div><div class="hand">${HAND}</div><div class="hand">${HAND}</div>
<div class="say"><p aria-live="polite"></p><div><button type="button" class="skip"></button><span aria-hidden="true"></span><button type="button" class="main"></button></div></div>`; // fixed text from this file only
  const q = (s) => root.querySelector(s), hole = q('.hole'), pick = q('.pick'), arrow = q('.arrow'), [hand, other] = root.querySelectorAll('.hand'), say = q('.say'), dots = q('.say span');
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let run = 0, now = 0, where = null;
  const words = (text) => { if (q('p').textContent !== text) q('p').textContent = text; };
  const put = (e, x, y) => { e.style.transform = `translate(${x}px, ${y}px)`; };
  const show = (...list) => { for (const e of [pick, arrow, hand, other]) e.classList.toggle('on', list.includes(e)); };
  const press = (e, on) => e.classList.toggle('down', on);
  /** Moves several things at once: [element, from, to]. */
  const glide = async (ms, ...moves) => {
    for (const [e, , to] of moves) put(e, ...to);
    if (calm) return wait(ms);
    await Promise.all(moves.map(([e, from, to]) => e.animate([from, to].map(([x, y]) => ({ transform: `translate(${x}px, ${y}px)` })), { duration: ms, easing: 'cubic-bezier(.45,0,.35,1)' }).finished.catch(() => {})));
  };
  // The picture that is not under the controls: a phone held sideways has them on top of it.
  const picture = () => { const s = at('stage'), d = at('deck'); return { left: s.left, top: s.top, right: s.right, bottom: Math.min(s.bottom, d.height ? d.top : s.bottom) }; };
  const light = (r, pad = 4) => {
    where = { left: r.left - pad, top: r.top - pad, right: r.right + pad, bottom: r.bottom + pad };
    Object.assign(hole.style, { left: `${where.left}px`, top: `${where.top}px`, width: `${where.right - where.left}px`, height: `${where.bottom - where.top}px` });
    const below = innerHeight - where.bottom, above = where.top, tall = say.offsetHeight + 24; // the words go where there is room
    say.style.top = `${below >= tall || below > above ? Math.min(where.bottom + (touch ? 48 : 12), innerHeight - tall + 12) : Math.max(12, where.top - tall + 12)}px`;
  };
  const middle = (r) => [(r.left + r.right) / 2, (r.top + r.bottom) / 2];
  const under = (id) => { const r = at(id); return [(r.left + r.right) / 2, r.bottom - 8]; }; // the hand points from below, so the picture on the key stays in sight
  const key = (id, on) => document.getElementById(id).classList.toggle('on', on);

  const scene = {
    async move(live) {
      const r = picture(), [x, y] = middle(r), w = Math.min(90, (r.right - r.left) / 4), h = Math.min(50, (r.bottom - r.top) / 5);
      words(t('tour.move')); light(r, 0); show(hand, arrow);
      const a = [x - w + 20, y + h], b = [x + w + 20, y - h / 2], up = ([p, s]) => [p - 40, s - h - 20];
      put(hand, ...a); put(arrow, ...up(a)); await wait(350);
      while (live()) { press(hand, true); await glide(900, [hand, a, b], [arrow, up(a), up(b)]); await glide(900, [hand, b, a], [arrow, up(b), up(a)]); press(hand, false); await wait(350); }
    },
    async click(live) {
      light(at('mouse')); show(hand);
      const l = under('left'), r = under('right');
      put(hand, ...l);
      for (;;) for (const [id, p, from, text] of [['left', l, r, 'tour.left'], ['right', r, l, 'tour.right']]) {
        if (!live()) return;
        await glide(450, [hand, from, p]); if (!live()) return;
        words(t(text)); press(hand, true); key(id, true); await wait(260); press(hand, false); key(id, false); await wait(900);
      }
    },
    async drag(live) {
      const r = picture(), m = at('mouse'), [x, y] = middle(r), w = Math.min(70, (r.right - r.left) / 5), h = Math.min(50, (r.bottom - r.top) / 5), a = [x - w, y - h], b = [x + w, y + h];
      words(t('tour.drag')); light({ ...r, bottom: m.bottom }, 0); show(hand, other, arrow, pick);
      Object.assign(pick.style, { left: `${a[0]}px`, top: `${a[1]}px`, width: `${2 * w}px`, height: `${2 * h}px` });
      const off = ([p, s]) => [p + 34, s + 22];
      put(other, ...under('left'));
      while (live()) {
        put(hand, ...off(a)); put(arrow, ...a); pick.style.transform = 'scale(0)'; await wait(300); if (!live()) return;
        press(other, true); key('left', true); await wait(350); if (!live()) return; press(hand, true);
        if (!calm) pick.animate([{ transform: 'scale(0)' }, { transform: 'scale(1)' }], { duration: 1100, easing: 'cubic-bezier(.45,0,.35,1)' });
        pick.style.transform = 'scale(1)';
        await glide(1100, [hand, off(a), off(b)], [arrow, a, b]);
        if (live()) await wait(400); press(hand, false); press(other, false); key('left', false); await wait(500);
      }
    },
    async wheel(live) {
      const e = document.getElementById('wheel'), r = at('wheel'), [x, y] = middle(r), a = [x, y + 16], b = [x, y - 16], was = e.style.getPropertyValue('--turn');
      words(t('tour.wheel')); light(r); show(hand); put(hand, ...a); await wait(300);
      while (live()) { for (const [f, g] of [[a, b], [b, a]]) { press(hand, true); if (!calm) e.animate([{ '--turn': '0px' }, { '--turn': `${g[1] - f[1]}px` }], 600); await glide(600, [hand, f, g]); press(hand, false); await wait(260); } }
      e.style.setProperty('--turn', was);
    },
    async zoom(live) {
      const r = picture(), [x, y] = middle(r), far = Math.min(90, (r.bottom - r.top) / 3, (r.right - r.left) / 4), to = (d, s) => [x + s * d, y - s * d * 0.7];
      words(t('tour.zoom')); light(r, 0); show(hand, other); put(hand, ...to(18, 1)); put(other, ...to(18, -1)); await wait(350);
      while (live()) { for (const [f, g] of [[18, far], [far, 18]]) { press(hand, true); press(other, true); await glide(900, [hand, to(f, 1), to(g, 1)], [other, to(f, -1), to(g, -1)]); } press(hand, false); press(other, false); await wait(400); }
    },
    async tools(live) {
      const list = (touch ? [['fold', 'tour.fold'], ['fn', 'k.fn'], ['say', 'say.title'], ['put', 'b.pasteHere'], ['swap', 'x.title'], ['more', 'settings']] : [['mfn', 'k.fn'], ['paste', 'b.pasteHere'], ['swap', 'x.title'], ['mwide', 'b.wide'], ['setup', 'settings']]).filter(([id]) => document.getElementById(id)?.offsetWidth);
      show(...(touch ? [hand] : []));
      if (!list.length) return end();
      let from = under(list[0][0]);
      put(hand, ...from);
      for (;;) for (const [id, text] of list) {
        if (!live()) return;
        const p = under(id);
        words(t(text)); light(at(id), 0);
        await glide(touch ? 350 : 1, [hand, from, p]); from = p;
        press(hand, true); await wait(220); press(hand, false); await wait(1300);
      }
    },
  };
  const order = touch ? ['move', 'click', 'drag', 'wheel', 'zoom', 'tools'] : ['tools'];
  dots.append(...(order.length > 1 ? order : []).map(() => document.createElement('i')));
  q('.skip').textContent = t('tour.skip');
  function step(n) {
    const mine = ++run;
    now = n;
    for (const id of ['left', 'right']) key(id, false);
    for (const e of [hand, other]) press(e, false);
    [...dots.children].forEach((d, i) => d.classList.toggle('on', i === n));
    q('.main').textContent = t(n + 1 < order.length ? 'next' : 'tour.start');
    q('.skip').hidden = n + 1 === order.length;
    scene[order[n]](() => mine === run && root.isConnected);
  }
  function close() { run++; for (const id of ['left', 'right']) key(id, false); removeEventListener('resize', again); root.remove(); }
  function end() { close(); done(); }
  const again = () => step(now);
  q('.main').addEventListener('click', () => (now + 1 < order.length ? step(now + 1) : end()));
  q('.skip').addEventListener('click', end);
  root.addEventListener('keydown', (e) => { if (e.key === 'Escape') end(); });
  addEventListener('resize', again);
  document.body.append(root);
  step(0);
  q('.main').focus();
  return close;
}
