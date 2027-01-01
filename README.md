# KnockPC

**English** · [한국어](README.ko.md)

**Use your PC from your phone.** Scan a QR code, sign in, and your PC's screen is in your hand, with a real keyboard, mouse buttons and scrolling.

![Signing in on a phone, using the PC, and the shortcuts](docs/img/phone-en.png)

- **Free.** Nothing to sign up for and nothing to pay.
- **Nothing to install on the phone.** It opens in the browser you already have. Another PC or a tablet works too.
- **Light.** The first page your phone loads is about 125 KB, smaller than a single photo. The next version, now being made, waits on the PC in about 8 MB of memory.
- **Locked with your own password** and the 6-digit code from an authenticator app.
- **A new address every time you turn it on.** An old one that leaks is useless.
- **Several people or devices at once.**
- **Five languages:** 한국어, English, 日本語, 中文, Русский. Each person chooses their own language and keyboard.

## Does it work on my PC?

| Your PC | |
|---|---|
| Windows 10 or 11 | ✅ Works. Used every day. |
| Mac (macOS 13 or later) | 🧪 Preview |
| Linux with a desktop | 🧪 Preview |
| Linux without a screen (a server) | ✅ Works. You get a command window instead of a picture. |

If you try one of the 🧪 ones, please [tell us how it went](https://github.com/FraxGen-Dev/knockPC/issues).

## Getting started

**1. Install two free programs on the PC**

- [Node.js](https://nodejs.org) (version 22 or newer)
- [cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/), which connects your PC to the internet safely

**2. Get KnockPC**

Press the green **Code** button at the top of this page, then **Download ZIP**, and unpack it. Open a command window in that folder and type this once:

```
npm ci --omit=dev
```

**3. Start it**

| | Double-click |
|---|---|
| Windows | `KnockPC.vbs` |
| Mac | `KnockPC.command` |
| Linux | run `bin/knockpc` |

A page opens and shows you the rest: create your account, connect the authenticator app, and press **Turn on remote access**. Then scan the QR code with your phone's camera.

More help: [Mac](docs/mac.md) · [Linux with a desktop](docs/linux-desktop.md) · [Linux server](docs/linux.md)

## Using it on the phone

The first time, a moving hand shows you how. See it again under **More (···)**, **How to use**.

<img src="docs/img/tour-en.gif" width="300" alt="The moving tour shown the first time">

| You want to | Do this |
|---|---|
| Move the mouse | Slide one finger on the picture |
| Click | Press the left or right side of the mouse |
| Drag | Hold the left side of the mouse and slide on the picture |
| Scroll | Slide up or down on the wheel in the middle |
| See it bigger | Spread two fingers |
| Type | Use the keyboard at the bottom. It has Ctrl, Alt, F1 and the rest |
| Copy, paste, undo | Press **Shortcuts (the lightning bolt)**. You can add your own buttons there |
| Change language, keyboard or mouse speed | Press **More (···)** |

Touching the picture never clicks by accident.

## Letting other people in

Open **Users and history**. There you can add a person, choose **View only** or **View and control**, see who is connected, and sign anyone out.

> **View and control** is the same as letting someone sit at your PC. Give it only to people you trust.

## Is it safe?

- Nobody gets in without the password **and** the code from your phone. After several wrong tries the sign-in is locked for a while.
- If you do nothing for 15 minutes you are signed out. You are told one minute before.
- Your account is stored only on your PC.
- Everything is encrypted on the way and travels through the free tunnel of [Cloudflare](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/), a large internet company.
- Use it only on PCs that are yours. For a work PC, ask first.
- Never share the `data` folder. Your account is in it.

## Questions

**I forgot my password.** On the PC, open KnockPC and choose *Erase everything and start over* at the bottom.

**The phone cannot connect.** Check that the PC is on, connected to the internet, and that remote access is on. Scan the newest QR code, because the address changes.

**The PC is locked.** On Windows, press **Open with the Windows password**.

## For developers

How it is built and how to add a system: [docs/platform.md](docs/platform.md). To add a language, copy `web/words/en.js`. `npm test` runs the checks.

Found a security problem? Please do not write the details in a public issue. Use **Security → Report a vulnerability** if it is shown, or open an issue that only asks for a contact.

[MIT license](LICENSE). Uses [ws](https://github.com/websockets/ws), [qrcode](https://github.com/soldair/node-qrcode), [xterm.js](https://github.com/xtermjs/xterm.js) and [IronRDP](https://github.com/Devolutions/IronRDP).
