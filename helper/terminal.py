#!/usr/bin/env python3
"""The helper for a PC without a desktop: a terminal instead of a picture. See docs/platform.md.

Runs tmux (socket "knockpc", session "main") on a pty, so the work goes on when the phone leaves and
several devices see the same. Without tmux it runs the login shell, which ends with the connection.
Python 3.8+, standard library only, no network, no files written.
"""
import base64
import errno
import fcntl
import json
import os
import pwd
import select
import shutil
import signal
import struct
import sys
import termios
import time

SOCKET = os.environ.get("KNOCKPC_TMUX_SOCKET", "knockpc")
HIGH = 256 * 1024  # waiting output above this: the pty is not read, so the program in it waits
MOST_IN = 1 << 20  # waiting input above this is dropped
MOST_PASTE = 400000

# Keys of our own that tmux is told about, so the page's buttons work whatever prefix the owner set.
KEY = "\x1b[57%02d~"
SPLIT_RIGHT, SPLIT_DOWN, NEXT_PANE, ZOOM, UP, DOWN, LEAVE = range(1, 8)  # terminal.js sends the first four


def tmux_command(tmux):
    here = "#{pane_current_path}"
    binds = [
        (SPLIT_RIGHT, ["split-window", "-h", "-c", here]),
        (SPLIT_DOWN, ["split-window", "-v", "-c", here]),
        (NEXT_PANE, ["select-pane", "-t", ":.+"]),
        (ZOOM, ["resize-pane", "-Z"]),
        # a full-screen program gets arrows, anything else its history
        (UP, ["if-shell", "-F", "#{alternate_on}", "send-keys Up", "copy-mode -e ; send-keys -X scroll-up"]),
        (DOWN, ["if-shell", "-F", "#{alternate_on}", "send-keys Down", "refresh-client -S"]),
        (LEAVE, ["refresh-client", "-S"]),
    ]
    args = [tmux, "-u", "-L", SOCKET, "start-server"]
    for number, command in binds:
        args += [";", "set-option", "-s", "user-keys[%d]" % number, KEY % number]
        args += [";", "bind-key", "-n", "User%d" % number] + command
    for table in ("copy-mode", "copy-mode-vi"):
        for number, action in ((UP, "scroll-up"), (DOWN, "scroll-down"), (LEAVE, "cancel")):
            args += [";", "bind-key", "-T", table, "User%d" % number, "send-keys", "-X", action]
    # keys that arrive together would be taken for a paste, and our own keys then not for keys
    args += [";", "set-option", "-g", "assume-paste-time", "0"]
    # full colour (tmux 3.2 and newer; -q lets older ones go on)
    args += [";", "set-option", "-sq", "terminal-features[90]", "xterm-256color:RGB"]
    args += [";", "set-option", "-g", "set-titles", "on", ";", "set-option", "-g", "set-titles-string", "#{pane_current_command}"]
    args += [";", "new-session", "-A", "-s", "main"]
    # someone who only watches must not shrink the screen of the one working (tmux 3.2 and newer)
    return args + (["-f", "ignore-size"] if os.environ.get("KNOCKPC_WATCHING") else [])


# PC set 1 scancodes on a US keyboard
PLAIN, SHIFTED, LETTERS = {}, {}, set()
for first, plain, shifted in ((2, "1234567890-=", "!@#$%^&*()_+"), (16, "qwertyuiop[]", "QWERTYUIOP{}"),
                              (30, "asdfghjkl;'`", 'ASDFGHJKL:"~'), (43, "\\zxcvbnm,./", "|ZXCVBNM<>?")):
    for i, (a, b) in enumerate(zip(plain, shifted)):
        PLAIN[first + i], SHIFTED[first + i] = a, b
        if a.isalpha():
            LETTERS.add(first + i)
for code, char in ((57, " "), (55, "*"), (74, "-"), (78, "+"), (0xE035, "/"), (86, "\\"), (71, "7"), (72, "8"), (73, "9"),
                   (75, "4"), (76, "5"), (77, "6"), (79, "1"), (80, "2"), (81, "3"), (82, "0"), (83, ".")):
    PLAIN[code] = SHIFTED[code] = char
SHIFTED[86] = "|"
ARROWS = {0xE048: "A", 0xE050: "B", 0xE04D: "C", 0xE04B: "D", 0xE047: "H", 0xE04F: "F"}
TILDE = {0xE052: 2, 0xE053: 3, 0xE049: 5, 0xE051: 6, 63: 15, 64: 17, 65: 18, 66: 19, 67: 20, 68: 21, 87: 23, 88: 24}
F1_4 = {59: "P", 60: "Q", 61: "R", 62: "S"}
SHIFT, ALT, CTRL, CAPS = (42, 54), (56, 0xE038), (29, 0xE01D), 58


