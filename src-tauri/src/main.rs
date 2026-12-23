#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod lan;
mod memory;
mod mcp;
mod metrics;
mod terminal;
mod drive;
mod firebase;
mod online;
mod web_mode;

use postdove::studio::{Sandbox, StudioRequest, StudioResponse};
use postdove::{Request, Response, collection::Collection, postman, send};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, WebviewWindow, WindowEvent,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};

struct Quitting(AtomicBool);

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[derive(Deserialize, Serialize)]
struct Workspace {
    collections: Vec<Collection>,
    requests: Vec<Request>,
}

impl Default for Workspace {
    fn default() -> Self {
        Self {
            collections: vec![Collection {
                name: "Local collection".into(),
                ..Default::default()
            }],
            requests: Vec::new(),
        }
    }
}

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("workspace.json"))
        .map_err(|error| error.to_string())
}

fn write_json(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or("Workspace path has no parent directory.")?;
    std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    serde_json::to_writer(&mut file, value).map_err(|error| error.to_string())?;
    file.as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    file.persist(path).map_err(|error| error.to_string())?;
    Ok(())
}

fn legacy_path() -> Option<PathBuf> {
    if cfg!(target_os = "windows") {
        return std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .map(|path| path.join("Postdove/data/app.ron"));
    }
    let home = std::env::var_os("HOME").map(PathBuf::from);
    if cfg!(target_os = "macos") {
        return home.map(|path| path.join("Library/Application Support/Postdove/app.ron"));
    }
    std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| home.map(|path| path.join(".local/share")))
        .map(|path| path.join("postdove/app.ron"))
}

fn read_legacy(path: &Path) -> Result<Workspace, String> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Workspace::default());
        }
        Err(error) => return Err(format!("Could not read legacy workspace: {error}")),
    };
    let values: HashMap<String, String> = ron::from_str(&text)
        .map_err(|error| format!("Could not read legacy workspace: {error}"))?;
    let mut workspace = Workspace::default();
    if let Some(collections) = values.get(postdove::collection::COLLECTIONS_KEY) {
        workspace.collections = ron::from_str(collections)
            .map_err(|error| format!("Could not read legacy collections: {error}"))?;
    }
    if let Some(requests) = values.get("saved_requests") {
        workspace.requests = ron::from_str(requests)
            .map_err(|error| format!("Could not read legacy requests: {error}"))?;
    }
    if workspace.collections.is_empty() {
        workspace.collections = Workspace::default().collections;
    }
    Ok(workspace)
}

#[tauri::command]
fn load_workspace(app: AppHandle) -> Result<Workspace, String> {
    match std::fs::read(path(&app)?) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|error| format!("Could not read workspace: {error}")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            legacy_path().map_or_else(|| Ok(Workspace::default()), |path| read_legacy(&path))
        }
        Err(error) => Err(error.to_string()),
    }
}

#[derive(Serialize)]
struct SentResponse {
    response: Response,
    expected_status: Option<u16>,
}

#[tauri::command]
async fn send_request(
    request: Request,
    collection: Collection,
    environment: Option<String>,
    bearer: String,
) -> Result<SentResponse, String> {
    let expected_status = collection.status_check()?;
    let request = collection.prepare(&request, environment.as_deref(), &bearer)?;
    Ok(SentResponse {
        response: send(request).await?,
        expected_status,
    })
}

#[derive(Serialize)]
struct Imported {
    collection: Collection,
    requests: Vec<Request>,
}

#[tauri::command]
async fn import_collection() -> Result<Option<Imported>, String> {
    let Some(file) = rfd::AsyncFileDialog::new()
        .add_filter("Postman collection", &["json"])
        .pick_file()
        .await
    else {
        return Ok(None);
    };
    let text = std::fs::read_to_string(file.path()).map_err(|error| error.to_string())?;
    let (collection, requests) = postman::import(&text)?;
    Ok(Some(Imported {
        collection,
        requests,
    }))
}

#[tauri::command]
fn collection_json(collection: Collection, requests: Vec<Request>) -> Result<String, String> {
    let requests: Vec<_> = requests.iter().collect();
    postman::export(&collection, &requests)
}

