#!/usr/bin/env python3
"""Tests of helper/desktop.py without a real desktop: python3 test/desktop.test.py
(bench: CPU and memory on synthetic 1920x1080 frames. KNOCKPC_X11_TEST=1 also presses keys in the X server.)"""
import ctypes as C
import importlib.util
import json
import os
import random
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import uuid

HERE = os.path.abspath(__file__)
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('desktop', os.path.join(ROOT, 'helper', 'desktop.py'))
desktop = importlib.util.module_from_spec(spec)
spec.loader.exec_module(desktop)
from gi.repository import Gio, GLib  # noqa: E402

BLUE, RED, WHITE = b'\xff\x00\x00\x00', b'\x00\x00\xff\x00', b'\xff\xff\xff\x00'  # BGRX


def address(data):
    return C.cast(C.c_char_p(data), C.c_void_p).value


def solid(width, height, colour=BLUE):
    return bytearray(colour * (width * height))


def paint(frame, width, x, y, w, h, colour):
    for line in range(y, y + h):
        frame[(line * width + x) * 4:(line * width + x + w) * 4] = colour * w


def log(*what):
    with open(os.environ['FAKE_LOG'], 'a') as f:
        f.write(json.dumps(what) + '\n')


def logged(path):
    try:
        with open(path) as f:
            return [json.loads(line) for line in f]
    except OSError:
        return []


def decode(jpeg):
    """(width, height, pixel(x, y) -> (r, g, b)), through gdk-pixbuf. Used by the tests only."""
    g = C.CDLL('libgdk_pixbuf-2.0.so.0')
    o = C.CDLL('libgobject-2.0.so.0')
    for name, result, *args in [('gdk_pixbuf_loader_new', C.c_void_p), ('gdk_pixbuf_loader_write', C.c_int, C.c_void_p, C.c_char_p, C.c_size_t, C.c_void_p),
                                ('gdk_pixbuf_loader_close', C.c_int, C.c_void_p, C.c_void_p), ('gdk_pixbuf_loader_get_pixbuf', C.c_void_p, C.c_void_p),
                                ('gdk_pixbuf_get_width', C.c_int, C.c_void_p), ('gdk_pixbuf_get_height', C.c_int, C.c_void_p),
                                ('gdk_pixbuf_get_rowstride', C.c_int, C.c_void_p), ('gdk_pixbuf_get_n_channels', C.c_int, C.c_void_p),
                                ('gdk_pixbuf_get_pixels', C.c_void_p, C.c_void_p)]:
        f = getattr(g, name)
        f.restype, f.argtypes = result, args
    o.g_object_unref.argtypes = [C.c_void_p]
    loader = g.gdk_pixbuf_loader_new()
    assert g.gdk_pixbuf_loader_write(loader, jpeg, len(jpeg), None) and g.gdk_pixbuf_loader_close(loader, None)
    p = g.gdk_pixbuf_loader_get_pixbuf(loader)
    w, h, stride, n = (getattr(g, f'gdk_pixbuf_get_{x}')(p) for x in ('width', 'height', 'rowstride', 'n_channels'))
    data = C.string_at(g.gdk_pixbuf_get_pixels(p), stride * (h - 1) + w * n)
    o.g_object_unref(loader)
    return w, h, lambda x, y: tuple(data[y * stride + x * n: y * stride + x * n + 3])


def near(got, want):
    return all(abs(a - b) < 24 for a, b in zip(got, want))


def picture(body):
    width, height, cx, cy, count = struct.unpack_from('<HHhhH', body)
    at, pieces = 10, []
    for _ in range(count):
        x, y, w, h, size = struct.unpack_from('<HHHHi', body, at)
        pieces.append((x, y, w, h, body[at + 12:at + 12 + size]))
        at += 12 + size
    assert at == len(body)
    return width, height, (cx, cy), pieces


# ------------------------------------------------------------ children: the helper with something faked

class FakeSource(desktop.Source):
    """A 640x384 desktop. The pointer moves where it is told; a click paints a square there."""
    screens = 2
    W, H = 640, 384

    def __init__(self):
        self.frame = solid(self.W, self.H)
        self.at = (10, 20)
        self.fresh = True
        self.changed = lambda: None

    def start(self, changed):
        self.changed = changed

    def state(self):
        return True, None

    def grab(self, force):
        if not (self.fresh or force):
            return None
        self.fresh = False
        self.data = bytes(self.frame)
        return address(self.data), self.W * 4, self.W, self.H, self.data

    def cursor(self):
        return self.at

    def move(self, x, y):
        self.at = (x, y)
        log('move', x, y)

    def button(self, code, down):
        log('button', code, down)
        if down:
            paint(self.frame, self.W, 300, 200, 20, 20, RED)
            self.fresh = True

    def wheel(self, sideways, notches):
        log('wheel', int(sideways), notches)

    def key(self, code, down):
        log('key', code, down)

    def type_text(self, text, helper):
        log('text', text)

    def set_clipboard(self, text):
        log('clipboard', text)
        return True

    def next_screen(self):
        log('screen')

    def close(self):
        log('closed')


