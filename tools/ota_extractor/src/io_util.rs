// SPDX-FileCopyrightText: spike0en
// SPDX-License-Identifier: Apache-2.0

use crate::proto::Extent;
use anyhow::{Context, Result, bail};
use memmap2::Mmap;
use std::borrow::Cow;
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::Path;

static ZERO_CHUNK: [u8; 64 * 1024] = [0u8; 64 * 1024];

#[cfg(unix)]
pub fn read_exact_at(file: &File, mut buf: &mut [u8], mut offset: u64) -> io::Result<()> {
    use std::os::unix::fs::FileExt;
    while !buf.is_empty() {
        let n = file.read_at(buf, offset)?;
        if n == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "unexpected EOF during read_at",
            ));
        }
        buf = &mut buf[n..];
        offset += n as u64;
    }
    Ok(())
}

#[cfg(unix)]
pub fn write_all_at(file: &File, mut buf: &[u8], mut offset: u64) -> io::Result<()> {
    use std::os::unix::fs::FileExt;
    while !buf.is_empty() {
        let n = file.write_at(buf, offset)?;
        if n == 0 {
            return Err(io::Error::new(
                io::ErrorKind::WriteZero,
                "zero-byte write during write_at",
            ));
        }
        buf = &buf[n..];
        offset += n as u64;
    }
    Ok(())
}

#[cfg(windows)]
pub fn read_exact_at(file: &File, mut buf: &mut [u8], mut offset: u64) -> io::Result<()> {
    use std::os::windows::fs::FileExt;
    while !buf.is_empty() {
        let n = file.seek_read(buf, offset)?;
        if n == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "unexpected EOF during seek_read",
            ));
        }
        buf = &mut buf[n..];
        offset += n as u64;
    }
    Ok(())
}

#[cfg(windows)]
pub fn write_all_at(file: &File, mut buf: &[u8], mut offset: u64) -> io::Result<()> {
    use std::os::windows::fs::FileExt;
    while !buf.is_empty() {
        let n = file.seek_write(buf, offset)?;
        if n == 0 {
            return Err(io::Error::new(
                io::ErrorKind::WriteZero,
                "zero-byte write during seek_write",
            ));
        }
        buf = &buf[n..];
        offset += n as u64;
    }
    Ok(())
}

