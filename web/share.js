// What passes between this device and the PC: copied text and pictures, files, and the PC's sound.
import { t } from '/i18n';

const STEPS = [7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767];
const TURN = [-1, -1, -1, -1, 2, 4, 6, 8];
/** One piece of sound as sound.rs packs it: [left, right], each between -1 and 1. */
export function unpack(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), n = bytes.length - 7, sides = [0, 3].map((i) => ({ last: v.getInt16(1 + i, true), step: Math.min(88, v.getUint8(3 + i)), out: new Float32Array(n) }));
  for (let i = 0; i < n; i++) {
    const both = bytes[7 + i];
    for (let k = 0; k < 2; k++) {
      const s = sides[k], code = k ? both >> 4 : both & 15, size = STEPS[s.step];
      const moved = (size >> 3) + (code & 4 ? size : 0) + (code & 2 ? size >> 1 : 0) + (code & 1 ? size >> 2 : 0);
      s.last = Math.max(-32768, Math.min(32767, s.last + (code & 8 ? -moved : moved)));
      s.step = Math.max(0, Math.min(88, s.step + TURN[code & 7]));
      s.out[i] = s.last / 32768;
    }
  }
  return sides.map((s) => s.out);
}
export const sizeOf = (n) => { const units = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (n >= 1000 && i < 4) { n /= 1024; i++; } return `${i && n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`; };
const PIECE = 2 << 20;

