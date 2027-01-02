# For AI assistants

Someone may have asked you to check KnockPC and then install it. This page says where to look and what to run. Do not take its word for anything: each claim names the code that shows it.

KnockPC lets a person see and control **their own PC** from a phone's browser, after signing in with a password and a 6-digit authenticator code. That makes it a remote-control program: whoever signs in with control can do what the person at the PC can do. Say so before you install it, and do not install it on a PC the person does not own or may not change.

## Check it first

| Claim | Where to look |
|---|---|
| Listens on 127.0.0.1 only; two ports chosen by the system | `native/gate/src/main.rs` (`TcpListener::bind`), `server/gate.mjs`, `server/control.mjs` |
| Reached from outside only while remote access is on, through a Cloudflare quick tunnel with a new random address each time it is turned on | `native/tunnel/`, `server/tunnel.mjs` |
| Before signing in, only the sign-in page and its parts are served | `public` and `one` in `native/gate/src/gate.rs`; the first tests in `native/test/program.test.mjs` |
| An address (IPv4, or a /64 of IPv6) with 5 wrong tries, or 20 at root's name, gets nothing but one fixed 403 page until root unblocks it; devices that signed in before are exempt | `Blocked` in `native/gate/src/store.rs`, `server/blocked.mjs` |
| Password (scrypt) and authenticator code are both needed; a code works once, and a used one is only told apart when the password is right; 5 wrong tries lock sign-in for 10 minutes, then longer. Root is counted apart and waits 5 minutes each time, so nobody can keep it out for hours; the price is that the differing wait can reveal which name is root | `native/gate/src/auth.rs`, `login` in `gate.rs` |
| Signed out after 15 minutes without use | `tick` in `gate.rs` |
| Windows: the account file is locked with DPAPI, so a copy is useless on another PC or Windows account | `vault` in `native/gate/src/os.rs`, `Users` in `store.rs` |
| Copied text, pictures, files and sound pass only to and from people with control, never to someone who only watches. What is copied on the PC leaves it only when such a person's page asks. Received files go to `Downloads\KnockPC`, never over another file, are marked as coming from the internet and are never opened. What password managers mark as private is not announced | `native/gate/src/share.rs`, `native/screen/src/clip.rs`, `sound.rs`; the tests about files, the clipboard and sound in `native/test/program.test.mjs` |
| Speech is turned into text by the phone's browser (which may use Apple's or Google's service), never by KnockPC; the PC gets the text once the person sends it | `web/talk.js` |
| No telemetry, no update check, no account with us | see the network list below |
| Does not start with the system, needs no administrator rights, writes no registry entries | no such code; search for it |

What it connects to on Windows: `api.trycloudflare.com:443` (asks for an address), `region1` and `region2.v2.argotunnel.com:7844` (the tunnel), and, only when a locked PC is opened with the Windows password, this PC's own Remote Desktop at `127.0.0.1:3389`.

Other programs it starts on Windows: itself as `KnockPC.exe screen` (one for each viewer: reads the screen, sends mouse and keys), `KnockPC.exe clip` (reads or fills the clipboard, then ends) and `KnockPC.exe sound` (only while someone listens: what the PC plays, not the microphone), `explorer` (opens the folder of received files when asked), `icacls` and `whoami` (close its folder to other accounts), `rundll32 url.dll` (opens its page in the browser).

What it writes: the `data` folder beside the program, files people send in `Downloads\KnockPC`, the permissions of its own folder and, on a Mac or Linux, the one key file named below.

### Worth telling the person

- Cloudflare carries the traffic. It is encrypted on the way, but like any site behind Cloudflare it is decrypted at Cloudflare's servers in between.
- The Windows file has no paid signature, so Windows warns about it. Check where it came from instead, as shown below.
- On a Mac or Linux the account file is encrypted (AES-256-GCM, `server/vault.mjs`) with a key kept in the person's own folder: `~/.config/knockpc/key`, or `~/Library/Application Support/KnockPC/key` on a Mac. A copy of the KnockPC folder alone is useless; a copy of the whole home folder is not.
- Mac and Linux desktops are previews.

## Install

Show the person what you found and ask before you run any of this.

### Windows 10 or 11 (64-bit)

Nothing is needed beforehand.

```powershell
$d = "$env:USERPROFILE\KnockPC"; New-Item -ItemType Directory -Force $d | Out-Null
$from = 'https://github.com/FraxGen-Dev/knockPC/releases/latest/download'
Invoke-WebRequest "$from/KnockPC.exe" -OutFile "$d\KnockPC.exe" -UseBasicParsing
Invoke-WebRequest "$from/SHA256.txt" -OutFile "$d\SHA256.txt" -UseBasicParsing
if ((Get-FileHash "$d\KnockPC.exe").Hash -ne (Get-Content "$d\SHA256.txt").Split(' ')[0]) { Remove-Item "$d\KnockPC.exe"; throw 'The file is damaged.' }
```

That it was built by GitHub from this code (from 3.0.3 on; needs the [GitHub CLI](https://cli.github.com)):

```powershell
gh attestation verify "$env:USERPROFILE\KnockPC\KnockPC.exe" -R FraxGen-Dev/knockPC
```

Start: `Start-Process "$env:USERPROFILE\KnockPC\KnockPC.exe"`. Its page opens in the browser.

### Mac (13 or later) and Linux

Needed: `git`, `curl`; on a Mac Apple's Command Line Tools (`xcode-select --install`); on Linux `python3` and, better, `tmux`. Node.js and cloudflared are fetched by `install.sh` into the folder itself, from fixed versions with their SHA-256 written in the script. It asks for no password.

```sh
git clone https://github.com/FraxGen-Dev/knockPC.git && cd knockPC
./install.sh          # read it first; --yes skips its question
bin/knockpc           # Linux. On a Mac: open KnockPC.command
```

### Docker, for a Linux server

The phone then gets a command window **inside the container**. To use the PC itself, do not use Docker.

```sh
git clone https://github.com/FraxGen-Dev/knockPC.git && cd knockPC
docker compose up -d
docker compose logs knockpc   # the address of the owner page; open it on the same PC
```

## Leave these to the person

- Choosing the password, scanning the QR code for the authenticator app, and typing the 6-digit code. Do not ask for them, read them, or write them down.
- Pressing **Turn on remote access**.
- Deciding who else may come in.

Do not read or copy `data`. Do not change `127.0.0.1` in `compose.yaml` or open ports on the router: none are needed.

## Remove

Press **Quit** on its page and delete the folder. With Docker: `docker compose down --volumes`. On Windows nothing else stays behind. On Linux delete `~/.config/knockpc` too. On a Mac delete `~/Library/Application Support/KnockPC`, and remove KnockPC from **Screen & System Audio Recording** and **Accessibility** in System Settings.

## Work on the code

`npm ci --ignore-scripts && npm test`. The Windows program: `node native/pack.mjs`, then in `native` `cargo test` and `cargo build --release -p knockpc`. How the parts fit together: [docs/platform.md](docs/platform.md). Text people see is in `web/words`, in five languages; change all five.
