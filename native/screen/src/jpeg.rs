//! A small baseline JPEG encoder (4:2:0, the standard tables), straight from BGRX memory, one 16x16
//! block at a time, so it needs no buffer of its own beyond the output. Written to be auto-vectorised:
//! SSE2 as built, AVX2 where the processor has it.
use crate::cells::{Rect, View};
use crate::simd::{halve, transpose, Block, Lanes, Sse};

const ZIGZAG: [usize; 64] = [
    0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22,
    15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];
#[rustfmt::skip]
const LUMA: [u8; 64] = [
    16, 11, 10, 16, 24, 40, 51, 61,  12, 12, 14, 19, 26, 58, 60, 55,  14, 13, 16, 24, 40, 57, 69, 56,  14, 17, 22, 29, 51, 87, 80, 62,
    18, 22, 37, 56, 68, 109, 103, 77,  24, 35, 55, 64, 81, 104, 113, 92,  49, 64, 78, 87, 103, 121, 120, 101,  72, 92, 95, 98, 112, 100, 103, 99,
];
#[rustfmt::skip]
const CHROMA: [u8; 64] = [
    17, 18, 24, 47, 99, 99, 99, 99,  18, 21, 26, 66, 99, 99, 99, 99,  24, 26, 56, 99, 99, 99, 99, 99,  47, 66, 99, 99, 99, 99, 99, 99,
    99, 99, 99, 99, 99, 99, 99, 99,  99, 99, 99, 99, 99, 99, 99, 99,  99, 99, 99, 99, 99, 99, 99, 99,  99, 99, 99, 99, 99, 99, 99, 99,
];

// Code counts by length, then symbols: DC luma, AC luma, DC chroma, AC chroma.
const DC_BITS: [[u8; 16]; 2] = [[0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0], [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0]];
const DC_VALUES: [u8; 12] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const AC_BITS: [[u8; 16]; 2] = [[0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d], [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77]];
#[rustfmt::skip]
const AC_VALUES: [[u8; 162]; 2] = [
    [
        0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08,
        0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
        0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
        0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
        0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6,
        0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
        0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
    ],
    [
        0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91,
        0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
        0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
        0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
        0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4,
        0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
        0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
    ],
];

/// (code, length) by symbol.
type Codes = [(u16, u8); 256];

const fn codes(bits: &[u8; 16], values: &[u8]) -> Codes {
    let mut out = [(0u16, 0u8); 256];
    let (mut code, mut k, mut len) = (0u32, 0, 0);
    while len < 16 {
        let mut i = 0;
        while i < bits[len] {
            out[values[k] as usize] = (code as u16, len as u8 + 1);
            code += 1;
            k += 1;
            i += 1;
        }
        code <<= 1;
        len += 1;
    }
    out
}

static DC: [Codes; 2] = [codes(&DC_BITS[0], &DC_VALUES), codes(&DC_BITS[1], &DC_VALUES)];
static AC: [Codes; 2] = [codes(&AC_BITS[0], &AC_VALUES[0]), codes(&AC_BITS[1], &AC_VALUES[1])];

/// The tables for one quality.
pub struct Jpeg {
    pub quality: u8,
    /// As written to the file, natural order.
    q: [[u8; 64]; 2],
    /// What to multiply a transposed, unscaled coefficient by.
    scale: [[f32; 64]; 2],
}

impl Jpeg {
    pub fn new(quality: u8) -> Jpeg {
        let percent = quality.clamp(1, 100) as u32;
        let factor = if percent < 50 { 5000 / percent } else { 200 - percent * 2 };
        const AAN: [f32; 8] = [1.0, 1.387_039_8, 1.306_563, 1.175_875_6, 1.0, 0.785_694_96, 0.541_196_1, 0.275_899_38];
        let mut out = Jpeg { quality, q: [[0; 64]; 2], scale: [[0.0; 64]; 2] };
        for (t, base) in [LUMA, CHROMA].iter().enumerate() {
            for (i, &b) in base.iter().enumerate() {
                let q = ((b as u32 * factor + 50) / 100).clamp(1, 255) as u8;
                out.q[t][i] = q;
                let (row, col) = (i / 8, i % 8);
                out.scale[t][col * 8 + row] = 1.0 / (q as f32 * AAN[row] * AAN[col] * 8.0);
            }
        }
        out
    }

