// SPDX-FileCopyrightText: spike0en
// SPDX-License-Identifier: Apache-2.0

use crate::io_util::{hex_encode, read_exact_at, write_all_at};
use crate::proto::{Extent, PartitionUpdate};
use anyhow::{Context, Result, bail};
use blake2::{Blake2b, Digest};
use blake2::digest::consts::U32;
use rayon::prelude::*;
use ring::digest::{
    Context as RingCtx, SHA1_FOR_LEGACY_USE_ONLY, SHA256, SHA384, SHA512,
};
use std::fs::File;

const FEC_RSM: usize = 255;
const FIELD_POLY: u8 = 0x1d; // x^8 + x^4 + x^3 + x^2 + 1 (0x11d low byte)
const CHUNK_BLOCKS: usize = 1024; // 4 MiB sequential I/O chunks for 4 KiB blocks
const MAX_IN_RAM_FEC_BYTES: usize = 128 * 1024 * 1024;
const FALLBACK_BATCH_ROUNDS: usize = 256;

type Blake2b256 = Blake2b<U32>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HashAlg {
    Sha1,
    Sha256,
    Sha384,
    Sha512,
    Blake2b256,
}

#[derive(Clone)]
enum PreSaltedHasher {
    Ring(RingCtx, usize),
    Blake2b256(Blake2b256),
}

impl HashAlg {
    fn from_name(name: &str) -> Result<Self> {
        match name.trim().to_ascii_lowercase().as_str() {
            "" | "sha1" => Ok(Self::Sha1),
            "sha256" => Ok(Self::Sha256),
            "sha384" => Ok(Self::Sha384),
            "sha512" => Ok(Self::Sha512),
            "blake2b-256" | "blake2b_256" => Ok(Self::Blake2b256),
            other => bail!("Unsupported hash_tree_algorithm: {other}"),
        }
    }

    fn digest_len(self) -> usize {
        match self {
            Self::Sha1 => 20,
            Self::Sha256 | Self::Blake2b256 => 32,
            Self::Sha384 => 48,
            Self::Sha512 => 64,
        }
    }

    fn pre_salted(self, salt: &[u8]) -> PreSaltedHasher {
        match self {
            Self::Sha1 => {
                let mut h = RingCtx::new(&SHA1_FOR_LEGACY_USE_ONLY);
                h.update(salt);
                PreSaltedHasher::Ring(h, 20)
            }
            Self::Sha256 => {
                let mut h = RingCtx::new(&SHA256);
                h.update(salt);
                PreSaltedHasher::Ring(h, 32)
            }
            Self::Sha384 => {
                let mut h = RingCtx::new(&SHA384);
                h.update(salt);
                PreSaltedHasher::Ring(h, 48)
            }
            Self::Sha512 => {
                let mut h = RingCtx::new(&SHA512);
                h.update(salt);
                PreSaltedHasher::Ring(h, 64)
            }
            Self::Blake2b256 => {
                let mut h = Blake2b256::new();
                h.update(salt);
                PreSaltedHasher::Blake2b256(h)
            }
        }
    }
}

impl PreSaltedHasher {
    #[inline]
    fn hash_block(&self, block: &[u8], out: &mut [u8]) {
        match self {
            Self::Ring(base, len) => {
                let mut h = base.clone();
                h.update(block);
                out[..*len].copy_from_slice(h.finish().as_ref());
            }
            Self::Blake2b256(base) => {
                let mut h = base.clone();
                h.update(block);
                out[..32].copy_from_slice(&h.finalize());
            }
        }
    }
}

fn extents_overlap(a: &Extent, b: &Extent) -> bool {
    let a_blocks = a.num_blocks.unwrap_or(0);
    let b_blocks = b.num_blocks.unwrap_or(0);
    if a_blocks == 0 || b_blocks == 0 {
        return false;
    }
    let a_start = a.start_block.unwrap_or(0);
    let b_start = b.start_block.unwrap_or(0);
    a_start < b_start + b_blocks && b_start < a_start + a_blocks
}

fn gf_mul(mut a: u8, mut b: u8) -> u8 {
    let mut p = 0u8;
    while b != 0 {
        if (b & 1) != 0 {
            p ^= a;
        }
        b >>= 1;
        let carry = a & 0x80;
        a <<= 1;
        if carry != 0 {
            a ^= FIELD_POLY;
        }
    }
    p
}

fn generator_poly(roots: usize) -> Vec<u8> {
    let mut g = vec![0u8; roots + 1];
    g[0] = 1;
    let mut root = 1u8;
    for i in 0..roots {
        for k in (1..=i + 1).rev() {
            g[k] = g[k - 1] ^ gf_mul(g[k], root);
        }
        g[0] = gf_mul(g[0], root);
        root = gf_mul(root, 2);
    }
    g
}

struct RsTables {
    roots: usize,
    mul: Vec<[u8; 256]>,
    lo_nib: Vec<[u8; 16]>,
    hi_nib: Vec<[u8; 16]>,
    r2_kernel: Rs2Kernel,
}

#[derive(Clone, Copy)]
enum Rs2Kernel {
    Scalar,
    #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
    Ssse3,
    #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
    Avx2,
    #[cfg(target_arch = "aarch64")]
    Neon,
}

fn detect_r2_kernel(roots: usize) -> Rs2Kernel {
    if roots != 2 {
        return Rs2Kernel::Scalar;
    }

    detect_r2_kernel_for_cpu()
}

#[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
fn detect_r2_kernel_for_cpu() -> Rs2Kernel {
    if is_x86_feature_detected!("avx2") {
        return Rs2Kernel::Avx2;
    }
    if is_x86_feature_detected!("ssse3") {
        return Rs2Kernel::Ssse3;
    }
    Rs2Kernel::Scalar
}

#[cfg(target_arch = "aarch64")]
fn detect_r2_kernel_for_cpu() -> Rs2Kernel {
    Rs2Kernel::Neon
}

#[cfg(not(any(
    target_arch = "x86",
    target_arch = "x86_64",
    target_arch = "aarch64"
)))]
fn detect_r2_kernel_for_cpu() -> Rs2Kernel {
    Rs2Kernel::Scalar
}

