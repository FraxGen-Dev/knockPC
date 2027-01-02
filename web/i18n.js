// Words in the person's language. Every page holds only keys (data-t); the words are in web/words.
export const LANGS = { ko: '한국어', en: 'English', ja: '日本語', zh: '中文', ru: 'Русский' };
let words = {}, now = 'en';
export const lang = () => now;
export const t = (key, facts = {}) => (words[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => facts[name] ?? '');
export const told = (code) => t(words[`err.${code}`] ? `err.${code}` : 'err.server');
/** What this browser asks for, or English. */
export const guess = () => navigator.languages.map((l) => l.slice(0, 2).toLowerCase()).find((l) => LANGS[l]) ?? 'en';
export async function speak(wanted) {
  now = LANGS[wanted] ? wanted : guess();
  words = (await import(`/words/${now}`)).default;
  document.documentElement.lang = now;
  dress(document);
}
export function dress(root) {
  for (const [name, set] of [['t', (e, v) => { e.textContent = v; }], ['label', (e, v) => e.setAttribute('aria-label', v)], ['hint', (e, v) => { e.placeholder = v; }], ['alt', (e, v) => { e.alt = v; }]])
    for (const e of root.querySelectorAll(`[data-${name}]`)) set(e, t(e.dataset[name]));
}
/** A code written as the app shows it, "123 456", or in full-width digits, counts too. */
export const sixDigits = (input) => input.addEventListener('input', (e) => { if (e.isComposing) return; const clean = input.value.normalize('NFKC').replace(/\D/g, '').slice(0, 6); if (clean !== input.value) input.value = clean; });
/** Fills a <select> with the languages. */
export function choices(select, change) {
  select.replaceChildren(...Object.entries(LANGS).map(([v, name]) => Object.assign(document.createElement('option'), { value: v, textContent: name, lang: v })));
  select.value = now;
  select.addEventListener('change', () => change(select.value));
}
