// Settings window: shows both global hotkeys, lets the user re-bind each,
// and starts Live-Draw or Screen-Capture mode.
const { invoke } = window.__TAURI__.core;

const displays = {
  draw: document.getElementById("hotkey-draw"),
  capture: document.getElementById("hotkey-capture"),
};
const statusEl = document.getElementById("status");

let recording = false;
let recordTarget = null;
let recordBtn = null;

// Render a "Ctrl+Shift+D" string as keycap chips into a target element.
function renderHotkey(target, combo) {
  const el = displays[target];
  el.innerHTML = "";
  combo.split("+").forEach((part, i) => {
    if (i > 0) {
      const plus = document.createElement("span");
      plus.className = "kbd-plus";
      plus.textContent = "+";
      el.appendChild(plus);
    }
    const kbd = document.createElement("span");
    kbd.className = "kbd";
    kbd.textContent = part;
    el.appendChild(kbd);
  });
}

function setStatus(msg, kind) {
  statusEl.textContent = msg;
  statusEl.className = "status " + kind;
  statusEl.hidden = false;
  clearTimeout(setStatus._t);
  setStatus._t = setTimeout(() => (statusEl.hidden = true), 3200);
}

// Map a keydown event to a global-shortcut string.
const MOD_CODES = new Set([
  "ControlLeft", "ControlRight", "ShiftLeft", "ShiftRight",
  "AltLeft", "AltRight", "MetaLeft", "MetaRight",
]);

function eventToCombo(e) {
  if (MOD_CODES.has(e.code) || e.key === "Escape") return null;
  const mods = [];
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (e.metaKey) mods.push("Super");
  if (mods.length === 0) return null; // require at least one modifier

  let key = e.code;
  if (key.startsWith("Key")) key = key.slice(3); // KeyD -> D
  else if (key.startsWith("Digit")) key = key.slice(5); // Digit1 -> 1
  return [...mods, key].join("+");
}

// Hotkey recorders
document.querySelectorAll(".btn.ghost[data-target]").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (recording) return;
    recording = true;
    recordTarget = btn.dataset.target;
    recordBtn = btn;
    btn.textContent = "Press keys…";
    displays[recordTarget].classList.add("recording");
    window.addEventListener("keydown", onRecordKey, true);
  });
});

async function onRecordKey(e) {
  e.preventDefault();
  e.stopPropagation();
  if (e.code === "Escape") {
    stopRecording();
    return;
  }
  const combo = eventToCombo(e);
  if (!combo) return;

  const target = recordTarget;
  stopRecording();
  try {
    await invoke("set_hotkey", { which: target, hotkey: combo });
    renderHotkey(target, combo);
    setStatus(`${target === "draw" ? "Live Draw" : "Screen Capture"} shortcut set to ${combo}`, "ok");
  } catch (err) {
    setStatus(String(err), "err");
  }
}

function stopRecording() {
  if (recordBtn) recordBtn.textContent = "Change";
  if (recordTarget) displays[recordTarget].classList.remove("recording");
  recording = false;
  recordTarget = null;
  recordBtn = null;
  window.removeEventListener("keydown", onRecordKey, true);
}

// Action buttons
document.getElementById("start-btn").addEventListener("click", () => invoke("start_overlay"));
document.getElementById("capture-btn").addEventListener("click", () => invoke("start_capture"));

// Init
(async () => {
  try {
    const s = await invoke("get_settings");
    renderHotkey("draw", s.hotkey || "Ctrl+Shift+D");
    renderHotkey("capture", s.capture_hotkey || "Ctrl+Shift+S");
  } catch (err) {
    renderHotkey("draw", "Ctrl+Shift+D");
    renderHotkey("capture", "Ctrl+Shift+S");
  }
})();