class FakeStream:
    def __init__(self, fd, node, changed):
        os.fstat(fd)
        log('stream', node)
        self.frames = [(bytes(solid(640, 384)), 640, 384)]

    def pull(self):
        return self.frames.pop() if self.frames else None

    def broken(self):
        return False

    def close(self):
        pass


def fake_portal():
    """org.freedesktop.portal.Desktop and the GNOME screen saver, as far as the helper uses them."""
    xml = '''<node>
    <interface name="org.freedesktop.portal.RemoteDesktop">
     <method name="CreateSession"><arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method>
     <method name="SelectDevices"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method>
     <method name="Start"><arg type="o" direction="in"/><arg type="s" direction="in"/><arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method>
     <method name="NotifyPointerMotionAbsolute"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/><arg type="u" direction="in"/><arg type="d" direction="in"/><arg type="d" direction="in"/></method>
     <method name="NotifyPointerButton"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/><arg type="i" direction="in"/><arg type="u" direction="in"/></method>
     <method name="NotifyPointerAxisDiscrete"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/><arg type="u" direction="in"/><arg type="i" direction="in"/></method>
     <method name="NotifyKeyboardKeycode"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/><arg type="i" direction="in"/><arg type="u" direction="in"/></method>
     <method name="NotifyKeyboardKeysym"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/><arg type="i" direction="in"/><arg type="u" direction="in"/></method>
     <property name="version" type="u" access="read"/>
    </interface>
    <interface name="org.freedesktop.portal.ScreenCast">
     <method name="SelectSources"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method>
     <method name="OpenPipeWireRemote"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/><arg type="h" direction="out"/></method>
    </interface>
    <interface name="org.freedesktop.portal.Clipboard">
     <method name="RequestClipboard"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/></method>
     <method name="SetSelection"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/></method>
     <method name="SelectionWrite"><arg type="o" direction="in"/><arg type="u" direction="in"/><arg type="h" direction="out"/></method>
     <method name="SelectionWriteDone"><arg type="o" direction="in"/><arg type="u" direction="in"/><arg type="b" direction="in"/></method>
    </interface>
    <interface name="org.gnome.ScreenSaver"><method name="GetActive"><arg type="b" direction="out"/></method></interface>
    <interface name="test.Control">
     <method name="Lock"><arg type="b" direction="in"/></method>
     <method name="CloseSessions"/>
    </interface>
    </node>'''
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    sessions, tokens, pipes = {}, set(), {}
    state = {'locked': False}
    V = GLib.Variant

    def respond(sender, options, results, code=0, after=10):
        path = f"/org/freedesktop/portal/desktop/request/{sender[1:].replace('.', '_')}/{options['handle_token']}"

        def emit():
            bus.emit_signal(sender, path, 'org.freedesktop.portal.Request', 'Response', V('(ua{sv})', (code, results)))
            return False
        GLib.timeout_add(after, emit)
        return V('(o)', (path,))

    def close_sessions():
        for path, s in list(sessions.items()):
            bus.emit_signal(s['sender'], path, 'org.freedesktop.portal.Session', 'Closed', V('(a{sv})', ({},)))
            del sessions[path]

    def call(_bus, sender, path, interface, method, parameters, invocation):
        args = parameters.unpack()
        if method.startswith('Notify'):
            log(method, *args[2:])
            return invocation.return_value(None)
        if method == 'CreateSession':
            session = f"/org/freedesktop/portal/desktop/session/{sender[1:].replace('.', '_')}/{args[0]['session_handle_token']}"
            sessions[session] = {'sender': sender, 'restored': None}
            return invocation.return_value(respond(sender, args[0], {'session_handle': V('s', session)}))
        if method == 'SelectDevices':
            session, options = args
            token = options.get('restore_token')
            log('select', options.get('persist_mode'), token)
            if token in tokens:  # single use: gone now, back after Start
                tokens.remove(token)
                sessions[session]['restored'] = token
            return invocation.return_value(respond(sender, options, {}))
        if method == 'SelectSources':
            log('sources', args[1].get('cursor_mode'), args[1].get('multiple'), 'persist_mode' in args[1])
            return invocation.return_value(respond(sender, args[1], {}))
        if method == 'Start':
            session, _parent, options = args
            restored = sessions[session]['restored']
            after = 10
            if not restored:
                log('dialog')
                after = int(os.environ.get('FAKE_DIALOG_MS', '100'))
                if os.environ.get('FAKE_DENY'):
                    return invocation.return_value(respond(sender, options, {}, code=1, after=after))
            token = restored or str(uuid.uuid4())
            tokens.add(token)
            streams = [(42, {'size': V('(ii)', (320, 192)), 'position': V('(ii)', (0, 0))})]
            if os.environ.get('FAKE_MONITORS'):
                streams.append((43, {'size': V('(ii)', (640, 400)), 'position': V('(ii)', (320, 0))}))
            return invocation.return_value(respond(sender, options, {
                'devices': V('u', 3), 'streams': V('a(ua{sv})', streams), 'restore_token': V('s', token),
                'clipboard_enabled': V('b', True)}, after=after))
        if method in ('OpenPipeWireRemote', 'SelectionWrite'):
            if method == 'OpenPipeWireRemote':
                given = os.open('/dev/null', os.O_RDONLY)
            else:
                read_end, given = os.pipe()
                pipes[args[1]] = read_end
            fds = Gio.UnixFDList.new()
            index = fds.append(given)
            os.close(given)
            return invocation.return_value_with_unix_fd_list(V('(h)', (index,)), fds)
        if method == 'SetSelection':
            session = args[0]
            GLib.timeout_add(150, lambda: bus.emit_signal(
                sender, '/org/freedesktop/portal/desktop', 'org.freedesktop.portal.Clipboard', 'SelectionTransfer',
                V('(osu)', (session, 'text/plain;charset=utf-8', 7))) and False)
        elif method == 'SelectionWriteDone':
            with os.fdopen(pipes.pop(args[1]), 'rb') as pipe:
                log('pasted', pipe.read().decode(), args[2])
        elif method == 'GetActive':
            return invocation.return_value(V('(b)', (state['locked'],)))
        elif method == 'Lock':
            state['locked'] = args[0]
            if args[0]:
                close_sessions()
        elif method == 'CloseSessions':
            close_sessions()
        invocation.return_value(None)

    for interface in Gio.DBusNodeInfo.new_for_xml(xml).interfaces:
        where = '/org/gnome/ScreenSaver' if interface.name == 'org.gnome.ScreenSaver' else '/org/freedesktop/portal/desktop'
        bus.register_object(where, interface, call, lambda *_: V('u', 2), None)
    loop = GLib.MainLoop()

    def named(*_):
        print('ready', flush=True)
    Gio.bus_own_name_on_connection(bus, 'org.gnome.ScreenSaver', 0, None, None)
    Gio.bus_own_name_on_connection(bus, 'org.freedesktop.portal.Desktop', 0, named, None)
    loop.run()


