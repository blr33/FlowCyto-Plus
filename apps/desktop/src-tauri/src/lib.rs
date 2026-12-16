pub mod accel;
pub mod agent_installer;
pub mod vault;
pub mod ws_bridge;

use accel::{bin_2d_parallel, parse_fcs31_file, summarize_fcs31, Bin2DResult, FcsSummary};
use agent_installer::{install_targets, AgentTarget, InstallReport};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use vault::{VaultFileEntry, WorkspaceVault};
use ws_bridge::{
    allowed_origin_patterns, WsBridgeHandle, WsBridgeStatus, DEFAULT_WS_HOST, DEFAULT_WS_PORT,
};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenedFileEntry {
    pub path: String,
    pub name: String,
}

fn default_vault_root() -> PathBuf {
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        PathBuf::from(home).join(".flowcyto").join("vault")
    } else {
        std::env::temp_dir().join("flowcyto-vault")
    }
}

/// Checks whether a normalized path string refers to filesystem root or a protected OS directory.
fn is_forbidden_vault_root_str(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return true;
    }

    // Normalize separators to '/' and strip trailing slashes (except bare "/")
    let normalized = trimmed.replace('\\', "/");
    let stripped = normalized.trim_end_matches('/');

    // Bare Unix root "/" or empty after stripping slashes
    if stripped.is_empty() {
        return true;
    }

    // Windows bare drive roots like "C:" / "C:/" / "C:\"
    if stripped.len() == 2
        && stripped.as_bytes()[0].is_ascii_alphabetic()
        && stripped.as_bytes()[1] == b':'
    {
        return true;
    }

    let lower = stripped.to_ascii_lowercase();

    // Forbidden Unix system roots (and anything nested under them)
    const FORBIDDEN_UNIX_PREFIXES: &[&str] = &[
        "/system",
        "/etc",
        "/private/etc",
        "/usr",
        "/bin",
        "/sbin",
        "/lib",
        "/lib64",
        "/boot",
        "/dev",
        "/proc",
        "/sys",
        "/root",
        "/library",
        "/applications",
        "/windows",
    ];
    for prefix in FORBIDDEN_UNIX_PREFIXES {
        if lower == *prefix || lower.starts_with(&format!("{prefix}/")) {
            return true;
        }
    }

    // Forbidden Windows system roots (e.g., C:\Windows, C:\Program Files, C:\ProgramData)
    if lower.len() >= 3
        && lower.as_bytes()[0].is_ascii_alphabetic()
        && lower.as_bytes()[1] == b':'
        && lower.as_bytes()[2] == b'/'
    {
        let drive_rel = &lower[2..];
        const FORBIDDEN_WIN_PREFIXES: &[&str] = &[
            "/windows",
            "/program files",
            "/program files (x86)",
            "/programdata",
            "/system volume information",
        ];
        for prefix in FORBIDDEN_WIN_PREFIXES {
            if drive_rel == *prefix || drive_rel.starts_with(&format!("{prefix}/")) {
                return true;
            }
        }
    }

    false
}

/// Validate that a candidate vault root is an existing canonical directory and is NOT `/` or a
/// protected OS/system directory (`/System`, `/etc`, `/usr`, `/Windows`, `C:\Windows`, etc.).
pub fn validate_vault_root(path: impl AsRef<Path>) -> Result<PathBuf, String> {
    let raw = path.as_ref();
    let raw_str = raw.to_string_lossy();
    if is_forbidden_vault_root_str(&raw_str) {
        return Err(format!(
            "refusing unsafe or system directory as vault root: {raw_str}"
        ));
    }

    if !raw.exists() {
        return Err(format!("vault root does not exist: {}", raw.display()));
    }

    let canon = fs::canonicalize(raw)
        .map_err(|e| format!("failed to canonicalize vault root {}: {e}", raw.display()))?;

    if !canon.is_dir() {
        return Err(format!(
            "vault root is not a directory: {}",
            canon.display()
        ));
    }

    // Reject filesystem roots (Unix `/` or Windows `C:\`) and canonicalized system dirs.
    if canon.parent().is_none() || is_forbidden_vault_root_str(&canon.to_string_lossy()) {
        return Err(format!(
            "refusing unsafe or system directory as vault root: {}",
            canon.display()
        ));
    }

    Ok(canon)
}

