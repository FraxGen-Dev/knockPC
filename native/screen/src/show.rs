//! The loop that watches the screen and sends it, and the thread that reads commands.
use crate::capture::{self, Blit};
use crate::cells::{strips, Cells, Rect, View};
use crate::ffi::*;
use crate::input::{Desk, State};
use crate::jpeg::Jpeg;
use std::io::{BufRead, Write};
use std::mem::ManuallyDrop;
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

const SHARP: u8 = 68;
const ROUGH: u8 = 40;
/// With no credits for this long the viewer is not looking: give back the graphics device and the big buffers.
const UNWATCHED: i64 = 10_000;
/// Buffers grown past this by a large picture are given back once the screen rests.
const KEPT: usize = 128 * 1024;
const DIB_KEPT: i64 = 10_000;

fn now() -> i64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_millis() as i64
}

struct Shared {
    state: Mutex<State>,
    woken: Mutex<bool>,
    wake: Condvar,
    last_input: AtomicU64,
}

impl Shared {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn signal(&self) {
        *self.woken.lock().unwrap_or_else(|e| e.into_inner()) = true;
        self.wake.notify_one();
    }
    /// Sleeps until a command arrives or `ms` pass.
    fn wait(&self, ms: i64) {
        let woken = self.woken.lock().unwrap_or_else(|e| e.into_inner());
        let mut woken = match self.wake.wait_timeout_while(woken, Duration::from_millis(ms.max(0) as u64), |w| !*w) {
            Ok((g, _)) => g,
            Err(e) => e.into_inner().0,
        };
        *woken = false;
    }
}

/// The real desktop.
struct Windows;

impl Desk for Windows {
    fn send(&mut self, list: &[INPUT]) -> u32 {
        // Safety: a slice of INPUT and its length.
        unsafe { SendInput(list.len() as u32, list.as_ptr(), size_of::<INPUT>() as i32) }
    }
    fn set_clipboard(&mut self, text: &[u16]) -> bool {
        set_clipboard(text)
    }
    fn monitors(&mut self) -> Vec<RECT> {
        capture::monitors()
    }
    fn virtual_screen(&mut self) -> (i32, i32, i32, i32) {
        // Safety: no arguments beyond the index.
        unsafe { (GetSystemMetrics(76), GetSystemMetrics(77), GetSystemMetrics(78), GetSystemMetrics(79)) }
    }
}

fn set_clipboard(text: &[u16]) -> bool {
    // Safety: the block is sized for the text and its terminator; the clipboard owns it once set.
    unsafe {
        // A clipboard opened with no window refuses data, so a window that only receives messages owns it.
        let class = wide("STATIC");
        let owner = CreateWindowExW(0, class.as_ptr(), null(), 0, 0, 0, 0, 0, -3, null_mut(), null_mut(), null_mut());
        if owner.is_null() {
            return false;
        }
        let mut done = false;
        for attempt in 0..6 {
            if OpenClipboard(owner) != 0 {
                EmptyClipboard();
                let block = GlobalAlloc(2, (text.len() + 1) * 2); // movable
                if !block.is_null() {
                    let to = GlobalLock(block) as *mut u16;
                    if !to.is_null() {
                        std::ptr::copy_nonoverlapping(text.as_ptr(), to, text.len());
                        *to.add(text.len()) = 0;
                        GlobalUnlock(block);
                        done = !SetClipboardData(13, block).is_null(); // Unicode text
                    }
                    if !done {
                        GlobalFree(block);
                    }
                }
                CloseClipboard();
                break;
            }
            if attempt < 5 {
                std::thread::sleep(Duration::from_millis(60));
            }
        }
        DestroyWindow(owner);
        done
    }
}

fn desktop_reachable() -> bool {
    // Safety: the handle is closed at once.
    unsafe {
        let d = OpenInputDesktop(0, 0, 0x0081); // read objects, write objects
        !d.is_null() && CloseDesktop(d) >= 0
    }
}