impl RsTables {
    fn new(roots: usize) -> Result<Self> {
        if !(1..=254).contains(&roots) {
            bail!("Invalid fec_roots={roots}, expected 1..=254");
        }
        let g = generator_poly(roots);
        let mut mul = vec![[0u8; 256]; roots];
        let mut lo_nib = vec![[0u8; 16]; roots];
        let mut hi_nib = vec![[0u8; 16]; roots];
        for j in 0..roots {
            let c = g[roots - 1 - j];
            for f in 0..=255u8 {
                mul[j][usize::from(f)] = gf_mul(c, f);
            }
            for n in 0..16u8 {
                lo_nib[j][usize::from(n)] = gf_mul(c, n);
                hi_nib[j][usize::from(n)] = gf_mul(c, n << 4);
            }
        }
        Ok(Self {
            roots,
            mul,
            lo_nib,
            hi_nib,
            r2_kernel: detect_r2_kernel(roots),
        })
    }

    #[inline]
    fn data_len(&self) -> usize {
        FEC_RSM - self.roots
    }

    #[inline]
    fn update_planar_r2(&self, p0: &mut [u8], p1: &mut [u8], syms: &[u8]) {
        debug_assert_eq!(self.roots, 2);
        debug_assert_eq!(p0.len(), syms.len());
        debug_assert_eq!(p1.len(), syms.len());

        match self.r2_kernel {
            #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
            Rs2Kernel::Avx2 => {
                // SAFETY: AVX2 support verified via CPUID above.
                unsafe {
                    update_planar_r2_avx2(
                        p0,
                        p1,
                        syms,
                        &self.lo_nib[0],
                        &self.hi_nib[0],
                        &self.lo_nib[1],
                        &self.hi_nib[1],
                        &self.mul[0],
                        &self.mul[1],
                    );
                }
            }
            #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
            Rs2Kernel::Ssse3 => {
                // SAFETY: SSSE3 support verified via CPUID above.
                unsafe {
                    update_planar_r2_ssse3(
                        p0,
                        p1,
                        syms,
                        &self.lo_nib[0],
                        &self.hi_nib[0],
                        &self.lo_nib[1],
                        &self.hi_nib[1],
                        &self.mul[0],
                        &self.mul[1],
                    );
                }
            }
            #[cfg(target_arch = "aarch64")]
            Rs2Kernel::Neon => {
                // SAFETY: NEON (ASIMD) is mandatory on all AArch64 targets.
                unsafe {
                    update_planar_r2_neon(
                        p0,
                        p1,
                        syms,
                        &self.lo_nib[0],
                        &self.hi_nib[0],
                        &self.lo_nib[1],
                        &self.hi_nib[1],
                        &self.mul[0],
                        &self.mul[1],
                    );
                }
            }
            Rs2Kernel::Scalar => {
                update_planar_r2_scalar(p0, p1, syms, &self.mul[0], &self.mul[1]);
            }
        }
    }

    fn update_planar_generic(&self, planes: &mut [Vec<u8>], offset: usize, syms: &[u8]) {
        let len = syms.len();
        let r = self.roots;
        if r == 2 {
            let (left, right) = planes.split_at_mut(1);
            self.update_planar_r2(
                &mut left[0][offset..offset + len],
                &mut right[0][offset..offset + len],
                syms,
            );
            return;
        }
        if r == 1 {
            let m0 = &self.mul[0];
            let p0 = &mut planes[0][offset..offset + len];
            for i in 0..len {
                let f = usize::from(syms[i] ^ p0[i]);
                p0[i] = m0[f];
            }
            return;
        }
        for (i, &s) in syms.iter().enumerate() {
            let idx = offset + i;
            let f = usize::from(s ^ planes[0][idx]);
            for j in 0..r - 1 {
                planes[j][idx] = planes[j + 1][idx] ^ self.mul[j][f];
            }
            planes[r - 1][idx] = self.mul[r - 1][f];
        }
    }

    fn update_planar_zeros(&self, planes: &mut [Vec<u8>], offset: usize, len: usize) {
        let r = self.roots;
        if r == 2 {
            let m0 = &self.mul[0];
            let m1 = &self.mul[1];
            let (left, right) = planes.split_at_mut(1);
            let p0 = &mut left[0][offset..offset + len];
            let p1 = &mut right[0][offset..offset + len];
            for i in 0..len {
                let f = usize::from(p0[i]);
                p0[i] = p1[i] ^ m0[f];
                p1[i] = m1[f];
            }
            return;
        }
        for i in 0..len {
            let idx = offset + i;
            let f = usize::from(planes[0][idx]);
            for j in 0..r - 1 {
                planes[j][idx] = planes[j + 1][idx] ^ self.mul[j][f];
            }
            planes[r - 1][idx] = self.mul[r - 1][f];
        }
    }
}

#[inline]
fn update_planar_r2_scalar(
    p0: &mut [u8],
    p1: &mut [u8],
    syms: &[u8],
    m0: &[u8; 256],
    m1: &[u8; 256],
) {
    for i in 0..syms.len() {
        let f = usize::from(syms[i] ^ p0[i]);
        p0[i] = p1[i] ^ m0[f];
        p1[i] = m1[f];
    }
}