/// Checks whether a file has a supported cytometry extension for OS file-open allowlisting.
pub fn is_supported_cytometry_file(path: &Path) -> bool {
    let name = match path.file_name().and_then(|s| s.to_str()) {
        Some(n) => n.to_ascii_lowercase(),
        None => return false,
    };
    name.ends_with(".fcs")
        || name.ends_with(".wsp")
        || name.ends_with(".lmd")
        || name.ends_with(".acs")
        || name.ends_with(".flowcyto.json")
        || name.ends_with(".flowcyto")
}

pub struct DesktopState {
    ws_bridge: Mutex<Option<WsBridgeHandle>>,
    vault_root: Mutex<PathBuf>,
    opened_files: Mutex<Vec<PathBuf>>,
}

impl Default for DesktopState {
    fn default() -> Self {
        Self {
            ws_bridge: Mutex::new(None),
            vault_root: Mutex::new(default_vault_root()),
            opened_files: Mutex::new(Vec::new()),
        }
    }
}

impl DesktopState {
    pub fn with_vault_root(root: PathBuf) -> Result<Self, String> {
        let valid = validate_vault_root(&root)?;
        Ok(Self {
            ws_bridge: Mutex::new(None),
            vault_root: Mutex::new(valid),
            opened_files: Mutex::new(Vec::new()),
        })
    }

    pub fn get_vault_root(&self) -> Result<String, String> {
        let guard = self
            .vault_root
            .lock()
            .map_err(|_| "failed to lock vault_root state".to_string())?;
        Ok(guard.display().to_string())
    }

    pub fn set_vault_root(&self, path: impl AsRef<Path>) -> Result<String, String> {
        let valid = validate_vault_root(path)?;
        let mut guard = self
            .vault_root
            .lock()
            .map_err(|_| "failed to lock vault_root state".to_string())?;
        *guard = valid.clone();
        Ok(valid.display().to_string())
    }

    fn open_pinned_vault(&self, create_if_missing: bool) -> Result<WorkspaceVault, String> {
        let root = {
            let guard = self
                .vault_root
                .lock()
                .map_err(|_| "failed to lock vault_root state".to_string())?;
            guard.clone()
        };
        if is_forbidden_vault_root_str(&root.to_string_lossy()) {
            return Err(format!(
                "pinned vault root is not allowed: {}",
                root.display()
            ));
        }
        if create_if_missing {
            WorkspaceVault::open_or_create(&root).map_err(|e| e.to_string())
        } else {
            WorkspaceVault::open(&root).map_err(|e| e.to_string())
        }
    }

    pub fn read_workspace(&self, relative_path: &str) -> Result<serde_json::Value, String> {
        let vault = self.open_pinned_vault(false)?;
        vault
            .read_workspace(relative_path)
            .map_err(|e| e.to_string())
    }

    pub fn write_workspace(
        &self,
        relative_path: &str,
        workspace: &serde_json::Value,
    ) -> Result<String, String> {
        let vault = self.open_pinned_vault(true)?;
        let written = vault
            .write_workspace(relative_path, workspace)
            .map_err(|e| e.to_string())?;
        Ok(written.display().to_string())
    }

    pub fn list_fcs(&self) -> Result<Vec<VaultFileEntry>, String> {
        let vault = self.open_pinned_vault(false)?;
        vault.list_fcs_files().map_err(|e| e.to_string())
    }

    pub fn parse_fcs_summary(&self, relative_path: &str) -> Result<FcsSummary, String> {
        let vault = self.open_pinned_vault(false)?;
        let contained = vault
            .resolve_contained(relative_path)
            .map_err(|e| e.to_string())?;
        let parsed = parse_fcs31_file(&contained).map_err(|e| e.to_string())?;
        Ok(summarize_fcs31(&parsed))
    }

    /// Allowlists a file opened via OS `RunEvent::Opened` or startup CLI arguments.
    pub fn allowlist_opened_file(&self, path: impl AsRef<Path>) -> Result<OpenedFileEntry, String> {
        let p = path.as_ref();
        if !is_supported_cytometry_file(p) {
            return Err(format!(
                "unsupported file type for OS open: {}",
                p.display()
            ));
        }
        let canon = fs::canonicalize(p)
            .map_err(|e| format!("failed to canonicalize opened file {}: {e}", p.display()))?;
        if !canon.is_file() {
            return Err(format!("opened path is not a file: {}", canon.display()));
        }
        let name = canon
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("unknown")
            .to_string();

        let mut guard = self
            .opened_files
            .lock()
            .map_err(|_| "failed to lock opened_files state".to_string())?;
        if !guard.contains(&canon) {
            guard.push(canon.clone());
        }

        Ok(OpenedFileEntry {
            path: canon.display().to_string(),
            name,
        })
    }

