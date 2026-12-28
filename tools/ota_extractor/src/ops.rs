// SPDX-FileCopyrightText: spike0en
// SPDX-License-Identifier: Apache-2.0

use crate::io_util::{
    ExtentReader, ExtentWriter, PayloadSource, copy_file_span, hex_encode, total_extent_bytes,
};
use crate::proto::{InstallOperation, install_operation};
use anyhow::{Context, Result, anyhow, bail};
use bzip2::read::BzDecoder;
use liblzma::read::XzDecoder;
use ring::digest::{Context as Sha256Ctx, SHA256, digest as ring_digest};
use std::cell::RefCell;
use std::fs::File;
use std::io::{Read, Write};

const SCRATCH_COPY_BYTES: usize = 512 * 1024;
const MAX_DIFF_ALLOC_BYTES: u64 = 512 * 1024 * 1024;
const MAX_RETAINED_DIFF_BUF_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CopySpan {
    pub src_off: u64,
    pub dst_off: u64,
    pub len: u64,
}

pub fn collect_coalesced_source_copies(
    ops: &[InstallOperation],
    block_size: u64,
) -> Result<Vec<CopySpan>> {
    let mut spans: Vec<CopySpan> = Vec::new();
    for op in ops {
        if parse_op_type(op.r#type).ok() != Some(install_operation::Type::SourceCopy) {
            continue;
        }
        let mut s_idx = 0usize;
        let mut s_rem = 0u64;
        let mut s_cur = 0u64;
        let mut d_idx = 0usize;
        let mut d_rem = 0u64;
        let mut d_cur = 0u64;

        loop {
            while s_rem == 0 && s_idx < op.src_extents.len() {
                let ext = op.src_extents[s_idx];
                s_idx += 1;
                let blocks = ext.num_blocks.unwrap_or(0);
                if blocks > 0 {
                    s_cur = ext.start_block.unwrap_or(0).checked_mul(block_size).context("src offset overflow")?;
                    s_rem = blocks.checked_mul(block_size).context("src length overflow")?;
                }
            }
            while d_rem == 0 && d_idx < op.dst_extents.len() {
                let ext = op.dst_extents[d_idx];
                d_idx += 1;
                let blocks = ext.num_blocks.unwrap_or(0);
                if blocks > 0 {
                    d_cur = ext.start_block.unwrap_or(0).checked_mul(block_size).context("dst offset overflow")?;
                    d_rem = blocks.checked_mul(block_size).context("dst length overflow")?;
                }
            }
            if s_rem == 0 || d_rem == 0 {
                break;
            }
            let take = s_rem.min(d_rem);
            spans.push(CopySpan {
                src_off: s_cur,
                dst_off: d_cur,
                len: take,
            });
            s_cur += take;
            s_rem -= take;
            d_cur += take;
            d_rem -= take;
        }
    }

    spans.sort_unstable_by_key(|s| s.dst_off);
    let mut coalesced: Vec<CopySpan> = Vec::with_capacity(spans.len());
    for span in spans {
        if let Some(last) = coalesced.last_mut()
            && last.src_off + last.len == span.src_off
            && last.dst_off + last.len == span.dst_off
        {
            last.len += span.len;
        } else {
            coalesced.push(span);
        }
    }
    Ok(coalesced)
}

pub fn split_source_copies(
    ops: &[InstallOperation],
    block_size: u64,
) -> Result<(u64, Vec<CopySpan>)> {
    let all = collect_coalesced_source_copies(ops, block_size)?;
    let mut identity_bytes = 0u64;
    let mut moved = Vec::new();
    for span in all {
        if span.src_off == span.dst_off {
            identity_bytes = identity_bytes.saturating_add(span.len);
        } else {
            moved.push(span);
        }
    }
    Ok((identity_bytes, moved))
}

