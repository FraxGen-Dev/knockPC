// Packs the pages as tightly as Brotli can, once, before building the program.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { brotliCompress, constants } from 'node:zlib';

const root = new URL('../', import.meta.url), out = new URL('packed/', import.meta.url), pack = promisify(brotliCompress);
mkdirSync(out, { recursive: true });
const list = [...['', 'words/'].flatMap((d) => readdirSync(new URL(`web/${d}`, root)).filter((f) => f.includes('.')).map((f) => [`web/${d}${f}`, `${d}${f}`.replace('/', '-')])),
  ['node_modules/@xterm/xterm/lib/xterm.mjs', 'xterm.js'], ['node_modules/@xterm/xterm/css/xterm.css', 'xterm.css'], ['node_modules/@devolutions/iron-remote-desktop-rdp/iron-remote-desktop-rdp.js', 'engine']];
await Promise.all(list.map(async ([from, name]) => {
  const plain = readFileSync(new URL(from, root)), small = await pack(plain, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 22, [constants.BROTLI_PARAM_SIZE_HINT]: plain.length } });
  writeFileSync(new URL(`${name}.br`, out), small);
  if (plain.length > 100_000) console.log(name, plain.length, '->', small.length);
}));