    pub fn get_opened_files(&self) -> Result<Vec<OpenedFileEntry>, String> {
        let guard = self
            .opened_files
            .lock()
            .map_err(|_| "failed to lock opened_files state".to_string())?;
        Ok(guard
            .iter()
            .map(|p| OpenedFileEntry {
                path: p.display().to_string(),
                name: p
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("unknown")
                    .to_string(),
            })
            .collect())
    }

    /// Reads bytes of a file ONLY if it was explicitly allowlisted via OS open events or startup args.
    pub fn read_opened_file(&self, path: &str) -> Result<Vec<u8>, String> {
        let canon = fs::canonicalize(path)
            .map_err(|e| format!("opened file not accessible ({path}): {e}"))?;
        let allowed = {
            let guard = self
                .opened_files
                .lock()
                .map_err(|_| "failed to lock opened_files state".to_string())?;
            guard.contains(&canon)
        };
        if !allowed {
            return Err(format!(
                "access denied: file was not opened via OS file association or startup args: {path}"
            ));
        }
        fs::read(&canon).map_err(|e| format!("failed to read opened file: {e}"))
    }
}

/// Scans startup CLI args (e.g., Windows / Linux double-click launches) and allowlists any valid
/// cytometry files in `DesktopState`.
pub fn register_startup_file_args(state: &DesktopState, args: &[String]) -> Vec<OpenedFileEntry> {
    let mut opened = Vec::new();
    for arg in args {
        if arg.starts_with('-') || arg.trim().is_empty() {
            continue;
        }
        let path = PathBuf::from(arg);
        if path.is_file() && is_supported_cytometry_file(&path) {
            if let Ok(entry) = state.allowlist_opened_file(&path) {
                opened.push(entry);
            }
        }
    }
    opened
}

pub mod commands {
    use super::*;

    #[tauri::command]
    pub fn vault_get_root(state: tauri::State<'_, DesktopState>) -> Result<String, String> {
        state.get_vault_root()
    }

    #[tauri::command]
    pub fn vault_set_root(
        state: tauri::State<'_, DesktopState>,
        path: String,
    ) -> Result<String, String> {
        state.set_vault_root(path)
    }

    #[tauri::command]
    pub fn vault_read_workspace(
        state: tauri::State<'_, DesktopState>,
        relative_path: String,
    ) -> Result<serde_json::Value, String> {
        state.read_workspace(&relative_path)
    }

    #[tauri::command]
    pub fn vault_write_workspace(
        state: tauri::State<'_, DesktopState>,
        relative_path: String,
        workspace: serde_json::Value,
    ) -> Result<String, String> {
        state.write_workspace(&relative_path, &workspace)
    }

    #[tauri::command]
    pub fn vault_list_fcs(
        state: tauri::State<'_, DesktopState>,
    ) -> Result<Vec<VaultFileEntry>, String> {
        state.list_fcs()
    }

    #[tauri::command]
    pub fn accel_parse_fcs_summary(
        state: tauri::State<'_, DesktopState>,
        relative_path: String,
    ) -> Result<FcsSummary, String> {
        state.parse_fcs_summary(&relative_path)
    }

    #[tauri::command]
    pub fn accel_bin_2d(
        x: Vec<f32>,
        y: Vec<f32>,
        mask: Option<Vec<u8>>,
        bins: usize,
        x_range: Option<(f32, f32)>,
        y_range: Option<(f32, f32)>,
    ) -> Result<Bin2DResult, String> {
        bin_2d_parallel(&x, &y, mask.as_deref(), bins, x_range, y_range)
            .map_err(|e| e.to_string())
    }

    #[tauri::command]
    pub fn install_agent_configs(
        targets: Vec<AgentTarget>,
        config_dir: Option<String>,
        dry_run: Option<bool>,
    ) -> Result<Vec<InstallReport>, String> {
        let base_dir = config_dir.map(PathBuf::from);
        install_targets(&targets, base_dir.as_deref(), dry_run.unwrap_or(false))
            .map_err(|e| e.to_string())
    }