pub fn range_overlaps_intervals(written: &[(u64, u64)], start: u64, end: u64) -> bool {
    if start >= end || written.is_empty() {
        return false;
    }
    let idx = written.partition_point(|&(_, w_end)| w_end <= start);
    idx < written.len() && written[idx].0 < end
}

pub fn extents_overlap_intervals(
    written: &[(u64, u64)],
    extents: &[crate::proto::Extent],
    block_size: u64,
) -> bool {
    for ext in extents {
        let blocks = ext.num_blocks.unwrap_or(0);
        if blocks == 0 {
            continue;
        }
        let s = ext.start_block.unwrap_or(0).saturating_mul(block_size);
        let e = s.saturating_add(blocks.saturating_mul(block_size));
        if range_overlaps_intervals(written, s, e) {
            return true;
        }
    }
    false
}

pub fn merge_byte_intervals(mut intervals: Vec<(u64, u64)>) -> Vec<(u64, u64)> {
    intervals.retain(|&(s, e)| s < e);
    intervals.sort_unstable_by_key(|&(s, _)| s);
    let mut merged: Vec<(u64, u64)> = Vec::with_capacity(intervals.len());
    for (s, e) in intervals {
        if let Some(last) = merged.last_mut()
            && s <= last.1
        {
            if e > last.1 {
                last.1 = e;
            }
        } else {
            merged.push((s, e));
        }
    }
    merged
}

pub fn execute_copy_span(
    src: &File,
    dst: &File,
    span: CopySpan,
    scratch: &mut OpScratch,
) -> Result<()> {
    copy_file_span(
        src,
        span.src_off,
        dst,
        span.dst_off,
        span.len,
        &mut scratch.copy_buf,
    )?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn execute_operation_with_snapshot(
    op: &InstallOperation,
    op_idx: usize,
    partition_name: &str,
    payload: &PayloadSource,
    data_offset: u64,
    block_size: u64,
    src_file: Option<&File>,
    src_snapshot: Option<&[u8]>,
    dst_file: &File,
    dst_is_fresh_sparse: bool,
    verify_ops: bool,
    scratch: &mut OpScratch,
) -> Result<()> {
    let Some(snap) = src_snapshot else {
        return execute_operation(
            op,
            op_idx,
            partition_name,
            payload,
            data_offset,
            block_size,
            src_file,
            dst_file,
            dst_is_fresh_sparse,
            verify_ops,
            scratch,
        );
    };

    let op_type = parse_op_type(op.r#type).with_context(|| {
        format!("Partition {partition_name} op #{op_idx}: unrecognized operation enum")
    })?;
    if op.dst_extents.is_empty() {
        return Ok(());
    }
    let data_len = op.data_length.unwrap_or(0);
    let op_data_offset = data_offset
        .checked_add(op.data_offset.unwrap_or(0))
        .context("Operation data_offset overflow")?;
    let patch = payload
        .read_slice(op_data_offset, data_len)
        .with_context(|| format!("Partition {partition_name} op #{op_idx}: payload read"))?;
    let mut writer = ExtentWriter::new(dst_file, &op.dst_extents, block_size)
        .with_context(|| format!("Partition {partition_name} op #{op_idx}: dst extents"))?;

    match op_type {
        install_operation::Type::SourceBsdiff | install_operation::Type::BrotliBsdiff => {
            bsdiff_android::patch_bsdf2(snap, patch.as_ref(), &mut scratch.dst_buf)
                .with_context(|| {
                    format!("Partition {partition_name} op #{op_idx}: bsdf2 patch failed")
                })?;
            writer.write_all(&scratch.dst_buf)?;
        }
        install_operation::Type::Puffdiff => {
            let patched = puffdiff::puffpatch(snap, patch.as_ref()).map_err(|e| {
                anyhow!("Partition {partition_name} op #{op_idx}: puffpatch failed: {e}")
            })?;
            writer.write_all(&patched)?;
        }
        install_operation::Type::Lz4diffBsdiff | install_operation::Type::Lz4diffPuffdiff => {
            let patched = lz4diff::lz4_patch(snap, patch.as_ref()).map_err(|e| {
                anyhow!("Partition {partition_name} op #{op_idx}: lz4_patch failed: {e}")
            })?;
            writer.write_all(&patched)?;
        }
        _ => {
            return execute_operation(
                op,
                op_idx,
                partition_name,
                payload,
                data_offset,
                block_size,
                src_file,
                dst_file,
                dst_is_fresh_sparse,
                verify_ops,
                scratch,
            );
        }
    }
    writer.zero_pad_remaining()?;
    scratch.shrink_diff_bufs();
    Ok(())
}

