//! Commands from the page, and the bookkeeping of held keys and buttons.
//! Everything that touches the desktop goes through `Desk`, so tests never do.
use crate::ffi::{INPUT, InputUnion, KEYBDINPUT, MOUSEINPUT, RECT};
use std::collections::BTreeSet;

pub trait Desk {
    /// How many of the events Windows took.
    fn send(&mut self, list: &[INPUT]) -> u32;
    fn set_clipboard(&mut self, text: &[u16]) -> bool;
    fn monitors(&mut self) -> Vec<RECT>;
    /// Left, top, width and height of all monitors together.
    fn virtual_screen(&mut self) -> (i32, i32, i32, i32);
}

#[derive(Default)]
pub struct State {
    pub held_keys: BTreeSet<u16>,
    held_buttons: BTreeSet<u8>,
    stuck_keys: BTreeSet<u16>, // let go while Windows refused input
    stuck_buttons: BTreeSet<u8>,
    pub credits: u32,
    screen_index: usize,
    /// All monitors in one picture.
    together: bool,
    placed: bool,
    /// The next picture must be whole.
    pub full: bool,
    pub area: RECT,
    pasting: Vec<u16>,
}

const PASTE_ROOM: usize = 400_000;
pub const TOGETHER: usize = 99;

fn mouse(flags: u32, dx: i32, dy: i32, data: i32) -> INPUT {
    INPUT { kind: 0, u: InputUnion { mi: MOUSEINPUT { dx, dy, data: data as u32, flags, time: 0, extra: 0 } } }
}

fn key(vk: u16, scan: u16, flags: u32) -> INPUT {
    // Zero the larger member first so no stray bytes go to Windows.
    let mut u = InputUnion { mi: MOUSEINPUT { dx: 0, dy: 0, data: 0, flags: 0, time: 0, extra: 0 } };
    u.ki = KEYBDINPUT { vk, scan, flags, time: 0, extra: 0 };
    INPUT { kind: 1, u }
}