    #[tauri::command]
    pub fn ws_bridge_status(
        state: tauri::State<'_, DesktopState>,
    ) -> Result<WsBridgeStatus, String> {
        let guard = state
            .ws_bridge
            .lock()
            .map_err(|_| "failed to lock ws_bridge state".to_string())?;
        if let Some(handle) = guard.as_ref() {
            Ok(handle.status())
        } else {
            Ok(WsBridgeStatus {
                running: false,
                host: DEFAULT_WS_HOST.to_string(),
                port: DEFAULT_WS_PORT,
                url: format!("ws://{DEFAULT_WS_HOST}:{DEFAULT_WS_PORT}"),
                connected_clients: 0,
                allowed_origins: allowed_origin_patterns(),
            })
        }
    }

    #[tauri::command]
    pub fn get_opened_files(
        state: tauri::State<'_, DesktopState>,
    ) -> Result<Vec<OpenedFileEntry>, String> {
        state.get_opened_files()
    }

    #[tauri::command]
    pub fn read_opened_file(
        state: tauri::State<'_, DesktopState>,
        path: String,
    ) -> Result<Vec<u8>, String> {
        state.read_opened_file(&path)
    }

    pub fn validate_plot_window_label(label: &str) -> Result<(), String> {
        if !label.starts_with("plot-") || label.len() > 64 {
            return Err("window label must start with 'plot-' and be <= 64 chars".to_string());
        }
        if !label
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err("window label contains invalid characters".to_string());
        }
        Ok(())
    }

    pub fn build_plot_window_path(query: &str) -> Result<PathBuf, String> {
        let trimmed = query.trim().trim_start_matches('?');
        if trimmed.contains("://")
            || trimmed.contains("..")
            || trimmed.contains('\n')
            || trimmed.contains('\r')
            || trimmed.starts_with('/')
        {
            return Err("invalid plot window query string".to_string());
        }
        let rel = if trimmed.is_empty() {
            "index.html".to_string()
        } else {
            format!("index.html?{trimmed}")
        };
        Ok(PathBuf::from(rel))
    }

    #[tauri::command]
    pub fn open_plot_window(
        app: tauri::AppHandle,
        label: String,
        title: String,
        query: String,
        width: Option<f64>,
        height: Option<f64>,
    ) -> Result<String, String> {
        use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

        validate_plot_window_label(&label)?;
        let rel_path = build_plot_window_path(&query)?;

        if let Some(existing) = app.get_webview_window(&label) {
            let _ = existing.unminimize();
            let _ = existing.set_focus();
            let _ = existing.set_title(&title);
            return Ok(label);
        }

        let w = width.unwrap_or(820.0).clamp(520.0, 1800.0);
        let h = height.unwrap_or(680.0).clamp(440.0, 1400.0);

        WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(rel_path))
            .title(title)
            .inner_size(w, h)
            .min_inner_size(520.0, 440.0)
            .resizable(true)
            .build()
            .map_err(|e| format!("failed to open plot window: {e}"))?;

        Ok(label)
    }

    #[tauri::command]
    pub fn sync_window_state(
        app: tauri::AppHandle,
        payload: serde_json::Value,
    ) -> Result<(), String> {
        use tauri::Emitter;
        app.emit("flowcyto:window-sync", payload)
            .map_err(|e| format!("failed to broadcast window state: {e}"))
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(has_tauri_context)]
    {
        use tauri::{Emitter, Manager};
        let app = tauri::Builder::default()
            .manage(DesktopState::default())
            .setup(|app| {
                let state = app.state::<DesktopState>();

                // Pin default vault root to app_data_dir/vault
                if let Ok(app_data) = app.path().app_data_dir() {
                    let vault_dir = app_data.join("vault");
                    let _ = fs::create_dir_all(&vault_dir);
                    let _ = state.set_vault_root(&vault_dir);
                }

                // Start embedded localhost WS bridge on :47831
                let handle = tauri::async_runtime::block_on(WsBridgeHandle::start(DEFAULT_WS_PORT));
                if let Ok(bridge) = handle {
                    if let Ok(mut guard) = state.ws_bridge.lock() {
                        *guard = Some(bridge);
                    };
                }

                // Allowlist and emit any cytometry files passed via OS startup args
                let startup_args: Vec<String> = std::env::args().skip(1).collect();
                for entry in register_startup_file_args(&state, &startup_args) {
                    let _ = app.emit("flowcyto:open-file", &entry);
                }

                Ok(())
            })
            .invoke_handler(tauri::generate_handler![
                commands::vault_get_root,
                commands::vault_set_root,
                commands::vault_read_workspace,
                commands::vault_write_workspace,
                commands::vault_list_fcs,
                commands::accel_parse_fcs_summary,
                commands::accel_bin_2d,
                commands::install_agent_configs,
                commands::ws_bridge_status,
                commands::get_opened_files,
                commands::read_opened_file,
                commands::open_plot_window,
                commands::sync_window_state,
            ])
            .build(tauri::generate_context!())
            .expect("error while building FlowCyto desktop application");

        app.run(|app_handle, event| {
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            if let tauri::RunEvent::Opened { urls } = event {
                let state = app_handle.state::<DesktopState>();
                for url in urls {
                    if let Ok(path) = url.to_file_path() {
                        if let Ok(entry) = state.allowlist_opened_file(&path) {
                            let _ = app_handle.emit("flowcyto:open-file", &entry);
                        }
                    }
                }
            }
            #[cfg(not(any(target_os = "macos", target_os = "ios")))]
            let _ = (app_handle, event);
        });
    }

    #[cfg(not(has_tauri_context))]
    {
        eprintln!(
            "FlowCyto desktop binary compiled without bundle icons; generate icons/ before launching."
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tauri_conf_enforces_bundle_id_frontend_dist_icons_csp_dragdrop_and_file_associations() {
        let raw = include_str!("../tauri.conf.json");
        let conf: serde_json::Value = serde_json::from_str(raw).unwrap();

        let id = conf["identifier"].as_str().unwrap();
        assert_eq!(id, "org.flowcyto.desktop");
        assert!(!id.ends_with(".app"));

        assert_eq!(
            conf["build"]["frontendDist"].as_str().unwrap(),
            "../../web/dist"
        );

        // Tightened CSP: script-src 'self' without 'unsafe-inline'
        let csp = conf["app"]["security"]["csp"].as_str().unwrap();
        assert!(csp.contains("default-src 'self';"));
        assert!(csp.contains("script-src 'self';"));
        assert!(
            !csp.contains("script-src 'self' 'unsafe-inline'"),
            "script-src must not permit 'unsafe-inline'"
        );
        assert!(csp.contains("worker-src 'self' blob:"));

        // Native Tauri drag-drop must be disabled on main window so HTML5 drops work cleanly
        let main_win = &conf["app"]["windows"][0];
        assert_eq!(main_win["label"].as_str().unwrap(), "main");
        assert_eq!(main_win["dragDropEnabled"].as_bool(), Some(false));

        let icons: Vec<&str> = conf["bundle"]["icon"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        for required in [
            "icons/32x32.png",
            "icons/128x128.png",
            "icons/128x128@2x.png",
            "icons/icon.icns",
            "icons/icon.ico",
        ] {
            assert!(icons.contains(&required), "missing icon {required}");
        }

        let exts: Vec<&str> = conf["bundle"]["fileAssociations"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|fa| fa["ext"].as_array().unwrap())
            .map(|v| v.as_str().unwrap())
            .collect();
        for required_ext in ["fcs", "wsp", "flowcyto", "flowcyto.json", "lmd", "acs"] {
            assert!(
                exts.contains(&required_ext),
                "missing file association {required_ext}"
            );
        }
    }

    #[test]
    fn pinned_vault_root_rejects_root_and_system_dirs_and_contains_operations() {
        let dir = tempfile::tempdir().unwrap();
        let state = DesktopState::default();

        // Reject root and protected OS/system directories
        for forbidden in [
            "/",
            "/System",
            "/System/Library",
            "/etc",
            "/usr",
            "/usr/local",
            "/Windows",
            "C:\\Windows",
            "C:\\Windows\\System32",
            "C:\\",
            "",
        ] {
            assert!(
                state.set_vault_root(forbidden).is_err(),
                "set_vault_root MUST reject forbidden path '{forbidden}'"
            );
        }

        // Reject non-existent directory and regular file
        let missing = dir.path().join("does_not_exist");
        assert!(state.set_vault_root(&missing).is_err());
        let regular_file = dir.path().join("not_a_dir.txt");
        fs::write(&regular_file, b"hello").unwrap();
        assert!(state.set_vault_root(&regular_file).is_err());

        // Accept valid canonical directory and pin it in DesktopState
        let pinned = state.set_vault_root(dir.path()).unwrap();
        assert_eq!(pinned, state.get_vault_root().unwrap());

        let ws = serde_json::json!({ "name": "Pinned Vault Smoke Test", "schemaVersion": 1 });
        let written = state.write_workspace("smoke.flowcyto.json", &ws).unwrap();
        assert!(written.ends_with("smoke.flowcyto.json"));

        let loaded = state.read_workspace("smoke.flowcyto.json").unwrap();
        assert_eq!(loaded, ws);

        // Traversal through pinned vault must fail
        assert!(state.read_workspace("../escape.flowcyto.json").is_err());
        assert!(state.read_workspace("/etc/passwd").is_err());

        // Write an FCS 3.1 file and verify list_fcs + parse_fcs_summary use pinned root
        let vault = WorkspaceVault::open(dir.path()).unwrap();
        let fcs = accel::encode_test_fcs31(
            &["FSC-A", "SSC-A"],
            &[vec![100.0, 200.0, 300.0], vec![10.0, 20.0, 30.0]],
            true,
        );
        vault.write_bytes_atomic("samples/demo.fcs", &fcs).unwrap();

        let listed = state.list_fcs().unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].relative_path, "samples/demo.fcs");

        let summary = state.parse_fcs_summary("samples/demo.fcs").unwrap();
        assert_eq!(summary.event_count, 3);
        assert_eq!(summary.channel_count, 2);
        assert!((summary.channels[0].mean - 200.0).abs() < 1e-6);

        // Traversal via parse_fcs_summary must also be blocked
        assert!(state.parse_fcs_summary("../secret.fcs").is_err());

        let binned = commands::accel_bin_2d(
            vec![0.0, 5.0, 10.0],
            vec![0.0, 5.0, 10.0],
            None,
            16,
            Some((0.0, 10.0)),
            Some((0.0, 10.0)),
        )
        .unwrap();
        assert_eq!(binned.total_binned, 3);

        let install_dir = tempfile::tempdir().unwrap();
        let reports = commands::install_agent_configs(
            vec![AgentTarget::ClaudeCode, AgentTarget::Codex],
            Some(install_dir.path().display().to_string()),
            Some(false),
        )
        .unwrap();
        assert_eq!(reports.len(), 2);
    }

    #[test]
    fn opened_files_allowlist_blocks_arbitrary_reads_and_allows_os_opened_cytometry_files() {
        let dir = tempfile::tempdir().unwrap();
        let fcs_path = dir.path().join("donor1.fcs");
        let secret_path = dir.path().join("other.fcs");
        let unsupported_path = dir.path().join("notes.txt");

        fs::write(&fcs_path, b"FCS3.1_TEST_BYTES").unwrap();
        fs::write(&secret_path, b"UNOPENED_SECRET").unwrap();
        fs::write(&unsupported_path, b"not cytometry").unwrap();

        let state = DesktopState::default();

        // Reading non-allowlisted file must be rejected even if it exists on disk
        assert!(state
            .read_opened_file(&secret_path.display().to_string())
            .is_err());

        // Unsupported file extension must be rejected by allowlist
        assert!(state.allowlist_opened_file(&unsupported_path).is_err());

        // Startup CLI args helper registers valid cytometry files and ignores flags / unsupported files
        let registered = register_startup_file_args(
            &state,
            &[
                "--debug".to_string(),
                unsupported_path.display().to_string(),
                fcs_path.display().to_string(),
            ],
        );
        assert_eq!(registered.len(), 1);
        assert_eq!(registered[0].name, "donor1.fcs");

        let list = state.get_opened_files().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "donor1.fcs");

        // Reading the allowlisted file succeeds; reading the other file still fails
        let bytes = state.read_opened_file(&list[0].path).unwrap();
        assert_eq!(bytes, b"FCS3.1_TEST_BYTES");
        assert!(state
            .read_opened_file(&secret_path.display().to_string())
            .is_err());
    }

    #[test]
    fn plot_window_validators_block_injection_and_allow_valid_queries() {
        assert!(commands::validate_plot_window_label("plot-sample0-gate1").is_ok());
        assert!(commands::validate_plot_window_label("main").is_err());
        assert!(commands::validate_plot_window_label("plot-../evil").is_err());
        assert!(commands::validate_plot_window_label("plot-bad space").is_err());

        let path = commands::build_plot_window_path("view=popout&sample=0&gate=cd4").unwrap();
        assert_eq!(
            path,
            PathBuf::from("index.html?view=popout&sample=0&gate=cd4")
        );
        assert!(commands::build_plot_window_path("https://evil.example").is_err());
        assert!(commands::build_plot_window_path("../etc/passwd").is_err());
        assert!(commands::build_plot_window_path("/absolute").is_err());
    }
}
