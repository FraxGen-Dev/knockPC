#!/usr/bin/env python3
"""Shows the current Linux desktop and applies input. The protocol is in docs/platform.md, the setup
notes in docs/linux-desktop.md. Talks over stdin and stdout; the only file it keeps is the token that
lets the next viewer in without asking again ($KNOCKPC_DATA, Wayland only).

Wayland: the RemoteDesktop and ScreenCast portals, PipeWire through GStreamer.
X11: XShm to look, XTEST to act.
Needs only what Ubuntu Desktop already has: python3-gi, libjpeg-turbo, and for Wayland GStreamer's
PipeWire element."""
import base64
import ctypes as C
import fcntl
import json
import os
import signal
import struct
import sys
import time
import uuid

from gi.repository import Gio, GLib

TILE = 128
QUALITY = 68
PASTE_LIMIT = 400000

libc = C.CDLL(None, use_errno=True)
libc.memcmp.argtypes = [C.c_void_p, C.c_void_p, C.c_size_t]
libc.free.argtypes = [C.c_void_p]


def warn(text):
    print(text, file=sys.stderr, flush=True)


# ---------------------------------------------------------------- keys

# PC set 1 scancodes are Linux key codes for the main block; these are the rest.
PLAIN = {0x54: 99, 0x59: 117, 0x70: 93, 0x71: 123, 0x72: 122, 0x73: 89, 0x76: 194, 0x79: 92, 0x7b: 94, 0x7d: 124, 0x7e: 121,
         **{0x64 + i: 183 + i for i in range(11)}}  # F13-F23
EXTENDED = {0x10: 165, 0x19: 163, 0x1c: 96, 0x1d: 97, 0x20: 113, 0x22: 164, 0x24: 166, 0x2e: 114, 0x30: 115, 0x32: 172,
            0x35: 98, 0x37: 99, 0x38: 100, 0x45: 69, 0x46: 119, 0x47: 102, 0x48: 103, 0x49: 104, 0x4b: 105, 0x4d: 106,
            0x4f: 107, 0x50: 108, 0x51: 109, 0x52: 110, 0x53: 111, 0x5b: 125, 0x5c: 126, 0x5d: 127, 0x5e: 116,
            0x5f: 142, 0x63: 143, 0x69: 159, 0x6a: 158}
VIRTUAL = {19: 119, 21: 122, 25: 123, 28: 92, 29: 94, 44: 99}  # the Windows virtual keys of "v"
BUTTONS = {0: 0x110, 2: 0x111}
CTRL, KEY_V = 29, 47


def evdev(scan):
    """The Linux key code for a set 1 scancode (0xe000 + code for extended keys), or None."""
    if scan & 0xff00 == 0xe000:
        return EXTENDED.get(scan & 0xff)
    if 1 <= scan <= 0x53 or 0x56 <= scan <= 0x58:
        return scan
    return PLAIN.get(scan)


def keysym(char):
    if char in '\r\n':
        return 0xff0d
    if char == '\t':
        return 0xff09
    n = ord(char)
    if 0x20 <= n <= 0x7e or 0xa0 <= n <= 0xff:
        return n
    return 0x01000000 + n if n >= 0x100 else None


def layout_kind(kind, name):
    """What plain scancodes give under this GNOME input source: us, jis or other."""
    if kind == 'ibus':
        return 'jis' if name.startswith(('mozc-jp', 'anthy', 'kkc')) else 'us'
    base, _, variant = name.partition('+')
    if any(w in variant for w in ('dvorak', 'colemak', 'workman')):
        return 'other'
    if base == 'jp':
        return 'jis'
    return 'us' if base in ('us', 'gb', 'kr', 'cn', 'tw') else 'other'


# ---------------------------------------------------------------- pictures

class Jpeg:
    """libjpeg-turbo, straight from the BGRX frame: no conversion, no copy, SIMD inside."""
    # jpeg_compress_struct of the libjpeg.so.8 ABI on 64 bit. The library checks the size and says so if wrong.
    SIZE, VERSION, BGRX = 584, 80, 9

    def __init__(self):
        self.lib = lib = C.CDLL('libjpeg.so.8')
        lib.jpeg_std_error.restype = C.c_void_p
        lib.jpeg_std_error.argtypes = [C.c_void_p]
        lib.jpeg_CreateCompress.argtypes = [C.c_void_p, C.c_int, C.c_size_t]
        lib.jpeg_set_defaults.argtypes = [C.c_void_p]
        lib.jpeg_set_quality.argtypes = [C.c_void_p, C.c_int, C.c_int]
        lib.jpeg_mem_dest.argtypes = [C.c_void_p, C.POINTER(C.c_void_p), C.POINTER(C.c_ulong)]
        lib.jpeg_start_compress.argtypes = [C.c_void_p, C.c_int]
        lib.jpeg_write_scanlines.argtypes = [C.c_void_p, C.c_void_p, C.c_uint]
        lib.jpeg_write_scanlines.restype = C.c_uint
        lib.jpeg_finish_compress.argtypes = [C.c_void_p]
        self.error = C.create_string_buffer(1024)
        self.info = C.create_string_buffer(self.SIZE)
        C.c_void_p.from_buffer(self.info, 0).value = lib.jpeg_std_error(self.error)
        lib.jpeg_CreateCompress(self.info, self.VERSION, self.SIZE)

    def encode(self, address, stride, width, height):
        lib, info = self.lib, self.info
        struct.pack_into('=IIii', info, 48, width, height, 4, self.BGRX)
        lib.jpeg_set_defaults(info)
        lib.jpeg_set_quality(info, QUALITY, 1)
        out, size = C.c_void_p(), C.c_ulong()
        lib.jpeg_mem_dest(info, C.byref(out), C.byref(size))
        lib.jpeg_start_compress(info, 1)
        rows = (C.c_void_p * height)(*range(address, address + height * stride, stride))
        done = 0
        while done < height:
            done += lib.jpeg_write_scanlines(info, C.byref(rows, done * C.sizeof(C.c_void_p)), height - done)
        lib.jpeg_finish_compress(info)
        data = C.string_at(out.value, size.value)
        libc.free(out)
        return data


