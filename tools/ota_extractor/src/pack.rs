// SPDX-FileCopyrightText: spike0en
// SPDX-License-Identifier: Apache-2.0

use anyhow::{Context, Result, bail};
use std::fs::{self, File};
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use tar::{Builder, HeaderMode};
use zstd::stream::write::Encoder;

const MIB: u64 = 1024 * 1024;
const WRITE_BUF_BYTES: usize = 4 * 1024 * 1024;
const TAR_FEED_BUF_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub struct PackConfig {
    pub input_dir: PathBuf,
    pub output: PathBuf,
    pub level: i32,
    pub threads: u32,
    pub split_mib: u64,
    pub window_log: u32,
    pub prune: bool,
}

pub fn parse_pack_args<I>(args: I) -> Result<PackConfig>
where
    I: IntoIterator<Item = String>,
{
    let mut input_dir: Option<PathBuf> = None;
    let mut output: Option<PathBuf> = None;
    let mut level: i32 = 6;
    let mut threads: Option<u32> = None;
    let mut split_mib: u64 = 0;
    let mut window_log: u32 = 0;
    let mut prune = false;

    let mut iter = args.into_iter();
    while let Some(flag) = iter.next() {
        match flag.as_str() {
            "-input_dir" | "--input_dir" => {
                let val = iter.next().context("Missing value for -input_dir")?;
                input_dir = Some(PathBuf::from(val));
            }
            "-output" | "--output" | "-o" => {
                let val = iter.next().context("Missing value for -output")?;
                output = Some(PathBuf::from(val));
            }
            "-level" | "--level" => {
                let val = iter.next().context("Missing value for -level")?;
                level = val.parse().context("Invalid integer for -level")?;
            }
            "-threads" | "--threads" | "-t" => {
                let val = iter.next().context("Missing value for -threads")?;
                let n: u32 = val.parse().context("Invalid integer for -threads")?;
                if n == 0 {
                    bail!("-threads must be >= 1");
                }
                threads = Some(n);
            }
            "-split_mib" | "--split_mib" => {
                let val = iter.next().context("Missing value for -split_mib")?;
                split_mib = val.parse().context("Invalid integer for -split_mib")?;
            }
            "-window_log" | "--window_log" => {
                let val = iter.next().context("Missing value for -window_log")?;
                window_log = val.parse().context("Invalid integer for -window_log")?;
            }
            "-prune" | "--prune" => {
                prune = true;
            }
            "-h" | "--help" => {
                println!(
                    "Usage: ota_extractor pack -input_dir <DIR> -output <FILE> [-level <N>] [-threads <N>] [-split_mib <N>] [-window_log <N>] [-prune]"
                );
                std::process::exit(0);
            }
            other => bail!("Unknown pack argument: {other}"),
        }
    }

    let default_threads = std::thread::available_parallelism()
        .map(|n| u32::try_from(n.get()).unwrap_or(4))
        .unwrap_or(4);

    Ok(PackConfig {
        input_dir: input_dir.context("Missing required -input_dir <DIR>")?,
        output: output.context("Missing required -output <FILE>")?,
        level,
        threads: threads.unwrap_or(default_threads),
        split_mib,
        window_log,
        prune,
    })
}

struct SplitWriter {
    base_path: PathBuf,
    split_bytes: u64,
    part_index: usize,
    written_in_part: u64,
    total_written: u64,
    current: Option<BufWriter<File>>,
}

