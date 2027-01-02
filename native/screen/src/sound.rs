//! What this PC plays, for whoever listens. Runs only while someone does: `knockpc sound`, until its input closes.
//! Out: the same frames as the screen's. Type 7, 40 ms of sound: for left and right `i16 first value, u8 step`, then a byte for each
//! moment, left in the low half (IMA ADPCM, 48 kHz). Type 8: whether this PC has anything to play sound with.
use crate::clip::{from, library};
use crate::ffi::*;
use std::io::{Read, Write};
use std::ptr::null_mut;
use std::time::{Duration, Instant};

const RATE: usize = 48_000;
const PIECE: usize = RATE / 25;
const STEPS: [i32; 89] = [
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411,
    1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];
const TURN: [i32; 8] = [-1, -1, -1, -1, 2, 4, 6, 8];

/// Four bits for each value: a quarter of the size, and no delay.
#[derive(Clone, Copy, Default)]
struct Squeeze {
    last: i32,
    step: i32,
}
impl Squeeze {
    fn next(&mut self, v: i16) -> u8 {
        let (size, mut off) = (STEPS[self.step as usize], v as i32 - self.last);
        let mut code = if off < 0 { 8 } else { 0 };
        off = off.abs();
        let (mut moved, mut part) = (size >> 3, size);
        for bit in [4, 2, 1] {
            if off >= part {
                code |= bit;
                off -= part;
                moved += part;
            }
            part >>= 1;
        }
        self.last = (self.last + if code & 8 != 0 { -moved } else { moved }).clamp(-32768, 32767);
        self.step = (self.step + TURN[code as usize & 7]).clamp(0, 88);
        code
    }
}
fn message(both: &mut [Squeeze; 2], piece: &[i16]) -> Vec<u8> {
    let mut m = ((1 + 6 + piece.len() / 2) as u32).to_le_bytes().to_vec();
    m.push(7);
    for s in both.iter() {
        m.extend_from_slice(&(s.last as i16).to_le_bytes());
        m.push(s.step as u8);
    }
    for pair in piece.chunks_exact(2) {
        m.push(both[0].next(pair[0]) | both[1].next(pair[1]) << 4);
    }
    m
}

/// Calls entry `n` of a COM object.
macro_rules! call {
    ($o:expr, $n:literal, fn($($a:ty),*), $($v:expr),*) => {{
        let table = *($o as *const *const Handle);
        std::mem::transmute::<Handle, unsafe extern "system" fn(Handle, $($a),*) -> i32>(*table.add($n))($o, $($v),*)
    }};
}
struct Com(Handle);
impl Drop for Com {
    fn drop(&mut self) {
        // Safety: every object here was handed to us to let go of.
        unsafe {
            let table = *(self.0 as *const *const Handle);
            std::mem::transmute::<Handle, unsafe extern "system" fn(Handle) -> u32>(*table.add(2))(self.0);
        }
    }
}

struct Ear {
    client: Com,
    capture: Com,
}
/// The device sound comes out of now, and its name.
unsafe fn device(ole: Handle) -> Option<(Com, Vec<u16>)> {
    let class = GUID(0xbcde0395, 0xe52f, 0x467c, [0x8e, 0x3d, 0xc4, 0x57, 0x92, 0x91, 0x69, 0x2e]);
    let list = GUID(0xa95664d2, 0x9614, 0x4f35, [0xa7, 0x46, 0xde, 0x8d, 0xb6, 0x36, 0x17, 0xe6]);
    let (mut o, mut d, mut id) = (null_mut(), null_mut(), null_mut::<u16>());
    if from!(ole, "CoCreateInstance", fn(*const GUID, Handle, u32, *const GUID, *mut Handle) -> i32)(&class, null_mut(), 23, &list, &mut o) < 0 {
        return None;
    }
    let o = Com(o);
    if call!(o.0, 4, fn(i32, i32, *mut Handle), 0, 0, &mut d) < 0 {
        return None;
    }
    let d = Com(d);
    if call!(d.0, 5, fn(*mut *mut u16), &mut id) < 0 {
        return None;
    }
    let name = (0..).map(|i| *id.add(i)).take_while(|c| *c != 0).collect();
    from!(ole, "CoTaskMemFree", fn(Handle) -> usize)(id as Handle);
    Some((d, name))
}
unsafe fn listen(d: &Com) -> Option<Ear> {
    let (client, capture) = (GUID(0x1cb9ad4c, 0xdbfa, 0x4c32, [0xb1, 0x78, 0xc2, 0xf5, 0x68, 0xa7, 0x03, 0xb2]), GUID(0xc8adbd64, 0xe71e, 0x48a0, [0xa4, 0xde, 0x18, 0x5c, 0x39, 0x5c, 0xd3, 0x17]));
    let (mut c, mut e) = (null_mut(), null_mut());
    if call!(d.0, 3, fn(*const GUID, u32, Handle, *mut Handle), &client, 23, null_mut(), &mut c) < 0 {
        return None;
    }
    let c = Com(c);
    // 16 bits, two sides, 48 kHz; Windows turns whatever the device uses into this.
    let form: [u16; 9] = [1, 2, RATE as u16, 0, (RATE * 4) as u16, ((RATE * 4) >> 16) as u16, 4, 16, 0];
    // What is played, rather than a microphone; converted; half a second of room.
    if call!(c.0, 3, fn(i32, u32, i64, i64, *const u16, Handle), 0, 0x8802_0000, 5_000_000, 0, form.as_ptr(), null_mut()) < 0 {
        return None;
    }
    if call!(c.0, 14, fn(*const GUID, *mut Handle), &capture, &mut e) < 0 {
        return None;
    }
    let e = Com(e);
    (call!(c.0, 10, fn(),) >= 0).then_some(Ear { client: c, capture: e })
}
impl Ear {
    /// Adds what was played since. False when the device has gone.
    unsafe fn hear(&self, into: &mut Vec<i16>) -> bool {
        let _ = &self.client; // kept: the capture lives in it
        loop {
            let (mut data, mut n, mut flags) = (null_mut::<i16>(), 0u32, 0u32);
            let r = call!(self.capture.0, 3, fn(*mut *mut i16, *mut u32, *mut u32, *mut u64, *mut u64), &mut data, &mut n, &mut flags, null_mut(), null_mut());
            if r < 0 {
                return false;
            }
            if n == 0 {
                return true;
            }
            if flags & 2 != 0 || data.is_null() {
                into.resize(into.len() + n as usize * 2, 0);
            } else {
                into.extend_from_slice(std::slice::from_raw_parts(data, n as usize * 2));
            }
            call!(self.capture.0, 4, fn(u32), n);
        }
    }
}