class Differ:
    """Keeps the last picture and says which tiles of a new one differ. All comparing is memcmp."""

    def __init__(self):
        self.width = self.height = 0
        self.kept = None
        self.address = 0

    def changed(self, now, stride, width, height, everything=False):
        """Rectangles (x, y, w, h) that differ; takes them over into the kept picture."""
        row = width * 4
        if (width, height) != (self.width, self.height):
            self.width, self.height = width, height
            self.kept = C.create_string_buffer(row * height)
            self.address = C.addressof(self.kept)
            everything = True
        kept, memcmp = self.address, libc.memcmp
        tight = stride == row
        if everything:
            self._copy(kept, now, stride, row, height)
            return [(0, 0, width, height)]
        if tight and not memcmp(now, kept, row * height):
            return []
        found, area = [], 0
        for y in range(0, height, TILE):
            th = min(TILE, height - y)
            a, b = now + y * stride, kept + y * row
            if tight and not memcmp(a, b, row * th):
                continue
            start = None
            for x in range(0, width, TILE):
                tw = min(TILE, width - x)
                n, left, right = tw * 4, a + x * 4, b + x * 4
                for line in range(th):
                    if memcmp(left + line * stride, right + line * row, n):
                        if start is None:
                            start = x
                        area += tw * th
                        break
                else:
                    if start is not None:
                        found.append((start, y, x - start, th))
                        start = None
            if start is not None:
                found.append((start, y, width - start, th))
            self._copy(b, a, stride, row, th)
        return [(0, 0, width, height)] if area > width * height * 0.6 else found

    @staticmethod
    def _copy(to, source, stride, row, lines):
        if stride == row:
            C.memmove(to, source, row * lines)
        else:
            for i in range(lines):
                C.memmove(to + i * row, source + i * stride, row)


# ---------------------------------------------------------------- what every kind of desktop does

class Source:
    """A desktop that cannot be seen. The real ones override what they can."""
    why = 'no-screen'
    screens = 0
    areas = ()  # each monitor: left, top, width, height
    index = 0  # the one shown

    def start(self, changed):
        """changed() may be called when a new picture or state is there."""

    def state(self):
        """(usable, why), or None while it is too early to say."""
        return False, self.why

    def tick(self):
        pass

    def grab(self, force):
        """(address, stride, width, height, keep alive) of a new picture, or None when nothing is new."""

    def cursor(self):
        return -1, -1

    def layout(self):
        return 'us'

    def next_screen(self):
        """What the helper calls for "s"; "s 2" goes to pick()."""
        if self.areas:
            self.pick((self.index + 1) % len(self.areas))

    def pick(self, index):
        pass

    def move(self, x, y):
        pass

    def button(self, code, down):
        pass

    def wheel(self, sideways, notches):
        pass

    def key(self, code, down):
        pass

    def type_text(self, text, helper):
        pass

    def set_clipboard(self, text):
        return False

    def close(self):
        pass


# ---------------------------------------------------------------- X11

class XImage(C.Structure):  # the front of it, which is all that is read
    _fields_ = [('width', C.c_int), ('height', C.c_int), ('xoffset', C.c_int), ('format', C.c_int), ('data', C.c_void_p),
                ('byte_order', C.c_int), ('bitmap_unit', C.c_int), ('bitmap_bit_order', C.c_int), ('bitmap_pad', C.c_int),
                ('depth', C.c_int), ('bytes_per_line', C.c_int), ('bits_per_pixel', C.c_int)]


class ShmInfo(C.Structure):
    _fields_ = [('shmseg', C.c_ulong), ('shmid', C.c_int), ('shmaddr', C.c_void_p), ('readOnly', C.c_int)]


class Monitor(C.Structure):
    _fields_ = [('name', C.c_ulong), ('primary', C.c_int), ('automatic', C.c_int), ('noutput', C.c_int), ('x', C.c_int),
                ('y', C.c_int), ('width', C.c_int), ('height', C.c_int), ('mwidth', C.c_int), ('mheight', C.c_int),
                ('outputs', C.c_void_p)]


class SelectionEvent(C.Structure):
    _fields_ = [('type', C.c_int), ('serial', C.c_ulong), ('send_event', C.c_int), ('display', C.c_void_p),
                ('requestor', C.c_ulong), ('selection', C.c_ulong), ('target', C.c_ulong), ('property', C.c_ulong),
                ('time', C.c_ulong)]


class RequestEvent(C.Structure):
    _fields_ = [('type', C.c_int), ('serial', C.c_ulong), ('send_event', C.c_int), ('display', C.c_void_p),
                ('owner', C.c_ulong), ('requestor', C.c_ulong), ('selection', C.c_ulong), ('target', C.c_ulong),
                ('property', C.c_ulong), ('time', C.c_ulong)]


class XEvent(C.Union):
    _fields_ = [('type', C.c_int), ('request', RequestEvent), ('selection', SelectionEvent), ('pad', C.c_long * 24)]


def bind(lib, name, result, *args):
    f = getattr(lib, name)
    f.restype, f.argtypes = result, list(args)
    return f


def x_libraries():
    P, I, U, L = C.c_void_p, C.c_int, C.c_uint, C.c_ulong  # pointer, int, unsigned, XID
    PI, PL = C.POINTER(I), C.POINTER(L)
    x = C.CDLL('libX11.so.6')
    for name, result, *args in [
            ('XOpenDisplay', P, C.c_char_p), ('XCloseDisplay', I, P), ('XDefaultScreen', I, P), ('XRootWindow', L, P, I),
            ('XDefaultVisual', P, P, I), ('XDefaultDepth', I, P, I), ('XDisplayWidth', I, P, I), ('XDisplayHeight', I, P, I),
            ('XSync', I, P, I), ('XFlush', I, P), ('XPending', I, P), ('XNextEvent', I, P, C.POINTER(XEvent)),
            ('XConnectionNumber', I, P), ('XFree', I, P), ('XSetErrorHandler', P, P),
            ('XGetImage', C.POINTER(XImage), P, L, I, I, U, U, L, I),
            ('XQueryPointer', I, P, L, PL, PL, PI, PI, PI, PI, C.POINTER(U)),
            ('XDisplayKeycodes', I, P, PI, PI), ('XGetKeyboardMapping', PL, P, C.c_ubyte, I, PI),
            ('XChangeKeyboardMapping', I, P, I, I, PL, I), ('XkbGetState', I, P, U, P),
            ('XkbKeycodeToKeysym', L, P, C.c_ubyte, U, U),
            ('XInternAtom', L, P, C.c_char_p, I), ('XCreateSimpleWindow', L, P, L, I, I, U, U, U, L, L),
            ('XSetSelectionOwner', I, P, L, L, L), ('XChangeProperty', I, P, L, L, L, I, I, P, I),
            ('XSendEvent', I, P, L, I, C.c_long, C.POINTER(XEvent))]:
        bind(x, name, result, *args)
    ext = C.CDLL('libXext.so.6')
    bind(ext, 'XShmQueryExtension', I, P)
    bind(ext, 'XShmCreateImage', C.POINTER(XImage), P, P, U, I, P, C.POINTER(ShmInfo), U, U)
    bind(ext, 'XShmAttach', I, P, C.POINTER(ShmInfo))
    bind(ext, 'XShmDetach', I, P, C.POINTER(ShmInfo))
    bind(ext, 'XShmGetImage', I, P, L, C.POINTER(XImage), I, I, L)
    test = C.CDLL('libXtst.so.6')
    bind(test, 'XTestFakeKeyEvent', I, P, U, I, L)
    bind(test, 'XTestFakeButtonEvent', I, P, U, I, L)
    bind(test, 'XTestFakeMotionEvent', I, P, I, I, I, L)
    bind(libc, 'shmget', I, I, C.c_size_t, I)
    bind(libc, 'shmat', P, I, P, I)
    bind(libc, 'shmdt', I, P)
    bind(libc, 'shmctl', I, I, I, P)
    return x, ext, test


