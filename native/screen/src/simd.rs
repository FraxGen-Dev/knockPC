//! The few vector operations the encoder needs: eight floats at a time, as two SSE2 halves or one AVX2
//! register. Written out because the compiler would not vectorise the scalar form by itself.
//! Every method is `inline(always)` so that it takes on the features of the function using it.

/// An 8 x 8 block, row by row.
pub type Block = [[f32; 8]; 8];

pub trait Lanes: Copy {
    /// Safety for all: the processor has the features of the implementation.
    unsafe fn load(a: &[f32; 8]) -> Self;
    unsafe fn store(self, a: &mut [f32; 8]);
    unsafe fn add(self, o: Self) -> Self;
    unsafe fn sub(self, o: Self) -> Self;
    unsafe fn times(self, k: f32) -> Self;
    /// self * each of `k`, rounded to the nearest whole number.
    unsafe fn quantise(self, k: &[f32; 8], out: &mut [i32; 8]);
    /// `k[0]*r + k[1]*g + k[2]*b + add` of eight BGRX pixels.
    unsafe fn convert(px: &[u32; 8], k: [f32; 3], add: f32) -> Self;
}

#[cfg(target_arch = "x86_64")]
mod x86 {
    use super::Lanes;
    use std::arch::x86_64::*;

    #[derive(Clone, Copy)]
    pub struct Sse(__m128, __m128);

    #[inline(always)]
    unsafe fn convert4(px: *const u32, k: [f32; 3], add: f32) -> __m128 {
        let p = _mm_loadu_si128(px.cast());
        let byte = _mm_set1_epi32(255);
        let r = _mm_cvtepi32_ps(_mm_and_si128(_mm_srli_epi32(p, 16), byte));
        let g = _mm_cvtepi32_ps(_mm_and_si128(_mm_srli_epi32(p, 8), byte));
        let b = _mm_cvtepi32_ps(_mm_and_si128(p, byte));
        let rg = _mm_add_ps(_mm_mul_ps(r, _mm_set1_ps(k[0])), _mm_mul_ps(g, _mm_set1_ps(k[1])));
        _mm_add_ps(rg, _mm_add_ps(_mm_mul_ps(b, _mm_set1_ps(k[2])), _mm_set1_ps(add)))
    }

    impl Lanes for Sse {
        #[inline(always)]
        unsafe fn load(a: &[f32; 8]) -> Self {
            Sse(_mm_loadu_ps(a.as_ptr()), _mm_loadu_ps(a.as_ptr().add(4)))
        }
        #[inline(always)]
        unsafe fn store(self, a: &mut [f32; 8]) {
            _mm_storeu_ps(a.as_mut_ptr(), self.0);
            _mm_storeu_ps(a.as_mut_ptr().add(4), self.1);
        }
        #[inline(always)]
        unsafe fn add(self, o: Self) -> Self {
            Sse(_mm_add_ps(self.0, o.0), _mm_add_ps(self.1, o.1))
        }
        #[inline(always)]
        unsafe fn sub(self, o: Self) -> Self {
            Sse(_mm_sub_ps(self.0, o.0), _mm_sub_ps(self.1, o.1))
        }
        #[inline(always)]
        unsafe fn times(self, k: f32) -> Self {
            let k = _mm_set1_ps(k);
            Sse(_mm_mul_ps(self.0, k), _mm_mul_ps(self.1, k))
        }
        #[inline(always)]
        unsafe fn quantise(self, k: &[f32; 8], out: &mut [i32; 8]) {
            let o = out.as_mut_ptr();
            _mm_storeu_si128(o.cast(), _mm_cvtps_epi32(_mm_mul_ps(self.0, _mm_loadu_ps(k.as_ptr()))));
            _mm_storeu_si128(o.add(4).cast(), _mm_cvtps_epi32(_mm_mul_ps(self.1, _mm_loadu_ps(k.as_ptr().add(4)))));
        }
        #[inline(always)]
        unsafe fn convert(px: &[u32; 8], k: [f32; 3], add: f32) -> Self {
            Sse(convert4(px.as_ptr(), k, add), convert4(px.as_ptr().add(4), k, add))
        }
    }

    #[derive(Clone, Copy)]
    pub struct Avx(__m256);

    impl Lanes for Avx {
        #[inline(always)]
        unsafe fn load(a: &[f32; 8]) -> Self {
            Avx(_mm256_loadu_ps(a.as_ptr()))
        }
        #[inline(always)]
        unsafe fn store(self, a: &mut [f32; 8]) {
            _mm256_storeu_ps(a.as_mut_ptr(), self.0)
        }
        #[inline(always)]
        unsafe fn add(self, o: Self) -> Self {
            Avx(_mm256_add_ps(self.0, o.0))
        }
        #[inline(always)]
        unsafe fn sub(self, o: Self) -> Self {
            Avx(_mm256_sub_ps(self.0, o.0))
        }
        #[inline(always)]
        unsafe fn times(self, k: f32) -> Self {
            Avx(_mm256_mul_ps(self.0, _mm256_set1_ps(k)))
        }
        #[inline(always)]
        unsafe fn quantise(self, k: &[f32; 8], out: &mut [i32; 8]) {
            _mm256_storeu_si256(out.as_mut_ptr().cast(), _mm256_cvtps_epi32(_mm256_mul_ps(self.0, _mm256_loadu_ps(k.as_ptr()))))
        }
        #[inline(always)]
        unsafe fn convert(px: &[u32; 8], k: [f32; 3], add: f32) -> Self {
            let p = _mm256_loadu_si256(px.as_ptr().cast());
            let byte = _mm256_set1_epi32(255);
            let r = _mm256_cvtepi32_ps(_mm256_and_si256(_mm256_srli_epi32(p, 16), byte));
            let g = _mm256_cvtepi32_ps(_mm256_and_si256(_mm256_srli_epi32(p, 8), byte));
            let b = _mm256_cvtepi32_ps(_mm256_and_si256(p, byte));
            let rg = _mm256_add_ps(_mm256_mul_ps(r, _mm256_set1_ps(k[0])), _mm256_mul_ps(g, _mm256_set1_ps(k[1])));
            Avx(_mm256_add_ps(rg, _mm256_add_ps(_mm256_mul_ps(b, _mm256_set1_ps(k[2])), _mm256_set1_ps(add))))
        }
    }

