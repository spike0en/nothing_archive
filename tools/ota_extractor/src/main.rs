// SPDX-FileCopyrightText: spike0en
// SPDX-License-Identifier: Apache-2.0

mod io_util;
mod ops;
mod pack;
mod proto;
mod verity;
mod zip_payload;

use crate::io_util::{
    ExtentReader, PayloadSource, fadvise_dontneed, hex_encode, read_exact_at, total_extent_bytes,
    write_all_at,
};
use crate::ops::{
    collect_coalesced_source_copies, execute_copy_span, execute_operation,
    execute_operation_with_snapshot, extents_overlap_intervals, has_disjoint_dst_extents,
    is_diff_op, is_supported_op, merge_byte_intervals, parse_op_type, range_overlaps_intervals,
    split_source_copies, with_tls_scratch,
};
use crate::proto::{DeltaArchiveManifest, PartitionUpdate, install_operation};
use crate::verity::{finalize_verity_and_hash, hash_file_sha256};
use anyhow::{Context, Result, bail};
use prost::Message;
use rayon::prelude::*;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const PAYLOAD_MAGIC: &[u8; 4] = b"CrAU";
const ZIP_MAGIC: &[u8; 4] = b"PK\x03\x04";
const SUPPORTED_MAJOR_VERSION: u64 = 2;
const LARGE_PARTITION_BYTES: u64 = 64 * 1024 * 1024;
const MAX_INPLACE_SNAPSHOT_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Debug, PartialEq, Eq)]
struct Config {
    payload: PathBuf,
    output_dir: PathBuf,
    input_dir: Option<PathBuf>,
    threads: usize,
    partitions: Option<HashSet<String>>,
    exclude_partitions: Option<HashSet<String>>,
    prune_input: bool,
    skip_source_hash: bool,
    verify_ops: bool,
    sync_data: bool,
    carry_unlisted: bool,
    hash_out: Option<PathBuf>,
    fallback_bin: Option<PathBuf>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InputKind {
    PayloadBin,
    ZipArchive,
}

fn parse_args<I>(args: I) -> Result<Config>
where
    I: IntoIterator<Item = String>,
{
    let mut payload: Option<PathBuf> = None;
    let mut output_dir: Option<PathBuf> = None;
    let mut input_dir: Option<PathBuf> = None;
    let mut threads: Option<usize> = None;
    let mut partitions: Option<HashSet<String>> = None;
    let mut exclude_partitions: Option<HashSet<String>> = None;
    let mut prune_input = false;
    let mut skip_source_hash = false;
    let mut verify_ops = false;
    let mut sync_data = false;
    let mut carry_unlisted = false;
    let mut hash_out: Option<PathBuf> = None;
    let mut fallback_bin: Option<PathBuf> = std::env::var_os("AOSP_OTA_EXTRACTOR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);

    let mut iter = args.into_iter().skip(1);
    while let Some(flag) = iter.next() {
        match flag.as_str() {
            "-payload" | "--payload" => {
                let val = iter.next().context("Missing value for -payload")?;
                payload = Some(PathBuf::from(val));
            }
            "-output_dir" | "--output_dir" | "-o" => {
                let val = iter.next().context("Missing value for -output_dir")?;
                output_dir = Some(PathBuf::from(val));
            }
            "-input_dir" | "--input_dir" | "-i" => {
                let val = iter.next().context("Missing value for -input_dir")?;
                input_dir = Some(PathBuf::from(val));
            }
            "-threads" | "--threads" | "-t" => {
                let val = iter.next().context("Missing value for -threads")?;
                let parsed: usize = val.parse().context("Invalid integer for -threads")?;
                if parsed == 0 {
                    bail!("-threads must be >= 1");
                }
                threads = Some(parsed);
            }
            "-partitions" | "--partitions" => {
                let val = iter.next().context("Missing value for -partitions")?;
                let set: HashSet<String> = val
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .collect();
                if !set.is_empty() {
                    partitions = Some(set);
                }
            }
            "-exclude_partitions" | "--exclude_partitions" => {
                let val = iter
                    .next()
                    .context("Missing value for -exclude_partitions")?;
                let set: HashSet<String> = val
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .collect();
                if !set.is_empty() {
                    exclude_partitions = Some(set);
                }
            }
            "-prune_input" | "--prune_input" => prune_input = true,
            "-skip_source_hash" | "--skip_source_hash" => skip_source_hash = true,
            "-verify_ops" | "--verify_ops" => verify_ops = true,
            "-sync" | "--sync" => sync_data = true,
            "-carry_unlisted" | "--carry_unlisted" => carry_unlisted = true,
            "-hash_out" | "--hash_out" => {
                let val = iter.next().context("Missing value for -hash_out")?;
                hash_out = Some(PathBuf::from(val));
            }
            "-fallback_bin" | "--fallback_bin" => {
                let val = iter.next().context("Missing value for -fallback_bin")?;
                fallback_bin = Some(PathBuf::from(val));
            }
            "-h" | "--help" => {
                println!(
                    "Usage: ota_extractor -output_dir <DIR> -payload <FILE> [-input_dir <DIR>] [-threads <N>] [-partitions <LIST>] [-exclude_partitions <LIST>] [-prune_input] [-skip_source_hash] [-verify_ops] [-sync] [-carry_unlisted] [-hash_out <FILE>] [-fallback_bin <BIN>]"
                );
                std::process::exit(0);
            }
            other => bail!("Unknown argument: {other}"),
        }
    }

    let default_threads = std::thread::available_parallelism()
        .map(usize::from)
        .unwrap_or(4);

    Ok(Config {
        payload: payload.context("Missing required -payload <FILE>")?,
        output_dir: output_dir.context("Missing required -output_dir <DIR>")?,
        input_dir,
        threads: threads.unwrap_or(default_threads),
        partitions,
        exclude_partitions,
        prune_input,
        skip_source_hash,
        verify_ops,
        sync_data,
        carry_unlisted,
        hash_out,
        fallback_bin,
    })
}

fn detect_input_kind_from_magic(magic: &[u8; 4]) -> Result<InputKind> {
    if magic == PAYLOAD_MAGIC {
        Ok(InputKind::PayloadBin)
    } else if magic == ZIP_MAGIC {
        Ok(InputKind::ZipArchive)
    } else {
        bail!("Unrecognized input header bytes: {:02x?}", magic)
    }
}

fn parse_payload_manifest(
    source: &PayloadSource,
    payload_offset: u64,
) -> Result<(DeltaArchiveManifest, u64)> {
    let mut hdr = [0u8; 24];
    source
        .read_exact_at(&mut hdr, payload_offset)
        .context("Failed to read CrAU payload header")?;
    if &hdr[0..4] != PAYLOAD_MAGIC {
        bail!("Invalid payload magic: {:02x?}", &hdr[0..4]);
    }
    let major_version = u64::from_be_bytes(hdr[4..12].try_into().unwrap());
    if major_version != SUPPORTED_MAJOR_VERSION {
        bail!(
            "Unsupported payload major_version={major_version} (expected {SUPPORTED_MAJOR_VERSION})"
        );
    }
    let manifest_size = u64::from_be_bytes(hdr[12..20].try_into().unwrap());
    let metadata_sig_size = u64::from(u32::from_be_bytes(hdr[20..24].try_into().unwrap()));

    let manifest_offset = payload_offset
        .checked_add(24)
        .context("manifest offset overflow")?;
    let manifest_bytes = source
        .read_slice(manifest_offset, manifest_size)
        .context("Failed to read payload manifest bytes")?;
    let manifest = DeltaArchiveManifest::decode(manifest_bytes.as_ref())
        .context("Failed to decode DeltaArchiveManifest protobuf")?;

    let data_offset = manifest_offset
        .checked_add(manifest_size)
        .and_then(|v| v.checked_add(metadata_sig_size))
        .context("payload data_offset overflow")?;

    Ok((manifest, data_offset))
}

fn summarize_operations(
    partitions: &[PartitionUpdate],
) -> (BTreeMap<String, usize>, BTreeMap<String, Vec<String>>) {
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut unsupported: BTreeMap<String, Vec<String>> = BTreeMap::new();

    for part in partitions {
        for op in &part.operations {
            match parse_op_type(op.r#type) {
                Ok(op_type) => {
                    let name = format!("{op_type:?}");
                    *counts.entry(name.clone()).or_insert(0) += 1;
                    if !is_supported_op(op_type) {
                        let list = unsupported.entry(name).or_default();
                        if !list.contains(&part.partition_name) {
                            list.push(part.partition_name.clone());
                        }
                    }
                }
                Err(_) => {
                    let name = format!("UnknownOp({})", op.r#type);
                    *counts.entry(name.clone()).or_insert(0) += 1;
                    let list = unsupported.entry(name).or_default();
                    if !list.contains(&part.partition_name) {
                        list.push(part.partition_name.clone());
                    }
                }
            }
        }
    }

    (counts, unsupported)
}

fn is_identity_partition(part: &PartitionUpdate) -> bool {
    let (Some(old_info), Some(new_info)) =
        (part.old_partition_info.as_ref(), part.new_partition_info.as_ref())
    else {
        return false;
    };
    let (Some(old_size), Some(new_size)) = (old_info.size, new_info.size) else {
        return false;
    };
    let (Some(old_hash), Some(new_hash)) = (old_info.hash.as_deref(), new_info.hash.as_deref())
    else {
        return false;
    };
    old_size == new_size && !old_hash.is_empty() && old_hash == new_hash
}

fn partition_has_diff_ops(part: &PartitionUpdate) -> bool {
    part.operations
        .iter()
        .filter_map(|op| parse_op_type(op.r#type).ok())
        .any(is_diff_op)
}

fn op_weight(op: &proto::InstallOperation, block_size: u64) -> u64 {
    let data_len = op.data_length.unwrap_or(0);
    let dst_bytes: u64 = op
        .dst_extents
        .iter()
        .map(|e| e.num_blocks.unwrap_or(0).saturating_mul(block_size))
        .sum();
    match parse_op_type(op.r#type) {
        Ok(install_operation::Type::ReplaceXz) => data_len.saturating_mul(16).max(dst_bytes * 4),
        Ok(install_operation::Type::ReplaceBz) => data_len.saturating_mul(12).max(dst_bytes * 3),
        Ok(install_operation::Type::BrotliBsdiff | install_operation::Type::SourceBsdiff) => {
            dst_bytes.saturating_mul(8).max(data_len * 16)
        }
        Ok(
            install_operation::Type::Puffdiff
            | install_operation::Type::Lz4diffBsdiff
            | install_operation::Type::Lz4diffPuffdiff,
        ) => dst_bytes.saturating_mul(10).max(data_len * 16),
        Ok(install_operation::Type::Zstd) => data_len.saturating_mul(4).max(dst_bytes),
        Ok(install_operation::Type::Zero | install_operation::Type::Discard) => 1,
        _ => dst_bytes.max(data_len).max(1),
    }
}

fn run_aosp_fallback(
    fallback_bin: &Path,
    cfg: &Config,
    payload_offset: u64,
    selected: &[PartitionUpdate],
    details: &str,
) -> Result<()> {
    eprintln!(
        "Warning: Unsupported op(s) [{details}]; falling back to AOSP extractor {}",
        fallback_bin.display()
    );
    let mut cmd = Command::new(fallback_bin);
    cmd.arg("-payload")
        .arg(&cfg.payload)
        .arg("-output_dir")
        .arg(&cfg.output_dir);
    if payload_offset > 0 {
        cmd.arg("-payload_offset").arg(payload_offset.to_string());
    }
    if let Some(in_dir) = &cfg.input_dir {
        cmd.arg("-input_dir").arg(in_dir);
    }
    if cfg.partitions.is_some() || cfg.exclude_partitions.is_some() {
        let mut names: Vec<&str> = selected.iter().map(|p| p.partition_name.as_str()).collect();
        names.sort_unstable();
        cmd.arg("-partitions").arg(names.join(","));
    }
    let status = cmd
        .status()
        .with_context(|| format!("Failed to launch fallback binary {}", fallback_bin.display()))?;
    if !status.success() {
        bail!("Fallback AOSP extractor exited with status {status}");
    }

    if let Some(hash_out) = &cfg.hash_out {
        let mut hashes: BTreeMap<String, String> = BTreeMap::new();
        for part in selected {
            let p = cfg.output_dir.join(format!("{}.img", part.partition_name));
            let f = File::open(&p)?;
            let digest = hash_file_sha256(&f, None)?;
            hashes.insert(format!("{}.img", part.partition_name), hex_encode(&digest));
        }
        write_hash_manifest(hash_out, &hashes)?;
    }
    Ok(())
}

fn write_hash_manifest(path: &Path, hashes: &BTreeMap<String, String>) -> Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }
    let mut file = File::create(path)
        .with_context(|| format!("Failed to create hash manifest {}", path.display()))?;
    for (filename, hex) in hashes {
        writeln!(file, "{hex} *./{filename}")?;
    }
    Ok(())
}

struct PendingPartition {
    partition: PartitionUpdate,
    out_path: PathBuf,
    src_path: Option<PathBuf>,
    needs_src: bool,
    new_size: u64,
    has_verity: bool,
    disjoint: bool,
}

struct ExtractResult {
    dst_file: File,
    prune_now: Option<PathBuf>,
    copy_dur: Duration,
    ops_dur: Duration,
}

/// Patches `src_path` in-place when identity `SourceCopy` covers >= 25% of `new_size`.
/// Source ranges overlapping modified blocks are snapshotted to RAM before rename.
fn try_extract_in_place(
    p: &PendingPartition,
    source: &PayloadSource,
    data_offset: u64,
    block_size: u64,
    cfg: &Config,
) -> Result<Option<ExtractResult>> {
    if !cfg.prune_input || !p.needs_src || !p.disjoint || cfg.verify_ops {
        return Ok(None);
    }
    let Some(ref src_path) = p.src_path else {
        return Ok(None);
    };
    if !src_path.exists() {
        return Ok(None);
    }

    let (identity_bytes, moved_spans) =
        split_source_copies(&p.partition.operations, block_size)?;
    if p.new_size == 0 || identity_bytes < p.new_size / 4 {
        return Ok(None);
    }

    let mut written_raw: Vec<(u64, u64)> = Vec::new();
    for span in &moved_spans {
        written_raw.push((span.dst_off, span.dst_off + span.len));
    }
    let mut non_copy_ops: Vec<(usize, u64)> = Vec::new();
    for (op_idx, op) in p.partition.operations.iter().enumerate() {
        let Ok(ty) = parse_op_type(op.r#type) else {
            return Ok(None);
        };
        if ty == install_operation::Type::SourceCopy {
            continue;
        }
        for ext in &op.dst_extents {
            let blocks = ext.num_blocks.unwrap_or(0);
            if blocks > 0 {
                let s = ext.start_block.unwrap_or(0).saturating_mul(block_size);
                written_raw.push((s, s.saturating_add(blocks.saturating_mul(block_size))));
            }
        }
        non_copy_ops.push((op_idx, op_weight(op, block_size)));
    }
    let written = merge_byte_intervals(written_raw);

    let old_size = fs::metadata(src_path)?.len();
    let mut snap_op_indices: Vec<usize> = Vec::new();
    let mut snap_span_indices: Vec<usize> = Vec::new();
    let mut snapshot_bytes = 0u64;

    for &(op_idx, _) in &non_copy_ops {
        let op = &p.partition.operations[op_idx];
        if op.src_extents.is_empty() {
            continue;
        }
        if extents_overlap_intervals(&written, &op.src_extents, block_size) {
            let sz = total_extent_bytes(&op.src_extents, block_size)?;
            snapshot_bytes = snapshot_bytes.saturating_add(sz);
            if snapshot_bytes > MAX_INPLACE_SNAPSHOT_BYTES {
                return Ok(None);
            }
            snap_op_indices.push(op_idx);
        }
    }
    for (idx, span) in moved_spans.iter().enumerate() {
        if range_overlaps_intervals(&written, span.src_off, span.src_off + span.len) {
            snapshot_bytes = snapshot_bytes.saturating_add(span.len);
            if snapshot_bytes > MAX_INPLACE_SNAPSHOT_BYTES {
                return Ok(None);
            }
            snap_span_indices.push(idx);
        }
    }

    let src_ro = File::open(src_path)
        .with_context(|| format!("Failed to open source {}", src_path.display()))?;

    let op_snapshots: HashMap<usize, Vec<u8>> = snap_op_indices
        .par_iter()
        .map(|&op_idx| -> Result<(usize, Vec<u8>)> {
            let op = &p.partition.operations[op_idx];
            let mut reader = ExtentReader::new(&src_ro, &op.src_extents, block_size)?;
            let mut buf = Vec::new();
            reader.read_all_into(&mut buf)?;
            Ok((op_idx, buf))
        })
        .collect::<Result<HashMap<_, _>>>()?;

    let span_snapshots: HashMap<usize, Vec<u8>> = snap_span_indices
        .par_iter()
        .map(|&idx| -> Result<(usize, Vec<u8>)> {
            let span = moved_spans[idx];
            let mut buf = vec![0u8; usize::try_from(span.len)?];
            read_exact_at(&src_ro, &mut buf, span.src_off)?;
            Ok((idx, buf))
        })
        .collect::<Result<HashMap<_, _>>>()?;
    drop(src_ro);

    if fs::rename(src_path, &p.out_path).is_err() {
        return Ok(None);
    }

    let dst_file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(&p.out_path)
        .with_context(|| format!("Failed to open in-place target {}", p.out_path.display()))?;
    if p.new_size > old_size {
        dst_file.set_len(p.new_size)?;
    }

    non_copy_ops.sort_unstable_by(|a, b| b.1.cmp(&a.1));
    let copy_dur;
    let ops_start = Instant::now();

    let (copy_res, ops_res) = rayon::join(
        || -> Result<Duration> {
            let t0 = Instant::now();
            with_tls_scratch(|scratch| -> Result<()> {
                for (idx, span) in moved_spans.iter().enumerate() {
                    if let Some(buf) = span_snapshots.get(&idx) {
                        write_all_at(&dst_file, buf, span.dst_off)?;
                    } else {
                        execute_copy_span(&dst_file, &dst_file, *span, scratch)?;
                    }
                }
                Ok(())
            })?;
            Ok(t0.elapsed())
        },
        || -> Result<()> {
            non_copy_ops
                .par_iter()
                .try_for_each(|&(op_idx, _)| -> Result<()> {
                    let op = &p.partition.operations[op_idx];
                    let snap = op_snapshots.get(&op_idx).map(Vec::as_slice);
                    with_tls_scratch(|scratch| {
                        // In-place file holds prior data; Zero/Discard must write explicit zeros.
                        execute_operation_with_snapshot(
                            op,
                            op_idx,
                            &p.partition.partition_name,
                            source,
                            data_offset,
                            block_size,
                            Some(&dst_file),
                            snap,
                            &dst_file,
                            false,
                            false,
                            scratch,
                        )
                    })
                })
        },
    );
    copy_dur = copy_res?;
    ops_res?;
    let ops_dur = ops_start.elapsed();

    if p.new_size < old_size {
        dst_file.set_len(p.new_size)?;
    }

    Ok(Some(ExtractResult {
        dst_file,
        prune_now: None,
        copy_dur,
        ops_dur,
    }))
}

fn open_and_extract_partition(
    p: &PendingPartition,
    source: &PayloadSource,
    data_offset: u64,
    block_size: u64,
    cfg: &Config,
) -> Result<ExtractResult> {
    if let Some(in_place) = try_extract_in_place(p, source, data_offset, block_size, cfg)? {
        return Ok(in_place);
    }

    let src_file = if p.needs_src {
        let src_path = p.src_path.as_ref().with_context(|| {
            format!(
                "Partition {} has diff ops but -input_dir was not provided",
                p.partition.partition_name
            )
        })?;
        Some(
            File::open(src_path)
                .with_context(|| format!("Failed to open source {}", src_path.display()))?,
        )
    } else {
        None
    };

    let dst_file = OpenOptions::new()
        .create(true)
        .truncate(true)
        .read(true)
        .write(true)
        .open(&p.out_path)
        .with_context(|| format!("Failed to create {}", p.out_path.display()))?;
    if p.new_size > 0 {
        dst_file
            .set_len(p.new_size)
            .with_context(|| format!("Failed to set length for {}", p.out_path.display()))?;
    }

    let mut copy_dur = Duration::ZERO;
    let ops_start = Instant::now();
    if p.disjoint {
        let spans = if !cfg.verify_ops && src_file.is_some() {
            collect_coalesced_source_copies(&p.partition.operations, block_size)?
        } else {
            Vec::new()
        };

        let mut compute_ops: Vec<(usize, u64)> = p
            .partition
            .operations
            .iter()
            .enumerate()
            .filter_map(|(op_idx, op)| {
                let Ok(ty) = parse_op_type(op.r#type) else {
                    return Some((op_idx, 1));
                };
                if matches!(
                    ty,
                    install_operation::Type::Zero | install_operation::Type::Discard
                ) {
                    return None;
                }
                if !cfg.verify_ops && ty == install_operation::Type::SourceCopy {
                    return None;
                }
                Some((op_idx, op_weight(op, block_size)))
            })
            .collect();
        compute_ops.sort_unstable_by(|a, b| b.1.cmp(&a.1));

        let (copy_res, ops_res) = rayon::join(
            || -> Result<Duration> {
                if spans.is_empty() {
                    return Ok(Duration::ZERO);
                }
                let t0 = Instant::now();
                if let Some(ref src) = src_file {
                    spans.par_iter().try_for_each(|&span| -> Result<()> {
                        with_tls_scratch(|scratch| {
                            execute_copy_span(src, &dst_file, span, scratch)
                        })
                    })?;
                }
                Ok(t0.elapsed())
            },
            || -> Result<()> {
                compute_ops
                    .par_iter()
                    .try_for_each(|&(op_idx, _)| -> Result<()> {
                        let op = &p.partition.operations[op_idx];
                        with_tls_scratch(|scratch| {
                            execute_operation(
                                op,
                                op_idx,
                                &p.partition.partition_name,
                                source,
                                data_offset,
                                block_size,
                                src_file.as_ref(),
                                &dst_file,
                                true,
                                cfg.verify_ops,
                                scratch,
                            )
                        })
                    })
            },
        );
        copy_dur = copy_res?;
        ops_res?;
    } else {
        with_tls_scratch(|scratch| -> Result<()> {
            for (op_idx, op) in p.partition.operations.iter().enumerate() {
                execute_operation(
                    op,
                    op_idx,
                    &p.partition.partition_name,
                    source,
                    data_offset,
                    block_size,
                    src_file.as_ref(),
                    &dst_file,
                    false,
                    cfg.verify_ops,
                    scratch,
                )?;
            }
            Ok(())
        })?;
    }
    let ops_dur = ops_start.elapsed();

    if let Some(ref src) = src_file
        && cfg.prune_input
    {
        fadvise_dontneed(src, 0, 0);
    }
    drop(src_file);
    let prune_now = if cfg.prune_input {
        p.src_path.clone()
    } else {
        None
    };

    Ok(ExtractResult {
        dst_file,
        prune_now,
        copy_dur,
        ops_dur,
    })
}

fn finalize_single_partition(
    p: &PendingPartition,
    res: ExtractResult,
    block_size: u64,
    sync_data: bool,
    log_timing: bool,
) -> Result<(String, String)> {
    if let Some(old_path) = res.prune_now
        && old_path.exists()
    {
        let _ = fs::remove_file(&old_path);
    }
    if let Some(new_size) = p.partition.new_partition_info.as_ref().and_then(|i| i.size) {
        let actual_len = res.dst_file.metadata()?.len();
        if actual_len != new_size {
            res.dst_file.set_len(new_size)?;
        }
    }
    let verity_start = Instant::now();
    let digest = finalize_verity_and_hash(&res.dst_file, &p.partition, block_size, sync_data)
        .with_context(|| {
            format!(
                "Verity/hash verification failed for partition {}",
                p.partition.partition_name
            )
        })?;
    let verity_dur = verity_start.elapsed();
    let filename = format!("{}.img", p.partition.partition_name);
    if log_timing {
        println!(
            "Extracted & verified: {filename} (copy={:.2}s, ops={:.2}s, verity+hash={:.2}s)",
            res.copy_dur.as_secs_f64(),
            res.ops_dur.as_secs_f64(),
            verity_dur.as_secs_f64()
        );
    } else {
        println!("Extracted & verified: {filename}");
    }
    Ok((filename, hex_encode(&digest)))
}

fn run(cfg: Config) -> Result<()> {
    fs::create_dir_all(&cfg.output_dir)
        .with_context(|| format!("Failed to create {}", cfg.output_dir.display()))?;

    let source = PayloadSource::open(&cfg.payload)?;
    let mut magic = [0u8; 4];
    source
        .read_exact_at(&mut magic, 0)
        .with_context(|| format!("Failed to read magic bytes from {}", cfg.payload.display()))?;
    let kind = detect_input_kind_from_magic(&magic)?;

    let payload_offset = match kind {
        InputKind::PayloadBin => 0,
        InputKind::ZipArchive => {
            let (offset, _) = zip_payload::find_payload_in_zip(&source)?;
            offset
        }
    };

    let (manifest, data_offset) = parse_payload_manifest(&source, payload_offset)?;
    let block_size = u64::from(manifest.block_size.unwrap_or(4096));
    if block_size == 0 || !block_size.is_power_of_two() {
        bail!("Invalid payload block_size={block_size}");
    }

    let selected: Vec<PartitionUpdate> = manifest
        .partitions
        .into_iter()
        .filter(|p| {
            let included = cfg
                .partitions
                .as_ref()
                .is_none_or(|set| set.contains(&p.partition_name));
            let excluded = cfg
                .exclude_partitions
                .as_ref()
                .is_some_and(|set| set.contains(&p.partition_name));
            included && !excluded
        })
        .collect();

    if selected.is_empty() {
        bail!("No matching partitions found in payload");
    }

    let (op_counts, unsupported_ops) = summarize_operations(&selected);
    let ops_summary = op_counts
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join(", ");
    println!(
        "Payload ready: {} partitions, minor_version={}, block_size={}, ops=[{}]",
        selected.len(),
        manifest.minor_version.unwrap_or(0),
        block_size,
        ops_summary
    );

    if !unsupported_ops.is_empty() {
        let details = unsupported_ops
            .iter()
            .map(|(op, parts)| format!("{op}: [{}]", parts.join(", ")))
            .collect::<Vec<_>>()
            .join("; ");
        if let Some(fallback_bin) = &cfg.fallback_bin
            && fallback_bin.exists()
        {
            return run_aosp_fallback(fallback_bin, &cfg, payload_offset, &selected, &details);
        }
        bail!("Unsupported AOSP install operation(s): {details}");
    }

    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(cfg.threads.max(1))
        .build()
        .context("Failed to initialize Rayon thread pool")?;

    let verified_hashes: Mutex<BTreeMap<String, String>> = Mutex::new(BTreeMap::new());
    let mut pending: Vec<PendingPartition> = Vec::with_capacity(selected.len());
    let mut selected_names: HashSet<String> = HashSet::with_capacity(selected.len());
    let mut source_checks: Vec<(String, PathBuf, u64, Vec<u8>)> = Vec::new();

    for partition in selected {
        let name = partition.partition_name.clone();
        selected_names.insert(name.clone());
        let out_path = cfg.output_dir.join(format!("{name}.img"));
        let src_path_opt = cfg
            .input_dir
            .as_ref()
            .map(|dir| dir.join(format!("{name}.img")));

        if is_identity_partition(&partition)
            && let Some(ref src_path) = src_path_opt
            && src_path.exists()
        {
            let expected_size = partition
                .new_partition_info
                .as_ref()
                .and_then(|i| i.size)
                .unwrap_or(0);
            let actual_size = fs::metadata(src_path)?.len();
            if actual_size == expected_size {
                let expected_hash = partition
                    .new_partition_info
                    .as_ref()
                    .and_then(|i| i.hash.as_deref())
                    .unwrap_or(&[]);
                if !cfg.skip_source_hash && !expected_hash.is_empty() {
                    let f = File::open(src_path)?;
                    let actual = hash_file_sha256(&f, Some(expected_size))?;
                    if actual.as_slice() != expected_hash {
                        bail!("Source partition {name}.img does not match incremental base build");
                    }
                }
                if cfg.prune_input {
                    if fs::rename(src_path, &out_path).is_err() {
                        fs::copy(src_path, &out_path)?;
                        let _ = fs::remove_file(src_path);
                    }
                } else if fs::hard_link(src_path, &out_path).is_err() {
                    fs::copy(src_path, &out_path)?;
                }
                verified_hashes
                    .lock()
                    .unwrap()
                    .insert(format!("{name}.img"), hex_encode(expected_hash));
                println!("Carried unchanged: {name}.img");
                continue;
            }
        }

        let needs_src = partition_has_diff_ops(&partition);
        if needs_src {
            let src_path = src_path_opt.as_ref().with_context(|| {
                format!("Partition {name} has diff ops but -input_dir was not provided")
            })?;
            if let Some(old_info) = partition.old_partition_info.as_ref() {
                if let Some(expected_size) = old_info.size {
                    let actual_size = fs::metadata(src_path)
                        .with_context(|| format!("Failed to stat {}", src_path.display()))?
                        .len();
                    if actual_size < expected_size {
                        bail!(
                            "Source partition {name}.img smaller than expected: need >= {expected_size}, got {actual_size}"
                        );
                    }
                }
                if !cfg.skip_source_hash
                    && let Some(expected_hash) = old_info.hash.as_deref()
                    && !expected_hash.is_empty()
                {
                    source_checks.push((
                        name.clone(),
                        src_path.clone(),
                        old_info.size.unwrap_or(u64::MAX),
                        expected_hash.to_vec(),
                    ));
                }
            }
        }

        let new_size = partition
            .new_partition_info
            .as_ref()
            .and_then(|i| i.size)
            .unwrap_or(0);
        let has_verity = partition
            .hash_tree_extent
            .as_ref()
            .is_some_and(|e| e.num_blocks.unwrap_or(0) > 0)
            || partition
                .fec_extent
                .as_ref()
                .is_some_and(|e| e.num_blocks.unwrap_or(0) > 0);
        let disjoint = has_disjoint_dst_extents(&partition.operations);

        pending.push(PendingPartition {
            partition,
            out_path,
            src_path: src_path_opt,
            needs_src,
            new_size,
            has_verity,
            disjoint,
        });
    }

    let (mut large, small): (Vec<PendingPartition>, Vec<PendingPartition>) = pending
        .into_iter()
        .partition(|p| p.new_size > LARGE_PARTITION_BYTES);
    large.sort_unstable_by_key(|p| std::cmp::Reverse(p.new_size));

    pool.install(|| -> Result<()> {
        if !source_checks.is_empty() {
            source_checks
                .par_iter()
                .try_for_each(|(name, path, max_bytes, expected)| -> Result<()> {
                    let f = File::open(path)?;
                    let limit = (*max_bytes != u64::MAX).then_some(*max_bytes);
                    let actual = hash_file_sha256(&f, limit)?;
                    if actual.as_slice() != expected.as_slice() {
                        bail!(
                            "Source partition {name}.img does not match incremental base build: expected {}, got {}",
                            hex_encode(expected),
                            hex_encode(&actual)
                        );
                    }
                    Ok(())
                })?;
        }

        if !small.is_empty() {
            let small_hashes: Vec<(String, String)> = small
                .par_iter()
                .map(|p| -> Result<(String, String)> {
                    let res =
                        open_and_extract_partition(p, &source, data_offset, block_size, &cfg)?;
                    finalize_single_partition(p, res, block_size, cfg.sync_data, false)
                })
                .collect::<Result<Vec<_>>>()?;
            let mut map = verified_hashes.lock().unwrap();
            for (k, v) in small_hashes {
                map.insert(k, v);
            }
        }

        // Process large partitions sequentially across all cores to bound RAM on 16 GiB runners,
        // overlapping single-core full-OTA SHA-256 with the next partition's decompression.
        let bg_err: Mutex<Option<anyhow::Error>> = Mutex::new(None);
        rayon::scope(|s| -> Result<()> {
            for p in &large {
                if bg_err.lock().unwrap().is_some() {
                    break;
                }
                let res = open_and_extract_partition(p, &source, data_offset, block_size, &cfg)?;
                if p.has_verity {
                    let (filename, hex) =
                        finalize_single_partition(p, res, block_size, cfg.sync_data, true)?;
                    verified_hashes.lock().unwrap().insert(filename, hex);
                } else {
                    let hashes_ref = &verified_hashes;
                    let err_ref = &bg_err;
                    let sync_data = cfg.sync_data;
                    s.spawn(move |_| {
                        match finalize_single_partition(p, res, block_size, sync_data, true) {
                            Ok((filename, hex)) => {
                                hashes_ref.lock().unwrap().insert(filename, hex);
                            }
                            Err(e) => {
                                let mut slot = err_ref.lock().unwrap();
                                if slot.is_none() {
                                    *slot = Some(e);
                                }
                            }
                        }
                    });
                }
            }
            Ok(())
        })?;

        if let Some(err) = bg_err.into_inner().unwrap() {
            return Err(err);
        }

        Ok(())
    })?;

    let mut verified_hashes = verified_hashes.into_inner().unwrap();

    // Carry forward any unlisted `.img` files from input_dir (protects partial incremental OTAs).
    if cfg.carry_unlisted
        && let Some(in_dir) = &cfg.input_dir
    {
        let mut to_hash: Vec<(String, PathBuf)> = Vec::new();
        for entry in fs::read_dir(in_dir)? {
            let entry = entry?;
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(file_name) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            let Some(stem) = file_name.strip_suffix(".img") else {
                continue;
            };
            if selected_names.contains(stem) {
                continue;
            }
            if cfg
                .exclude_partitions
                .as_ref()
                .is_some_and(|set| set.contains(stem))
            {
                continue;
            }
            let dst = cfg.output_dir.join(file_name);
            if cfg.prune_input {
                if fs::rename(&path, &dst).is_err() {
                    fs::copy(&path, &dst)?;
                    let _ = fs::remove_file(&path);
                }
            } else if fs::hard_link(&path, &dst).is_err() {
                fs::copy(&path, &dst)?;
            }
            if cfg.hash_out.is_some() {
                to_hash.push((file_name.to_string(), dst));
            }
            println!("Carried unlisted: {file_name}");
        }
        if !to_hash.is_empty() {
            let carried_hashes: Vec<(String, String)> = pool.install(|| {
                to_hash
                    .par_iter()
                    .map(|(file_name, dst)| -> Result<(String, String)> {
                        let f = File::open(dst)?;
                        let digest = hash_file_sha256(&f, None)?;
                        Ok((file_name.clone(), hex_encode(&digest)))
                    })
                    .collect::<Result<Vec<_>>>()
            })?;
            for (file_name, hex) in carried_hashes {
                verified_hashes.insert(file_name, hex);
            }
        }
    }

    if let Some(hash_out) = &cfg.hash_out {
        write_hash_manifest(hash_out, &verified_hashes)?;
    }

    Ok(())
}

fn main() {
    let mut args = std::env::args();
    let _bin = args.next();
    let rest: Vec<String> = args.collect();

    if rest.first().map(String::as_str) == Some("pack") {
        let exit_code = match pack::parse_pack_args(rest.into_iter().skip(1)) {
            Ok(cfg) => match pack::run_pack(cfg) {
                Ok(()) => 0,
                Err(err) => {
                    eprintln!("Error: {err:#}");
                    1
                }
            },
            Err(err) => {
                eprintln!("Argument error: {err:#}");
                2
            }
        };
        std::process::exit(exit_code);
    }

    let full_args = std::iter::once("ota_extractor".to_string()).chain(rest);
    let exit_code = match parse_args(full_args) {
        Ok(cfg) => match run(cfg) {
            Ok(()) => 0,
            Err(err) => {
                eprintln!("Error: {err:#}");
                1
            }
        },
        Err(err) => {
            eprintln!("Argument error: {err:#}");
            2
        }
    };
    std::process::exit(exit_code);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proto::{Extent, InstallOperation, PartitionInfo};
    use ring::digest::{SHA256, digest as ring_digest};

    fn sha256_vec(data: &[u8]) -> Vec<u8> {
        ring_digest(&SHA256, data).as_ref().to_vec()
    }

    fn build_synthetic_payload(manifest: &DeltaArchiveManifest, blob: &[u8]) -> Vec<u8> {
        let manifest_bytes = manifest.encode_to_vec();
        let mut out = Vec::with_capacity(24 + manifest_bytes.len() + blob.len());
        out.extend_from_slice(PAYLOAD_MAGIC);
        out.extend_from_slice(&SUPPORTED_MAJOR_VERSION.to_be_bytes());
        out.extend_from_slice(&(manifest_bytes.len() as u64).to_be_bytes());
        out.extend_from_slice(&0u32.to_be_bytes());
        out.extend_from_slice(&manifest_bytes);
        out.extend_from_slice(blob);
        out
    }

    fn wrap_stored_zip(name: &str, data: &[u8]) -> Vec<u8> {
        let mut zip = Vec::new();
        let name_b = name.as_bytes();
        let lfh_offset = 0u32;
        // Local File Header
        zip.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
        zip.extend_from_slice(&20u16.to_le_bytes()); // version needed
        zip.extend_from_slice(&0u16.to_le_bytes()); // flags
        zip.extend_from_slice(&0u16.to_le_bytes()); // method = stored
        zip.extend_from_slice(&0u16.to_le_bytes()); // time
        zip.extend_from_slice(&0u16.to_le_bytes()); // date
        zip.extend_from_slice(&0u32.to_le_bytes()); // crc32 (unused by offset finder)
        zip.extend_from_slice(&(data.len() as u32).to_le_bytes());
        zip.extend_from_slice(&(data.len() as u32).to_le_bytes());
        zip.extend_from_slice(&(name_b.len() as u16).to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes()); // extra len
        zip.extend_from_slice(name_b);
        zip.extend_from_slice(data);

        let cd_offset = zip.len() as u32;
        // Central Directory Header
        zip.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
        zip.extend_from_slice(&20u16.to_le_bytes());
        zip.extend_from_slice(&20u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes()); // method = stored
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u32.to_le_bytes());
        zip.extend_from_slice(&(data.len() as u32).to_le_bytes());
        zip.extend_from_slice(&(data.len() as u32).to_le_bytes());
        zip.extend_from_slice(&(name_b.len() as u16).to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u32.to_le_bytes());
        zip.extend_from_slice(&lfh_offset.to_le_bytes());
        zip.extend_from_slice(name_b);

        let cd_size = (zip.len() as u32) - cd_offset;
        // EOCD
        zip.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&1u16.to_le_bytes());
        zip.extend_from_slice(&1u16.to_le_bytes());
        zip.extend_from_slice(&cd_size.to_le_bytes());
        zip.extend_from_slice(&cd_offset.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip
    }

    #[test]
    fn parses_incremental_flags() {
        let cfg = parse_args([
            "ota_extractor".into(),
            "-input_dir".into(),
            "ota".into(),
            "-output_dir".into(),
            "ota_new".into(),
            "-payload".into(),
            "ota.zip".into(),
            "-threads".into(),
            "8".into(),
            "-partitions".into(),
            "boot,init_boot".into(),
            "-skip_source_hash".into(),
            "-carry_unlisted".into(),
            "-hash_out".into(),
            "hashes.txt".into(),
        ])
        .unwrap();

        assert_eq!(cfg.input_dir, Some(PathBuf::from("ota")));
        assert_eq!(cfg.output_dir, PathBuf::from("ota_new"));
        assert_eq!(cfg.payload, PathBuf::from("ota.zip"));
        assert_eq!(cfg.threads, 8);
        assert!(cfg.skip_source_hash);
        assert!(cfg.carry_unlisted);
        assert_eq!(cfg.hash_out, Some(PathBuf::from("hashes.txt")));
        assert_eq!(
            cfg.partitions,
            Some(HashSet::from(["boot".to_string(), "init_boot".to_string()]))
        );
        assert_eq!(cfg.exclude_partitions, None);
    }

    #[test]
    fn parses_exclude_partitions_flag() {
        let cfg = parse_args([
            "ota_extractor".into(),
            "-output_dir".into(),
            "out".into(),
            "-payload".into(),
            "ota.zip".into(),
            "-exclude_partitions".into(),
            "system, vendor".into(),
        ])
        .unwrap();

        assert_eq!(cfg.partitions, None);
        assert_eq!(
            cfg.exclude_partitions,
            Some(HashSet::from(["system".to_string(), "vendor".to_string()]))
        );
    }

    #[test]
    fn rejects_zero_threads() {
        let err = parse_args([
            "ota_extractor".into(),
            "-output_dir".into(),
            "out".into(),
            "-payload".into(),
            "ota.zip".into(),
            "-threads".into(),
            "0".into(),
        ])
        .unwrap_err();
        assert!(err.to_string().contains(">= 1"));
    }

    #[test]
    fn detects_magic_headers() {
        assert_eq!(
            detect_input_kind_from_magic(b"CrAU").unwrap(),
            InputKind::PayloadBin
        );
        assert_eq!(
            detect_input_kind_from_magic(b"PK\x03\x04").unwrap(),
            InputKind::ZipArchive
        );
        assert!(detect_input_kind_from_magic(b"NOPE").is_err());
    }

    #[test]
    fn multi_extent_replace_xz_bz_zstd_zero_discard_zip_roundtrip() {
        let bs = 4096usize;
        let mut expected = vec![0u8; 8 * bs];
        let b0 = vec![0x11u8; bs];
        let b1 = vec![0x22u8; bs];
        let b2 = vec![0x33u8; bs];
        let b3 = vec![0x44u8; bs];
        let b4 = vec![0x55u8; bs];
        let b5 = vec![0x66u8; bs];
        let b7 = vec![0x77u8; bs];
        expected[0..bs].copy_from_slice(&b0);
        expected[bs..2 * bs].copy_from_slice(&b1);
        expected[2 * bs..3 * bs].copy_from_slice(&b2);
        expected[3 * bs..4 * bs].copy_from_slice(&b3);
        expected[4 * bs..5 * bs].copy_from_slice(&b4);
        expected[5 * bs..6 * bs].copy_from_slice(&b5);
        expected[7 * bs..8 * bs].copy_from_slice(&b7);

        let mut blob = Vec::new();

        let op0_off = blob.len() as u64;
        let mut raw_02 = Vec::with_capacity(2 * bs);
        raw_02.extend_from_slice(&b0);
        raw_02.extend_from_slice(&b2);
        blob.extend_from_slice(&raw_02);
        let op0 = InstallOperation {
            r#type: install_operation::Type::Replace as i32,
            data_offset: Some(op0_off),
            data_length: Some(raw_02.len() as u64),
            dst_extents: vec![
                Extent { start_block: Some(0), num_blocks: Some(1) },
                Extent { start_block: Some(2), num_blocks: Some(1) },
            ],
            data_sha256_hash: Some(sha256_vec(&raw_02)),
            ..Default::default()
        };

        let op1_off = blob.len() as u64;
        let mut xz_enc = liblzma::write::XzEncoder::new(Vec::new(), 1);
        xz_enc.write_all(&b1).unwrap();
        xz_enc.write_all(&b4).unwrap();
        let xz_data = xz_enc.finish().unwrap();
        blob.extend_from_slice(&xz_data);
        let op1 = InstallOperation {
            r#type: install_operation::Type::ReplaceXz as i32,
            data_offset: Some(op1_off),
            data_length: Some(xz_data.len() as u64),
            dst_extents: vec![
                Extent { start_block: Some(1), num_blocks: Some(1) },
                Extent { start_block: Some(4), num_blocks: Some(1) },
            ],
            data_sha256_hash: Some(sha256_vec(&xz_data)),
            ..Default::default()
        };

        let op2_off = blob.len() as u64;
        let mut bz_enc = bzip2::write::BzEncoder::new(Vec::new(), bzip2::Compression::fast());
        bz_enc.write_all(&b3).unwrap();
        let bz_data = bz_enc.finish().unwrap();
        blob.extend_from_slice(&bz_data);
        let op2 = InstallOperation {
            r#type: install_operation::Type::ReplaceBz as i32,
            data_offset: Some(op2_off),
            data_length: Some(bz_data.len() as u64),
            dst_extents: vec![Extent { start_block: Some(3), num_blocks: Some(1) }],
            ..Default::default()
        };

        let op3_off = blob.len() as u64;
        let mut zst_enc = zstd::stream::write::Encoder::new(Vec::new(), 1).unwrap();
        zst_enc.write_all(&b5).unwrap();
        zst_enc.write_all(&b7).unwrap();
        let zst_data = zst_enc.finish().unwrap();
        blob.extend_from_slice(&zst_data);
        let op3 = InstallOperation {
            r#type: install_operation::Type::Zstd as i32,
            data_offset: Some(op3_off),
            data_length: Some(zst_data.len() as u64),
            dst_extents: vec![
                Extent { start_block: Some(5), num_blocks: Some(1) },
                Extent { start_block: Some(7), num_blocks: Some(1) },
            ],
            ..Default::default()
        };

        let op4 = InstallOperation {
            r#type: install_operation::Type::Discard as i32,
            dst_extents: vec![Extent { start_block: Some(6), num_blocks: Some(1) }],
            ..Default::default()
        };

        let expected_hash = sha256_vec(&expected);
        let manifest = DeltaArchiveManifest {
            block_size: Some(bs as u32),
            minor_version: Some(0),
            partitions: vec![PartitionUpdate {
                partition_name: "boot".into(),
                new_partition_info: Some(PartitionInfo {
                    size: Some(expected.len() as u64),
                    hash: Some(expected_hash.clone()),
                }),
                operations: vec![op0, op1, op2, op3, op4],
                ..Default::default()
            }],
            ..Default::default()
        };

        let payload_bin = build_synthetic_payload(&manifest, &blob);
        let zip_bytes = wrap_stored_zip("payload.bin", &payload_bin);

        let base = std::env::temp_dir().join(format!("ota_multi_ext_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let zip_path = base.join("ota.zip");
        let out_dir = base.join("out");
        let hash_path = base.join("hashes.sha256");
        fs::write(&zip_path, &zip_bytes).unwrap();

        run(Config {
            payload: zip_path,
            output_dir: out_dir.clone(),
            input_dir: None,
            threads: 4,
            partitions: None,
            exclude_partitions: None,
            prune_input: false,
            skip_source_hash: false,
            verify_ops: true,
            sync_data: false,
            carry_unlisted: false,
            hash_out: Some(hash_path.clone()),
            fallback_bin: None,
        })
        .unwrap();

        assert_eq!(fs::read(out_dir.join("boot.img")).unwrap(), expected);
        let manifest_text = fs::read_to_string(&hash_path).unwrap();
        assert_eq!(
            manifest_text.trim(),
            format!("{} *./boot.img", hex_encode(&expected_hash))
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn incremental_bsdiff_identity_and_carry_unlisted_roundtrip() {
        let bs = 4096usize;
        let old_vendor: Vec<u8> = (0..2 * bs).map(|i| ((i * 31) & 0xff) as u8).collect();
        let mut new_vendor = old_vendor.clone();
        new_vendor[bs..bs + 64].fill(0xAA);
        let mut patch = Vec::new();
        bsdiff_android::diff_bsdf2_uniform(
            &old_vendor,
            &new_vendor,
            &mut patch,
            bsdiff_android::CompressionAlgorithm::Brotli,
        )
        .unwrap();

        let unchanged_boot = vec![0x99u8; bs];
        let unchanged_hash = sha256_vec(&unchanged_boot);
        let unlisted_modem = vec![0x42u8; bs];

        let manifest = DeltaArchiveManifest {
            block_size: Some(bs as u32),
            minor_version: Some(9),
            partial_update: Some(true),
            partitions: vec![
                PartitionUpdate {
                    partition_name: "vendor".into(),
                    old_partition_info: Some(PartitionInfo {
                        size: Some(old_vendor.len() as u64),
                        hash: Some(sha256_vec(&old_vendor)),
                    }),
                    new_partition_info: Some(PartitionInfo {
                        size: Some(new_vendor.len() as u64),
                        hash: Some(sha256_vec(&new_vendor)),
                    }),
                    operations: vec![InstallOperation {
                        r#type: install_operation::Type::BrotliBsdiff as i32,
                        data_offset: Some(0),
                        data_length: Some(patch.len() as u64),
                        src_extents: vec![Extent { start_block: Some(0), num_blocks: Some(2) }],
                        dst_extents: vec![Extent { start_block: Some(0), num_blocks: Some(2) }],
                        ..Default::default()
                    }],
                    ..Default::default()
                },
                PartitionUpdate {
                    partition_name: "boot".into(),
                    old_partition_info: Some(PartitionInfo {
                        size: Some(unchanged_boot.len() as u64),
                        hash: Some(unchanged_hash.clone()),
                    }),
                    new_partition_info: Some(PartitionInfo {
                        size: Some(unchanged_boot.len() as u64),
                        hash: Some(unchanged_hash),
                    }),
                    operations: vec![InstallOperation {
                        r#type: install_operation::Type::SourceCopy as i32,
                        src_extents: vec![Extent { start_block: Some(0), num_blocks: Some(1) }],
                        dst_extents: vec![Extent { start_block: Some(0), num_blocks: Some(1) }],
                        ..Default::default()
                    }],
                    ..Default::default()
                },
            ],
            ..Default::default()
        };

        let base = std::env::temp_dir().join(format!("ota_inc_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let in_dir = base.join("in");
        let out_dir = base.join("out");
        fs::create_dir_all(&in_dir).unwrap();
        fs::write(in_dir.join("vendor.img"), &old_vendor).unwrap();
        fs::write(in_dir.join("boot.img"), &unchanged_boot).unwrap();
        fs::write(in_dir.join("modem.img"), &unlisted_modem).unwrap();
        let payload_path = base.join("payload.bin");
        fs::write(&payload_path, build_synthetic_payload(&manifest, &patch)).unwrap();

        run(Config {
            payload: payload_path,
            output_dir: out_dir.clone(),
            input_dir: Some(in_dir.clone()),
            threads: 4,
            partitions: None,
            exclude_partitions: None,
            prune_input: true,
            skip_source_hash: false,
            verify_ops: false,
            sync_data: false,
            carry_unlisted: true,
            hash_out: None,
            fallback_bin: None,
        })
        .unwrap();

        assert_eq!(fs::read(out_dir.join("vendor.img")).unwrap(), new_vendor);
        assert_eq!(fs::read(out_dir.join("boot.img")).unwrap(), unchanged_boot);
        assert_eq!(fs::read(out_dir.join("modem.img")).unwrap(), unlisted_modem);
        assert!(!in_dir.join("vendor.img").exists());
        assert!(!in_dir.join("boot.img").exists());
        assert!(!in_dir.join("modem.img").exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn fails_fast_on_unknown_future_op_and_corrupt_xz() {
        let bs = 4096usize;
        let unknown_manifest = DeltaArchiveManifest {
            block_size: Some(bs as u32),
            partitions: vec![PartitionUpdate {
                partition_name: "system".into(),
                new_partition_info: Some(PartitionInfo { size: Some(bs as u64), hash: None }),
                operations: vec![InstallOperation {
                    r#type: 99,
                    dst_extents: vec![Extent { start_block: Some(0), num_blocks: Some(1) }],
                    ..Default::default()
                }],
                ..Default::default()
            }],
            ..Default::default()
        };
        let base = std::env::temp_dir().join(format!("ota_err_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let p_unknown = base.join("unknown.bin");
        fs::write(&p_unknown, build_synthetic_payload(&unknown_manifest, &[])).unwrap();
        let err = run(Config {
            payload: p_unknown,
            output_dir: base.join("out1"),
            input_dir: None,
            threads: 2,
            partitions: None,
            exclude_partitions: None,
            prune_input: false,
            skip_source_hash: false,
            verify_ops: false,
            sync_data: false,
            carry_unlisted: false,
            hash_out: None,
            fallback_bin: None,
        })
        .unwrap_err();
        assert!(err.to_string().contains("UnknownOp(99)"));

        let corrupt_blob = b"NOT_VALID_XZ_DATA";
        let corrupt_manifest = DeltaArchiveManifest {
            block_size: Some(bs as u32),
            partitions: vec![PartitionUpdate {
                partition_name: "boot".into(),
                new_partition_info: Some(PartitionInfo { size: Some(bs as u64), hash: None }),
                operations: vec![InstallOperation {
                    r#type: install_operation::Type::ReplaceXz as i32,
                    data_offset: Some(0),
                    data_length: Some(corrupt_blob.len() as u64),
                    dst_extents: vec![Extent { start_block: Some(0), num_blocks: Some(1) }],
                    ..Default::default()
                }],
                ..Default::default()
            }],
            ..Default::default()
        };
        let p_corrupt = base.join("corrupt.bin");
        fs::write(
            &p_corrupt,
            build_synthetic_payload(&corrupt_manifest, corrupt_blob),
        )
        .unwrap();
        let err2 = run(Config {
            payload: p_corrupt,
            output_dir: base.join("out2"),
            input_dir: None,
            threads: 2,
            partitions: None,
            exclude_partitions: None,
            prune_input: false,
            skip_source_hash: false,
            verify_ops: false,
            sync_data: false,
            carry_unlisted: false,
            hash_out: None,
            fallback_bin: None,
        })
        .unwrap_err();
        assert!(err2.to_string().contains("xz decode"));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn in_place_patching_handles_swapped_copies_overlapping_diff_zero_and_shrink() {
        let bs = 4096usize;
        let mut old_img = Vec::with_capacity(9 * bs);
        for b in 0..9u8 {
            old_img.extend(std::iter::repeat_n((b + 1) * 0x10, bs));
        }

        let mut new_img = vec![0u8; 8 * bs];
        new_img[0..4 * bs].copy_from_slice(&old_img[0..4 * bs]);
        new_img[4 * bs..5 * bs].copy_from_slice(&old_img[5 * bs..6 * bs]);
        new_img[5 * bs..6 * bs].copy_from_slice(&old_img[4 * bs..5 * bs]);
        let mut block7 = old_img[8 * bs..9 * bs].to_vec();
        block7[0..64].fill(0xFE);
        new_img[7 * bs..8 * bs].copy_from_slice(&block7);

        let mut patch = Vec::new();
        bsdiff_android::diff_bsdf2_uniform(
            &old_img[8 * bs..9 * bs],
            &block7,
            &mut patch,
            bsdiff_android::CompressionAlgorithm::Brotli,
        )
        .unwrap();

        let manifest = DeltaArchiveManifest {
            block_size: Some(bs as u32),
            minor_version: Some(9),
            partitions: vec![PartitionUpdate {
                partition_name: "system".into(),
                old_partition_info: Some(PartitionInfo {
                    size: Some(old_img.len() as u64),
                    hash: Some(sha256_vec(&old_img)),
                }),
                new_partition_info: Some(PartitionInfo {
                    size: Some(new_img.len() as u64),
                    hash: Some(sha256_vec(&new_img)),
                }),
                operations: vec![
                    InstallOperation {
                        r#type: install_operation::Type::SourceCopy as i32,
                        src_extents: vec![Extent { start_block: Some(0), num_blocks: Some(4) }],
                        dst_extents: vec![Extent { start_block: Some(0), num_blocks: Some(4) }],
                        ..Default::default()
                    },
                    InstallOperation {
                        r#type: install_operation::Type::SourceCopy as i32,
                        src_extents: vec![Extent { start_block: Some(5), num_blocks: Some(1) }],
                        dst_extents: vec![Extent { start_block: Some(4), num_blocks: Some(1) }],
                        ..Default::default()
                    },
                    InstallOperation {
                        r#type: install_operation::Type::SourceCopy as i32,
                        src_extents: vec![Extent { start_block: Some(4), num_blocks: Some(1) }],
                        dst_extents: vec![Extent { start_block: Some(5), num_blocks: Some(1) }],
                        ..Default::default()
                    },
                    InstallOperation {
                        r#type: install_operation::Type::Zero as i32,
                        dst_extents: vec![Extent { start_block: Some(6), num_blocks: Some(1) }],
                        ..Default::default()
                    },
                    InstallOperation {
                        r#type: install_operation::Type::BrotliBsdiff as i32,
                        data_offset: Some(0),
                        data_length: Some(patch.len() as u64),
                        src_extents: vec![Extent { start_block: Some(8), num_blocks: Some(1) }],
                        dst_extents: vec![Extent { start_block: Some(7), num_blocks: Some(1) }],
                        ..Default::default()
                    },
                ],
                ..Default::default()
            }],
            ..Default::default()
        };

        let base = std::env::temp_dir().join(format!("ota_inplace_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let in_dir = base.join("in");
        let out_dir = base.join("out");
        fs::create_dir_all(&in_dir).unwrap();
        fs::write(in_dir.join("system.img"), &old_img).unwrap();
        let payload_path = base.join("payload.bin");
        fs::write(&payload_path, build_synthetic_payload(&manifest, &patch)).unwrap();

        run(Config {
            payload: payload_path,
            output_dir: out_dir.clone(),
            input_dir: Some(in_dir.clone()),
            threads: 4,
            partitions: None,
            exclude_partitions: None,
            prune_input: true,
            skip_source_hash: true,
            verify_ops: false,
            sync_data: false,
            carry_unlisted: false,
            hash_out: None,
            fallback_bin: None,
        })
        .unwrap();

        assert_eq!(fs::read(out_dir.join("system.img")).unwrap(), new_img);
        assert!(!in_dir.join("system.img").exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn excludes_partitions_from_extract_hash_and_carry_unlisted() {
        let bs = 4096usize;
        let boot_img = vec![0x33u8; bs];
        let boot_hash = sha256_vec(&boot_img);
        let system_img = vec![0x55u8; bs];
        let system_hash = sha256_vec(&system_img);

        let mut blob = Vec::new();
        blob.extend_from_slice(&boot_img);
        let sys_off = blob.len() as u64;
        blob.extend_from_slice(&system_img);

        let manifest = DeltaArchiveManifest {
            block_size: Some(bs as u32),
            minor_version: Some(0),
            partitions: vec![
                PartitionUpdate {
                    partition_name: "boot".into(),
                    new_partition_info: Some(PartitionInfo {
                        size: Some(boot_img.len() as u64),
                        hash: Some(boot_hash.clone()),
                    }),
                    operations: vec![InstallOperation {
                        r#type: install_operation::Type::Replace as i32,
                        data_offset: Some(0),
                        data_length: Some(boot_img.len() as u64),
                        dst_extents: vec![Extent { start_block: Some(0), num_blocks: Some(1) }],
                        ..Default::default()
                    }],
                    ..Default::default()
                },
                PartitionUpdate {
                    partition_name: "system".into(),
                    new_partition_info: Some(PartitionInfo {
                        size: Some(system_img.len() as u64),
                        hash: Some(system_hash),
                    }),
                    operations: vec![InstallOperation {
                        r#type: install_operation::Type::Replace as i32,
                        data_offset: Some(sys_off),
                        data_length: Some(system_img.len() as u64),
                        dst_extents: vec![Extent { start_block: Some(0), num_blocks: Some(1) }],
                        ..Default::default()
                    }],
                    ..Default::default()
                },
            ],
            ..Default::default()
        };

        let base = std::env::temp_dir().join(format!("ota_exclude_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let in_dir = base.join("in");
        let out_dir = base.join("out");
        let hash_path = base.join("hashes.sha256");
        fs::create_dir_all(&in_dir).unwrap();
        fs::write(in_dir.join("vendor.img"), vec![0x77u8; bs]).unwrap();
        fs::write(in_dir.join("modem.img"), vec![0x88u8; bs]).unwrap();
        let payload_path = base.join("payload.bin");
        fs::write(&payload_path, build_synthetic_payload(&manifest, &blob)).unwrap();

        run(Config {
            payload: payload_path,
            output_dir: out_dir.clone(),
            input_dir: Some(in_dir),
            threads: 2,
            partitions: None,
            exclude_partitions: Some(HashSet::from([
                "system".to_string(),
                "vendor".to_string(),
            ])),
            prune_input: false,
            skip_source_hash: false,
            verify_ops: false,
            sync_data: false,
            carry_unlisted: true,
            hash_out: Some(hash_path.clone()),
            fallback_bin: None,
        })
        .unwrap();

        assert_eq!(fs::read(out_dir.join("boot.img")).unwrap(), boot_img);
        assert!(out_dir.join("modem.img").exists());
        assert!(!out_dir.join("system.img").exists());
        assert!(!out_dir.join("vendor.img").exists());

        let hash_text = fs::read_to_string(&hash_path).unwrap();
        assert!(hash_text.contains(&format!("{} *./boot.img", hex_encode(&boot_hash))));
        assert!(hash_text.contains(" *./modem.img"));
        assert!(!hash_text.contains("system.img"));
        assert!(!hash_text.contains("vendor.img"));
        let _ = fs::remove_dir_all(&base);
    }
}