#[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
#[target_feature(enable = "ssse3")]
#[allow(clippy::too_many_arguments)]
unsafe fn update_planar_r2_ssse3(
    p0: &mut [u8],
    p1: &mut [u8],
    syms: &[u8],
    lo0_t: &[u8; 16],
    hi0_t: &[u8; 16],
    lo1_t: &[u8; 16],
    hi1_t: &[u8; 16],
    m0: &[u8; 256],
    m1: &[u8; 256],
) {
    #[cfg(target_arch = "x86")]
    use std::arch::x86::*;
    #[cfg(target_arch = "x86_64")]
    use std::arch::x86_64::*;

    let len = syms.len();
    let chunks = len / 16;
    // SAFETY: Caller verified SSSE3; pointers are in-bounds for 16-byte unaligned ops.
    unsafe {
        let mask = _mm_set1_epi8(0x0f);
        let lo0 = _mm_loadu_si128(lo0_t.as_ptr().cast());
        let hi0 = _mm_loadu_si128(hi0_t.as_ptr().cast());
        let lo1 = _mm_loadu_si128(lo1_t.as_ptr().cast());
        let hi1 = _mm_loadu_si128(hi1_t.as_ptr().cast());

        for c in 0..chunks {
            let off = c * 16;
            let s_v = _mm_loadu_si128(syms.as_ptr().add(off).cast());
            let p0_v = _mm_loadu_si128(p0.as_ptr().add(off).cast());
            let p1_v = _mm_loadu_si128(p1.as_ptr().add(off).cast());

            let f = _mm_xor_si128(s_v, p0_v);
            let f_lo = _mm_and_si128(f, mask);
            let f_hi = _mm_and_si128(_mm_srli_epi16(f, 4), mask);

            let prod0 = _mm_xor_si128(_mm_shuffle_epi8(lo0, f_lo), _mm_shuffle_epi8(hi0, f_hi));
            let prod1 = _mm_xor_si128(_mm_shuffle_epi8(lo1, f_lo), _mm_shuffle_epi8(hi1, f_hi));

            _mm_storeu_si128(p0.as_mut_ptr().add(off).cast(), _mm_xor_si128(p1_v, prod0));
            _mm_storeu_si128(p1.as_mut_ptr().add(off).cast(), prod1);
        }
    }

    let rem = chunks * 16;
    if rem < len {
        update_planar_r2_scalar(&mut p0[rem..], &mut p1[rem..], &syms[rem..], m0, m1);
    }
}

#[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
#[target_feature(enable = "avx2")]
#[allow(clippy::too_many_arguments)]
unsafe fn update_planar_r2_avx2(
    p0: &mut [u8],
    p1: &mut [u8],
    syms: &[u8],
    lo0_t: &[u8; 16],
    hi0_t: &[u8; 16],
    lo1_t: &[u8; 16],
    hi1_t: &[u8; 16],
    m0: &[u8; 256],
    m1: &[u8; 256],
) {
    #[cfg(target_arch = "x86")]
    use std::arch::x86::*;
    #[cfg(target_arch = "x86_64")]
    use std::arch::x86_64::*;

    let len = syms.len();
    let chunks = len / 32;
    // SAFETY: Caller verified AVX2; pointers are in-bounds for 32-byte unaligned ops.
    unsafe {
        let mask = _mm256_set1_epi8(0x0f);
        let lo0 = _mm256_broadcastsi128_si256(_mm_loadu_si128(lo0_t.as_ptr().cast()));
        let hi0 = _mm256_broadcastsi128_si256(_mm_loadu_si128(hi0_t.as_ptr().cast()));
        let lo1 = _mm256_broadcastsi128_si256(_mm_loadu_si128(lo1_t.as_ptr().cast()));
        let hi1 = _mm256_broadcastsi128_si256(_mm_loadu_si128(hi1_t.as_ptr().cast()));

        for c in 0..chunks {
            let off = c * 32;
            let s_v = _mm256_loadu_si256(syms.as_ptr().add(off).cast());
            let p0_v = _mm256_loadu_si256(p0.as_ptr().add(off).cast());
            let p1_v = _mm256_loadu_si256(p1.as_ptr().add(off).cast());

            let f = _mm256_xor_si256(s_v, p0_v);
            let f_lo = _mm256_and_si256(f, mask);
            let f_hi = _mm256_and_si256(_mm256_srli_epi16(f, 4), mask);

            let prod0 = _mm256_xor_si256(
                _mm256_shuffle_epi8(lo0, f_lo),
                _mm256_shuffle_epi8(hi0, f_hi),
            );
            let prod1 = _mm256_xor_si256(
                _mm256_shuffle_epi8(lo1, f_lo),
                _mm256_shuffle_epi8(hi1, f_hi),
            );

            _mm256_storeu_si256(
                p0.as_mut_ptr().add(off).cast(),
                _mm256_xor_si256(p1_v, prod0),
            );
            _mm256_storeu_si256(p1.as_mut_ptr().add(off).cast(), prod1);
        }
    }

    let rem = chunks * 32;
    if rem < len {
        update_planar_r2_scalar(&mut p0[rem..], &mut p1[rem..], &syms[rem..], m0, m1);
    }
}

#[cfg(target_arch = "aarch64")]
#[allow(clippy::too_many_arguments)]
unsafe fn update_planar_r2_neon(
    p0: &mut [u8],
    p1: &mut [u8],
    syms: &[u8],
    lo0_t: &[u8; 16],
    hi0_t: &[u8; 16],
    lo1_t: &[u8; 16],
    hi1_t: &[u8; 16],
    m0: &[u8; 256],
    m1: &[u8; 256],
) {
    use std::arch::aarch64::*;

    let len = syms.len();
    let chunks = len / 16;
    // SAFETY: Caller guarantees AArch64 NEON; pointers are in-bounds for 16-byte loads/stores.
    unsafe {
        let mask = vdupq_n_u8(0x0f);
        let lo0 = vld1q_u8(lo0_t.as_ptr());
        let hi0 = vld1q_u8(hi0_t.as_ptr());
        let lo1 = vld1q_u8(lo1_t.as_ptr());
        let hi1 = vld1q_u8(hi1_t.as_ptr());

        for c in 0..chunks {
            let off = c * 16;
            let s_v = vld1q_u8(syms.as_ptr().add(off));
            let p0_v = vld1q_u8(p0.as_ptr().add(off));
            let p1_v = vld1q_u8(p1.as_ptr().add(off));

            let f = veorq_u8(s_v, p0_v);
            let f_lo = vandq_u8(f, mask);
            let f_hi = vshrq_n_u8::<4>(f);

            let prod0 = veorq_u8(vqtbl1q_u8(lo0, f_lo), vqtbl1q_u8(hi0, f_hi));
            let prod1 = veorq_u8(vqtbl1q_u8(lo1, f_lo), vqtbl1q_u8(hi1, f_hi));

            vst1q_u8(p0.as_mut_ptr().add(off), veorq_u8(p1_v, prod0));
            vst1q_u8(p1.as_mut_ptr().add(off), prod1);
        }
    }

    let rem = chunks * 16;
    if rem < len {
        update_planar_r2_scalar(&mut p0[rem..], &mut p1[rem..], &syms[rem..], m0, m1);
    }
}

