//! Desktop Screen Drawing & Capture Application — Rust / Tauri backend.
//!
//! Responsibilities:
//!   * System-tray integration (open settings, start drawing, exit).
//!   * Two global hotkeys: toggle Live-Draw overlay, and start Screen Capture.
//!   * Multi-monitor screenshot (composited across the whole virtual desktop).
//!   * Copy an annotated image to the clipboard / save it to disk.
//!   * Persist user settings (the hotkeys) to the app config directory.

use std::path::PathBuf;
use std::str::FromStr;
use std::sync::Mutex;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use tauri::{
    image::Image,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

const OVERLAY_LABEL: &str = "overlay";
const MAIN_LABEL: &str = "main";
const DEFAULT_DRAW_HOTKEY: &str = "Ctrl+Shift+D";
const DEFAULT_CAPTURE_HOTKEY: &str = "Ctrl+Shift+S";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

fn default_draw_hotkey() -> String {
    DEFAULT_DRAW_HOTKEY.to_string()
}
fn default_capture_hotkey() -> String {
    DEFAULT_CAPTURE_HOTKEY.to_string()
}

#[derive(Clone, Serialize, Deserialize)]
struct Settings {
    #[serde(default = "default_draw_hotkey")]
    hotkey: String,
    #[serde(default = "default_capture_hotkey")]
    capture_hotkey: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            hotkey: default_draw_hotkey(),
            capture_hotkey: default_capture_hotkey(),
        }
    }
}

struct AppState {
    settings: Mutex<Settings>,
    draw_sc: Mutex<Option<Shortcut>>,
    capture_sc: Mutex<Option<Shortcut>>,
    // True while the overlay is hidden via the toolbar "minimize" button.
    // Restoring from this state must preserve the drawing — so show_overlay
    // skips emitting overlay:start when this flag is set.
    minimized: Mutex<bool>,
}

fn settings_path(app: &AppHandle) -> PathBuf {
    let dir = app
        .path()
        .app_config_dir()
        .unwrap_or_else(|_| PathBuf::from("."));
    let _ = std::fs::create_dir_all(&dir);
    dir.join("settings.json")
}

