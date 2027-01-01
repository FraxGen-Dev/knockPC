// What the viewer was last sent, what differs from it, and the JPEG pieces that bring the viewer up to date.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading.Tasks;

sealed class Picture
{
    [DllImport("msvcrt", CallingConvention = CallingConvention.Cdecl)] static extern int memcmp(IntPtr a, IntPtr b, UIntPtr n);
    [DllImport("kernel32", EntryPoint = "RtlMoveMemory")] static extern void Copy(IntPtr to, IntPtr from, UIntPtr n);

    // Cells are whole JPEG blocks (16 x 16 with colour at half size), so pieces join without seams.
    const int CW = 64, CH = 16;
    public const int SHARP = 68, ROUGH = 40;

    IntPtr before;
    int w, h, cols, rows;
    bool[] look, differs, rough;
    readonly List<Jpeg> encoders = new List<Jpeg>();
    public int Width { get { return w; } }
    public int Height { get { return h; } }
    public bool Rough;

    public void Size(int width, int height)
    {
        if (width == w && height == h) return;
        if (before != IntPtr.Zero) Marshal.FreeHGlobal(before);
        w = width; h = height;
        before = Marshal.AllocHGlobal(new IntPtr((long)w * h * 4));
        cols = (w + CW - 1) / CW; rows = (h + CH - 1) / CH;
        look = new bool[cols * rows]; differs = new bool[cols * rows]; rough = new bool[cols * rows];
        Rough = false;
    }

    /// Takes in the screen at `now`, looking only inside `hints` (null: everywhere), and says which pieces are out of date.
    public List<Rectangle> Take(IntPtr now, int pitch, List<Rectangle> hints, bool everything)
    {
        bool all = everything || hints == null;
        for (int i = 0; i < look.Length; i++) { look[i] = all; differs[i] = false; }
        if (!all)
            foreach (Rectangle r in hints)
                for (int y = r.Top / CH; y <= (r.Bottom - 1) / CH; y++)
                    for (int x = r.Left / CW; x <= (r.Right - 1) / CW; x++) look[y * cols + x] = true;
        int count = 0;
        for (int cy = 0; cy < rows; cy++)
            for (int cx = 0; cx < cols; cx++)
            {
                int cell = cy * cols + cx;
                if (!look[cell]) continue;
                int x = cx * CW, y = cy * CH, cw = Math.Min(CW, w - x), ch = Math.Min(CH, h - y);
                var size = new UIntPtr((uint)cw * 4);
                int row = 0;
                if (!everything)
                    while (row < ch && memcmp(now + (y + row) * pitch + x * 4, before + ((y + row) * w + x) * 4, size) == 0) row++;
                if (row == ch) continue;
                for (; row < ch; row++) Copy(before + ((y + row) * w + x) * 4, now + (y + row) * pitch + x * 4, size);
                differs[cell] = true;
                count++;
            }
        var list = new List<Rectangle>();
        if (count == 0) return list;
        if (count > differs.Length * 0.6) list.Add(new Rectangle(0, 0, w, h)); else Join(differs, list);
        return list;
    }

    /// The pieces last sent roughly.
    public List<Rectangle> Blurred()
    {
        var list = new List<Rectangle>();
        Join(rough, list);
        return list;
    }

    // Runs of marked cells, bridging a gap of one cell, joined downwards while they line up.
    void Join(bool[] marked, List<Rectangle> list)
    {
        for (int cy = 0; cy < rows; cy++)
            for (int cx = 0; cx < cols; cx++)
            {
                if (!marked[cy * cols + cx]) continue;
                int end = cx + 1;
                while (end < cols && (marked[cy * cols + end] || end + 1 < cols && marked[cy * cols + end + 1])) end++;
                int left = cx * CW, top = cy * CH, right = Math.Min(w, end * CW), bottom = Math.Min(h, top + CH);
                int above = list.FindLastIndex(delegate(Rectangle r) { return r.Left == left && r.Right == right && r.Bottom == top; });
                if (above >= 0) list[above] = Rectangle.FromLTRB(left, list[above].Top, right, bottom);
                else list.Add(Rectangle.FromLTRB(left, top, right, bottom));
                cx = end - 1;
            }
        // Every piece carries about 600 bytes of JPEG tables: many small ones cost more than one around them.
        if (list.Count > 24)
        {
            Rectangle around = list[0];
            foreach (Rectangle r in list) around = Rectangle.Union(around, r);
            list.Clear();
            list.Add(around);
        }
    }

    /// Writes `u16 count` and the pieces. Large ones are cut into strips and packed side by side, which halves the wait and more.
    public void Write(BinaryWriter to, List<Rectangle> parts, int quality)
    {
        var strips = new List<Rectangle>();
        int area = 0;
        foreach (Rectangle p in parts)
        {
            area += p.Width * p.Height;
            int n = Math.Max(1, Math.Min(Math.Min(4, Environment.ProcessorCount), p.Width * p.Height / 250000));
            int each = (p.Height / n + CH - 1) / CH * CH;
            for (int y = p.Top; y < p.Bottom; y += each) strips.Add(new Rectangle(p.X, y, p.Width, Math.Min(each, p.Bottom - y)));
        }
        while (encoders.Count < strips.Count) encoders.Add(new Jpeg());
        var sizes = new int[strips.Count];
        Action<int> pack = delegate(int i)
        {
            Rectangle s = strips[i];
            sizes[i] = encoders[i].Encode(before + (s.Y * w + s.X) * 4, w * 4, s.Width, s.Height, quality);
        };
        if (area > 250000 && strips.Count > 1) Parallel.For(0, strips.Count, pack);
        else for (int i = 0; i < strips.Count; i++) pack(i);
        to.Write((ushort)strips.Count);
        for (int i = 0; i < strips.Count; i++)
        {
            Rectangle s = strips[i];
            to.Write((ushort)s.X); to.Write((ushort)s.Y); to.Write((ushort)s.Width); to.Write((ushort)s.Height);
            to.Write(sizes[i]);
            encoders[i].CopyTo(to, sizes[i]);
        }
        // Remember what went out roughly, to send it again sharp once things are still.
        foreach (Rectangle p in parts)
            for (int y = p.Top / CH; y <= (p.Bottom - 1) / CH; y++)
                for (int x = p.Left / CW; x <= (p.Right - 1) / CW; x++) rough[y * cols + x] = quality < SHARP;
        Rough = Array.IndexOf(rough, true) >= 0;
    }
}
