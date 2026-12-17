use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use thiserror::Error;
use toml_edit::{Array, DocumentMut, Item, Table};

static INSTALL_SEQ: AtomicU64 = AtomicU64::new(1);

const MD_START_MARKER: &str = "<!-- flowcyto:start -->";
const MD_END_MARKER: &str = "<!-- flowcyto:end -->";

#[derive(Debug, Error)]
pub enum InstallerError {
    #[error("could not resolve home directory")]
    NoHomeDir,
    #[error("failed to parse existing JSON config at {path}: {source}")]
    InvalidJson {
        path: String,
        #[source]
        source: serde_json::Error,
    },
    #[error("existing JSON config at {0} must be a top-level object")]
    JsonNotObject(String),
    #[error("failed to parse existing TOML config at {path}: {source}")]
    InvalidToml {
        path: String,
        #[source]
        source: toml_edit::TomlError,
    },
    #[error("existing TOML config at {0} has non-table 'mcp_servers' entry")]
    TomlNotTable(String),
    #[error("at least one agent target must be specified")]
    EmptyTargets,
    #[error("refusing to follow symlink at {0}")]
    SymlinkNotAllowed(String),
    #[error("target path is not a regular file: {0}")]
    NotARegularFile(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum AgentTarget {
    ClaudeCode,
    ClaudeDesktop,
    Codex,
    Antigravity,
    Chatgpt,
    Cursor,
    Windsurf,
    GeminiCli,
    Vscode,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ConfigFormat {
    Json,
    Toml,
    Markdown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallReport {
    pub target: AgentTarget,
    pub format: ConfigFormat,
    pub config_path: String,
    pub backup_path: Option<String>,
    pub created: bool,
    pub dry_run: bool,
}

impl AgentTarget {
    pub fn all() -> Vec<Self> {
        vec![
            Self::ClaudeCode,
            Self::ClaudeDesktop,
            Self::Codex,
            Self::Antigravity,
            Self::Chatgpt,
            Self::Cursor,
            Self::Windsurf,
            Self::GeminiCli,
            Self::Vscode,
        ]
    }

    pub fn format(&self) -> ConfigFormat {
        match self {
            Self::ClaudeCode
            | Self::ClaudeDesktop
            | Self::Antigravity
            | Self::Cursor
            | Self::Windsurf
            | Self::GeminiCli
            | Self::Vscode => ConfigFormat::Json,
            Self::Codex => ConfigFormat::Toml,
            Self::Chatgpt => ConfigFormat::Markdown,
        }
    }

    /// Resolves the target configuration file path in the current user's standard OS config location.
    pub fn resolve_path(&self) -> Result<PathBuf, InstallerError> {
        let (_, path) = self.resolve_root_and_path(None)?;
        Ok(path)
    }

    #[cfg(test)]
    pub(crate) fn resolve_path_in_dir(&self, base_dir: &Path) -> PathBuf {
        self.resolve_root_and_path(Some(base_dir))
            .expect("base_dir resolution is infallible")
            .1
    }

    /// Returns `(root_dir, target_file_path)` so relative subdirectories beneath `root_dir` can be
    /// checked for symlinks without falsely flagging OS-level prefixes like `/var -> /private/var`.
    fn resolve_root_and_path(
        &self,
        base_dir: Option<&Path>,
    ) -> Result<(PathBuf, PathBuf), InstallerError> {
        if let Some(dir) = base_dir {
            let path = match self {
                Self::ClaudeCode => dir.join("claude-code").join(".claude.json"),
                Self::ClaudeDesktop => dir.join("claude-desktop").join("claude_desktop_config.json"),
                Self::Codex => dir.join("codex").join("config.toml"),
                Self::Antigravity => dir.join("antigravity").join("mcp_config.json"),
                Self::Chatgpt => dir.join("chatgpt").join("FLOWCYTO_CHATGPT.md"),
                Self::Cursor => dir.join("cursor").join("mcp.json"),
                Self::Windsurf => dir.join("windsurf").join("mcp_config.json"),
                Self::GeminiCli => dir.join("gemini-cli").join("settings.json"),
                Self::Vscode => dir.join("vscode").join("mcp.json"),
            };
            return Ok((dir.to_path_buf(), path));
        }

        let home = home_dir().ok_or(InstallerError::NoHomeDir)?;
        match self {
            Self::ClaudeCode => Ok((home.clone(), home.join(".claude.json"))),
            Self::ClaudeDesktop => {
                #[cfg(target_os = "macos")]
                {
                    Ok((
                        home.clone(),
                        home.join("Library")
                            .join("Application Support")
                            .join("Claude")
                            .join("claude_desktop_config.json"),
                    ))
                }
                #[cfg(target_os = "windows")]
                {
                    let appdata = std::env::var_os("APPDATA")
                        .map(PathBuf::from)
                        .unwrap_or_else(|| home.join("AppData").join("Roaming"));
                    let path = appdata.join("Claude").join("claude_desktop_config.json");
                    Ok((appdata, path))
                }
                #[cfg(not(any(target_os = "macos", target_os = "windows")))]
                {
                    let xdg = xdg_config_home(&home);
                    let path = xdg.join("Claude").join("claude_desktop_config.json");
                    Ok((xdg, path))
                }
            }
            Self::Codex => Ok((home.clone(), home.join(".codex").join("config.toml"))),
            Self::Antigravity => Ok((
                home.clone(),
                home.join(".gemini")
                    .join("antigravity")
                    .join("mcp_config.json"),
            )),
            Self::Chatgpt => Ok((
                home.clone(),
                home.join(".flowcyto").join("FLOWCYTO_CHATGPT.md"),
            )),
            Self::Cursor => Ok((home.clone(), home.join(".cursor").join("mcp.json"))),
            Self::Windsurf => Ok((
                home.clone(),
                home.join(".codeium")
                    .join("windsurf")
                    .join("mcp_config.json"),
            )),
            Self::GeminiCli => Ok((home.clone(), home.join(".gemini").join("settings.json"))),
            Self::Vscode => {
                #[cfg(target_os = "macos")]
                {
                    Ok((
                        home.clone(),
                        home.join("Library")
                            .join("Application Support")
                            .join("Code")
                            .join("User")
                            .join("mcp.json"),
                    ))
                }
                #[cfg(target_os = "windows")]
                {
                    let appdata = std::env::var_os("APPDATA")
                        .map(PathBuf::from)
                        .unwrap_or_else(|| home.join("AppData").join("Roaming"));
                    let path = appdata.join("Code").join("User").join("mcp.json");
                    Ok((appdata, path))
                }
                #[cfg(not(any(target_os = "macos", target_os = "windows")))]
                {
                    let xdg = xdg_config_home(&home);
                    let path = xdg.join("Code").join("User").join("mcp.json");
                    Ok((xdg, path))
                }
            }
        }
    }
}

#[cfg_attr(any(target_os = "macos", target_os = "windows"), allow(dead_code))]
fn xdg_config_home(home: &Path) -> PathBuf {
    std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".config"))
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

/// Non-destructively merges `servers.flowcyto` into VS Code's `mcp.json`, preserving all other entries.
pub fn merge_vscode_mcp_config(
    existing: Option<&str>,
    path_label: &str,
) -> Result<String, InstallerError> {
    let mut root_obj: Map<String, Value> = match existing {
        Some(raw) if !raw.trim().is_empty() => {
            let parsed: Value =
                serde_json::from_str(raw).map_err(|source| InstallerError::InvalidJson {
                    path: path_label.to_string(),
                    source,
                })?;
            match parsed {
                Value::Object(map) => map,
                _ => return Err(InstallerError::JsonNotObject(path_label.to_string())),
            }
        }
        _ => Map::new(),
    };

    let servers_entry = root_obj
        .entry("servers".to_string())
        .or_insert_with(|| Value::Object(Map::new()));

    if !servers_entry.is_object() {
        return Err(InstallerError::JsonNotObject(format!(
            "{path_label} (servers)"
        )));
    }

    let servers_map = servers_entry.as_object_mut().unwrap();
    servers_map.insert(
        "flowcyto".to_string(),
        json!({
            "type": "stdio",
            "command": "flowcyto-mcp",
            "args": [],
            "env": {
                "FLOWCYTO_WS_PORT": "47831",
                "FLOWCYTO_WS_URL": "ws://127.0.0.1:47831"
            }
        }),
    );

    let mut out = serde_json::to_string_pretty(&Value::Object(root_obj)).map_err(|source| {
        InstallerError::InvalidJson {
            path: path_label.to_string(),
            source,
        }
    })?;
    out.push('\n');
    Ok(out)
}

/// Non-destructively merges `mcpServers.flowcyto` into a JSON object string, preserving all
/// existing top-level keys and all other entries inside `mcpServers`.
pub fn merge_json_mcp_config(
    existing: Option<&str>,
    path_label: &str,
) -> Result<String, InstallerError> {
    let mut root_obj: Map<String, Value> = match existing {
        Some(raw) if !raw.trim().is_empty() => {
            let parsed: Value =
                serde_json::from_str(raw).map_err(|source| InstallerError::InvalidJson {
                    path: path_label.to_string(),
                    source,
                })?;
            match parsed {
                Value::Object(map) => map,
                _ => return Err(InstallerError::JsonNotObject(path_label.to_string())),
            }
        }
        _ => Map::new(),
    };

    let servers_entry = root_obj
        .entry("mcpServers".to_string())
        .or_insert_with(|| Value::Object(Map::new()));

    if !servers_entry.is_object() {
        return Err(InstallerError::JsonNotObject(format!(
            "{path_label} (mcpServers)"
        )));
    }

    let servers_map = servers_entry.as_object_mut().unwrap();
    servers_map.insert(
        "flowcyto".to_string(),
        json!({
            "command": "flowcyto-mcp",
            "args": [],
            "env": {
                "FLOWCYTO_WS_PORT": "47831",
                "FLOWCYTO_WS_URL": "ws://127.0.0.1:47831"
            }
        }),
    );

    let mut out = serde_json::to_string_pretty(&Value::Object(root_obj)).map_err(|source| {
        InstallerError::InvalidJson {
            path: path_label.to_string(),
            source,
        }
    })?;
    out.push('\n');
    Ok(out)
}

/// Non-destructively merges `[mcp_servers.flowcyto]` into a TOML document (OpenAI Codex),
/// preserving all comments, formatting, top-level keys, and other MCP server entries.
pub fn merge_toml_codex_config(
    existing: Option<&str>,
    path_label: &str,
) -> Result<String, InstallerError> {
    let mut doc: DocumentMut = match existing {
        Some(raw) if !raw.trim().is_empty() => {
            raw.parse::<DocumentMut>()
                .map_err(|source| InstallerError::InvalidToml {
                    path: path_label.to_string(),
                    source,
                })?
        }
        _ => DocumentMut::new(),
    };

    if !doc.contains_key("mcp_servers") {
        let mut servers = Table::new();
        servers.set_implicit(true);
        doc["mcp_servers"] = Item::Table(servers);
    }

    let servers_table = doc
        .get_mut("mcp_servers")
        .and_then(|item| item.as_table_mut())
        .ok_or_else(|| InstallerError::TomlNotTable(path_label.to_string()))?;

    let mut flowcyto = Table::new();
    flowcyto["command"] = toml_edit::value("flowcyto-mcp");
    let args = Array::new();
    flowcyto["args"] = toml_edit::value(args);

    let mut env_tbl = Table::new();
    env_tbl["FLOWCYTO_WS_PORT"] = toml_edit::value("47831");
    env_tbl["FLOWCYTO_WS_URL"] = toml_edit::value("ws://127.0.0.1:47831");
    flowcyto["env"] = Item::Table(env_tbl);

    servers_table.insert("flowcyto", Item::Table(flowcyto));

    let mut rendered = doc.to_string();
    if !rendered.ends_with('\n') {
        rendered.push('\n');
    }
    Ok(rendered)
}

/// Non-destructively merges a delimited FlowCyto MCP / CLI block into a Markdown file
/// (used for ChatGPT connector instructions and agent docs). Re-running replaces only the
/// `<!-- flowcyto:start --> ... <!-- flowcyto:end -->` region while keeping all user text intact.
pub fn merge_markdown_config(existing: Option<&str>) -> String {
    let section = format!(
        "{MD_START_MARKER}\n\
## FlowCyto Local MCP & CLI Connector\n\n\
- **Streamable HTTP MCP Endpoint**: `http://127.0.0.1:47832/mcp`\n\
- **Start MCP HTTP Server**: `npx flowcyto mcp --http --port 47832`\n\
- **Live Canvas Bridge**: `ws://127.0.0.1:47831` (localhost-only, strict Origin validation)\n\
- **CLI Quickstart**: `npx flowcyto inspect <file.fcs> --json`\n\
{MD_END_MARKER}"
    );

    let raw = match existing {
        Some(s) if !s.trim().is_empty() => s,
        _ => return format!("{section}\n"),
    };

    if let (Some(start_idx), Some(end_rel)) = (raw.find(MD_START_MARKER), raw.find(MD_END_MARKER)) {
        if end_rel >= start_idx {
            let after_end = end_rel + MD_END_MARKER.len();
            let prefix = &raw[..start_idx];
            let suffix = &raw[after_end..];
            let mut combined = format!("{prefix}{section}{suffix}");
            if !combined.ends_with('\n') {
                combined.push('\n');
            }
            return combined;
        }
    }

    let trimmed = raw.trim_end();
    format!("{trimmed}\n\n{section}\n")
}

/// Rejects symlinks in any relative subdirectory between `root` and `target`'s parent.
fn ensure_no_symlink_subdirs(root: &Path, target: &Path) -> Result<(), InstallerError> {
    let parent = match target.parent() {
        Some(p) => p,
        None => return Ok(()),
    };
    let rel = match parent.strip_prefix(root) {
        Ok(r) => r,
        Err(_) => return Ok(()),
    };
    let mut cur = root.to_path_buf();
    for comp in rel.components() {
        cur.push(comp);
        match fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(InstallerError::SymlinkNotAllowed(cur.display().to_string()));
                }
                if !meta.file_type().is_dir() {
                    return Err(InstallerError::NotARegularFile(cur.display().to_string()));
                }
            }
            Err(e) if e.kind() == ErrorKind::NotFound => break,
            Err(e) => return Err(InstallerError::Io(e)),
        }
    }
    Ok(())
}