pub fn run() {
    std::thread::spawn(|| {
        let _ = std::io::stdin().read_to_end(&mut vec![]);
        std::process::exit(0);
    });
    // Safety: see each call; everything stays on this thread.
    unsafe { hear_all() };
}
unsafe fn hear_all() -> Option<()> {
    let ole = library("ole32.dll")?;
    from!(ole, "CoInitializeEx", fn(Handle, u32) -> i32)(null_mut(), 0);
    let mut out = std::io::stdout().lock();
    let mut told = None;
    loop {
        let ear = device(ole).and_then(|(d, name)| Some((listen(&d)?, name)));
        if told != Some(ear.is_some()) {
            told = Some(ear.is_some());
            out.write_all(&[2, 0, 0, 0, 8, ear.is_some() as u8]).ok()?;
            out.flush().ok()?;
        }
        let Some((ear, name)) = ear else {
            std::thread::sleep(Duration::from_secs(2));
            continue;
        };
        let (mut heard, mut both, mut quiet, mut looked) = (vec![], [Squeeze::default(); 2], 0, Instant::now());
        while ear.hear(&mut heard) {
            while heard.len() >= PIECE * 2 {
                let piece: Vec<i16> = heard.drain(..PIECE * 2).collect();
                quiet = if piece.iter().all(|v| v.abs() < 3) { quiet + 1 } else { 0 };
                if quiet < 10 {
                    out.write_all(&message(&mut both, &piece)).ok()?; // silence is not sent
                    out.flush().ok()?;
                }
            }
            // Headphones plugged in: the sound moves there, and so do we.
            if looked.elapsed() > Duration::from_secs(2) {
                looked = Instant::now();
                if device(ole).is_none_or(|(_, now)| now != name) {
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The same as web/share.js does.
    fn open(m: &[u8]) -> Vec<i16> {
        let mut s = [0, 3].map(|i| Squeeze { last: i16::from_le_bytes([m[5 + i], m[6 + i]]) as i32, step: m[7 + i] as i32 });
        let mut out = vec![];
        for b in &m[11..] {
            for (i, code) in [b & 15, b >> 4].into_iter().enumerate() {
                let size = STEPS[s[i].step as usize];
                let moved = (size >> 3) + if code & 4 != 0 { size } else { 0 } + if code & 2 != 0 { size >> 1 } else { 0 } + if code & 1 != 0 { size >> 2 } else { 0 };
                s[i].last = (s[i].last + if code & 8 != 0 { -moved } else { moved }).clamp(-32768, 32767);
                s[i].step = (s[i].step + TURN[code as usize & 7]).clamp(0, 88);
                out.push(s[i].last as i16);
            }
        }
        out
    }

    #[test]
    fn sounds_the_same() {
        let wave: Vec<i16> = (0..PIECE * 10).flat_map(|i| [(i as f64 * 0.0576).sin() * 12000.0, (i as f64 * 0.13).sin() * 6000.0]).map(|v| v as i16).collect();
        let mut both = [Squeeze::default(); 2];
        let mut back = vec![];
        for piece in wave.chunks(PIECE * 2) {
            let m = message(&mut both, piece);
            assert_eq!((m.len(), u32::from_le_bytes([m[0], m[1], m[2], m[3]]) as usize), (11 + PIECE, 7 + PIECE));
            back.extend(open(&m)); // each piece stands alone
        }
        assert_eq!(back.len(), wave.len());
        let (mut noise, mut power) = (0f64, 0f64);
        for (a, b) in wave.iter().zip(&back).skip(PIECE) {
            noise += (*a as f64 - *b as f64).powi(2);
            power += (*a as f64).powi(2);
        }
        let db = 10.0 * (power / noise).log10();
        println!("{db:.0} dB");
        assert!(db > 30.0, "{db}");
    }
}
