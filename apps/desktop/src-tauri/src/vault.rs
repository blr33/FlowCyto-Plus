use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::UNIX_EPOCH;
use thiserror::Error;

static TMP_COUNTER: AtomicU64 = AtomicU64::new(1);

pub const MAX_FCS_PAR: usize = 4096;
pub const MAX_FCS_TEXT_BYTES: u64 = 16 * 1024 * 1024;

fn validate_workspace_extension(path: &Path) -> Result<(), VaultError> {
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| {
            VaultError::InvalidPath(format!(
                "workspace file must end with .flowcyto.json: {}",
                path.display()
            ))
        })?;
    let lower = file_name.to_ascii_lowercase();
    if !lower.ends_with(".flowcyto.json") || lower == ".flowcyto.json" {
        return Err(VaultError::InvalidPath(format!(
            "workspace file must end with .flowcyto.json: {}",
            path.display()
        )));
    }
    Ok(())
}

#[derive(Debug, Error)]
pub enum VaultError {
    #[error("path escapes vault boundary: {0}")]
    OutsideVault(String),
    #[error("invalid vault path: {0}")]
    InvalidPath(String),
    #[error("vault entry not found: {0}")]
    NotFound(String),
    #[error("invalid FCS stream header: {0}")]
    FcsFormat(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileEntry {
    pub relative_path: String,
    pub extension: String,
    pub size_bytes: u64,
    pub modified_unix_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FcsStreamHeader {
    pub version: String,
    pub event_count: usize,
    pub channel_count: usize,
    pub channel_names: Vec<String>,
    pub channel_stains: Vec<Option<String>>,
    pub little_endian: bool,
    pub data_start: u64,
    pub data_end: u64,
    pub keywords: BTreeMap<String, String>,
}

/// Streaming FCS 3.x float32 reader backed by a buffered file handle so multi-million-event
/// datasets can be processed incrementally without loading the entire file into RAM.
pub struct FcsStreamReader {
    reader: BufReader<File>,
    header: FcsStreamHeader,
    events_read: usize,
}

impl FcsStreamReader {
    pub fn header(&self) -> &FcsStreamHeader {
        &self.header
    }

    pub fn events_read(&self) -> usize {
        self.events_read
    }

    pub fn remaining_events(&self) -> usize {
        self.header.event_count.saturating_sub(self.events_read)
    }

    /// Reads up to `max_events` events into columnar `Vec<Vec<f32>>` (`channel_count` columns).
    /// Returns `Ok(None)` when EOF is reached.
    pub fn read_chunk_columnar(
        &mut self,
        max_events: usize,
    ) -> Result<Option<Vec<Vec<f32>>>, VaultError> {
        if max_events == 0 {
            return Err(VaultError::InvalidPath(
                "max_events must be greater than 0".to_string(),
            ));
        }

        let remaining = self.remaining_events();
        if remaining == 0 {
            return Ok(None);
        }

        let to_read = remaining.min(max_events);
        let par = self.header.channel_count;
        let byte_count = to_read
            .checked_mul(par)
            .and_then(|n| n.checked_mul(4))
            .ok_or_else(|| VaultError::FcsFormat("chunk byte size overflow".to_string()))?;

        let mut buf = vec![0u8; byte_count];
        self.reader.read_exact(&mut buf)?;

        let mut columns: Vec<Vec<f32>> = (0..par).map(|_| Vec::with_capacity(to_read)).collect();
        let little = self.header.little_endian;

        let mut offset = 0usize;
        for _ in 0..to_read {
            for col in &mut columns {
                let raw = [
                    buf[offset],
                    buf[offset + 1],
                    buf[offset + 2],
                    buf[offset + 3],
                ];
                let val = if little {
                    f32::from_le_bytes(raw)
                } else {
                    f32::from_be_bytes(raw)
                };
                col.push(val);
                offset += 4;
            }
        }

        self.events_read += to_read;
        Ok(Some(columns))
    }
}

/// Local filesystem workspace vault with canonical path containment and atomic persistence.
#[derive(Debug, Clone)]
pub struct WorkspaceVault {
    root: PathBuf,
}

impl WorkspaceVault {
    pub fn open(root: impl AsRef<Path>) -> Result<Self, VaultError> {
        let root_ref = root.as_ref();
        if !root_ref.exists() {
            return Err(VaultError::NotFound(root_ref.display().to_string()));
        }
        let canon = fs::canonicalize(root_ref)?;
        if !canon.is_dir() {
            return Err(VaultError::InvalidPath(format!(
                "vault root is not a directory: {}",
                canon.display()
            )));
        }
        Ok(Self { root: canon })
    }

    pub fn open_or_create(root: impl AsRef<Path>) -> Result<Self, VaultError> {
        fs::create_dir_all(root.as_ref())?;
        Self::open(root)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Resolves `requested` inside the vault root while blocking:
    /// - parent-directory traversal (`..`)
    /// - absolute paths outside the vault
    /// - symlinks (including intermediate directory symlinks and dangling symlinks)
    ///   pointing outside the canonical vault root.
    pub fn resolve_contained(&self, requested: impl AsRef<Path>) -> Result<PathBuf, VaultError> {
        let req = requested.as_ref();
        let raw_str = req.to_string_lossy();
        if raw_str.is_empty() || raw_str.contains('\0') {
            return Err(VaultError::InvalidPath(
                "path must be non-empty and must not contain NUL bytes".to_string(),
            ));
        }

        // Convert absolute paths inside the vault to relative paths; reject external absolute paths.
        let relative: PathBuf = if req.is_absolute() {
            if let Ok(stripped) = req.strip_prefix(&self.root) {
                stripped.to_path_buf()
            } else {
                // Attempt canonical match of the root prefix when e.g. /var vs /private/var on macOS.
                let mut existing_prefix = req.to_path_buf();
                let mut tail_components = Vec::new();
                while !existing_prefix.exists() && existing_prefix.symlink_metadata().is_err() {
                    if let Some(name) = existing_prefix.file_name() {
                        tail_components.push(name.to_os_string());
                    } else {
                        return Err(VaultError::OutsideVault(req.display().to_string()));
                    }
                    if !existing_prefix.pop() {
                        return Err(VaultError::OutsideVault(req.display().to_string()));
                    }
                }
                let canon_prefix = fs::canonicalize(&existing_prefix)
                    .map_err(|_| VaultError::OutsideVault(req.display().to_string()))?;
                if !canon_prefix.starts_with(&self.root) {
                    return Err(VaultError::OutsideVault(req.display().to_string()));
                }
                let mut rel = canon_prefix
                    .strip_prefix(&self.root)
                    .map_err(|_| VaultError::OutsideVault(req.display().to_string()))?
                    .to_path_buf();
                for seg in tail_components.into_iter().rev() {
                    rel.push(seg);
                }
                rel
            }
        } else {
            req.to_path_buf()
        };

        let mut current = self.root.clone();
        let mut saw_component = false;

        for comp in relative.components() {
            match comp {
                Component::CurDir => {}
                Component::Normal(seg) => {
                    saw_component = true;
                    current.push(seg);

                    // Inspect with symlink_metadata so even dangling symlinks are detected.
                    if let Ok(meta) = fs::symlink_metadata(&current) {
                        if meta.file_type().is_symlink() {
                            // Reject dangling symlinks or symlinks resolving outside the vault.
                            let canon = fs::canonicalize(&current)
                                .map_err(|_| VaultError::OutsideVault(req.display().to_string()))?;
                            if !canon.starts_with(&self.root) {
                                return Err(VaultError::OutsideVault(req.display().to_string()));
                            }
                            current = canon;
                        } else if let Ok(canon) = fs::canonicalize(&current) {
                            if !canon.starts_with(&self.root) {
                                return Err(VaultError::OutsideVault(req.display().to_string()));
                            }
                            current = canon;
                        }
                    }
                }
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(VaultError::OutsideVault(req.display().to_string()));
                }
            }
        }

        if !saw_component {
            return Err(VaultError::InvalidPath(
                "path must reference a file inside the vault".to_string(),
            ));
        }

        if !current.starts_with(&self.root) {
            return Err(VaultError::OutsideVault(req.display().to_string()));
        }

        Ok(current)
    }

    /// Writes raw bytes atomically via a unique same-directory temp file + `sync_all` + `rename`.
    pub fn write_bytes_atomic(
        &self,
        rel_path: impl AsRef<Path>,
        bytes: &[u8],
    ) -> Result<PathBuf, VaultError> {
        let target = self.resolve_contained(rel_path.as_ref())?;
        let parent = target
            .parent()
            .ok_or_else(|| VaultError::InvalidPath("target path has no parent".to_string()))?;

        fs::create_dir_all(parent)?;
        let canon_parent = fs::canonicalize(parent)?;
        if !canon_parent.starts_with(&self.root) {
            return Err(VaultError::OutsideVault(
                rel_path.as_ref().display().to_string(),
            ));
        }

        let file_name = target
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| VaultError::InvalidPath("invalid target file name".to_string()))?;

        let pid = std::process::id();
        let tmp_path = loop {
            let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let candidate = canon_parent.join(format!(".{file_name}.{pid}.{seq}.tmp"));
            if !candidate.exists() {
                break candidate;
            }
        };

        let write_result = (|| -> Result<(), VaultError> {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp_path)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            Ok(())
        })();

        if let Err(err) = write_result {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }

        if let Err(err) = fs::rename(&tmp_path, &target) {
            let _ = fs::remove_file(&tmp_path);
            return Err(VaultError::Io(err));
        }

        Ok(target)
    }

    /// Reads and parses a `.flowcyto.json` workspace file inside the vault.
    pub fn read_workspace(
        &self,
        rel_path: impl AsRef<Path>,
    ) -> Result<serde_json::Value, VaultError> {
        validate_workspace_extension(rel_path.as_ref())?;
        let target = self.resolve_contained(rel_path.as_ref())?;
        validate_workspace_extension(&target)?;
        if !target.exists() {
            return Err(VaultError::NotFound(
                rel_path.as_ref().display().to_string(),
            ));
        }
        let raw = fs::read_to_string(&target)?;
        let parsed: serde_json::Value = serde_json::from_str(&raw)?;
        Ok(parsed)
    }

    /// Serializes and atomically writes a `.flowcyto.json` workspace file inside the vault.
    pub fn write_workspace(
        &self,
        rel_path: impl AsRef<Path>,
        workspace: &serde_json::Value,
    ) -> Result<PathBuf, VaultError> {
        validate_workspace_extension(rel_path.as_ref())?;
        let target = self.resolve_contained(rel_path.as_ref())?;
        validate_workspace_extension(&target)?;
        let mut serialized = serde_json::to_string_pretty(workspace)?;
        serialized.push('\n');
        self.write_bytes_atomic(rel_path, serialized.as_bytes())
    }

    /// Reads raw bytes from a contained file in the vault.
    pub fn read_bytes(&self, rel_path: impl AsRef<Path>) -> Result<Vec<u8>, VaultError> {
        let target = self.resolve_contained(rel_path.as_ref())?;
        if !target.exists() {
            return Err(VaultError::NotFound(
                rel_path.as_ref().display().to_string(),
            ));
        }
        Ok(fs::read(target)?)
    }

    /// Recursively lists cytometry files (`.fcs`, `.lmd`, `.acs`) contained inside the vault.
    pub fn list_fcs_files(&self) -> Result<Vec<VaultFileEntry>, VaultError> {
        let mut entries = Vec::new();
        let mut visited_dirs = HashSet::new();
        self.walk_cytometry_files(&self.root, &mut visited_dirs, &mut entries)?;
        entries.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
        Ok(entries)
    }

    fn walk_cytometry_files(
        &self,
        dir: &Path,
        visited_dirs: &mut HashSet<PathBuf>,
        out: &mut Vec<VaultFileEntry>,
    ) -> Result<(), VaultError> {
        let canon_dir = match fs::canonicalize(dir) {
            Ok(p) if p.starts_with(&self.root) => p,
            _ => return Ok(()),
        };
        if !visited_dirs.insert(canon_dir) {
            return Ok(());
        }

        for entry_res in fs::read_dir(dir)? {
            let entry = entry_res?;
            let file_name = entry.file_name();
            let name_str = file_name.to_string_lossy();
            if name_str.starts_with('.') {
                continue;
            }

            let path = entry.path();
            let canon = match fs::canonicalize(&path) {
                Ok(p) if p.starts_with(&self.root) => p,
                _ => continue,
            };

            let meta = match fs::metadata(&canon) {
                Ok(m) => m,
                Err(_) => continue,
            };

            if meta.is_dir() {
                self.walk_cytometry_files(&canon, visited_dirs, out)?;
            } else if meta.is_file() {
                let ext = path
                    .extension()
                    .and_then(|s| s.to_str())
                    .map(|s| s.to_ascii_lowercase())
                    .unwrap_or_default();
                if matches!(ext.as_str(), "fcs" | "lmd" | "acs") {
                    let rel = path
                        .strip_prefix(&self.root)
                        .unwrap_or(&path)
                        .to_string_lossy()
                        .replace('\\', "/");
                    let modified_unix_ms = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    out.push(VaultFileEntry {
                        relative_path: rel,
                        extension: ext,
                        size_bytes: meta.len(),
                        modified_unix_ms,
                    });
                }
            }
        }

        Ok(())
    }

    /// Opens an `.fcs` file inside the vault for streaming chunked float32 reads.
    pub fn open_fcs_stream(&self, rel_path: impl AsRef<Path>) -> Result<FcsStreamReader, VaultError> {
        let target = self.resolve_contained(rel_path.as_ref())?;
        if !target.exists() {
            return Err(VaultError::NotFound(
                rel_path.as_ref().display().to_string(),
            ));
        }

        let file = File::open(&target)?;
        let file_len = file.metadata()?.len();
        if file_len < 58 {
            return Err(VaultError::FcsFormat(
                "file is shorter than 58-byte FCS header".to_string(),
            ));
        }

        let mut reader = BufReader::new(file);
        let mut header_bytes = [0u8; 58];
        reader.read_exact(&mut header_bytes)?;

        let version = std::str::from_utf8(&header_bytes[0..6])
            .map_err(|_| VaultError::FcsFormat("non-UTF8 FCS version header".to_string()))?
            .trim()
            .to_string();
        if !version.starts_with("FCS") {
            return Err(VaultError::FcsFormat(format!(
                "unexpected magic header: {version}"
            )));
        }

        let parse_offset = |slice: &[u8]| -> Result<u64, VaultError> {
            let s = std::str::from_utf8(slice)
                .map_err(|_| VaultError::FcsFormat("invalid ASCII offset in header".to_string()))?
                .trim();
            if s.is_empty() {
                return Ok(0);
            }
            s.parse::<u64>()
                .map_err(|_| VaultError::FcsFormat(format!("invalid numeric offset: {s}")))
        };

        let text_start = parse_offset(&header_bytes[10..18])?;
        let text_end = parse_offset(&header_bytes[18..26])?;
        let header_data_start = parse_offset(&header_bytes[26..34])?;
        let header_data_end = parse_offset(&header_bytes[34..42])?;

        if text_end < text_start || text_end >= file_len {
            return Err(VaultError::FcsFormat(
                "invalid TEXT segment bounds".to_string(),
            ));
        }

        let text_len_u64 = (text_end - text_start)
            .checked_add(1)
            .ok_or_else(|| VaultError::FcsFormat("TEXT segment length overflow".to_string()))?;
        if text_len_u64 > MAX_FCS_TEXT_BYTES {
            return Err(VaultError::FcsFormat(format!(
                "TEXT segment exceeds maximum allowed size of {MAX_FCS_TEXT_BYTES} bytes"
            )));
        }
        let text_len = usize::try_from(text_len_u64)
            .map_err(|_| VaultError::FcsFormat("TEXT segment length overflow".to_string()))?;
        let mut text_buf = vec![0u8; text_len];
        reader.seek(SeekFrom::Start(text_start))?;
        reader.read_exact(&mut text_buf)?;

        let keywords = parse_fcs_text_keywords(&text_buf)?;

        let datatype = keywords
            .get("$DATATYPE")
            .map(|s| s.trim().to_ascii_uppercase())
            .unwrap_or_default();
        if datatype != "F" {
            return Err(VaultError::FcsFormat(format!(
                "streaming reader supports float32 ($DATATYPE=F), got '{datatype}'"
            )));
        }

        let par: usize = keywords
            .get("$PAR")
            .ok_or_else(|| VaultError::FcsFormat("missing $PAR keyword".to_string()))?
            .trim()
            .parse()
            .map_err(|_| VaultError::FcsFormat("invalid $PAR".to_string()))?;
        if par == 0 || par > MAX_FCS_PAR {
            return Err(VaultError::FcsFormat(format!(
                "$PAR must be in 1..={MAX_FCS_PAR}, got {par}"
            )));
        }

        let tot: usize = keywords
            .get("$TOT")
            .ok_or_else(|| VaultError::FcsFormat("missing $TOT keyword".to_string()))?
            .trim()
            .parse()
            .map_err(|_| VaultError::FcsFormat("invalid $TOT".to_string()))?;

        let byteord = keywords
            .get("$BYTEORD")
            .map(|s| s.trim())
            .unwrap_or("1,2,3,4");
        let little_endian = match byteord {
            "1,2,3,4" => true,
            "4,3,2,1" => false,
            other => {
                return Err(VaultError::FcsFormat(format!(
                    "unsupported $BYTEORD: {other}"
                )));
            }
        };

        let data_start = if header_data_start > 0 {
            header_data_start
        } else {
            keywords
                .get("$BEGINDATA")
                .and_then(|s| s.trim().parse::<u64>().ok())
                .unwrap_or(0)
        };
        let data_end = if header_data_end > 0 {
            header_data_end
        } else {
            keywords
                .get("$ENDDATA")
                .and_then(|s| s.trim().parse::<u64>().ok())
                .unwrap_or(0)
        };

        let expected_bytes = (tot as u64)
            .checked_mul(par as u64)
            .and_then(|n| n.checked_mul(4))
            .ok_or_else(|| VaultError::FcsFormat("DATA size overflow".to_string()))?;

        let data_end_exclusive = data_start
            .checked_add(expected_bytes)
            .ok_or_else(|| VaultError::FcsFormat("DATA offset overflow".to_string()))?;

        if data_end_exclusive > file_len {
            return Err(VaultError::FcsFormat(
                "FCS DATA segment truncated before $TOT events".to_string(),
            ));
        }

        let mut channel_names = Vec::with_capacity(par);
        let mut channel_stains = Vec::with_capacity(par);
        for i in 1..=par {
            let name = keywords
                .get(&format!("$P{i}N"))
                .cloned()
                .unwrap_or_else(|| format!("P{i}"));
            let stain = keywords.get(&format!("$P{i}S")).cloned();
            channel_names.push(name);
            channel_stains.push(stain);
        }

        reader.seek(SeekFrom::Start(data_start))?;

        Ok(FcsStreamReader {
            reader,
            header: FcsStreamHeader {
                version,
                event_count: tot,
                channel_count: par,
                channel_names,
                channel_stains,
                little_endian,
                data_start,
                data_end,
                keywords,
            },
            events_read: 0,
        })
    }
}

/// Parses an FCS TEXT segment respecting arbitrary single-byte delimiters and doubled-delimiter escaping.
pub(crate) fn parse_fcs_text_keywords(text: &[u8]) -> Result<BTreeMap<String, String>, VaultError> {
    if text.is_empty() {
        return Err(VaultError::FcsFormat("empty TEXT segment".to_string()));
    }
    let delimiter = text[0];
    let mut tokens = Vec::new();
    let mut current = Vec::new();
    let mut i = 1usize;

    while i < text.len() {
        if text[i] == delimiter {
            if i + 1 < text.len() && text[i + 1] == delimiter {
                current.push(delimiter);
                i += 2;
            } else {
                tokens.push(String::from_utf8_lossy(&current).into_owned());
                current.clear();
                i += 1;
            }
        } else {
            current.push(text[i]);
            i += 1;
        }
    }

    let mut map = BTreeMap::new();
    let mut idx = 0usize;
    while idx + 1 < tokens.len() {
        let key = tokens[idx].trim().to_ascii_uppercase();
        let val = tokens[idx + 1].clone();
        if !key.is_empty() {
            map.insert(key, val);
        }
        idx += 2;
    }

    Ok(map)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accel::encode_test_fcs31;
    use tempfile::tempdir;

    #[test]
    fn resolves_valid_nested_paths_inside_vault() {
        let dir = tempdir().unwrap();
        let vault = WorkspaceVault::open(dir.path()).unwrap();

        let p = vault
            .resolve_contained("experiments/pbmc/analysis.flowcyto.json")
            .unwrap();
        assert!(p.starts_with(vault.root()));
        assert!(p.ends_with("experiments/pbmc/analysis.flowcyto.json"));
    }

    #[test]
    fn blocks_parent_traversal_and_external_absolute_paths() {
        let dir = tempdir().unwrap();
        let vault = WorkspaceVault::open(dir.path()).unwrap();

        assert!(matches!(
            vault.resolve_contained("../secret.json"),
            Err(VaultError::OutsideVault(_))
        ));
        assert!(matches!(
            vault.resolve_contained("nested/../../secret.json"),
            Err(VaultError::OutsideVault(_))
        ));
        assert!(matches!(
            vault.resolve_contained("/etc/passwd"),
            Err(VaultError::OutsideVault(_))
        ));
        assert!(matches!(
            vault.resolve_contained("bad\0name.json"),
            Err(VaultError::InvalidPath(_))
        ));
    }

    #[cfg(unix)]
    #[test]
    fn blocks_symlink_file_directory_and_dangling_escapes() {
        use std::os::unix::fs::symlink;

        let vault_dir = tempdir().unwrap();
        let outside_dir = tempdir().unwrap();
        let outside_file = outside_dir.path().join("outside.flowcyto.json");
        fs::write(&outside_file, r#"{"secret": true}"#).unwrap();

        let file_link = vault_dir.path().join("escaped.flowcyto.json");
        symlink(&outside_file, &file_link).unwrap();

        let dir_link = vault_dir.path().join("escaped_dir");
        symlink(outside_dir.path(), &dir_link).unwrap();

        let dangling_link = vault_dir.path().join("dangling.flowcyto.json");
        symlink(outside_dir.path().join("does_not_exist.json"), &dangling_link).unwrap();

        let vault = WorkspaceVault::open(vault_dir.path()).unwrap();

        assert!(matches!(
            vault.resolve_contained("escaped.flowcyto.json"),
            Err(VaultError::OutsideVault(_))
        ));
        assert!(matches!(
            vault.resolve_contained("escaped_dir/new_workspace.flowcyto.json"),
            Err(VaultError::OutsideVault(_))
        ));
        assert!(matches!(
            vault.resolve_contained("dangling.flowcyto.json"),
            Err(VaultError::OutsideVault(_))
        ));
        assert!(matches!(
            vault.write_workspace("dangling.flowcyto.json", &serde_json::json!({"ok": false})),
            Err(VaultError::OutsideVault(_))
        ));
        assert!(!outside_dir.path().join("does_not_exist.json").exists());
    }

    #[test]
    fn atomic_workspace_write_and_read_roundtrip_leaves_no_tmp_files() {
        let dir = tempdir().unwrap();
        let vault = WorkspaceVault::open(dir.path()).unwrap();

        let ws = serde_json::json!({
            "schemaVersion": 1,
            "name": "PBMC 10-Color Study",
            "samples": ["sample_01.fcs"]
        });

        let written = vault
            .write_workspace("studies/pbmc.flowcyto.json", &ws)
            .unwrap();
        assert!(written.exists());

        let loaded = vault.read_workspace("studies/pbmc.flowcyto.json").unwrap();
        assert_eq!(loaded, ws);

        // Overwrite atomically and verify no leftover .tmp files exist.
        let ws2 = serde_json::json!({
            "schemaVersion": 1,
            "name": "PBMC 10-Color Study v2",
            "samples": ["sample_01.fcs", "sample_02.fcs"]
        });
        vault
            .write_workspace("studies/pbmc.flowcyto.json", &ws2)
            .unwrap();
        let loaded2 = vault.read_workspace("studies/pbmc.flowcyto.json").unwrap();
        assert_eq!(loaded2, ws2);

        let leftover_tmp: Vec<_> = fs::read_dir(vault.root().join("studies"))
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftover_tmp.is_empty());
    }

    #[test]
    fn lists_cytometry_files_and_streams_fcs_chunks() {
        let dir = tempdir().unwrap();
        let vault = WorkspaceVault::open(dir.path()).unwrap();

        let cols = vec![
            vec![100.0_f32, 200.0, 300.0, 400.0, 500.0],
            vec![10.5_f32, 20.5, 30.5, 40.5, 50.5],
        ];
        let fcs_bytes = encode_test_fcs31(&["FSC-A", "CD3-FITC"], &cols, true);
        vault
            .write_bytes_atomic("data/pbmc_01.fcs", &fcs_bytes)
            .unwrap();
        vault
            .write_bytes_atomic("data/readme.txt", b"ignore me")
            .unwrap();

        let files = vault.list_fcs_files().unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].relative_path, "data/pbmc_01.fcs");
        assert_eq!(files[0].extension, "fcs");