fn load_settings(app: &AppHandle) -> Settings {
    std::fs::read_to_string(settings_path(app))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn persist_settings(app: &AppHandle, settings: &Settings) {
    if let Ok(json) = serde_json::to_string_pretty(settings) {
        let _ = std::fs::write(settings_path(app), json);
    }
}

// ---------------------------------------------------------------------------
// Global hotkeys
// ---------------------------------------------------------------------------

/// (Re)register both global shortcuts and remember the parsed values so the
/// handler can tell which one fired.
fn register_hotkeys(app: &AppHandle, settings: &Settings) -> Result<(), String> {
    let draw = Shortcut::from_str(&settings.hotkey)
        .map_err(|e| format!("Invalid draw shortcut '{}': {e}", settings.hotkey))?;
    let capture = Shortcut::from_str(&settings.capture_hotkey)
        .map_err(|e| format!("Invalid capture shortcut '{}': {e}", settings.capture_hotkey))?;

    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    gs.register(draw).map_err(|e| e.to_string())?;
    gs.register(capture).map_err(|e| e.to_string())?;

    let st = app.state::<AppState>();
    *st.draw_sc.lock().unwrap() = Some(draw);
    *st.capture_sc.lock().unwrap() = Some(capture);
    Ok(())
}

// ---------------------------------------------------------------------------
// Overlay window helpers
// ---------------------------------------------------------------------------

/// Create the (initially hidden) transparent, always-on-top, frameless overlay
/// window. Built once at startup so toggling later is instant and thread-safe.
fn build_overlay(app: &AppHandle) -> tauri::Result<()> {
    if app.get_webview_window(OVERLAY_LABEL).is_some() {
        return Ok(());
    }

    let win = WebviewWindowBuilder::new(app, OVERLAY_LABEL, WebviewUrl::App("overlay.html".into()))
        .title("Draw Overlay")
        .transparent(true)
        .decorations(false)
        // Undecorated windows with a shadow get extra invisible frame insets on Windows.
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .closable(false)
        .visible(false)
        .focused(false)
        .build()?;

    size_overlay_to_virtual(&win);
    Ok(())
}

/// Size and position the overlay to cover the entire virtual desktop
/// (the bounding box of every monitor), enabling multi-monitor use.
fn size_overlay_to_virtual(win: &WebviewWindow) {
    let monitors = match win.available_monitors() {
        Ok(m) if !m.is_empty() => m,
        _ => {
            if let Ok(Some(p)) = win.primary_monitor() {
                let pos = p.position();
                let size = p.size();
                let _ = win.set_position(PhysicalPosition::new(pos.x, pos.y));
                let _ = win.set_size(PhysicalSize::new(size.width, size.height));
            }
            return;
        }
    };

    let (mut min_x, mut min_y) = (i32::MAX, i32::MAX);
    let (mut max_x, mut max_y) = (i32::MIN, i32::MIN);
    for m in &monitors {
        let p = m.position();
        let s = m.size();
        min_x = min_x.min(p.x);
        min_y = min_y.min(p.y);
        max_x = max_x.max(p.x + s.width as i32);
        max_y = max_y.max(p.y + s.height as i32);
    }

    let _ = win.set_position(PhysicalPosition::new(min_x, min_y));
    let _ = win.set_size(PhysicalSize::new(
        (max_x - min_x) as u32,
        (max_y - min_y) as u32,
    ));
}

fn present_overlay(app: &AppHandle, win: &WebviewWindow) {
    *app.state::<AppState>().minimized.lock().unwrap() = false;
    size_overlay_to_virtual(win);
    let _ = win.show();
    // Windows may clamp/rescale the window when it becomes visible; re-apply.
    size_overlay_to_virtual(win);
    let _ = win.set_always_on_top(true);
    let _ = win.set_focus();
}

fn show_overlay(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        let was_minimized = *app.state::<AppState>().minimized.lock().unwrap();
        present_overlay(app, &win);
        if !was_minimized {
            let _ = win.emit("overlay:start", ());
        }
    }
}

fn hide_overlay(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        *app.state::<AppState>().minimized.lock().unwrap() = false;
        let _ = win.emit("overlay:stop", ());
        let _ = win.hide();
    }
}

/// Hide the overlay without tearing down its drawing state, so the user can
/// interact with the desktop and later restore via the global hotkey or tray.
fn minimize_overlay_inner(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        *app.state::<AppState>().minimized.lock().unwrap() = true;
        let _ = win.hide();
    }
}

fn toggle_overlay(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        match win.is_visible() {
            Ok(true) => hide_overlay(app),
            _ => show_overlay(app),
        }
    }
}

/// Ask the overlay frontend to begin the screen-capture flow (screenshot +
/// region selection). Works whether the overlay is currently shown or hidden.
fn trigger_capture(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        let _ = win.emit("overlay:capture", ());
    }
}