impl SplitWriter {
    fn new(base_path: PathBuf, split_bytes: u64) -> Result<Self> {
        if let Some(parent) = base_path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent)?;
        }
        let mut writer = Self {
            base_path,
            split_bytes,
            part_index: 0,
            written_in_part: 0,
            total_written: 0,
            current: None,
        };
        writer.open_next_part()?;
        Ok(writer)
    }

    fn part_path(&self, idx: usize) -> PathBuf {
        if self.split_bytes == 0 {
            self.base_path.clone()
        } else {
            PathBuf::from(format!("{}.{:03}", self.base_path.display(), idx))
        }
    }

    fn open_next_part(&mut self) -> io::Result<()> {
        if let Some(mut old) = self.current.take() {
            old.flush()?;
        }
        self.part_index += 1;
        let path = self.part_path(self.part_index);
        let file = File::create(path)?;
        self.current = Some(BufWriter::with_capacity(WRITE_BUF_BYTES, file));
        self.written_in_part = 0;
        Ok(())
    }

    fn finish(mut self) -> Result<(usize, u64)> {
        if let Some(mut w) = self.current.take() {
            w.flush()?;
        }
        if self.split_bytes > 0 && self.part_index == 1 {
            let single_part = self.part_path(1);
            fs::rename(&single_part, &self.base_path).with_context(|| {
                format!(
                    "Failed to rename single split part {} to {}",
                    single_part.display(),
                    self.base_path.display()
                )
            })?;
        }
        Ok((self.part_index, self.total_written))
    }
}

impl Write for SplitWriter {
    fn write(&mut self, mut buf: &[u8]) -> io::Result<usize> {
        let orig_len = buf.len();
        while !buf.is_empty() {
            if self.split_bytes > 0 && self.written_in_part >= self.split_bytes {
                self.open_next_part()?;
            }
            let room = if self.split_bytes > 0 {
                usize::try_from(self.split_bytes - self.written_in_part).unwrap_or(usize::MAX)
            } else {
                buf.len()
            };
            let chunk_len = buf.len().min(room);
            let writer = self.current.as_mut().expect("active split writer");
            let n = writer.write(&buf[..chunk_len])?;
            if n == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "zero-byte write to archive part",
                ));
            }
            self.written_in_part += n as u64;
            self.total_written += n as u64;
            buf = &buf[n..];
        }
        Ok(orig_len)
    }

    fn flush(&mut self) -> io::Result<()> {
        if let Some(w) = self.current.as_mut() {
            w.flush()?;
        }
        Ok(())
    }
}

fn collect_sorted_files(dir: &Path) -> Result<Vec<PathBuf>> {
    let mut files = Vec::new();
    for entry in fs::read_dir(dir).with_context(|| format!("Failed to read {}", dir.display()))? {
        let entry = entry?;
        let path = entry.path();
        if path.is_file() {
            files.push(path);
        }
    }
    files.sort_by(|a, b| {
        let a_name = a.file_name().and_then(|s| s.to_str()).unwrap_or("");
        let b_name = b.file_name().and_then(|s| s.to_str()).unwrap_or("");
        let a_notice = a_name == "spike0en_nothing_archive.txt";
        let b_notice = b_name == "spike0en_nothing_archive.txt";
        b_notice.cmp(&a_notice).then_with(|| a_name.cmp(b_name))
    });
    Ok(files)
}