/// True while the window being typed into takes Hangul.
fn hangul() -> bool {
    // Safety: messages with no pointers but our own result.
    unsafe {
        let ime = ImmGetDefaultIMEWnd(GetForegroundWindow());
        if ime.is_null() {
            return false;
        }
        let (mut open, mut mode) = (0usize, 0usize);
        if SendMessageTimeoutW(ime, 0x283, 5, 0, 2, 40, &mut open) == 0 || open == 0 {
            return false;
        }
        SendMessageTimeoutW(ime, 0x283, 1, 0, 2, 40, &mut mode) != 0 && mode & 1 != 0
    }
}

/// What the focused window makes of plain scancodes, asked of Windows rather than guessed from a language.
fn layout_keys() -> &'static str {
    // Safety: no pointers passed.
    let made: Vec<u16> = unsafe {
        let layout = GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), null_mut()));
        [0x10, 0x15, 0x1a, 0x27, 0x2c].iter().map(|&scan| MapVirtualKeyExW(MapVirtualKeyExW(scan, 3, layout), 2, layout) as u16).collect()
    };
    match String::from_utf16_lossy(&made).to_uppercase().as_str() {
        "QY[;Z" => "us",
        "QY@;Z" => "jis",
        "\u{419}\u{41d}\u{425}\u{416}\u{42f}" => "ru",
        _ => "other",
    }
}

/// The languages this PC can type, as a JSON list, its default one first. Those without a keyboard of ours are "other".
fn languages() -> String {
    let mut list: [Handle; 65] = [null_mut(); 65];
    // Safety: both write no more than the room given; the first place is for the default.
    let n = unsafe {
        SystemParametersInfoW(0x59, 0, &mut list[0], 0);
        GetKeyboardLayoutList(64, &mut list[1])
    };
    language_list(list[..=n.clamp(0, 64) as usize].iter().map(|&h| h as usize))
}

/// The low ten bits of an input locale are its language, whatever the region.
fn language_list(locales: impl Iterator<Item = usize>) -> String {
    let mut found: Vec<&str> = vec![];
    for id in locales.filter(|&l| l != 0) {
        let name = match id & 0x3ff {
            0x04 => "zh",
            0x09 => "en",
            0x11 => "ja",
            0x12 => "ko",
            0x19 => "ru",
            _ => "other",
        };
        if !found.contains(&name) {
            found.push(name);
        }
    }
    format!("[{}]", found.iter().map(|l| format!("\"{l}\"")).collect::<Vec<_>>().join(","))
}

fn power() -> POWER {
    let mut p = POWER::default();
    // Safety: fills the struct.
    unsafe { GetSystemPowerStatus(&mut p) };
    p
}

/// Only while plugged in: on battery the PC keeps its own habits.
pub fn awake() {
    loop {
        // Safety: flags only. Continuous, plus system required when on mains.
        unsafe { SetThreadExecutionState(if power().ac == 1 { 0x8000_0001 } else { 0x8000_0000 }) };
        std::thread::sleep(Duration::from_secs(30));
    }
}

fn quit(shared: &Shared, code: i32) -> ! {
    shared.state().release_all(&mut Windows);
    std::process::exit(code);
}

fn read_commands(shared: &Shared) {
    let mut input = std::io::stdin().lock();
    let mut raw = Vec::new();
    loop {
        raw.clear();
        match input.read_until(b'\n', &mut raw) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let text = String::from_utf8_lossy(&raw);
        let line = text.strip_suffix('\n').unwrap_or(&text);
        let line = line.strip_suffix('\r').unwrap_or(line);
        shared.state().run(&mut Windows, line);
        if line != "n" {
            shared.last_input.store(now() as u64, Ordering::Relaxed);
        }
        if raw.capacity() > KEPT {
            raw = Vec::new();
        }
        shared.signal();
    }
    quit(shared, 0);
}

/// The message being built; its buffers are kept between pictures.
#[derive(Default)]
struct Packer {
    message: Vec<u8>,
    pieces: Vec<Vec<u8>>,
}