/// Accumulates RS(255, 255-r) FEC parity in one sequential pass because stripe `j = block / rounds`
/// advances monotonically while each block updates round `r = b % rounds`.
struct PlanarFecAccumulator {
    tables: RsTables,
    rounds: usize,
    block_size: usize,
    total_data_blocks: usize,
    blocks_fed: usize,
    planes: Vec<Vec<u8>>,
}

impl PlanarFecAccumulator {
    fn new(data_blocks: usize, roots: usize, block_size: usize) -> Result<Self> {
        let tables = RsTables::new(roots)?;
        let rs_n = tables.data_len();
        let rounds = data_blocks.div_ceil(rs_n);
        let plane_len = rounds
            .checked_mul(block_size)
            .context("FEC plane size overflow")?;
        let planes = (0..roots).map(|_| vec![0u8; plane_len]).collect();
        Ok(Self {
            tables,
            rounds,
            block_size,
            total_data_blocks: data_blocks,
            blocks_fed: 0,
            planes,
        })
    }

    fn feed_blocks(&mut self, mut bytes: &[u8]) {
        debug_assert_eq!(bytes.len() % self.block_size, 0);
        let mut remaining_blocks = bytes.len() / self.block_size;
        while remaining_blocks > 0 {
            let r = self.blocks_fed % self.rounds;
            let take = (self.rounds - r).min(remaining_blocks);
            let byte_len = take * self.block_size;
            self.tables
                .update_planar_generic(&mut self.planes, r * self.block_size, &bytes[..byte_len]);
            self.blocks_fed += take;
            remaining_blocks -= take;
            bytes = &bytes[byte_len..];
        }
    }

    fn finish_zero_padding(&mut self) -> Result<()> {
        if self.blocks_fed != self.total_data_blocks {
            bail!(
                "FEC fed {} blocks, expected {}",
                self.blocks_fed,
                self.total_data_blocks
            );
        }
        let padded_total = self.tables.data_len() * self.rounds;
        let mut remaining = padded_total - self.blocks_fed;
        while remaining > 0 {
            let r = self.blocks_fed % self.rounds;
            let take = (self.rounds - r).min(remaining);
            self.tables.update_planar_zeros(
                &mut self.planes,
                r * self.block_size,
                take * self.block_size,
            );
            self.blocks_fed += take;
            remaining -= take;
        }
        Ok(())
    }

    fn write_interleaved(
        &self,
        file: &File,
        fec_offset: u64,
        mut part_hasher: Option<&mut RingCtx>,
    ) -> Result<()> {
        let roots = self.tables.roots;
        let total_syms = self.rounds * self.block_size;
        let out_chunk_syms = (CHUNK_BLOCKS * self.block_size) / roots.max(1);
        let chunk_syms = out_chunk_syms.max(self.block_size);
        let mut out_buf = vec![0u8; chunk_syms * roots];

        let mut sym_off = 0usize;
        let mut write_off = fec_offset;
        while sym_off < total_syms {
            let count = (total_syms - sym_off).min(chunk_syms);
            let slice = &mut out_buf[..count * roots];
            if roots == 2 {
                let p0 = &self.planes[0][sym_off..sym_off + count];
                let p1 = &self.planes[1][sym_off..sym_off + count];
                slice.par_chunks_mut(2).enumerate().for_each(|(i, row)| {
                    row[0] = p0[i];
                    row[1] = p1[i];
                });
            } else {
                slice.par_chunks_mut(roots).enumerate().for_each(|(i, row)| {
                    for (j, value) in row.iter_mut().enumerate() {
                        *value = self.planes[j][sym_off + i];
                    }
                });
            }
            write_all_at(file, slice, write_off)?;
            if let Some(ref mut h) = part_hasher {
                h.update(&*slice);
            }
            sym_off += count;
            write_off += slice.len() as u64;
        }
        Ok(())
    }
}

fn finish_merkle_tree(
    leaf: Vec<u8>,
    expected_tree_blocks: u64,
    block_size: usize,
    hash_size: usize,
    hasher: &PreSaltedHasher,
) -> Result<Vec<u8>> {
    let mut levels = vec![leaf];
    while levels.last().is_some_and(|lvl| lvl.len() / block_size > 1) {
        let prev = levels.last().expect("non-empty levels");
        let prev_blocks = prev.len() / block_size;
        let mut next = vec![0u8; (prev_blocks * hash_size).div_ceil(block_size) * block_size];
        if prev_blocks >= 256 {
            next[..prev_blocks * hash_size]
                .par_chunks_exact_mut(hash_size)
                .enumerate()
                .for_each(|(i, slot)| {
                    let chunk = &prev[i * block_size..(i + 1) * block_size];
                    hasher.hash_block(chunk, slot);
                });
        } else {
            for (i, chunk) in prev.chunks_exact(block_size).enumerate() {
                let slot = &mut next[i * hash_size..(i + 1) * hash_size];
                hasher.hash_block(chunk, slot);
            }
        }
        levels.push(next);
    }

    let expected_bytes = expected_tree_blocks as usize * block_size;
    let total_bytes: usize = levels.iter().map(Vec::len).sum();
    if total_bytes != expected_bytes {
        bail!(
            "Computed hash tree size {total_bytes} bytes does not match expected {expected_bytes} bytes"
        );
    }

    let mut tree = Vec::with_capacity(total_bytes);
    for level in levels.into_iter().rev() {
        tree.extend_from_slice(&level);
    }
    Ok(tree)
}

