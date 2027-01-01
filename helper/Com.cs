// The few calls into COM objects the helper needs, made by their place in the object's table of methods.
using System;
using System.Runtime.InteropServices;

static class Com
{
    public static void Get<T>(IntPtr obj, int slot, ref T method) where T : class
    {
        if (method == null) method = (T)(object)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(Marshal.ReadIntPtr(obj), slot * IntPtr.Size), typeof(T));
    }
    public static void Check(int result) { if (result < 0) Marshal.ThrowExceptionForHR(result); }
    public static void Release(ref IntPtr obj) { if (obj != IntPtr.Zero) Marshal.Release(obj); obj = IntPtr.Zero; }
}
