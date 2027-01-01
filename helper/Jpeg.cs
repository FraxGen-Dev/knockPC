// JPEG by Windows' own imaging component (WIC), straight from the picture in memory into one buffer that is kept.
using System;
using System.IO;
using System.Runtime.InteropServices;

sealed class Jpeg
{
    [StructLayout(LayoutKind.Sequential)] struct OPTION { public int type; public ushort vt, format; public int hint; public IntPtr name; public Guid id; }
    [StructLayout(LayoutKind.Explicit, Size = 24)] struct VARIANT { [FieldOffset(0)] public ushort vt; [FieldOffset(8)] public float value; }
    [DllImport("ole32")] static extern int CoCreateInstance(ref Guid clsid, IntPtr outer, uint context, ref Guid iid, out IntPtr made);

    delegate int Made(IntPtr self, out IntPtr made);                                  // CreateStream
    delegate int NewEncoder(IntPtr self, ref Guid format, IntPtr vendor, out IntPtr made);
    delegate int FromMemory(IntPtr self, int w, int h, ref Guid format, int stride, int size, IntPtr pixels, out IntPtr bitmap);
    delegate int OverMemory(IntPtr self, IntPtr buffer, int size);
    delegate int Seek(IntPtr self, long move, int from, out long position);
    delegate int Begin(IntPtr self, IntPtr stream, int cache);
    delegate int NewFrame(IntPtr self, out IntPtr frame, out IntPtr options);
    delegate int WriteOption(IntPtr self, int count, ref OPTION option, ref VARIANT value);
    delegate int One(IntPtr self, IntPtr arg);                                        // Initialize, WriteSource has two
    delegate int SetSize(IntPtr self, int w, int h);
    delegate int SetFormat(IntPtr self, ref Guid format);
    delegate int WriteSource(IntPtr self, IntPtr source, IntPtr rect);
    delegate int Commit(IntPtr self);

    static readonly IntPtr factory = Factory();
    static readonly IntPtr quality = Marshal.StringToHGlobalUni("ImageQuality");
    static Made newStream; static NewEncoder newEncoder; static FromMemory fromMemory; static OverMemory over; static Seek seek;
    static Begin begin; static NewFrame newFrame; static WriteOption write; static One initialize; static SetSize setSize;
    static SetFormat setFormat; static WriteSource writeSource; static Commit commitFrame, commit;

    IntPtr buffer;
    int room;
    byte[] managed = new byte[0];

    static IntPtr Factory()
    {
        Guid clsid = new Guid("cacaf262-9370-4615-a13b-9f5539da4c0a"), iid = new Guid("ec5ec8a9-c395-4314-9c77-54d7a935ff70");
        IntPtr made;
        Com.Check(CoCreateInstance(ref clsid, IntPtr.Zero, 1, ref iid, out made));
        return made;
    }

    /// Packs w x h pixels of 32-bit BGR and returns the length.
    public int Encode(IntPtr pixels, int stride, int w, int h, int percent)
    {
        int need = w * h * 2 + 65536;
        if (need > room)
        {
            if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer);
            buffer = Marshal.AllocHGlobal(need);
            room = need;
        }
        IntPtr bitmap = IntPtr.Zero, stream = IntPtr.Zero, encoder = IntPtr.Zero, frame = IntPtr.Zero, options = IntPtr.Zero;
        try
        {
            Guid bgrx = new Guid("6fddc324-4e03-4bfe-b185-3d77768dc90e"), bgr = new Guid("6fddc324-4e03-4bfe-b185-3d77768dc90c");
            Guid jpeg = new Guid("19e4a5aa-5662-4fc5-a0c0-1758028e1057");
            Com.Get(factory, 20, ref fromMemory);
            Com.Check(fromMemory(factory, w, h, ref bgrx, stride, stride * (h - 1) + w * 4, pixels, out bitmap));
            Com.Get(factory, 14, ref newStream);
            Com.Check(newStream(factory, out stream));
            Com.Get(stream, 16, ref over);
            Com.Check(over(stream, buffer, room));
            Com.Get(factory, 8, ref newEncoder);
            Com.Check(newEncoder(factory, ref jpeg, IntPtr.Zero, out encoder));
            Com.Get(encoder, 3, ref begin);
            Com.Check(begin(encoder, stream, 2));
            Com.Get(encoder, 10, ref newFrame);
            Com.Check(newFrame(encoder, out frame, out options));
            var option = new OPTION(); option.name = quality;
            var value = new VARIANT(); value.vt = 4; value.value = percent / 100f;
            Com.Get(options, 4, ref write);
            Com.Check(write(options, 1, ref option, ref value));
            Com.Get(frame, 3, ref initialize);
            Com.Check(initialize(frame, options));
            Com.Get(frame, 4, ref setSize);
            Com.Check(setSize(frame, w, h));
            Com.Get(frame, 6, ref setFormat);
            Com.Check(setFormat(frame, ref bgr));
            Com.Get(frame, 11, ref writeSource);
            Com.Check(writeSource(frame, bitmap, IntPtr.Zero));
            Com.Get(frame, 12, ref commitFrame);
            Com.Check(commitFrame(frame));
            Com.Get(encoder, 11, ref commit);
            Com.Check(commit(encoder));
            long length;
            Com.Get(stream, 5, ref seek);
            Com.Check(seek(stream, 0, 1, out length));
            return (int)length;
        }
        finally { Com.Release(ref options); Com.Release(ref frame); Com.Release(ref encoder); Com.Release(ref stream); Com.Release(ref bitmap); }
    }

    public void CopyTo(BinaryWriter to, int length)
    {
        if (managed.Length < length) managed = new byte[length * 2];
        Marshal.Copy(buffer, managed, 0, length);
        to.Write(managed, 0, length);
    }
}
