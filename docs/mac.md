# macOS

Status: written without a Mac. The CI workflow compiles and tests what needs no permission; screen capture, input and the permission dialogs have never run. See the checklist at the end.

## Setup

1. macOS 13 or later, Apple silicon or Intel.
2. Apple's Command Line Tools: `xcode-select --install`.
3. `./install.sh` in the program folder. It puts Node.js and cloudflared into `.tools` there. (Or bring your own Node.js 22 or later and `brew install cloudflared`, then `npm ci --omit=dev`.)
4. Double click `KnockPC.command`. A downloaded zip is quarantined by Gatekeeper: allow it under System Settings > Privacy & Security ("Open Anyway"). A `git clone` is not.
5. Turn **KnockPC** on under System Settings > Privacy & Security, in both **Screen & System Audio Recording** and **Accessibility**. Reload the page on the phone.

## How the permissions are kept

- The helper is built into `data/KnockPC.app` (bundle id `app.knockpc.helper`). A bundle, because macOS 26.1 stopped listing plain executables in the Screen Recording settings.
- It is signed with a certificate made on your Mac and kept in `data/sign.keychain-db` (password in `data/sign.pass`). macOS then recognises a rebuilt helper as the same program. An ad-hoc signature would change with every build and lose the approval. The certificate is not trusted for anything and is never added to the system's trust settings. While signing, the keychain is added to your keychain list and removed again. Anyone who can read `data` could sign a program that inherits the approval, so the folder is closed to other users (mode 700).
- macOS charges a child process's permissions to whatever started it (Terminal, for example). The helper therefore restarts itself "disclaimed" so that KnockPC is what you approve. This uses an undocumented call (`responsibility_spawnattrs_setdisclaim`, also used by LLDB, Chromium and Firefox). If it ever disappears, approve the program that starts node instead.
- macOS 15 and later also ask from time to time (about monthly) whether KnockPC may still record the screen. The question appears on the Mac itself.
- Deleting `data` makes a new certificate: remove the old KnockPC entries from both lists (or `tccutil reset ScreenCapture app.knockpc.helper` and `tccutil reset Accessibility app.knockpc.helper`) and approve again.

## Keyboard

A PC keyboard plugged into a Mac behaves this way, and so does the phone keyboard:

| phone | Mac |
|---|---|
| Ctrl | Control |
| Alt | Option |
| Win | Command |
| 한/영 (21) | Japanese: Eisu / Kana keys. Otherwise Control+Space, which must be enabled under Keyboard > Keyboard Shortcuts > Input Sources |
| 한자 (25) | Option+Return |
| Convert, Nonconvert (28, 29) | Kana, Eisu |
| PrtSc | Command+Shift+3 |

So copy and paste are **Win**+C and **Win**+V. Shortcut buttons that assume Ctrl are Windows shortcuts. Paste from the phone uses Command+V.

## Limits

- A locked Mac cannot be seen or opened (`why: locked`). There is no remote desktop fallback.
- Caps Lock and Scroll Lock do nothing or little; Pause does nothing.
- The picture of a Retina display is scaled to at most 2560 pixels on the long side. No sound.
- The Mac is kept from idle sleep only on mains power. A closed lid still sleeps.

## First run on a real Mac

1. `KnockPC.command` builds without errors; `codesign -d -r- data/KnockPC.app` shows a certificate (`certificate leaf` or `root`), not `cdhash`.
2. Both prompts appear and name KnockPC, not Terminal or node. Both lists show KnockPC.
3. A phone sees the screen; a still screen sends nothing (watch the traffic); moving the pointer still updates.
4. Taps land where aimed, on a Retina and on a second monitor. Double click and drag work.
5. Scroll direction, vertical and sideways, with "Natural scrolling" both on and off.
6. Ctrl+C in Terminal, Win+C / Win+V, Win+Tab, Ctrl+arrows (Spaces), a held arrow repeating.
7. Korean, Japanese, Chinese and Russian: the 한/영 key, the indicator on the phone, typed and pasted text while an input method is on.
8. Lock the screen: the phone says so. Unlock: the picture returns.
9. Touch `helper/Screen.swift` and restart: no new permission prompt.
10. Close the Terminal window: KnockPC keeps running. Quit from its page: no `KnockPC` or `caffeinate` process remains.