pub fn run_pack(cfg: PackConfig) -> Result<()> {
    let files = collect_sorted_files(&cfg.input_dir)?;
    if files.is_empty() {
        bail!("No files found in {}", cfg.input_dir.display());
    }

    let split_bytes = cfg.split_mib.saturating_mul(MIB);
    let sink = SplitWriter::new(cfg.output.clone(), split_bytes)?;
    let mut encoder = Encoder::new(sink, cfg.level)?;
    // Cap multithread workers when LDM window is large to avoid multi-GB RSS spikes on high-core nodes.
    let zstd_threads = if cfg.window_log >= 26 {
        cfg.threads.min(16)
    } else {
        cfg.threads.min(32)
    };
    encoder.multithread(zstd_threads)?;
    if cfg.window_log > 0 {
        encoder.long_distance_matching(true)?;
        encoder.window_log(cfg.window_log)?;
    }

    // Batch tar's internal 8 KiB io::copy writes into 4 MiB chunks before crossing libzstd FFI.
    let buffered_encoder = BufWriter::with_capacity(TAR_FEED_BUF_BYTES, encoder);
    let mut builder = Builder::new(buffered_encoder);
    builder.mode(HeaderMode::Deterministic);

    let mut total_input_bytes = 0u64;
    for path in &files {
        let file_name = path
            .file_name()
            .with_context(|| format!("Invalid filename: {}", path.display()))?;
        total_input_bytes += fs::metadata(path)?.len();
        builder
            .append_path_with_name(path, file_name)
            .with_context(|| format!("Failed to archive {}", path.display()))?;
        if cfg.prune {
            fs::remove_file(path)
                .with_context(|| format!("Failed to prune {}", path.display()))?;
        }
    }

    let mut buffered_encoder = builder.into_inner()?;
    buffered_encoder.flush()?;
    let encoder = buffered_encoder
        .into_inner()
        .map_err(|e| anyhow::anyhow!("Failed flushing tar buffer into zstd encoder: {}", e.error()))?;
    let sink = encoder.finish()?;
    let (parts, total_out) = sink.finish()?;

    if cfg.prune && fs::read_dir(&cfg.input_dir)?.next().is_none() {
        let _ = fs::remove_dir(&cfg.input_dir);
    }

    println!(
        "Packed {} files ({:.1} MiB -> {:.1} MiB across {} part(s)) into {}",
        files.len(),
        total_input_bytes as f64 / MIB as f64,
        total_out as f64 / MIB as f64,
        parts,
        cfg.output.display()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_pack_flags() {
        let cfg = parse_pack_args([
            "-input_dir".into(),
            "dyn".into(),
            "-output".into(),
            "out/test.tar.zst".into(),
            "-level".into(),
            "6".into(),
            "-threads".into(),
            "4".into(),
            "-split_mib".into(),
            "1950".into(),
            "-window_log".into(),
            "25".into(),
            "-prune".into(),
        ])
        .unwrap();

        assert_eq!(cfg.input_dir, PathBuf::from("dyn"));
        assert_eq!(cfg.output, PathBuf::from("out/test.tar.zst"));
        assert_eq!(cfg.level, 6);
        assert_eq!(cfg.threads, 4);
        assert_eq!(cfg.split_mib, 1950);
        assert_eq!(cfg.window_log, 25);
        assert!(cfg.prune);
    }

    #[test]
    fn packs_and_splits_tar_zst_roundtrip() {
        let base = std::env::temp_dir().join(format!("ota_pack_test_{}", std::process::id()));
        let in_dir = base.join("in");
        let out_file = base.join("out.tar.zst");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&in_dir).unwrap();

        let payload_a = vec![0x5Au8; 1_500_000];
        let payload_b = (0..1_500_000usize).map(|i| (i % 251) as u8).collect::<Vec<_>>();
        fs::write(in_dir.join("a.img"), &payload_a).unwrap();
        fs::write(in_dir.join("b.img"), &payload_b).unwrap();
        fs::write(in_dir.join("spike0en_nothing_archive.txt"), b"notice").unwrap();

        run_pack(PackConfig {
            input_dir: in_dir.clone(),
            output: out_file.clone(),
            level: 3,
            threads: 4,
            split_mib: 1,
            window_log: 25,
            prune: true,
        })
        .unwrap();

        assert!(!in_dir.exists());

        let mut combined = Vec::new();
        if out_file.exists() {
            combined = fs::read(&out_file).unwrap();
        } else {
            for idx in 1.. {
                let part = PathBuf::from(format!("{}.{:03}", out_file.display(), idx));
                if !part.exists() {
                    break;
                }
                assert!(fs::metadata(&part).unwrap().len() <= MIB);
                combined.extend_from_slice(&fs::read(&part).unwrap());
            }
        }

        let decoder = zstd::stream::read::Decoder::new(&combined[..]).unwrap();
        let mut archive = tar::Archive::new(decoder);
        let mut names = Vec::new();
        for entry in archive.entries().unwrap() {
            let entry = entry.unwrap();
            names.push(entry.path().unwrap().to_string_lossy().into_owned());
        }
        assert_eq!(names, vec!["spike0en_nothing_archive.txt", "a.img", "b.img"]);

        let _ = fs::remove_dir_all(&base);
    }
}
