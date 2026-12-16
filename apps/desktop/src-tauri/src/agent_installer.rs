use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::fs::{self, OpenOptions};
use std::io::Write;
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
        ]
    }

    pub fn format(&self) -> ConfigFormat {
        match self {
            Self::ClaudeCode | Self::ClaudeDesktop | Self::Antigravity => ConfigFormat::Json,
            Self::Codex => ConfigFormat::Toml,
            Self::Chatgpt => ConfigFormat::Markdown,
        }
    }

    /// Resolves the target configuration file path. When `base_dir` is provided (e.g. via
    /// `--config-dir` or tests), all platform configs are placed neatly under `base_dir`.
    pub fn resolve_path(&self, base_dir: Option<&Path>) -> Result<PathBuf, InstallerError> {
        if let Some(dir) = base_dir {
            return Ok(match self {
                Self::ClaudeCode => dir.join("claude-code").join(".claude.json"),
                Self::ClaudeDesktop => dir.join("claude-desktop").join("claude_desktop_config.json"),
                Self::Codex => dir.join("codex").join("config.toml"),
                Self::Antigravity => dir.join("antigravity").join("mcp_config.json"),
                Self::Chatgpt => dir.join("chatgpt").join("FLOWCYTO_CHATGPT.md"),
            });
        }

        let home = home_dir().ok_or(InstallerError::NoHomeDir)?;
        Ok(match self {
            Self::ClaudeCode => home.join(".claude.json"),
            Self::ClaudeDesktop => {
                #[cfg(target_os = "macos")]
                {
                    home.join("Library")
                        .join("Application Support")
                        .join("Claude")
                        .join("claude_desktop_config.json")
                }
                #[cfg(target_os = "windows")]
                {
                    std::env::var_os("APPDATA")
                        .map(PathBuf::from)
                        .unwrap_or_else(|| home.join("AppData").join("Roaming"))
                        .join("Claude")
                        .join("claude_desktop_config.json")
                }
                #[cfg(not(any(target_os = "macos", target_os = "windows")))]
                {
                    home.join(".config")
                        .join("Claude")
                        .join("claude_desktop_config.json")
                }
            }
            Self::Codex => home.join(".codex").join("config.toml"),
            Self::Antigravity => home
                .join(".gemini")
                .join("antigravity")
                .join("mcp_config.json"),
            Self::Chatgpt => home.join(".flowcyto").join("FLOWCYTO_CHATGPT.md"),
        })
    }
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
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

    let mut flowcyto = Table::new();
    flowcyto["command"] = toml_edit::value("flowcyto-mcp");
    let args = Array::new();
    flowcyto["args"] = toml_edit::value(args);

    let mut env_tbl = Table::new();
    env_tbl["FLOWCYTO_WS_PORT"] = toml_edit::value("47831");
    env_tbl["FLOWCYTO_WS_URL"] = toml_edit::value("ws://127.0.0.1:47831");
    flowcyto["env"] = Item::Table(env_tbl);

    doc["mcp_servers"]["flowcyto"] = Item::Table(flowcyto);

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