impl Packer {
    /// Large areas are cut into strips and packed side by side, which halves the wait and more.
    fn pack(&mut self, view: View, parts: &[Rect], jpeg: &Jpeg, cores: usize, head: [u16; 4]) {
        let strips = strips(parts, cores);
        let m = &mut self.message;
        m.clear();
        m.extend_from_slice(&[0, 0, 0, 0, 1]);
        for v in head.into_iter().chain([strips.len() as u16]) {
            m.extend_from_slice(&v.to_le_bytes());
        }
        let place = |m: &mut Vec<u8>, s: &Rect| {
            for v in [s.x, s.y, s.w, s.h] {
                m.extend_from_slice(&(v as u16).to_le_bytes());
            }
            m.extend_from_slice(&[0; 4]);
        };
        let beside = strips.len() > 1 && parts.iter().map(Rect::area).sum::<usize>() > 250_000 && cores > 1;
        if !beside {
            for s in &strips {
                place(m, s);
                let start = m.len();
                jpeg.encode(view, *s, m);
                let size = (m.len() - start) as i32;
                m[start - 4..start].copy_from_slice(&size.to_le_bytes());
            }
        } else {
            if self.pieces.len() < strips.len() {
                self.pieces.resize_with(strips.len(), Vec::new);
            }
            // As many threads as there are processors to use, never more than four.
            let threads = cores.min(4).min(strips.len());
            let mut work: Vec<Vec<(Rect, &mut Vec<u8>)>> = (0..threads).map(|_| Vec::new()).collect();
            for (i, (s, out)) in strips.iter().zip(&mut self.pieces).enumerate() {
                out.clear();
                work[i % threads].push((*s, out));
            }
            let run = |list: &mut Vec<(Rect, &mut Vec<u8>)>| list.iter_mut().for_each(|(s, out)| jpeg.encode(view, *s, out));
            std::thread::scope(|scope| {
                let mut rest = work.iter_mut();
                let mine = rest.next();
                for list in rest {
                    // Should a thread not start, its share is found empty below and packed here.
                    let _ = std::thread::Builder::new().stack_size(64 * 1024).spawn_scoped(scope, || run(list));
                }
                if let Some(list) = mine {
                    run(list);
                }
            });
            for (s, out) in strips.iter().zip(&mut self.pieces) {
                if out.is_empty() {
                    jpeg.encode(view, *s, out);
                }
                place(m, s);
                let at = m.len() - 4;
                m[at..].copy_from_slice(&(out.len() as i32).to_le_bytes());
                m.extend_from_slice(out);
            }
        }
        let length = (m.len() - 4) as u32;
        m[..4].copy_from_slice(&length.to_le_bytes());
    }

    fn rest(&mut self) {
        if self.message.capacity() > KEPT || self.pieces.iter().any(|p| p.capacity() > KEPT / 2) {
            self.message = Vec::new();
            self.pieces = Vec::new();
        }
    }
}

/// Where the picture being looked at lies in memory.
#[derive(Clone, Copy)]
struct Source {
    data: *const u8,
    pitch: usize,
}

impl Source {
    /// Safety: valid until the bitmap is copied into again or dropped.
    unsafe fn view<'a>(self, w: usize, h: usize) -> View<'a> {
        View { data: std::slice::from_raw_parts(self.data, self.pitch * (h - 1) + w * 4), pitch: self.pitch }
    }
}

/// Copies the screen into `blit`, made or remade for the area's size.
fn grab(blit: &mut Option<Blit>, r: RECT) -> Option<Source> {
    let (w, h) = (r.r - r.l, r.b - r.t);
    if blit.as_ref().is_none_or(|b| b.w != w || b.h != h) {
        *blit = None;
        *blit = Blit::new(w, h);
        if blit.is_none() {
            eprintln!("no memory for the picture");
        }
    }
    let b = blit.as_mut()?;
    b.copy(r).then(|| {
        let (data, pitch) = b.picture();
        Source { data, pitch }
    })
}