# ------------------------------------------------------------ talking to a child

class Child:
    def __init__(self, mode, env):
        self.process = subprocess.Popen([sys.executable, HERE, mode], env=env, stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.buffer = b''

    def say(self, *lines):
        self.process.stdin.write(''.join(f'{line}\n' for line in lines).encode())
        self.process.stdin.flush()

    def message(self, timeout=5.0):
        end = time.monotonic() + timeout
        while True:
            if len(self.buffer) >= 4:
                need = 4 + struct.unpack_from('<I', self.buffer)[0]
                if len(self.buffer) >= need:
                    one, self.buffer = self.buffer[4:need], self.buffer[need:]
                    return one[0], one[1:]
            left = end - time.monotonic()
            if left <= 0 or not select.select([self.process.stdout], [], [], left)[0]:
                return None
            chunk = os.read(self.process.stdout.fileno(), 1 << 20)
            if not chunk:
                return None
            self.buffer += chunk

    def status(self, wanted, timeout=6.0):
        end = time.monotonic() + timeout
        seen = []
        while time.monotonic() < end:
            got = self.message(end - time.monotonic())
            if got and got[0] == 2:
                seen.append(json.loads(got[1]))
                if wanted(seen[-1]):
                    return seen[-1]
        raise AssertionError(f'no such status; seen {seen}')

    def picture(self, timeout=5.0):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            got = self.message(end - time.monotonic())
            if got and got[0] == 1:
                return picture(got[1])
        return None

    def end(self, how='stdin'):
        if how == 'stdin':
            self.process.stdin.close()
        else:
            self.process.send_signal(how)
        code = self.process.wait(5)
        errors = self.process.stderr.read().decode()
        self.process.stdout.close()
        self.process.stderr.close()
        if not self.process.stdin.closed:
            self.process.stdin.close()
        return code, errors


# ------------------------------------------------------------ tests

class Conversions(unittest.TestCase):
    def test_scancodes(self):
        for scan, code in {1: 1, 30: 30, 0x57: 87, 0x58: 88, 0xe048: 103, 0xe05b: 125, 0xe01d: 97, 0xe038: 100, 0xe035: 98, 0x73: 89, 0x7d: 124}.items():
            self.assertEqual(desktop.evdev(scan), code, hex(scan))
        self.assertIsNone(desktop.evdev(0))
        self.assertIsNone(desktop.evdev(0xe02a))

    def test_every_key_of_the_phone_keyboard(self):
        text = ''
        for name in ('keyboard.js', 'layouts.js', 'keys.js'):
            path = os.path.join(ROOT, 'web', name)
            if os.path.exists(path):
                with open(path, encoding='utf-8') as f:
                    text += f.read()
        scans = {int(c, 16) for c in re.findall(r'\b0x(?:e0)?[0-9a-f]{1,2}\b', text)}  # longer ones are letters
        self.assertGreater(len(scans), 20)
        for c in scans | set(range(1, 0x54)) | {87, 88}:
            self.assertIsNotNone(desktop.evdev(c), hex(c))
        for v in re.findall(r"'v(\d+)'", text):
            self.assertIn(int(v), desktop.VIRTUAL)

    def test_keysyms_and_layouts(self):
        self.assertEqual([desktop.keysym(c) for c in 'a~\né한😀'], [0x61, 0x7e, 0xff0d, 0xe9, 0x0100d55c, 0x0101f600])
        self.assertIsNone(desktop.keysym('\x01'))
        for source, kind in {('xkb', 'us'): 'us', ('xkb', 'kr+kr104'): 'us', ('xkb', 'jp'): 'jis', ('xkb', 'ru'): 'other',
                             ('xkb', 'us+dvorak'): 'other', ('ibus', 'hangul'): 'us', ('ibus', 'mozc-jp'): 'jis'}.items():
            self.assertEqual(desktop.layout_kind(*source), kind, source)


class Pictures(unittest.TestCase):
    def changed(self, differ, frame, w, h, **more):
        data = bytes(frame)
        return differ.changed(address(data), w * 4, w, h, **more)

    def test_only_changed_tiles(self):
        w, h = 1920, 1080
        frame, differ = solid(w, h), desktop.Differ()
        self.assertEqual(self.changed(differ, frame, w, h), [(0, 0, w, h)])
        self.assertEqual(self.changed(differ, frame, w, h), [])
        paint(frame, w, 700, 500, 1, 1, RED)
        self.assertEqual(self.changed(differ, frame, w, h), [(640, 384, 128, 128)])
        self.assertEqual(self.changed(differ, frame, w, h), [])
        paint(frame, w, 100, 100, 100, 10, RED)  # two tiles side by side become one piece
        paint(frame, w, 1919, 1079, 1, 1, RED)  # the last, smaller tile
        self.assertEqual(self.changed(differ, frame, w, h), [(0, 0, 256, 128), (1792, 1024, 128, 56)])
        paint(frame, w, 0, 0, w, 800, WHITE)
        self.assertEqual(self.changed(differ, frame, w, h), [(0, 0, w, h)])
        self.assertEqual(self.changed(differ, frame, w, h, everything=True), [(0, 0, w, h)])

    def test_padded_lines(self):
        w, h, stride = 200, 150, 200 * 4 + 64
        differ = desktop.Differ()
        frame = bytearray(stride * h)
        for change in (None, (140 * stride + 150 * 4)):
            if change:
                frame[change] = 9
            data = bytes(frame)
            got = differ.changed(address(data), stride, w, h)
        self.assertEqual(got, [(128, 128, 72, 22)])
        frame[800] = 7  # only in the padding
        data = bytes(frame)
        self.assertEqual(differ.changed(address(data), stride, w, h), [])

    def test_jpeg_keeps_place_and_colour(self):
        w, h = 300, 200
        frame = solid(w, h)
        paint(frame, w, 100, 50, 60, 40, RED)
        data = bytes(frame)
        coder = desktop.Jpeg()
        for _ in range(3):  # the compressor is used again and again
            width, height, pixel = decode(coder.encode(address(data) + 50 * w * 4 + 90 * 4, w * 4, 80, 40))
        self.assertEqual((width, height), (80, 40))
        self.assertTrue(near(pixel(2, 20), (0, 0, 255)), pixel(2, 20))
        self.assertTrue(near(pixel(40, 20), (255, 0, 0)), pixel(40, 20))


class Small(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.folder)

    def test_token_is_private(self):
        token = str(uuid.uuid4())
        desktop.save_token(self.folder, token)
        self.assertEqual(desktop.read_token(self.folder), token)
        self.assertEqual(os.stat(os.path.join(self.folder, 'portal-token')).st_mode & 0o777, 0o600)
        with open(os.path.join(self.folder, 'portal-token'), 'w') as f:
            f.write('rubbish')
        self.assertIsNone(desktop.read_token(self.folder))

    def test_power(self):
        self.assertEqual(desktop.power(os.path.join(self.folder, 'none')), (True, -1))
        for name, files in {'AC': {'type': 'Mains', 'online': '0'}, 'BAT0': {'type': 'Battery', 'capacity': '80'},
                            'mouse': {'type': 'Battery', 'capacity': '5', 'scope': 'Device'}}.items():
            os.mkdir(os.path.join(self.folder, name))
            for file, text in files.items():
                with open(os.path.join(self.folder, name, file), 'w') as f:
                    f.write(text + '\n')
        self.assertEqual(desktop.power(self.folder), (False, 80))


class Protocol(unittest.TestCase):
    def setUp(self):
        folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, folder)
        self.log = os.path.join(folder, 'log')
        self.child = Child('child-fake', {**os.environ, 'FAKE_LOG': self.log, 'DBUS_SESSION_BUS_ADDRESS': 'unix:path=/nonexistent'})
        self.addCleanup(lambda: self.child.process.poll() is None and self.child.process.kill())

    def test_pictures_and_input(self):
        status = self.child.status(lambda s: True)
        self.assertEqual({k: status[k] for k in ('kind', 'usable', 'keys', 'hangul', 'screens')},
                         {'kind': 'screen', 'usable': True, 'keys': 'us', 'hangul': False, 'screens': 2})
        self.assertIsNone(self.child.picture(0.5), 'nothing without a credit')
        self.child.say('n')
        width, height, cursor, pieces = self.child.picture()
        self.assertEqual((width, height, cursor, [p[:4] for p in pieces]), (640, 384, (10, 20), [(0, 0, 640, 384)]))
        self.child.say('n')
        self.assertIsNone(self.child.picture(0.5), 'nothing changed')
        self.child.say('a 100 101')  # only the pointer: a picture with no pieces
        self.assertEqual(self.child.picture()[2:], ((100, 101), []))
        self.child.say('n', 'd 0')
        pieces = self.child.picture()[3]
        self.assertEqual([p[:4] for p in pieces], [(256, 128, 128, 128)])
        self.assertTrue(near(decode(pieces[0][4])[2](310 - 256, 210 - 128), (255, 0, 0)))
        self.child.say('u 0', 'u 0', 'd 1', 'w 1 60', 'w 1 60', 'w 1 -120', 'w 0 240', 'nonsense', 'a x y', 'kd', 't a', 's',
                       'kd 30', 'kd 30', 'ku 30', 'v 21', 't 7ZWc', 'c 7ZWc', 'c 6riA', 'p', 'kd 42', 'kd 57416', 'd 2')
        time.sleep(0.5)
        code, errors = self.child.end()
        self.assertEqual(code, 0, errors)
        got = [e for e in logged(self.log) if e[0] not in ('move',)]
        self.assertEqual(got, [
            ['button', 272, True], ['button', 272, False], ['wheel', 0, 1], ['wheel', 0, -1], ['wheel', 1, 2], ['screen'],
            ['key', 30, True], ['key', 30, False], ['key', 122, True], ['key', 122, False], ['text', '한'],
            ['clipboard', '한글'], ['key', 29, True], ['key', 47, True], ['key', 47, False], ['key', 29, False],
            ['key', 42, True], ['key', 103, True], ['button', 273, True],
            ['button', 273, False], got[-3], got[-2], ['closed']])
        self.assertEqual(sorted(got[-3:-1]), [['key', 42, False], ['key', 103, False]])

    def test_no_more_than_three_pictures_wait(self):
        self.child.status(lambda s: True)
        self.child.say('n', 'n', 'n', 'n', 'n', 'n')
        self.assertIsNotNone(self.child.picture())
        sent = 1
        for x in range(8):
            self.child.say(f'a {x} 1')
            sent += self.child.picture(0.4) is not None
        self.assertEqual(sent, 3)
        self.assertEqual(self.child.end()[0], 0)

    def test_held_keys_are_let_go_when_killed(self):
        self.child.status(lambda s: True)
        self.child.say('kd 29', 'd 0')
        time.sleep(0.4)
        code, errors = self.child.end(signal.SIGTERM)
        self.assertEqual(code, 0, errors)
        self.assertEqual(logged(self.log)[-3:], [['button', 272, False], ['key', 29, False], ['closed']])


