# Draw on Screen — Desktop Screen Drawing & Capture

A lightweight Windows desktop app (Rust + **Tauri v2**) for **live screen annotation** and **screenshot capture & markup**. Runs quietly in the system tray and is summoned with a global hotkey.

## Features

| Module | Capability |
|--------|------------|
| **Live Draw** | Global hotkey (`Ctrl+Shift+D` by default) toggles a transparent, always-on-top drawing canvas across **all monitors**. |
| **Tools** | Pen (smoothed), **Highlighter**, **Text**, Rectangle, Ellipse/Circle, Line, Arrow, Undo (`Ctrl+Z`), Clear All. Color picker + stroke/text size. Hold **Shift** to constrain. |
| **Capture** | Own global hotkey (`Ctrl+Shift+S` by default) **and** a button in the settings window. Freezes a screenshot of the **whole virtual desktop (multi-monitor)**, then you **drag a rectangular region**; only after the region is chosen does the annotation toolbar appear. Press **Enter** to grab the full screen. |
| **Export** | **Copy to Clipboard** (image) or **Save to Disk** (`.png` / `.jpg`) — exports just the selected region + annotations. **Reselect** button to pick a new region. |
| **System Tray** | Left-click → open settings. Right-click → *Open / Settings*, *Start Drawing*, *Screen Capture*, *Exit*. Closing the window minimizes to tray. |
| **UI** | Frameless, blurred, draggable floating toolbar with vector icons (Fluent-inspired). |

## Prerequisites

- Windows 10/11 with the **WebView2 Runtime** (preinstalled on Win 11).
- **Rust** (stable) and **Node.js** (for the Tauri CLI only).

## Run / Build

```powershell
npm install            # installs the Tauri CLI
npm run dev            # hot-reload dev build
npm run build          # production build + installer (MSI/NSIS) in src-tauri/target/release
```

## How to use

1. Launch the app — the settings window opens; it then lives in the system tray.
2. Press **`Ctrl+Shift+D`** (or tray → *Start Drawing*) anywhere to begin annotating.
3. Pick a tool from the floating toolbar and draw. Drag the **grip** to reposition the toolbar.
4. Click the **camera** to capture the screen, annotate, then **Copy** or **Save**.
5. Press **`ESC`** to exit drawing and return to the tray.
6. Change the global shortcut in the settings window via **Change** (records your next key combo).

## Architecture

```
ui/                     Frontend (vanilla HTML/CSS/JS — no bundler)
  index.html  main.js   Settings window + hotkey recorder
  overlay.html overlay.js  Transparent overlay: canvas drawing engine, toolbar, capture flow
src-tauri/
  src/lib.rs            Rust backend: tray, global hotkey, overlay window, screenshot,
                        clipboard, save dialog, settings persistence
  tauri.conf.json       Window + bundle config (withGlobalTauri, transparent overlay)
  capabilities/         Tauri v2 permission grants
```

**Key crates:** `tauri`, `tauri-plugin-global-shortcut`, `tauri-plugin-dialog`,
`xcap` (screenshot), `arboard` (image clipboard), `image` (encode/save).

### How it works
- The overlay is a single frameless, `transparent`, `alwaysOnTop` window sized to the primary
  monitor, created hidden at startup and shown/hidden on toggle (instant, thread-safe).
- For capture, the backend hides the overlay, screenshots the primary monitor via `xcap`,
  restores the overlay, and returns the PNG as a data URL. The frontend composites the
  screenshot + annotations at native resolution before copy/save.

## Known limitations
- Multi-monitor capture composites all displays into one virtual-desktop image. This is exact
  for **uniform display scaling**; mixed per-monitor DPI may introduce minor offsets.
- Live drawings are cleared when entering capture mode (the screenshot intentionally excludes
  the annotation layer, per spec).