class X11Source(Source):
    def __init__(self, selection=b'CLIPBOARD'):
        self.x, self.ext, self.test = x_libraries()
        x = self.x
        self.dpy = x.XOpenDisplay(None)
        if not self.dpy:
            raise OSError('the X display cannot be opened')
        # Xlib's own handler ends the process; here an error only marks the call that made it.
        self.errors = 0

        def failed(_display, _event):
            self.errors += 1
            return 0
        self.handler = C.CFUNCTYPE(C.c_int, C.c_void_p, C.c_void_p)(failed)
        x.XSetErrorHandler(C.cast(self.handler, C.c_void_p))
        self.screen = x.XDefaultScreen(self.dpy)
        self.root = x.XRootWindow(self.dpy, self.screen)
        self.drawable = self.root
        self.image = None
        self.shm = None
        self.use_shm = bool(self.ext.XShmQueryExtension(self.dpy))
        self.areas = []
        self.index = 0
        self.looked = -10.0
        self.failed = False
        self.dirty = True
        self.captured = 0.0
        self.damage = None
        self.changed = lambda: None
        self.spares = None
        self.bound = {}
        self.selection = selection
        self.window = 0
        self.clip = b''
        self._damage()
        self._monitors()

    def start(self, changed):
        self.changed = changed
        GLib.unix_fd_add_full(GLib.PRIORITY_DEFAULT, self.x.XConnectionNumber(self.dpy), GLib.IOCondition.IN,
                              lambda *_: self.pump() or True)

    def state(self):
        return (False, 'no-screen') if self.failed or not self.areas else (True, None)

    def _damage(self):
        """With XDamage the screen is read only after something was drawn."""
        try:
            d = C.CDLL('libXdamage.so.1')
            event, error = C.c_int(), C.c_int()
            bind(d, 'XDamageQueryExtension', C.c_int, C.c_void_p, C.c_void_p, C.c_void_p)
            bind(d, 'XDamageCreate', C.c_ulong, C.c_void_p, C.c_ulong, C.c_int)
            bind(d, 'XDamageSubtract', None, C.c_void_p, C.c_ulong, C.c_ulong, C.c_ulong)
            if d.XDamageQueryExtension(self.dpy, C.byref(event), C.byref(error)):
                self.damage_lib, self.damage_event = d, event.value
                self.damage = d.XDamageCreate(self.dpy, self.root, 3)  # XDamageReportNonEmpty
        except OSError:
            pass

    def pump(self):
        event = XEvent()
        while self.x.XPending(self.dpy):
            self.x.XNextEvent(self.dpy, C.byref(event))
            if self.damage and event.type == self.damage_event:
                self.dirty = True
                self.changed()
            elif event.type == 30:  # SelectionRequest
                self._serve(event.request)

    def _monitors(self):
        found = []
        try:
            r = C.CDLL('libXrandr.so.2')
            bind(r, 'XRRGetMonitors', C.POINTER(Monitor), C.c_void_p, C.c_ulong, C.c_int, C.POINTER(C.c_int))
            bind(r, 'XRRFreeMonitors', None, C.POINTER(Monitor))
            count = C.c_int()
            list_ = r.XRRGetMonitors(self.dpy, self.root, 1, C.byref(count))
            if list_:
                found = [(not m.primary, m.x, m.y, m.width, m.height) for m in list_[:count.value]]
                r.XRRFreeMonitors(list_)
        except (OSError, AttributeError):
            pass
        before = self.areas[self.index] if self.areas else None
        self.areas = [m[1:] for m in sorted(found)] or [
            (0, 0, self.x.XDisplayWidth(self.dpy, self.screen), self.x.XDisplayHeight(self.dpy, self.screen))]
        self.screens = len(self.areas)
        if before in self.areas:  # what is looked at stays, whatever comes or goes before it
            self.index = self.areas.index(before)
        elif before:
            self.index %= len(self.areas)
            self.dirty = True
        else:  # at the start the one with the pointer: that is where someone was working
            self.index = 0
            x, y = self.cursor()
            x, y = x + self.areas[0][0], y + self.areas[0][1]
            self.index = next((i for i, (l, t, w, h) in enumerate(self.areas) if l <= x < l + w and t <= y < t + h), 0)

    def area(self):
        return self.areas[self.index]

    def tick(self):
        self.pump()
        now = time.monotonic()
        if now - self.looked > 2:
            self.looked = now
            self._monitors()
            if self.failed:  # try again, so that a passing failure does not last
                self.failed = self.capture(*self.area()) is None

    def _release_image(self):
        if self.shm:
            self.ext.XShmDetach(self.dpy, C.byref(self.shm))
            self.x.XSync(self.dpy, 0)
            libc.shmdt(self.shm.shmaddr)
            self.x.XFree(self.image)
        self.shm = self.image = None

    def _make_image(self, width, height):
        self._release_image()
        info = ShmInfo()
        depth = self.x.XDefaultDepth(self.dpy, self.screen)
        image = self.ext.XShmCreateImage(self.dpy, self.x.XDefaultVisual(self.dpy, self.screen), depth, 2, None,
                                         C.byref(info), width, height)
        if not image or image.contents.bits_per_pixel != 32:
            return False
        info.shmid = libc.shmget(0, image.contents.bytes_per_line * height, 0o1600)  # private, owner only
        if info.shmid < 0:
            return False
        info.shmaddr = libc.shmat(info.shmid, None, 0)
        image.contents.data = info.shmaddr
        before = self.errors
        self.ext.XShmAttach(self.dpy, C.byref(info))
        self.x.XSync(self.dpy, 0)
        libc.shmctl(info.shmid, 0, None)  # IPC_RMID: gone with the last user, even after a crash
        if self.errors != before:
            libc.shmdt(info.shmaddr)
            return False
        self.image, self.shm = image, info
        return True

    def capture(self, left, top, width, height):
        """The picture of this area of the drawable, or None."""
        if self.use_shm:
            have = self.image and (self.image.contents.width, self.image.contents.height) == (width, height)
            if not have and not self._make_image(width, height):
                self.use_shm = False
            else:
                if not self.ext.XShmGetImage(self.dpy, self.drawable, self.image, left, top, C.c_ulong(-1).value):
                    return None
                i = self.image.contents
                return i.data, i.bytes_per_line, width, height, None
        image = self.x.XGetImage(self.dpy, self.drawable, left, top, width, height, C.c_ulong(-1).value, 2)
        if not image:
            return None
        i = image.contents
        copy = C.string_at(i.data, i.bytes_per_line * height) if i.bits_per_pixel == 32 else None
        stride = i.bytes_per_line
        self.x.XFree(i.data)
        self.x.XFree(image)
        if copy is None:
            return None
        return C.cast(C.c_char_p(copy), C.c_void_p).value, stride, width, height, copy

    def grab(self, force):
        now = time.monotonic()
        # Without damage events every look reads the screen; with them, once a second anyway in case one was lost.
        if self.damage and not (force or self.dirty or now - self.captured > 1):
            return None
        self.dirty, self.captured = False, now
        if self.damage:
            self.damage_lib.XDamageSubtract(self.dpy, self.damage, 0, 0)
        left, top, width, height = self.area()
        frame = self.capture(left, top, width, height)
        self.failed = frame is None
        self.pump()
        return frame

    def cursor(self):
        root, child = C.c_ulong(), C.c_ulong()
        x, y, wx, wy = C.c_int(), C.c_int(), C.c_int(), C.c_int()
        mask = C.c_uint()
        self.x.XQueryPointer(self.dpy, self.root, C.byref(root), C.byref(child), C.byref(x), C.byref(y),
                             C.byref(wx), C.byref(wy), C.byref(mask))
        left, top = self.area()[:2]
        return x.value - left, y.value - top

    def layout(self):
        state = C.create_string_buffer(32)
        self.x.XkbGetState(self.dpy, 0x100, state)
        group = state.raw[0]
        made = ''.join(chr(self.x.XkbKeycodeToKeysym(self.dpy, code + 8, group, 0) & 0xffff) for code in (16, 21, 26, 39, 44))
        return {'qy[;z': 'us', 'qy@;z': 'jis'}.get(made.lower(), 'other')

    def pick(self, index):
        if 0 <= index < len(self.areas):
            self.index = index
            self.dirty = True

    def move(self, x, y):
        left, top, width, height = self.area()
        self.test.XTestFakeMotionEvent(self.dpy, -1, left + max(0, min(width - 1, x)), top + max(0, min(height - 1, y)), 0)
        self.x.XFlush(self.dpy)

    def _press(self, number, down):
        self.test.XTestFakeButtonEvent(self.dpy, number, down, 0)
        self.x.XFlush(self.dpy)

    def button(self, code, down):
        self._press(1 if code == BUTTONS[0] else 3, down)

    def wheel(self, sideways, notches):
        number = (7 if notches > 0 else 6) if sideways else (4 if notches > 0 else 5)
        for _ in range(min(abs(notches), 20)):
            self._press(number, True)
            self._press(number, False)

    def key(self, code, down):
        self.test.XTestFakeKeyEvent(self.dpy, code + 8, down, 0)
        self.x.XFlush(self.dpy)

    # Text: every character is put on a key that has nothing on it, so no layout or Shift state matters.
    def _find_spares(self):
        low, high, per = C.c_int(), C.c_int(), C.c_int()
        self.x.XDisplayKeycodes(self.dpy, C.byref(low), C.byref(high))
        count = high.value - low.value + 1
        table = self.x.XGetKeyboardMapping(self.dpy, low.value, count, C.byref(per))
        self.spares = [low.value + i for i in range(count)
                       if not any(table[i * per.value + j] for j in range(per.value))]
        self.x.XFree(table)

    def _bind(self, code, sym):
        pair = (C.c_ulong * 2)(sym, sym)
        self.x.XChangeKeyboardMapping(self.dpy, code, 2, pair, 1)

    def type_text(self, text, helper):
        syms = [s for s in map(keysym, text.replace('\r\n', '\n')) if s]
        if self.spares is None:
            self._find_spares()
        if not self.spares:
            warn('no free key to type with')
            return
        at = 0
        while at < len(syms):
            batch, need = [], []
            while at < len(syms):
                s = syms[at]
                if s not in self.bound and s not in need:
                    if len(need) == len(self.spares):
                        break
                    need.append(s)
                batch.append(s)
                at += 1
            if need:
                free = [c for c in self.spares if c not in self.bound.values()]
                if len(free) < len(need):
                    self.bound = {s: c for s, c in self.bound.items() if s in batch}
                    free = [c for c in self.spares if c not in self.bound.values()]
                for s, code in zip(need, free):
                    self.bound[s] = code
                    self._bind(code, s)
                self.x.XSync(self.dpy, 0)
                time.sleep(0.03)  # programs read the new table when told, not at once
            for s in batch:
                self.test.XTestFakeKeyEvent(self.dpy, self.bound[s], 1, 0)
                self.test.XTestFakeKeyEvent(self.dpy, self.bound[s], 0, 0)
            self.x.XSync(self.dpy, 0)
            if at < len(syms):
                time.sleep(0.05)  # before keys are given a new meaning

    # The clipboard of X is whoever answers for it, so this process answers while it lives.
    def atom(self, name):
        return self.x.XInternAtom(self.dpy, name, 0)

    def set_clipboard(self, text):
        if not self.window:
            self.window = self.x.XCreateSimpleWindow(self.dpy, self.root, 0, 0, 1, 1, 0, 0, 0)  # never shown
        self.clip = text.encode()
        self.x.XSetSelectionOwner(self.dpy, self.atom(self.selection), self.window, 0)
        self.x.XSync(self.dpy, 0)
        return True

    def _serve(self, ask):
        target, place = ask.target, ask.property or ask.target
        utf8, targets = self.atom(b'UTF8_STRING'), self.atom(b'TARGETS')
        if target == targets:
            offer = (C.c_ulong * 2)(targets, utf8)
            self.x.XChangeProperty(self.dpy, ask.requestor, place, 4, 32, 0, offer, 2)  # 4: ATOM
        elif target in (utf8, self.atom(b'text/plain;charset=utf-8')):
            self.x.XChangeProperty(self.dpy, ask.requestor, place, target, 8, 0, self.clip, len(self.clip))
        else:
            place = 0
        answer = XEvent()
        a = answer.selection
        a.type, a.requestor, a.selection, a.target, a.property, a.time = (
            31, ask.requestor, ask.selection, target, place, ask.time)
        self.x.XSendEvent(self.dpy, ask.requestor, 0, 0, C.byref(answer))
        self.x.XFlush(self.dpy)

    def close(self):
        if not self.dpy:
            return
        for code in self.bound.values():
            self._bind(code, 0)
        self.bound = {}
        self.x.XSync(self.dpy, 0)
        self._release_image()
        self.x.XCloseDisplay(self.dpy)
        self.dpy = None


