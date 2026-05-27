//! Desktop Screen Drawing & Capture Application — Rust / Tauri backend.
//!
//! Responsibilities:
//!   * System-tray integration (open settings, start drawing, exit).
//!   * Global hotkey to toggle the transparent full-screen drawing overlay.
//!   * Screenshot capture of the primary monitor (excluding our overlay).
//!   * Copy an annotated image to the clipboard / save it to disk.
//!   * Persist user settings (the hotkey) to the app config directory.

use std::path::PathBuf;
use std::sync::Mutex;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use tauri::{
    image::Image,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl,
    WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

const OVERLAY_LABEL: &str = "overlay";
const MAIN_LABEL: &str = "main";
const DEFAULT_HOTKEY: &str = "Ctrl+Shift+D";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

#[derive(Clone, Serialize, Deserialize)]
struct Settings {
    hotkey: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            hotkey: DEFAULT_HOTKEY.to_string(),
        }
    }
}

struct AppState {
    settings: Mutex<Settings>,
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
// Global hotkey
// ---------------------------------------------------------------------------

fn register_hotkey(app: &AppHandle, hotkey: &str) -> Result<(), String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    gs.register(hotkey)
        .map_err(|e| format!("Invalid or unavailable shortcut '{hotkey}': {e}"))
}

// ---------------------------------------------------------------------------
// Overlay window helpers
// ---------------------------------------------------------------------------

/// Create the (initially hidden) transparent, always-on-top, frameless overlay
/// window covering the primary monitor. Built once at startup so toggling later
/// is instantaneous and thread-safe.
fn build_overlay(app: &AppHandle) -> tauri::Result<()> {
    if app.get_webview_window(OVERLAY_LABEL).is_some() {
        return Ok(());
    }

    let win = WebviewWindowBuilder::new(app, OVERLAY_LABEL, WebviewUrl::App("overlay.html".into()))
        .title("Draw Overlay")
        .transparent(true)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .closable(false)
        .visible(false)
        .focused(false)
        .build()?;

    size_overlay_to_primary(&win);
    Ok(())
}

fn size_overlay_to_primary(win: &tauri::WebviewWindow) {
    if let Ok(Some(monitor)) = win.primary_monitor() {
        let pos = monitor.position();
        let size = monitor.size();
        let _ = win.set_position(PhysicalPosition::new(pos.x, pos.y));
        let _ = win.set_size(PhysicalSize::new(size.width, size.height));
    }
}

fn show_overlay(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        size_overlay_to_primary(&win);
        let _ = win.show();
        let _ = win.set_always_on_top(true);
        let _ = win.set_focus();
        // Tell the frontend to reset to a clean Live-Draw session.
        let _ = win.emit("overlay:start", ());
    }
}

fn hide_overlay(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        let _ = win.emit("overlay:stop", ());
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

/// Decode a `data:image/...;base64,XXXX` URL (or a bare base64 string) to bytes.
fn decode_data_url(data: &str) -> Result<Vec<u8>, String> {
    let b64 = data.rsplit(',').next().unwrap_or(data);
    STANDARD.decode(b64).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Tauri commands (callable from the frontend)
// ---------------------------------------------------------------------------

#[derive(Serialize)]
struct CaptureResult {
    data_url: String,
    width: u32,
    height: u32,
}

/// Hide the overlay, grab a screenshot of the primary monitor, then restore the
/// overlay and return the screenshot as a PNG data URL.
#[tauri::command]
async fn capture_screen(app: AppHandle) -> Result<CaptureResult, String> {
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        let _ = win.hide();
    }
    // Give the compositor a moment to actually remove our (transparent) window.
    std::thread::sleep(std::time::Duration::from_millis(140));

    let result = (|| -> Result<CaptureResult, String> {
        let monitors = xcap::Monitor::all().map_err(|e| e.to_string())?;
        let monitor = monitors
            .iter()
            .find(|m| m.is_primary().unwrap_or(false))
            .or_else(|| monitors.first())
            .ok_or_else(|| "No monitor found".to_string())?;

        let captured = monitor.capture_image().map_err(|e| e.to_string())?;
        let (width, height) = (captured.width(), captured.height());

        // Decouple xcap's `image` version from ours by passing raw RGBA bytes.
        let raw = captured.into_raw();
        let buffer = image::RgbaImage::from_raw(width, height, raw)
            .ok_or_else(|| "Invalid screenshot buffer".to_string())?;

        let mut png = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(buffer)
            .write_to(&mut png, image::ImageFormat::Png)
            .map_err(|e| e.to_string())?;

        let data_url = format!("data:image/png;base64,{}", STANDARD.encode(png.get_ref()));
        Ok(CaptureResult {
            data_url,
            width,
            height,
        })
    })();

    // Always restore the overlay, even if capture failed.
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        let _ = win.show();
        let _ = win.set_always_on_top(true);
        let _ = win.set_focus();
    }

    result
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

    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .set_title("Save annotated screenshot")
        .set_file_name("annotation.png")
        .add_filter("PNG Image", &["png"])
        .add_filter("JPEG Image", &["jpg", "jpeg"])
        .save_file(move |path| {
            let _ = tx.send(path);
        });

    let Some(file_path) = rx.recv().map_err(|e| e.to_string())? else {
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
        // JPEG has no alpha channel — flatten to RGB first.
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

#[tauri::command]
fn set_hotkey(app: AppHandle, state: State<AppState>, hotkey: String) -> Result<(), String> {
    // Validate by actually (re)registering it.
    register_hotkey(&app, &hotkey)?;
    let mut settings = state.settings.lock().unwrap();
    settings.hotkey = hotkey;
    persist_settings(&app, &settings);
    Ok(())
}

/// Start Live-Draw mode (used by the tray menu and the settings window).
#[tauri::command]
fn start_overlay(app: AppHandle) {
    show_overlay(&app);
}

/// Exit the overlay (ESC / toolbar close / after copy or save).
#[tauri::command]
fn stop_overlay(app: AppHandle) {
    hide_overlay(&app);
}

// ---------------------------------------------------------------------------
// System tray
// ---------------------------------------------------------------------------

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open / Settings", true, None::<&str>)?;
    let draw = MenuItem::with_id(app, "draw", "Start Drawing", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let exit = MenuItem::with_id(app, "exit", "Exit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &draw, &separator, &exit])?;

    let icon: Image = app
        .default_window_icon()
        .cloned()
        .ok_or_else(|| tauri::Error::AssetNotFound("default window icon".into()))?;

    let _tray = TrayIconBuilder::with_id("main-tray")
        .icon(icon)
        .tooltip("Draw on Screen")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main(app),
            "draw" => show_overlay(app),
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
        })
        .build(app)?;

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
                .with_handler(|app, _shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        toggle_overlay(app);
                    }
                })
                .build(),
        )
        .manage(AppState {
            settings: Mutex::new(Settings::default()),
        })
        .invoke_handler(tauri::generate_handler![
            capture_screen,
            copy_image,
            save_image,
            get_settings,
            set_hotkey,
            start_overlay,
            stop_overlay
        ])
        .setup(|app| {
            let handle = app.handle().clone();

            // Load persisted settings into shared state.
            let settings = load_settings(&handle);
            *handle.state::<AppState>().settings.lock().unwrap() = settings.clone();

            // Register the global hotkey (falling back to the default if invalid).
            if register_hotkey(&handle, &settings.hotkey).is_err() {
                let _ = register_hotkey(&handle, DEFAULT_HOTKEY);
            }

            build_overlay(&handle)?;
            build_tray(&handle)?;
            Ok(())
        })
        .on_window_event(|window, event| {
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