pub fn run() {
    // Every monitor in its own true pixels; older Windows knows only the second call.
    // Safety: no pointers.
    unsafe {
        if SetProcessDpiAwarenessContext(-4) == 0 {
            SetProcessDPIAware();
        }
    }
    now();
    let shared = Arc::new(Shared { state: Mutex::new(State::new()), woken: Mutex::new(false), wake: Condvar::new(), last_input: AtomicU64::new(0) });
    // A panic must not leave keys held down on the PC.
    let held = shared.clone();
    std::panic::set_hook(Box::new(move |info| {
        eprintln!("{info}");
        if let Ok(mut s) = held.state.try_lock() {
            s.release_all(&mut Windows);
        }
        std::process::exit(1);
    }));
    let reader = shared.clone();
    if let Err(e) = std::thread::Builder::new().stack_size(128 * 1024).spawn(move || read_commands(&reader)) {
        eprintln!("{e}");
        std::process::exit(1);
    }
    show(&shared);
}

fn show(shared: &Shared) -> ! {
    // Standard output as it is: the usual handle buffers by line, which binary data would defeat.
    // Safety: the handle stays open for the life of the process and is never closed here.
    let mut output = ManuallyDrop::new(unsafe { std::fs::File::from_raw_handle(std::io::stdout().as_raw_handle()) });
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
    let (sharp, rough) = (Jpeg::new(SHARP), Jpeg::new(ROUGH));
    let seed = {
        use std::hash::{BuildHasher, Hasher};
        std::collections::hash_map::RandomState::new().build_hasher().finish()
    };
    let mut cells = Cells::new(seed);
    let mut packer = Packer::default();
    let mut said = String::new();
    let (mut monitors, mut hangul_on, mut keys, mut caps) = (0, false, "us", false);
    let (mut ime_at, mut checked_at, mut changed_at, mut big_at) = (-10_000i64, -10_000i64, 0i64, -10_000i64);
    let mut watched_at = 0i64;
    let mut last_cursor = POINT::default();
    let mut shown = RECT::default();
    let mut blit: Option<Blit> = None;
    let mut battery = power();
    let mut langs = languages();

    loop {
        let start = now();
        let reachable = desktop_reachable();
        if start - checked_at > 1000 {
            checked_at = start;
            langs = languages();
            // Keep the PC and its display awake while someone watches.
            // Safety: flags only.
            unsafe { SetThreadExecutionState(3) };
            let all = capture::monitors();
            monitors = all.len();
            if monitors > 0 {
                let mut s = shared.state();
                let i = s.screen_index_in(monitors);
                s.area = all[i];
            }
        }
        if reachable {
            shared.state().retry_stuck(&mut Windows);
        }
        if start - ime_at > 250 {
            ime_at = start;
            if reachable {
                hangul_on = hangul();
                keys = layout_keys();
                // Safety: no pointers.
                caps = unsafe { GetKeyState(0x14) } & 1 != 0;
            }
            battery = power();
        }
        let usable = reachable && monitors > 0;
        let status = format!(
            "{{\"kind\":\"screen\",\"keys\":\"{keys}\",\"caps\":{caps},\"usable\":{usable},\"plugged\":{},\"battery\":{},\"hangul\":{hangul_on},\"langs\":{langs},\"screens\":{monitors}}}",
            battery.ac == 1,
            if battery.pct > 100 { -1 } else { battery.pct as i32 },
        );
        if status != said {
            let mut m = ((status.len() + 1) as u32).to_le_bytes().to_vec();
            m.push(2);
            m.extend_from_slice(status.as_bytes());
            if output.write_all(&m).is_err() {
                quit(shared, 0); // the other side has gone
            }
            said = status;
        }
        if !usable {
            shared.state().full = true;
            blit = None;
            shared.wait(500);
            continue;
        }
        let credits = shared.state().credits;
        if credits == 0 {
            if start - watched_at > UNWATCHED && blit.is_some() {
                blit = None;
                packer.rest();
            }
            shared.wait(1000);
            continue;
        }
        watched_at = start;

        let (r, mut everything) = {
            let mut s = shared.state();
            (s.area, std::mem::take(&mut s.full))
        };
        let (w, h) = ((r.r - r.l).max(0) as usize, (r.b - r.t).max(0) as usize);
        if w == 0 || h == 0 || w > 0x7fff || h > 0x7fff {
            shared.wait(500);
            continue;
        }
        if r != shown {
            shown = r;
            everything = true;
        }
        if w != cells.w || h != cells.h {
            cells.size(w, h);
            everything = true;
        }
        // The one way every Windows can do, whatever its graphics card, driver or settings.
        let Some(source) = grab(&mut blit, r) else {
            if blit.is_none() {
                quit(shared, 0);
            }
            if everything {
                shared.state().full = true;
            }
            shared.wait(300);
            continue;
        };
        // Safety: the bitmap is not touched again before packing.
        let mut parts = cells.take(unsafe { source.view(w, h) }, None, everything);

        let at = now();
        let mut quality = &sharp;
        if let [one] = parts[..] {
            changed_at = at;
            // Much of the screen again and again: send it rougher, and sharp once it rests.
            if !everything && one.area() * 10 > w * h * 6 {
                if at - big_at < 250 {
                    quality = &rough;
                }
                big_at = at;
            }
        } else if !parts.is_empty() {
            changed_at = at;
        } else if cells.any_rough && at - changed_at > 300 {
            parts = cells.blurred();
        }

        let mut cursor = last_cursor;
        // Safety: fills the point.
        unsafe { GetCursorPos(&mut cursor) };
        let moved = cursor != last_cursor;
        last_cursor = cursor;
        let send = !parts.is_empty() || moved;
        if send {
            let place = |v: i32, from: i32| (v as i64 - from as i64).clamp(-1, 32767) as i16 as u16;
            let head = [w as u16, h as u16, place(cursor.x, r.l), place(cursor.y, r.t)];
            // With nothing to pack the picture is not read at all.
            // Safety: the bitmap is untouched since it was looked at.
            let view = if parts.is_empty() { View { data: &[], pitch: 0 } } else { unsafe { source.view(w, h) } };
            packer.pack(view, &parts, quality, cores, head);
            cells.sent(&parts, quality.quality < SHARP);
        }
        // Once the screen has long been still (it is looked at every 400 ms then) the big bitmap is made anew
        // each time rather than kept: a few milliseconds of work against eight megabytes held.
        let quiet_for = now() - changed_at.max(shared.last_input.load(Ordering::Relaxed) as i64);
        if quiet_for >= DIB_KEPT && !cells.any_rough {
            blit = None;
        }
        if send {
            {
                let mut s = shared.state();
                s.credits = s.credits.saturating_sub(1);
            }
            if output.write_all(&packer.message).is_err() {
                quit(shared, 0);
            }
        }
        if quiet_for >= 1000 {
            packer.rest();
        }
        // Look often while things move, rarely when the desktop is still: less heat and noise.
        let pause = if quiet_for < 1500 { 60 } else if quiet_for < 10_000 { 200 } else { 400 };
        let left = pause - (now() - start);
        if left > 0 {
            if pause == 60 {
                std::thread::sleep(Duration::from_millis(left as u64));
            } else {
                shared.wait(left);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn languages_once_each_default_first() {
        // Korean default; English (US and UK), Korean again, an input method of its own number, German
        assert_eq!(language_list([0x0412_0412, 0x0409_0409, 0x0809_0809, 0x0412_0412, 0xe020_0804, 0x0407_0407].into_iter()), r#"["ko","en","zh","other"]"#);
        assert_eq!(language_list([0, 0x0411_0411].into_iter()), r#"["ja"]"#);
        assert_eq!(language_list([0].into_iter()), "[]");
    }

    #[test]
    fn this_pc_names_at_least_one_language() {
        let l = languages();
        println!("{l}");
        assert!(l.len() > 2, "{l}");
    }
}