pub fn copy_file_span(
    src: &File,
    mut src_off: u64,
    dst: &File,
    mut dst_off: u64,
    mut len: u64,
    scratch: &mut [u8],
) -> io::Result<()> {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::io::AsRawFd;
        let src_fd = src.as_raw_fd();
        let dst_fd = dst.as_raw_fd();
        while len > 0 {
            let mut s_off = i64::try_from(src_off).unwrap_or(i64::MAX);
            let mut d_off = i64::try_from(dst_off).unwrap_or(i64::MAX);
            let chunk = usize::try_from(len.min(1 << 30)).unwrap_or(1 << 30);
            // SAFETY: Valid file descriptors and aligned i64 offsets for copy_file_range.
            let ret = unsafe {
                libc::copy_file_range(src_fd, &mut s_off, dst_fd, &mut d_off, chunk, 0)
            };
            if ret > 0 {
                let copied = ret as u64;
                src_off += copied;
                dst_off += copied;
                len -= copied;
                continue;
            }
            if ret == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "unexpected EOF during copy_file_range",
                ));
            }
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            // Fall back to userspace pread/pwrite on EXDEV/ENOSYS/EINVAL/EOPNOTSUPP.
            break;
        }
        if len == 0 {
            return Ok(());
        }
    }

    while len > 0 {
        let take = usize::try_from(len.min(scratch.len() as u64)).unwrap_or(scratch.len());
        read_exact_at(src, &mut scratch[..take], src_off)?;
        write_all_at(dst, &scratch[..take], dst_off)?;
        src_off += take as u64;
        dst_off += take as u64;
        len -= take as u64;
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub fn fadvise_dontneed(file: &File, offset: u64, len: u64) {
    use std::os::unix::io::AsRawFd;
    if let (Ok(off), Ok(l)) = (i64::try_from(offset), i64::try_from(len)) {
        // SAFETY: Advisory hint on a valid open file descriptor.
        unsafe {
            libc::posix_fadvise(file.as_raw_fd(), off, l, libc::POSIX_FADV_DONTNEED);
        }
    }
}

#[cfg(not(target_os = "linux"))]
pub fn fadvise_dontneed(_file: &File, _offset: u64, _len: u64) {}

pub enum PayloadSource {
    Mmap(Mmap),
    File { file: File, len: u64 },
}

impl PayloadSource {
    pub fn open(path: &Path) -> Result<Self> {
        let file =
            File::open(path).with_context(|| format!("Failed to open {}", path.display()))?;
        let len = file
            .metadata()
            .with_context(|| format!("Failed to stat {}", path.display()))?
            .len();

        // SAFETY: The OTA archive or payload.bin is opened read-only and owned exclusively
        // by this extraction run until the process exits.
        if len > 0
            && let Ok(mmap) = unsafe { Mmap::map(&file) }
        {
            return Ok(Self::Mmap(mmap));
        }
        Ok(Self::File { file, len })
    }

    pub fn len(&self) -> u64 {
        match self {
            Self::Mmap(m) => m.len() as u64,
            Self::File { len, .. } => *len,
        }
    }

    pub fn read_slice(&self, offset: u64, length: u64) -> Result<Cow<'_, [u8]>> {
        let end = offset
            .checked_add(length)
            .context("Payload slice offset overflow")?;
        if end > self.len() {
            bail!(
                "Payload slice [{offset}..{end}) exceeds file size {}",
                self.len()
            );
        }
        match self {
            Self::Mmap(m) => {
                let start = usize::try_from(offset).context("offset exceeds usize")?;
                let end_u = usize::try_from(end).context("end exceeds usize")?;
                Ok(Cow::Borrowed(&m[start..end_u]))
            }
            Self::File { file, .. } => {
                let len_u = usize::try_from(length).context("length exceeds usize")?;
                let mut buf = vec![0u8; len_u];
                read_exact_at(file, &mut buf, offset)?;
                Ok(Cow::Owned(buf))
            }
        }
    }

    pub fn read_exact_at(&self, buf: &mut [u8], offset: u64) -> Result<()> {
        let end = offset
            .checked_add(buf.len() as u64)
            .context("Payload read offset overflow")?;
        if end > self.len() {
            bail!(
                "Payload read [{offset}..{end}) exceeds file size {}",
                self.len()
            );
        }
        match self {
            Self::Mmap(m) => {
                let start = usize::try_from(offset).context("offset exceeds usize")?;
                let end_u = usize::try_from(end).context("end exceeds usize")?;
                buf.copy_from_slice(&m[start..end_u]);
                Ok(())
            }
            Self::File { file, .. } => Ok(read_exact_at(file, buf, offset)?),
        }
    }
}

pub fn total_extent_bytes(extents: &[Extent], block_size: u64) -> Result<u64> {
    let mut total = 0u64;
    for ext in extents {
        let bytes = ext
            .num_blocks
            .unwrap_or(0)
            .checked_mul(block_size)
            .context("Extent byte length overflow")?;
        total = total.checked_add(bytes).context("Total extent bytes overflow")?;
    }
    Ok(total)
}

#[derive(Clone, Copy, Debug)]
struct ByteRun {
    offset: u64,
    len: u64,
}

fn coalesce_extents(extents: &[Extent], block_size: u64) -> io::Result<Vec<ByteRun>> {
    let mut runs: Vec<ByteRun> = Vec::with_capacity(extents.len());
    for ext in extents {
        let blocks = ext.num_blocks.unwrap_or(0);
        if blocks == 0 {
            continue;
        }
        let start = ext
            .start_block
            .unwrap_or(0)
            .checked_mul(block_size)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "extent offset overflow"))?;
        let len = blocks
            .checked_mul(block_size)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "extent length overflow"))?;
        if let Some(last) = runs.last_mut()
            && last.offset + last.len == start
        {
            last.len += len;
        } else {
            runs.push(ByteRun { offset: start, len });
        }
    }
    Ok(runs)
}

