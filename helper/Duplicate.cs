// DXGI Desktop Duplication: Windows says when the screen changed and where, and only those parts are copied
// off the graphics card. Whenever it cannot be had, Open returns null or Next returns false, and the caller copies the screen the old way.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Runtime.InteropServices;

sealed class Duplicate : IDisposable
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct OUTPUT { [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string name; public int l, t, r, b, attached, rotation; public IntPtr monitor; }
    [StructLayout(LayoutKind.Sequential)] struct MODE { public int w, h, hz, per, format, order, scaling, rotation, inMemory; }
    [StructLayout(LayoutKind.Sequential)] struct FRAME { public long presented, pointerAt; public int frames, coalesced, masked, px, py, pointer, metadata, shape; }
    [StructLayout(LayoutKind.Sequential)] struct TEXTURE { public int w, h, mips, array, format, samples, quality, usage, bind, cpu, misc; }
    [StructLayout(LayoutKind.Sequential)] struct BOX { public int l, t, front, r, b, back; }
    [StructLayout(LayoutKind.Sequential)] public struct MAPPED { public IntPtr data; public int pitch, depth; }

    [DllImport("dxgi")] static extern int CreateDXGIFactory1(ref Guid id, out IntPtr factory);
    [DllImport("d3d11")] static extern int D3D11CreateDevice(IntPtr adapter, int type, IntPtr software, uint flags, IntPtr levels, uint count, uint sdk, out IntPtr device, out int level, out IntPtr context);

    delegate int At(IntPtr self, int index, out IntPtr found);          // EnumAdapters1, EnumOutputs
    delegate int Describe(IntPtr self, out OUTPUT desc);
    delegate int Duplicating(IntPtr self, IntPtr device, out IntPtr duplication);
    delegate void Mode(IntPtr self, out MODE desc);
    delegate int Texture(IntPtr self, ref TEXTURE desc, IntPtr data, out IntPtr texture);
    delegate int Acquire(IntPtr self, int ms, out FRAME info, out IntPtr resource);
    delegate int Rects(IntPtr self, int size, IntPtr buffer, out int used);
    delegate int Done(IntPtr self);
    delegate void CopyAll(IntPtr self, IntPtr to, IntPtr from);
    delegate void CopyPart(IntPtr self, IntPtr to, int sub, int x, int y, int z, IntPtr from, int fromSub, ref BOX box);
    delegate int Mapping(IntPtr self, IntPtr resource, int sub, int type, int flags, out MAPPED mapped);
    delegate void Unmapping(IntPtr self, IntPtr resource, int sub);

    IntPtr device, context, duplication, staging, metadata;
    int metadataSize, w, h;
    bool held;
    Acquire acquire; Rects dirtyRects, moveRects; Done releaseFrame; CopyAll copyAll; CopyPart copyPart; Mapping map; Unmapping unmap;

    /// The staging picture holds the whole screen.
    public bool Whole;
    /// When the last frame taken was put on screen (QueryPerformanceCounter).
    public long Presented;

    public static Duplicate Open(int left, int top, int right, int bottom)
    {
        // A Remote Desktop session is not refused by name: some have outputs to duplicate. Where not, this fails like any other.
        IntPtr factory = IntPtr.Zero, adapter = IntPtr.Zero, output = IntPtr.Zero, output1 = IntPtr.Zero;
        var made = new Duplicate();
        try
        {
            var id = new Guid("770aae78-f26f-4dba-a829-253c83d1b387"); // IDXGIFactory1
            Com.Check(CreateDXGIFactory1(ref id, out factory));
            At adapters = null;
            Com.Get(factory, 12, ref adapters);
            for (int i = 0; adapters(factory, i, out adapter) >= 0; i++, Com.Release(ref adapter))
            {
                At outputs = null;
                Com.Get(adapter, 7, ref outputs);
                for (int j = 0; outputs(adapter, j, out output) >= 0; j++, Com.Release(ref output))
                {
                    Describe describe = null;
                    Com.Get(output, 7, ref describe);
                    OUTPUT d;
                    Com.Check(describe(output, out d));
                    if (d.attached == 0 || d.l != left || d.t != top || d.r != right || d.b != bottom) continue;
                    if (d.rotation > 1) return Fail(made); // a turned screen arrives unturned: leave it to BitBlt
                    int level;
                    // The device must be on the adapter that owns the screen. Single threaded, and no driver worker threads.
                    Com.Check(D3D11CreateDevice(adapter, 0, IntPtr.Zero, 0x1 | 0x8, IntPtr.Zero, 0, 7, out made.device, out level, out made.context));
                    var id1 = new Guid("00cddea8-939b-4b83-a340-a685226666cc"); // IDXGIOutput1
                    Com.Check(Marshal.QueryInterface(output, ref id1, out output1));
                    Duplicating duplicate = null;
                    Com.Get(output1, 22, ref duplicate);
                    Com.Check(duplicate(output1, made.device, out made.duplication));
                    made.Prepare(right - left, bottom - top);
                    return made;
                }
            }
            return Fail(made);
        }
        catch (Exception) { return Fail(made); } // whatever the reason (secure desktop, no such interface, out of memory): the old way
        finally { Com.Release(ref output1); Com.Release(ref output); Com.Release(ref adapter); Com.Release(ref factory); }
    }

    static Duplicate Fail(Duplicate d) { d.Dispose(); return null; }

    void Prepare(int width, int height)
    {
        w = width; h = height;
        Mode describe = null;
        Com.Get(duplication, 7, ref describe);
        MODE mode;
        describe(duplication, out mode);
        if (mode.w != w || mode.h != h || mode.rotation > 1) throw new InvalidCastException("the screen is not what it says");
        var t = new TEXTURE();
        t.w = w; t.h = h; t.mips = 1; t.array = 1; t.format = 87; t.samples = 1; t.usage = 3; t.cpu = 0x20000; // BGRA, for reading
        Texture create = null;
        Com.Get(device, 5, ref create);
        Com.Check(create(device, ref t, IntPtr.Zero, out staging));
        Com.Get(duplication, 8, ref acquire);
        Com.Get(duplication, 9, ref dirtyRects);
        Com.Get(duplication, 10, ref moveRects);
        Com.Get(duplication, 14, ref releaseFrame);
        Com.Get(context, 14, ref map);
        Com.Get(context, 15, ref unmap);
        Com.Get(context, 46, ref copyPart);
        Com.Get(context, 47, ref copyAll);
    }

    /// Waits up to ms for news. False: the duplication is gone and must be opened again.
    /// `changed` gets the places of the screen that were copied into the staging picture; none when only the pointer moved.
    public bool Next(int ms, List<Rectangle> changed)
    {
        changed.Clear();
        // Released only now: while a frame is held Windows just gathers up what changes.
        if (held) { held = false; if (releaseFrame(duplication) < 0) return false; }
        FRAME info;
        IntPtr resource, texture = IntPtr.Zero;
        int result = acquire(duplication, ms, out info, out resource);
        if (result == unchecked((int)0x887A0027)) return true; // nothing happened
        if (result < 0) return false;
        held = true;
        try
        {
            if (info.presented == 0) return true;
            Presented = info.presented;
            var id = new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c"); // ID3D11Texture2D
            if (Marshal.QueryInterface(resource, ref id, out texture) < 0) return false;
            if (!Whole)
            {
                copyAll(context, staging, texture);
                changed.Add(new Rectangle(0, 0, w, h));
                Whole = true;
                return true;
            }
            if (info.metadata > metadataSize)
            {
                if (metadata != IntPtr.Zero) Marshal.FreeHGlobal(metadata);
                metadataSize = info.metadata * 2;
                metadata = Marshal.AllocHGlobal(metadataSize);
            }
            if (info.metadata > 0)
            {
                int used;
                // A moved area already shows its final picture here, so its new place is simply another changed one.
                if (moveRects(duplication, metadataSize, metadata, out used) < 0) return false;
                for (int at = 0; at + 24 <= used; at += 24) Take(texture, at + 8, changed);
                if (dirtyRects(duplication, metadataSize, metadata, out used) < 0) return false;
                for (int at = 0; at + 16 <= used; at += 16) Take(texture, at, changed);
            }
            return true;
        }
        finally { Com.Release(ref texture); Com.Release(ref resource); }
    }

    void Take(IntPtr texture, int at, List<Rectangle> changed)
    {
        var box = new BOX();
        box.l = Math.Max(0, Marshal.ReadInt32(metadata, at));
        box.t = Math.Max(0, Marshal.ReadInt32(metadata, at + 4));
        box.r = Math.Min(w, Marshal.ReadInt32(metadata, at + 8));
        box.b = Math.Min(h, Marshal.ReadInt32(metadata, at + 12));
        box.back = 1;
        if (box.r <= box.l || box.b <= box.t) return;
        copyPart(context, staging, 0, box.l, box.t, 0, texture, 0, ref box);
        changed.Add(Rectangle.FromLTRB(box.l, box.t, box.r, box.b));
    }

    public bool Map(out MAPPED mapped) { return map(context, staging, 0, 1, 0, out mapped) >= 0; }
    public void Unmap() { unmap(context, staging, 0); }

    public void Dispose()
    {
        if (held) { held = false; releaseFrame(duplication); }
        Com.Release(ref staging);
        Com.Release(ref duplication);
        Com.Release(ref context);
        Com.Release(ref device);
        if (metadata != IntPtr.Zero) Marshal.FreeHGlobal(metadata);
        metadata = IntPtr.Zero; metadataSize = 0;
    }
}
