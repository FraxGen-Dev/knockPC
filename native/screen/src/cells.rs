//! Which parts of the screen differ from what the viewer has, told by one 64-bit hash for each cell
//! instead of a second copy of the screen.

/// Cells are whole JPEG blocks (16 x 16 with colour at half size), so pieces join without seams.
pub const CW: usize = 64;
pub const CH: usize = 16;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Rect {
    pub x: usize,
    pub y: usize,
    pub w: usize,
    pub h: usize,
}

impl Rect {
    fn right(&self) -> usize {
        self.x + self.w
    }
    fn bottom(&self) -> usize {
        self.y + self.h
    }
    pub fn area(&self) -> usize {
        self.w * self.h
    }
}

/// A 32-bit BGRX picture in memory, rows `pitch` bytes apart.
#[derive(Clone, Copy)]
pub struct View<'a> {
    pub data: &'a [u8],
    pub pitch: usize,
}

impl<'a> View<'a> {
    #[inline(always)]
    pub fn row(&self, x: usize, y: usize, w: usize) -> &'a [u8] {
        let at = y * self.pitch + x * 4;
        &self.data[at..at + w * 4]
    }
}

const K: u64 = 0x9E37_79B9_7F4A_7C15;

/// Each step can be undone for a fixed input word, so a change to any single word always changes the result.
#[inline(always)]
fn step(h: u64, v: u64) -> u64 {
    (h ^ v).wrapping_mul(K).rotate_left(29)
}

fn hash(view: View, r: Rect, seed: u64) -> u64 {
    let mut h = [seed ^ 1, seed.rotate_left(17) ^ 2, seed.rotate_left(34) ^ 3, seed.rotate_left(51) ^ 4];
    let word = |b: &[u8]| u64::from_le_bytes(b.try_into().unwrap_or_default());
    for y in r.y..r.bottom() {
        let mut chunks = view.row(r.x, y, r.w).chunks_exact(32);
        for c in &mut chunks {
            for i in 0..4 {
                h[i] = step(h[i], word(&c[i * 8..i * 8 + 8]));
            }
        }
        for (i, px) in chunks.remainder().chunks(4).enumerate() {
            let mut b = [0u8; 4];
            b[..px.len()].copy_from_slice(px);
            h[i % 4] = step(h[i % 4], u32::from_le_bytes(b) as u64 | (i as u64) << 32);
        }
    }
    let mut out = h[0];
    for v in &h[1..] {
        out = step(out, *v);
    }
    out ^ out >> 32
}

#[derive(Default)]
pub struct Cells {
    pub w: usize,
    pub h: usize,
    cols: usize,
    rows: usize,
    seed: u64,
    seen: Vec<u64>,
    look: Vec<bool>,
    differs: Vec<bool>,
    rough: Vec<bool>,
    pub any_rough: bool,
}

impl Cells {
    pub fn new(seed: u64) -> Cells {
        Cells { seed, ..Cells::default() }
    }

    pub fn size(&mut self, w: usize, h: usize) {
        if w == self.w && h == self.h {
            return;
        }
        (self.w, self.h) = (w, h);
        (self.cols, self.rows) = (w.div_ceil(CW), h.div_ceil(CH));
        let n = self.cols * self.rows;
        self.seen = vec![0; n];
        self.look = vec![false; n];
        self.differs = vec![false; n];
        self.rough = vec![false; n];
        self.any_rough = false;
    }

