// Settings window: shows the global hotkey, lets the user re-bind it,
// and starts Live-Draw mode.
const { invoke } = window.__TAURI__.core;

const display = document.getElementById("hotkey-display");
const recordBtn = document.getElementById("record-btn");
const startBtn = document.getElementById("start-btn");
const statusEl = document.getElementById("status");

let recording = false;

// ---- Render a "Ctrl+Shift+D" string as keycap chips ----
function renderHotkey(combo) {
  display.innerHTML = "";
  const parts = combo.split("+");
  parts.forEach((part, i) => {
    if (i > 0) {
      const plus = document.createElement("span");
      plus.className = "kbd-plus";
      plus.textContent = "+";
      display.appendChild(plus);
    }
    const kbd = document.createElement("span");
    kbd.className = "kbd";
    kbd.textContent = part;
    display.appendChild(kbd);
  });
}

function setStatus(msg, kind) {
  statusEl.textContent = msg;
  statusEl.className = "status " + kind;
  statusEl.hidden = false;
  clearTimeout(setStatus._t);
  setStatus._t = setTimeout(() => (statusEl.hidden = true), 3200);
}

// ---- Map a keydown event to a global-shortcut string ----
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
  // F1..F12, ArrowUp, Space, Enter, etc. are passed through as-is.

  return [...mods, key].join("+");
}

// ---- Hotkey recorder ----
recordBtn.addEventListener("click", () => {
  if (recording) return;
  recording = true;
  recordBtn.textContent = "Press keys…";
  display.classList.add("recording");
  window.addEventListener("keydown", onRecordKey, true);
});

async function onRecordKey(e) {
  e.preventDefault();
  e.stopPropagation();
  if (e.code === "Escape") {
    stopRecording();
    return;
  }
  const combo = eventToCombo(e);
  if (!combo) return; // wait for a full modifier+key combo

  stopRecording();
  try {
    await invoke("set_hotkey", { hotkey: combo });
    renderHotkey(combo);
    setStatus(`Shortcut updated to ${combo}`, "ok");
  } catch (err) {
    setStatus(String(err), "err");
  }
}

function stopRecording() {
  recording = false;
  recordBtn.textContent = "Change";
  display.classList.remove("recording");
  window.removeEventListener("keydown", onRecordKey, true);
}

// ---- Start drawing ----
startBtn.addEventListener("click", () => invoke("start_overlay"));

// ---- Init ----
(async () => {
  try {
    const s = await invoke("get_settings");
    renderHotkey(s.hotkey || "Ctrl+Shift+D");
  } catch (err) {
    renderHotkey("Ctrl+Shift+D");
  }
})();
