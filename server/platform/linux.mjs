import { execFile, execFileSync, spawn } from 'node:child_process';
import { accessSync, chmodSync, constants, existsSync, statSync } from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const uid = process.getuid?.();

const runs = (path) => { try { accessSync(path, constants.X_OK); return true; } catch { return false; } };
// Full paths only: another program of the same name may come first in PATH.
const tool = (name) => ['/usr/bin', '/bin', '/usr/local/bin'].map((d) => `${d}/${name}`).find(runs);
const ok = (file, args, env) => new Promise((done) => execFile(file, args, { env, timeout: 10_000 }, (e) => done(!e)));

/** The environment of this user's graphical session, or null when there is none. */
export function desktop(env = process.env) {
  if (env.KNOCKPC_HELPER === 'terminal') return null;
  const runtime = env.XDG_RUNTIME_DIR || (existsSync(`/run/user/${uid}`) ? `/run/user/${uid}` : '');
  const base = runtime ? { ...env, XDG_RUNTIME_DIR: runtime } : { ...env };
  // A DISPLAY forwarded over ssh (localhost:10) is the other computer's screen, not this one's.
  const here = (e) => !!e.WAYLAND_DISPLAY || /^(unix)?:\d/.test(e.DISPLAY ?? '');
  if (here(base) || env.KNOCKPC_HELPER === 'desktop') return base;
  const systemctl = tool('systemctl');
  if (!systemctl || !runtime) return null;
  let listed;
  try { listed = execFileSync(systemctl, ['--user', 'show-environment'], { env: base, timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
  const found = {};
  for (const line of listed.split('\n')) {
    const [, name, value] = line.match(/^(DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|DBUS_SESSION_BUS_ADDRESS|XDG_SESSION_TYPE|XDG_CURRENT_DESKTOP)=(.*)$/) ?? [];
    if (name) found[name] = value;
  }
  if (!here(found)) return null;
  const merged = { ...base, ...found };
  if (!found.DISPLAY) delete merged.DISPLAY; // not the forwarded one next to the local session
  return merged;
}

const python = () => tool('python3'); // the system's: it is the one with python3-gi

/** Returns 'fine', 'closed' (it was open to others and now is not) or 'open' (could not be closed). */
export async function closeFolder(folder) {
  try {
    const before = statSync(folder);
    if (before.uid !== uid) return 'open'; // its owner can change what runs as us
    if (!(before.mode & 0o077)) return 'fine';
    chmodSync(folder, 0o700);
    return statSync(folder).mode & 0o077 ? 'open' : 'closed'; // some file systems ignore chmod
  } catch { return 'open'; }
}

/** What an owner without a screen needs to reach the owner page from their own computer. */
export function headlessHelp(url, env = process.env) {
  const { port } = new URL(url);
  const address = env.SSH_CONNECTION?.split(' ')[2] || hostname();
  return `KnockPC owner page: ${url}\n`
    + `No screen on this PC. On your own computer run this, keep it open, and open the address above there:\n`
    + `  ssh -N -L ${port}:127.0.0.1:${port} ${userInfo().username}@${address}`;
}

export default {
  name: 'linux',
  async prepare() {
    const py = python();
    if (!py || !await ok(py, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))'])) throw new Error('Python 3.8 or newer is needed: sudo apt install python3');
    const session = desktop();
    if (session) {
      if (!await ok(py, ['-c', 'import gi'], session)) throw new Error('The desktop helper needs python3-gi: sudo apt install python3-gi');
    } else if (!tool('tmux')) {
      // Not fatal: the plain shell works, but ends when the phone leaves and cannot be split.
      console.warn('tmux is not installed, so work stops when the phone leaves. To keep it running: sudo apt install tmux');
    }
  },
  /** `watching`: this viewer may only look, so its size must not change what the others see. */
  startHelper({ watching = false } = {}) {
    const session = desktop();
    const env = { ...(session ?? process.env), ...(watching && { KNOCKPC_WATCHING: '1' }) };
    return spawn(python() ?? '/usr/bin/python3', ['-E', '-s', `${root}helper/${session ? 'desktop' : 'terminal'}.py`], { stdio: ['pipe', 'pipe', 'pipe'], env });
  },
  /** Holds off sleep until kill(), or until this program ends, however it ends. */
  async stayAwake() {
    const inhibit = tool('systemd-inhibit'), cat = tool('cat');
    if (!inhibit || !cat) return null;
    // cat ends when its input closes, so nothing is left holding the PC awake.
    const child = spawn(inhibit, ['--what=sleep:idle', '--who=KnockPC', '--why=open to your phone', '--mode=block', cat], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', () => {});
    child.stdin.on('error', () => {});
    const refused = await new Promise((done) => {
      const wait = setTimeout(() => done(false), 500);
      for (const event of ['exit', 'error']) child.once(event, () => { clearTimeout(wait); done(true); });
    });
    if (refused) console.warn('This account may not keep the PC from sleeping. Turn automatic suspend off if it sleeps.');
    return refused ? null : { kill: () => child.stdin.end() };
  },
  closeFolder,
  openBrowser(url) {
    const session = desktop(), open = tool('xdg-open');
    if (!session || !open) return console.log(headlessHelp(url));
    execFile(open, [url], { env: session }, (e) => { if (e) console.log(`KnockPC owner page: ${url}`); });
  },
  /**
   * An abstract socket: only one process can listen, and the kernel frees it when that process dies,
   * so a crash leaves no file that would block the next start.
   */
  lockAddress: (id) => `\0knockpc-${uid}-${id}`,
  tunnelPlaces: ['/usr/bin/cloudflared', '/usr/local/bin/cloudflared', `${homedir()}/.local/bin/cloudflared`],
  // From https://pkg.cloudflare.com/ ("Any Debian Based Distribution"): Ubuntu and Debian.
  tunnelInstall: "sudo mkdir -p --mode=0755 /usr/share/keyrings && curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null && echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' | sudo tee /etc/apt/sources.list.d/cloudflared.list && sudo apt-get update && sudo apt-get install cloudflared",
  remoteDesktop: null,
  user: userInfo().username,
};