def key_bytes(code, held, caps=False, application=False):
    """What a terminal receives for this key while those modifiers are down."""
    shift, alt, ctrl = (any(c in held for c in group) for group in (SHIFT, ALT, CTRL))
    mod = 1 + shift + 2 * alt + 4 * ctrl
    if code in ARROWS:
        if mod > 1:
            return "\x1b[1;%d%s" % (mod, ARROWS[code])
        return ("\x1bO" if application else "\x1b[") + ARROWS[code]
    if code in F1_4:
        return "\x1b[1;%d%s" % (mod, F1_4[code]) if mod > 1 else "\x1bO" + F1_4[code]
    if code in TILDE:
        return "\x1b[%d;%d~" % (TILDE[code], mod) if mod > 1 else "\x1b[%d~" % TILDE[code]
    lead = "\x1b" if alt else ""
    if code == 1:
        return lead + "\x1b"
    if code == 14:
        return lead + ("\x08" if ctrl else "\x7f")
    if code == 15:
        return "\x1b[Z" if shift else lead + "\t"
    if code in (28, 0xE01C):
        return lead + "\r"
    char = (SHIFTED if shift != (caps and code in LETTERS) else PLAIN).get(code)
    if char is None:
        return ""
    if ctrl:
        if char == " " or char in "2@`":
            char = "\x00"
        elif "a" <= char.lower() <= "z" or char in "[\\]{|}^_":
            char = chr(ord(char.upper()) & 0x1F)
        elif char in "-/?":
            char = "\x1f" if char != "?" else "\x7f"
        elif char == "6":
            char = "\x1e"
    return lead + char


def clean(text):
    """Pasted text is only text: no escape or control bytes that could end the paste or act as keys."""
    text = text.replace("\r\n", "\r").replace("\n", "\r")
    return "".join(c for c in text if c in "\t\r" or (c >= " " and not "\x7f" <= c <= "\x9f"))


def power():
    base, plugged, battery = "/sys/class/power_supply", None, -1
    try:
        for name in os.listdir(base):
            def read(what):
                try:
                    with open("%s/%s/%s" % (base, name, what)) as f:
                        return f.read().strip()
                except OSError:
                    return ""
            kind = read("type")
            if kind == "Battery" and read("scope") != "Device" and read("capacity").isdigit():
                battery = int(read("capacity"))
                if plugged is None and read("status") == "Discharging":
                    plugged = False
            elif kind == "Mains" and read("online"):
                plugged = plugged or read("online") == "1"
    except OSError:
        pass
    return (True if plugged is None else plugged), battery


