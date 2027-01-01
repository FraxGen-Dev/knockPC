// macOS 13 or later. The helper is built on this PC with Apple's Command Line Tools into a small signed app,
// so that the two privacy permissions belong to "KnockPC" and survive rebuilds. See docs/mac.md.
import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url)).replaceAll('\\', '/'); // backslashes only when tests run on Windows
export const BUNDLE_ID = 'app.knockpc.helper';
const SIGNER = 'KnockPC local signing';

const runTool = (tool, args) => new Promise((ok, no) => execFile(tool, args, { maxBuffer: 1 << 20, timeout: 300_000 }, (e, stdout = '', stderr = '') => (e ? no(new Error(`${tool} ${args[0]}: ${stderr.trim() || e.message}`)) : ok(stdout))));

export const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
  <key>CFBundleName</key><string>KnockPC</string>
  <key>CFBundleExecutable</key><string>KnockPC</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
</dict></plist>
`;

const certificateRequest = `[req]
distinguished_name = name
x509_extensions = signing
prompt = no
[name]
CN = ${SIGNER}
[signing]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
`;

/** The AC idle sleep time from `pmset -g custom`, in minutes; null when it cannot be read. */
export function pluggedSleepMinutes(text) {
  const ac = text.split(/^AC Power:/m)[1]?.split(/^\S/m)[0];
  const found = ac?.match(/^\s*sleep\s+(\d+)/m);
  return found ? Number(found[1]) : null;
}

export function makeMac({ run = runTool, fs = nodeFs, start = spawn, env = process.env, arch = process.arch, data = `${root}data/`, say = console.log } = {}) {
  const source = `${root}helper/Screen.swift`;
  const app = `${data}KnockPC.app`;
  const exe = `${app}/Contents/MacOS/KnockPC`;
  const keychain = `${data}sign.keychain-db`;
  const passFile = `${data}sign.pass`;

  /** The SHA-1 of our own certificate, made on first use and kept, so every rebuild is the same program to macOS. */
  async function identity() {
    const security = (...args) => run('/usr/bin/security', args);
    const find = async () => (await security('find-identity', '-p', 'codesigning', keychain)).match(new RegExp(`([0-9A-F]{40}) "${SIGNER}"`))?.[1];
    if (fs.existsSync(keychain) && fs.existsSync(passFile)) {
      const password = fs.readFileSync(passFile, 'utf8');
      await security('unlock-keychain', '-p', password, keychain);
      const found = await find();
      if (found) return found;
    }
    // The password only guards a key that can do nothing but sign this helper.
    const password = randomBytes(24).toString('hex');
    const work = `${data}sign-new`;
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(keychain, { force: true });
    fs.mkdirSync(work, { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(`${work}/request.cnf`, certificateRequest);
      const openssl = (...args) => run('/usr/bin/openssl', args); // Apple's LibreSSL: its p12 files can be imported
      await openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650', '-config', `${work}/request.cnf`, '-keyout', `${work}/key.pem`, '-out', `${work}/cert.pem`);
      await openssl('pkcs12', '-export', '-inkey', `${work}/key.pem`, '-in', `${work}/cert.pem`, '-out', `${work}/id.p12`, '-passout', `pass:${password}`);
      await security('create-keychain', '-p', password, keychain);
      await security('set-keychain-settings', keychain); // no automatic locking
      await security('unlock-keychain', '-p', password, keychain);
      await security('import', `${work}/id.p12`, '-k', keychain, '-P', password, '-T', '/usr/bin/codesign');
      await security('set-key-partition-list', '-S', 'apple-tool:,apple:', '-s', '-k', password, keychain);
      fs.writeFileSync(passFile, password, { mode: 0o600 });
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
    const made = await find();
    if (!made) throw new Error('the new certificate is not in the keychain');
    return made;
  }

  async function codesign(bundle) {
    const sign = (...how) => run('/usr/bin/codesign', ['--force', '--identifier', BUNDLE_ID, ...how, bundle]);
    try {
      const id = await identity();
      // codesign looks for identities in the user's keychain list: ours is added for this one call only.
      const list = [...(await run('/usr/bin/security', ['list-keychains', '-d', 'user'])).matchAll(/"([^"]+)"/g)].map((m) => m[1]);
      const setList = (all) => run('/usr/bin/security', ['list-keychains', '-d', 'user', '-s', ...all]);
      if (list.length) await setList([...list.filter((k) => k !== keychain), keychain]);
      try { await sign('--sign', id, '--keychain', keychain); } finally {
        if (list.length) await setList(list.filter((k) => k !== keychain));
      }
    } catch (e) {
      say(`Warning: could not sign with a local certificate (${e.message}). macOS will ask for the permissions again after every update.`);
      await sign('--sign', '-');
    }
  }

  async function build() {
    try { await run('/usr/bin/xcode-select', ['-p']); } catch {
      throw new Error("Apple's Command Line Tools are needed once, to build the screen helper. Run  xcode-select --install  in Terminal, then start KnockPC again.");
    }
    const next = `${data}next/KnockPC.app`;
    fs.rmSync(`${data}next`, { recursive: true, force: true });
    fs.mkdirSync(`${next}/Contents/MacOS`, { recursive: true });
    fs.writeFileSync(`${next}/Contents/Info.plist`, infoPlist);
    try {
      await run('/usr/bin/xcrun', ['swiftc', '-O', '-swift-version', '5', '-target', `${arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macos13.0`, '-o', `${next}/Contents/MacOS/KnockPC`, source]);
    } catch (e) {
      throw new Error(`The screen helper did not build. It needs macOS 13 or later and current Command Line Tools (Software Update).\n${e.message.slice(-2000)}`);
    }
    await codesign(next);
    fs.rmSync(app, { recursive: true, force: true });
    fs.renameSync(next, app);
    fs.rmSync(`${data}next`, { recursive: true, force: true });
  }

  return {
    name: 'mac',
    async prepare() {
      if (!fs.existsSync(exe) || fs.statSync(source).mtimeMs > fs.statSync(exe).mtimeMs) {
        fs.mkdirSync(data, { recursive: true });
        await build();
      }
      if (env.KNOCKPC_NO_ASK) return;
      // Asked here, once for each start, not every time somebody connects. macOS only asks for what is missing.
      try {
        const got = JSON.parse(await run(exe, ['ask']));
        if (!got.screen || !got.accessibility) say('KnockPC needs permission: System Settings > Privacy & Security > "Screen & System Audio Recording" and "Accessibility", turn KnockPC on, then reload the page on the phone.');
      } catch (e) { say(`Could not check the permissions: ${e.message}`); }
    },
    startHelper: () => start(exe, [], { stdio: ['pipe', 'pipe', 'pipe'] }),
    async stayAwake() {
      const minutes = pluggedSleepMinutes(await run('/usr/bin/pmset', ['-g', 'custom']).catch(() => ''));
      if (minutes === 0) return null; // never sleeps by itself: nothing to run
      // -s holds only on mains power; -w ends it when this program ends.
      return start('/usr/bin/caffeinate', ['-s', '-w', String(process.pid)], { stdio: 'ignore' }).on('error', () => {});
    },
    async closeFolder(folder) {
      const path = folder.replace(/\/+$/, '') || '/';
      const open = () => (fs.statSync(path).mode & 0o077) !== 0;
      if (!open()) return 'fine';
      try { fs.chmodSync(path, 0o700); } catch { return 'open'; }
      return open() ? 'open' : 'closed';
    },
    openBrowser: (url) => execFile('/usr/bin/open', [url], (e) => { if (e) say(url); }),
    lockAddress(id) {
      // A socket file has at most 103 characters, and stays behind after a crash: remove it if nobody answers.
      const path = `${tmpdir().replace(/\/+$/, '')}/knockpc-${id.slice(0, 24)}.sock`;
      if (fs.existsSync(path)) {
        const probe = "require('node:net').connect(process.argv[1]).on('connect',()=>process.exit(0)).on('error',(e)=>process.exit(e.code==='ECONNREFUSED'?3:0))";
        if (spawnSync(process.execPath, ['-e', probe, path], { timeout: 3000 }).status === 3) fs.rmSync(path, { force: true });
      }
      return path;
    },
    tunnelPlaces: ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared'], // Apple silicon, Intel
    tunnelInstall: 'brew install cloudflared',
    remoteDesktop: null, // macOS has no RDP server, and a locked screen is opened at the Mac
    user: userInfo().username,
  };
}

export default makeMac();