fn base64(text: &str) -> Option<Vec<u8>> {
    let bytes: Vec<u8> = text.bytes().filter(|b| !b" \t\r\n".contains(b)).collect();
    if !bytes.len().is_multiple_of(4) {
        return None;
    }
    let pad = bytes.iter().rev().take_while(|&&b| b == b'=').count();
    if pad > 2 {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    let (mut acc, mut bits) = (0u32, 0);
    for &c in &bytes[..bytes.len() - pad] {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        acc = acc << 6 | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}

/// Keeps a Backspace and typed text apart. Some programs in a terminal read both in one go, obey the Backspace and lose the text.
#[derive(Default)]
pub struct Pace {
    last: Option<(bool, std::time::Instant)>, // whether it was a Backspace, and when
}
impl Pace {
    const APART: std::time::Duration = std::time::Duration::from_millis(45);
    pub fn gap(&mut self, line: &str, now: std::time::Instant) -> std::time::Duration {
        let back = match line {
            "kd 14" => true,
            _ if line.starts_with("t ") || line == "kd 28" => false,
            _ => return std::time::Duration::ZERO,
        };
        let gap = self.last.filter(|l| l.0 != back).map_or(std::time::Duration::ZERO, |l| (l.1 + Self::APART).saturating_duration_since(now));
        self.last = Some((back, now + gap));
        gap
    }
    pub fn wait(&mut self, line: &str) {
        let gap = self.gap(line, std::time::Instant::now());
        if !gap.is_zero() {
            std::thread::sleep(gap);
        }
    }
}

fn utf8_of(text: &str) -> Option<String> {
    base64(text).map(|b| String::from_utf8_lossy(&b).into_owned())
}

impl State {
    pub fn new() -> State {
        State { full: true, ..State::default() }
    }

    /// The monitors as they are now, not none. What is being looked at stays, also when another one comes or goes before it.
    /// At the start it is the one with the pointer: that is where someone was working.
    pub fn place(&mut self, all: &[RECT], pointer: (i32, i32)) {
        let holds = |r: &RECT| (r.l..r.r).contains(&pointer.0) && (r.t..r.b).contains(&pointer.1);
        let same = all.iter().position(|r| *r == self.area);
        if !self.placed {
            self.placed = true;
            self.screen_index = all.iter().position(holds).unwrap_or(0);
        } else if let Some(i) = same {
            self.screen_index = i;
        }
        self.look(all);
    }

    fn look(&mut self, all: &[RECT]) {
        if all.is_empty() {
            return;
        }
        self.screen_index %= all.len();
        self.together &= all.len() > 1;
        self.area = if self.together {
            all.iter().fold(all[0], |a, r| RECT { l: a.l.min(r.l), t: a.t.min(r.t), r: a.r.max(r.r), b: a.b.max(r.b) })
        } else {
            all[self.screen_index]
        };
    }

    /// Which one is shown; `TOGETHER` for all.
    pub fn shown(&self) -> usize {
        if self.together { TOGETHER } else { self.screen_index }
    }

    /// One line of input. Anything malformed is ignored.
    pub fn run(&mut self, desk: &mut dyn Desk, line: &str) {
        let _ = self.try_run(desk, line);
    }

    fn try_run(&mut self, desk: &mut dyn Desk, line: &str) -> Option<()> {
        let mut c = line.split(' ');
        let name = c.next()?;
        let mut arg = || c.next();
        fn int(s: Option<&str>) -> Option<i32> {
            s?.trim().parse().ok()
        }
        match name {
            "n" => self.credits = (self.credits + 1).min(3),
            "s" => {
                // "s": the next one, "s 2": the third, "s 99": all in one picture.
                let all = desk.monitors();
                let to = match int(arg()) {
                    Some(n) if n as usize == TOGETHER || (0..all.len() as i32).contains(&n) => n as usize,
                    Some(_) => return None,
                    None => self.screen_index.wrapping_add(1),
                };
                self.placed = true;
                self.together = to == TOGETHER;
                if !self.together {
                    self.screen_index = to;
                }
                self.full = true;
                self.look(&all);
            }
            "a" => {
                let (x, y) = (int(arg())?, int(arg())?);
                self.move_to(desk, x, y);
            }
            "d" => self.button(desk, int(arg())?, true),
            "u" => self.button(desk, int(arg())?, false),
            "w" => {
                let flags = if arg()? == "1" { 0x0800 } else { 0x1000 };
                let data = int(arg())?;
                desk.send(&[mouse(flags, 0, 0, data)]);
            }
            "kd" => self.key(desk, u16::try_from(int(arg())?).ok()?, true),
            "ku" => self.key(desk, u16::try_from(int(arg())?).ok()?, false),
            // Keys whose scancode depends on the keyboard model: Pause, Hangul, Hanja, Print Screen.
            "v" => {
                let vk = u16::try_from(int(arg())?).ok()?;
                desk.send(&[key(vk, 0, 0), key(vk, 0, 2)]);
            }
            "c" => {
                // Text to paste, in pieces.
                if self.pasting.len() < PASTE_ROOM {
                    let piece = utf8_of(arg()?)?;
                    self.pasting.extend(piece.encode_utf16());
                }
            }
            // Put on the clipboard; "p" also pastes it.
            "p" | "q" => {
                let text = crlf(&std::mem::take(&mut self.pasting));
                if !text.is_empty() && desk.set_clipboard(&text) && name == "p" {
                    for (code, down) in [(0x1d, true), (0x2f, true), (0x2f, false), (0x1d, false)] {
                        self.key(desk, code, down);
                    }
                }
            }
            "t" => {
                let text = utf8_of(arg()?)?;
                let list: Vec<INPUT> = text.encode_utf16().flat_map(|ch| [key(0, ch, 4), key(0, ch, 6)]).collect();
                if !list.is_empty() {
                    desk.send(&list);
                }
            }
            _ => {}
        }
        Some(())
    }

    fn move_to(&mut self, desk: &mut dyn Desk, x: i32, y: i32) {
        let (vx, vy, vw, vh) = desk.virtual_screen();
        if vw <= 0 || vh <= 0 {
            return;
        }
        let at = |v: i32, lo: i32, hi: i32| (lo as i64 + v as i64).min(hi as i64 - 1).max(lo as i64);
        let px = at(x, self.area.l, self.area.r) - vx as i64;
        let py = at(y, self.area.t, self.area.b) - vy as i64;
        // move | absolute | virtual desktop
        desk.send(&[mouse(0xC001, ((px * 65536 + 32768) / vw as i64) as i32, ((py * 65536 + 32768) / vh as i64) as i32, 0)]);
    }

    fn button(&mut self, desk: &mut dyn Desk, b: i32, down: bool) {
        if b != 0 && b != 2 {
            return;
        }
        let b = b as u8;
        if down {
            self.held_buttons.insert(b);
        } else if !self.held_buttons.remove(&b) {
            return;
        }
        let flags = match (b, down) {
            (0, true) => 2,
            (0, false) => 4,
            (_, true) => 8,
            (_, false) => 16,
        };
        let done = desk.send(&[mouse(flags, 0, 0, 0)]) == 1;
        if down {
            self.stuck_buttons.remove(&b);
        } else if !done {
            self.stuck_buttons.insert(b);
        }
    }

    fn key(&mut self, desk: &mut dyn Desk, code: u16, down: bool) {
        if down {
            self.held_keys.insert(code);
        } else {
            self.held_keys.remove(&code);
        }
        // scancode | key up | extended
        let flags = 8 | if down { 0 } else { 2 } | u32::from(code & 0xff00 == 0xe000);
        let done = desk.send(&[key(0, code & 0xff, flags)]) == 1;
        if down {
            self.stuck_keys.remove(&code);
        } else if !done {
            self.stuck_keys.insert(code);
        }
    }

    /// Lets go of what Windows refused to release earlier (locked desktop).
    pub fn retry_stuck(&mut self, desk: &mut dyn Desk) {
        for b in std::mem::take(&mut self.stuck_buttons) {
            self.held_buttons.insert(b);
            self.button(desk, b as i32, false);
        }
        for k in std::mem::take(&mut self.stuck_keys) {
            self.key(desk, k, false);
        }
    }

    pub fn release_all(&mut self, desk: &mut dyn Desk) {
        for b in self.held_buttons.clone() {
            self.button(desk, b as i32, false);
        }
        for k in self.held_keys.clone() {
            self.key(desk, k, false);
        }
    }
}

/// Line ends as Windows wants them.
fn crlf(text: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(text.len());
    for (i, &c) in text.iter().enumerate() {
        if c == b'\r' as u16 && text.get(i + 1) == Some(&(b'\n' as u16)) {
            continue;
        }
        if c == b'\n' as u16 {
            out.push(b'\r' as u16);
        }
        out.push(c);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Fake {
        /// (kind, code or flags, flags)
        sent: Vec<(u32, u32, u32)>,
        points: Vec<(i32, i32)>,
        clip: Vec<String>,
        refuse: bool,
        screens: Vec<RECT>,
    }

    impl Desk for Fake {
        fn send(&mut self, list: &[INPUT]) -> u32 {
            if self.refuse {
                return 0;
            }
            for i in list {
                // Safety: the member read matches the kind.
                unsafe {
                    if i.kind == 0 {
                        self.sent.push((0, i.u.mi.flags, i.u.mi.data));
                        self.points.push((i.u.mi.dx, i.u.mi.dy));
                    } else {
                        let k = i.u.ki;
                        self.sent.push((1, if k.vk != 0 { k.vk as u32 } else { k.scan as u32 }, k.flags));
                    }
                }
            }
            list.len() as u32
        }
        fn set_clipboard(&mut self, text: &[u16]) -> bool {
            self.clip.push(String::from_utf16_lossy(text));
            true
        }
        fn monitors(&mut self) -> Vec<RECT> {
            self.screens.clone()
        }
        fn virtual_screen(&mut self) -> (i32, i32, i32, i32) {
            (-1000, 0, 3000, 1000)
        }
    }

    fn run(lines: &[&str]) -> (State, Fake) {
        let (mut s, mut f) = (State::new(), Fake::default());
        for l in lines {
            s.run(&mut f, l);
        }
        (s, f)
    }

    #[test]
    fn credits_are_capped() {
        assert_eq!(run(&["n", "n", "n", "n", "n"]).0.credits, 3);
    }

    #[test]
    fn nonsense_is_ignored() {
        let (_, f) = run(&["", "x", "a", "a 1", "a b c", "d", "d 1", "u 0", "w 1", "kd", "kd 99999999999", "kd -1", "v 70000", "t", "t ***", "c x", "p", "w 1 z"]);
        assert!(f.sent.is_empty() && f.clip.is_empty());
    }

    #[test]
    fn keys_are_held_and_released_once() {
        let (mut s, mut f) = run(&["kd 30", "kd 30", "kd 57419", "d 2", "u 0"]);
        f.sent.clear();
        s.release_all(&mut f);
        assert_eq!(f.sent, [(0, 16, 0), (1, 30, 10), (1, 0x4b, 11)]);
        f.sent.clear();
        s.release_all(&mut f);
        assert!(f.sent.is_empty());
    }

    #[test]
    fn a_refused_release_is_tried_again() {
        let (mut s, mut f) = run(&["kd 42", "d 0"]);
        f.refuse = true;
        s.run(&mut f, "ku 42");
        s.run(&mut f, "u 0");
        f.refuse = false;
        f.sent.clear();
        s.retry_stuck(&mut f);
        assert_eq!(f.sent, [(0, 4, 0), (1, 42, 10)]);
        f.sent.clear();
        s.retry_stuck(&mut f);
        assert!(f.sent.is_empty());
    }

    #[test]
    fn a_new_press_forgets_the_stuck_release() {
        let (mut s, mut f) = run(&["kd 42"]);
        f.refuse = true;
        s.run(&mut f, "ku 42");
        f.refuse = false;
        s.run(&mut f, "kd 42");
        f.sent.clear();
        s.retry_stuck(&mut f);
        assert!(f.sent.is_empty());
    }

    #[test]
    fn pointer_is_clamped_to_the_shown_monitor() {
        let (mut s, mut f) = (State::new(), Fake::default());
        s.area = RECT { l: 0, t: 0, r: 1920, b: 1000 };
        s.run(&mut f, "a 999999 0");
        s.run(&mut f, "a -5 -5");
        assert_eq!(f.points, [((2919 * 65536 + 32768) / 3000, 32), ((1000 * 65536 + 32768) / 3000, 32)]);
    }

    #[test]
    fn next_monitor_goes_round() {
        let (mut s, mut f) = (State::new(), Fake::default());
        f.screens = vec![RECT { l: 0, t: 0, r: 10, b: 10 }, RECT { l: 10, t: 0, r: 30, b: 10 }];
        s.full = false;
        s.run(&mut f, "s");
        assert!(s.full);
        assert_eq!(s.area.l, 10);
        s.run(&mut f, "s");
        assert_eq!(s.area.l, 0);
    }

    #[test]
    fn a_monitor_is_picked_and_kept() {
        let (left, main, right) = (RECT { l: -10, t: 2, r: 0, b: 12 }, RECT { l: 0, t: 0, r: 10, b: 10 }, RECT { l: 10, t: 0, r: 30, b: 10 });
        let (mut s, mut f) = (State::new(), Fake { screens: vec![main, left, right], ..Fake::default() });
        s.place(&f.screens.clone(), (-3, 5));
        assert_eq!((s.shown(), s.area), (1, left), "begins where the pointer is");
        for bad in ["s 3", "s -1", "s x"] {
            s.run(&mut f, bad);
        }
        s.run(&mut f, "s 2");
        assert_eq!((s.shown(), s.area), (2, right));
        s.place(&[main, right], (0, 0));
        assert_eq!((s.shown(), s.area), (1, right), "another one was unplugged");
        s.run(&mut f, "s 99");
        assert_eq!((s.shown(), s.area), (TOGETHER, RECT { l: -10, t: 0, r: 30, b: 12 }));
        s.place(&[main], (0, 0));
        assert_eq!((s.shown(), s.area), (0, main), "only one left");
        s.place(&[], (0, 0));
        assert_eq!(s.area, main);
    }

    #[test]
    fn backspace_and_text_stay_apart() {
        let (mut p, t) = (Pace::default(), std::time::Instant::now());
        let ms = |p: &mut Pace, line: &str, at: u64| p.gap(line, t + std::time::Duration::from_millis(at)).as_millis();
        assert_eq!((ms(&mut p, "t YQ==", 0), ms(&mut p, "t YQ==", 1), ms(&mut p, "kd 14", 2)), (0, 0, 44));
        assert_eq!((ms(&mut p, "ku 14", 46), ms(&mut p, "kd 14", 46), ms(&mut p, "t YQ==", 47)), (0, 0, 44));
        assert_eq!((ms(&mut p, "a 1 1", 92), ms(&mut p, "kd 14", 300), ms(&mut p, "kd 30", 301)), (0, 0, 0));
    }
    #[test]
    fn text_paste_and_wheel() {
        // "a\nb" in two pieces, and an emoji typed as its two halves.
        let (s, f) = run(&["c YQo=", "c Yg==", "p", "t 8J+YgA==", "w 0 -120", "v 21"]);
        assert_eq!(f.clip, ["a\r\nb"]);
        assert!(s.held_keys.is_empty());
        let typed: Vec<_> = f.sent.iter().skip(4).collect();
        assert_eq!(typed[..4], [&(1, 0xd83d, 4), &(1, 0xd83d, 6), &(1, 0xde00, 4), &(1, 0xde00, 6)]);
        assert_eq!(typed[4], &(0, 0x1000, -120i32 as u32));
        assert_eq!(typed[5..], [&(1, 21, 0), &(1, 21, 2)]);
    }

    #[test]
    fn base64_is_strict() {
        assert_eq!(base64("6rCA").unwrap(), "가".as_bytes());
        assert!(base64("abc").is_none() && base64("a===").is_none() && base64("ab*=").is_none());
    }
}
