# KnockPC

**English** · [한국어](README.ko.md)

**Use your PC from your phone.** Scan a QR code, sign in, and your PC's screen is in your hand, with a real keyboard, mouse buttons and scrolling.

![Signing in on a phone, using the PC, and the shortcuts](docs/img/phone-en.png)

- **Free.** Nothing to sign up for and nothing to pay.
- **No KnockPC app on the phone.** It opens in the browser you already have. Another PC or a tablet works too.
- **Light.** The first page your phone loads is about 100 KB, smaller than a single photo. On Windows, KnockPC waits in about 9 MB of memory.
- **One file on Windows.** Download it and double-click. No setup and nothing else to install.
- **Locked twice:** your own password, and the 6-digit code from an authenticator app. A leaked password alone lets nobody in.
- **A new address every time you turn it on.** An old one that leaks is useless.
- **Copy here, paste there.** Text, pictures and files go both ways, and you can hear the PC's sound. (Windows PCs)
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

**First, you need an authenticator app on your phone.** It is a free app that shows the 6-digit code for signing in. If you already use one, keep it.

- **iPhone:** use the built-in **Passwords** app (iOS 18 or later), or get [Google Authenticator](https://apps.apple.com/app/google-authenticator/id388497605).
- **Android:** get [Google Authenticator](https://play.google.com/store/apps/details?id=com.google.android.apps.authenticator2).

### Windows

1. **[Download KnockPC.exe](https://github.com/FraxGen-Dev/knockPC/releases/latest/download/KnockPC.exe)** and put it in a folder of its own.
2. Double-click it. If Windows says it protected your PC, press **More info**, then **Run anyway**. It says so for new programs that few people have used yet.
3. A page opens and shows you the rest: create your account, connect the authenticator app, and press **Turn on remote access**.
4. Scan the QR code with your phone's camera, sign in, and press **View the PC**.

### Mac and Linux

Paste these into a command window, one after another.

```sh
git clone https://github.com/FraxGen-Dev/knockPC.git
cd knockPC
./install.sh
```

It gets what is needed into this folder only, and shows you what before it asks. Then double-click `KnockPC.command` on a Mac, or run `bin/knockpc` on Linux. The page that opens shows you the rest.

### Docker (a Linux server)

```sh
git clone https://github.com/FraxGen-Dev/knockPC.git
cd knockPC
docker compose up -d
docker compose logs knockpc
```

Open the address it shows in a browser on that PC. With Docker the phone gets a **command window inside the container**. To see the PC's own screen, install it as above instead.

### What you need beforehand

| | Needed | How to get it |
|---|---|---|
| Phone | an authenticator app | the built-in **Passwords** app on an iPhone, Google Authenticator on Android |
| Windows 10 or 11 (64-bit) | nothing | |
| Mac | Apple's Command Line Tools | `xcode-select --install` |
| | Node.js 22 or newer, cloudflared | `./install.sh` gets them |
| Linux | python3, tmux, git, curl | `sudo apt install python3 tmux git curl` |
| | Node.js 22 or newer, cloudflared | `./install.sh` gets them |
| Docker | Docker with Compose | [Install Docker](https://docs.docker.com/engine/install/) |

More help: [Mac](docs/mac.md) · [Linux with a desktop](docs/linux-desktop.md) · [Linux server](docs/linux.md)

## Let your AI check and install it

Paste this to the AI you use.

```text
I want to install https://github.com/FraxGen-Dev/knockPC on my PC.
First read AGENTS.md and check what it says against the actual code.
Tell me about any risk in plain words, and install it only after I agree.
I will enter the password, the QR code and the 6-digit code myself.
```

What the AI needs is in [AGENTS.md](AGENTS.md): what KnockPC connects to, what it keeps, and where in the code to look.

## Using it on the phone

The first time, a moving hand shows you how. See it again under **More (···)**, **How to use**.

<img src="docs/img/tour-en.gif" width="300" alt="The moving tour shown the first time">

| You want to | Do this |
|---|---|
| Move the mouse | Slide one finger on the picture |
| Click | Press the left or right side of the mouse |
| Drag | Hold the left side of the mouse and slide on the picture |
| Use a PC with several monitors | Press a number in the corner, or push the mouse on over the edge. Next time it opens with the one you used last |
| Scroll | Slide up or down on the wheel in the middle |
| See it bigger | Spread two fingers |
| Type | Use the keyboard at the bottom. It has Ctrl, Alt, F1 and the rest. Under **More (···)** you can switch to your phone's own keyboard |
| Reach the keys with one thumb | The keys pressed most are larger on the right, and Esc and Ctrl are there a second time |
| Speak instead of typing | Press the **microphone**, speak, look it over, then press **Type it + Enter** |
| Copy, paste, undo | Press **Shortcuts (the lightning bolt)**. You can add your own buttons there |
| Send photos or files to the PC | Press **Share (the two arrows)**. They land in **Downloads > KnockPC**, ready to be pasted |
| Take what you copied on the PC | Press **Copy** or **Get** when it appears, or open **Share** |
| Hear the PC | Turn it on under **Share** |
| Change language, keyboard or mouse speed | Press **More (···)** |
| Stop looking at the PC | Press **More (···)**, then **Leave** |

Touching the picture never clicks by accident.

**From another PC,** Ctrl+C and Ctrl+V reach across as if both were one PC, and you can drop files onto the picture. Whole folders cannot be sent. **Share** works when the PC you use runs Windows.

## Letting other people in

Open **Manage users**. There you can add a person, choose **View only** or **View and control**, see who is connected, and sign anyone out.

> **View and control** is the same as letting someone sit at your PC. Give it only to people you trust.

## Is it safe?

- Nobody gets in without the password **and** the code from your phone. A device that goes wrong 5 times is blocked until the owner unblocks it in the settings. The owner is never kept out for long: 5 wrong tries mean a wait of 5 minutes.
- Search engines and bots are told to stay away (`robots.txt`), and without signing in there is nothing to find.
- If you do nothing for 15 minutes you are signed out. You are told one minute before.
- Your account is stored only on your PC. Nothing about your use is collected or sent.
- Everything is encrypted on the way and travels through the free tunnel of [Cloudflare](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/), a large internet company.
- Only people with **View and control** can copy, move files or hear the sound. Files you send are never opened by KnockPC, and the history shows which ones went where.
- When you speak, your phone's browser turns it into text, usually with the help of its maker (Apple or Google). KnockPC gets only the text, and only after you send it.
- Use it only on PCs that are yours. For a work PC, ask first.
- The account file is locked. Someone who takes the whole KnockPC folder cannot open it.
- A Windows PC does not show its own screen to itself. Opened there, you can only manage people.

## Questions

**I forgot my password.** On the PC, quit KnockPC, delete `config.json` in the `data` folder inside the KnockPC folder, and open it again. All accounts are removed and setup starts over.

**The phone cannot connect.** Check that the PC is on, connected to the internet, and that remote access is on. Scan the newest QR code, because the address changes.

**How do I update?** (Windows, from 3.0.2 on) Leave KnockPC running and put the new file in the same folder; if the name is taken, choose *Keep both files*. Double-click the new one: the address and everyone's sign-in carry on. Then delete the old file.

**Can I move KnockPC to another PC?** Accounts do not move. Download it there and start fresh.

**The PC is locked.** On Windows, press **Open with the Windows password**.

## For developers

How it is built and how to add a system: [docs/platform.md](docs/platform.md). To add a language, copy `web/words/en.js`. `npm test` runs the checks. The Windows program is in `native` and is built by [GitHub itself](.github/workflows/release.yml) from this code: `npm ci`, `node native/pack.mjs`, then `cargo build --release -p knockpc` in `native`.

Found a security problem? Please do not write the details in a public issue. Use **Security → Report a vulnerability** if it is shown, or open an issue that only asks for a contact.

[MIT license](LICENSE). Uses [ws](https://github.com/websockets/ws), [qrcode](https://github.com/soldair/node-qrcode), [xterm.js](https://github.com/xtermjs/xterm.js), [IronRDP](https://github.com/Devolutions/IronRDP), [Pretendard](https://github.com/orioncactus/pretendard) and [Noto Sans SC](https://github.com/notofonts/noto-cjk). The Windows tunnel follows [cloudflared](https://github.com/cloudflare/cloudflared); KnockPC is not made by Cloudflare.