    /// Appends the JPEG of the `r` part of `view` to `out`. `r` must lie inside the picture and not be empty.
    pub fn encode(&self, view: View, r: Rect, out: &mut Vec<u8>) {
        self.header(r.w as u16, r.h as u16, out);
        #[cfg(target_arch = "x86_64")]
        if std::arch::is_x86_feature_detected!("avx2") {
            // Safety: just detected.
            unsafe { self.scan_avx2(view, r, out) };
            return;
        }
        // Safety: SSE2 is part of the base processor.
        unsafe { self.scan::<Sse>(view, r, out) };
    }

    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2")]
    unsafe fn scan_avx2(&self, view: View, r: Rect, out: &mut Vec<u8>) {
        self.scan::<crate::simd::Avx>(view, r, out);
    }

    fn header(&self, w: u16, h: u16, out: &mut Vec<u8>) {
        out.extend_from_slice(&[0xff, 0xd8, 0xff, 0xe0, 0, 16, b'J', b'F', b'I', b'F', 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
        out.extend_from_slice(&[0xff, 0xdb, 0, 132]);
        for (t, q) in self.q.iter().enumerate() {
            out.push(t as u8);
            out.extend(ZIGZAG.iter().map(|&i| q[i]));
        }
        let [h1, h0] = h.to_be_bytes();
        let [w1, w0] = w.to_be_bytes();
        out.extend_from_slice(&[0xff, 0xc0, 0, 17, 8, h1, h0, w1, w0, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
        out.extend_from_slice(&[0xff, 0xc4, 0x01, 0xa2]);
        for t in 0..2 {
            out.push(t as u8);
            out.extend_from_slice(&DC_BITS[t]);
            out.extend_from_slice(&DC_VALUES);
            out.push(0x10 | t as u8);
            out.extend_from_slice(&AC_BITS[t]);
            out.extend_from_slice(&AC_VALUES[t]);
        }
        out.extend_from_slice(&[0xff, 0xda, 0, 12, 3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0]);
    }

    /// Safety: the processor has what `V` needs.
    #[inline(always)]
    unsafe fn scan<V: Lanes>(&self, view: View, r: Rect, out: &mut Vec<u8>) {
        let mut bits = Bits { out, acc: 0, n: 0 };
        let mut dc = [0i32; 3];
        let mut px = [[0u32; 16]; 16];
        let mut half = [[0u32; 8]; 8];
        let mut block: Block = [[0.0; 8]; 8];
        for my in (0..r.h).step_by(16) {
            for mx in (0..r.w).step_by(16) {
                // Past the edge the last pixel and row are repeated.
                let wide = (r.w - mx).min(16);
                for (j, line) in px.iter_mut().enumerate() {
                    let row = view.row(r.x + mx, r.y + (my + j).min(r.h - 1), wide);
                    if wide == 16 {
                        // Safety: both hold 64 bytes.
                        std::ptr::copy_nonoverlapping(row.as_ptr(), line.as_mut_ptr().cast::<u8>(), 64);
                    } else {
                        for (p, b) in line.iter_mut().zip(row.chunks_exact(4)) {
                            *p = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
                        }
                        let last = line[wide - 1];
                        line[wide..].fill(last);
                    }
                }
                for k in 0..4 {
                    for (j, row) in block.iter_mut().enumerate() {
                        let eight = &*(px[k / 2 * 8 + j].as_ptr().add(k % 2 * 8) as *const [u32; 8]);
                        V::convert(eight, [0.299, 0.587, 0.114], -128.0).store(row);
                    }
                    self.block::<V>(&mut block, 0, &mut dc[0], &mut bits);
                }
                for (j, line) in half.iter_mut().enumerate() {
                    halve(&px[j * 2], &px[j * 2 + 1], line);
                }
                for (i, k) in [[-0.168_736, -0.331_264, 0.5], [0.5, -0.418_688, -0.081_312]].into_iter().enumerate() {
                    for (line, row) in half.iter().zip(block.iter_mut()) {
                        V::convert(line, k, 0.0).store(row);
                    }
                    self.block::<V>(&mut block, 1, &mut dc[1 + i], &mut bits);
                }
            }
        }
        bits.finish();
        out.extend_from_slice(&[0xff, 0xd9]);
    }

    #[inline(always)]
    unsafe fn block<V: Lanes>(&self, b: &mut Block, table: usize, last_dc: &mut i32, bits: &mut Bits) {
        dct::<V>(b);
        transpose(b);
        dct::<V>(b);
        // The result lies transposed, which `scale` and the zigzag below allow for.
        let mut q = [[0i32; 8]; 8];
        for i in 0..8 {
            let k = &*(self.scale[table].as_ptr().add(i * 8) as *const [f32; 8]);
            V::load(&b[i]).quantise(k, &mut q[i]);
        }
        let q = q.as_flattened();
        let mut zz = [0i32; 64];
        let mut set = 0u64;
        for k in 0..64 {
            let n = ZIGZAG[k];
            zz[k] = q[(n % 8 * 8 + n / 8) & 63];
            set |= u64::from(zz[k] != 0) << k;
        }
        let first = zz[0].clamp(-1024, 1023);
        let diff = first - *last_dc;
        *last_dc = first;
        bits.value(&DC[table], 0, diff);
        let ac = &AC[table];
        let mut rest = set & !1;
        let mut at = 0;
        while rest != 0 {
            let k = rest.trailing_zeros();
            rest &= rest - 1;
            let mut run = k - at - 1;
            while run > 15 {
                bits.put(ac[0xf0].0 as u32, ac[0xf0].1 as u32);
                run -= 16;
            }
            // Baseline allows ten bits of size here; rounding must never pass that.
            bits.value(ac, run << 4, zz[k as usize].clamp(-1023, 1023));
            at = k;
        }
        if at != 63 {
            bits.put(ac[0].0 as u32, ac[0].1 as u32);
        }
    }
}

/// One pass of the AAN transform down the eight columns at once.
#[inline(always)]
unsafe fn dct<V: Lanes>(b: &mut Block) {
    let [d0, d1, d2, d3, d4, d5, d6, d7] = [V::load(&b[0]), V::load(&b[1]), V::load(&b[2]), V::load(&b[3]), V::load(&b[4]), V::load(&b[5]), V::load(&b[6]), V::load(&b[7])];
    let (t0, t7, t1, t6) = (d0.add(d7), d0.sub(d7), d1.add(d6), d1.sub(d6));
    let (t2, t5, t3, t4) = (d2.add(d5), d2.sub(d5), d3.add(d4), d3.sub(d4));
    let (a, b_, c, d) = (t0.add(t3), t1.add(t2), t1.sub(t2), t0.sub(t3));
    let z1 = c.add(d).times(0.707_106_77);
    let (e, f, g) = (t4.add(t5), t5.add(t6), t6.add(t7));
    let z5 = e.sub(g).times(0.382_683_43);
    let z2 = e.times(0.541_196_1).add(z5);
    let z4 = g.times(1.306_563).add(z5);
    let z3 = f.times(0.707_106_77);
    let (z11, z13) = (t7.add(z3), t7.sub(z3));
    let out = [a.add(b_), z11.add(z4), d.add(z1), z13.sub(z2), a.sub(b_), z13.add(z2), d.sub(z1), z11.sub(z4)];
    for (row, v) in b.iter_mut().zip(out) {
        v.store(row);
    }
}

struct Bits<'a> {
    out: &'a mut Vec<u8>,
    acc: u64,
    n: u32,
}

impl Bits<'_> {
    /// `len` is at most 32.
    #[inline(always)]
    fn put(&mut self, code: u32, len: u32) {
        self.acc = self.acc << len | code as u64;
        self.n += len;
        if self.n >= 32 {
            self.n -= 32;
            let word = (self.acc >> self.n) as u32;
            // A 0xff in the data must be followed by a zero byte.
            if word & 0x8080_8080 & !word.wrapping_add(0x0101_0101) == 0 {
                self.out.extend_from_slice(&word.to_be_bytes());
            } else {
                word.to_be_bytes().into_iter().for_each(|b| self.byte(b));
            }
        }
    }

    fn byte(&mut self, b: u8) {
        self.out.push(b);
        if b == 0xff {
            self.out.push(0);
        }
    }

    /// The symbol for `run` and the size of `v`, then the bits of `v`.
    #[inline(always)]
    fn value(&mut self, table: &Codes, run: u32, v: i32) {
        let size = 32 - v.unsigned_abs().leading_zeros();
        let low = (v + (v >> 31)) as u32 & ((1 << size) - 1);
        let (code, len) = table[(run | size) as usize];
        self.put((code as u32) << size | low, len as u32 + size);
    }

    fn finish(&mut self) {
        let pad = (8 - self.n % 8) % 8;
        self.put((1 << pad) - 1, pad);
        while self.n >= 8 {
            self.n -= 8;
            self.byte((self.acc >> self.n) as u8);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A smooth picture with some hard edges, with unused bytes after every row.
    fn picture(w: usize, h: usize, pitch: usize) -> Vec<u8> {
        let mut data = vec![0xAB; pitch * h];
        for y in 0..h {
            for x in 0..w {
                let edge = if x / 40 % 2 == 0 { 40 } else { 200 };
                data[y * pitch + x * 4..][..4].copy_from_slice(&[(x * 255 / w) as u8, (y * 255 / h) as u8, edge, 0]);
            }
        }
        data
    }

    /// Encodes the piece, decodes it with an independent decoder and returns the mean error per channel.
    fn round_trip(data: &[u8], pitch: usize, r: Rect, quality: u8) -> f64 {
        let mut out = Vec::new();
        Jpeg::new(quality).encode(View { data, pitch }, r, &mut out);
        let mut d = jpeg_decoder::Decoder::new(&out[..]);
        let rgb = d.decode().expect("a valid JPEG");
        let info = d.info().unwrap();
        assert_eq!((info.width as usize, info.height as usize), (r.w, r.h));
        let mut sum = 0u64;
        for y in 0..r.h {
            for x in 0..r.w {
                let s = &data[(r.y + y) * pitch + (r.x + x) * 4..];
                let g = &rgb[(y * r.w + x) * 3..];
                sum += (0..3).map(|c| s[2 - c].abs_diff(g[c]) as u64).sum::<u64>();
            }
        }
        sum as f64 / (r.w * r.h * 3) as f64
    }

    #[test]
    fn decodes_close_to_the_source_at_any_size() {
        let (w, h, pitch) = (330, 70, 330 * 4 + 24);
        let data = picture(w, h, pitch);
        for (x, y, rw, rh) in [(0, 0, w, h), (64, 16, 64, 16), (320, 64, 10, 6), (0, 0, 1, 1), (3, 5, 17, 33), (329, 0, 1, 70)] {
            let r = Rect { x, y, w: rw, h: rh };
            let sharp = round_trip(&data, pitch, r, 68);
            assert!(sharp < 12.0, "{r:?}: {sharp}");
        }
        let full = Rect { x: 0, y: 0, w, h };
        assert!(round_trip(&data, pitch, full, 95) < round_trip(&data, pitch, full, 40));
    }

    #[test]
    fn noise_survives_stuffing_and_long_codes() {
        let mut seed = 1u32;
        let data: Vec<u8> = (0..96 * 64 * 4)
            .map(|_| {
                seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
                if seed >> 31 == 0 { 0 } else { 255 }
            })
            .collect();
        for quality in [1, 40, 68, 100] {
            round_trip(&data, 96 * 4, Rect { x: 0, y: 0, w: 96, h: 64 }, quality);
        }
    }

    /// Processors without AVX2 take the SSE2 path: the same picture must come out.
    #[cfg(target_arch = "x86_64")]
    #[test]
    fn sse2_and_the_detected_path_agree() {
        let data = picture(200, 50, 800);
        let (view, r, jpeg) = (View { data: &data, pitch: 800 }, Rect { x: 0, y: 0, w: 200, h: 50 }, Jpeg::new(68));
        let (mut best, mut sse) = (Vec::new(), Vec::new());
        jpeg.encode(view, r, &mut best);
        jpeg.header(200, 50, &mut sse);
        // Safety: SSE2 is part of the base processor.
        unsafe { jpeg.scan::<Sse>(view, r, &mut sse) };
        assert_eq!(best, sse);
    }

    #[test]
    fn flat_colours_come_back() {
        for colour in [[0, 0, 0, 0], [255, 255, 255, 0], [0, 0, 255, 0], [255, 0, 0, 0], [0, 255, 0, 0]] {
            let data = colour.repeat(32 * 32);
            assert!(round_trip(&data, 128, Rect { x: 0, y: 0, w: 32, h: 32 }, 68) < 2.5, "{colour:?}");
        }
    }

    #[test]
    #[ignore = "timing, run with --release --ignored --nocapture"]
    fn speed() {
        let data = picture(1920, 1080, 7680);
        let (jpeg, mut out) = (Jpeg::new(68), Vec::new());
        let t = std::time::Instant::now();
        for _ in 0..50 {
            out.clear();
            jpeg.encode(View { data: &data, pitch: 7680 }, Rect { x: 0, y: 0, w: 1920, h: 1080 }, &mut out);
        }
        println!("1920x1080: {:?} a picture, {} bytes", t.elapsed() / 50, out.len());
        let mut cells = crate::cells::Cells::new(1);
        cells.size(1920, 1080);
        let t = std::time::Instant::now();
        for _ in 0..200 {
            std::hint::black_box(cells.take(View { data: &data, pitch: 7680 }, None, false));
        }
        println!("hashing a whole screen: {:?}", t.elapsed() / 200);
    }
}
