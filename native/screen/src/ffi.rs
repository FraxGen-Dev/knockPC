//! The Windows calls used, declared by hand so the crate needs no dependencies.
#![allow(non_snake_case, clippy::upper_case_acronyms)]
use std::ffi::c_void;

pub type Handle = *mut c_void;

#[repr(C)]
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub struct RECT {
    pub l: i32,
    pub t: i32,
    pub r: i32,
    pub b: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub struct POINT {
    pub x: i32,
    pub y: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct MOUSEINPUT {
    pub dx: i32,
    pub dy: i32,
    pub data: u32,
    pub flags: u32,
    pub time: u32,
    pub extra: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct KEYBDINPUT {
    pub vk: u16,
    pub scan: u16,
    pub flags: u32,
    pub time: u32,
    pub extra: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub union InputUnion {
    pub mi: MOUSEINPUT,
    pub ki: KEYBDINPUT,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct INPUT {
    pub kind: u32,
    pub u: InputUnion,
}

#[repr(C)]
#[derive(Default)]
pub struct POWER {
    pub ac: u8,
    pub flag: u8,
    pub pct: u8,
    pub saver: u8,
    pub life: u32,
    pub full: u32,
}

#[repr(C)]
pub struct BITMAPINFO {
    pub size: u32,
    pub w: i32,
    pub h: i32,
    pub planes: u16,
    pub bits: u16,
    pub comp: u32,
    pub image: u32,
    pub xp: i32,
    pub yp: i32,
    pub used: u32,
    pub important: u32,
    pub color: u32,
}

pub type MonitorProc = unsafe extern "system" fn(Handle, Handle, *const RECT, isize) -> i32;

#[link(name = "user32")]
extern "system" {
    pub fn SetProcessDPIAware() -> i32;
    pub fn SetProcessDpiAwarenessContext(context: isize) -> i32;
    pub fn GetDC(window: Handle) -> Handle;
    pub fn ReleaseDC(window: Handle, dc: Handle) -> i32;
    pub fn EnumDisplayMonitors(dc: Handle, clip: *const RECT, cb: MonitorProc, param: isize) -> i32;
    pub fn GetCursorPos(point: *mut POINT) -> i32;
    pub fn GetSystemMetrics(index: i32) -> i32;
    pub fn OpenInputDesktop(flags: u32, inherit: i32, access: u32) -> Handle;
    pub fn CloseDesktop(desktop: Handle) -> i32;
    pub fn GetForegroundWindow() -> Handle;
    pub fn GetKeyState(key: i32) -> i16;
    pub fn GetWindowThreadProcessId(window: Handle, pid: *mut u32) -> u32;
    pub fn GetKeyboardLayout(thread: u32) -> Handle;
    pub fn GetKeyboardLayoutList(room: i32, list: *mut Handle) -> i32;
    pub fn SystemParametersInfoW(what: u32, n: u32, out: *mut Handle, how: u32) -> i32;
    pub fn MapVirtualKeyExW(code: u32, how: u32, layout: Handle) -> u32;
    pub fn SendMessageTimeoutW(window: Handle, msg: u32, wp: usize, lp: isize, flags: u32, ms: u32, result: *mut usize) -> isize;
    pub fn SendInput(count: u32, list: *const INPUT, size: i32) -> u32;
    pub fn CreateWindowExW(
        ex: u32,
        class: *const u16,
        name: *const u16,
        style: u32,
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        parent: isize,
        menu: Handle,
        instance: Handle,
        param: Handle,
    ) -> Handle;
    pub fn DestroyWindow(window: Handle) -> i32;
    pub fn OpenClipboard(owner: Handle) -> i32;
    pub fn EmptyClipboard() -> i32;
    pub fn SetClipboardData(format: u32, data: Handle) -> Handle;
    pub fn CloseClipboard() -> i32;
    pub fn GetClipboardData(format: u32) -> Handle;
    pub fn GetClipboardSequenceNumber() -> u32;
    pub fn IsClipboardFormatAvailable(format: u32) -> i32;
    pub fn RegisterClipboardFormatW(name: *const u16) -> u32;
}

#[cfg(test)]
#[link(name = "user32")]
extern "system" {
    pub fn CreateWindowStationW(name: *const u16, flags: u32, access: u32, security: *const c_void) -> Handle;
    pub fn SetProcessWindowStation(station: Handle) -> i32;
    pub fn CreateDesktopW(name: *const u16, device: *const u16, mode: *const c_void, flags: u32, access: u32, security: *const c_void) -> Handle;
    pub fn SetThreadDesktop(desktop: Handle) -> i32;
}

#[repr(C)]
pub struct GUID(pub u32, pub u16, pub u16, pub [u8; 8]);

#[link(name = "imm32")]
extern "system" {
    pub fn ImmGetDefaultIMEWnd(window: Handle) -> Handle;
}

#[link(name = "gdi32")]
extern "system" {
    pub fn CreateCompatibleDC(dc: Handle) -> Handle;
    pub fn DeleteDC(dc: Handle) -> i32;
    pub fn CreateDIBSection(dc: Handle, info: *const BITMAPINFO, usage: u32, bits: *mut *mut u8, section: Handle, offset: u32) -> Handle;
    pub fn SelectObject(dc: Handle, object: Handle) -> Handle;
    pub fn DeleteObject(object: Handle) -> i32;
    pub fn BitBlt(to: Handle, x: i32, y: i32, w: i32, h: i32, from: Handle, sx: i32, sy: i32, op: u32) -> i32;
    pub fn GdiFlush() -> i32;
    pub fn GetDIBits(dc: Handle, bitmap: Handle, from: u32, lines: u32, bits: *mut u8, info: *mut u8, usage: u32) -> i32;
}

#[link(name = "kernel32")]
extern "system" {
    pub fn GetSystemPowerStatus(status: *mut POWER) -> i32;
    pub fn SetThreadExecutionState(state: u32) -> u32;
    pub fn GlobalAlloc(flags: u32, bytes: usize) -> Handle;
    pub fn GlobalLock(mem: Handle) -> *mut u8;
    pub fn GlobalUnlock(mem: Handle) -> i32;
    pub fn GlobalFree(mem: Handle) -> Handle;
    pub fn GlobalSize(mem: Handle) -> usize;
    pub fn LoadLibraryExW(name: *const u16, file: Handle, flags: u32) -> Handle;
    pub fn GetProcAddress(lib: Handle, name: *const u8) -> Handle;
}

pub fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}