fn build_hash_tree_standalone(
    file: &File,
    data_offset: u64,
    data_blocks: u64,
    expected_tree_blocks: u64,
    block_size: usize,
    alg: HashAlg,
    salt: &[u8],
) -> Result<Vec<u8>> {
    let hash_size = alg.digest_len().next_power_of_two();
    if block_size / hash_size < 2 || !block_size.is_power_of_two() {
        bail!("Invalid hash tree block_size={block_size} for hash_size={hash_size}");
    }
    let hasher = alg.pre_salted(salt);
    let data_blocks_u = usize::try_from(data_blocks).context("data_blocks exceeds usize")?;
    let mut leaf = vec![0u8; (data_blocks_u * hash_size).div_ceil(block_size) * block_size];
    let mut chunk_buf = vec![0u8; CHUNK_BLOCKS * block_size];

    let mut done_blocks = 0usize;
    while done_blocks < data_blocks_u {
        let count = (data_blocks_u - done_blocks).min(CHUNK_BLOCKS);
        let byte_len = count * block_size;
        let read_buf = &mut chunk_buf[..byte_len];
        read_exact_at(file, read_buf, data_offset + (done_blocks * block_size) as u64)
            .with_context(|| format!("Failed reading hash tree chunk at block {done_blocks}"))?;

        let leaf_slice =
            &mut leaf[done_blocks * hash_size..(done_blocks + count) * hash_size];
        leaf_slice
            .par_chunks_exact_mut(hash_size)
            .enumerate()
            .for_each(|(i, slot)| {
                hasher.hash_block(&read_buf[i * block_size..(i + 1) * block_size], slot);
            });
        done_blocks += count;
    }

    finish_merkle_tree(leaf, expected_tree_blocks, block_size, hash_size, &hasher)
}

fn write_fec_batched_fallback(
    file: &File,
    data_ext: &Extent,
    fec_ext: &Extent,
    roots: usize,
    block_size: usize,
) -> Result<()> {
    let data_blocks = usize::try_from(data_ext.num_blocks.unwrap_or(0))?;
    let fec_blocks = usize::try_from(fec_ext.num_blocks.unwrap_or(0))?;
    if data_blocks == 0 || fec_blocks == 0 {
        return Ok(());
    }
    let tables = RsTables::new(roots)?;
    let rs_n = tables.data_len();
    let rounds = data_blocks.div_ceil(rs_n);
    if rounds * roots != fec_blocks {
        bail!(
            "FEC extent has {fec_blocks} blocks, expected {} (rounds={rounds}, fec_roots={roots})",
            rounds * roots
        );
    }

    let data_offset = data_ext.start_block.unwrap_or(0) * block_size as u64;
    let fec_offset = fec_ext.start_block.unwrap_or(0) * block_size as u64;
    let batch_rounds = FALLBACK_BATCH_ROUNDS.min(rounds);
    let batches = rounds.div_ceil(batch_rounds);

    (0..batches).into_par_iter().try_for_each(|batch| -> Result<()> {
        let r0 = batch * batch_rounds;
        let width = (rounds - r0).min(batch_rounds);
        let span = width * block_size;
        let mut syms = vec![0u8; span];
        let mut planes: Vec<Vec<u8>> = (0..roots).map(|_| vec![0u8; span]).collect();

        for j in 0..rs_n {
            let first_block = j * rounds + r0;
            let have = if first_block < data_blocks {
                (data_blocks - first_block).min(width)
            } else {
                0
            };
            if have > 0 {
                read_exact_at(
                    file,
                    &mut syms[..have * block_size],
                    data_offset + (first_block * block_size) as u64,
                )?;
            }
            if have < width {
                syms[have * block_size..].fill(0);
            }
            tables.update_planar_generic(&mut planes, 0, &syms);
        }

        let mut out = vec![0u8; span * roots];
            out.par_chunks_mut(roots).enumerate().for_each(|(i, row)| {
                for (j, value) in row.iter_mut().enumerate() {
                    *value = planes[j][i];
            }
            });
        write_all_at(file, &out, fec_offset + (r0 * roots * block_size) as u64)?;
        Ok(())
    })
}

pub fn hash_file_sha256(file: &File, max_bytes: Option<u64>) -> Result<[u8; 32]> {
    let mut hasher = RingCtx::new(&SHA256);
    let total = match max_bytes {
        Some(limit) => limit.min(file.metadata()?.len()),
        None => file.metadata()?.len(),
    };
    let mut buf = vec![0u8; CHUNK_BLOCKS * 4096];
    let mut off = 0u64;
    while off < total {
        let take = usize::try_from((total - off).min(buf.len() as u64)).unwrap_or(buf.len());
        read_exact_at(file, &mut buf[..take], off)?;
        hasher.update(&buf[..take]);
        off += take as u64;
    }
    let digest = hasher.finish();
    let mut out = [0u8; 32];
    out.copy_from_slice(digest.as_ref());
    Ok(out)
}

fn stream_range_to_hasher_and_fec(
    file: &File,
    mut off: u64,
    end: u64,
    block_size: usize,
    part_hasher: &mut RingCtx,
    mut fec: Option<(&mut PlanarFecAccumulator, u64, u64)>,
    chunk_buf: &mut [u8],
) -> Result<()> {
    while off < end {
        let take = usize::try_from((end - off).min(chunk_buf.len() as u64))
            .unwrap_or(chunk_buf.len());
        let slice = &mut chunk_buf[..take];
        read_exact_at(file, slice, off)?;
        part_hasher.update(&*slice);
        if let Some((ref mut acc, fec_data_start, fec_data_end)) = fec {
            let ov_start = off.max(fec_data_start);
            let ov_end = (off + take as u64).min(fec_data_end);
            if ov_start < ov_end {
                let rel_s = (ov_start - off) as usize;
                let rel_e = (ov_end - off) as usize;
                debug_assert_eq!((rel_e - rel_s) % block_size, 0);
                acc.feed_blocks(&slice[rel_s..rel_e]);
            }
        }
        off += take as u64;
    }
    Ok(())
}

