// The program folder holds the sign-in secrets and the code that runs as the owner, so nobody else on this PC may open or change it.
import { execFile } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { promisify } from 'node:util';

const run = promisify(execFile);
// Full paths: another program of the same name may come first in PATH.
const tools = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\`;
const quiet = { windowsHide: true };
const SYSTEM = ['SY', 'BA', 'LA', 'CO', 'OW', 'S-1-5-18', 'S-1-5-32-544', 'S-1-3-0', 'S-1-3-4'];

/** Accounts let in by a Windows permission text, other than the owner and the system itself. */
export function strangers(sddl, me) {
  const rules = sddl.slice(sddl.indexOf('D:')).match(/\([^)]*\)/g) ?? [];
  return rules.map((r) => r.slice(1, -1).split(';')).filter((r) => r[0] === 'A' && r[5] !== me && !SYSTEM.includes(r[5])).map((r) => r[5]);
}

/** Returns 'fine', 'closed' (it was open to others and now is not) or 'open' (could not be closed). */
export async function closeFolder(folder, scratch) {
  const path = folder.replace(/[\\/]+$/, '');
  const me = (await run(`${tools}whoami.exe`, ['/user', '/fo', 'csv', '/nh'], quiet)).stdout.match(/S-1-[\d-]+/)[0];
  const others = async () => {
    try {
      await run(`${tools}icacls.exe`, [path, '/save', scratch], quiet);
      return strangers(readFileSync(scratch, 'utf16le'), me);
    } finally { rmSync(scratch, { force: true }); }
  };
  const found = await others();
  if (!found.length) return 'fine';
  await run(`${tools}icacls.exe`, [path, '/inheritance:r', '/grant:r', `*${me}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'], quiet);
  const named = { BU: 'S-1-5-32-545', AU: 'S-1-5-11', WD: 'S-1-1-0', IU: 'S-1-5-4', BG: 'S-1-5-32-546' };
  for (const sid of new Set(await others())) await run(`${tools}icacls.exe`, [path, '/remove:g', `*${named[sid] ?? sid}`], quiet);
  return (await others()).length ? 'open' : 'closed';
}
