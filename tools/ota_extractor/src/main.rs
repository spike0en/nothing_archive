// SPDX-FileCopyrightText: spike0en
// SPDX-License-Identifier: Apache-2.0

mod pack;
mod verity;

use anyhow::{Context, Result, anyhow, bail};
use futures::future::join_all;
use payload_dumper::payload::payload_dumper::{
    AsyncPayloadRead, NoOpReporter, dump_partition,
};
use payload_dumper::payload::payload_parser::{parse_local_payload, parse_local_zip_payload};
use payload_dumper::readers::local_reader::LocalAsyncPayloadReader;
use payload_dumper::readers::local_zip_reader::LocalAsyncZipPayloadReader;
use payload_dumper::structs::{PartitionUpdate, install_operation};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::fs::{self, File};
use tokio::io::AsyncReadExt;
use tokio::sync::Semaphore;

const PAYLOAD_MAGIC: &[u8; 4] = b"CrAU";
const ZIP_MAGIC: &[u8; 4] = b"PK\x03\x04";
const VERIFY_BUF_SIZE: usize = 1024 * 1024;

#[derive(Debug, PartialEq, Eq)]
struct Config {
    payload: PathBuf,
    output_dir: PathBuf,
    input_dir: Option<PathBuf>,
    threads: usize,
    partitions: Option<HashSet<String>>,
    prune_input: bool,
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
    let mut prune_input = false;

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
            "-prune_input" | "--prune_input" => {
                prune_input = true;
            }
            "-h" | "--help" => {
                println!(
                    "Usage: ota_extractor -output_dir <DIR> -payload <FILE> [-input_dir <DIR>] [-threads <N>] [-partitions <LIST>] [-prune_input]"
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
        prune_input,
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

async fn detect_input_kind(path: &Path) -> Result<InputKind> {
    let mut file = File::open(path)
        .await
        .with_context(|| format!("Failed to open {}", path.display()))?;
    let mut magic = [0u8; 4];
    file.read_exact(&mut magic)
        .await
        .with_context(|| format!("Failed to read magic bytes from {}", path.display()))?;
    detect_input_kind_from_magic(&magic)
}

fn is_supported_op(op_type: install_operation::Type) -> bool {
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

fn summarize_operations(
    partitions: &[PartitionUpdate],
) -> (BTreeMap<String, usize>, BTreeMap<String, Vec<String>>) {
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut unsupported: BTreeMap<String, Vec<String>> = BTreeMap::new();

    for part in partitions {
        for op in &part.operations {
            let op_type = op.r#type();
            let name = format!("{op_type:?}");
            *counts.entry(name.clone()).or_insert(0) += 1;
            if !is_supported_op(op_type) {
                let list = unsupported.entry(name).or_default();
                if !list.contains(&part.partition_name) {
                    list.push(part.partition_name.clone());
                }
            }
        }
    }

    (counts, unsupported)
}

async fn verify_partition_sha256(
    path: &Path,
    expected: &[u8],
    max_bytes: Option<u64>,
) -> Result<()> {
    let mut file = File::open(path)
        .await
        .with_context(|| format!("Failed to open {} for verification", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; VERIFY_BUF_SIZE];
    let mut remaining = max_bytes.unwrap_or(u64::MAX);

    while remaining > 0 {
        let cap = usize::try_from(remaining.min(buf.len() as u64)).unwrap_or(buf.len());
        let read = file.read(&mut buf[..cap]).await?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
        remaining -= read as u64;
    }

    let actual = hasher.finalize();
    if actual.as_slice() != expected {
        bail!(
            "SHA-256 mismatch for {}: expected {:02x?}, got {:02x?}",
            path.display(),
            expected,
            actual.as_slice()
        );
    }

    Ok(())
}

async fn run(cfg: Config) -> Result<()> {
    fs::create_dir_all(&cfg.output_dir)
        .await
        .with_context(|| format!("Failed to create {}", cfg.output_dir.display()))?;

    let kind = detect_input_kind(&cfg.payload).await?;
    let (manifest, data_offset, reader): (_, u64, Arc<dyn AsyncPayloadRead>) = match kind {
        InputKind::ZipArchive => {
            let (manifest, offset, _) = parse_local_zip_payload(cfg.payload.clone()).await?;
            let reader = LocalAsyncZipPayloadReader::new(cfg.payload.clone()).await?;
            (manifest, offset, Arc::new(reader))
        }
        InputKind::PayloadBin => {
            let (manifest, offset) = parse_local_payload(&cfg.payload).await?;
            let reader = LocalAsyncPayloadReader::new(cfg.payload.clone()).await?;
            (manifest, offset, Arc::new(reader))
        }
    };

    let block_size = u64::from(manifest.block_size.unwrap_or(4096));
    let selected: Vec<PartitionUpdate> = manifest
        .partitions
        .into_iter()
        .filter(|p| {
            cfg.partitions
                .as_ref()
                .is_none_or(|set| set.contains(&p.partition_name))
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
        bail!("Unsupported AOSP install operation(s): {details}");
    }

    let total_threads = cfg.threads.max(1);
    let workers = total_threads.min(selected.len()).max(1);
    let fec_workers = total_threads.min(8).max(1);
    let semaphore = Arc::new(Semaphore::new(workers));
    let prune_input = cfg.prune_input;
    let mut tasks = Vec::with_capacity(selected.len());

    for partition in selected {
        let sem = Arc::clone(&semaphore);
        let reader = Arc::clone(&reader);
        let out_dir = cfg.output_dir.clone();
        let source_dir = cfg.input_dir.clone();

        tasks.push(tokio::spawn(async move {
            let _permit = sem.acquire().await.map_err(|e| anyhow!(e))?;
            let name = partition.partition_name.clone();
            let out_path = out_dir.join(format!("{name}.img"));
            let reporter = NoOpReporter;

            let has_diff_ops = partition.operations.iter().any(|op| {
                matches!(
                    op.r#type(),
                    install_operation::Type::SourceCopy
                        | install_operation::Type::SourceBsdiff
                        | install_operation::Type::BrotliBsdiff
                        | install_operation::Type::Puffdiff
                        | install_operation::Type::Lz4diffBsdiff
                        | install_operation::Type::Lz4diffPuffdiff
                )
            });

            if has_diff_ops
                && let (Some(src_dir), Some(old_info)) =
                    (source_dir.as_ref(), partition.old_partition_info.as_ref())
            {
                let old_path = src_dir.join(format!("{name}.img"));
                if old_path.exists() {
                    if let Some(expected_size) = old_info.size {
                        let actual_size = fs::metadata(&old_path)
                            .await
                            .with_context(|| format!("Failed to stat {}", old_path.display()))?
                            .len();
                        if actual_size < expected_size {
                            bail!(
                                "Source partition {name}.img smaller than expected: need >= {expected_size}, got {actual_size}"
                            );
                        }
                    }
                    if let Some(expected_hash) = old_info.hash.as_deref()
                        && !expected_hash.is_empty()
                    {
                        verify_partition_sha256(&old_path, expected_hash, old_info.size)
                            .await
                            .with_context(|| {
                                format!("Source partition {name}.img does not match incremental base build")
                            })?;
                    }
                }
            }

            dump_partition(
                &partition,
                data_offset,
                block_size,
                out_path.clone(),
                &reader,
                &reporter,
                source_dir.clone(),
            )
            .await
            .with_context(|| format!("Extraction failed for partition {name}"))?;

            let verity_path = out_path.clone();
            let verity_part = partition.clone();
            tokio::task::spawn_blocking(move || {
                verity::apply_verity(&verity_path, &verity_part, block_size, fec_workers)
            })
            .await
            .map_err(|e| anyhow!("Verity worker panicked for {name}: {e}"))?
            .with_context(|| format!("Verity generation failed for partition {name}"))?;

            if let Some(expected_hash) = partition
                .new_partition_info
                .as_ref()
                .and_then(|info| info.hash.as_deref())
                && !expected_hash.is_empty()
            {
                verify_partition_sha256(&out_path, expected_hash, None)
                    .await
                    .with_context(|| format!("Hash verification failed for partition {name}"))?;
            }

            if prune_input && let Some(src_dir) = source_dir {
                let old_path = src_dir.join(format!("{name}.img"));
                if old_path.exists() {
                    let _ = fs::remove_file(&old_path).await;
                }
            }

            println!("Extracted & verified: {name}.img");
            Ok::<(), anyhow::Error>(())
        }));
    }

    let mut failures = Vec::new();
    for result in join_all(tasks).await {
        match result {
            Ok(Ok(())) => {}
            Ok(Err(err)) => failures.push(format!("{err:#}")),
            Err(join_err) => failures.push(format!("Worker panicked: {join_err}")),
        }
    }

    if !failures.is_empty() {
        for msg in &failures {
            eprintln!("Error: {msg}");
        }
        bail!("{} partition(s) failed", failures.len());
    }

    Ok(())
}

#[tokio::main]
async fn main() {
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
        Ok(cfg) => match run(cfg).await {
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
        ])
        .unwrap();

        assert_eq!(cfg.input_dir, Some(PathBuf::from("ota")));
        assert_eq!(cfg.output_dir, PathBuf::from("ota_new"));
        assert_eq!(cfg.payload, PathBuf::from("ota.zip"));
        assert_eq!(cfg.threads, 8);
        assert_eq!(
            cfg.partitions,
            Some(HashSet::from(["boot".to_string(), "init_boot".to_string()]))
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
}
