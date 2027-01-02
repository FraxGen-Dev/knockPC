// The phone's own keyboard, as an iPhone uses it for Hangul: a letter that grows is deleted and written again, no composition
// events come, and the keyboard remembers its last letter even when a script empties the field.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const src = readFileSync(new URL('../web/keyboard.js', import.meta.url), 'utf8').replace(/^import .*$/gm, ''), { createTyping } = await import(`data:text/javascript,${encodeURIComponent(src)}`);
const L = [...'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ'], V = [...'ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ'], T = ['', ...'ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ'];
const join = (l, v, t = 0) => String.fromCharCode(0xac00 + (l * 21 + v) * 28 + t);
const taps = (text) => [...text].flatMap((c) => { const n = c.charCodeAt(0) - 0xac00; return n < 0 || n > 11171 ? [c] : [L[Math.floor(n / 588)], V[Math.floor((n % 588) / 28)], ...(n % 28 ? [T[n % 28]] : [])]; });

function phone(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const on = {}, field = { value: '', addEventListener: (k, f) => { (on[k] ??= []).push(f); }, setSelectionRange() {} }, fire = (k) => on[k]?.forEach((f) => f({}));
  globalThis.document = { activeElement: field };
  let pc = '', fixes = 0, last = null; // what stands on the PC
  const out = (l) => { if (l === 'kd 14') { pc = [...pc].slice(0, -1).join(''); fixes++; last = 'back'; } else if (l === 'kd 28') pc += '\n'; };
  const typing = createTyping(field, { out, text: (s) => { pc += s; last = 'text'; }, chord: () => false });
  fire('focus');
  let held = null; // the syllable the keyboard is still building: it outlives the field
  const insert = (s) => { field.value += s; fire('input'); }, remove = () => { field.value = [...field.value].slice(0, -1).join(''); fire('input'); };
  const grow = async (next, gap) => { remove(); if (gap) t.mock.timers.tick(gap); insert(next); };
  return {
    typing, field, pc: () => pc, fixes: () => fixes, wait: (ms) => t.mock.timers.tick(ms), enter: () => { held = null; insert('\n'); },
    async tap(c, gap = 0) {
      const l = L.indexOf(c), v = V.indexOf(c);
      if (held && v >= 0 && !held.t && held.v === undefined) { held.v = v; return grow(join(held.l, v), gap); }
      if (held && held.v !== undefined && !held.t && T.indexOf(c) > 0) { held.t = T.indexOf(c); return grow(join(held.l, held.v, held.t), gap); }
      if (held?.t && v >= 0 && L.includes(T[held.t])) { const a = join(held.l, held.v), m = L.indexOf(T[held.t]); held = { l: m, v }; return grow(a + join(m, v), gap); }
      held = l >= 0 ? { l } : null;
      insert(c);
    },
    back() { held = null; remove(); },
  };
}
const words = ['안녕하세요', '로그인 버그를 고치고 시험까지 해 줘', '값을 읽어 봐', '한글 and English 123 섞기', '다시 한 번 확인해 주세요.'];

test('what is typed on an iPhone stands on the PC, at any speed', async (t) => {
  for (const pace of [30, 120, 300, 900]) for (const gap of [0, 8]) for (const w of words) {
    const p = phone(t);
    for (const c of taps(w)) { await p.tap(c, gap); p.wait(pace); }
    p.wait(3000);
    assert.equal(p.pc(), w, `${pace} ms between, ${gap} ms inside`);
    t.mock.timers.reset();
  }
});
test('at an ordinary speed nothing has to be taken back', async (t) => {
  for (const pace of [60, 200, 400]) { const p = phone(t); for (const c of taps(words[1])) { await p.tap(c, 5); p.wait(pace); } p.wait(3000); assert.equal(p.fixes(), 0, `${pace} ms`); t.mock.timers.reset(); }
});
test('a click or a PC key in the middle neither loses the last letter nor brings it back', async (t) => {
  for (const pause of [0, 2000]) {
    const p = phone(t);
    for (const c of taps('안녕')) { await p.tap(c); p.wait(100); }
    p.typing.settle(); // an arrow or a click goes to the PC here
    assert.equal(p.pc(), '안녕');
    p.wait(pause);
    for (const c of taps('하세요 ')) { await p.tap(c); p.wait(100); }
    p.wait(3000);
    assert.equal(p.pc(), '안녕하세요 ', `${pause}`);
    t.mock.timers.reset();
  }
});
test('the last letter still growing after a click does not reach back', async (t) => {
  const p = phone(t);
  for (const c of taps('가')) await p.tap(c);
  p.typing.settle();
  for (const c of taps('나 ')) { await p.tap(c); p.wait(100); } // the keyboard makes 간, then 가나
  p.wait(3000);
  assert.equal(p.pc(), '가나 ');
  assert.equal(p.fixes(), 0);
});
test('Enter on the phone and a new line after it', async (t) => {
  const p = phone(t);
  for (const c of taps('해 줘')) await p.tap(c);
  p.enter();
  assert.equal(p.pc(), '해 줘\n');
  p.wait(50);
  for (const c of taps('고마워')) { await p.tap(c); p.wait(80); }
  p.wait(3000);
  assert.equal(p.pc(), '해 줘\n고마워');
});
test('Backspace takes back here what it takes back there, also in an empty field', async (t) => {
  const p = phone(t);
  for (const c of taps('가나 다')) { await p.tap(c); p.wait(100); }
  for (let i = 0; i < 2; i++) { p.back(); p.wait(100); }
  p.wait(2000);
  assert.equal(p.pc(), '가나');
  const before = p.fixes();
  for (let i = 0; i < 5; i++) { p.back(); p.wait(100); }
  p.wait(2000);
  assert.equal(p.pc(), '');
  assert.ok(p.fixes() - before >= 5, 'the PC gets a Backspace for each press'); 
});
