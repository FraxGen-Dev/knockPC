// Written or spoken here first, looked over, and only then typed on the PC. The phone itself turns speech into text.
import { t } from '/i18n';

const Ear = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
const SPOKEN = { ko: 'ko-KR', en: 'en-US', ja: 'ja-JP', zh: 'zh-CN', ru: 'ru-RU' };
/** Everything heard so far; browsers put spaces between the pieces or not. */
export const heardText = (results) => [...results].map((r) => r[0].transcript.trim()).filter(Boolean).join(' ');
/** Speech goes on after what is already written. */
export const after = (written, said) => (written && said && !/\s$/.test(written) ? `${written} ${said}` : written + said);

export function createTalk({ type, paste, press, note, ready, active, quiet }) {
  const $ = (id) => document.getElementById(id), box = $('talk'), field = $('talkText');
  let ear = null;
  function stop() {
    const old = ear;
    ear = null;
    $('talkGo').setAttribute('aria-pressed', false);
    $('talkGo').textContent = t('say.talk');
    if (old) { old.onresult = old.onerror = old.onend = null; try { old.stop(); } catch { /* had ended */ } quiet(false); }
  }
  function listen() {
    const mine = new Ear(), before = field.value;
    mine.lang = SPOKEN[document.documentElement.lang] ?? 'en-US';
    mine.interimResults = true;
    mine.continuous = !/Android/.test(navigator.userAgent); // there it would say everything twice
    mine.onresult = (e) => { field.value = after(before, heardText(e.results)); field.scrollTop = field.scrollHeight; buttons(); active(); };
    mine.onerror = (e) => { stop(); if (e.error !== 'aborted') note(t(['not-allowed', 'service-not-allowed', 'audio-capture'].includes(e.error) ? 'say.deny' : 'say.fail'), 5000); };
    mine.onend = () => { if (ear === mine) stop(); };
    field.blur();
    quiet(true); // what the PC plays would be heard as speech
    ear = mine;
    try { mine.start(); } catch { stop(); return note(t('say.fail'), 4000); }
    $('talkGo').setAttribute('aria-pressed', true);
    $('talkGo').textContent = t('say.stop');
  }
  const buttons = () => { for (const id of ['talkPut', 'talkEnter']) $(id).disabled = !field.value.trim(); };
  async function send(enter) {
    stop();
    const text = field.value.trim();
    if (!text) return;
    if (!ready()) return note(t('say.off'), 4000); // what was written stays
    if (text.length > 100_000) return note(t('v.pasteLong'));
    // Line by line it would be sent off at the first line's end, so several lines go as one piece.
    if (text.includes('\n') || text.length > 1000) paste(text); else type(text);
    field.value = '';
    close();
    if (enter) { await new Promise((ok) => setTimeout(ok, 300)); press(28); }
  }
  const fit = () => { const v = window.visualViewport; box.style.height = v ? `${Math.round(v.height * v.scale)}px` : ''; }; // above the phone's own keyboard
  window.visualViewport?.addEventListener('resize', fit);
  function open() { box.hidden = false; fit(); buttons(); if (!Ear) field.focus(); }
  function close() { stop(); field.blur(); box.hidden = true; }
  $('talkGo').hidden = !Ear;
  $('talkHow').hidden = !!Ear;
  $('talkGo').addEventListener('click', () => (ear ? stop() : listen()));
  field.addEventListener('input', buttons);
  field.addEventListener('focus', stop); // mending a word by hand
  $('talkPut').addEventListener('click', () => send(false));
  $('talkEnter').addEventListener('click', () => send(true));
  $('talkDone').addEventListener('click', close);
  box.addEventListener('click', (e) => { if (e.target === box) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !box.hidden) { e.stopImmediatePropagation(); close(); } }, true);
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });
  return { open, close };
}
