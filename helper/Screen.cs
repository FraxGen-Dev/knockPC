// Shows the current desktop and applies input. Talks to node over stdin/stdout only; no network, no files.
// out: [u32 length][type 1: picture | type 2: JSON status]   in: one short command per line
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class Program
{
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy, data; public uint flags, time; public IntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
    [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }
    [StructLayout(LayoutKind.Sequential)] struct POWER { public byte ac, flag, pct, saver; public int life, full; }
    [StructLayout(LayoutKind.Sequential)] struct BMI { public int size, w, h; public short planes, bits; public int comp, image, xp, yp, used, important; public int color; }
    delegate bool MonitorProc(IntPtr m, IntPtr dc, ref RECT r, IntPtr p);

    [DllImport("user32")] static extern bool SetProcessDPIAware();
    [DllImport("user32")] static extern bool SetProcessDpiAwarenessContext(IntPtr c);
    [DllImport("user32")] static extern IntPtr GetDC(IntPtr w);
    [DllImport("user32")] static extern int ReleaseDC(IntPtr w, IntPtr dc);
    [DllImport("user32")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonitorProc cb, IntPtr p);
    [DllImport("user32")] static extern bool GetCursorPos(out POINT p);
    [DllImport("user32")] static extern int GetSystemMetrics(int i);
    [DllImport("user32")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] static extern short GetKeyState(int key);
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint pid);
    [DllImport("user32")] static extern IntPtr GetKeyboardLayout(uint thread);
    [DllImport("user32")] static extern uint MapVirtualKeyEx(uint code, uint how, IntPtr layout);
    [DllImport("imm32")] static extern IntPtr ImmGetDefaultIMEWnd(IntPtr w);
    [DllImport("user32")] static extern IntPtr SendMessageTimeout(IntPtr w, uint msg, IntPtr wp, IntPtr lp, uint flags, uint ms, out IntPtr result);
    [DllImport("user32")] static extern bool CloseDesktop(IntPtr d);
    [DllImport("user32", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] list, int size);
    [DllImport("gdi32")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32")] static extern bool DeleteDC(IntPtr dc);
    [DllImport("gdi32")] static extern IntPtr CreateDIBSection(IntPtr dc, ref BMI bmi, uint usage, out IntPtr bits, IntPtr section, uint offset);
    [DllImport("gdi32")] static extern IntPtr SelectObject(IntPtr dc, IntPtr o);
    [DllImport("gdi32")] static extern bool DeleteObject(IntPtr o);
    [DllImport("gdi32")] static extern bool BitBlt(IntPtr to, int x, int y, int w, int h, IntPtr from, int sx, int sy, uint op);
    [DllImport("kernel32")] static extern bool GetSystemPowerStatus(out POWER p);
    [DllImport("kernel32")] static extern uint SetThreadExecutionState(uint s);

    static readonly object gate = new object();
    static readonly AutoResetEvent wake = new AutoResetEvent(false);
    static readonly Stream output = Console.OpenStandardOutput();
    static readonly HashSet<int> heldKeys = new HashSet<int>();
    static readonly HashSet<int> heldButtons = new HashSet<int>();
    static readonly HashSet<int> stuckKeys = new HashSet<int>(), stuckButtons = new HashSet<int>(); // let go while Windows refused input
    static int credits, screenIndex;
    static bool full = true;
    static RECT area;
    static long lastInput;
    static readonly StringBuilder pasting = new StringBuilder();

    static long Now() { return System.Diagnostics.Stopwatch.GetTimestamp() * 1000 / System.Diagnostics.Stopwatch.Frequency; }

    static void Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "awake") { Awake(); return; }
        // Every monitor in its own true pixels; older Windows knows only the second call.
        try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); } catch (EntryPointNotFoundException) { SetProcessDPIAware(); }
        var reader = new Thread(ReadCommands);
        reader.IsBackground = true;
        reader.Start();
        try { ShowLoop(); }
        catch (IOException) { Quit(0); } // the other side has gone
        catch (Exception e) { Console.Error.WriteLine(e.GetType().Name + ": " + e.Message); Quit(1); }
    }

    /// Only while plugged in: on battery the PC keeps its own habits.
    static void Awake()
    {
        while (true)
        {
            POWER p;
            SetThreadExecutionState(GetSystemPowerStatus(out p) && p.ac == 1 ? 0x80000001 : 0x80000000);
            Thread.Sleep(30000);
        }
    }

    static void Quit(int code)
    {
        lock (gate)
        {
            foreach (int b in new List<int>(heldButtons)) Button(b, false);
            foreach (int k in new List<int>(heldKeys)) Key(k, false);
        }
        Environment.Exit(code);
    }

    static void Send(byte type, byte[] body, int length)
    {
        output.Write(BitConverter.GetBytes(length + 1), 0, 4);
        output.WriteByte(type);
        output.Write(body, 0, length);
        output.Flush();
    }

    static List<RECT> Monitors()
    {
        var list = new List<RECT>();
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr m, IntPtr dc, ref RECT r, IntPtr p) { list.Add(r); return true; }, IntPtr.Zero);
        list.Sort(delegate(RECT a, RECT b) { int c = Primary(b).CompareTo(Primary(a)); return c != 0 ? c : a.L != b.L ? a.L.CompareTo(b.L) : a.T.CompareTo(b.T); });
        return list;
    }
    static bool Primary(RECT r) { return r.L == 0 && r.T == 0; }

    static bool DesktopReachable()
    {
        IntPtr d = OpenInputDesktop(0, false, 0x0081); // read objects, write objects
        if (d == IntPtr.Zero) return false;
        CloseDesktop(d);
        return true;
    }

    /// True while the window being typed into takes Hangul.
    static bool Hangul()
    {
        IntPtr ime = ImmGetDefaultIMEWnd(GetForegroundWindow()), open, mode;
        if (ime == IntPtr.Zero) return false;
        if (SendMessageTimeout(ime, 0x283, new IntPtr(5), IntPtr.Zero, 2, 40, out open) == IntPtr.Zero || open == IntPtr.Zero) return false;
        return SendMessageTimeout(ime, 0x283, new IntPtr(1), IntPtr.Zero, 2, 40, out mode) != IntPtr.Zero && (mode.ToInt64() & 1) != 0;
    }

    /// What the focused window makes of plain scancodes, asked of Windows rather than guessed from a language.
    static string Keys()
    {
        uint pid;
        IntPtr layout = GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), out pid));
        string made = "";
        foreach (uint scan in new uint[] { 0x10, 0x15, 0x1a, 0x27, 0x2c }) made += (char)(MapVirtualKeyEx(MapVirtualKeyEx(scan, 3, layout), 2, layout) & 0xffff);
        made = made.ToUpperInvariant();
        return made == "QY[;Z" ? "us" : made == "QY@;Z" ? "jis" : made == "\u0419\u041d\u0425\u0416\u042f" ? "ru" : "other";
    }

    static IntPtr mem, dib, old, bits;
    static int dibW, dibH;

    /// The old way, for when duplication is not to be had: the whole screen copied into memory.
    static bool Blit(RECT r)
    {
        int w = r.R - r.L, h = r.B - r.T;
        if (w != dibW || h != dibH)
        {
            DropBlit();
            mem = CreateCompatibleDC(IntPtr.Zero);
            var bmi = new BMI(); bmi.size = 40; bmi.w = w; bmi.h = -h; bmi.planes = 1; bmi.bits = 32;
            dib = CreateDIBSection(mem, ref bmi, 0, out bits, IntPtr.Zero, 0);
            if (dib == IntPtr.Zero) throw new IOException("no memory for the picture");
            old = SelectObject(mem, dib);
            dibW = w; dibH = h;
        }
        IntPtr dc = GetDC(IntPtr.Zero);
        // Without CAPTUREBLT: it hides the real pointer for a moment each time, and see-through windows are in the picture anyway.
        bool copied = BitBlt(mem, 0, 0, w, h, dc, r.L, r.T, 0x00CC0020);
        ReleaseDC(IntPtr.Zero, dc);
        return copied;
    }

    static void DropBlit()
    {
        if (dib != IntPtr.Zero) { SelectObject(mem, old); DeleteObject(dib); DeleteDC(mem); }
        dib = IntPtr.Zero; dibW = dibH = 0;
    }

    const int PACE = 50; // at most one picture in this many milliseconds

    static void ShowLoop()
    {
        int monitors = 0;
        string said = "";
        bool hangul = false;
        string keys = "us";
        bool caps = false;
        long imeAt = -10000, checkedAt = -10000, changedAt = 0, sentAt = -10000, bigAt = -10000, openAt = 0;
        int refused = 0;
        POINT lastCursor = new POINT();
        RECT shown = new RECT();
        var picture = new Picture();
        var dirty = new List<Rectangle>();
        var body = new MemoryStream();
        var write = new BinaryWriter(body);
        Duplicate duplicate = null;
        POWER power = new POWER();

        while (true)
        {
            long start = Now();
            bool reachable = DesktopReachable();
            if (start - checkedAt > 1000)
            {
                checkedAt = start;
                SetThreadExecutionState(3); // keep the PC and its display awake while someone watches
                List<RECT> all = Monitors();
                monitors = all.Count;
                if (monitors > 0) lock (gate) area = all[screenIndex % monitors];
            }
            if (reachable) lock (gate)
            {
                foreach (int b in new List<int>(stuckButtons)) { stuckButtons.Remove(b); heldButtons.Add(b); Button(b, false); }
                foreach (int k in new List<int>(stuckKeys)) { stuckKeys.Remove(k); Key(k, false); }
            }
            if (start - imeAt > 250)
            {
                imeAt = start;
                if (reachable) { hangul = Hangul(); keys = Keys(); caps = (GetKeyState(0x14) & 1) != 0; }
                GetSystemPowerStatus(out power);
            }
            bool usable = reachable && monitors > 0;
            string status = "{\"kind\":\"screen\",\"keys\":\"" + keys + "\",\"caps\":" + (caps ? "true" : "false") + ",\"usable\":" + (usable ? "true" : "false") + ",\"plugged\":" + (power.ac == 1 ? "true" : "false") + ",\"battery\":" + (power.pct > 100 ? -1 : (int)power.pct) + ",\"hangul\":" + (hangul ? "true" : "false") + ",\"screens\":" + monitors + "}";
            if (status != said)
            {
                said = status;
                byte[] text = Encoding.UTF8.GetBytes(status);
                Send(2, text, text.Length);
            }
            if (!usable)
            {
                full = true;
                if (duplicate != null) { duplicate.Dispose(); duplicate = null; }
                openAt = 0; refused = 0; // back from a lock or a disconnect: try at once
                wake.WaitOne(500);
                continue;
            }
            if (Thread.VolatileRead(ref credits) <= 0) { wake.WaitOne(1000); continue; }

            long early = sentAt + PACE - Now();
            if (early > 0 && !full && duplicate != null) Thread.Sleep((int)early); // the old way paces itself below

            RECT r;
            bool everything;
            lock (gate) { r = area; everything = full; full = false; }
            int w = r.R - r.L, h = r.B - r.T;
            if (r.L != shown.L || r.T != shown.T || r.R != shown.R || r.B != shown.B)
            {
                shown = r;
                if (duplicate != null) { duplicate.Dispose(); duplicate = null; }
                openAt = 0; refused = 0;
                everything = true;
            }
            if (w != picture.Width || h != picture.Height) { picture.Size(w, h); everything = true; }
            // Also the way back: after a lock, a remote session or a mode change it is tried again, less and less often.
            if (duplicate == null && Now() >= openAt)
            {
                duplicate = Duplicate.Open(r.L, r.T, r.R, r.B);
                if (duplicate == null) openAt = Now() + Math.Min(30000, 500 << Math.Min(refused++, 6));
                else refused = 0;
            }

            List<Rectangle> parts = null;
            if (duplicate != null)
            {
                if (!duplicate.Next(everything && duplicate.Whole ? 0 : 100, dirty))
                {
                    duplicate.Dispose(); duplicate = null;
                    openAt = Now() + 500;
                    if (everything) full = true;
                    continue;
                }
                Duplicate.MAPPED at;
                if (duplicate.Whole && (everything || dirty.Count > 0))
                {
                    if (duplicate.Map(out at))
                    {
                        parts = picture.Take(at.data, at.pitch, everything ? null : dirty, everything);
                        duplicate.Unmap();
                        DropBlit();
                    }
                    else
                    {
                        duplicate.Dispose(); duplicate = null;
                        openAt = Now() + 500;
                        full = true;
                        continue;
                    }
                }
            }
            if (parts == null && (duplicate == null || everything))
            {
                if (!Blit(r)) { if (everything) full = true; wake.WaitOne(300); continue; }
                parts = picture.Take(bits, w * 4, null, everything);
            }
            if (parts == null) parts = new List<Rectangle>();

            long now = Now();
            int quality = Picture.SHARP;
            if (parts.Count > 0)
            {
                changedAt = now;
                // Much of the screen again and again: send it rougher, and sharp once it rests.
                if (!everything && parts.Count == 1 && (long)parts[0].Width * parts[0].Height > (long)w * h * 6 / 10)
                {
                    if (now - bigAt < 250) quality = Picture.ROUGH;
                    bigAt = now;
                }
            }
            else if (picture.Rough && now - changedAt > 300) parts = picture.Blurred();

            POINT cursor;
            GetCursorPos(out cursor);
            bool moved = cursor.X != lastCursor.X || cursor.Y != lastCursor.Y;
            lastCursor = cursor;
            if (parts.Count > 0 || moved)
            {
                body.SetLength(0);
                write.Write((ushort)w); write.Write((ushort)h);
                write.Write((short)Math.Max(-1, Math.Min(32767, cursor.X - r.L))); write.Write((short)Math.Max(-1, Math.Min(32767, cursor.Y - r.T)));
                picture.Write(write, parts, quality);
                Interlocked.Decrement(ref credits);
                Send(1, body.GetBuffer(), (int)body.Length);
                sentAt = Now();
            }
            if (duplicate != null) continue; // the waiting happens inside Next, and ends the moment the screen changes
            // Look often while things move, rarely when the desktop is still: less heat and noise.
            long quietFor = Now() - Math.Max(changedAt, Interlocked.Read(ref lastInput));
            int pause = quietFor < 1500 ? 60 : quietFor < 10000 ? 200 : 400;
            int left = pause - (int)(Now() - start);
            if (left > 0) { if (pause == 60) Thread.Sleep(left); else wake.WaitOne(left); }
        }
    }

    static void ReadCommands()
    {
        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            try { lock (gate) Run(line.Split(' ')); }
            catch (FormatException) { }
            catch (OverflowException) { }
            catch (IndexOutOfRangeException) { }
            if (line != "n") Interlocked.Exchange(ref lastInput, Now());
            wake.Set();
        }
        Quit(0);
    }

    static void Run(string[] c)
    {
        switch (c[0])
        {
            case "n": if (credits < 3) Interlocked.Increment(ref credits); break;
            case "s": screenIndex++; full = true; List<RECT> all = Monitors(); if (all.Count > 0) area = all[screenIndex % all.Count]; break;
            case "a": MoveTo(int.Parse(c[1]), int.Parse(c[2])); break;
            case "d": Button(int.Parse(c[1]), true); break;
            case "u": Button(int.Parse(c[1]), false); break;
            case "w": Mouse(c[1] == "1" ? 0x0800u : 0x1000u, 0, 0, int.Parse(c[2])); break;
            case "kd": Key(int.Parse(c[1]), true); break;
            case "ku": Key(int.Parse(c[1]), false); break;
            case "v": // keys whose scancode depends on the keyboard model: Pause, Hangul, Hanja, Print Screen
                var down = new INPUT(); down.type = 1; down.u.ki.vk = ushort.Parse(c[1]);
                var up = down; up.u.ki.flags = 2;
                SendInput(2, new INPUT[] { down, up }, Marshal.SizeOf(typeof(INPUT)));
                break;
            case "c": // text to paste, in pieces
                if (pasting.Length < 400000) pasting.Append(Encoding.UTF8.GetString(Convert.FromBase64String(c[1])));
                break;
            case "p":
                string text = pasting.ToString().Replace("\r\n", "\n").Replace("\n", "\r\n");
                pasting.Length = 0;
                if (text.Length == 0 || !SetClipboard(text)) break;
                Key(0x1d, true); Key(0x2f, true); Key(0x2f, false); Key(0x1d, false);
                break;
            case "t":
                var list = new List<INPUT>();
                foreach (char ch in Encoding.UTF8.GetString(Convert.FromBase64String(c[1])))
                {
                    list.Add(KeyInput(ch, 4)); list.Add(KeyInput(ch, 6));
                }
                SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
                break;
        }
    }

    static bool SetClipboard(string text)
    {
        bool ok = false;
        var t = new Thread(delegate() { try { System.Windows.Forms.Clipboard.SetDataObject(text, true, 5, 60); ok = true; } catch (ExternalException) { } });
        t.SetApartmentState(ApartmentState.STA); // the clipboard insists on it
        t.Start();
        t.Join(2000);
        return ok;
    }

    static void MoveTo(int x, int y)
    {
        int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
        long px = Math.Max(area.L, Math.Min(area.R - 1, area.L + x)) - vx, py = Math.Max(area.T, Math.Min(area.B - 1, area.T + y)) - vy;
        Mouse(0xC001, (int)((px * 65536 + 32768) / vw), (int)((py * 65536 + 32768) / vh), 0);
    }

    static void Button(int b, bool down)
    {
        if (b != 0 && b != 2) return;
        if (down) heldButtons.Add(b); else if (!heldButtons.Remove(b)) return;
        bool done = Mouse(b == 0 ? (down ? 2u : 4u) : (down ? 8u : 16u), 0, 0, 0);
        if (down) stuckButtons.Remove(b); else if (!done) stuckButtons.Add(b);
    }

    static bool Mouse(uint flags, int x, int y, int data)
    {
        var i = new INPUT(); i.type = 0;
        i.u.mi.flags = flags; i.u.mi.dx = x; i.u.mi.dy = y; i.u.mi.data = data;
        return SendInput(1, new INPUT[] { i }, Marshal.SizeOf(typeof(INPUT))) == 1;
    }

    static INPUT KeyInput(int scan, uint flags)
    {
        var i = new INPUT(); i.type = 1;
        i.u.ki.scan = (ushort)scan; i.u.ki.flags = flags;
        return i;
    }

    static void Key(int code, bool down)
    {
        if (down) heldKeys.Add(code); else heldKeys.Remove(code);
        uint flags = 8u | (down ? 0u : 2u) | ((code & 0xff00) == 0xe000 ? 1u : 0u);
        bool done = SendInput(1, new INPUT[] { KeyInput(code & 0xff, flags) }, Marshal.SizeOf(typeof(INPUT))) == 1;
        if (down) stuckKeys.Remove(code); else if (!done) stuckKeys.Add(code);
    }
}