fn show_main(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(MAIN_LABEL) {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

// ---------------------------------------------------------------------------
// Image helpers
// ---------------------------------------------------------------------------

fn decode_data_url(data: &str) -> Result<Vec<u8>, String> {
    let b64 = data.rsplit(',').next().unwrap_or(data);
    STANDARD.decode(b64).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

/// Screenshot every monitor and composite them onto one virtual-desktop image.
/// Returns raw binary `[width u32 LE][height u32 LE][RGBA...]`; skipping
/// PNG/base64 encoding keeps capture near-instant.
/// The overlay stays hidden; the frontend calls `reveal_overlay` once drawn.
#[tauri::command]
async fn capture_screen(app: AppHandle) -> Result<tauri::ipc::Response, String> {
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        if win.is_visible().unwrap_or(false) {
            let _ = win.hide();
            // Let the compositor actually remove our (transparent) window first.
            std::thread::sleep(std::time::Duration::from_millis(140));
        }
    }

    let monitors = xcap::Monitor::all().map_err(|e| e.to_string())?;
    if monitors.is_empty() {
        return Err("No monitor found".to_string());
    }

    let mut shots = Vec::with_capacity(monitors.len());
    for m in &monitors {
        let x = m.x().map_err(|e| e.to_string())?;
        let y = m.y().map_err(|e| e.to_string())?;
        let img = m.capture_image().map_err(|e| e.to_string())?;
        shots.push((x, y, img.width() as usize, img.height() as usize, img.into_raw()));
    }

    // Virtual-desktop bounds (physical pixels).
    let min_x = shots.iter().map(|s| s.0).min().unwrap();
    let min_y = shots.iter().map(|s| s.1).min().unwrap();
    let max_x = shots.iter().map(|s| s.0 + s.2 as i32).max().unwrap();
    let max_y = shots.iter().map(|s| s.1 + s.3 as i32).max().unwrap();
    let vw = (max_x - min_x).max(1) as usize;
    let vh = (max_y - min_y).max(1) as usize;

    let stride = vw * 4;
    let mut buf = vec![0u8; 8 + stride * vh];
    buf[0..4].copy_from_slice(&(vw as u32).to_le_bytes());
    buf[4..8].copy_from_slice(&(vh as u32).to_le_bytes());
    for (x, y, iw, ih, raw) in &shots {
        let ox = (x - min_x) as usize;
        let oy = (y - min_y) as usize;
        let row_len = (*iw).min(vw - ox) * 4;
        for r in 0..(*ih).min(vh - oy) {
            let src = &raw[r * iw * 4..r * iw * 4 + row_len];
            let dst = 8 + (oy + r) * stride + ox * 4;
            buf[dst..dst + row_len].copy_from_slice(src);
        }
    }

    Ok(tauri::ipc::Response::new(buf))
}

#[tauri::command]
fn reveal_overlay(app: AppHandle) {
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        present_overlay(&app, &win);
    }
}

/// Copy a PNG (data URL) to the OS clipboard as an image.
#[tauri::command]
async fn copy_image(data: String) -> Result<(), String> {
    let bytes = decode_data_url(&data)?;
    let rgba = image::load_from_memory(&bytes)
        .map_err(|e| e.to_string())?
        .to_rgba8();
    let (w, h) = (rgba.width() as usize, rgba.height() as usize);

    let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    clipboard
        .set_image(arboard::ImageData {
            width: w,
            height: h,
            bytes: std::borrow::Cow::Owned(rgba.into_raw()),
        })
        .map_err(|e| e.to_string())
}

/// Show a native "Save As" dialog and write the annotated PNG/JPG to disk.
/// Returns `true` if a file was saved, `false` if the user cancelled.
#[tauri::command]
async fn save_image(app: AppHandle, data: String) -> Result<bool, String> {
    let bytes = decode_data_url(&data)?;

    // The overlay is always-on-top; the native save dialog would otherwise be
    // hidden behind it. Lower the overlay for the duration of the dialog.
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        let _ = win.set_always_on_top(false);
    }

    let (tx, rx) = std::sync::mpsc::channel();
    let mut builder = app.dialog()
        .file()
        .set_title("Save annotated screenshot")
        .set_file_name("annotation.png")
        .add_filter("PNG Image", &["png"])
        .add_filter("JPEG Image", &["jpg", "jpeg"]);
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        builder = builder.set_parent(&win);
    }
    builder.save_file(move |path| {
        let _ = tx.send(path);
    });

    let recv_result = rx.recv().map_err(|e| e.to_string());

    // Restore the overlay's always-on-top state regardless of outcome.
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        let _ = win.set_always_on_top(true);
        let _ = win.set_focus();
    }

    let Some(file_path) = recv_result? else {
        return Ok(false);
    };
    let path = file_path.into_path().map_err(|e| e.to_string())?;

    let img = image::load_from_memory(&bytes).map_err(|e| e.to_string())?;
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("png")
        .to_lowercase();

    match ext.as_str() {
        "jpg" | "jpeg" => image::DynamicImage::ImageRgb8(img.to_rgb8())
            .save(&path)
            .map_err(|e| e.to_string())?,
        _ => img.save(&path).map_err(|e| e.to_string())?,
    }
    Ok(true)
}