# ---------------------------------------------------------------- Wayland, through the portals

class GstStream:
    """The frames of one PipeWire node. Only the newest is kept, and it is mapped only when asked for."""

    def __init__(self, fd, node, changed):
        import gi
        gi.require_version('Gst', '1.0')
        from gi.repository import Gst
        Gst.init(None)
        self.Gst = Gst
        self.pipeline = Gst.parse_launch(
            f'pipewiresrc fd={fd} path={node} always-copy=true do-timestamp=true ! videoconvert ! '
            'video/x-raw,format=BGRx ! appsink name=out max-buffers=1 drop=true sync=false emit-signals=true')
        self.sink = self.pipeline.get_by_name('out')
        self.waiting = False

        def told():
            self.waiting = False
            changed()
            return False

        def arrived(_sink):  # on GStreamer's thread
            if not self.waiting:
                self.waiting = True
                GLib.idle_add(told)
            return Gst.FlowReturn.OK
        self.sink.connect('new-sample', arrived)
        self.pipeline.set_state(Gst.State.PLAYING)

    def pull(self):
        """(bytes, width, height) of a frame not seen yet, or None."""
        sample = self.sink.emit('try-pull-sample', 0)
        if not sample:
            return None
        shape = sample.get_caps().get_structure(0)
        ok, info = sample.get_buffer().map(self.Gst.MapFlags.READ)
        if not ok:
            return None
        data = bytes(info.data)
        sample.get_buffer().unmap(info)
        return data, shape.get_value('width'), shape.get_value('height')

    def broken(self):
        message = self.pipeline.get_bus().pop_filtered(self.Gst.MessageType.ERROR | self.Gst.MessageType.EOS)
        if message and message.type == self.Gst.MessageType.ERROR:
            warn(f'picture stream: {message.parse_error()[0].message}')
        return bool(message)

    def close(self):
        self.pipeline.set_state(self.Gst.State.NULL)


