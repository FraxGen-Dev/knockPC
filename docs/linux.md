# KnockPC on Linux

Written for Ubuntu and Debian. Two helpers, picked each time someone connects:

- a graphical session of your user is running: the phone sees the desktop (`helper/desktop.py`)
- no desktop: the phone gets a terminal (`helper/terminal.py`), which can be split

`KNOCKPC_HELPER=terminal` or `desktop` picks one by hand.

## Install

```sh
sudo apt install python3 tmux        # python3-gi as well on a PC with a desktop
```

The short way, in the KnockPC folder: `./install.sh`. It puts Node.js and cloudflared into `.tools` there, without a password. Then `bin/knockpc`.

The long way, with your system's own packages: you need [Node.js](https://nodejs.org/en/download) 22 or newer, and cloudflared from Cloudflare's [package repository](https://pkg.cloudflare.com/):

```sh
sudo mkdir -p --mode=0755 /usr/share/keyrings
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' | sudo tee /etc/apt/sources.list.d/cloudflared.list
sudo apt-get update && sudo apt-get install cloudflared
```

Then, in the KnockPC folder:

```sh
npm ci --omit=dev --ignore-scripts
bin/knockpc
```

Run it as your own user, not as root. The folder is closed to other accounts (mode 700).

## A PC without a screen

KnockPC prints the address of its owner page. That page only answers on the PC itself, so on your own computer forward the port with the `ssh -N -L ...` line printed under the address, then open the address in your browser. The number of the port changes at each start.

To keep KnockPC running after you log out of ssh, start it inside tmux (`tmux new -s host`, then `bin/knockpc`).

## The terminal

- It is tmux on a socket of its own (`tmux -L knockpc`), session `main`. Your work goes on when the phone leaves, and every device sees the same. From the PC: `tmux -L knockpc attach`.
- Your `~/.tmux.conf` applies. KnockPC adds its own keys for the buttons and for scrolling, turns titles on, and sets `assume-paste-time` to 0, on that socket only.
- Slide one finger to go through the history, pinch to change the letter size.
- The keyboard drawn on the page types a US layout. For Korean and other text made by an input method, use the phone's own keyboard.
- Without tmux you get your login shell. It ends when the phone leaves, and it cannot be split.

## Sleep

While open, KnockPC asks systemd not to suspend. Some setups refuse this to an account that is not logged in at the PC itself (it says so); turn automatic suspend off there.

## Tests

`node --test test/linux.test.mjs` uses a tmux socket in a temporary folder and leaves your sessions alone.
