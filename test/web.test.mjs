import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { LANGS } from '../server/prefs.mjs';
import { DEFAULTS } from '../server/shortcuts.mjs';
import { keyboard, translate } from '../web/layouts.js';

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
  for (const f of readdirSync(web).filter((f) => /\.(js|html)$/.test(f))) {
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
test('every keyboard can write its language and every sign', () => {
  const letters = { us: 26, kr: 26, jp: 26, cn: 26, ru: 26 }, signs = '`~!@#$%^&*()-_=+[{]}\\|;:\'",<.>/?';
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