/// Installs/merges FlowCyto configuration for a single agent target with timestamped `.bak` backup.
pub fn install_target(
    target: AgentTarget,
    base_dir: Option<&Path>,
    dry_run: bool,
) -> Result<InstallReport, InstallerError> {
    let path = target.resolve_path(base_dir)?;
    let path_label = path.display().to_string();
    let existed = path.exists();
    let existing_content = if existed {
        Some(fs::read_to_string(&path)?)
    } else {
        None
    };

    let format = target.format();
    let merged = match format {
        ConfigFormat::Json => merge_json_mcp_config(existing_content.as_deref(), &path_label)?,
        ConfigFormat::Toml => merge_toml_codex_config(existing_content.as_deref(), &path_label)?,
        ConfigFormat::Markdown => merge_markdown_config(existing_content.as_deref()),
    };

    let mut backup_path_out: Option<String> = None;

    if !dry_run {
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

pub fn install_targets(
    targets: &[AgentTarget],
    base_dir: Option<&Path>,
    dry_run: bool,
) -> Result<Vec<InstallReport>, InstallerError> {
    let selected = if targets.is_empty() {
        AgentTarget::all()
    } else {
        targets.to_vec()
    };

    let mut reports = Vec::with_capacity(selected.len());
    for target in selected {
        reports.push(install_target(target, base_dir, dry_run)?);
    }
    Ok(reports)
}

fn create_timestamped_backup(original: &Path) -> Result<PathBuf, InstallerError> {
    let stamp = utc_compact_timestamp();
    let file_name = original
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("config");
    let parent = original.parent().unwrap_or_else(|| Path::new("."));

    let mut attempt = 0u32;
    let backup_path = loop {
        let candidate_name = if attempt == 0 {
            format!("{file_name}.{stamp}.bak")
        } else {
            format!("{file_name}.{stamp}.{attempt}.bak")
        };
        let candidate = parent.join(candidate_name);
        if !candidate.exists() {
            break candidate;
        }
        attempt += 1;
    };

    fs::copy(original, &backup_path)?;
    Ok(backup_path)
}

fn write_atomic(target: &Path, bytes: &[u8]) -> Result<(), InstallerError> {
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    let file_name = target
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("config");
    let pid = std::process::id();
    let tmp_path = loop {
        let seq = INSTALL_SEQ.fetch_add(1, Ordering::Relaxed);
        let candidate = parent.join(format!(".{file_name}.{pid}.{seq}.tmp"));
        if !candidate.exists() {
            break candidate;
        }
    };

    let res = (|| -> Result<(), std::io::Error> {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();

    if let Err(err) = res {
        let _ = fs::remove_file(&tmp_path);
        return Err(InstallerError::Io(err));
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
        let target_path = AgentTarget::ClaudeDesktop
            .resolve_path(Some(dir.path()))
            .unwrap();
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

        let report = install_target(AgentTarget::ClaudeDesktop, Some(dir.path()), false).unwrap();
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
        let target_path = AgentTarget::Codex.resolve_path(Some(dir.path())).unwrap();
        fs::create_dir_all(target_path.parent().unwrap()).unwrap();

        let original = r#"# User Codex configuration
model = "gpt-5"

[mcp_servers.github]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-github"]
"#;
        fs::write(&target_path, original).unwrap();

        let report = install_target(AgentTarget::Codex, Some(dir.path()), false).unwrap();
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
    fn markdown_merge_is_idempotent_and_preserves_user_notes_with_bak() {
        let dir = tempdir().unwrap();
        let target_path = AgentTarget::Chatgpt.resolve_path(Some(dir.path())).unwrap();
        fs::create_dir_all(target_path.parent().unwrap()).unwrap();

        let original = "# My Lab Cytometry Notes\n\nKeep compensation beads at 4C.\n";
        fs::write(&target_path, original).unwrap();

        let r1 = install_target(AgentTarget::Chatgpt, Some(dir.path()), false).unwrap();
        assert!(r1.backup_path.is_some());
        let first_pass = fs::read_to_string(&target_path).unwrap();
        assert!(first_pass.contains("# My Lab Cytometry Notes"));
        assert!(first_pass.contains("Keep compensation beads at 4C."));
        assert!(first_pass.contains("http://127.0.0.1:47832/mcp"));

        // Second run must replace in-place without duplicating the FlowCyto block.
        let r2 = install_target(AgentTarget::Chatgpt, Some(dir.path()), false).unwrap();
        assert!(r2.backup_path.is_some());
        let second_pass = fs::read_to_string(&target_path).unwrap();
        assert_eq!(second_pass.matches(MD_START_MARKER).count(), 1);
        assert_eq!(second_pass.matches(MD_END_MARKER).count(), 1);
        assert!(second_pass.contains("Keep compensation beads at 4C."));
    }

    #[test]
    fn installs_all_five_targets_and_supports_dry_run() {
        let dir = tempdir().unwrap();
        let dry_reports = install_targets(&[], Some(dir.path()), true).unwrap();
        assert_eq!(dry_reports.len(), 5);
        for rep in &dry_reports {
            assert!(rep.dry_run);
            assert!(!Path::new(&rep.config_path).exists());
        }

        let live_reports = install_targets(&[], Some(dir.path()), false).unwrap();
        assert_eq!(live_reports.len(), 5);
        for rep in &live_reports {
            assert!(rep.created);
            assert!(rep.backup_path.is_none());
            assert!(Path::new(&rep.config_path).exists());
        }
    }

    #[test]
    fn refuses_to_overwrite_malformed_json() {
        let dir = tempdir().unwrap();
        let target_path = AgentTarget::Antigravity
            .resolve_path(Some(dir.path()))
            .unwrap();
        fs::create_dir_all(target_path.parent().unwrap()).unwrap();
        fs::write(&target_path, "{ broken json ").unwrap();

        let err = install_target(AgentTarget::Antigravity, Some(dir.path()), false).unwrap_err();
        assert!(matches!(err, InstallerError::InvalidJson { .. }));
        assert_eq!(fs::read_to_string(&target_path).unwrap(), "{ broken json ");
    }
}