/// Checks `path` using `symlink_metadata` so both live and dangling symlinks are refused.
/// Returns `Ok(true)` if `path` is an existing regular file, `Ok(false)` if it does not exist.
fn check_target_not_symlink(path: &Path) -> Result<bool, InstallerError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(InstallerError::SymlinkNotAllowed(path.display().to_string()));
            }
            if !meta.file_type().is_file() {
                return Err(InstallerError::NotARegularFile(path.display().to_string()));
            }
            Ok(true)
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(InstallerError::Io(e)),
    }
}

/// Installs/merges FlowCyto configuration for a single agent target at its standard OS config path.
pub fn install_target(
    target: AgentTarget,
    dry_run: bool,
) -> Result<InstallReport, InstallerError> {
    install_target_inner(target, None, dry_run)
}

/// Installs/merges FlowCyto configuration for one or more explicit agent targets at their standard
/// OS config paths. Rejects empty `targets` instead of silently installing all targets.
pub fn install_targets(
    targets: &[AgentTarget],
    dry_run: bool,
) -> Result<Vec<InstallReport>, InstallerError> {
    install_targets_inner(targets, None, dry_run)
}

#[cfg(test)]
pub(crate) fn install_target_in_dir(
    target: AgentTarget,
    base_dir: &Path,
    dry_run: bool,
) -> Result<InstallReport, InstallerError> {
    install_target_inner(target, Some(base_dir), dry_run)
}