pub fn finalize_verity_and_hash(
    file: &File,
    partition: &PartitionUpdate,
    block_size: u64,
    sync_data: bool,
) -> Result<[u8; 32]> {
    let bs = usize::try_from(block_size).context("block_size exceeds usize")?;
    let file_len = file.metadata()?.len();
    let part_size = partition
        .new_partition_info
        .as_ref()
        .and_then(|i| i.size)
        .unwrap_or(file_len);

    let tree_ext = partition
        .hash_tree_extent
        .as_ref()
        .filter(|e| e.num_blocks.unwrap_or(0) > 0);
    let fec_ext = partition
        .fec_extent
        .as_ref()
        .filter(|e| e.num_blocks.unwrap_or(0) > 0);

    let digest = if tree_ext.is_none() && fec_ext.is_none() {
        hash_file_sha256(file, Some(part_size))?
    } else {
        let tree_cfg = if let Some(t_ext) = tree_ext {
            let d_ext = partition
                .hash_tree_data_extent
                .as_ref()
                .filter(|e| e.num_blocks.unwrap_or(0) > 0)
                .context("hash_tree_extent is set but hash_tree_data_extent is missing")?;
            if extents_overlap(t_ext, d_ext) {
                bail!("hash_tree_extent overlaps hash_tree_data_extent");
            }
            for ext in [t_ext, d_ext] {
                let end = (ext.start_block.unwrap_or(0) + ext.num_blocks.unwrap_or(0)) * block_size;
                if end > part_size {
                    bail!("Verity extent exceeds partition size ({end} > {part_size})");
                }
            }
            let alg = HashAlg::from_name(partition.hash_tree_algorithm.as_deref().unwrap_or(""))?;
            let salt = partition.hash_tree_salt.as_deref().unwrap_or(&[]);
            Some((t_ext, d_ext, alg, salt))
        } else {
            None
        };

        let fec_cfg = if let Some(f_ext) = fec_ext {
            let d_ext = partition
                .fec_data_extent
                .as_ref()
                .filter(|e| e.num_blocks.unwrap_or(0) > 0)
                .context("fec_extent is set but fec_data_extent is missing")?;
            if extents_overlap(f_ext, d_ext) {
                bail!("fec_extent overlaps fec_data_extent");
            }
            if let Some(t_ext) = tree_ext
                && extents_overlap(f_ext, t_ext)
            {
                bail!("fec_extent overlaps hash_tree_extent");
            }
            for ext in [f_ext, d_ext] {
                let end = (ext.start_block.unwrap_or(0) + ext.num_blocks.unwrap_or(0)) * block_size;
                if end > part_size {
                    bail!("FEC extent exceeds partition size ({end} > {part_size})");
                }
            }
            let roots = usize::try_from(partition.fec_roots.unwrap_or(2))
                .context("fec_roots exceeds usize")?;
            let d_blocks = usize::try_from(d_ext.num_blocks.unwrap_or(0))?;
            let f_blocks = usize::try_from(f_ext.num_blocks.unwrap_or(0))?;
            let rs_n = FEC_RSM
                .checked_sub(roots)
                .filter(|&n| n > 0)
                .with_context(|| format!("Invalid fec_roots={roots}"))?;
            let rounds = d_blocks.div_ceil(rs_n);
            if rounds * roots != f_blocks {
                bail!(
                    "FEC extent has {f_blocks} blocks, expected {} (rounds={rounds}, fec_roots={roots})",
                    rounds * roots
                );
            }
            let in_ram_bytes = rounds.saturating_mul(roots).saturating_mul(bs);
            Some((f_ext, d_ext, roots, rounds, in_ram_bytes))
        } else {
            None
        };

        let can_fuse = match (tree_cfg, fec_cfg) {
            (Some((t_ext, t_data, _, _)), Some((f_ext, f_data, _, _, fec_ram))) => {
                let t_data_end = t_data.start_block.unwrap_or(0) + t_data.num_blocks.unwrap_or(0);
                let t_start = t_ext.start_block.unwrap_or(0);
                let t_end = t_start + t_ext.num_blocks.unwrap_or(0);
                let f_data_end = f_data.start_block.unwrap_or(0) + f_data.num_blocks.unwrap_or(0);
                let f_start = f_ext.start_block.unwrap_or(0);
                fec_ram <= MAX_IN_RAM_FEC_BYTES
                    && t_start >= t_data_end
                    && f_start >= t_end
                    && f_start >= f_data_end
                    && f_data.start_block.unwrap_or(0) <= t_start
            }
            (Some((t_ext, t_data, _, _)), None) => {
                let t_data_end = t_data.start_block.unwrap_or(0) + t_data.num_blocks.unwrap_or(0);
                t_ext.start_block.unwrap_or(0) >= t_data_end
            }
            (None, Some((f_ext, f_data, _, _, fec_ram))) => {
                let f_data_end = f_data.start_block.unwrap_or(0) + f_data.num_blocks.unwrap_or(0);
                fec_ram <= MAX_IN_RAM_FEC_BYTES && f_ext.start_block.unwrap_or(0) >= f_data_end
            }
            (None, None) => unreachable!(),
        };

        if can_fuse {
            run_fused_verity_and_hash(file, part_size, bs, tree_cfg, fec_cfg)?
        } else {
            if let Some((t_ext, t_data, alg, salt)) = tree_cfg {
                let tree = build_hash_tree_standalone(
                    file,
                    t_data.start_block.unwrap_or(0) * block_size,
                    t_data.num_blocks.unwrap_or(0),
                    t_ext.num_blocks.unwrap_or(0),
                    bs,
                    alg,
                    salt,
                )?;
                write_all_at(file, &tree, t_ext.start_block.unwrap_or(0) * block_size)?;
            }
            if let Some((f_ext, f_data, roots, _, _)) = fec_cfg {
                write_fec_batched_fallback(file, f_data, f_ext, roots, bs)?;
            }
            hash_file_sha256(file, Some(part_size))?
        }
    };

    if sync_data {
        file.sync_data()?;
    }

    if let Some(expected_hash) = partition
        .new_partition_info
        .as_ref()
        .and_then(|info| info.hash.as_deref())
        && !expected_hash.is_empty()
        && digest.as_slice() != expected_hash
    {
        bail!(
            "SHA-256 mismatch for {}: expected {}, got {}",
            partition.partition_name,
            hex_encode(expected_hash),
            hex_encode(&digest)
        );
    }

    Ok(digest)
}

