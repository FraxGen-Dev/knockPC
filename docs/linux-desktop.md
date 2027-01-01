# Linux desktop

`helper/desktop.py` shows and controls a Linux desktop. The protocol is in [platform.md](platform.md).

**State:** tested with synthetic pictures, a fake portal and (partly) WSLg. It has not yet run on a real Ubuntu desktop.

## Nothing to install on Ubuntu Desktop 24.04 and 26.04

All of these are in the release manifests ([24.04](https://releases.ubuntu.com/24.04/ubuntu-24.04.5.1-desktop-amd64.manifest), [26.04](https://releases.ubuntu.com/26.04/ubuntu-26.04.1-desktop-amd64.manifest)):

| needed for | package |
|---|---|
| D-Bus, the portals | `python3-gi` |
| pictures to JPEG | `libjpeg-turbo8` |
| Wayland frames | `gir1.2-gstreamer-1.0`, `gstreamer1.0-pipewire`, `gstreamer1.0-plugins-base`, `xdg-desktop-portal-gnome` |
| X11 | `libx11-6`, `libxext6`, `libxtst6`, `libxrandr2`, `libxdamage1` |

A smaller or different system (Debian, a server with a desktop added):

    sudo apt install python3-gi libjpeg-turbo8 gir1.2-gstreamer-1.0 gstreamer1.0-pipewire gstreamer1.0-plugins-base xdg-desktop-portal-gnome libxtst6 libxdamage1

(Debian names the JPEG library `libjpeg62-turbo`, which has another ABI; that is not supported yet.)

JPEG goes through `libjpeg.so.8` directly. `libturbojpeg` is not on a default install, and GdkPixbuf from 2.43 saves through glycin, which is not made for many small pieces.

## Wayland: the permission

The first viewer makes the PC show its sharing window. There:

1. choose the monitor (or several; the phone switches between them),
2. leave **Allow Remote Interaction** on,
3. leave the box that remembers the choice ticked.

Until then the phone is told `permission`. The answer is kept in `$KNOCKPC_DATA/portal-token` (mode 600) and later viewers get in without a question.

Since which versions the choice is remembered, for remote control:

- GNOME: `xdg-desktop-portal-gnome` 45 ([NEWS, 45.beta](https://gitlab.gnome.org/GNOME/xdg-desktop-portal-gnome/-/blob/main/NEWS): "Implement restoration of remote desktop sessions") with `xdg-desktop-portal` 1.18 ([NEWS, 1.17.0](https://github.com/flatpak/xdg-desktop-portal/blob/main/NEWS.md): "Support restoring remote desktop sessions"). Ubuntu 24.04 has 46.2 and 1.18.4, Ubuntu 26.04 has 50.0 and 1.21.1.
- KDE: `restore_data` is in the [remote desktop source](https://invent.kde.org/plasma/xdg-desktop-portal-kde/-/blob/v6.0.5/src/remotedesktop.cpp) of 6.0.5 and later, not in 5.27. So Kubuntu 24.04 (Plasma 5.27) asks every time. The portal clipboard is there from 6.4.

**Several viewers.** One helper runs per viewer, and each opens its own session with the same token. The portal removes a token when it is used and stores it again when the session has started ([restore-token.c](https://github.com/flatpak/xdg-desktop-portal/blob/1.18.4/src/restore-token.c)), so two helpers at once would make a second question. They take turns through a lock, `$KNOCKPC_DATA/portal.lock`. No shared background process.

**Taking it back.** "Stop sharing" on the PC ends the current viewer's picture and that helper does not ask again; a viewer who connects later gets in with the remembered answer. To forget it, delete `portal-token`, or run `flatpak permission-reset` for the program if Flatpak is installed. To keep someone out, remove their KnockPC account.

**Locked screen.** GNOME ends sharing when the screen locks. The phone is told `locked`, and sharing starts again after unlocking. A locked Wayland desktop cannot be unlocked from the phone.

## What differs from Windows

- Text the current layout cannot type (Hangul, kana, Chinese, Cyrillic on a US layout), and any text while an input method is selected, is **pasted** on Wayland, which replaces the clipboard. GNOME drops a keysym that no key of the layout has ([mutter](https://gitlab.gnome.org/GNOME/mutter/-/blob/50.1/src/backends/native/meta-virtual-input-device-native.c)). Terminals want Ctrl+Shift+V, so such text does not arrive there.
- `hangul` is always `false`: IBus tells which engine is selected, not whether it is composing Hangul or kana.
- Wayland: the pointer is drawn into the picture by the PC, and the place reported is where this viewer last put it. Movement made at the PC is visible in the picture only.
- X11: pasted text is gone from the clipboard once the viewer leaves, unless a clipboard manager keeps it.
- X11: a locked screen is shown as it is and can be unlocked from the phone.

## First run on a real desktop

1. `python3 test/desktop.test.py` and `python3 test/desktop.test.py bench`.
2. `echo $XDG_SESSION_TYPE`; do the rest once on Wayland and once on "Ubuntu on Xorg" where it exists (26.04 has no GNOME Xorg session).
3. Connect a phone. The sharing window appears; the phone says permission is needed. Allow. A picture appears.
4. Disconnect, connect again: no window. Restart the PC, connect: still no window. Also try after starting KnockPC another way (terminal, autostart): the portal files permissions under an application name that can depend on that.
5. Two phones at once: both get a picture.
6. Move the pointer to the four corners, also with 150 % scaling; left and right click; drag; scroll both ways (is the direction right?).
7. Type letters, hold a letter (does it repeat?), Ctrl+C, Alt+Tab, Super; arrows and keypad; the Hangul key.
8. Send Hangul text and paste a long text, into a text editor and a browser.
9. Lock the screen, unlock. Press "stop sharing" in the top bar.
10. Two monitors: switch.
11. Drop the connection while a key is held: it must come up.
12. `top`: the helper with a still screen, and while a video plays.
