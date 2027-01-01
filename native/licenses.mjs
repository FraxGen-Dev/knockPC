// Gathers the licences of everything inside the program into one file: node licenses.mjs <file>
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url)), root = join(here, '..');
const meta = JSON.parse(execFileSync('cargo', ['metadata', '--format-version', '1', '--locked', '--filter-platform', 'x86_64-pc-windows-msvc'], { cwd: here, maxBuffer: 1 << 28 }));
const texts = (dir) => readdirSync(dir).filter((f) => /^(licen[cs]e|copying|notice|copyright)/i.test(f) && /^[^.]*(\.(md|txt|apache|mit))?$/i.test(f)).map((f) => readFileSync(join(dir, f), 'utf8').trim());
const all = [['KnockPC', 'MIT', root], ['Knock Sans, cut down from Pretendard and Noto Sans SC', 'OFL-1.1', join(root, 'web/font')], ['tunnel, following cloudflared', 'Apache-2.0', join(here, 'tunnel')],
  ...['@xterm/xterm', '@devolutions/iron-remote-desktop-rdp'].map((n) => { const d = join(root, 'node_modules', n), p = JSON.parse(readFileSync(join(d, 'package.json'))); return [`${n} ${p.version}`, p.license ?? 'MIT OR Apache-2.0', d]; }),
  ...meta.packages.filter((p) => p.source).map((p) => [`${p.name} ${p.version}`, p.license ?? '', dirname(p.manifest_path)])];
writeFileSync(process.argv[2], all.map(([name, kind, dir]) => `${'='.repeat(70)}\n${name}  (${kind})\n${'='.repeat(70)}\n\n${texts(dir).join('\n\n') || `See ${kind}.`}\n`).join('\n'));
console.log(all.length, 'parts;', all.filter((a) => !texts(a[2]).length).map((a) => a[0]).join(', ') || 'none', 'without a text of their own');
