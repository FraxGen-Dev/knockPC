# KnockPC

**English** · [한국어](README.ko.md)

Use your own PC from your phone, or from any other browser. You see the PC's screen and get a full keyboard, mouse buttons and a wheel under your thumbs.

- **Free.** No account anywhere, no domain, no port to open on the router.
- **Your own gate.** A sign-in with a password and an authenticator code stands in front. It runs on your PC and nowhere else.
- **Several at once.** Phone, tablet and another PC can look at the same screen together.
- **Five languages:** 한국어, English, 日本語, 中文, Русский. Each person picks their own language and keyboard.

| System | What you get | State |
|---|---|---|
| Windows 10, 11 | the desktop | used every day |
| Linux without a desktop (Ubuntu Server) | a terminal you can split (tmux) | tested on Ubuntu 24.04 |
| Linux with a desktop (X11, Wayland) | the desktop | new: not yet tried on a real desktop |
| macOS 13 or later | the desktop | new: not yet tried on a real Mac |

Reports for the last two are very welcome.

## Start

You need [Node.js](https://nodejs.org) 22 or newer and Cloudflare's free [cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/). The setup page shows the command for your system if it is missing.

```sh
git clone https://github.com/FraxGen-Dev/knockPC.git
cd knockPC
npm ci --omit=dev
```

Then start it: **KnockPC.vbs** on Windows, **KnockPC.command** on a Mac, **bin/knockpc** on Linux. A page opens and leads you through three steps:

1. Make the administrator account.
2. Scan a QR code with an authenticator app (Google Authenticator or any other).
3. Press **Open to the outside** and scan the address with the phone's camera.

The address is new each time you open it. On a server without a screen, see [docs/linux.md](docs/linux.md). Mac permissions are explained in [docs/mac.md](docs/mac.md), Linux desktops in [docs/linux-desktop.md](docs/linux-desktop.md).

## On the phone

- **The picture:** slide one finger to move the pointer. Two fingers zoom. The picture never clicks by itself.
- **Mouse:** left, wheel and right are real buttons. Hold left and slide on the picture to drag.
- **Keyboard:** a key goes in when the finger lifts, and repeats when held. Ctrl, Alt, Shift and Win can be held like real ones; a short tap keeps one down for the next key, two taps lock it.
- **fn:** shortcut buttons, including ones you make yourself.
- **Settings:** language, keyboard (US, Korean, Japanese JIS, Chinese, Russian), size (compact, tenkeyless, 101 keys, full), pointer speed, and your other signed-in devices.

Keys write what they show even when the PC is set to a different layout, for example a Japanese keyboard on a PC set to US.

## Managing

The administrator opens the PC like anyone else, and also gets a page to:

- see who is signed in, and disconnect one or all
- add people, with **view only** or **control**, each with their own password and authenticator
- read what happened: sign-ins, failures, changes
- start over from nothing

Anyone with **control** can do whatever you can do at the PC, including opening KnockPC's own folder. Give it only to people you would hand the PC to.

## How safe is it

- Password (scrypt) and a 6-digit code that works once. Wrong tries lock the sign-in for 10 minutes, then longer each time. Devices that signed in before are not locked out by strangers.
- After 15 minutes without use you are signed out. A notice with a countdown comes one minute before.
- Everything is served from your PC. The page loads nothing from other sites, and the setup page never leaves the PC.
- Cloudflare carries the traffic and decrypts it on its way, as with any Cloudflare tunnel. Do not use KnockPC where that is not acceptable.
- Quick tunnels are meant for testing and come [without any guarantee](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/).
- Use it only for PCs you own or may control. Company PCs usually need permission.

Found a hole? Please report it privately under **Security → Report a vulnerability**.

## Files

`data/` holds your accounts (passwords only as hashes, authenticator keys as they are), settings and log. Never share that folder. It is closed to other accounts of the PC at each start.

## Adding a system or a language

One file for a system: [docs/platform.md](docs/platform.md). One file for a language: copy `web/words/en.js`. `npm test` tells you what is missing.

## License

[MIT](LICENSE). Uses [ws](https://github.com/websockets/ws), [qrcode](https://github.com/soldair/node-qrcode), [xterm.js](https://github.com/xtermjs/xterm.js) and [IronRDP](https://github.com/Devolutions/IronRDP), installed through npm.