pub struct OpScratch {
    pub copy_buf: Vec<u8>,
    pub src_buf: Vec<u8>,
    pub dst_buf: Vec<u8>,
}

impl OpScratch {
    pub fn new() -> Self {
        Self {
            copy_buf: vec![0u8; SCRATCH_COPY_BYTES],
            src_buf: Vec::new(),
            dst_buf: Vec::new(),
        }
    }

    fn shrink_diff_bufs(&mut self) {
        if self.src_buf.capacity() > MAX_RETAINED_DIFF_BUF_BYTES {
            self.src_buf.clear();
            self.src_buf.shrink_to(MAX_RETAINED_DIFF_BUF_BYTES);
        }
        if self.dst_buf.capacity() > MAX_RETAINED_DIFF_BUF_BYTES {
            self.dst_buf.clear();
            self.dst_buf.shrink_to(MAX_RETAINED_DIFF_BUF_BYTES);
        }
    }
}

thread_local! {
    static TLS_SCRATCH: RefCell<OpScratch> = RefCell::new(OpScratch::new());
}

pub fn with_tls_scratch<F, R>(f: F) -> R
where
    F: FnOnce(&mut OpScratch) -> R,
{
    TLS_SCRATCH.with(|cell| f(&mut cell.borrow_mut()))
}

pub fn parse_op_type(raw: i32) -> Result<install_operation::Type> {
    install_operation::Type::try_from(raw)
        .map_err(|_| anyhow!("Unknown AOSP InstallOperation::Type({raw})"))
}

pub fn is_supported_op(op_type: install_operation::Type) -> bool {
    matches!(
        op_type,
        install_operation::Type::Replace
            | install_operation::Type::ReplaceBz
            | install_operation::Type::ReplaceXz
            | install_operation::Type::Zstd
            | install_operation::Type::Zero
            | install_operation::Type::Discard
            | install_operation::Type::SourceCopy
            | install_operation::Type::SourceBsdiff
            | install_operation::Type::BrotliBsdiff
            | install_operation::Type::Puffdiff
            | install_operation::Type::Lz4diffBsdiff
            | install_operation::Type::Lz4diffPuffdiff
    )
}

pub fn is_diff_op(op_type: install_operation::Type) -> bool {
    matches!(
        op_type,
        install_operation::Type::SourceCopy
            | install_operation::Type::SourceBsdiff
            | install_operation::Type::BrotliBsdiff
            | install_operation::Type::Puffdiff
            | install_operation::Type::Lz4diffBsdiff
            | install_operation::Type::Lz4diffPuffdiff
    )
}

fn copy_stream<R: Read, W: Write>(
    reader: &mut R,
    writer: &mut W,
    buf: &mut [u8],
) -> Result<u64> {
    let mut total = 0u64;
    loop {
        let n = reader.read(buf)?;
        if n == 0 {
            break;
        }
        writer.write_all(&buf[..n])?;
        total += n as u64;
    }
    Ok(total)
}

