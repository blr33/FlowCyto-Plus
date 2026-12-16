pub mod accel;
pub mod agent_installer;
pub mod vault;
pub mod ws_bridge;

use accel::{bin_2d_parallel, parse_fcs31_file, summarize_fcs31, Bin2DResult, FcsSummary};
use agent_installer::{install_targets, AgentTarget, InstallReport};
use std::path::PathBuf;
use std::sync::Mutex;
use vault::{VaultFileEntry, WorkspaceVault};
use ws_bridge::{
    allowed_origin_patterns, WsBridgeHandle, WsBridgeStatus, DEFAULT_WS_HOST, DEFAULT_WS_PORT,
};

pub struct DesktopState {
    ws_bridge: Mutex<Option<WsBridgeHandle>>,
}

impl Default for DesktopState {
    fn default() -> Self {
        Self {
            ws_bridge: Mutex::new(None),
        }
    }
}

pub mod commands {
    use super::*;

    #[tauri::command]
    pub fn vault_read_workspace(
        vault_root: String,
        relative_path: String,
    ) -> Result<serde_json::Value, String> {
        let vault = WorkspaceVault::open(&vault_root).map_err(|e| e.to_string())?;
        vault
            .read_workspace(&relative_path)
            .map_err(|e| e.to_string())
    }

    #[tauri::command]
    pub fn vault_write_workspace(
        vault_root: String,
        relative_path: String,
        workspace: serde_json::Value,
    ) -> Result<String, String> {
        let vault = WorkspaceVault::open_or_create(&vault_root).map_err(|e| e.to_string())?;
        let written = vault
            .write_workspace(&relative_path, &workspace)
            .map_err(|e| e.to_string())?;
        Ok(written.display().to_string())
    }

    #[tauri::command]
    pub fn vault_list_fcs(vault_root: String) -> Result<Vec<VaultFileEntry>, String> {
        let vault = WorkspaceVault::open(&vault_root).map_err(|e| e.to_string())?;
        vault.list_fcs_files().map_err(|e| e.to_string())
    }

    #[tauri::command]
    pub fn accel_parse_fcs_summary(
        vault_root: String,
        relative_path: String,
    ) -> Result<FcsSummary, String> {
        let vault = WorkspaceVault::open(&vault_root).map_err(|e| e.to_string())?;
        let contained = vault
            .resolve_contained(&relative_path)
            .map_err(|e| e.to_string())?;
        let parsed = parse_fcs31_file(&contained).map_err(|e| e.to_string())?;
        Ok(summarize_fcs31(&parsed))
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
        use tauri::Manager;
        tauri::Builder::default()
            .manage(DesktopState::default())
            .setup(|app| {
                let handle = tauri::async_runtime::block_on(WsBridgeHandle::start(DEFAULT_WS_PORT));
                if let Ok(bridge) = handle {
                    let state = app.state::<DesktopState>();
                    if let Ok(mut guard) = state.ws_bridge.lock() {
                        *guard = Some(bridge);
                    };
                }
                Ok(())
            })
            .invoke_handler(tauri::generate_handler![
                commands::vault_read_workspace,
                commands::vault_write_workspace,
                commands::vault_list_fcs,
                commands::accel_parse_fcs_summary,
                commands::accel_bin_2d,
                commands::install_agent_configs,
                commands::ws_bridge_status,
                commands::open_plot_window,
                commands::sync_window_state,
            ])
            .run(tauri::generate_context!())
            .expect("error while running FlowCyto desktop application");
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
    fn tauri_conf_enforces_bundle_id_frontend_dist_icons_and_file_associations() {
        let raw = include_str!("../tauri.conf.json");
        let conf: serde_json::Value = serde_json::from_str(raw).unwrap();

        let id = conf["identifier"].as_str().unwrap();
        assert_eq!(id, "org.flowcyto.desktop");
        assert!(!id.ends_with(".app"));

        assert_eq!(conf["build"]["frontendDist"].as_str().unwrap(), "../../web/dist");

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
        for required_ext in ["fcs", "wsp", "flowcyto.json", "lmd", "acs"] {
            assert!(
                exts.contains(&required_ext),
                "missing file association {required_ext}"
            );
        }
    }

    #[test]
    fn tauri_command_wrappers_work_end_to_end() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().display().to_string();

        let ws = serde_json::json!({ "name": "Command Smoke Test", "schemaVersion": 1 });
        let written = commands::vault_write_workspace(
            root.clone(),
            "smoke.flowcyto.json".to_string(),
            ws.clone(),
        )
        .unwrap();
        assert!(written.ends_with("smoke.flowcyto.json"));

        let loaded =
            commands::vault_read_workspace(root.clone(), "smoke.flowcyto.json".to_string())
                .unwrap();
        assert_eq!(loaded, ws);

        // Traversal through command wrapper must fail.
        assert!(
            commands::vault_read_workspace(root.clone(), "../escape.flowcyto.json".to_string())
                .is_err()
        );

        // Write an FCS 3.1 file and verify vault_list_fcs + accel_parse_fcs_summary.
        let vault = WorkspaceVault::open(dir.path()).unwrap();
        let fcs = accel::encode_test_fcs31(
            &["FSC-A", "SSC-A"],
            &[vec![100.0, 200.0, 300.0], vec![10.0, 20.0, 30.0]],
            true,
        );
        vault.write_bytes_atomic("samples/demo.fcs", &fcs).unwrap();

        let listed = commands::vault_list_fcs(root.clone()).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].relative_path, "samples/demo.fcs");

        let summary =
            commands::accel_parse_fcs_summary(root.clone(), "samples/demo.fcs".to_string())
                .unwrap();
        assert_eq!(summary.event_count, 3);
        assert_eq!(summary.channel_count, 2);
        assert!((summary.channels[0].mean - 200.0).abs() < 1e-6);

        // Traversal via accel_parse_fcs_summary must also be blocked.
        assert!(commands::accel_parse_fcs_summary(root.clone(), "../secret.fcs".to_string()).is_err());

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
    fn plot_window_validators_block_injection_and_allow_valid_queries() {
        assert!(commands::validate_plot_window_label("plot-sample0-gate1").is_ok());
        assert!(commands::validate_plot_window_label("main").is_err());
        assert!(commands::validate_plot_window_label("plot-../evil").is_err());
        assert!(commands::validate_plot_window_label("plot-bad space").is_err());

        let path = commands::build_plot_window_path("view=popout&sample=0&gate=cd4").unwrap();
        assert_eq!(path, PathBuf::from("index.html?view=popout&sample=0&gate=cd4"));
        assert!(commands::build_plot_window_path("https://evil.example").is_err());
        assert!(commands::build_plot_window_path("../etc/passwd").is_err());
        assert!(commands::build_plot_window_path("/absolute").is_err());
    }
}