@unittest.skipUnless(shutil.which('dbus-daemon'), 'no dbus-daemon')
class Portal(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.folder)
        self.bus = subprocess.Popen(['dbus-daemon', '--session', '--nofork', '--print-address=1',
                                     f'--address=unix:path={self.folder}/bus'], stdout=subprocess.PIPE)
        address_ = self.bus.stdout.readline().decode().strip()
        self.log = os.path.join(self.folder, 'log')
        self.env = {**os.environ, 'DBUS_SESSION_BUS_ADDRESS': address_, 'FAKE_LOG': self.log, 'KNOCKPC_DATA': self.folder,
                    'GSETTINGS_BACKEND': 'memory'}
        self.running = [self.bus]
        self.addCleanup(self.stop)

    def stop(self):
        for p in reversed(self.running):
            if p.poll() is None:
                p.kill()
            p.wait(5)
            for pipe in (p.stdin, p.stdout, p.stderr):
                if pipe and not pipe.closed:
                    pipe.close()

    def portal(self, **env):
        p = subprocess.Popen([sys.executable, HERE, 'fake-portal'], env={**self.env, **env}, stdout=subprocess.PIPE)
        self.running.append(p)
        self.assertEqual(p.stdout.readline().strip(), b'ready')

    def helper(self):
        child = Child('child-portal', self.env)
        self.running.append(child.process)
        return child

    def control(self, method, *value):
        subprocess.run(['gdbus', 'call', '--session', '--dest', 'org.freedesktop.portal.Desktop', '--object-path',
                        '/org/freedesktop/portal/desktop', '--method', f'test.Control.{method}', *value],
                       env=self.env, check=True, capture_output=True, timeout=5)

    def entries(self, name):
        return [e[1:] for e in logged(self.log) if e[0] == name]

    def usable(self, child):
        return child.status(lambda s: s['usable'])

    def test_permission_input_and_token(self):
        self.portal(FAKE_DIALOG_MS='1500')
        child = self.helper()
        waiting = child.status(lambda s: True)
        self.assertEqual((waiting['usable'], waiting['why']), (False, 'permission'))
        self.assertEqual(self.usable(child)['screens'], 1)
        child.say('n')
        width, height, cursor, pieces = child.picture()
        self.assertEqual((width, height, cursor, len(pieces)), (640, 384, (320, 192), 1))
        child.say('a 100 50', 'd 0', 'u 0', 'w 1 120', 'w 0 -120', 'kd 30', 't YQ==', 't 7ZWc')
        time.sleep(0.8)
        child.say('kd 42')
        time.sleep(0.2)
        code, errors = child.end()
        self.assertEqual(code, 0, errors)
        self.assertEqual(self.entries('NotifyPointerMotionAbsolute'), [[42, 50.0, 25.0]])  # pixels to portal units
        self.assertEqual(self.entries('NotifyPointerButton'), [[272, 1], [272, 0]])
        self.assertEqual(self.entries('NotifyPointerAxisDiscrete'), [[0, -1], [1, -1]])
        self.assertEqual(self.entries('NotifyKeyboardKeysym'), [[97, 1], [97, 0]])  # what the layout has is typed
        self.assertEqual(self.entries('pasted'), [['한', True]])  # what it has not is pasted
        self.assertEqual(self.entries('NotifyKeyboardKeycode'), [[30, 1], [29, 1], [47, 1], [47, 0], [29, 0], [42, 1], [30, 0], [42, 0]]
                         if self.entries('NotifyKeyboardKeycode')[-2] == [30, 0] else
                         [[30, 1], [29, 1], [47, 1], [47, 0], [29, 0], [42, 1], [42, 0], [30, 0]])
        self.assertEqual(self.entries('sources'), [[2, True, False]])
        self.assertEqual(self.entries('select'), [[2, None]])
        token = desktop.read_token(self.folder)
        self.assertIsNotNone(token)
        again = self.helper()
        self.usable(again)
        again.end()
        self.assertEqual(self.entries('select')[-1], [2, token])
        self.assertEqual(len(self.entries('dialog')), 1, 'asked only once')

    def test_two_monitors(self):
        self.portal(FAKE_MONITORS='2')
        child = self.helper()
        status = self.usable(child)
        self.assertEqual((status['areas'], status['shown'], status['all']), ([[0, 0, 320, 192], [320, 0, 640, 400]], 0, False))
        child.say('s 5', 's 1')
        child.status(lambda s: s['shown'] == 1)
        self.assertEqual([e[0] for e in self.entries('stream')][-1], 43)
        child.say('s')
        child.status(lambda s: s['shown'] == 0)
        self.assertEqual(child.end()[0], 0)

    def test_viewers_take_turns(self):
        self.portal(FAKE_DIALOG_MS='1000')
        viewers = [self.helper() for _ in range(3)]
        for v in viewers:
            self.usable(v)
        self.assertEqual(len(self.entries('dialog')), 1, 'one question for all of them')
        for v in viewers:
            v.end()

    def test_denied(self):
        self.portal(FAKE_DENY='1')
        child = self.helper()
        self.assertEqual(child.status(lambda s: True)['why'], 'permission')
        time.sleep(1.5)
        self.assertEqual(child.end()[0], 0)
        self.assertEqual(len(self.entries('dialog')), 1, 'not asked again')

    def test_lock_and_stop_sharing(self):
        self.portal()
        child = self.helper()
        self.usable(child)
        self.control('Lock', 'true')
        child.status(lambda s: s.get('why') == 'locked')
        self.control('Lock', 'false')
        self.usable(child)
        time.sleep(1.2)
        self.control('CloseSessions')  # the owner presses "stop sharing"
        child.status(lambda s: s.get('why') == 'permission')
        time.sleep(6.5)
        self.control('Lock', 'true')
        child.status(lambda s: s.get('why') == 'locked')
        self.control('Lock', 'false')
        child.status(lambda s: s.get('why') == 'permission')
        time.sleep(1.5)
        self.assertEqual(len(self.entries('stream')), 2, 'shared again after a lock, not after "stop sharing"')
        self.assertEqual(child.end()[0], 0)