class Terminal:
    def __init__(self):
        self.tmux = shutil.which("tmux", path="/usr/bin:/bin:/usr/local/bin")
        self.pid = self.fd = None
        self.size = (80, 24)
        self.out, self.typed = bytearray(), bytearray()
        self.held, self.caps = set(), False
        self.bracketed = self.application = False
        self.tail = b""
        self.pasting = []
        self.pasted = 0
        self.wheel = 0
        self.scrolled = False
        self.quick = 0  # how many times in a row the program ended at once

    def message(self, kind, body):
        self.out += struct.pack("<IB", len(body) + 1, kind) + body

    def start(self):
        user = pwd.getpwuid(os.getuid())
        env = dict(os.environ, TERM="xterm-256color", COLORTERM="truecolor")
        env.pop("TMUX", None)
        env.pop("TMUX_PANE", None)
        if not any("utf" in env.get(n, "").lower() for n in ("LC_ALL", "LC_CTYPE", "LANG")):
            env["LC_CTYPE"] = "C.UTF-8"
        shell = user.pw_shell if os.access(user.pw_shell, os.X_OK) else "/bin/sh"
        env.setdefault("SHELL", shell)
        pid, fd = os.forkpty()
        if pid == 0:
            try:
                fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", self.size[1], self.size[0], 0, 0))
                for s in (signal.SIGPIPE, signal.SIGXFSZ, signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
                    signal.signal(s, signal.SIG_DFL)
                try:
                    os.chdir(user.pw_dir)
                except OSError:
                    pass
                if self.tmux:
                    os.execve(self.tmux, tmux_command(self.tmux), env)
                os.execve(shell, ["-" + os.path.basename(shell)], env)  # "-": a login shell
            finally:
                os._exit(127)
        os.set_blocking(fd, False)
        self.pid, self.fd, self.began = pid, fd, time.monotonic()
        self.bracketed = self.application = self.scrolled = False

    def stop(self):
        if self.pid is None:
            return
        os.close(self.fd)  # hangs up: the tmux client leaves, the session stays
        for sig in (signal.SIGHUP, signal.SIGKILL):
            try:
                os.kill(self.pid, sig)
                until = time.monotonic() + 0.3
                while time.monotonic() < until:
                    if os.waitpid(self.pid, os.WNOHANG)[0]:
                        self.pid = None
                        return
                    time.sleep(0.01)
            except (ProcessLookupError, ChildProcessError):
                break
        self.pid = None

    def ended(self):
        """The program in the pty is gone (exit, or the session was closed): start another."""
        os.close(self.fd)
        try:
            os.waitpid(self.pid, 0)
        except ChildProcessError:
            pass
        self.pid = self.fd = None
        self.typed.clear()
        self.quick = self.quick + 1 if time.monotonic() - self.began < 1 else 0
        if self.quick >= 3:
            sys.exit("the terminal program ends at once: " + (self.tmux or "login shell"))
        self.message(5, b"\x1bc")
        self.start()

    def read(self):
        try:
            data = os.read(self.fd, 65536)
        except BlockingIOError:
            return
        except OSError as e:
            if e.errno != errno.EIO:
                raise
            data = b""
        if not data:
            return self.ended()
        seen = self.tail + data
        for flag, name in ((b"\x1b[?2004", "bracketed"), (b"\x1b[?1", "application")):
            on, off = seen.rfind(flag + b"h"), seen.rfind(flag + b"l")
            if on != off:
                setattr(self, name, on > off)
        self.tail = seen[-16:]
        self.message(5, data)

    def send(self, data):
        if len(self.typed) + len(data) <= MOST_IN:
            self.typed += data

    def type(self, data):
        """Something the person typed: come back from the history first."""
        if not data:
            return
        if self.scrolled:
            self.scrolled = False
            self.send((KEY % LEAVE).encode())
        self.send(data)

    def command(self, line):
        c = line.split(" ")
        name = c[0]
        if name == "z":
            self.size = (max(2, min(500, int(c[1]))), max(2, min(200, int(c[2]))))
            if self.pid is None:
                self.start()
            else:  # the kernel tells the program in the pty
                fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", self.size[1], self.size[0], 0, 0))
            return
        if name == "n":
            return
        if self.pid is None:
            self.start()
        if name == "k":
            self.type(base64.b64decode(c[1]))
        elif name == "t":
            text = base64.b64decode(c[1]).decode("utf-8", "replace")
            self.type(clean(text).encode())
        elif name == "c":
            if self.pasted < MOST_PASTE:
                piece = base64.b64decode(c[1])
                self.pasting.append(piece)
                self.pasted += len(piece)
        elif name == "p":
            text = clean(b"".join(self.pasting).decode("utf-8", "replace")).encode()
            self.pasting, self.pasted = [], 0
            if text:
                # tmux passes the marks on only to a program that asked for them
                self.type(b"\x1b[200~" + text + b"\x1b[201~" if self.tmux or self.bracketed else text)
        elif name == "kd":
            code = int(c[1])
            if code in SHIFT + ALT + CTRL:
                self.held.add(code)
            elif code == CAPS:
                self.caps = not self.caps
            else:
                self.type(key_bytes(code, self.held, self.caps, self.application).encode())
        elif name == "ku":
            self.held.discard(int(c[1]))
        elif name == "w" and c[1] == "1":
            self.wheel += int(c[2])
            lines = int(self.wheel / 40)  # 120 is one notch: three lines
            self.wheel -= lines * 40
            lines = max(-60, min(60, lines))
            if self.tmux and lines:
                self.send((KEY % (UP if lines > 0 else DOWN)).encode() * abs(lines))
                self.scrolled = self.scrolled or lines > 0
        # the pointer, mouse buttons, screens and PC-only keys mean nothing here

    def run(self):
        os.set_blocking(0, False)
        os.set_blocking(1, False)
        commands = bytearray()
        said, looked = None, 0.0
        born = time.monotonic()
        while True:
            now = time.monotonic()
            if now - looked >= 10 or said is None:
                looked = now
                plugged, battery = power()
                state = {"kind": "terminal", "usable": True, "plugged": plugged, "battery": battery, "screens": 1,
                         "hangul": False, "keys": "us", "tmux": bool(self.tmux)}
                if state != said:
                    said = state
                    self.message(2, json.dumps(state).encode())
            if self.pid is None and now - born >= 1:
                self.start()  # no size came
            reading, writing = [0], []
            if self.out:
                writing.append(1)
            if self.fd is not None:
                if len(self.out) < HIGH:
                    reading.append(self.fd)
                if self.typed:
                    writing.append(self.fd)
            ready, able, _ = select.select(reading, writing, [], 1 if self.pid is None else 10)
            if 0 in ready:
                data = os.read(0, 65536)
                if not data:
                    break
                commands += data
                *lines, rest = bytes(commands).split(b"\n")
                commands = bytearray(rest if len(rest) <= 65536 else b"")
                for line in lines:
                    try:
                        self.command(line.decode("ascii"))
                    except (ValueError, IndexError):  # a malformed line changes nothing
                        pass
            if self.fd is not None and self.fd in ready:
                self.read()
            if self.fd is not None and self.fd in able and self.typed:
                try:
                    del self.typed[:os.write(self.fd, self.typed[:4096])]
                except BlockingIOError:
                    pass
                except OSError:
                    self.typed.clear()
            if self.out:
                try:
                    del self.out[:os.write(1, self.out[:65536])]
                except BlockingIOError:
                    pass
                except BrokenPipeError:
                    break


def main():
    for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(s, lambda *_: sys.exit(0))
    terminal = Terminal()
    try:
        terminal.run()
    finally:
        terminal.stop()


if __name__ == "__main__":
    main()
