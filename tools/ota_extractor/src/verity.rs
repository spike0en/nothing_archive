// SPDX-FileCopyrightText: spike0en
// SPDX-License-Identifier: Apache-2.0

use anyhow::{Context, Result, bail};
use payload_dumper::structs::{Extent, PartitionUpdate};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::fs::{File, OpenOptions};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};

const FEC_RSM: usize = 255;
const FIELD_POLY: u8 = 0x1d; // x^8 + x^4 + x^3 + x^2 + 1 (0x11d low byte)
const DEFAULT_BATCH_ROUNDS: usize = 128;

#[cfg(unix)]
fn read_exact_at(file: &File, mut buf: &mut [u8], mut offset: u64) -> std::io::Result<()> {
    use std::os::unix::fs::FileExt;
    while !buf.is_empty() {
        let n = file.read_at(buf, offset)?;
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "unexpected EOF during read_at",
            ));
        }
        buf = &mut buf[n..];
        offset += n as u64;
    }
    Ok(())
}

#[cfg(unix)]
fn write_all_at(file: &File, mut buf: &[u8], mut offset: u64) -> std::io::Result<()> {
    use std::os::unix::fs::FileExt;
    while !buf.is_empty() {
        let n = file.write_at(buf, offset)?;
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "zero-byte write during write_at",
            ));
        }
        buf = &buf[n..];
        offset += n as u64;
    }
    Ok(())
}

#[cfg(windows)]
fn read_exact_at(file: &File, mut buf: &mut [u8], mut offset: u64) -> std::io::Result<()> {
    use std::os::windows::fs::FileExt;
    while !buf.is_empty() {
        let n = file.seek_read(buf, offset)?;
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "unexpected EOF during seek_read",
            ));
        }
        buf = &mut buf[n..];
        offset += n as u64;
    }
    Ok(())
}

#[cfg(windows)]
fn write_all_at(file: &File, mut buf: &[u8], mut offset: u64) -> std::io::Result<()> {
    use std::os::windows::fs::FileExt;
    while !buf.is_empty() {
        let n = file.seek_write(buf, offset)?;
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "zero-byte write during seek_write",
            ));
        }
        buf = &buf[n..];
        offset += n as u64;
    }
    Ok(())
}

#[derive(Clone, Copy)]
enum HashAlg {
    Sha256,
    Sha1,
}

impl HashAlg {
    fn from_name(name: &str) -> Result<Self> {
        match name {
            "" | "sha1" => Ok(Self::Sha1),
            "sha256" => Ok(Self::Sha256),
            other => bail!("Unsupported hash_tree_algorithm: {other}"),
        }
    }

    fn digest_len(self) -> usize {
        match self {
            Self::Sha256 => 32,
            Self::Sha1 => 20,
        }
    }

