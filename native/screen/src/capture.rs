//! Monitors, and the old way of taking the picture: the whole screen copied into memory.
use crate::ffi::*;
use std::ptr::{null, null_mut};

unsafe extern "system" fn add_monitor(_: Handle, _: Handle, r: *const RECT, param: isize) -> i32 {
    // Safety: `param` is the Vec given to EnumDisplayMonitors below, used only during that call.
    (*(param as *mut Vec<RECT>)).push(*r);
    1
}

/// The primary monitor first, then left to right.
pub fn monitors() -> Vec<RECT> {
    let mut list: Vec<RECT> = Vec::new();
    // Safety: the callback gets a pointer to `list`, which outlives the call.
    unsafe { EnumDisplayMonitors(null_mut(), null(), add_monitor, &mut list as *mut _ as isize) };
    sort(&mut list);
    list
}

fn sort(list: &mut [RECT]) {
    list.sort_by_key(|r| (!(r.l == 0 && r.t == 0), r.l, r.t));
}

pub struct Blit {
    dc: Handle,
    dib: Handle,
    old: Handle,
    bits: *mut u8,
    pub w: i32,
    pub h: i32,
}

impl Blit {
    pub fn new(w: i32, h: i32) -> Option<Blit> {
        // Safety: standard GDI set-up; every failure releases what was made.
        unsafe {
            let dc = CreateCompatibleDC(null_mut());
            let info = BITMAPINFO { size: 40, w, h: -h, planes: 1, bits: 32, comp: 0, image: 0, xp: 0, yp: 0, used: 0, important: 0, color: 0 };
            let mut bits = null_mut();
            let dib = CreateDIBSection(dc, &info, 0, &mut bits, null_mut(), 0);
            if dib.is_null() {
                DeleteDC(dc);
                return None;
            }
            let old = SelectObject(dc, dib);
            Some(Blit { dc, dib, old, bits, w, h })
        }
    }

    pub fn copy(&mut self, area: RECT) -> bool {
        // Safety: the bitmap is w x h; the screen context is released again.
        unsafe {
            let screen = GetDC(null_mut());
            let copied = BitBlt(self.dc, 0, 0, self.w, self.h, screen, area.l, area.t, 0x00CC_0020); // not CAPTUREBLT: it hides the real pointer for a moment each time, and see-through windows are in the picture without it
            ReleaseDC(null_mut(), screen);
            GdiFlush();
            copied != 0
        }
    }

    pub fn picture(&self) -> (*const u8, usize) {
        (self.bits, self.w as usize * 4)
    }
}

impl Drop for Blit {
    fn drop(&mut self) {
        // Safety: made in `new`.
        unsafe {
            SelectObject(self.dc, self.old);
            DeleteObject(self.dib);
            DeleteDC(self.dc);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn monitor_order() {
        let r = |l, t| RECT { l, t, r: l + 10, b: t + 10 };
        let mut list = [r(1920, 0), r(-1920, 500), r(0, -1080), r(0, 0), r(-1920, 0)];
        sort(&mut list);
        assert_eq!(list.map(|m| (m.l, m.t)), [(0, 0), (-1920, 0), (-1920, 500), (0, -1080), (1920, 0)]);
    }
}
