import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { closeFolder } from './win-folder.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const sources = ['Screen', 'Com', 'Duplicate', 'Picture', 'Jpeg'].map((n) => `${root}helper\\${n}.cs`), exe = `${root}data\\screen.exe`;
const windows = process.env.SystemRoot ?? 'C:\\Windows', tools = `${windows}\\System32\\`;
const quiet = { windowsHide: true };
const ask = (tool, args) => new Promise((ok) => execFile(`${tools}${tool}`, args, quiet, (e, out = '') => ok(e ? '' : out)));

export default {
  name: 'windows',
  /** Built from source on this PC with the compiler Windows already has. */
  async prepare() {
    if (existsSync(exe) && sources.every((s) => statSync(exe).mtimeMs > statSync(s).mtimeMs)) return;
    execFileSync(`${windows}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`, ['/nologo', '/optimize+', '/platform:x64', '/target:exe', `/out:${exe}`, '/r:System.Drawing.dll', '/r:System.Windows.Forms.dll', ...sources], quiet);
  },
  startHelper: () => spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }),
  async stayAwake() {
    const plugged = (await ask('powercfg.exe', ['/q', 'SCHEME_CURRENT', 'SUB_SLEEP', 'STANDBYIDLE'])).match(/0x[0-9a-f]{8}/gi)?.at(-2);
    if (!plugged || Number(plugged) === 0) return null; // never sleeps by itself: nothing to run
    return spawn(exe, ['awake'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
  },
  closeFolder,
  openBrowser: (url) => execFile(`${tools}rundll32.exe`, ['url.dll,FileProtocolHandler', url], quiet, () => {}),
  lockAddress: (id) => `\\\\.\\pipe\\knockpc-${id}`,
  tunnelPlaces: ['C:/Program Files (x86)/cloudflared/cloudflared.exe', 'C:/Program Files/cloudflared/cloudflared.exe', `${process.env.LOCALAPPDATA}/Microsoft/WinGet/Links/cloudflared.exe`],
  tunnelInstall: 'winget install Cloudflare.cloudflared',
  /** Remote Desktop, for a PC that is locked. null where there is none. */
  remoteDesktop: { host: '127.0.0.1', port: 3389, ready: async () => /:\s*4\s/.test(await ask('sc.exe', ['query', 'TermService'])) },
  user: userInfo().username,
};
