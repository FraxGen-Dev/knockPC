import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { LANGS } from '../server/prefs.mjs';
import { DEFAULTS } from '../server/shortcuts.mjs';
import { face, keyboard, layoutsFor, pickLayout, translate } from '../web/layouts.js';

const web = new URL('../web/', import.meta.url), read = (f) => readFileSync(new URL(f, web), 'utf8');
const words = Object.fromEntries(await Promise.all(LANGS.map(async (l) => [l, (await import(`../web/words/${l}.js`)).default])));

test('every language has every word, with the same facts in it', () => {
  const keys = Object.keys(words.en).sort(), facts = (s) => (s.match(/\{\w+\}/g) ?? []).sort().join();
  for (const l of LANGS) {
    assert.deepEqual(Object.keys(words[l]).sort(), keys, l);
    for (const k of keys) { assert.ok(words[l][k].trim(), `${l} ${k}`); assert.equal(facts(words[l][k]), facts(words.en[k]), `${l} ${k}`); }
  }
});
test('every word a page or the server asks for exists, and no page holds words of its own', () => {
  const has = (k, where) => assert.ok(k in words.en, `${k} in ${where}`);
  for (const f of readdirSync(web).filter((f) => /\.(js|html)$/.test(f) && f !== 'blocked.html')) { // that one comes in every language at once, without scripts
    const s = read(f);
    for (const [, k] of s.matchAll(/data-(?:t|label|hint|alt)="([^"]+)"/g)) has(k, f);
    for (const [, k] of s.matchAll(/\bt\('([^']+)'/g)) has(k, f);
    for (const [, a, b] of s.matchAll(/\bt\([^()'`]*\? '([^']+)' : '([^']+)'\)/g)) { has(a, f); has(b, f); }
    if (!['i18n.js', 'layouts.js'].includes(f)) assert.ok(!/[가-힣ぁ-ん一-龥а-яА-Я]/.test(s), `${f} holds words`);
  }
  for (const d of DEFAULTS) has(`sc.${d.id}`, 'shortcuts');
  const server = new URL('../server/', import.meta.url), code = ['../main.mjs', ...readdirSync(server).filter((f) => f.endsWith('.mjs'))].map((f) => readFileSync(new URL(f, server), 'utf8')).join('\n');
  for (const [, k] of code.matchAll(/new Told\('([\w-]+)'/g)) if (k !== 'bad') has(`err.${k}`, 'server');
  for (const [, k] of code.matchAll(/\blog\('([\w.]+)'/g)) has(`ev.${k}`, 'log');
});
test('the keyboard for one thumb has every key in its old place, and more of them on the right', () => {
  for (const layout of ['us', 'kr', 'jp', 'jpk', 'cn', 'ru']) for (const size of ['compact', 'tkl', '101', 'full']) {
    const a = keyboard(layout, size).main, b = keyboard(layout, size, true).main, name = `${layout} ${size}`;
    a.forEach((row, i) => { const left = b[i].map((x) => x.code); for (const key of row) { const at = left.indexOf(key.code); assert.ok(at >= 0, `${key.label} in order on ${name}`); left.splice(0, at + 1); } });
    for (const row of b) { const all = row.reduce((n, x) => n + x.width, 0); for (const x of row) assert.ok(x.width / all > 1 / 17.5, `${x.label} wide enough on ${name}`); }
  }
});
test('every keyboard can write its language and every sign', () => {
  const letters = { us: 26, kr: 26, jp: 26, jpk: 26, cn: 26, ru: 26 }, signs = '`~!@#$%^&*()-_=+[{]}\\|;:\'",<.>/?';
  for (const layout of Object.keys(letters)) for (const size of ['compact', 'tkl', '101', 'full']) {
    const all = Object.values(keyboard(layout, size)).flat(2), name = `${layout} ${size}`;
    assert.equal(all.filter((k) => /^[A-Z]$/.test(k.label)).length, 26, name);
    const made = new Set(all.flatMap((k) => [k.label, k.shift]));
    for (const c of signs) assert.ok(made.has(c), `${c} on ${name}`);
    for (const k of ['Esc', 'Tab', 'Enter', 'F1', 'F12', '↑', 'Del', 'Home', 'PrtSc']) assert.ok(all.some((x) => x.label === k), `${k} on ${name}`);
    assert.equal(all.some((x) => x.label === 'Win'), size !== '101', name);
    if (layout === 'ru') assert.equal(all.filter((x) => x.letter).length, 33, name);
    if (layout !== 'us') assert.ok(all.some((x) => x.ime), name);
  }
});
test('a key writes what it shows, even when the PC is set to the other keyboard', () => {
  const key = (layout, label) => keyboard(layout, 'full').main.flat().find((k) => k.label === label), none = { shift: false, chord: false };
  assert.deepEqual(translate(key('jp', '@'), 'jis', none), { code: 26 });
  assert.deepEqual(translate(key('jp', '@'), 'us', none), { text: '@' });
  assert.deepEqual(translate(key('jp', '2'), 'us', { shift: true, chord: false }), { text: '"' });
  assert.deepEqual(translate(key('us', "'"), 'jis', none), { text: "'" });
  assert.deepEqual(translate(key('jp', '['), 'us', { shift: false, chord: true }), { code: 26 }, 'Ctrl+[ still is Ctrl+[');
  assert.deepEqual(translate(key('kr', '['), 'other', none), { code: 26 });
});
test('keys show what Shift and Caps Lock make of them', () => {
  const key = (layout, label) => keyboard(layout, 'full').main.flat().find((k) => k.label === label), at = (layout, label, shift, caps = false) => Object.values(face(key(layout, label), { shift, caps }));
  assert.deepEqual([...'QWERTOPA'].map((c) => at('kr', c, true)[1]).join(''), 'ㅃㅉㄸㄲㅆㅒㅖㅁ');
  assert.deepEqual([...'QWERTOPA'].map((c) => at('kr', c, false, true)[1]).join(''), 'ㅂㅈㄷㄱㅅㅐㅔㅁ', 'Caps Lock does not double');
  assert.deepEqual([at('us', 'Q', false)[0], at('us', 'Q', true)[0], at('us', 'Q', false, true)[0], at('us', 'Q', true, true)[0]], ['q', 'Q', 'Q', 'q']);
  assert.deepEqual([at('us', '1', false), at('us', '1', true), at('us', '1', false, true)], [['1', '!'], ['!', '1'], ['1', '!']]);
  assert.deepEqual([at('ru', 'Q', true), at('ru', '[', false), at('ru', '[', true)], [['Q', 'Й'], ['[', 'х'], ['{', 'Х']]);
  assert.deepEqual(at('us', 'Enter', true)[0], 'Enter');
});
test('each language sees its own signs while its input is on', () => {
  const row = (layout, labels, shift, on = true) => [...labels].map((c) => { const key = Object.values(keyboard(layout, 'full')).flat(2).find((k) => k.label === c), f = face(key, { shift, caps: false, on, layout }); return key.letter ? f.other : f.main; }).join('');
  assert.equal(row('jp', '-,./[]', false), 'ー、。・「」');
  assert.equal(row('jp', '-,./[]', false, false), '-,./[]');
  assert.equal(row('jpk', '1234567890-^¥', false), 'ぬふあうえおやゆよわほへー');
  assert.equal(row('jpk', '3456789E0Z[],./', true), 'ぁぅぇぉゃゅょぃをっ「」、。・');
  assert.equal(row('jpk', 'QWERTYUIOPASDFGHJKLZXCVBNM', false), 'たていすかんなにらせちとしはきくまのりつさそひこみも');
  assert.equal(row('cn', ",.;'[]\\", false), '，。；‘【】、');
  assert.equal(row('cn', '1469-,./', true), '！￥…（—《》？');
  assert.equal(row('ru', '1234567890/\\', true), '!"№;%:?*(),/');
  assert.equal(row('ru', '/\\', false), '.\\');
  const kana = keyboard('jpk', 'full').main.flat().filter((x) => x.letter).flatMap((x) => [x.letter, x.letterShift]).filter((c) => /[ぁ-ん]/.test(c ?? ''));
  assert.equal(new Set(kana).size, 45 + 1 + 9, 'all kana, を and the small ones');
});
test('only keyboards the PC can type are offered, and one of them is picked', () => {
  assert.equal(layoutsFor(undefined).length, 6); // a PC that does not say
  assert.deepEqual(layoutsFor(['ko']), ['kr']);
  assert.deepEqual(layoutsFor(['ko', 'en']), ['kr', 'us']);
  assert.deepEqual(layoutsFor(['ja']), ['jp', 'jpk']);
  assert.deepEqual(layoutsFor(['other', 'en']), ['us']);
  assert.equal(pickLayout(['ko', 'en'], undefined, 'ko'), 'kr');
  assert.equal(pickLayout(['ko', 'en'], 'us', 'ko'), 'us'); // chosen
  assert.equal(pickLayout(['ko', 'en'], 'ru', 'ja'), 'kr'); // neither can be typed: the PC's default
  assert.equal(pickLayout([], 'ru', 'ko'), 'ru');
});
