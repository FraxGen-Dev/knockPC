// What each person chose for themselves: language, keyboard, pointer speed, shortcut buttons.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { checkShortcuts } from './shortcuts.mjs';
import { Told } from './told.mjs';
import { plain } from './users.mjs';

export const LANGS = ['ko', 'en', 'ja', 'zh', 'ru'];
const ALLOWED = {
  lang: (v) => LANGS.includes(v),
  layout: (v) => ['us', 'kr', 'jp', 'jpk', 'cn', 'ru'].includes(v),
  keys: (v) => ['pc', 'phone'].includes(v),
  size: (v) => ['compact', 'tkl', '101', 'full'].includes(v),
  speed: (v) => Number.isInteger(v) && v >= 1 && v <= 10,
  seenTouch: (v) => v === true, // the first-time tour. Kept here: the address changes, so the browser forgets
  seenMouse: (v) => v === true,
};

/** `old` holds choices from before they belonged to a person; whoever has none yet starts with them. */
export function createPrefs(path, old = {}) {
  let all = {};
  if (path && existsSync(path)) try { all = JSON.parse(readFileSync(path, 'utf8')); } catch { /* choices only: start over */ }
  const save = () => {
    if (!path) return;
    writeFileSync(`${path}.new`, JSON.stringify(all));
    renameSync(`${path}.new`, path);
  };
  const of = (user) => (Object.hasOwn(all, plain(user)) ? all[plain(user)] : {});
  return {
    get: (user) => ({ speed: 5, ...old, ...of(user) }),
    set(user, change) {
      const next = { ...of(user) };
      for (const [name, value] of Object.entries(change)) {
        if (name === 'shortcuts') next.shortcuts = checkShortcuts(value);
        else if (Object.hasOwn(ALLOWED, name) && ALLOWED[name](value)) next[name] = value;
        else throw new Told('bad');
      }
      all = { ...all, [plain(user)]: next };
      save();
    },
    remove(user) { if (Object.hasOwn(all, plain(user))) { delete all[plain(user)]; save(); } },
    reset() { all = {}; old = {}; if (path) rmSync(path, { force: true }); },
  };
}