#[cfg(test)]
pub(crate) fn install_targets_in_dir(
    targets: &[AgentTarget],
    base_dir: &Path,
    dry_run: bool,
) -> Result<Vec<InstallReport>, InstallerError> {
    install_targets_inner(targets, Some(base_dir), dry_run)
}

fn install_target_inner(
    target: AgentTarget,
    base_dir: Option<&Path>,
    dry_run: bool,
) -> Result<InstallReport, InstallerError> {
    let (root_dir, path) = target.resolve_root_and_path(base_dir)?;
    let path_label = path.display().to_string();

    ensure_no_symlink_subdirs(&root_dir, &path)?;
    let existed = check_target_not_symlink(&path)?;
    let existing_content = if existed {
        Some(fs::read_to_string(&path)?)
    } else {
        None
    };

    let format = target.format();
    let merged = match (target, format) {
        (AgentTarget::Vscode, _) => {
            merge_vscode_mcp_config(existing_content.as_deref(), &path_label)?
        }
        (_, ConfigFormat::Json) => merge_json_mcp_config(existing_content.as_deref(), &path_label)?,
        (_, ConfigFormat::Toml) => merge_toml_codex_config(existing_content.as_deref(), &path_label)?,
        (_, ConfigFormat::Markdown) => merge_markdown_config(existing_content.as_deref()),
    };

    let mut backup_path_out: Option<String> = None;

    if !dry_run {
        ensure_no_symlink_subdirs(&root_dir, &path)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }

        if existed {
            let backup_path = create_timestamped_backup(&path)?;
            backup_path_out = Some(backup_path.display().to_string());
        }

        write_atomic(&path, merged.as_bytes())?;
    }

    Ok(InstallReport {
        target,
        format,
        config_path: path_label,
        backup_path: backup_path_out,
        created: !existed,
        dry_run,
    })
}