    fn hash_salted_block(self, salt: &[u8], block: &[u8], out: &mut [u8]) {
        match self {
            Self::Sha256 => {
                let mut h = Sha256::new();
                h.update(salt);
                h.update(block);
                out[..32].copy_from_slice(&h.finalize());
            }
            Self::Sha1 => {
                let mut h = Sha1::new();
                h.update(salt);
                h.update(block);
                out[..20].copy_from_slice(&h.finalize());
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

fn build_hash_tree_bytes(
    file: &File,
    data_offset: u64,
    data_blocks: u64,
    expected_tree_blocks: u64,
    block_size: usize,
    alg: HashAlg,
    salt: &[u8],
) -> Result<Vec<u8>> {
    let digest_len = alg.digest_len();
    let hash_size = digest_len.next_power_of_two();
    let hashes_per_block = block_size / hash_size;
    if hashes_per_block < 2 || !block_size.is_power_of_two() {
        bail!("Invalid hash tree block_size={block_size} for hash_size={hash_size}");
    }

    let mut leaf = vec![0u8; (data_blocks as usize * hash_size).div_ceil(block_size) * block_size];
    let mut block_buf = vec![0u8; block_size];
    for i in 0..data_blocks as usize {
        read_exact_at(file, &mut block_buf, data_offset + (i * block_size) as u64)
            .with_context(|| format!("Failed reading hash tree data block {i}"))?;
        let slot = &mut leaf[i * hash_size..(i + 1) * hash_size];
        alg.hash_salted_block(salt, &block_buf, slot);
    }

    let mut levels = vec![leaf];
    while levels.last().is_some_and(|lvl| lvl.len() / block_size > 1) {
        let prev = levels.last().expect("non-empty levels");
        let prev_blocks = prev.len() / block_size;
        let mut next = vec![0u8; (prev_blocks * hash_size).div_ceil(block_size) * block_size];
        for (i, chunk) in prev.chunks_exact(block_size).enumerate() {
            let slot = &mut next[i * hash_size..(i + 1) * hash_size];
            alg.hash_salted_block(salt, chunk, slot);
        }
        levels.push(next);
    }

    let expected_bytes = expected_tree_blocks as usize * block_size;
    let total_bytes: usize = levels.iter().map(Vec::len).sum();
    if total_bytes != expected_bytes {
        bail!(
            "Computed hash tree size {} bytes does not match expected {} bytes",
            total_bytes,
            expected_bytes
        );
    }

    let mut tree = Vec::with_capacity(total_bytes);
    for level in levels.into_iter().rev() {
        tree.extend_from_slice(&level);
    }
    Ok(tree)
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

struct RsEncoder {
    roots: usize,
    mul: Vec<[u8; 256]>,
}

impl RsEncoder {
    fn new(roots: usize) -> Result<Self> {
        if !(1..=254).contains(&roots) {
            bail!("Invalid fec_roots={roots}, expected 1..=254");
        }
        let g = generator_poly(roots);
        let mut mul = vec![[0u8; 256]; roots];
        for j in 0..roots {
            let c = g[roots - 1 - j];
            for f in 0..=255u8 {
                mul[j][usize::from(f)] = gf_mul(c, f);
            }
        }
        Ok(Self { roots, mul })
    }

    fn data_len(&self) -> usize {
        FEC_RSM - self.roots
    }

    fn update_batch(&self, states: &mut [u8], syms: &[u8]) {
        let r = self.roots;
        if r == 2 {
            let m0 = &self.mul[0];
            let m1 = &self.mul[1];
            for (i, &s) in syms.iter().enumerate() {
                let f = usize::from(s ^ states[2 * i]);
                states[2 * i] = states[2 * i + 1] ^ m0[f];
                states[2 * i + 1] = m1[f];
            }
            return;
        }
        for (i, &s) in syms.iter().enumerate() {
            let st = &mut states[i * r..(i + 1) * r];
            let f = usize::from(s ^ st[0]);
            for j in 0..r - 1 {
                st[j] = st[j + 1] ^ self.mul[j][f];
            }
            st[r - 1] = self.mul[r - 1][f];
        }
    }
}

fn write_fec(
    path: &Path,
    file: &File,
    data_ext: &Extent,
    fec_ext: &Extent,
    roots: usize,
    block_size: usize,
    workers: usize,
) -> Result<()> {
    let data_blocks = data_ext.num_blocks.unwrap_or(0) as usize;
    let fec_blocks = fec_ext.num_blocks.unwrap_or(0) as usize;
    if data_blocks == 0 || fec_blocks == 0 {
        return Ok(());
    }

    let enc = RsEncoder::new(roots)?;
    let rs_n = enc.data_len();
    let rounds = data_blocks.div_ceil(rs_n);
    if rounds * roots != fec_blocks {
        bail!(
            "FEC extent has {fec_blocks} blocks, expected {} (rounds={rounds}, fec_roots={roots})",
            rounds * roots
        );
    }

    let data_offset = data_ext.start_block.unwrap_or(0) * block_size as u64;
    let fec_offset = fec_ext.start_block.unwrap_or(0) * block_size as u64;
    let batch_rounds = DEFAULT_BATCH_ROUNDS.min(rounds);
    let batches = rounds.div_ceil(batch_rounds);
    let thread_count = workers.max(1).min(batches);
    let next_batch = AtomicUsize::new(0);

    std::thread::scope(|scope| -> Result<()> {
        let mut handles = Vec::with_capacity(thread_count);
        for _ in 0..thread_count {
            handles.push(scope.spawn(|| -> Result<()> {
                let reader = OpenOptions::new().read(true).open(path)?;
                let mut syms = vec![0u8; batch_rounds * block_size];
                let mut states = vec![0u8; batch_rounds * block_size * roots];

                loop {
                    let batch = next_batch.fetch_add(1, Ordering::Relaxed);
                    if batch >= batches {
                        return Ok(());
                    }
                    let r0 = batch * batch_rounds;
                    let width = (rounds - r0).min(batch_rounds);
                    let span = width * block_size;
                    let sym_slice = &mut syms[..span];
                    let state_slice = &mut states[..span * roots];
                    state_slice.fill(0);

                    for j in 0..rs_n {
                        let first_block = j * rounds + r0;
                        let have = if first_block < data_blocks {
                            (data_blocks - first_block).min(width)
                        } else {
                            0
                        };
                        if have > 0 {
                            read_exact_at(
                                &reader,
                                &mut sym_slice[..have * block_size],
                                data_offset + (first_block * block_size) as u64,
                            )?;
                        }
                        if have < width {
                            sym_slice[have * block_size..].fill(0);
                        }
                        enc.update_batch(state_slice, sym_slice);
                    }

                    write_all_at(
                        file,
                        state_slice,
                        fec_offset + (r0 * roots * block_size) as u64,
                    )?;
                }
            }));
        }

        for h in handles {
            h.join().map_err(|_| anyhow::anyhow!("FEC worker thread panicked"))??;
        }
        Ok(())
    })
}

pub fn apply_verity(
    image_path: &Path,
    partition: &PartitionUpdate,
    block_size: u64,
    fec_workers: usize,
) -> Result<()> {
    let tree_ext = partition
        .hash_tree_extent
        .as_ref()
        .filter(|e| e.num_blocks.unwrap_or(0) > 0);
    let fec_ext = partition
        .fec_extent
        .as_ref()
        .filter(|e| e.num_blocks.unwrap_or(0) > 0);

    if tree_ext.is_none() && fec_ext.is_none() {
        return Ok(());
    }

    let part_size = partition
        .new_partition_info
        .as_ref()
        .and_then(|i| i.size)
        .context("Missing partition size for verity")?;
    let bs = usize::try_from(block_size).context("block_size exceeds usize")?;

    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(image_path)
        .with_context(|| format!("Failed to open {} for verity", image_path.display()))?;

    if let Some(tree_ext) = tree_ext {
        let data_ext = partition
            .hash_tree_data_extent
            .as_ref()
            .filter(|e| e.num_blocks.unwrap_or(0) > 0)
            .context("hash_tree_extent is set but hash_tree_data_extent is missing")?;
        if extents_overlap(tree_ext, data_ext) {
            bail!("hash_tree_extent overlaps hash_tree_data_extent");
        }
        for ext in [tree_ext, data_ext] {
            let end = (ext.start_block.unwrap_or(0) + ext.num_blocks.unwrap_or(0)) * block_size;
            if end > part_size {
                bail!("Verity extent exceeds partition size ({end} > {part_size})");
            }
        }

        let alg = HashAlg::from_name(partition.hash_tree_algorithm.as_deref().unwrap_or(""))?;
        let salt = partition.hash_tree_salt.as_deref().unwrap_or(&[]);
        let tree = build_hash_tree_bytes(
            &file,
            data_ext.start_block.unwrap_or(0) * block_size,
            data_ext.num_blocks.unwrap_or(0),
            tree_ext.num_blocks.unwrap_or(0),
            bs,
            alg,
            salt,
        )?;
        write_all_at(&file, &tree, tree_ext.start_block.unwrap_or(0) * block_size)?;
    }

    if let Some(fec_ext) = fec_ext {
        let data_ext = partition
            .fec_data_extent
            .as_ref()
            .filter(|e| e.num_blocks.unwrap_or(0) > 0)
            .context("fec_extent is set but fec_data_extent is missing")?;
        if extents_overlap(fec_ext, data_ext) {
            bail!("fec_extent overlaps fec_data_extent");
        }
        if let Some(tree_ext) = tree_ext
            && extents_overlap(fec_ext, tree_ext)
        {
            bail!("fec_extent overlaps hash_tree_extent");
        }
        for ext in [fec_ext, data_ext] {
            let end = (ext.start_block.unwrap_or(0) + ext.num_blocks.unwrap_or(0)) * block_size;
            if end > part_size {
                bail!("FEC extent exceeds partition size ({end} > {part_size})");
            }
        }

        let roots = usize::try_from(partition.fec_roots.unwrap_or(2))
            .context("fec_roots exceeds usize")?;
        write_fec(image_path, &file, data_ext, fec_ext, roots, bs, fec_workers)?;
    }

    file.sync_data()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rs_generator_matches_two_roots() {
        // g(x) = (x - 1)(x - 2) = x^2 + 3x + 2 in GF(2^8)
        let g = generator_poly(2);
        assert_eq!(g, vec![2, 3, 1]);
    }

    #[test]
    fn rs_parity_matches_known_codeword() {
        let enc = RsEncoder::new(2).unwrap();
        let data = vec![0x41u8; enc.data_len()];
        let mut states = vec![0u8; 2];
        for &b in &data {
            enc.update_batch(&mut states, &[b]);
        }
        // Verify remainder of c(x) = d(x)*x^2 + p(x) divided by g(x) is 0.
        let g = generator_poly(2);
        let mut codeword = data;
        codeword.extend_from_slice(&states);
        for i in 0..enc.data_len() {
            let coef = codeword[i];
            if coef != 0 {
                codeword[i] ^= coef;
                codeword[i + 1] ^= gf_mul(g[1], coef);
                codeword[i + 2] ^= gf_mul(g[0], coef);
            }
        }
        assert_eq!(&codeword[enc.data_len()..], &[0, 0]);
    }

    #[test]
    fn builds_two_level_hash_tree() {
        let tmp = std::env::temp_dir().join(format!(
            "ota_verity_test_{}.img",
            std::process::id(),
        ));
        // 129 blocks of 4096 bytes -> 129*32 = 4128 bytes -> 2 leaf blocks + 1 root block = 3 tree blocks
        let bs = 4096usize;
        let data_blocks = 129u64;
        {
            let f = OpenOptions::new()
                .create(true)
                .truncate(true)
                .read(true)
                .write(true)
                .open(&tmp)
                .unwrap();
            f.set_len(data_blocks * bs as u64).unwrap();
            let block = vec![0xABu8; bs];
            for i in 0..data_blocks {
                write_all_at(&f, &block, i * bs as u64).unwrap();
            }
            let tree = build_hash_tree_bytes(&f, 0, data_blocks, 3, bs, HashAlg::Sha256, b"salt")
                .unwrap();
            assert_eq!(tree.len(), 3 * bs);
            // Root block comes first, followed by 2 leaf blocks.
            let mut h = Sha256::new();
            h.update(b"salt");
            h.update(&tree[bs..2 * bs]);
            assert_eq!(&tree[..32], h.finalize().as_slice());
        }
        let _ = std::fs::remove_file(&tmp);
    }
}