fn verify_hash(label: &str, data: &[u8], expected: &[u8]) -> Result<()> {
    let actual = ring_digest(&SHA256, data);
    if actual.as_ref() != expected {
        bail!(
            "{label} SHA-256 mismatch: expected {}, got {}",
            hex_encode(expected),
            hex_encode(actual.as_ref())
        );
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn execute_operation(
    op: &InstallOperation,
    op_idx: usize,
    partition_name: &str,
    payload: &PayloadSource,
    data_offset: u64,
    block_size: u64,
    src_file: Option<&File>,
    dst_file: &File,
    dst_is_fresh_sparse: bool,
    verify_ops: bool,
    scratch: &mut OpScratch,
) -> Result<()> {
    let op_type = parse_op_type(op.r#type).with_context(|| {
        format!("Partition {partition_name} op #{op_idx}: unrecognized operation enum")
    })?;

    if op.dst_extents.is_empty() {
        return Ok(());
    }

    let data_len = op.data_length.unwrap_or(0);
    let op_data_offset = data_offset
        .checked_add(op.data_offset.unwrap_or(0))
        .context("Operation data_offset overflow")?;

    let payload_blob = if data_len > 0 {
        let slice = payload
            .read_slice(op_data_offset, data_len)
            .with_context(|| format!("Partition {partition_name} op #{op_idx}: payload read"))?;
        if verify_ops
            && let Some(expected) = op.data_sha256_hash.as_deref()
            && !expected.is_empty()
        {
            verify_hash("op data", slice.as_ref(), expected).with_context(|| {
                format!("Partition {partition_name} op #{op_idx} ({op_type:?})")
            })?;
        }
        Some(slice)
    } else {
        None
    };

    let mut writer = ExtentWriter::new(dst_file, &op.dst_extents, block_size)
        .with_context(|| format!("Partition {partition_name} op #{op_idx}: dst extents"))?;

    match op_type {
        install_operation::Type::Zero | install_operation::Type::Discard => {
            if !dst_is_fresh_sparse {
                writer.write_zeros()?;
            }
        }
        install_operation::Type::Replace => {
            let data = payload_blob
                .as_deref()
                .context("REPLACE op missing payload data")?;
            writer.write_all(data)?;
            writer.zero_pad_remaining()?;
        }
        install_operation::Type::ReplaceBz => {
            let data = payload_blob
                .as_deref()
                .context("REPLACE_BZ op missing payload data")?;
            let mut decoder = BzDecoder::new(data);
            copy_stream(&mut decoder, &mut writer, &mut scratch.copy_buf)
                .with_context(|| format!("Partition {partition_name} op #{op_idx}: bz2 decode"))?;
            writer.zero_pad_remaining()?;
        }
        install_operation::Type::ReplaceXz => {
            let data = payload_blob
                .as_deref()
                .context("REPLACE_XZ op missing payload data")?;
            let mut decoder = XzDecoder::new(data);
            copy_stream(&mut decoder, &mut writer, &mut scratch.copy_buf)
                .with_context(|| format!("Partition {partition_name} op #{op_idx}: xz decode"))?;
            writer.zero_pad_remaining()?;
        }
        install_operation::Type::Zstd => {
            let data = payload_blob
                .as_deref()
                .context("ZSTD op missing payload data")?;
            let mut decoder = zstd::stream::read::Decoder::new(data).with_context(|| {
                format!("Partition {partition_name} op #{op_idx}: zstd init")
            })?;
            copy_stream(&mut decoder, &mut writer, &mut scratch.copy_buf)
                .with_context(|| format!("Partition {partition_name} op #{op_idx}: zstd decode"))?;
            writer.zero_pad_remaining()?;
        }
        install_operation::Type::SourceCopy => {
            let src = src_file.with_context(|| {
                format!("Partition {partition_name} op #{op_idx}: SOURCE_COPY requires -input_dir")
            })?;
            let mut reader = ExtentReader::new(src, &op.src_extents, block_size)?;
            if verify_ops
                && let Some(expected) = op.src_sha256_hash.as_deref()
                && !expected.is_empty()
            {
                let mut hasher = Sha256Ctx::new(&SHA256);
                loop {
                    let n = reader.read(&mut scratch.copy_buf)?;
                    if n == 0 {
                        break;
                    }
                    hasher.update(&scratch.copy_buf[..n]);
                    writer.write_all(&scratch.copy_buf[..n])?;
                }
                let actual = hasher.finish();
                if actual.as_ref() != expected {
                    bail!(
                        "Partition {partition_name} op #{op_idx} (SourceCopy) src SHA-256 mismatch"
                    );
                }
            } else {
                copy_stream(&mut reader, &mut writer, &mut scratch.copy_buf)?;
            }
            writer.zero_pad_remaining()?;
        }
        install_operation::Type::SourceBsdiff
        | install_operation::Type::BrotliBsdiff
        | install_operation::Type::Puffdiff
        | install_operation::Type::Lz4diffBsdiff
        | install_operation::Type::Lz4diffPuffdiff => {
            let src = src_file.with_context(|| {
                format!("Partition {partition_name} op #{op_idx}: {op_type:?} requires -input_dir")
            })?;
            let patch = payload_blob
                .as_deref()
                .with_context(|| format!("{op_type:?} op missing patch data"))?;

            let src_bytes = total_extent_bytes(&op.src_extents, block_size)?;
            if src_bytes > MAX_DIFF_ALLOC_BYTES {
                bail!(
                    "Partition {partition_name} op #{op_idx}: source extents ({src_bytes} bytes) exceed limit"
                );
            }
            let mut reader = ExtentReader::new(src, &op.src_extents, block_size)?;
            reader.read_all_into(&mut scratch.src_buf)?;

            if verify_ops
                && let Some(expected) = op.src_sha256_hash.as_deref()
                && !expected.is_empty()
            {
                verify_hash("op src", &scratch.src_buf, expected).with_context(|| {
                    format!("Partition {partition_name} op #{op_idx} ({op_type:?})")
                })?;
            }

            match op_type {
                install_operation::Type::SourceBsdiff | install_operation::Type::BrotliBsdiff => {
                    bsdiff_android::patch_bsdf2(&scratch.src_buf, patch, &mut scratch.dst_buf)
                        .with_context(|| {
                            format!("Partition {partition_name} op #{op_idx}: bsdf2 patch failed")
                        })?;
                    writer.write_all(&scratch.dst_buf)?;
                }
                install_operation::Type::Puffdiff => {
                    let patched = puffdiff::puffpatch(&scratch.src_buf, patch).map_err(|e| {
                        anyhow!("Partition {partition_name} op #{op_idx}: puffpatch failed: {e}")
                    })?;
                    writer.write_all(&patched)?;
                }
                install_operation::Type::Lz4diffBsdiff
                | install_operation::Type::Lz4diffPuffdiff => {
                    let patched = lz4diff::lz4_patch(&scratch.src_buf, patch).map_err(|e| {
                        anyhow!("Partition {partition_name} op #{op_idx}: lz4_patch failed: {e}")
                    })?;
                    writer.write_all(&patched)?;
                }
                _ => unreachable!(),
            }
            writer.zero_pad_remaining()?;
            scratch.shrink_diff_bufs();
        }
        other => {
            bail!("Unsupported AOSP operation {other:?} in partition {partition_name} op #{op_idx}")
        }
    }

    Ok(())
}

pub fn has_disjoint_dst_extents(ops: &[InstallOperation]) -> bool {
    let mut intervals: Vec<(u64, u64)> = Vec::new();
    for op in ops {
        for ext in &op.dst_extents {
            let blocks = ext.num_blocks.unwrap_or(0);
            if blocks == 0 {
                continue;
            }
            let start = ext.start_block.unwrap_or(0);
            let Some(end) = start.checked_add(blocks) else {
                return false;
            };
            intervals.push((start, end));
        }
    }
    intervals.sort_unstable_by_key(|&(s, _)| s);
    for pair in intervals.windows(2) {
        if pair[0].1 > pair[1].0 {
            return false;
        }
    }
    true
}