/** `say` speaks to the PC, `post` asks its program, `paste` types text there as if pasted, `press` presses keys, `note` tells the person. */
export function createShare({ say, post, paste, send64, press, note, withMouse }) {
  const $ = (id) => document.getElementById(id);
  const ask = async (path, body) => { const r = await post(path, body); if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? 'server'); return r; };
  const fail = (e) => note(t(e.message === 'full' ? 'x.full' : 'x.fail'), 4000);
  const PICTURE = globalThis.ClipboardItem && navigator.clipboard?.write;

  // --- from here to the PC ---
  let busy = null; // what is on its way
  function progress(text, part) {
    $('moving').hidden = !text;
    if (!text) return;
    $('movingText').textContent = text;
    $('movingBar').value = part;
  }
  async function one(file, name, told) {
    const { id } = await (await ask('/send', { name, size: file.size })).json();
    let at = 0;
    for (let tries = 0; at < file.size;) {
      if (busy.stop) throw new Error('stopped');
      const piece = file.slice(at, at + PIECE), cut = new AbortController(), timer = setTimeout(() => cut.abort(), 120_000);
      busy.cut = cut;
      try {
        const r = await fetch(`/send/${id}/${at}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: piece, signal: cut.signal });
        if (r.status === 400 || r.status === 404) throw Object.assign(new Error((await r.json().catch(() => ({}))).error ?? 'server'), { final: true });
        if (!r.ok) throw new Error('server');
        const next = (await r.json()).at;
        if (next > at) tries = 0; else if (++tries > 5) throw Object.assign(new Error('server'), { final: true });
        at = next;
        told(at);
      } catch (e) { // the line was lost for a moment: go on where the PC says it is
        if (busy.stop) throw new Error('stopped');
        if (e.final || ++tries > 8) throw e;
        await new Promise((ok) => setTimeout(ok, 800 * tries));
      } finally { clearTimeout(timer); }
    }
    return id;
  }
  /** Returns whether they now lie on the PC's clipboard. */
  async function send(files, { image = false } = {}) {
    files = [...files];
    if (!files.length) return false;
    if (busy) { note(t('x.busy')); return false; }
    busy = {};
    hush();
    const all = files.reduce((n, f) => n + f.size, 0), ids = [];
    let before = 0;
    const show = (now) => progress(files.length > 1 ? t('x.sendingMany', { n: ids.length + 1, of: files.length }) : t('x.sending'), all ? (before + now) / all : 1);
    try {
      for (const f of files) {
        show(0);
        const name = f.name || `${t('x.picture')}.${(f.type.split('/')[1] ?? 'png').replace('jpeg', 'jpg')}`;
        ids.push(await one(f, name, show));
        before += f.size;
      }
      const { ready } = await (await ask('/sent', { ids, image })).json();
      if (!image) tell(t(ready ? 'x.sent' : 'x.sentOnly'), [['x.openFolder', () => post('/folder').catch(() => {})]]);
      return ready;
    } catch (e) {
      if (e.message === 'stopped') note(t('x.stopped')); else fail(e);
      return false;
    } finally { busy = null; progress(''); }
  }
  $('movingStop').addEventListener('click', () => { if (busy) { busy.stop = true; busy.cut?.abort(); } });
  $('files').addEventListener('change', () => { const list = [...$('files').files]; $('files').value = ''; send(list); });

  /** A picture goes onto the PC's clipboard and is pasted at once, like text. */
  async function sendPicture(blob) {
    const moved = touched;
    if (await send([new File([blob], `${t('x.picture')}.png`, { type: 'image/png' })], { image: true })) {
      if (moved === touched) press(29, 47); else note(t('x.pictureReady'), 4000); // the person went on meanwhile: pasting now would land anywhere
    }
  }
  let touched = 0;
  for (const type of ['pointerdown', 'keydown']) document.addEventListener(type, () => { touched++; }, true);
  async function pasteHere() {
    if (PICTURE && navigator.clipboard.read) {
      let items;
      try { items = await navigator.clipboard.read(); } catch { items = null; }
      const text = items?.find((i) => i.types.includes('text/plain')), image = items?.find((i) => i.types.includes('image/png'));
      if (text) return paste(await (await text.getType('text/plain')).text());
      if (image) return sendPicture(await image.getType('image/png'));
      if (items) return note(t('v.pasteEmpty'));
    }
    try { paste(await navigator.clipboard.readText()); } catch { note(t('v.pasteBlocked')); }
  }

  // --- from the PC to here ---
  let chip = null;
  /** A line at the top with something to press; it goes by itself. */
  function tell(text, actions, ms = 9000) {
    clearTimeout(chip);
    $('tellText').textContent = text;
    $('tellDo').replaceChildren(...actions.map(([label, run]) => { const b = Object.assign(document.createElement('button'), { type: 'button', textContent: t(label) }); b.addEventListener('click', () => { hush(); run(); }); return b; }));
    $('tell').hidden = false;
    $('note').hidden = true;
    chip = setTimeout(hush, ms);
  }
  const hush = () => { clearTimeout(chip); $('tell').hidden = true; };
  $('tellClose').addEventListener('click', hush);

  async function look() {
    const r = await ask('/clip'), type = r.headers.get('content-type') ?? '';
    if (type.startsWith('text/plain')) return { kind: 'text', blob: new Blob([await r.text()], { type: 'text/plain' }) };
    if (type.startsWith('image/png')) return { kind: 'image', blob: await r.blob() };
    const { id, files } = await r.json();
    return files?.length ? { kind: 'files', id, files } : { kind: '' };
  }
  let here = null; // what this device's clipboard held when last seen, if text
  async function keep(got) {
    if (got.kind === 'text') { const text = await got.blob.text(); await navigator.clipboard.writeText(text); here = text; } else await navigator.clipboard.write([new ClipboardItem({ 'image/png': got.blob })]);
  }
  const took = (kind) => note(t(kind === 'text' ? 'x.gotText' : 'x.gotPicture'), 3000);
  /** Safari only lets a page copy while a press is being answered, so the copying starts at once and is given its content later. */
  async function get() {
    hush();
    let got;
    const coming = look().then((g) => { got = g; return g; });
    try {
      if (!withMouse && PICTURE) {
        const as = (kind, type) => coming.then((g) => { if (g.kind !== kind) throw new Error('other'); return g.blob.type === type ? g.blob : new Blob([g.blob], { type }); });
        const want = last === 'image' ? ['image', 'image/png'] : ['text', 'text/plain'];
        const made = as(...want);
        made.catch(() => {});
        await navigator.clipboard.write([new ClipboardItem({ [want[1]]: made })]);
        return took(got.kind);
      }
    } catch { /* something else was copied, or the browser said no: see below */ }
    try { await coming; } catch (e) { return fail(e); }
    if (!got.kind) return note(t('x.nothing'), 3000);
    if (got.kind === 'files') return offer(got);
    try { await keep(got); took(got.kind); } catch { // asks for one more press, which is enough for every browser
      tell(t(got.kind === 'text' ? 'x.hasText' : 'x.hasPicture'), [['copy', () => keep(got).then(() => took(got.kind), () => note(t('x.fail')))]], 20_000);
    }
  }
  const save = (href, name) => { const a = Object.assign(document.createElement('a'), { href, download: name }); document.body.append(a); a.click(); a.remove(); };
  function offer({ id, files }) {
    $('offer').replaceChildren(...files.map((f, n) => {
      const li = document.createElement('li'), name = Object.assign(document.createElement('div'), { textContent: f.name }), small = document.createElement('small');
      small.textContent = f.size === null ? t('x.folder') : sizeOf(f.size);
      name.append(small);
      li.append(name);
      if (f.size !== null) { const a = Object.assign(document.createElement('a'), { href: `/file/${id}/${n}`, download: f.name, className: 'button', textContent: t('x.save') }); li.append(a); }
      return li;
    }));
    $('offerBox').hidden = false;
    open();
  }
  async function savePicture() { const got = await look().catch(() => ({})); if (got.kind !== 'image') return get(); const url = URL.createObjectURL(got.blob); save(url, `${t('x.picture')}.png`); setTimeout(() => URL.revokeObjectURL(url), 60_000); }
  let last = '', fresh = false; // fresh: the PC's clipboard is newer than this device's
  /** The PC says something was copied there. On another PC it lands here by itself, if this person did it just now. */
  async function copied(kind) {
    last = kind;
    fresh = document.hasFocus();
    const mine = performance.now() - lastSaid < 6000;
    if (!mine) return;
    if (withMouse && kind !== 'files') { try { await keep(await look()); return; } catch { /* asked for below */ } }
    tell(t({ text: 'x.hasText', image: 'x.hasPicture', files: 'x.hasFiles' }[kind]), kind === 'image' && !withMouse ? [['copy', get], ['x.save', savePicture]] : [[kind === 'files' ? 'x.take' : 'copy', get]]);
  }
  let lastSaid = -1e9;
  const said = (line) => { if (line !== 'n') lastSaid = performance.now(); };

  // --- Ctrl+C and Ctrl+V on another PC reach over, as if both were one ---
  let waiting = 0;
  // Ctrl let go, or another key, before the browser said what would be pasted: nothing more is coming, and V must still meet Ctrl.
  for (const type of ['keydown', 'keyup']) document.addEventListener(type, (e) => { if (waiting && (type === 'keydown' ? !(e.code === 'KeyV' || ['Control', 'Shift'].includes(e.key)) : e.key === 'Control' || e.key === 'Shift')) plain(); }, true);
  const plain = () => { clearTimeout(waiting); waiting = 0; say('kd 47'); say('ku 47'); };
  /** True when the key is dealt with here. Ctrl itself has already gone to the PC. */
  function key(e) {
    if (e.code !== 'KeyV' || !e.ctrlKey || e.altKey || e.metaKey || e.repeat) return false;
    clearTimeout(waiting);
    waiting = setTimeout(plain, 300); // a browser that does not tell what would be pasted
    return true;
  }
  document.addEventListener('paste', (e) => {
    if (!waiting) return;
    e.preventDefault();
    const files = [...e.clipboardData.files], text = e.clipboardData.getData('text/plain');
    if (fresh || (!text && !files.length) || (text && text === here)) return plain();
    clearTimeout(waiting);
    waiting = 0;
    if (text) {
      if (text.length > 100_000) return note(t('v.pasteLong'));
      here = text;
      send64('c', text);
      say('q');
      return plain();
    }
    if (files.length === 1 && files[0].type === 'image/png') return void sendPicture(files[0]);
    send(files);
  });
  window.addEventListener('blur', () => { fresh = false; });
  // Files dropped on the picture.
  const stage = $('stage');
  let over = 0;
  const drag = (e) => [...e.dataTransfer?.types ?? []].includes('Files');
  addEventListener('dragover', (e) => { if (!drag(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; stage.classList.add('drop'); clearTimeout(over); over = setTimeout(() => stage.classList.remove('drop'), 300); });
  addEventListener('drop', (e) => { if (!drag(e)) return; e.preventDefault(); const list = [...e.dataTransfer.items].filter((i) => i.kind === 'file' && !i.webkitGetAsEntry?.()?.isDirectory).map((i) => i.getAsFile()).filter(Boolean); if (list.length) send(list); else note(t('x.noFolder'), 4000); });

  // --- the PC's sound ---
  let ear = null;
  function sound(on) {
    if (on === !!ear) return;
    if (on && !globalThis.AudioContext) return note(t('x.fail'));
    $('soundTile').setAttribute('aria-pressed', on);
    $('swap').classList.toggle('playing', on);
    if (!on) { const old = ear; ear = null; old.ws?.close(); old.ctx.close().catch(() => {}); return; }
    if (navigator.audioSession) navigator.audioSession.type = 'playback'; // an iPhone set to silent plays it too
    const ctx = new AudioContext({ sampleRate: 48_000, latencyHint: 'interactive' }), mine = ear = { ctx, at: 0, tries: 0, heard: false };
    ctx.resume().catch(() => {});
    const connect = () => {
      const ws = mine.ws = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/sound`);
      ws.binaryType = 'arraybuffer';
      ws.onmessage = (e) => {
        const b = new Uint8Array(e.data);
        mine.tries = 0;
        if (b[0] === 8) { if (!b[1]) note(t('x.noSound'), 4000); return; }
        if (b[0] !== 7 || ctx.state !== 'running') return;
        const [left, right] = unpack(b), now = ctx.currentTime, long = left.length / 48_000;
        if (mine.at < now + 0.01) mine.at = now + 0.12; // the first, or after a pause: a little room for an uneven line
        else if (mine.at > now + 0.5) return; // too far behind: catch up rather than lag
        const piece = ctx.createBuffer(2, left.length, 48_000), play = ctx.createBufferSource();
        piece.copyToChannel(left, 0);
        piece.copyToChannel(right, 1);
        play.buffer = piece;
        play.connect(ctx.destination);
        play.start(mine.at);
        mine.at += long;
        mine.heard = true;
      };
      ws.onclose = () => { if (ear !== mine) return; if (++mine.tries > 5) { sound(false); return note(t('x.soundEnd'), 3000); } setTimeout(() => { if (ear === mine) connect(); }, 700 * mine.tries); };
    };
    connect();
  }
  document.addEventListener('pointerdown', () => { if (ear && !ear.mute && ear.ctx.state !== 'running') ear.ctx.resume().catch(() => {}); }, true); // a call or another app stopped it

  /** Silent while the phone listens; an iPhone cannot do both. */
  function quiet(on) {
    if (!ear) return;
    ear.mute = on;
    if (navigator.audioSession) navigator.audioSession.type = on ? 'auto' : 'playback';
    (on ? ear.ctx.suspend() : ear.ctx.resume()).catch(() => {});
  }

  // --- the sheet ---
  function open() { $('share').hidden = false; }
  function close() { $('share').hidden = true; $('offerBox').hidden = true; }
  $('swap').addEventListener('click', () => { $('swap').blur(); open(); });
  $('shareDone').addEventListener('click', close);
  $('share').addEventListener('click', (e) => { if (e.target === $('share')) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('share').hidden) { e.stopImmediatePropagation(); close(); } }, true);
  $('sendFiles').addEventListener('click', () => { close(); $('files').click(); });
  $('takeCopied').addEventListener('click', () => { close(); get(); });
  $('openFolder').addEventListener('click', () => { close(); post('/folder').catch(() => {}); });
  $('soundTile').addEventListener('click', () => sound(!ear));
  return { open, quiet, pasteHere, copied, said, key, stop() { sound(false); hush(); close(); if (busy) { busy.stop = true; busy.cut?.abort(); } } };
}