#[allow(clippy::type_complexity)]
fn run_fused_verity_and_hash(
    file: &File,
    part_size: u64,
    bs: usize,
    tree_cfg: Option<(&Extent, &Extent, HashAlg, &[u8])>,
    fec_cfg: Option<(&Extent, &Extent, usize, usize, usize)>,
) -> Result<[u8; 32]> {
    let block_size = bs as u64;
    let mut part_hasher = RingCtx::new(&SHA256);
    let mut chunk_buf = vec![0u8; CHUNK_BLOCKS * bs];
    let mut cursor = 0u64;

    let mut fec_acc = if let Some((_, f_data, roots, _, _)) = fec_cfg {
        let d_blocks = usize::try_from(f_data.num_blocks.unwrap_or(0))?;
        Some((
            PlanarFecAccumulator::new(d_blocks, roots, bs)?,
            f_data.start_block.unwrap_or(0) * block_size,
            (f_data.start_block.unwrap_or(0) + f_data.num_blocks.unwrap_or(0)) * block_size,
        ))
    } else {
        None
    };

    if let Some((t_ext, t_data, alg, salt)) = tree_cfg {
        let hash_size = alg.digest_len().next_power_of_two();
        if bs / hash_size < 2 || !bs.is_power_of_two() {
            bail!("Invalid hash tree block_size={bs} for hash_size={hash_size}");
        }
        let pre_hasher = alg.pre_salted(salt);
        let t_data_start = t_data.start_block.unwrap_or(0) * block_size;
        let t_data_blocks = usize::try_from(t_data.num_blocks.unwrap_or(0))?;
        let t_data_end = t_data_start + t_data_blocks as u64 * block_size;
        let t_start = t_ext.start_block.unwrap_or(0) * block_size;
        let t_end = t_start + t_ext.num_blocks.unwrap_or(0) * block_size;

        if cursor < t_data_start {
            stream_range_to_hasher_and_fec(
                file,
                cursor,
                t_data_start,
                bs,
                &mut part_hasher,
                fec_acc.as_mut().map(|(a, s, e)| (a, *s, *e)),
                &mut chunk_buf,
            )?;
            cursor = t_data_start;
        }

        let mut leaf = vec![0u8; (t_data_blocks * hash_size).div_ceil(bs) * bs];
        let mut done_blocks = 0usize;
        while done_blocks < t_data_blocks {
            let count = (t_data_blocks - done_blocks).min(CHUNK_BLOCKS);
            let byte_len = count * bs;
            let read_buf = &mut chunk_buf[..byte_len];
            read_exact_at(file, read_buf, cursor)?;

            let leaf_slice = &mut leaf[done_blocks * hash_size..(done_blocks + count) * hash_size];
            let chunk_ro: &[u8] = read_buf;
            rayon::join(
                || {
                    leaf_slice
                        .par_chunks_exact_mut(hash_size)
                        .enumerate()
                        .for_each(|(i, slot)| {
                            pre_hasher.hash_block(&chunk_ro[i * bs..(i + 1) * bs], slot);
                        });
                },
                || {
                    part_hasher.update(chunk_ro);
                    if let Some((ref mut acc, fec_s, fec_e)) = fec_acc {
                        let ov_s = cursor.max(fec_s);
                        let ov_e = (cursor + byte_len as u64).min(fec_e);
                        if ov_s < ov_e {
                            acc.feed_blocks(
                                &chunk_ro[(ov_s - cursor) as usize..(ov_e - cursor) as usize],
                            );
                        }
                    }
                },
            );

            done_blocks += count;
            cursor += byte_len as u64;
        }
        debug_assert_eq!(cursor, t_data_end);

        if cursor < t_start {
            stream_range_to_hasher_and_fec(
                file,
                cursor,
                t_start,
                bs,
                &mut part_hasher,
                fec_acc.as_mut().map(|(a, s, e)| (a, *s, *e)),
                &mut chunk_buf,
            )?;
        }

        let tree = finish_merkle_tree(
            leaf,
            t_ext.num_blocks.unwrap_or(0),
            bs,
            hash_size,
            &pre_hasher,
        )?;
        write_all_at(file, &tree, t_start)?;
        part_hasher.update(&tree);
        if let Some((ref mut acc, fec_s, fec_e)) = fec_acc {
            let ov_s = t_start.max(fec_s);
            let ov_e = t_end.min(fec_e);
            if ov_s < ov_e {
                acc.feed_blocks(&tree[(ov_s - t_start) as usize..(ov_e - t_start) as usize]);
            }
        }
        cursor = t_end;
    }

    if let Some((f_ext, _, _, _, _)) = fec_cfg {
        let f_start = f_ext.start_block.unwrap_or(0) * block_size;
        let f_end = f_start + f_ext.num_blocks.unwrap_or(0) * block_size;
        let (mut acc, fec_s, fec_e) = fec_acc.take().expect("fec_acc initialized");

        if cursor < f_start {
            stream_range_to_hasher_and_fec(
                file,
                cursor,
                f_start,
                bs,
                &mut part_hasher,
                Some((&mut acc, fec_s, fec_e)),
                &mut chunk_buf,
            )?;
        }

        acc.finish_zero_padding()?;
        acc.write_interleaved(file, f_start, Some(&mut part_hasher))?;
        cursor = f_end;
    }

    if cursor < part_size {
        stream_range_to_hasher_and_fec(
            file,
            cursor,
            part_size,
            bs,
            &mut part_hasher,
            None,
            &mut chunk_buf,
        )?;
    }

    let digest = part_hasher.finish();
    let mut out = [0u8; 32];
    out.copy_from_slice(digest.as_ref());
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proto::PartitionInfo;
    use std::fs::OpenOptions;

    fn scalar_reference_fec(data: &[u8], data_blocks: usize, roots: usize, bs: usize) -> Vec<u8> {
        let tables = RsTables::new(roots).unwrap();
        let rs_n = tables.data_len();
        let rounds = data_blocks.div_ceil(rs_n);
        let mut out = vec![0u8; rounds * roots * bs];
        let mut states = vec![0u8; rounds * bs * roots];

        for j in 0..rs_n {
            for r in 0..rounds {
                let blk = j * rounds + r;
                let src_slice = if blk < data_blocks {
                    &data[blk * bs..(blk + 1) * bs]
                } else {
                    &[]
                };
                for k in 0..bs {
                    let s = if src_slice.is_empty() { 0 } else { src_slice[k] };
                    let idx = (r * bs + k) * roots;
                    let f = usize::from(s ^ states[idx]);
                    for m in 0..roots - 1 {
                        states[idx + m] = states[idx + m + 1] ^ tables.mul[m][f];
                    }
                    states[idx + roots - 1] = tables.mul[roots - 1][f];
                }
            }
        }
        out.copy_from_slice(&states);
        out
    }

    #[test]
    fn rs_generator_matches_two_roots() {
        let g = generator_poly(2);
        assert_eq!(g, vec![2, 3, 1]);
    }

    #[test]
    fn planar_simd_fec_matches_reference_across_roots_and_sizes() {
        let bs = 4096usize;
        for &(data_blocks, roots) in &[(1usize, 2usize), (129, 2), (510, 2), (300, 4), (100, 8)] {
            let data: Vec<u8> = (0..data_blocks * bs)
                .map(|i| ((i * 131 + 17) & 0xff) as u8)
                .collect();
            let expected = scalar_reference_fec(&data, data_blocks, roots, bs);

            let mut acc = PlanarFecAccumulator::new(data_blocks, roots, bs).unwrap();
            let mut off = 0usize;
            for step_blocks in [7usize, 64, 19, 1000] {
                if off >= data_blocks {
                    break;
                }
                let take = step_blocks.min(data_blocks - off);
                acc.feed_blocks(&data[off * bs..(off + take) * bs]);
                off += take;
            }
            if off < data_blocks {
                acc.feed_blocks(&data[off * bs..]);
            }
            acc.finish_zero_padding().unwrap();

            let tmp = std::env::temp_dir().join(format!(
                "ota_fec_cmp_{}_{}_{}.bin",
                std::process::id(),
                data_blocks,
                roots
            ));
            let f = OpenOptions::new()
                .create(true)
                .truncate(true)
                .read(true)
                .write(true)
                .open(&tmp)
                .unwrap();
            acc.write_interleaved(&f, 0, None).unwrap();
            drop(f);
            let actual = std::fs::read(&tmp).unwrap();
            let _ = std::fs::remove_file(&tmp);
            assert_eq!(actual, expected, "mismatch for blocks={data_blocks}, roots={roots}");
        }
    }

    #[test]
    fn fused_verity_builds_hash_tree_fec_and_exact_sha256() {
        let bs = 4096usize;
        let data_blocks = 129u64; // 2 leaf blocks + 1 root block = 3 tree blocks
        let tree_blocks = 3u64;
        let fec_data_blocks = data_blocks + tree_blocks; // 132 blocks -> 1 round * 2 roots = 2 fec blocks
        let fec_blocks = 2u64;
        let footer_blocks = 1u64;
        let total_blocks = fec_data_blocks + fec_blocks + footer_blocks;

        let tmp = std::env::temp_dir().join(format!("ota_verity_fused_{}.img", std::process::id()));
        let f = OpenOptions::new()
            .create(true)
            .truncate(true)
            .read(true)
            .write(true)
            .open(&tmp)
            .unwrap();
        f.set_len(total_blocks * bs as u64).unwrap();

        let data: Vec<u8> = (0..(data_blocks as usize * bs))
            .map(|i| ((i * 73 + 5) & 0xff) as u8)
            .collect();
        write_all_at(&f, &data, 0).unwrap();
        let footer = vec![0xEEu8; bs];
        write_all_at(&f, &footer, (fec_data_blocks + fec_blocks) * bs as u64).unwrap();

        let part = PartitionUpdate {
            partition_name: "system".into(),
            new_partition_info: Some(PartitionInfo {
                size: Some(total_blocks * bs as u64),
                hash: None,
            }),
            hash_tree_data_extent: Some(Extent {
                start_block: Some(0),
                num_blocks: Some(data_blocks),
            }),
            hash_tree_extent: Some(Extent {
                start_block: Some(data_blocks),
                num_blocks: Some(tree_blocks),
            }),
            hash_tree_algorithm: Some("SHA256".into()),
            hash_tree_salt: Some(b"salt".to_vec()),
            fec_data_extent: Some(Extent {
                start_block: Some(0),
                num_blocks: Some(fec_data_blocks),
            }),
            fec_extent: Some(Extent {
                start_block: Some(fec_data_blocks),
                num_blocks: Some(fec_blocks),
            }),
            fec_roots: Some(2),
            ..Default::default()
        };

        let fused_digest = finalize_verity_and_hash(&f, &part, bs as u64, false).unwrap();
        let disk_digest = hash_file_sha256(&f, None).unwrap();
        assert_eq!(fused_digest, disk_digest);

        let full_img = std::fs::read(&tmp).unwrap();
        let expected_fec = scalar_reference_fec(
            &full_img[..(fec_data_blocks as usize * bs)],
            fec_data_blocks as usize,
            2,
            bs,
        );
        let actual_fec =
            &full_img[(fec_data_blocks as usize * bs)..((fec_data_blocks + fec_blocks) as usize * bs)];
        assert_eq!(actual_fec, expected_fec.as_slice());

        drop(f);
        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn hash_alg_supports_case_insensitive_and_blake2b() {
        assert_eq!(HashAlg::from_name("SHA256").unwrap(), HashAlg::Sha256);
        assert_eq!(HashAlg::from_name("sha1").unwrap(), HashAlg::Sha1);
        assert_eq!(HashAlg::from_name("sha384").unwrap(), HashAlg::Sha384);
        assert_eq!(HashAlg::from_name("sha512").unwrap(), HashAlg::Sha512);
        assert_eq!(HashAlg::from_name("blake2b-256").unwrap(), HashAlg::Blake2b256);
    }
}