    /// Takes in the screen, looking only inside `hints` (None: everywhere), and says which pieces are out of date.
    pub fn take(&mut self, now: View, hints: Option<&[Rect]>, everything: bool) -> Vec<Rect> {
        let all = everything || hints.is_none();
        self.look.fill(all);
        self.differs.fill(false);
        if !all {
            for r in hints.unwrap_or_default() {
                if r.w == 0 || r.h == 0 {
                    continue;
                }
                for y in r.y / CH..=((r.bottom() - 1) / CH).min(self.rows - 1) {
                    for x in r.x / CW..=((r.right() - 1) / CW).min(self.cols - 1) {
                        self.look[y * self.cols + x] = true;
                    }
                }
            }
        }
        let mut count = 0;
        for cy in 0..self.rows {
            for cx in 0..self.cols {
                let cell = cy * self.cols + cx;
                if !self.look[cell] {
                    continue;
                }
                let (x, y) = (cx * CW, cy * CH);
                let r = Rect { x, y, w: CW.min(self.w - x), h: CH.min(self.h - y) };
                let h = hash(now, r, self.seed);
                if everything || h != self.seen[cell] {
                    self.seen[cell] = h;
                    self.differs[cell] = true;
                    count += 1;
                }
            }
        }
        if count == 0 {
            Vec::new()
        } else if count * 10 > self.differs.len() * 6 {
            vec![Rect { x: 0, y: 0, w: self.w, h: self.h }]
        } else {
            self.join(&self.differs)
        }
    }

    /// The pieces last sent roughly.
    pub fn blurred(&self) -> Vec<Rect> {
        self.join(&self.rough)
    }

    /// Remembers what went out roughly, to send it again sharp once things are still.
    pub fn sent(&mut self, parts: &[Rect], rough: bool) {
        for p in parts {
            for y in p.y / CH..=(p.bottom() - 1) / CH {
                for x in p.x / CW..=(p.right() - 1) / CW {
                    self.rough[y * self.cols + x] = rough;
                }
            }
        }
        self.any_rough = self.rough.contains(&true);
    }

    // Runs of marked cells, bridging a gap of one cell, joined downwards while they line up.
    fn join(&self, marked: &[bool]) -> Vec<Rect> {
        let mut list: Vec<Rect> = Vec::new();
        for cy in 0..self.rows {
            let row = &marked[cy * self.cols..(cy + 1) * self.cols];
            let mut cx = 0;
            while cx < self.cols {
                if !row[cx] {
                    cx += 1;
                    continue;
                }
                let mut end = cx + 1;
                while end < self.cols && (row[end] || end + 1 < self.cols && row[end + 1]) {
                    end += 1;
                }
                let (left, top) = (cx * CW, cy * CH);
                let (right, bottom) = (self.w.min(end * CW), self.h.min(top + CH));
                match list.iter_mut().rev().find(|r| r.x == left && r.right() == right && r.bottom() == top) {
                    Some(above) => above.h = bottom - above.y,
                    None => list.push(Rect { x: left, y: top, w: right - left, h: bottom - top }),
                }
                cx = end;
            }
        }
        // Every piece carries about 600 bytes of JPEG tables: many small ones cost more than one around them.
        if list.len() > 24 {
            let x = list.iter().map(|r| r.x).min().unwrap_or(0);
            let y = list.iter().map(|r| r.y).min().unwrap_or(0);
            let right = list.iter().map(Rect::right).max().unwrap_or(0);
            let bottom = list.iter().map(Rect::bottom).max().unwrap_or(0);
            list = vec![Rect { x, y, w: right - x, h: bottom - y }];
        }
        list
    }
}

