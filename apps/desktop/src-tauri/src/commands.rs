use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use vsplit_core::config::{load_app_config, save_app_config};
use vsplit_core::schemas::app_config::AppConfig;
use vsplit_core::toolchain::refresh_toolchain;

use crate::cli_shim;
use crate::DesktopState;

#[derive(Serialize)]
pub struct BootstrapPayload {
    pub base_url: String,
    pub token: String,
    pub boot_ms: u128,
    pub os: &'static str,
}

#[tauri::command]
pub fn get_server_bootstrap(state: State<'_, DesktopState>) -> BootstrapPayload {
    BootstrapPayload {
        base_url: state.bootstrap.base_url.clone(),
        token: state.bootstrap.token.clone(),
        boot_ms: state.boot_ms,
        os: std::env::consts::OS,
    }
}

#[tauri::command]
pub fn get_app_config() -> Result<AppConfig, String> {
    load_app_config().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_app_config(
    app: AppHandle,
    state: State<'_, DesktopState>,
    mut config: AppConfig,
) -> Result<AppConfig, String> {
    config.max_recent_folders = config.effective_max_recent();
    config.prune_missing_recent_folders();
    // Preserve live persisted window geometry so unrelated form saves never clobber it.
    if let Ok(existing) = load_app_config() {
        config.window = existing.window;
    }
    save_app_config(&config).map_err(|e| e.to_string())?;
    state.window_tracker.set_remember_enabled(
        config.remember_window_state,
        app.get_webview_window("main").as_ref(),
    );
    // Refresh session MediaToolchain cache immediately so newly picked ffmpeg/ffprobe paths apply.
    let _ = refresh_toolchain(&config);
    load_app_config().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn reset_window_state(
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> Result<AppConfig, String> {
    if let Some(main_window) = app.get_webview_window("main") {
        state.window_tracker.reset_window(&main_window)
    } else {
        let mut cfg = load_app_config().unwrap_or_default();
        cfg.window = None;
        save_app_config(&cfg).map_err(|e| e.to_string())?;
        Ok(cfg)
    }
}

#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("Select vsplit video folder")
            .blocking_pick_folder()
            .and_then(|fp| fp.into_path().ok())
            .map(|p| p.display().to_string())
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn pick_file(app: AppHandle, title: Option<String>) -> Result<Option<String>, String> {
    let dialog_title = title.unwrap_or_else(|| "Select file".to_string());
    tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title(&dialog_title)
            .blocking_pick_file()
            .and_then(|fp| fp.into_path().ok())
            .map(|p| p.display().to_string())
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn repair_cli_shim(app: AppHandle) -> Result<String, String> {
    cli_shim::sync_if_needed(&app).map_err(|e| e.to_string())
}