#[tauri::command]
fn get_settings(state: State<AppState>) -> Settings {
    state.settings.lock().unwrap().clone()
}

/// Update one hotkey (`which` = "draw" | "capture"), re-register both, persist.
#[tauri::command]
fn set_hotkey(
    app: AppHandle,
    state: State<AppState>,
    which: String,
    hotkey: String,
) -> Result<(), String> {
    Shortcut::from_str(&hotkey).map_err(|e| format!("Invalid shortcut: {e}"))?;

    let mut candidate = state.settings.lock().unwrap().clone();
    match which.as_str() {
        "draw" => candidate.hotkey = hotkey,
        "capture" => candidate.capture_hotkey = hotkey,
        _ => return Err("Unknown hotkey target".to_string()),
    }

    register_hotkeys(&app, &candidate)?;

    let mut settings = state.settings.lock().unwrap();
    *settings = candidate;
    persist_settings(&app, &settings);
    Ok(())
}

#[tauri::command]
fn start_overlay(app: AppHandle) {
    show_overlay(&app);
}

#[tauri::command]
fn start_capture(app: AppHandle) {
    trigger_capture(&app);
}

#[tauri::command]
fn stop_overlay(app: AppHandle) {
    hide_overlay(&app);
}

#[tauri::command]
fn minimize_overlay(app: AppHandle) {
    minimize_overlay_inner(&app);
}

// ---------------------------------------------------------------------------
// System tray
// ---------------------------------------------------------------------------

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open / Settings", true, None::<&str>)?;
    let draw = MenuItem::with_id(app, "draw", "Start Drawing", true, None::<&str>)?;
    let capture = MenuItem::with_id(app, "capture", "Screen Capture", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let exit = MenuItem::with_id(app, "exit", "Exit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &draw, &capture, &separator, &exit])?;

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .tooltip("Draw on Screen")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main(app),
            "draw" => show_overlay(app),
            "capture" => trigger_capture(app),
            "exit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        let icon: Image = icon;
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// App entry
// ---------------------------------------------------------------------------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state != ShortcutState::Pressed {
                        return;
                    }
                    let st = app.state::<AppState>();
                    let is_draw = st.draw_sc.lock().unwrap().as_ref() == Some(shortcut);
                    let is_capture = st.capture_sc.lock().unwrap().as_ref() == Some(shortcut);
                    if is_draw {
                        toggle_overlay(app);
                    } else if is_capture {
                        trigger_capture(app);
                    }
                })
                .build(),
        )
        .manage(AppState {
            settings: Mutex::new(Settings::default()),
            draw_sc: Mutex::new(None),
            capture_sc: Mutex::new(None),
            minimized: Mutex::new(false),
        })
        .invoke_handler(tauri::generate_handler![
            capture_screen,
            reveal_overlay,
            copy_image,
            save_image,
            get_settings,
            set_hotkey,
            start_overlay,
            start_capture,
            stop_overlay,
            minimize_overlay
        ])
        .setup(|app| {
            let handle = app.handle().clone();

            let settings = load_settings(&handle);
            *handle.state::<AppState>().settings.lock().unwrap() = settings.clone();

            if register_hotkeys(&handle, &settings).is_err() {
                let _ = register_hotkeys(&handle, &Settings::default());
            }

            build_overlay(&handle)?;
            build_tray(&handle)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // Spanning monitors with different DPI makes Windows shrink the overlay
            // to its "suggested" rect; force it back to the full virtual desktop.
            if window.label() == OVERLAY_LABEL {
                if let WindowEvent::ScaleFactorChanged { .. } = event {
                    if let Some(win) = window.app_handle().get_webview_window(OVERLAY_LABEL) {
                        size_overlay_to_virtual(&win);
                    }
                }
            }
            // Closing the settings window hides it to the tray instead of quitting.
            if window.label() == MAIN_LABEL {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