        let mut stream = vault.open_fcs_stream("data/pbmc_01.fcs").unwrap();
        assert_eq!(stream.header().event_count, 5);
        assert_eq!(stream.header().channel_count, 2);
        assert_eq!(stream.header().channel_names, vec!["FSC-A", "CD3-FITC"]);

        let c1 = stream.read_chunk_columnar(2).unwrap().unwrap();
        assert_eq!(c1[0], vec![100.0, 200.0]);
        assert_eq!(c1[1], vec![10.5, 20.5]);

        let c2 = stream.read_chunk_columnar(2).unwrap().unwrap();
        assert_eq!(c2[0], vec![300.0, 400.0]);
        assert_eq!(c2[1], vec![30.5, 40.5]);

        let c3 = stream.read_chunk_columnar(2).unwrap().unwrap();
        assert_eq!(c3[0], vec![500.0]);
        assert_eq!(c3[1], vec![50.5]);

        assert!(stream.read_chunk_columnar(2).unwrap().is_none());
    }

    #[test]
    fn workspace_read_and_write_require_flowcyto_json_extension() {
        let dir = tempdir().unwrap();
        let vault = WorkspaceVault::open(dir.path()).unwrap();
        let sample = serde_json::json!({"schemaVersion": 1});

        // Write a plain .json file directly on disk inside the vault.
        vault
            .write_bytes_atomic("package.json", br#"{"secret": true}"#)
            .unwrap();

        for bad in ["package.json", "config.json", ".flowcyto.json", "notes.txt"] {
            assert!(
                matches!(vault.write_workspace(bad, &sample), Err(VaultError::InvalidPath(_))),
                "write_workspace must reject '{bad}'"
            );
            assert!(
                matches!(vault.read_workspace(bad), Err(VaultError::InvalidPath(_))),
                "read_workspace must reject '{bad}'"
            );
        }

        vault
            .write_workspace("valid.flowcyto.json", &sample)
            .unwrap();
        assert_eq!(vault.read_workspace("valid.flowcyto.json").unwrap(), sample);
    }

    #[test]
    fn fcs_stream_rejects_excessive_par_zero_par_and_data_offset_overflow() {
        let dir = tempdir().unwrap();
        let vault = WorkspaceVault::open(dir.path()).unwrap();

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

        // $PAR > 4096 with $TOT=0 must be rejected before allocating channel vectors.
        let huge_par = make_raw_fcs("/$DATATYPE/F/$PAR/9999999/$TOT/0/$BEGINDATA/64/$ENDDATA/64/");
        vault.write_bytes_atomic("huge_par.fcs", &huge_par).unwrap();
        assert!(matches!(
            vault.open_fcs_stream("huge_par.fcs"),
            Err(VaultError::FcsFormat(_))
        ));

        // $PAR == 0 must be rejected.
        let zero_par = make_raw_fcs("/$DATATYPE/F/$PAR/0/$TOT/0/$BEGINDATA/64/$ENDDATA/64/");
        vault.write_bytes_atomic("zero_par.fcs", &zero_par).unwrap();
        assert!(matches!(
            vault.open_fcs_stream("zero_par.fcs"),
            Err(VaultError::FcsFormat(_))
        ));

        // data_start + expected_bytes u64 overflow must be rejected cleanly.
        let overflow_start = make_raw_fcs(&format!(
            "/$DATATYPE/F/$PAR/2/$TOT/10/$BEGINDATA/{}/$ENDDATA/0/",
            u64::MAX - 8
        ));
        vault
            .write_bytes_atomic("overflow_start.fcs", &overflow_start)
            .unwrap();
        assert!(matches!(
            vault.open_fcs_stream("overflow_start.fcs"),
            Err(VaultError::FcsFormat(_))
        ));
    }
}