class Denied(Exception):
    pass


PORTAL = 'org.freedesktop.portal.Desktop'
PORTAL_PATH = '/org/freedesktop/portal/desktop'
RD = 'org.freedesktop.portal.RemoteDesktop'
SC = 'org.freedesktop.portal.ScreenCast'
CLIP = 'org.freedesktop.portal.Clipboard'


def read_token(folder):
    try:
        with open(os.path.join(folder, 'portal-token')) as f:
            return str(uuid.UUID(f.read().strip()))
    except (OSError, ValueError):
        return None


def save_token(folder, token):
    path = os.path.join(folder, 'portal-token')
    temporary = f'{path}.{os.getpid()}'
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, 'w') as f:
        f.write(token)
    os.replace(temporary, path)


class PortalSource(Source):
    """Every helper opens its own session with the shared token. The portal takes a token away when it is
    used and hands it back when the session has started, so helpers take turns with a file lock."""

    def __init__(self, data=None, stream=GstStream):
        self.data = data
        self.make_stream = stream
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self.sender = self.bus.get_unique_name()[1:].replace('.', '_')
        self.serial = 0
        self.changed = lambda: None
        self.lock = None
        self.flow = None
        self.round = 0
        self.index = 0
        self.closed_at = None
        self.saw_lock = False
        self.stopped = False  # the owner said no: do not ask again for this viewer
        self.locked = False
        self.looked = -10.0
        self.clip = b''
        self.settings = self._settings()
        self._reset()
        self.bus.signal_subscribe(PORTAL, CLIP, 'SelectionTransfer', PORTAL_PATH, None, 0, self._transfer)
        self.bus.signal_subscribe(PORTAL, 'org.freedesktop.portal.Session', 'Closed', None, None, 0, self._closed)

    def _reset(self):
        self.session = None
        self.ready = False
        self.stream = None
        self.fd = -1
        self.streams = []
        self.last = None
        self.clipboard = False
        self.position = None
        self.screens = 0
        self.areas = ()

    def start(self, changed):
        self.changed = changed
        self.connect()

    # -- the exchange with the portal, written as one generator that waits for each answer

    def connect(self):
        self.round += 1
        self.since = time.monotonic()
        self.why = 'permission'
        self.closed_at = None
        self.flow = self._connect()
        self._step(self.round, None)

    def _step(self, turn, value, error=None):
        if turn != self.round or not self.flow:
            return False
        try:
            wait = self.flow.throw(error) if error else self.flow.send(value)
        except StopIteration:
            self.flow = None
            self.changed()
            return False
        except Denied as e:
            warn(f'screen sharing was not allowed ({e})')
            self.stopped = not self._is_locked()
            self._give_up('permission')
            return False
        except Exception as e:  # no portal, no PipeWire, no GStreamer element
            warn(f'screen sharing cannot start: {e}')
            self._give_up('no-screen')
            return False
        if wait[0] == 'sleep':
            GLib.timeout_add(wait[1], self._step, turn, None)
        else:
            self._request(turn, *wait[1:])
        return False

    def _give_up(self, why):
        self.flow = None
        self._close_session()
        self._unlock()
        self.why = why
        self.changed()

    def _request(self, turn, interface, method, signature, args, options):
        self.serial += 1
        token = f'knockpc{os.getpid()}_{self.serial}'
        path = f'{PORTAL_PATH}/request/{self.sender}/{token}'

        def answered(_bus, _sender, _path, _interface, _signal, parameters):
            self.bus.signal_unsubscribe(watch)
            code, results = parameters.unpack()
            self._step(turn, results, Denied(f'{method}: {code}') if code else None)

        def called(bus, result):
            try:
                bus.call_finish(result)
            except GLib.Error as e:
                self.bus.signal_unsubscribe(watch)
                self._step(turn, None, OSError(f'{method}: {e.message}'))
        watch = self.bus.signal_subscribe(PORTAL, 'org.freedesktop.portal.Request', 'Response', path, None, 0, answered)
        options = {**options, 'handle_token': GLib.Variant('s', token)}
        self.bus.call(PORTAL, PORTAL_PATH, interface, method, GLib.Variant(signature, (*args, options)), None, 0, -1, None, called)

    def _call(self, interface, method, signature, args, path=PORTAL_PATH, name=PORTAL):
        return self.bus.call_sync(name, path, interface, method, GLib.Variant(signature, args), None, 0, 5000, None)

    def _connect(self):
        V = GLib.Variant
        if self.data:
            self.lock = os.open(os.path.join(self.data, 'portal.lock'), os.O_RDWR | os.O_CREAT, 0o600)
            while True:
                try:
                    fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    yield ('sleep', 150)
        else:
            warn('KNOCKPC_DATA is not set: the PC will ask for permission every time')
        version = self._call('org.freedesktop.DBus.Properties', 'Get', '(ss)', (RD, 'version')).unpack()[0]
        made = yield ('request', RD, 'CreateSession', '(a{sv})', (),
                      {'session_handle_token': V('s', f'knockpc{os.getpid()}_{self.round}')})
        self.session = session = made['session_handle']
        devices = {'types': V('u', 3)}  # keyboard and pointer
        if version >= 2 and self.data:
            devices['persist_mode'] = V('u', 2)  # until the owner takes it back
            token = read_token(self.data)
            if token:
                devices['restore_token'] = V('s', token)
        yield ('request', RD, 'SelectDevices', '(oa{sv})', (session,), devices)
        # Monitors, several if the owner picks them; the pointer drawn into the picture.
        yield ('request', SC, 'SelectSources', '(oa{sv})', (session,),
               {'types': V('u', 1), 'multiple': V('b', True), 'cursor_mode': V('u', 2)})
        try:
            self._call(CLIP, 'RequestClipboard', '(oa{sv})', (session, {}))
        except GLib.Error as e:
            warn(f'no clipboard through the portal: {e.message}')
        started = yield ('request', RD, 'Start', '(osa{sv})', (session, ''), {})
        if self.data and started.get('restore_token'):
            save_token(self.data, started['restore_token'])
        self._unlock()
        if not started.get('streams'):
            raise Denied('no monitor was shared')
        if started.get('devices', 0) & 3 != 3:
            warn('the PC allowed looking but not both keyboard and pointer')
        self.streams = sorted(started['streams'], key=lambda s: s[1].get('position', (0, 0)))
        self.screens = len(self.streams)
        self.index %= self.screens
        self._places()
        self.clipboard = bool(started.get('clipboard_enabled'))
        self._open_stream()
        self.ready = True

    def _unlock(self):
        if self.lock is not None:
            os.close(self.lock)
            self.lock = None

    def _open_stream(self):
        self._close_stream()
        self.last = self.position = None
        # A PipeWire connection serves one pipeline: a new one for every monitor shown.
        answer, fds = self.bus.call_with_unix_fd_list_sync(
            PORTAL, PORTAL_PATH, SC, 'OpenPipeWireRemote', GLib.Variant('(oa{sv})', (self.session, {})),
            None, 0, 5000, None, None)
        self.fd = fds.get(answer.unpack()[0])
        self.stream = self.make_stream(self.fd, self.streams[self.index][0], self.changed)

    def _close_stream(self):
        if self.stream:
            self.stream.close()
            self.stream = None
        if self.fd >= 0:
            try:
                os.close(self.fd)
            except OSError:
                pass
            self.fd = -1

    def _close_session(self):
        self._close_stream()
        if self.session:
            self.bus.call(PORTAL, self.session, 'org.freedesktop.portal.Session', 'Close', None, None, 0, -1, None, None)
        self._reset()

    def _closed(self, _bus, _sender, path, *_):
        """The screen was locked, or the owner pressed "stop sharing" on the PC."""
        if path != self.session:
            return
        self.session = None
        self.round += 1
        self.flow = None
        self._close_session()
        self._unlock()
        self.why = 'permission'
        self.closed_at = time.monotonic()
        self.saw_lock = False
        self.changed()

    # -- state

    def _is_locked(self):
        for name, path in (('org.gnome.ScreenSaver', '/org/gnome/ScreenSaver'),
                           ('org.freedesktop.ScreenSaver', '/org/freedesktop/ScreenSaver')):
            try:
                return self._call(name, 'GetActive', '()', (), path, name).unpack()[0]
            except GLib.Error:
                pass
        return False

    def tick(self):
        now = time.monotonic()
        if now - self.looked > 1:
            self.looked = now
            was, self.locked = self.locked, self._is_locked()
            if self.closed_at is not None:
                # A lock closes the session: open it again afterwards. Closed by the owner: leave it closed.
                self.saw_lock = self.saw_lock or self.locked
                if self.saw_lock and not self.locked:
                    self.connect()
                elif not self.saw_lock and now - self.closed_at > 5:
                    self.closed_at, self.stopped = None, True
            elif was and not self.locked and not (self.ready or self.flow or self.stopped):
                self.connect()
        if self.ready and self.stream.broken():
            self._give_up('no-screen')

    def state(self):
        if self.locked:
            return False, 'locked'
        if self.ready:
            return True, None
        if self.flow and time.monotonic() - self.since < 0.7:
            return None  # a remembered permission takes a moment: do not flash a warning
        return False, self.why

    def grab(self, force):
        if not self.ready:
            return None
        new = self.stream.pull()
        if new:
            self.last = new
        if not self.last or not (new or force):
            return None
        data, width, height = self.last
        return C.cast(C.c_char_p(data), C.c_void_p).value, len(data) // height, width, height, data

    def _settings(self):
        schema = Gio.SettingsSchemaSource.get_default()
        if schema and schema.lookup('org.gnome.desktop.input-sources', True):
            return Gio.Settings.new('org.gnome.desktop.input-sources')
        return None

    def source_now(self):
        """GNOME's current input source, as (type, name)."""
        if not self.settings:
            return 'xkb', 'us'
        for name in ('mru-sources', 'sources'):
            sources = self.settings.get_value(name).unpack()
            if sources:
                return sources[0]
        return 'xkb', 'us'

    def layout(self):
        return layout_kind(*self.source_now())

    # -- input

    def _places(self):
        props = [p for _, p in self.streams]
        self.areas = [(*p['position'], *p['size']) for p in props] if all('position' in p and 'size' in p for p in props) else ()

    def next_screen(self):
        if self.ready:
            self.pick((self.index + 1) % len(self.streams))

    def pick(self, index):
        if self.ready and index != self.index and 0 <= index < len(self.streams):
            self.index = index
            self._open_stream()

    def _logical(self):
        """The shown monitor in the portal's pointer units."""
        node, props = self.streams[self.index]
        size = props.get('size') or (self.last[1:] if self.last else (1, 1))
        return node, size

    def _size(self):
        return self.last[1:] if self.last else self._logical()[1]

    def cursor(self):
        if not self.ready:
            return -1, -1
        width, height = self._size()
        return self.position or (width // 2, height // 2)

    def _notify(self, method, signature, *args):
        if self.ready:  # no reply is waited for; the order on one connection is kept
            self.bus.call(PORTAL, PORTAL_PATH, RD, method, GLib.Variant(signature, (self.session, {}, *args)),
                          None, 0, -1, None, None)

    def move(self, x, y):
        if not self.ready:
            return
        width, height = self._size()
        node, (lw, lh) = self._logical()
        self.position = max(0, min(width - 1, x)), max(0, min(height - 1, y))
        self._notify('NotifyPointerMotionAbsolute', '(oa{sv}udd)', node,
                     self.position[0] * lw / width, self.position[1] * lh / height)

    def button(self, code, down):
        self._notify('NotifyPointerButton', '(oa{sv}iu)', code, int(down))

    def wheel(self, sideways, notches):
        # libinput counts down as positive, the protocol counts up.
        self._notify('NotifyPointerAxisDiscrete', '(oa{sv}ui)', int(sideways), notches if sideways else -notches)

    def key(self, code, down):
        self._notify('NotifyKeyboardKeycode', '(oa{sv}iu)', code, int(down))

    def type_text(self, text, helper):
        text = text.replace('\r\n', '\n')
        # GNOME drops a keysym that no key of the current layout carries, so other text is pasted.
        plain = all(c in '\n\t' or ' ' <= c <= '~' for c in text)
        kind, name = self.source_now()
        if not (plain and kind == 'xkb' and layout_kind(kind, name) != 'other') and self.clipboard:
            helper.paste(text)
            return
        for sym in map(keysym, text):
            if sym:
                self._notify('NotifyKeyboardKeysym', '(oa{sv}iu)', sym, 1)
                self._notify('NotifyKeyboardKeysym', '(oa{sv}iu)', sym, 0)

    def set_clipboard(self, text):
        if not (self.ready and self.clipboard):
            return False
        self.clip = text.encode()
        types = GLib.Variant('as', ['text/plain;charset=utf-8', 'text/plain', 'UTF8_STRING'])
        try:
            self._call(CLIP, 'SetSelection', '(oa{sv})', (self.session, {'mime_types': types}))
        except GLib.Error as e:
            warn(f'clipboard: {e.message}')
            return False
        return True

    def _transfer(self, _bus, _sender, _path, _interface, _signal, parameters):
        """A program on the PC is pasting what was set here."""
        session, _mime, serial = parameters.unpack()
        if session != self.session:
            return
        done = False
        try:
            answer, fds = self.bus.call_with_unix_fd_list_sync(
                PORTAL, PORTAL_PATH, CLIP, 'SelectionWrite', GLib.Variant('(ou)', (session, serial)),
                None, 0, 2000, None, None)
            fd = fds.get(answer.unpack()[0])
            os.set_blocking(fd, True)
            with os.fdopen(fd, 'wb') as pipe:
                pipe.write(self.clip)
            done = True
        except (GLib.Error, OSError) as e:
            warn(f'clipboard: {e}')
        try:
            self._call(CLIP, 'SelectionWriteDone', '(oub)', (session, serial, done))
        except GLib.Error as e:
            warn(f'clipboard: {e.message}')

    def close(self):
        self.round += 1
        self.flow = None
        self._close_session()
        self._unlock()
        self.bus.flush_sync(None)


def choose():
    """Wayland through the portals, else X11, else nothing to show."""
    try:
        if os.environ.get('WAYLAND_DISPLAY') or os.environ.get('XDG_SESSION_TYPE') == 'wayland':
            return PortalSource(os.environ.get('KNOCKPC_DATA'))
        if os.environ.get('DISPLAY'):
            return X11Source()
        warn('no desktop in this session: neither WAYLAND_DISPLAY nor DISPLAY is set')
    except (OSError, AttributeError, GLib.Error) as e:
        warn(f'the desktop cannot be reached: {e}')
    return Source()


def keep_screen_on():
    """While someone watches the display does not blank. Ends by itself when this process does."""
    try:
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    except GLib.Error:
        return
    for name, path, signature, args in (
            ('org.gnome.SessionManager', '/org/gnome/SessionManager', '(susu)', ('KnockPC', 0, 'Screen is being watched', 8)),
            ('org.freedesktop.ScreenSaver', '/org/freedesktop/ScreenSaver', '(ss)', ('KnockPC', 'Screen is being watched'))):
        try:
            bus.call_sync(name, path, name, 'Inhibit', GLib.Variant(signature, args), None, 0, 1000, None)
            return
        except GLib.Error:
            pass


def power(root='/sys/class/power_supply'):
    """(plugged, battery percent or -1)."""
    mains, charge = [], -1

    def read(*parts):
        try:
            with open(os.path.join(root, *parts)) as f:
                return f.read().strip()
        except OSError:
            return ''
    try:
        names = os.listdir(root)
    except OSError:
        names = []
    for name in names:
        kind = read(name, 'type')
        if kind == 'Mains' or kind == 'USB':
            mains.append(read(name, 'online') == '1')
        elif kind == 'Battery' and read(name, 'scope') != 'Device':  # not the mouse's battery
            value = read(name, 'capacity')
            if value.isdigit():
                charge = min(100, int(value))
    return (any(mains) if mains and charge >= 0 else True), charge


# ---------------------------------------------------------------- the protocol

class Helper:
    def __init__(self, source, into=0, out=1):
        self.source, self.into, self.out = source, into, out
        self.loop = GLib.MainLoop()
        self.differ = Differ()
        self.jpeg = None
        self.credits = 0
        self.full = True
        self.held_keys, self.held_buttons = set(), set()
        self.scroll = [0, 0]
        self.pasting = bytearray()
        self.incoming = b''
        self.said = None
        self.cursor = None
        self.started = self.changed_at = self.input_at = 0.0
        self.timer = None
        self.due = 0.0
        self.slow_at = -10.0
        self.plugged, self.battery, self.keys = True, -1, 'us'
        self.done = False

    def send(self, kind, body):
        data = memoryview(struct.pack('<IB', len(body) + 1, kind) + body)
        while data:
            data = data[os.write(self.out, data):]

    # -- commands

    def command(self, line):
        part = line.split(' ')
        name = part[0]
        if name == 'n':
            self.credits = min(3, self.credits + 1)
            return
        self.input_at = time.monotonic()
        if name == 's':
            if len(part) > 1:
                self.source.pick(int(part[1]))
            else:
                self.source.next_screen()
            self.full = True
        elif name == 'a':
            self.source.move(int(part[1]), int(part[2]))
        elif name in ('d', 'u'):
            self.button(int(part[1]), name == 'd')
        elif name == 'w':
            sideways = part[1] != '1'
            total = self.scroll[sideways] + int(part[2])
            notches = int(total / 120)
            self.scroll[sideways] = total - notches * 120
            if notches:
                self.source.wheel(sideways, notches)
        elif name in ('kd', 'ku'):
            code = evdev(int(part[1]))
            if code:
                self.key(code, name == 'kd')
        elif name == 'v':
            code = VIRTUAL.get(int(part[1]))
            if code == 122 and self.keys == 'jis':
                code = 93  # Kana
            if code:
                self.key(code, True)
                self.key(code, False)
        elif name == 't':
            self.source.type_text(base64.b64decode(part[1]).decode('utf-8', 'replace'), self)
        elif name == 'c':
            if len(self.pasting) < PASTE_LIMIT * 3:
                self.pasting += base64.b64decode(part[1])
        elif name == 'p':
            text = self.pasting.decode('utf-8', 'replace').replace('\r\n', '\n')
            self.pasting.clear()
            if text:
                self.paste(text)

    def key(self, code, down):
        if down:
            if code in self.held_keys:
                return  # the desktop repeats a held key itself; a second press would only confuse it
            self.held_keys.add(code)
        else:
            self.held_keys.discard(code)
        self.source.key(code, down)

    def button(self, number, down):
        code = BUTTONS.get(number)
        if code is None or down == (code in self.held_buttons):
            return
        self.held_buttons.symmetric_difference_update({code})
        self.source.button(code, down)

    def paste(self, text):
        if not self.source.set_clipboard(text):
            warn('the text could not be put on the clipboard')
            return
        time.sleep(0.05)
        ours = [c for c in (CTRL, KEY_V) if c not in self.held_keys]
        for code in ours:
            self.key(code, True)
        for code in reversed(ours):
            self.key(code, False)

    def release(self):
        for code in list(self.held_buttons):
            self.held_buttons.discard(code)
            self.source.button(code, False)
        for code in list(self.held_keys):
            self.key(code, False)

    def read(self, *_):
        try:
            chunk = os.read(self.into, 65536)
        except OSError:
            chunk = b''
        if not chunk:
            self.quit()
            return False
        *lines, self.incoming = (self.incoming + chunk).split(b'\n')
        for line in lines:
            try:
                self.command(line.decode('ascii').rstrip('\r'))
            except (ValueError, IndexError):
                pass
            except Exception as e:  # one command that fails must not end the session
                warn(f'command failed: {e}')
        if len(self.incoming) > 8192:
            self.incoming = b''
        self.soon()
        return True

    # -- looking

    def pause(self):
        """Often while things move, rarely when the desktop is still: less heat and noise."""
        quiet = time.monotonic() - max(self.changed_at, self.input_at)
        return 0.06 if quiet < 1.5 else 0.2 if quiet < 10 else 0.4

    def soon(self):
        self.schedule(self.started + self.pause())

    def schedule(self, at):
        if self.done or (self.timer and self.due <= at):
            return
        if self.timer:
            GLib.source_remove(self.timer)
        self.due = at
        self.timer = GLib.timeout_add(max(0, int((at - time.monotonic()) * 1000)), self.look)

    def look(self):
        self.timer = None
        self.started = start = time.monotonic()
        try:
            wait = self.step(start)
        except BrokenPipeError:
            self.quit()
            return False
        except Exception as e:
            warn(f'looking failed: {e}')
            wait = 1.0
        self.schedule(start + wait)
        return False

    def step(self, start):
        source = self.source
        source.tick()
        state = source.state()
        if state is None:
            return 0.1
        usable, why = state
        if start - self.slow_at > 1:
            self.slow_at = start
            self.plugged, self.battery = power()
        self.keys = source.layout()
        status = {'kind': 'screen', 'keys': self.keys, 'usable': usable, 'plugged': self.plugged,
                  'battery': self.battery, 'hangul': False, 'screens': source.screens}
        if source.areas:
            status.update(areas=[list(a) for a in source.areas], shown=source.index, all=False)
        if not usable:
            status['why'] = why
        if status != self.said:
            self.said = status
            self.send(2, json.dumps(status, separators=(',', ':')).encode())
        if not usable:
            self.full = True
            return 0.5
        if self.credits <= 0:
            return 1.0
        frame = source.grab(self.full)
        parts = []
        if frame:
            address, stride, width, height = frame[:4]
            parts = self.differ.changed(address, stride, width, height, self.full)
            self.full = False
        elif self.full:
            return 0.06
        cursor = source.cursor()
        moved = cursor != self.cursor
        self.cursor = cursor
        if parts or moved:
            if parts:
                self.changed_at = start
            self.send(1, self.picture(parts, cursor))
            self.credits -= 1
        return self.pause()

    def picture(self, parts, cursor):
        if not self.jpeg:
            self.jpeg = Jpeg()
        differ = self.differ
        row = differ.width * 4
        body = [struct.pack('<HHhhH', differ.width, differ.height,
                            *(max(-1, min(32767, v)) for v in cursor), len(parts))]
        for x, y, width, height in parts:
            data = self.jpeg.encode(differ.address + y * row + x * 4, row, width, height)
            body += [struct.pack('<HHHHi', x, y, width, height, len(data)), data]
        return b''.join(body)

    # -- life

    def quit(self, *_):
        if not self.done:
            self.done = True
            try:
                self.release()
            finally:
                self.loop.quit()
        return False

    def run(self):
        for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            GLib.unix_signal_add(GLib.PRIORITY_HIGH, number, self.quit)
        GLib.unix_fd_add_full(GLib.PRIORITY_DEFAULT, self.into,
                              GLib.IOCondition.IN | GLib.IOCondition.HUP | GLib.IOCondition.ERR, self.read)
        self.source.start(self.soon)
        self.schedule(time.monotonic())
        try:
            self.loop.run()
        finally:
            self.release()
            self.source.close()


def main(source=None):
    source = source or choose()
    if type(source) is not Source:
        keep_screen_on()
    Helper(source).run()
    return 0


if __name__ == '__main__':
    sys.exit(main())
