// SPDX-FileCopyrightText: spike0en
// SPDX-License-Identifier: Apache-2.0

use crate::io_util::PayloadSource;
use anyhow::{Result, bail};

const EOCD_SIG: [u8; 4] = [0x50, 0x4b, 0x05, 0x06];
const ZIP64_LOCATOR_SIG: [u8; 4] = [0x50, 0x4b, 0x06, 0x07];
const ZIP64_EOCD_SIG: [u8; 4] = [0x50, 0x4b, 0x06, 0x06];
const CD_ENTRY_SIG: [u8; 4] = [0x50, 0x4b, 0x01, 0x02];
const LFH_SIG: [u8; 4] = [0x50, 0x4b, 0x03, 0x04];
const PAYLOAD_MAGIC: &[u8; 4] = b"CrAU";
const MAX_EOCD_SEARCH: u64 = 65_557;

#[inline]
fn read_u16_le(b: &[u8]) -> u16 {
    u16::from_le_bytes([b[0], b[1]])
}

#[inline]
fn read_u32_le(b: &[u8]) -> u32 {
    u32::from_le_bytes([b[0], b[1], b[2], b[3]])
}

#[inline]
fn read_u64_le(b: &[u8]) -> u64 {
    u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]])
}

pub fn find_payload_in_zip(source: &PayloadSource) -> Result<(u64, u64)> {
    let file_len = source.len();
    if file_len < 22 {
        bail!("ZIP archive too small ({file_len} bytes)");
    }

    let search_len = file_len.min(MAX_EOCD_SEARCH);
    let search_start = file_len - search_len;
    let tail = source.read_slice(search_start, search_len)?;

    let eocd_rel = (0..=tail.len() - 22)
        .rev()
        .find(|&i| tail[i..i + 4] == EOCD_SIG && {
            let comment_len = usize::from(read_u16_le(&tail[i + 20..i + 22]));
            i + 22 + comment_len == tail.len()
        })
        .ok_or_else(|| anyhow::anyhow!("ZIP End of Central Directory not found"))?;

    let eocd = &tail[eocd_rel..];
    let eocd_abs = search_start + eocd_rel as u64;

    let mut num_entries = u64::from(read_u16_le(&eocd[10..12]));
    let mut cd_size = u64::from(read_u32_le(&eocd[12..16]));
    let mut cd_offset = u64::from(read_u32_le(&eocd[16..20]));

    let needs_zip64 =
        num_entries == 0xFFFF || cd_size == 0xFFFF_FFFF || cd_offset == 0xFFFF_FFFF;
    if needs_zip64 {
        if eocd_abs < 20 {
            bail!("ZIP64 EOCD locator out of bounds");
        }
        let loc = source.read_slice(eocd_abs - 20, 20)?;
        if loc[0..4] != ZIP64_LOCATOR_SIG {
            bail!("ZIP64 EOCD locator signature missing");
        }
        let z64_eocd_offset = read_u64_le(&loc[8..16]);
        let z64 = source.read_slice(z64_eocd_offset, 56)?;
        if z64[0..4] != ZIP64_EOCD_SIG {
            bail!("ZIP64 EOCD record signature missing");
        }
        num_entries = read_u64_le(&z64[32..40]);
        cd_size = read_u64_le(&z64[40..48]);
        cd_offset = read_u64_le(&z64[48..56]);
    }

    let cd = source.read_slice(cd_offset, cd_size)?;
    let mut pos = 0usize;
    for _ in 0..num_entries {
        if pos + 46 > cd.len() || cd[pos..pos + 4] != CD_ENTRY_SIG {
            bail!("Corrupt ZIP Central Directory entry at offset {}", cd_offset + pos as u64);
        }
        let method = read_u16_le(&cd[pos + 10..pos + 12]);
        let mut comp_size = u64::from(read_u32_le(&cd[pos + 20..pos + 24]));
        let mut uncomp_size = u64::from(read_u32_le(&cd[pos + 24..pos + 28]));
        let name_len = usize::from(read_u16_le(&cd[pos + 28..pos + 30]));
        let extra_len = usize::from(read_u16_le(&cd[pos + 30..pos + 32]));
        let comment_len = usize::from(read_u16_le(&cd[pos + 32..pos + 34]));
        let mut lfh_offset = u64::from(read_u32_le(&cd[pos + 42..pos + 46]));

        let name_start = pos + 46;
        let name_end = name_start + name_len;
        let extra_end = name_end + extra_len;
        let entry_end = extra_end + comment_len;
        if entry_end > cd.len() {
            bail!("Truncated ZIP Central Directory entry");
        }

        let name = std::str::from_utf8(&cd[name_start..name_end]).unwrap_or("");
        if name == "payload.bin" || name.ends_with("/payload.bin") {
            if method != 0 {
                bail!("payload.bin inside ZIP is compressed (method {method}); expected stored (0)");
            }
            if uncomp_size == 0xFFFF_FFFF
                || comp_size == 0xFFFF_FFFF
                || lfh_offset == 0xFFFF_FFFF
            {
                parse_zip64_extra(
                    &cd[name_end..extra_end],
                    &mut uncomp_size,
                    &mut comp_size,
                    &mut lfh_offset,
                )?;
            }

            let lfh = source.read_slice(lfh_offset, 30)?;
            if lfh[0..4] != LFH_SIG {
                bail!("Invalid ZIP Local File Header signature for payload.bin");
            }
            let lfh_method = read_u16_le(&lfh[8..10]);
            if lfh_method != 0 {
                bail!("payload.bin Local File Header reports compression method {lfh_method}");
            }
            let lfh_name_len = u64::from(read_u16_le(&lfh[26..28]));
            let lfh_extra_len = u64::from(read_u16_le(&lfh[28..30]));
            let data_offset = lfh_offset + 30 + lfh_name_len + lfh_extra_len;

            let magic = source.read_slice(data_offset, 4)?;
            if magic.as_ref() != PAYLOAD_MAGIC {
                bail!("payload.bin inside ZIP does not start with CrAU magic");
            }
            return Ok((data_offset, uncomp_size));
        }

        pos = entry_end;
    }

    bail!("payload.bin not found in ZIP archive")
}

fn parse_zip64_extra(
    extra: &[u8],
    uncomp_size: &mut u64,
    comp_size: &mut u64,
    lfh_offset: &mut u64,
) -> Result<()> {
    let mut pos = 0usize;
    while pos + 4 <= extra.len() {
        let tag = read_u16_le(&extra[pos..pos + 2]);
        let size = usize::from(read_u16_le(&extra[pos + 2..pos + 4]));
        pos += 4;
        if pos + size > extra.len() {
            break;
        }
        if tag == 0x0001 {
            let mut field = &extra[pos..pos + size];
            if *uncomp_size == 0xFFFF_FFFF && field.len() >= 8 {
                *uncomp_size = read_u64_le(field);
                field = &field[8..];
            }
            if *comp_size == 0xFFFF_FFFF && field.len() >= 8 {
                *comp_size = read_u64_le(field);
                field = &field[8..];
            }
            if *lfh_offset == 0xFFFF_FFFF && field.len() >= 8 {
                *lfh_offset = read_u64_le(field);
            }
            return Ok(());
        }
        pos += size;
    }
    bail!("Missing ZIP64 extra field for payload.bin")
}