@unittest.skipUnless(os.environ.get('DISPLAY'), 'no X display')
class X11(unittest.TestCase):
    """Reads from a picture kept in the X server, so that no window is opened."""

    def setUp(self):
        self.source = desktop.X11Source(selection=b'KNOCKPC_TEST')
        self.addCleanup(self.source.close)
        s = self.source
        P = C.c_void_p
        for name, result, *args in [('XCreatePixmap', C.c_ulong, P, C.c_ulong, C.c_uint, C.c_uint, C.c_uint),
                                    ('XCreateGC', P, P, C.c_ulong, C.c_ulong, P), ('XSetForeground', C.c_int, P, P, C.c_ulong),
                                    ('XFillRectangle', C.c_int, P, C.c_ulong, P, C.c_int, C.c_int, C.c_uint, C.c_uint),
                                    ('XConvertSelection', C.c_int, P, C.c_ulong, C.c_ulong, C.c_ulong, C.c_ulong, C.c_ulong),
                                    ('XGetWindowProperty', C.c_int, P, C.c_ulong, C.c_ulong, C.c_long, C.c_long, C.c_int, C.c_ulong,
                                     C.POINTER(C.c_ulong), C.POINTER(C.c_int), C.POINTER(C.c_ulong), C.POINTER(C.c_ulong), C.POINTER(P)),
                                    ('XQueryKeymap', C.c_int, P, C.c_char_p)]:
            desktop.bind(s.x, name, result, *args)

    def test_capture(self):
        s, x = self.source, self.source.x
        pixmap = x.XCreatePixmap(s.dpy, s.root, 300, 200, x.XDefaultDepth(s.dpy, s.screen))
        gc = x.XCreateGC(s.dpy, pixmap, 0, None)
        for colour, box in ((0x0000ff, (0, 0, 300, 200)), (0xff0000, (100, 50, 60, 40))):
            x.XSetForeground(s.dpy, gc, colour)
            x.XFillRectangle(s.dpy, pixmap, gc, *box)
        s.drawable = pixmap
        for shm in (True, False):
            s.use_shm = shm
            data, stride, w, h, _keep = s.capture(0, 0, 300, 200)
            self.assertEqual(s.use_shm, shm)
            self.assertEqual(C.string_at(data + 60 * stride + 110 * 4, 3), RED[:3], f'shm {shm}')
            self.assertEqual(C.string_at(data + 5 * stride, 3), BLUE[:3], f'shm {shm}')
        s.use_shm = True
        self.assertIsNotNone(s.capture(0, 0, 100, 100))  # another size: the shared memory is made anew
        self.assertIsNone(s.capture(250, 150, 100, 100))  # outside: an error, not the end of the process
        self.assertIn(s.layout(), ('us', 'jis', 'other'))
        self.assertGreaterEqual(s.screens, 1)

    def test_answers_for_the_clipboard(self):
        s, x = self.source, self.source.x
        self.assertTrue(s.set_clipboard('한글 text'))
        asker = x.XCreateSimpleWindow(s.dpy, s.root, 0, 0, 1, 1, 0, 0, 0)
        place = s.atom(b'KNOCKPC_PLACE')
        x.XConvertSelection(s.dpy, s.atom(b'KNOCKPC_TEST'), s.atom(b'UTF8_STRING'), place, asker, 0)
        x.XSync(s.dpy, 0)
        s.pump()
        x.XSync(s.dpy, 0)
        kind, form, n, left, data = C.c_ulong(), C.c_int(), C.c_ulong(), C.c_ulong(), C.c_void_p()
        x.XGetWindowProperty(s.dpy, asker, place, 0, 1000, 0, 0, C.byref(kind), C.byref(form), C.byref(n), C.byref(left), C.byref(data))
        self.assertEqual(C.string_at(data, n.value).decode(), '한글 text')

    @unittest.skipUnless(os.environ.get('KNOCKPC_X11_TEST'), 'changes the monitors: set KNOCKPC_X11_TEST=1')
    def test_several_monitors(self):
        def monitor(*args):
            subprocess.run(['xrandr', *args], check=True, timeout=5)
        output = subprocess.run(['xrandr'], capture_output=True, text=True, timeout=5).stdout.split('\n')[1].split()[0]
        self.source.index = 0
        self.source.move(2000, 300)
        monitor('--setmonitor', 'left', '1920/500x1080/280+0+0', output)
        self.addCleanup(subprocess.run, ['xrandr', '--delmonitor', 'left'])
        monitor('--setmonitor', 'right', '1280/300x720/200+1920+200', 'none')
        s = desktop.X11Source(selection=b'KNOCKPC_TEST2')
        self.addCleanup(s.close)
        self.assertEqual(sorted(s.areas), [(0, 0, 1920, 1080), (1920, 200, 1280, 720)])
        right = s.areas.index((1920, 200, 1280, 720))
        self.assertEqual((s.index, s.cursor()), (right, (80, 100)), 'begins where the pointer is')
        self.assertEqual(s.grab(True)[2:4], (1280, 720))
        s.pick(7)
        self.assertEqual(s.index, right)
        s.next_screen()
        self.assertEqual(s.area(), (0, 0, 1920, 1080))
        s.pick(right)
        s.move(5, 6)
        s.x.XSync(s.dpy, 0)
        self.assertEqual(s.cursor(), (5, 6))
        monitor('--delmonitor', 'right')
        s._monitors()
        self.assertEqual((s.index, len(s.areas)), (0, 1), 'unplugged')

    @unittest.skipUnless(os.environ.get('KNOCKPC_X11_TEST'), 'presses keys: set KNOCKPC_X11_TEST=1')
    def test_keys_and_text(self):
        s, x = self.source, self.source.x
        down = C.create_string_buffer(32)

        def held(code):
            x.XSync(s.dpy, 0)
            x.XQueryKeymap(s.dpy, down)
            return bool(down.raw[(code + 8) // 8] >> ((code + 8) % 8) & 1)
        s.key(183, True)  # F13
        self.assertTrue(held(183))
        s.key(183, False)
        self.assertFalse(held(183))
        s.type_text('한글', None)
        self.assertEqual(len(s.bound), 2)
        code = s.bound[desktop.keysym('한')]
        self.assertEqual(x.XkbKeycodeToKeysym(s.dpy, code, 0, 0), desktop.keysym('한'))
        self.assertFalse(held(code - 8))
        s._find_spares()
        self.assertNotIn(code, s.spares)
        s.close()
        other = desktop.X11Source()
        self.assertNotEqual(other.x.XkbKeycodeToKeysym(other.dpy, code, 0, 0), desktop.keysym('한'), 'given back')
        other.close()


# ------------------------------------------------------------ measuring

def bench():
    import resource
    w, h = 1920, 1080
    random.seed(1)
    desk = solid(w, h, b'\x30\x28\x28\x00')  # flat windows with text-like speckle
    paint(desk, w, 100, 80, 1200, 800, WHITE)
    for line in range(100, 860, 18):
        for x in range(120, 1200, 7):
            if random.random() < 0.8:
                for dy in range(10):
                    at = ((line + dy) * w + x) * 4
                    desk[at:at + 20] = b''.join(random.choice((b'\0\0\0\0', WHITE)) for _ in range(5))
    noise = bytearray(os.urandom(w * h * 4))
    coder = desktop.Jpeg()
    row = w * 4

    def measure(name, first, second, runs, everything=False):
        a, b = bytes(first), bytes(second)
        differ = desktop.Differ()
        differ.changed(address(a), row, w, h)
        size = parts = 0
        start = time.process_time()
        for i in range(runs):
            frame = (b, a)[i % 2]
            parts = differ.changed(address(frame), row, w, h, everything)
            size = sum(len(coder.encode(differ.address + y * row + x * 4, row, pw, ph)) for x, y, pw, ph in parts)
        spent = (time.process_time() - start) / runs * 1000
        print(f'{name:46} {spent:7.2f} ms CPU   {size / 1024:7.0f} KB  {len(parts)} piece(s)')

    small = bytearray(desk)
    paint(small, w, 700, 500, 12, 18, b'\0\0\0\0')
    measure('unchanged frame (diff only)', desk, desk, 200)
    measure('one character changed', desk, small, 200)
    measure('full picture, desktop-like', desk, desk, 30, True)
    measure('full picture, random noise (worst case)', noise, noise, 10, True)
    inverted = bytes(255 - v for v in range(256))
    measure('everything changed, desktop-like', desk, desk.translate(inverted), 30)

    folder = tempfile.mkdtemp()
    try:
        FakeSource.W, FakeSource.H = w, h
        env = {**os.environ, 'FAKE_LOG': os.path.join(folder, 'log'), 'FAKE_SIZE': '1920x1080',
               'DBUS_SESSION_BUS_ADDRESS': 'unix:path=/nonexistent'}
        start = time.monotonic()
        child = Child('child-fake', env)
        child.say('n')
        child.picture()
        print(f'start to first 1080p picture                   {(time.monotonic() - start) * 1000:7.0f} ms')

        def usage():
            with open(f'/proc/{child.process.pid}/stat') as f:
                part = f.read().rsplit(') ', 1)[1].split()
            with open(f'/proc/{child.process.pid}/status') as f:
                memory = re.findall(r'(VmRSS|VmHWM):\s+(\d+)', f.read())
            return (int(part[11]) + int(part[12])) / os.sysconf('SC_CLK_TCK'), {k: int(v) // 1024 for k, v in memory}
        child.say('n')
        time.sleep(11)
        before = usage()[0]
        time.sleep(10)
        after, memory = usage()
        print(f'helper idle with a viewer: {(after - before) * 10:.2f} % of one core; memory {memory} MB (fake source, no GStreamer)')
        child.end()
    finally:
        shutil.rmtree(folder)
    print(f'peak of this measuring process: {resource.getrusage(resource.RUSAGE_SELF).ru_maxrss // 1024} MB')


if __name__ == '__main__':
    mode = sys.argv[1] if len(sys.argv) > 1 else ''
    if mode == 'fake-portal':
        fake_portal()
    elif mode == 'child-fake':
        if os.environ.get('FAKE_SIZE'):
            FakeSource.W, FakeSource.H = map(int, os.environ['FAKE_SIZE'].split('x'))
        sys.exit(desktop.main(FakeSource()))
    elif mode == 'child-portal':
        sys.exit(desktop.main(desktop.PortalSource(os.environ['KNOCKPC_DATA'], FakeStream)))
    elif mode == 'bench':
        bench()
    else:
        unittest.main(verbosity=2)