pub struct ExtentReader<'a> {
    file: &'a File,
    runs: Vec<ByteRun>,
    run_idx: usize,
    pos_in_run: u64,
}

impl<'a> ExtentReader<'a> {
    pub fn new(file: &'a File, extents: &[Extent], block_size: u64) -> io::Result<Self> {
        Ok(Self {
            file,
            runs: coalesce_extents(extents, block_size)?,
            run_idx: 0,
            pos_in_run: 0,
        })
    }

    pub fn read_all_into(&mut self, out: &mut Vec<u8>) -> io::Result<()> {
        let total: u64 = self.runs.iter().map(|r| r.len).sum();
        let total_usize = usize::try_from(total)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "extent exceeds usize"))?;
        out.clear();
        out.resize(total_usize, 0);
        let mut cursor = 0usize;
        for run in &self.runs {
            let len = usize::try_from(run.len).map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidInput, "extent run exceeds usize")
            })?;
            read_exact_at(self.file, &mut out[cursor..cursor + len], run.offset)?;
            cursor += len;
        }
        self.run_idx = self.runs.len();
        self.pos_in_run = 0;
        Ok(())
    }
}

impl Read for ExtentReader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        while self.run_idx < self.runs.len() {
            let run = self.runs[self.run_idx];
            let rem = run.len - self.pos_in_run;
            if rem == 0 {
                self.run_idx += 1;
                self.pos_in_run = 0;
                continue;
            }
            let take = usize::try_from(rem.min(buf.len() as u64)).unwrap_or(buf.len());
            read_exact_at(self.file, &mut buf[..take], run.offset + self.pos_in_run)?;
            self.pos_in_run += take as u64;
            return Ok(take);
        }
        Ok(0)
    }
}

pub struct ExtentWriter<'a> {
    file: &'a File,
    runs: Vec<ByteRun>,
    run_idx: usize,
    pos_in_run: u64,
    total_capacity: u64,
    written: u64,
}

impl<'a> ExtentWriter<'a> {
    pub fn new(file: &'a File, extents: &[Extent], block_size: u64) -> io::Result<Self> {
        let runs = coalesce_extents(extents, block_size)?;
        let total_capacity = runs.iter().map(|r| r.len).sum();
        Ok(Self {
            file,
            runs,
            run_idx: 0,
            pos_in_run: 0,
            total_capacity,
            written: 0,
        })
    }

    pub fn remaining(&self) -> u64 {
        self.total_capacity - self.written
    }

    pub fn zero_pad_remaining(&mut self) -> io::Result<()> {
        while self.remaining() > 0 {
            let chunk = usize::try_from(self.remaining().min(ZERO_CHUNK.len() as u64))
                .unwrap_or(ZERO_CHUNK.len());
            self.write_all(&ZERO_CHUNK[..chunk])?;
        }
        Ok(())
    }

    pub fn write_zeros(&mut self) -> io::Result<()> {
        self.zero_pad_remaining()
    }
}

impl Write for ExtentWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        while self.run_idx < self.runs.len() {
            let run = self.runs[self.run_idx];
            let rem = run.len - self.pos_in_run;
            if rem == 0 {
                self.run_idx += 1;
                self.pos_in_run = 0;
                continue;
            }
            let take = usize::try_from(rem.min(buf.len() as u64)).unwrap_or(buf.len());
            write_all_at(self.file, &buf[..take], run.offset + self.pos_in_run)?;
            self.pos_in_run += take as u64;
            self.written += take as u64;
            return Ok(take);
        }
        Err(io::Error::new(
            io::ErrorKind::WriteZero,
            format!(
                "operation output exceeds destination extent capacity ({} bytes)",
                self.total_capacity
            ),
        ))
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}