    #[inline(always)]
    pub fn transpose(b: &mut super::Block) {
        // Safety: SSE2 is part of the base processor; all offsets lie inside the block.
        unsafe {
            let p = b.as_mut_ptr().cast::<f32>();
            let mut out = [[0f32; 8]; 8];
            let o = out.as_mut_ptr().cast::<f32>();
            for y in [0, 4] {
                for x in [0, 4] {
                    let mut r0 = _mm_loadu_ps(p.add(y * 8 + x));
                    let mut r1 = _mm_loadu_ps(p.add((y + 1) * 8 + x));
                    let mut r2 = _mm_loadu_ps(p.add((y + 2) * 8 + x));
                    let mut r3 = _mm_loadu_ps(p.add((y + 3) * 8 + x));
                    _MM_TRANSPOSE4_PS(&mut r0, &mut r1, &mut r2, &mut r3);
                    for (i, r) in [r0, r1, r2, r3].into_iter().enumerate() {
                        _mm_storeu_ps(o.add((x + i) * 8 + y), r);
                    }
                }
            }
            *b = out;
        }
    }

    /// Halves two rows of sixteen pixels into eight, each the rounded average of four.
    #[inline(always)]
    pub fn halve(a: &[u32; 16], b: &[u32; 16], out: &mut [u32; 8]) {
        // Safety: SSE2 is part of the base processor; all offsets lie inside the arrays.
        unsafe {
            for i in 0..2 {
                let row = |p: &[u32; 16], at: usize| _mm_loadu_si128(p.as_ptr().add(at).cast());
                let left = _mm_castsi128_ps(_mm_avg_epu8(row(a, i * 8), row(b, i * 8)));
                let right = _mm_castsi128_ps(_mm_avg_epu8(row(a, i * 8 + 4), row(b, i * 8 + 4)));
                let even = _mm_castps_si128(_mm_shuffle_ps(left, right, 0x88));
                let odd = _mm_castps_si128(_mm_shuffle_ps(left, right, 0xDD));
                _mm_storeu_si128(out.as_mut_ptr().add(i * 4).cast(), _mm_avg_epu8(even, odd));
            }
        }
    }
}
#[cfg(target_arch = "x86_64")]
pub use x86::{halve, transpose, Avx, Sse};

/// Other processors: plain arithmetic.
#[cfg(not(target_arch = "x86_64"))]
mod plain {
    use super::Lanes;

    #[derive(Clone, Copy)]
    pub struct Sse([f32; 8]);

    impl Lanes for Sse {
        unsafe fn load(a: &[f32; 8]) -> Self {
            Sse(*a)
        }
        unsafe fn store(self, a: &mut [f32; 8]) {
            *a = self.0
        }
        unsafe fn add(self, o: Self) -> Self {
            Sse(std::array::from_fn(|i| self.0[i] + o.0[i]))
        }
        unsafe fn sub(self, o: Self) -> Self {
            Sse(std::array::from_fn(|i| self.0[i] - o.0[i]))
        }
        unsafe fn times(self, k: f32) -> Self {
            Sse(std::array::from_fn(|i| self.0[i] * k))
        }
        unsafe fn quantise(self, k: &[f32; 8], out: &mut [i32; 8]) {
            *out = std::array::from_fn(|i| (self.0[i] * k[i]).round_ties_even() as i32)
        }
        unsafe fn convert(px: &[u32; 8], k: [f32; 3], add: f32) -> Self {
            Sse(std::array::from_fn(|i| {
                let p = px[i];
                k[0] * (p >> 16 & 255) as f32 + k[1] * (p >> 8 & 255) as f32 + k[2] * (p & 255) as f32 + add
            }))
        }
    }

    pub fn transpose(b: &mut super::Block) {
        *b = std::array::from_fn(|i| std::array::from_fn(|j| b[j][i]));
    }

    pub fn halve(a: &[u32; 16], b: &[u32; 16], out: &mut [u32; 8]) {
        for (i, o) in out.iter_mut().enumerate() {
            let four = [a[i * 2], a[i * 2 + 1], b[i * 2], b[i * 2 + 1]];
            *o = u32::from_le_bytes(std::array::from_fn(|c| ((four.iter().map(|p| p.to_le_bytes()[c] as u32).sum::<u32>() + 2) / 4) as u8));
        }
    }
}
#[cfg(not(target_arch = "x86_64"))]
pub use plain::{halve, transpose, Sse};