/// Large pieces are cut into strips, so that they can be packed side by side.
pub fn strips(parts: &[Rect], cores: usize) -> Vec<Rect> {
    let mut out = Vec::new();
    for p in parts {
        let n = (p.area() / 250_000).min(cores.min(4)).max(1);
        let each = (p.h / n).div_ceil(CH).max(1) * CH;
        for y in (p.y..p.bottom()).step_by(each) {
            out.push(Rect { x: p.x, y, w: p.w, h: each.min(p.bottom() - y) });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn picture(w: usize, h: usize, pitch: usize) -> Vec<u8> {
        (0..pitch * h).map(|i| (i * 7 + i / pitch + w) as u8).collect()
    }

    #[test]
    fn only_changes_are_reported() {
        let (w, h, pitch) = (200, 40, 816);
        let mut data = picture(w, h, pitch);
        let mut c = Cells::new(5);
        c.size(w, h);
        fn v(data: &[u8]) -> View<'_> {
            View { data, pitch: 816 }
        }
        assert_eq!(c.take(v(&data), None, true), [Rect { x: 0, y: 0, w, h }]);
        assert!(c.take(v(&data), None, false).is_empty());
        // The padding after a row is not part of the picture.
        data[w * 4 + 3] ^= 1;
        assert!(c.take(v(&data), None, false).is_empty());
        // Last pixel of the narrow, short corner cell.
        data[(h - 1) * pitch + (w - 1) * 4] ^= 1;
        assert_eq!(c.take(v(&data), None, false), [Rect { x: 192, y: 32, w: 8, h: 8 }]);
    }

    #[test]
    fn hints_limit_the_search() {
        let (w, h, pitch) = (256, 32, 1024);
        let mut data = picture(w, h, pitch);
        let mut c = Cells::new(0);
        c.size(w, h);
        c.take(View { data: &data, pitch }, None, true);
        data[0] ^= 1;
        data[200 * 4] ^= 1;
        let hint = [Rect { x: 190, y: 0, w: 5, h: 1 }];
        // The change outside the hint is not looked at.
        assert_eq!(c.take(View { data: &data, pitch }, Some(&hint), false), [Rect { x: 192, y: 0, w: 64, h: 16 }]);
    }

    #[test]
    fn every_single_bit_changes_the_hash() {
        let r = Rect { x: 0, y: 0, w: 13, h: 3 };
        let mut data = picture(13, 3, 52);
        let first = hash(View { data: &data, pitch: 52 }, r, 9);
        for bit in 0..data.len() * 8 {
            data[bit / 8] ^= 1 << (bit % 8);
            assert_ne!(hash(View { data: &data, pitch: 52 }, r, 9), first, "bit {bit}");
            data[bit / 8] ^= 1 << (bit % 8);
        }
    }

    fn marked(w: usize, h: usize, cells: &[(usize, usize)]) -> Vec<Rect> {
        let mut c = Cells::new(0);
        c.size(w, h);
        let mut m = vec![false; c.cols * c.rows];
        for &(x, y) in cells {
            m[y * c.cols + x] = true;
        }
        c.join(&m)
    }

    #[test]
    fn cells_join() {
        let r = |x, y, w, h| Rect { x, y, w, h };
        // A gap of one cell is bridged, a gap of two is not.
        assert_eq!(marked(640, 64, &[(0, 0), (2, 0), (5, 0)]), [r(0, 0, 192, 16), r(320, 0, 64, 16)]);
        // Same span in the next row grows downwards; the picture's edge cuts it.
        assert_eq!(marked(100, 30, &[(1, 0), (1, 1)]), [r(64, 0, 36, 30)]);
        let many: Vec<_> = (0..13).flat_map(|i| [(0, i * 2), (3, i * 2)]).collect();
        assert_eq!(marked(640, 640, &many), [r(0, 0, 256, 400)]);
    }

    #[test]
    fn rough_pieces_are_remembered() {
        let mut c = Cells::new(0);
        c.size(640, 64);
        let p = [Rect { x: 64, y: 16, w: 64, h: 16 }];
        c.sent(&p, true);
        assert!(c.any_rough);
        assert_eq!(c.blurred(), p);
        c.sent(&p, false);
        assert!(!c.any_rough);
    }

    #[test]
    fn large_pieces_are_cut_into_whole_cells() {
        let full = [Rect { x: 0, y: 0, w: 1920, h: 1080 }];
        let s = strips(&full, 16);
        assert_eq!(s.iter().map(|r| r.h).collect::<Vec<_>>(), [272, 272, 272, 264]);
        assert_eq!(strips(&full, 1), full);
        assert_eq!(strips(&[Rect { x: 0, y: 0, w: 64, h: 16 }], 8).len(), 1);
    }
}