#[tauri::command]
async fn export_collection(
    collection: Collection,
    requests: Vec<Request>,
) -> Result<Option<String>, String> {
    let stem: String = collection
        .name
        .chars()
        .map(|ch| {
            if ch.is_alphanumeric() || ch == '-' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    let json = collection_json(collection, requests)?;
    let Some(file) = rfd::AsyncFileDialog::new()
        .add_filter("Postman collection", &["json"])
        .set_file_name(format!("{stem}.postman_collection.json"))
        .save_file()
        .await
    else {
        return Ok(None);
    };
    std::fs::write(file.path(), json).map_err(|error| error.to_string())?;
    Ok(Some(file.path().display().to_string()))
}

fn studio_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(path(app)?.with_file_name("studio-workspace.json"))
}

#[tauri::command]
fn load_studio(app: AppHandle) -> Result<Option<serde_json::Value>, String> {
    match std::fs::read(studio_path(&app)?) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|error| error.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
async fn load_legacy_migration(
    app: AppHandle,
    firebase: tauri::State<'_, firebase::Firebase>,
) -> Result<Option<serde_json::Value>, String> {
    let (_, email) = firebase.account().await?;
    if !std::env::var("POSTDOVE_LEGACY_OWNER_EMAIL").ok().is_some_and(|owner| owner.eq_ignore_ascii_case(&email)) {
        return Ok(None);
    }
    if let Some(workspace) = load_studio(app.clone())? {
        return Ok(Some(serde_json::json!({"workspace":workspace})));
    }
    Ok(Some(serde_json::json!({"legacy":load_workspace(app)?})))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PickedFile {
    path: String,
    name: String,
    content_type: String,
}

#[tauri::command]
async fn pick_file() -> Result<Option<PickedFile>, String> {
    let Some(file) = rfd::AsyncFileDialog::new().pick_file().await else {
        return Ok(None);
    };
    let path = file.path().to_string_lossy().into_owned();
    let name = file
        .path()
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.clone());
    let content_type = postdove::studio::guess_content_type(&path).to_owned();
    Ok(Some(PickedFile {
        path,
        name,
        content_type,
    }))
}

#[tauri::command]
async fn execute_studio(
    sandbox: tauri::State<'_, Sandbox>,
    request: StudioRequest,
) -> Result<StudioResponse, String> {
    sandbox.execute(request).await
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowBounds {
    width: f64,
    height: f64,
    user_resized: bool,
}

fn compute_proper_window_size(work_w: u32, work_h: u32, scale_factor: f64) -> (f64, f64) {
    let scale = if scale_factor > 0.1 { scale_factor } else { 1.0 };
    let avail_w = work_w as f64 / scale;
    let avail_h = work_h as f64 / scale;
    let max_w = (avail_w - 32.0).max(720.0);
    let max_h = (avail_h - 24.0).max(480.0);
    let w = (avail_w * 0.84).clamp(760.0, 1360.0).min(max_w).round();
    let h = (avail_h * 0.85).clamp(500.0, 860.0).min(max_h).round();
    (w, h)
}

fn clamp_bounds_to_work_area(width: f64, height: f64, work_w: u32, work_h: u32, scale_factor: f64) -> (f64, f64) {
    let scale = if scale_factor > 0.1 { scale_factor } else { 1.0 };
    let avail_w = (work_w as f64 / scale - 16.0).max(720.0);
    let avail_h = (work_h as f64 / scale - 16.0).max(480.0);
    (
        width.clamp(720.0, avail_w).round(),
        height.clamp(480.0, avail_h).round(),
    )
}

fn window_bounds_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("window-bounds.json"))
        .map_err(|e| e.to_string())
}

fn load_window_bounds(path: &Path) -> WindowBounds {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn apply_proper_window_bounds(win: &WebviewWindow, bounds: &WindowBounds) -> (f64, f64, f64) {
    if let Ok(Some(monitor)) = win.current_monitor() {
        let work = monitor.work_area();
        let scale = monitor.scale_factor();
        let (auto_w, auto_h) = compute_proper_window_size(work.size.width, work.size.height, scale);
        let (target_w, target_h) = if bounds.user_resized && bounds.width >= 720.0 && bounds.height >= 480.0 {
            clamp_bounds_to_work_area(bounds.width, bounds.height, work.size.width, work.size.height, scale)
        } else {
            (auto_w, auto_h)
        };
        let _ = win.set_size(LogicalSize::new(target_w, target_h));
        let _ = win.center();
        return (target_w, target_h, scale);
    }
    (1140.0, 640.0, 1.0)
}

#[tauri::command]
fn reset_window_size(app: AppHandle) -> Result<(), String> {
    let path = window_bounds_path(&app)?;
    let _ = write_json(&path, &WindowBounds::default());
    if let Some(win) = app.get_webview_window("main") {
        if win.is_maximized().unwrap_or(false) {
            let _ = win.unmaximize();
        }
        apply_proper_window_bounds(&win, &WindowBounds::default());
    }
    Ok(())
}

#[tauri::command]
async fn fetch_release_notes() -> Result<Value, String> {
    let response = online::client()?
        .get("https://api.github.com/repos/fiansyahm31125/postdove-releases/releases")
        .query(&[("per_page", "8")])
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|_| "Could not load release notes from GitHub.".to_owned())?;
    let releases: Vec<Value> = online::read_json(response, 500_000).await?;
    let items: Vec<Value> = releases
        .into_iter()
        .filter(|rel| rel["draft"] != true)
        .map(|rel| {
            json!({
                "tag": rel["tag_name"].as_str().unwrap_or_default(),
                "name": rel["name"].as_str().unwrap_or_default(),
                "body": rel["body"].as_str().unwrap_or_default(),
                "publishedAt": rel["published_at"].as_str().unwrap_or_default(),
                "url": rel["html_url"].as_str().unwrap_or_default(),
            })
        })
        .collect();
    Ok(Value::Array(items))
}

fn main() {
    let sandbox = Sandbox::default();
    let mcp_sandbox = sandbox.clone();
    let web_mode_sandbox = sandbox.clone();
    let terminal_mgr = Arc::new(terminal::TerminalManager::default());
    let commands: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
        load_legacy_migration, drive::drive_load_workspace, drive::drive_save_workspace, execute_studio, pick_file,
        send_request, import_collection, export_collection, collection_json,
        lan::lan_status, lan::lan_host_start, lan::lan_host_stop, lan::lan_revoke,
        lan::lan_invite_info, lan::lan_pair, lan::lan_read, lan::lan_forget,
        mcp::mcp_status, mcp::mcp_start, mcp::mcp_stop, mcp::mcp_update_config,
        mcp::mcp_regenerate_token, mcp::mcp_sync_workspace, mcp::mcp_clear_logs, mcp::mcp_self_test,
        web_mode::get_web_mode_status, web_mode::set_web_mode, web_mode::open_web_mode_url, web_mode::web_mode_sync_workspace,
        metrics::system_metrics,
        terminal::terminal_create, terminal::terminal_write, terminal::terminal_close, terminal::terminal_list,
        reset_window_size, fetch_release_notes,
        drive::drive_pairings, drive::drive_outgoing_edits, drive::drive_share_enabled, drive::drive_disconnect_pairing, drive::drive_read, drive::drive_save_request, drive::drive_push_request,
        drive::drive_pick, drive::drive_picker_configured, drive::drive_import,
        drive::drive_open_in_browser, drive::drive_share_media, drive::drive_read_media, drive::drive_test_connection, online::google_drive_connected, online::google_login,
        online::google_profile, online::google_restore_session, online::drive_authorize_invitation, online::google_logout, firebase::firebase_invitations,
        firebase::firebase_accept, firebase::firebase_dismiss
    ];
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(sandbox)
        .manage(metrics::AppMetrics::default())
        .manage(terminal_mgr.clone())
        .manage(firebase::Firebase::default())
        .manage(online::GoogleLogin::default())
        .manage(drive::DriveWrites::default())
        .manage(drive::CloudWorkspace::default())
        .manage(drive::DriveMediaCache::default())
        .manage(Quitting(AtomicBool::new(false)))
        .setup(move |app| {
            let directory = app.path().app_data_dir()?.join("lan");
            let lan = lan::Lan::load(directory).map_err(std::io::Error::other)?;
            app.manage(lan);
            let mcp_directory = app.path().app_data_dir()?.join("mcp");
            let mcp_server = mcp::Mcp::load(mcp_directory, mcp_sandbox.clone())
                .map_err(std::io::Error::other)?;
            mcp_server.attach_app(app.handle().clone());
            let mcp_boot = mcp_server.clone();
            tauri::async_runtime::spawn(async move {
                mcp_boot.maybe_auto_start().await;
            });
            app.manage(mcp_server);
            let web_mode_config = app.path().app_data_dir()?.join("web-mode.json");
            let web_mode_mgr = web_mode::WebModeManager::load(web_mode_config, web_mode_sandbox.clone());
            web_mode_mgr.attach_app(app.handle().clone());
            let web_mode_boot = web_mode_mgr.clone();
            tauri::async_runtime::spawn(async move {
                let persisted = web_mode_boot.persisted_enabled().await;
                let env_override = std::env::var("POSTDOVE_WEB_MODE").ok();
                let has_cli_flag = std::env::args().any(|arg| arg == "--web-mode");
                if web_mode::should_autostart_web_mode(persisted, env_override.as_deref(), has_cli_flag) {
                    if let Err(err) = web_mode_boot.start().await {
                        eprintln!("Gagal mengaktifkan Web Mode saat startup: {err}");
                    }
                }
            });
            app.manage(web_mode_mgr);
            terminal_mgr.attach_app(app.handle().clone());

            let show_item = MenuItem::with_id(app, "show", "Open Postdove", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit Postdove", true, None::<&str>)?;
            let tray_menu = Menu::with_items(app, &[&show_item, &quit_item])?;
            let mut tray_builder = TrayIconBuilder::with_id("postdove-tray")
                .menu(&tray_menu)
                .tooltip("Postdove (running in background)")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main_window(app),
                    "quit" => {
                        if let Some(state) = app.try_state::<Quitting>() {
                            state.0.store(true, Ordering::SeqCst);
                        }
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| match event {
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    }
                    | TrayIconEvent::DoubleClick {
                        button: MouseButton::Left,
                        ..
                    } => show_main_window(tray.app_handle()),
                    _ => {}
                });
            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _ = tray_builder.build(app)?;

            if let Some(main_win) = app.get_webview_window("main") {
                memory::install(&main_win);
                let bounds_file = app.path().app_data_dir()?.join("window-bounds.json");
                let saved = load_window_bounds(&bounds_file);
                let (init_w, init_h, scale) = apply_proper_window_bounds(&main_win, &saved);
                let state_bounds = Arc::new(Mutex::new((saved, init_w, init_h, scale)));
                let programmatic_until = Arc::new(Mutex::new(Instant::now() + Duration::from_millis(600)));
                let was_maximized = Arc::new(AtomicBool::new(main_win.is_maximized().unwrap_or(false)));
                let win_ref = main_win.clone();
                let app_handle_ev = app.handle().clone();
                let bounds_file_ev = bounds_file.clone();
                main_win.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        let is_quitting = app_handle_ev
                            .try_state::<Quitting>()
                            .is_some_and(|s| s.0.load(Ordering::SeqCst));
                        if !is_quitting {
                            api.prevent_close();
                            let _ = app_handle_ev.emit("postdove://window-hidden", ());
                            let _ = win_ref.hide();
                        }
                        return;
                    }
                    if let WindowEvent::Resized(phys) = event {
                        let is_max = win_ref.is_maximized().unwrap_or(false);
                        if is_max {
                            was_maximized.store(true, Ordering::SeqCst);
                            return;
                        }
                        if was_maximized.swap(false, Ordering::SeqCst) {
                            if let Ok(mut until) = programmatic_until.lock() {
                                *until = Instant::now() + Duration::from_millis(500);
                            }
                            if let Ok(mut guard) = state_bounds.lock() {
                                let (nw, nh, nscale) = apply_proper_window_bounds(&win_ref, &guard.0);
                                guard.1 = nw;
                                guard.2 = nh;
                                guard.3 = nscale;
                            }
                            return;
                        }
                        let in_cooldown = programmatic_until
                            .lock()
                            .is_ok_and(|until| Instant::now() < *until);
                        if in_cooldown {
                            return;
                        }
                        if let Ok(mut guard) = state_bounds.lock() {
                            let cur_scale = win_ref.scale_factor().unwrap_or(guard.3);
                            let lw = (phys.width as f64 / cur_scale).round();
                            let lh = (phys.height as f64 / cur_scale).round();
                            if lw >= 720.0
                                && lh >= 480.0
                                && ((lw - guard.1).abs() > 6.0 || (lh - guard.2).abs() > 6.0)
                            {
                                guard.0 = WindowBounds {
                                    width: lw,
                                    height: lh,
                                    user_resized: true,
                                };
                                guard.1 = lw;
                                guard.2 = lh;
                                guard.3 = cur_scale;
                                let _ = write_json(&bounds_file_ev, &guard.0);
                            }
                        }
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(move |call| {
            if !matches!(
                call.message.command(),
                "google_login" | "google_restore_session" | "fetch_release_notes"
            )
                && !call.message.webview_ref().state::<firebase::Firebase>().signed_in()
            {
                call.resolver.reject("Sign in to PostDove first.");
                return true;
            }
            commands(call)
        })
        .build(tauri::generate_context!())
        .expect("Could not start Postdove")
        .run(|app_handle, event| {
            match event {
                tauri::RunEvent::ExitRequested { api, .. } => {
                    let is_quitting = app_handle
                        .try_state::<Quitting>()
                        .is_some_and(|s| s.0.load(Ordering::SeqCst));
                    if !is_quitting {
                        api.prevent_exit();
                    }
                }
                tauri::RunEvent::Exit => {
                    if let Some(mgr) = app_handle.try_state::<Arc<web_mode::WebModeManager>>() {
                        tauri::async_runtime::block_on(mgr.stop());
                    }
                }
                _ => {}
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compute_proper_window_size_scales_safely_within_work_area() {
        let (w_laptop, h_laptop) = compute_proper_window_size(1366, 728, 1.0);
        assert!(w_laptop >= 900.0 && w_laptop <= 1250.0);
        assert!(h_laptop >= 560.0 && h_laptop <= 700.0);
        assert!(h_laptop < 728.0);

        let (w_fhd, h_fhd) = compute_proper_window_size(1920, 1040, 1.0);
        assert_eq!(w_fhd, 1360.0);
        assert_eq!(h_fhd, 860.0);

        let (w_hidpi, h_hidpi) = compute_proper_window_size(2560, 1440, 2.0);
        assert!(w_hidpi < 1280.0);
        assert!(h_hidpi < 720.0);
    }
}
