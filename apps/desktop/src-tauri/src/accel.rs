use crate::vault::{parse_fcs_text_keywords, MAX_FCS_PAR};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum AccelError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid FCS 3.1 binary format: {0}")]
    InvalidFcs(String),
    #[error("invalid binning parameters: {0}")]
    InvalidBinParams(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelInfo {
    pub index: usize,
    pub name: String,
    pub stain: Option<String>,
    pub range: f64,
}

#[derive(Debug, Clone)]
pub struct ParsedFcs31 {
    pub version: String,
    pub event_count: usize,
    pub channels: Vec<ChannelInfo>,
    pub columns: Vec<Vec<f32>>,
    pub keywords: BTreeMap<String, String>,
    pub little_endian: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelSummary {
    pub name: String,
    pub stain: Option<String>,
    pub range: f64,
    pub min: f64,
    pub max: f64,
    pub mean: f64,
    pub std_dev: f64,
    pub finite_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FcsSummary {
    pub version: String,
    pub event_count: usize,
    pub channel_count: usize,
    pub little_endian: bool,
    pub channels: Vec<ChannelSummary>,
    pub spillover: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Bin2DResult {
    pub bins: usize,
    pub x_min: f32,
    pub x_max: f32,
    pub y_min: f32,
    pub y_max: f32,
    pub counts: Vec<u32>,
    pub max_count: u32,
    pub total_binned: u64,
    pub out_of_range: u64,
}

/// Parses an FCS 3.x float32 listmode file from disk using Rayon-parallel column de-interleaving.
pub fn parse_fcs31_file(path: &Path) -> Result<ParsedFcs31, AccelError> {
    let bytes = fs::read(path)?;
    parse_fcs31_bytes(&bytes)
}

/// Parses an FCS 3.x float32 listmode byte buffer into columnar `Vec<Vec<f32>>` in parallel.
pub fn parse_fcs31_bytes(bytes: &[u8]) -> Result<ParsedFcs31, AccelError> {
    if bytes.len() < 58 {
        return Err(AccelError::InvalidFcs(
            "buffer shorter than 58-byte FCS header".to_string(),
        ));
    }

    let version = std::str::from_utf8(&bytes[0..6])
        .map_err(|_| AccelError::InvalidFcs("non-UTF8 FCS version header".to_string()))?
        .trim()
        .to_string();
    if !version.starts_with("FCS") {
        return Err(AccelError::InvalidFcs(format!(
            "unexpected FCS version magic: {version}"
        )));
    }

    let parse_offset = |slice: &[u8]| -> Result<usize, AccelError> {
        let s = std::str::from_utf8(slice)
            .map_err(|_| AccelError::InvalidFcs("invalid ASCII header offset".to_string()))?
            .trim();
        if s.is_empty() {
            return Ok(0);
        }
        s.parse::<usize>()
            .map_err(|_| AccelError::InvalidFcs(format!("invalid numeric offset: {s}")))
    };

    let text_start = parse_offset(&bytes[10..18])?;
    let text_end = parse_offset(&bytes[18..26])?;
    let header_data_start = parse_offset(&bytes[26..34])?;

    if text_end < text_start || text_end >= bytes.len() {
        return Err(AccelError::InvalidFcs(
            "invalid TEXT segment offsets".to_string(),
        ));
    }

    let keywords = parse_fcs_text_keywords(&bytes[text_start..=text_end])
        .map_err(|e| AccelError::InvalidFcs(e.to_string()))?;

    let datatype = keywords
        .get("$DATATYPE")
        .map(|s| s.trim().to_ascii_uppercase())
        .unwrap_or_default();
    if datatype != "F" {
        return Err(AccelError::InvalidFcs(format!(
            "Rayon fast path requires $DATATYPE=F (float32), got '{datatype}'"
        )));
    }

    let mode = keywords
        .get("$MODE")
        .map(|s| s.trim().to_ascii_uppercase())
        .unwrap_or_else(|| "L".to_string());
    if mode != "L" {
        return Err(AccelError::InvalidFcs(format!(
            "unsupported $MODE '{mode}', expected listmode 'L'"
        )));
    }

    let par: usize = keywords
        .get("$PAR")
        .ok_or_else(|| AccelError::InvalidFcs("missing $PAR".to_string()))?
        .trim()
        .parse()
        .map_err(|_| AccelError::InvalidFcs("invalid $PAR".to_string()))?;
    if par == 0 || par > MAX_FCS_PAR {
        return Err(AccelError::InvalidFcs(format!(
            "$PAR must be in 1..={MAX_FCS_PAR}, got {par}"
        )));
    }

    let tot: usize = keywords
        .get("$TOT")
        .ok_or_else(|| AccelError::InvalidFcs("missing $TOT".to_string()))?
        .trim()
        .parse()
        .map_err(|_| AccelError::InvalidFcs("invalid $TOT".to_string()))?;

    let byteord = keywords
        .get("$BYTEORD")
        .map(|s| s.trim())
        .unwrap_or("1,2,3,4");
    let little_endian = match byteord {
        "1,2,3,4" => true,
        "4,3,2,1" => false,
        other => {
            return Err(AccelError::InvalidFcs(format!(
                "unsupported $BYTEORD '{other}'"
            )));
        }
    };

    let data_start = if header_data_start > 0 {
        header_data_start
    } else {
        keywords
            .get("$BEGINDATA")
            .and_then(|s| s.trim().parse::<usize>().ok())
            .unwrap_or(0)
    };

    let stride = par
        .checked_mul(4)
        .ok_or_else(|| AccelError::InvalidFcs("stride overflow".to_string()))?;
    let expected_bytes = tot
        .checked_mul(stride)
        .ok_or_else(|| AccelError::InvalidFcs("DATA byte length overflow".to_string()))?;

    let data_end_exclusive = data_start
        .checked_add(expected_bytes)
        .ok_or_else(|| AccelError::InvalidFcs("DATA offset overflow".to_string()))?;

    if data_end_exclusive > bytes.len() {
        return Err(AccelError::InvalidFcs(format!(
            "DATA segment truncated: need {data_end_exclusive} bytes, file has {}",
            bytes.len()
        )));
    }

    let data_slice = &bytes[data_start..data_end_exclusive];

    let mut channels = Vec::with_capacity(par);
    for i in 1..=par {
        let name = keywords
            .get(&format!("$P{i}N"))
            .cloned()
            .unwrap_or_else(|| format!("P{i}"));
        let stain = keywords.get(&format!("$P{i}S")).cloned();
        let range = keywords
            .get(&format!("$P{i}R"))
            .and_then(|s| s.trim().parse::<f64>().ok())
            .unwrap_or(262_144.0);
        channels.push(ChannelInfo {
            index: i - 1,
            name,
            stain,
            range,
        });
    }

    // Parallel column extraction: each channel thread writes a contiguous Vec<f32> without locking.
    let columns: Vec<Vec<f32>> = (0..par)
        .into_par_iter()
        .map(|col_idx| {
            let mut col = Vec::with_capacity(tot);
            let col_byte_offset = col_idx * 4;
            for event_idx in 0..tot {
                let off = event_idx * stride + col_byte_offset;
                let raw = [
                    data_slice[off],
                    data_slice[off + 1],
                    data_slice[off + 2],
                    data_slice[off + 3],
                ];
                let v = if little_endian {
                    f32::from_le_bytes(raw)
                } else {
                    f32::from_be_bytes(raw)
                };
                col.push(v);
            }
            col
        })
        .collect();

    Ok(ParsedFcs31 {
        version,
        event_count: tot,
        channels,
        columns,
        keywords,
        little_endian,
    })
}

/// Computes per-channel summary statistics in parallel using Rayon.
pub fn summarize_fcs31(parsed: &ParsedFcs31) -> FcsSummary {
    let channel_summaries: Vec<ChannelSummary> = parsed
        .channels
        .par_iter()
        .zip(parsed.columns.par_iter())
        .map(|(meta, col)| {
            let mut min_v = f64::INFINITY;
            let mut max_v = f64::NEG_INFINITY;
            let mut sum = 0.0_f64;
            let mut sum_sq = 0.0_f64;
            let mut count = 0usize;

            for &raw in col {
                let v = raw as f64;
                if v.is_finite() {
                    if v < min_v {
                        min_v = v;
                    }
                    if v > max_v {
                        max_v = v;
                    }
                    sum += v;
                    sum_sq += v * v;
                    count += 1;
                }
            }

            let (min_out, max_out, mean, std_dev) = if count > 0 {
                let mean = sum / (count as f64);
                let var = ((sum_sq / (count as f64)) - mean * mean).max(0.0);
                (min_v, max_v, mean, var.sqrt())
            } else {
                (0.0, 0.0, 0.0, 0.0)
            };

            ChannelSummary {
                name: meta.name.clone(),
                stain: meta.stain.clone(),
                range: meta.range,
                min: min_out,
                max: max_out,
                mean,
                std_dev,
                finite_count: count,
            }
        })
        .collect();

    let spillover = parsed
        .keywords
        .get("$SPILLOVER")
        .or_else(|| parsed.keywords.get("$SPILL"))
        .or_else(|| parsed.keywords.get("SPILL"))
        .cloned();

    FcsSummary {
        version: parsed.version.clone(),
        event_count: parsed.event_count,
        channel_count: parsed.channels.len(),
        little_endian: parsed.little_endian,
        channels: channel_summaries,
        spillover,
    }
}

/// Rayon-parallel 2D density histogram binner (`bins × bins`, e.g. `256×256` or `512×512`).
///
/// Output grid is row-major (`counts[by * bins + bx]`), where `bx ∈ [0, bins)` corresponds
/// to X (`[x_min, x_max]`) and `by ∈ [0, bins)` corresponds to Y (`[y_min, y_max]`).
pub fn bin_2d_parallel(
    x: &[f32],
    y: &[f32],
    mask: Option<&[u8]>,
    bins: usize,
    x_range: Option<(f32, f32)>,
    y_range: Option<(f32, f32)>,
) -> Result<Bin2DResult, AccelError> {
    if x.len() != y.len() {
        return Err(AccelError::InvalidBinParams(format!(
            "x length ({}) != y length ({})",
            x.len(),
            y.len()
        )));
    }
    if let Some(m) = mask {
        if m.len() != x.len() {
            return Err(AccelError::InvalidBinParams(format!(
                "mask length ({}) != event count ({})",
                m.len(),
                x.len()
            )));
        }
    }
    if bins == 0 || bins > 4096 {
        return Err(AccelError::InvalidBinParams(format!(
            "bins must be in 1..=4096, got {bins}"
        )));
    }

    let (x_min, x_max) = match x_range {
        Some((lo, hi)) => {
            if !lo.is_finite() || !hi.is_finite() || hi < lo {
                return Err(AccelError::InvalidBinParams(
                    "x_range must be finite with max >= min".to_string(),
                ));
            }
            (lo, hi)
        }
        None => compute_finite_range(x, mask),
    };

    let (y_min, y_max) = match y_range {
        Some((lo, hi)) => {
            if !lo.is_finite() || !hi.is_finite() || hi < lo {
                return Err(AccelError::InvalidBinParams(
                    "y_range must be finite with max >= min".to_string(),
                ));
            }
            (lo, hi)
        }
        None => compute_finite_range(y, mask),
    };

    let grid_len = bins * bins;
    let x_span = (x_max - x_min) as f64;
    let y_span = (y_max - y_min) as f64;
    let x_scale = if x_span > 0.0 {
        (bins as f64) / x_span
    } else {
        0.0
    };
    let y_scale = if y_span > 0.0 {
        (bins as f64) / y_span
    } else {
        0.0
    };

    const CHUNK_SIZE: usize = 32_768;
    let n = x.len();
    let num_chunks = n.div_ceil(CHUNK_SIZE);

    let (counts, total_binned, out_of_range) = (0..num_chunks)
        .into_par_iter()
        .fold(
            || (vec![0u32; grid_len], 0u64, 0u64),
            |(mut local_counts, mut local_binned, mut local_oor), chunk_idx| {
                let start = chunk_idx * CHUNK_SIZE;
                let end = (start + CHUNK_SIZE).min(n);

                for i in start..end {
                    if let Some(m) = mask {
                        if m[i] == 0 {
                            continue;
                        }
                    }

                    let xv = x[i];
                    let yv = y[i];
                    if !xv.is_finite()
                        || !yv.is_finite()
                        || xv < x_min
                        || xv > x_max
                        || yv < y_min
                        || yv > y_max
                    {
                        local_oor += 1;
                        continue;
                    }

                    let bx = if x_span > 0.0 {
                        (((xv - x_min) as f64 * x_scale).floor() as usize).min(bins - 1)
                    } else {
                        0
                    };
                    let by = if y_span > 0.0 {
                        (((yv - y_min) as f64 * y_scale).floor() as usize).min(bins - 1)
                    } else {
                        0
                    };

                    local_counts[by * bins + bx] += 1;
                    local_binned += 1;
                }

                (local_counts, local_binned, local_oor)
            },
        )
        .reduce(
            || (vec![0u32; grid_len], 0u64, 0u64),
            |(mut acc_counts, acc_binned, acc_oor), (part_counts, part_binned, part_oor)| {
                for (a, b) in acc_counts.iter_mut().zip(part_counts.iter()) {
                    *a += *b;
                }
                (acc_counts, acc_binned + part_binned, acc_oor + part_oor)
            },
        );

    let max_count = counts.iter().copied().max().unwrap_or(0);

    Ok(Bin2DResult {
        bins,
        x_min,
        x_max,
        y_min,
        y_max,
        counts,
        max_count,
        total_binned,
        out_of_range,
    })
}

fn compute_finite_range(values: &[f32], mask: Option<&[u8]>) -> (f32, f32) {
    let (min_v, max_v) = values
        .par_iter()
        .enumerate()
        .fold(
            || (f32::INFINITY, f32::NEG_INFINITY),
            |(lo, hi), (idx, &v)| {
                if let Some(m) = mask {
                    if m[idx] == 0 {
                        return (lo, hi);
                    }
                }
                if v.is_finite() {
                    (lo.min(v), hi.max(v))
                } else {
                    (lo, hi)
                }
            },
        )
        .reduce(
            || (f32::INFINITY, f32::NEG_INFINITY),
            |(lo1, hi1), (lo2, hi2)| (lo1.min(lo2), hi1.max(hi2)),
        );

    if min_v.is_finite() && max_v.is_finite() {
        (min_v, max_v)
    } else {
        (0.0, 1.0)
    }
}

/// Deterministic FCS 3.1 float32 binary encoder used by Rust unit tests to match
/// `@flowcyto/cyto-data`'s `encodeSimpleFcs31` format.
#[cfg(test)]
pub(crate) fn encode_test_fcs31(
    channel_names: &[&str],
    columns: &[Vec<f32>],
    little_endian: bool,
) -> Vec<u8> {
    let par = channel_names.len();
    let tot = columns.first().map(|c| c.len()).unwrap_or(0);
    let delimiter = '/';

    let mut kw: BTreeMap<String, String> = BTreeMap::new();
    kw.insert("$BEGINANALYSIS".into(), "0".into());
    kw.insert("$ENDANALYSIS".into(), "0".into());
    kw.insert("$BEGINSTEXT".into(), "0".into());
    kw.insert("$ENDSTEXT".into(), "0".into());
    kw.insert(
        "$BYTEORD".into(),
        if little_endian {
            "1,2,3,4".into()
        } else {
            "4,3,2,1".into()
        },
    );
    kw.insert("$DATATYPE".into(), "F".into());
    kw.insert("$MODE".into(), "L".into());
    kw.insert("$NEXTDATA".into(), "0".into());
    kw.insert("$PAR".into(), par.to_string());
    kw.insert("$TOT".into(), tot.to_string());
    kw.insert("$SYS".into(), "FlowCyto/Rust Test".into());

    for (i, name) in channel_names.iter().enumerate() {
        let idx = i + 1;
        kw.insert(format!("$P{idx}N"), (*name).to_string());
        kw.insert(format!("$P{idx}B"), "32".into());
        kw.insert(format!("$P{idx}E"), "0,0".into());
        kw.insert(format!("$P{idx}R"), "262144".into());
    }

    let escape = |s: &str| s.replace(delimiter, "//");
    let data_byte_len = tot * par * 4;
    let text_start = 256usize;
    let mut begin_data = 0usize;
    let mut end_data = 0usize;
    let mut text_bytes = Vec::new();

    for _ in 0..3 {
        kw.insert("$BEGINDATA".into(), begin_data.to_string());
        kw.insert("$ENDDATA".into(), end_data.to_string());
        let mut text = String::from("/");
        for (k, v) in &kw {
            text.push_str(&escape(k));
            text.push(delimiter);
            text.push_str(&escape(v));
            text.push(delimiter);
        }
        text_bytes = text.into_bytes();
        let text_end = text_start + text_bytes.len() - 1;
        begin_data = text_end + 1;
        end_data = if data_byte_len > 0 {
            begin_data + data_byte_len - 1
        } else {
            begin_data
        };
    }

    let text_end = text_start + text_bytes.len() - 1;
    let pad8 = |n: usize| -> String {
        let val = if n > 99_999_999 { 0 } else { n };
        format!("{val:>8}")
    };

    let header = format!(
        "FCS3.1    {}{}{}{}{}{}",
        pad8(text_start),
        pad8(text_end),
        pad8(begin_data),
        pad8(end_data),
        pad8(0),
        pad8(0)
    );

    let mut out = vec![b' '; begin_data + data_byte_len];
    out[..header.len()].copy_from_slice(header.as_bytes());
    out[text_start..=text_end].copy_from_slice(&text_bytes);

    let mut off = begin_data;
    for e in 0..tot {
        for col in columns {
            let raw = if little_endian {
                col[e].to_le_bytes()
            } else {
                col[e].to_be_bytes()
            };
            out[off..off + 4].copy_from_slice(&raw);
            off += 4;
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_little_and_big_endian_fcs31_and_unescapes_delimiters() {
        let cols = vec![
            vec![1000.5_f32, 2500.25, -12.75, 262143.0],
            vec![0.0_f32, 42.5, 1024.0, 9999.125],
            vec![1.0_f32, 2.0, 3.0, 4.0],
        ];

        for little in [true, false] {
            let bytes = encode_test_fcs31(&["FSC-A", "CD3-FITC", "Time"], &cols, little);
            let parsed = parse_fcs31_bytes(&bytes).unwrap();
            assert_eq!(parsed.version, "FCS3.1");
            assert_eq!(parsed.event_count, 4);
            assert_eq!(parsed.little_endian, little);
            assert_eq!(parsed.channels.len(), 3);
            assert_eq!(parsed.keywords.get("$SYS").unwrap(), "FlowCyto/Rust Test");
            assert_eq!(parsed.columns, cols);

            let summary = summarize_fcs31(&parsed);
            assert_eq!(summary.event_count, 4);
            assert_eq!(summary.channel_count, 3);
            assert!((summary.channels[2].mean - 2.5).abs() < 1e-12);
            assert!((summary.channels[0].min - (-12.75)).abs() < 1e-6);
            assert!((summary.channels[0].max - 262143.0).abs() < 1e-6);
        }
    }

    #[test]
    fn rayon_bin_2d_matches_sequential_reference_for_256_and_512_grids() {
        // Deterministic LCG generating 200,000 events across multiple Rayon chunks.
        let n = 200_000usize;
        let mut x = Vec::with_capacity(n);
        let mut y = Vec::with_capacity(n);
        let mut mask = Vec::with_capacity(n);
        let mut state: u64 = 0x5EED_F10C_C770_0001;
        let mut next_unit = || -> f32 {
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((state >> 40) as f32) / ((1u32 << 24) as f32)
        };

        for i in 0..n {
            x.push(next_unit() * 100.0);
            y.push(next_unit() * 100.0);
            mask.push(if i % 5 == 0 { 0 } else { 1 });
        }
        // Inject edge and invalid values
        x[1] = 100.0;
        y[1] = 100.0;
        x[2] = f32::NAN;
        y[3] = 150.0;

        for bins in [256usize, 512usize] {
            let par_res = bin_2d_parallel(
                &x,
                &y,
                Some(&mask),
                bins,
                Some((0.0, 100.0)),
                Some((0.0, 100.0)),
            )
            .unwrap();

            // Sequential reference calculation
            let mut ref_counts = vec![0u32; bins * bins];
            let mut ref_binned = 0u64;
            let mut ref_oor = 0u64;
            let scale = (bins as f64) / 100.0;
            for i in 0..n {
                if mask[i] == 0 {
                    continue;
                }
                let xv = x[i];
                let yv = y[i];
                if !xv.is_finite() || !yv.is_finite() || xv < 0.0 || xv > 100.0 || yv < 0.0 || yv > 100.0 {
                    ref_oor += 1;
                    continue;
                }
                let bx = (((xv as f64) * scale).floor() as usize).min(bins - 1);
                let by = (((yv as f64) * scale).floor() as usize).min(bins - 1);
                ref_counts[by * bins + bx] += 1;
                ref_binned += 1;
            }

            assert_eq!(par_res.counts, ref_counts);
            assert_eq!(par_res.total_binned, ref_binned);
            assert_eq!(par_res.out_of_range, ref_oor);
            assert_eq!(par_res.counts.iter().map(|&c| c as u64).sum::<u64>(), ref_binned);
            assert_eq!(par_res.max_count, *ref_counts.iter().max().unwrap());
            // Exact (100.0, 100.0) point landed in top-right bin (bins-1, bins-1).
            assert!(par_res.counts[(bins - 1) * bins + (bins - 1)] >= 1);
        }
    }

    #[test]
    fn bin_2d_rejects_mismatched_lengths_and_handles_constant_axis() {
        assert!(bin_2d_parallel(&[1.0, 2.0], &[1.0], None, 256, None, None).is_err());
        assert!(bin_2d_parallel(&[1.0], &[1.0], None, 0, None, None).is_err());

        let const_res = bin_2d_parallel(&[5.0, 5.0, 5.0], &[2.0, 2.0, 2.0], None, 16, None, None).unwrap();
        assert_eq!(const_res.total_binned, 3);
        assert_eq!(const_res.counts[0], 3);
        assert_eq!(const_res.max_count, 3);
    }

    #[test]
    fn parses_fcs31_when_header_data_offset_falls_back_to_begindata_keyword() {
        let cols = vec![vec![12.5_f32, 25.0], vec![99.0_f32, 101.0]];
        let mut bytes = encode_test_fcs31(&["FSC-A", "SSC-A"], &cols, true);
        // Zero out the 8-byte header DATA start/end offsets (bytes 26..42) as required for >99MB FCS files.
        bytes[26..42].copy_from_slice(b"       0       0");

        let parsed = parse_fcs31_bytes(&bytes).unwrap();
        assert_eq!(parsed.event_count, 2);
        assert_eq!(parsed.columns, cols);
    }

    #[test]
    fn rejects_excessive_par_zero_par_and_data_bounds_before_allocating() {
        let make_raw_fcs = |text: &str| -> Vec<u8> {
            let text_start = 64usize;
            let text_bytes = text.as_bytes();
            let text_end = text_start + text_bytes.len() - 1;
            let header = format!(
                "FCS3.1    {:>8}{:>8}{:>8}{:>8}{:>8}{:>8}",
                text_start, text_end, 0, 0, 0, 0
            );
            let mut buf = vec![b' '; text_end + 1];
            buf[..header.len()].copy_from_slice(header.as_bytes());
            buf[text_start..=text_end].copy_from_slice(text_bytes);
            buf
        };

        // $PAR > 4096 with $TOT = 0 must be rejected before Vec::with_capacity(par).
        let huge_par = make_raw_fcs("/$DATATYPE/F/$MODE/L/$PAR/4097/$TOT/0/$BEGINDATA/64/");
        assert!(matches!(
            parse_fcs31_bytes(&huge_par),
            Err(AccelError::InvalidFcs(_))
        ));

        let absurd_par =
            make_raw_fcs("/$DATATYPE/F/$MODE/L/$PAR/1000000000/$TOT/0/$BEGINDATA/64/");
        assert!(matches!(
            parse_fcs31_bytes(&absurd_par),
            Err(AccelError::InvalidFcs(_))
        ));

        // $PAR == 0 must be rejected.
        let zero_par = make_raw_fcs("/$DATATYPE/F/$MODE/L/$PAR/0/$TOT/0/$BEGINDATA/64/");
        assert!(matches!(
            parse_fcs31_bytes(&zero_par),
            Err(AccelError::InvalidFcs(_))
        ));

        // $PAR * $TOT overflow must be rejected cleanly.
        let overflow_tot = make_raw_fcs(&format!(
            "/$DATATYPE/F/$MODE/L/$PAR/16/$TOT/{}/$BEGINDATA/64/",
            usize::MAX
        ));
        assert!(matches!(
            parse_fcs31_bytes(&overflow_tot),
            Err(AccelError::InvalidFcs(_))
        ));

        // Truncated DATA must be rejected before allocating column vectors.
        let truncated = make_raw_fcs("/$DATATYPE/F/$MODE/L/$PAR/4/$TOT/100000/$BEGINDATA/64/");
        assert!(matches!(
            parse_fcs31_bytes(&truncated),
            Err(AccelError::InvalidFcs(_))
        ));
    }
}