fn install_targets_inner(
    targets: &[AgentTarget],
    base_dir: Option<&Path>,
    dry_run: bool,
) -> Result<Vec<InstallReport>, InstallerError> {
    if targets.is_empty() {
        return Err(InstallerError::EmptyTargets);
    }

    let mut reports = Vec::with_capacity(targets.len());
    for &target in targets {
        reports.push(install_target_inner(target, base_dir, dry_run)?);
    }
    Ok(reports)
}

fn create_timestamped_backup(original: &Path) -> Result<PathBuf, InstallerError> {
    // Refuse symlinks (including dangling symlinks) on the original file.
    if !check_target_not_symlink(original)? {
        return Err(InstallerError::Io(std::io::Error::new(
            ErrorKind::NotFound,
            format!("original file not found: {}", original.display()),
        )));
    }

    let stamp = utc_compact_timestamp();
    let file_name = original
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("config");
    let parent = original.parent().unwrap_or_else(|| Path::new("."));

    // Read original bytes once before creating the backup file.
    let mut orig_bytes = Vec::new();
    File::open(original)?.read_to_end(&mut orig_bytes)?;

    let mut attempt = 0u32;
    let (backup_path, mut backup_file) = loop {
        let candidate_name = if attempt == 0 {
            format!("{file_name}.{stamp}.bak")
        } else {
            format!("{file_name}.{stamp}.{attempt}.bak")
        };
        let candidate = parent.join(candidate_name);

        // Use symlink_metadata (never .exists()) so dangling symlinks are detected and skipped.
        match fs::symlink_metadata(&candidate) {
            Ok(_) => {
                attempt = attempt
                    .checked_add(1)
                    .ok_or_else(|| InstallerError::Io(std::io::Error::other("backup attempt overflow")))?;
                continue;
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(InstallerError::Io(e)),
        }

        // create_new(true) uses O_CREAT | O_EXCL, atomically refusing to follow any symlink.
        match OpenOptions::new().write(true).create_new(true).open(&candidate) {
            Ok(f) => break (candidate, f),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                attempt = attempt
                    .checked_add(1)
                    .ok_or_else(|| InstallerError::Io(std::io::Error::other("backup attempt overflow")))?;
                continue;
            }
            Err(e) => return Err(InstallerError::Io(e)),
        }
    };

    let res = (|| -> Result<(), std::io::Error> {
        backup_file.write_all(&orig_bytes)?;
        backup_file.flush()?;
        backup_file.sync_all()?;
        Ok(())
    })();
    drop(backup_file);

    if let Err(err) = res {
        let _ = fs::remove_file(&backup_path);
        return Err(InstallerError::Io(err));
    }

    Ok(backup_path)
}

