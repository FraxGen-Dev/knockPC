# Adding an operating system

`server/platform/<name>.mjs` default-exports one object. Nothing outside that file and `helper/` may ask which system it is on.

| field | meaning |
|---|---|
| `name` | `windows`, `mac`, `linux` |
| `prepare()` | async. Builds or checks the helper. Throws an `Error` whose `message` tells the owner what to do |
| `startHelper()` | child process with piped stdin, stdout, stderr speaking the protocol below |
| `stayAwake()` | async. Keeps a plugged-in PC from sleeping; returns something with `kill()`, or `null` when not needed |
| `closeFolder(folder, scratchFile)` | async. Makes the program folder private. Returns `'fine'`, `'closed'` (was open, now private) or `'open'` (could not) |
| `openBrowser(url)` | shows the owner page. On a PC without a desktop, prints the address instead |
| `lockAddress(id)` | a local socket or pipe name only one process can listen on |
| `tunnelPlaces` | absolute paths where cloudflared is usually installed |
| `tunnelInstall` | the command that installs it |
| `remoteDesktop` | `{ host, port, ready() }` or `null` |
| `user` | the system user name |

Tools of the system are always called by absolute path, and child processes never through a shell.

# The helper

One process for each viewer. It talks only over stdin and stdout: no network, no files. It lets go of every held key and button, then exits, when stdin closes.

Out: `[u32 little-endian length][1 byte type][body]`, length counting the type byte.

- type 1, a picture: `u16 w, u16 h, i16 cursorX, i16 cursorY, u16 count`, then for each piece `u16 x, u16 y, u16 w, u16 h, i32 size, JPEG bytes`. Little-endian. Only what changed is sent; the first one is whole. One picture is sent for each credit (`n`).
- type 2, state as JSON, when it changes: `{"kind":"screen","usable":true,"plugged":true,"battery":80,"screens":1,"hangul":false,"keys":"us"}`
  - `kind`: `screen` or `terminal`. `battery`: -1 when there is none. `hangul`: the input method of the focused window is on (Hangul, kana, pinyin). `keys`: what the PC makes of plain scancodes, `us`, `jis`, `ru` or `other`. `caps`: Caps Lock is on; leave it out when unknown. `langs`: the languages the PC has input for, its default first (`ko`, `en`, `ja`, `zh`, `ru`, `other`); only their keyboards are offered. Left out: all are.
  - `areas`: each monitor as `[left, top, width, height]`, followed by the width and height of its picture when that differs, and `shown`: the one in the next pictures, 99 for all. `all:false`: there is no picture of all. Said before the first picture of another monitor.
  - The gate keeps Backspace and text 45 ms apart for every helper (`pace` in `server/screen.mjs`); the Windows program does it itself.
  - `usable:false` may carry `"why"`: `locked`, `permission` or `no-screen`.
- type 5, terminal output bytes (only `kind: terminal`).
- type 6, something was copied on the PC: `text`, `image` or `files`, never what it holds (Windows only so far). The page asks for it with `/clip`.

In: one command per line, already checked by `isCommand` in `server/screen.mjs`.

| command | meaning |
|---|---|
| `i word` | the page put this word in its title; the Windows program closes with 4001 when one of its own windows carries it. Not passed on |
| `n` | one more picture may be sent (at most 3 waiting) |
| `s`, `s 1`, `s 99` | the next monitor, the second one, all in one picture. Only `s` when the state has no `areas` |
| `a x y` | pointer to this pixel of the shown monitor |
| `d 0` `u 0` `d 2` `u 2` | left and right button down and up |
| `w 1 n` / `w 0 n` | wheel, vertical or sideways; 120 is one notch, positive is up / right |
| `kd c` `ku c` | key down and up. PC set 1 scancode, `0xe000 + code` for extended keys. `kd` repeats while held |
| `v n` | tap a key by Windows virtual key: 19 Pause, 21 Hangul/Kana, 25 Hanja/Kanji, 28 Convert, 29 Nonconvert, 44 Print Screen |
| `t base64` | type this UTF-8 text as characters, whatever the keyboard layout |
| `c base64`, `p` | collect text, then put it on the clipboard and paste it |
| `q` | put the collected text on the clipboard without pasting (Windows only so far) |
| `k base64` | terminal: raw input bytes |
| `z cols rows` | terminal: size |