fn write_atomic(target: &Path, bytes: &[u8]) -> Result<(), InstallerError> {
    // Refuse writing if target is a symlink (including dangling symlink) or non-regular file.
    let _ = check_target_not_symlink(target)?;

    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    let file_name = target
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("config");
    let pid = std::process::id();

    let (tmp_path, mut tmp_file) = loop {
        let seq = INSTALL_SEQ.fetch_add(1, Ordering::Relaxed);
        let candidate = parent.join(format!(".{file_name}.{pid}.{seq}.tmp"));
        match fs::symlink_metadata(&candidate) {
            Ok(_) => continue,
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(InstallerError::Io(e)),
        }
        match OpenOptions::new().write(true).create_new(true).open(&candidate) {
            Ok(f) => break (candidate, f),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(InstallerError::Io(e)),
        }
    };

    let res = (|| -> Result<(), std::io::Error> {
        tmp_file.write_all(bytes)?;
        tmp_file.flush()?;
        tmp_file.sync_all()?;
        Ok(())
    })();
    drop(tmp_file);

    if let Err(err) = res {
        let _ = fs::remove_file(&tmp_path);
        return Err(InstallerError::Io(err));
    }

    // Re-check target is not a symlink right before rename.
    if let Err(err) = check_target_not_symlink(target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    if let Err(err) = fs::rename(&tmp_path, target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(InstallerError::Io(err));
    }

    Ok(())
}

fn utc_compact_timestamp() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;

    // Howard Hinnant's civil-from-days algorithm (UTC).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!("{year:04}{m:02}{d:02}T{hour:02}{min:02}{sec:02}Z")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn json_merge_preserves_existing_keys_and_creates_timestamped_bak() {
        let dir = tempdir().unwrap();
        let target_path = AgentTarget::ClaudeDesktop.resolve_path_in_dir(dir.path());
        fs::create_dir_all(target_path.parent().unwrap()).unwrap();

        let original = r#"{
  "theme": "dark",
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/data"]
    }
  }
}
"#;
        fs::write(&target_path, original).unwrap();

        let report = install_target_in_dir(AgentTarget::ClaudeDesktop, dir.path(), false).unwrap();
        assert!(!report.created);
        let bak_path = PathBuf::from(report.backup_path.expect("backup must be created"));
        assert!(bak_path.exists());
        assert!(bak_path.to_string_lossy().ends_with(".bak"));
        assert_eq!(fs::read_to_string(&bak_path).unwrap(), original);

        let merged: Value = serde_json::from_str(&fs::read_to_string(&target_path).unwrap()).unwrap();
        assert_eq!(merged["theme"], "dark");
        assert_eq!(merged["mcpServers"]["filesystem"]["command"], "npx");
        assert_eq!(merged["mcpServers"]["flowcyto"]["command"], "flowcyto-mcp");
        assert_eq!(merged["mcpServers"]["flowcyto"]["args"], json!([]));
        assert_eq!(
            merged["mcpServers"]["flowcyto"]["env"]["FLOWCYTO_WS_PORT"],
            "47831"
        );
        assert_eq!(
            merged["mcpServers"]["flowcyto"]["env"]["FLOWCYTO_WS_URL"],
            "ws://127.0.0.1:47831"
        );
    }

    #[test]
    fn toml_merge_preserves_comments_and_existing_servers_with_bak() {
        let dir = tempdir().unwrap();
        let target_path = AgentTarget::Codex.resolve_path_in_dir(dir.path());
        fs::create_dir_all(target_path.parent().unwrap()).unwrap();

        let original = r#"# User Codex configuration
model = "gpt-5"

[mcp_servers.github]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-github"]
"#;
        fs::write(&target_path, original).unwrap();

        let report = install_target_in_dir(AgentTarget::Codex, dir.path(), false).unwrap();
        let bak = PathBuf::from(report.backup_path.expect("TOML backup must be created"));
        assert!(bak.exists());
        assert_eq!(fs::read_to_string(&bak).unwrap(), original);

        let updated = fs::read_to_string(&target_path).unwrap();
        assert!(updated.contains("# User Codex configuration"));
        assert!(updated.contains("model = \"gpt-5\""));
        assert!(updated.contains("[mcp_servers.github]"));
        assert!(updated.contains("[mcp_servers.flowcyto]"));
        assert!(updated.contains("command = \"flowcyto-mcp\""));
        assert!(updated.contains("FLOWCYTO_WS_PORT = \"47831\""));
        assert!(updated.contains("FLOWCYTO_WS_URL = \"ws://127.0.0.1:47831\""));
    }

    #[test]
    fn toml_merge_returns_error_when_mcp_servers_is_not_a_table() {
        for bad_toml in [
            "mcp_servers = \"not-a-table\"\n",
            "mcp_servers = 42\n",
            "mcp_servers = []\n",
            "mcp_servers = true\n",
        ] {
            let err = merge_toml_codex_config(Some(bad_toml), "config.toml").unwrap_err();
            assert!(
                matches!(err, InstallerError::TomlNotTable(_)),
                "expected TomlNotTable for {bad_toml:?}, got {err:?}"
            );
        }
    }

    #[test]
    fn markdown_merge_is_idempotent_and_preserves_user_notes_with_bak() {
        let dir = tempdir().unwrap();
        let target_path = AgentTarget::Chatgpt.resolve_path_in_dir(dir.path());
        fs::create_dir_all(target_path.parent().unwrap()).unwrap();

        let original = "# My Lab Cytometry Notes\n\nKeep compensation beads at 4C.\n";
        fs::write(&target_path, original).unwrap();

        let r1 = install_target_in_dir(AgentTarget::Chatgpt, dir.path(), false).unwrap();
        assert!(r1.backup_path.is_some());
        let first_pass = fs::read_to_string(&target_path).unwrap();
        assert!(first_pass.contains("# My Lab Cytometry Notes"));
        assert!(first_pass.contains("Keep compensation beads at 4C."));
        assert!(first_pass.contains("http://127.0.0.1:47832/mcp"));

        // Second run must replace in-place without duplicating the FlowCyto block.
        let r2 = install_target_in_dir(AgentTarget::Chatgpt, dir.path(), false).unwrap();
        assert!(r2.backup_path.is_some());
        let second_pass = fs::read_to_string(&target_path).unwrap();
        assert_eq!(second_pass.matches(MD_START_MARKER).count(), 1);
        assert_eq!(second_pass.matches(MD_END_MARKER).count(), 1);
        assert!(second_pass.contains("Keep compensation beads at 4C."));
    }

    #[test]
    fn rejects_empty_targets_and_installs_explicit_five_targets_with_dry_run() {
        let dir = tempdir().unwrap();
        let err = install_targets_in_dir(&[], dir.path(), false).unwrap_err();
        assert!(matches!(err, InstallerError::EmptyTargets));
        let err_dry = install_targets_in_dir(&[], dir.path(), true).unwrap_err();
        assert!(matches!(err_dry, InstallerError::EmptyTargets));

        let all = AgentTarget::all();
        let dry_reports = install_targets_in_dir(&all, dir.path(), true).unwrap();
        assert_eq!(dry_reports.len(), 9);
        for rep in &dry_reports {
            assert!(rep.dry_run);
            assert!(!Path::new(&rep.config_path).exists());
        }

        let live_reports = install_targets_in_dir(&all, dir.path(), false).unwrap();
        assert_eq!(live_reports.len(), 9);
        for rep in &live_reports {
            assert!(rep.created);
            assert!(rep.backup_path.is_none());
            assert!(Path::new(&rep.config_path).exists());
        }

        let vscode_raw = fs::read_to_string(AgentTarget::Vscode.resolve_path_in_dir(dir.path())).unwrap();
        let vscode_val: Value = serde_json::from_str(&vscode_raw).unwrap();
        assert_eq!(vscode_val["servers"]["flowcyto"]["type"], "stdio");
        assert_eq!(vscode_val["servers"]["flowcyto"]["command"], "flowcyto-mcp");
    }

    #[test]
    fn refuses_to_overwrite_malformed_json() {
        let dir = tempdir().unwrap();
        let target_path = AgentTarget::Antigravity.resolve_path_in_dir(dir.path());
        fs::create_dir_all(target_path.parent().unwrap()).unwrap();
        fs::write(&target_path, "{ broken json ").unwrap();

        let err = install_target_in_dir(AgentTarget::Antigravity, dir.path(), false).unwrap_err();
        assert!(matches!(err, InstallerError::InvalidJson { .. }));
        assert_eq!(fs::read_to_string(&target_path).unwrap(), "{ broken json ");
    }

    #[cfg(unix)]
    #[test]
    fn refuses_live_and_dangling_symlinks_on_target_parent_and_backup() {
        use std::os::unix::fs::symlink;

        let dir = tempdir().unwrap();
        let outside = tempdir().unwrap();

        // 1. Live symlink target must be rejected without touching the pointed-to file.
        let outside_file = outside.path().join("victim.json");
        fs::write(&outside_file, r#"{"keep": true}"#).unwrap();
        let claude_path = AgentTarget::ClaudeCode.resolve_path_in_dir(dir.path());
        fs::create_dir_all(claude_path.parent().unwrap()).unwrap();
        symlink(&outside_file, &claude_path).unwrap();

        let err = install_target_in_dir(AgentTarget::ClaudeCode, dir.path(), false).unwrap_err();
        assert!(matches!(err, InstallerError::SymlinkNotAllowed(_)));
        assert_eq!(fs::read_to_string(&outside_file).unwrap(), r#"{"keep": true}"#);

        // 2. Dangling symlink target must be rejected without creating outside target.
        let dangling_outside = outside.path().join("should_not_be_created.toml");
        let codex_path = AgentTarget::Codex.resolve_path_in_dir(dir.path());
        fs::create_dir_all(codex_path.parent().unwrap()).unwrap();
        symlink(&dangling_outside, &codex_path).unwrap();

        let err = install_target_in_dir(AgentTarget::Codex, dir.path(), false).unwrap_err();
        assert!(matches!(err, InstallerError::SymlinkNotAllowed(_)));
        assert!(!dangling_outside.exists());

        // 3. Symlink parent config subdir must be rejected.
        let antigravity_dir = dir.path().join("antigravity");
        symlink(outside.path(), &antigravity_dir).unwrap();
        let err = install_target_in_dir(AgentTarget::Antigravity, dir.path(), false).unwrap_err();
        assert!(matches!(err, InstallerError::SymlinkNotAllowed(_)));

        // 4. Dangling symlink at candidate backup path must NOT be followed by create_timestamped_backup.
        let bak_dir = tempdir().unwrap();
        let orig = bak_dir.path().join("config.json");
        fs::write(&orig, r#"{"original": true}"#).unwrap();
        let stamp = utc_compact_timestamp();
        let dangling_bak_target = outside.path().join("pwned.bak");
        let trap_bak = bak_dir.path().join(format!("config.json.{stamp}.bak"));
        symlink(&dangling_bak_target, &trap_bak).unwrap();

        let actual_bak = create_timestamped_backup(&orig).unwrap();
        assert_ne!(actual_bak, trap_bak);
        assert!(!dangling_bak_target.exists());
        assert_eq!(fs::read_to_string(&actual_bak).unwrap(), r#"{"original": true}"#);
    }
}
