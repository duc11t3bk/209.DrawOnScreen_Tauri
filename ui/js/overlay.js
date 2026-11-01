// Overlay window: drawing engine + floating toolbar + region-capture flow.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

// ---- DOM ----
const board = document.getElementById("board");
const ctx = board.getContext("2d");
const shot = document.getElementById("shot");
const shotCtx = shot.getContext("2d");
const dim = document.getElementById("dim");
const selBox = document.getElementById("selection");
const sizetag = document.getElementById("sizetag");
const toolbar = document.getElementById("toolbar");
const hint = document.getElementById("hint");
const colorInput = document.getElementById("color");
const swatchRing = document.getElementById("swatch-ring");
const sizeInput = document.getElementById("size");
const sizeLabel = document.getElementById("size-label");

// ---- State ----
const state = {
  phase: "live", // "live" | "select" | "annotate"
  tool: "pen",
  color: colorInput.value,
  size: parseInt(sizeInput.value, 10),
  elements: [],
  redoStack: [],
  current: null,
  drawing: false,
  dpr: window.devicePixelRatio || 1,
  shotW: 0,
  shotH: 0,
  selection: null, // {x, y, w, h} in CSS px
  textEditor: null,
};

let selecting = false;
let selStart = null;

const FONT = '"Segoe UI", system-ui, -apple-system, sans-serif';

// ---------------------------------------------------------------------------
// Canvas sizing (high-DPI aware)
// ---------------------------------------------------------------------------
function resizeCanvas() {
  state.dpr = window.devicePixelRatio || 1;
  board.width = Math.round(window.innerWidth * state.dpr);
  board.height = Math.round(window.innerHeight * state.dpr);
  ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
  redraw();
}
window.addEventListener("resize", resizeCanvas);

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function applyStroke(el) {
  ctx.strokeStyle = el.color;
  ctx.fillStyle = el.color;
  ctx.lineWidth = el.size;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
}

function tracePath(points) {
  const p = points;
  ctx.beginPath();
  ctx.moveTo(p[0].x, p[0].y);
  for (let i = 1; i < p.length - 1; i++) {
    const mx = (p[i].x + p[i + 1].x) / 2;
    const my = (p[i].y + p[i + 1].y) / 2;
    ctx.quadraticCurveTo(p[i].x, p[i].y, mx, my);
  }
  ctx.lineTo(p[p.length - 1].x, p[p.length - 1].y);
}

function drawElement(el) {
  switch (el.tool) {
    case "pen":
      applyStroke(el);
      if (el.points.length < 2) {
        ctx.beginPath();
        ctx.arc(el.points[0].x, el.points[0].y, el.size / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        tracePath(el.points);
        ctx.stroke();
      }
      break;
    case "highlighter": {
      ctx.save();
      ctx.globalAlpha = 0.35;
      ctx.strokeStyle = el.color;
      ctx.fillStyle = el.color;
      ctx.lineWidth = Math.max(el.size * 4, 10);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      if (el.points.length < 2) {
        ctx.beginPath();
        ctx.arc(el.points[0].x, el.points[0].y, ctx.lineWidth / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        tracePath(el.points);
        ctx.stroke();
      }
      ctx.restore();
      break;
    }
    case "text": {
      ctx.save();
      ctx.fillStyle = el.color;
      ctx.font = `${el.font}px ${FONT}`;
      ctx.textBaseline = "top";
      const lh = el.font * 1.2;
      el.text.split("\n").forEach((line, i) => ctx.fillText(line, el.x, el.y + i * lh));
      ctx.restore();
      break;
    }
    case "rect": {
      applyStroke(el);
      const { x, y, w, h } = norm(el);
      ctx.strokeRect(x, y, w, h);
      break;
    }
    case "ellipse": {
      applyStroke(el);
      const { x, y, w, h } = norm(el);
      ctx.beginPath();
      ctx.ellipse(x + w / 2, y + h / 2, Math.abs(w / 2), Math.abs(h / 2), 0, 0, Math.PI * 2);
      ctx.stroke();
      break;
    }
    case "line":
      applyStroke(el);
      ctx.beginPath();
      ctx.moveTo(el.x0, el.y0);
      ctx.lineTo(el.x1, el.y1);
      ctx.stroke();
      break;
    case "arrow":
      applyStroke(el);
      drawArrow(el);
      break;
  }
}

function drawArrow(el) {
  ctx.beginPath();
  ctx.moveTo(el.x0, el.y0);
  ctx.lineTo(el.x1, el.y1);
  ctx.stroke();
  const angle = Math.atan2(el.y1 - el.y0, el.x1 - el.x0);
  const head = Math.max(el.size * 3.2, 13);
  const spread = 0.42;
  ctx.beginPath();
  ctx.moveTo(el.x1, el.y1);
  ctx.lineTo(el.x1 - head * Math.cos(angle - spread), el.y1 - head * Math.sin(angle - spread));
  ctx.moveTo(el.x1, el.y1);
  ctx.lineTo(el.x1 - head * Math.cos(angle + spread), el.y1 - head * Math.sin(angle + spread));
  ctx.stroke();
}

function norm(el) {
  return { x: el.x0, y: el.y0, w: el.x1 - el.x0, h: el.y1 - el.y0 };
}

function redraw() {
  ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
  for (const el of state.elements) drawElement(el);
  if (state.current) drawElement(state.current);
}

// ---------------------------------------------------------------------------
// Pointer handling (branches on phase)
// ---------------------------------------------------------------------------
function pos(e) {
  return { x: e.clientX, y: e.clientY };
}

board.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  if (state.phase === "select") {
    startSelection(e);
    return;
  }
  if (state.tool === "text") {
    placeTextEditor(e);
    return;
  }
  startDrawing(e);
});

board.addEventListener("pointermove", (e) => {
  if (selecting) {
    updateSelection(e);
  } else if (state.drawing && state.current) {
    updateDrawing(e);
  }
});

board.addEventListener("pointerup", (e) => {
  if (selecting) finishSelection(e);
  else finishStroke(e);
});
board.addEventListener("pointercancel", (e) => {
  if (selecting) finishSelection(e);
  else finishStroke(e);
});

function startDrawing(e) {
  state.drawing = true;
  board.setPointerCapture(e.pointerId);
  const { x, y } = pos(e);
  const base = { tool: state.tool, color: state.color, size: state.size };
  if (state.tool === "pen" || state.tool === "highlighter") {
    state.current = { ...base, points: [{ x, y }] };
  } else {
    state.current = { ...base, x0: x, y0: y, x1: x, y1: y };
  }
  redraw();
}

function updateDrawing(e) {
  const { x, y } = pos(e);
  const c = state.current;
  if (c.tool === "pen" || c.tool === "highlighter") {
    c.points.push({ x, y });
  } else if (e.shiftKey) {
    const dx = x - c.x0;
    const dy = y - c.y0;
    if (c.tool === "line" || c.tool === "arrow") {
      const a = Math.atan2(dy, dx);
      const snapped = (Math.round(a / (Math.PI / 4)) * Math.PI) / 4;
      const len = Math.hypot(dx, dy);
      c.x1 = c.x0 + Math.cos(snapped) * len;
      c.y1 = c.y0 + Math.sin(snapped) * len;
    } else {
      const side = Math.max(Math.abs(dx), Math.abs(dy));
      c.x1 = c.x0 + Math.sign(dx || 1) * side;
      c.y1 = c.y0 + Math.sign(dy || 1) * side;
    }
  } else {
    c.x1 = x;
    c.y1 = y;
  }
  redraw();
}

function finishStroke(e) {
  if (!state.drawing) return;
  state.drawing = false;
  if (state.current) {
    const c = state.current;
    const meaningful =
      c.tool === "pen" || c.tool === "highlighter" || Math.hypot(c.x1 - c.x0, c.y1 - c.y0) > 2;
    if (meaningful) {
      state.elements.push(c);
      state.redoStack.length = 0;
    }
    state.current = null;
    redraw();
  }
}

// ---------------------------------------------------------------------------
// Region selection
// ---------------------------------------------------------------------------
function startSelection(e) {
  selecting = true;
  board.setPointerCapture(e.pointerId);
  selStart = { x: e.clientX, y: e.clientY };
  state.selection = { x: e.clientX, y: e.clientY, w: 0, h: 0 };
}

function updateSelection(e) {
  const x0 = selStart.x;
  const y0 = selStart.y;
  state.selection = {
    x: Math.min(x0, e.clientX),
    y: Math.min(y0, e.clientY),
    w: Math.abs(e.clientX - x0),
    h: Math.abs(e.clientY - y0),
  };
  dim.style.display = "none";
  showSelectionBox();
  const ratio = state.shotW ? state.shotW / window.innerWidth : 1;
  sizetag.style.display = "block";
  sizetag.textContent = `${Math.round(state.selection.w * ratio)} × ${Math.round(
    state.selection.h * ratio
  )}`;
  let tagTop = state.selection.y - 26;
  if (tagTop < 4) tagTop = state.selection.y + 6;
  sizetag.style.left = state.selection.x + "px";
  sizetag.style.top = tagTop + "px";
}

function finishSelection(e) {
  if (!selecting) return;
  selecting = false;
  try { board.releasePointerCapture(e.pointerId); } catch (_) {}
  if (!state.selection || state.selection.w < 8 || state.selection.h < 8) {
    state.selection = null;
    updateSelectionUI();
    return;
  }
  enterAnnotate();
}

function enterAnnotate() {
  setPhase("annotate");
  positionToolbarNearSelection();
  showHint("<b>Ctrl+C</b> copy · <b>Ctrl+S</b> save · <b>Ctrl+R</b> reselect · <b>Del</b> clear");
}

function showSelectionBox() {
  const s = state.selection;
  if (!s) return;
  selBox.style.display = "block";
  selBox.style.left = s.x + "px";
  selBox.style.top = s.y + "px";
  selBox.style.width = s.w + "px";
  selBox.style.height = s.h + "px";
}

function updateSelectionUI() {
  if (state.phase === "select" && !state.selection) {
    dim.style.display = "block";
    selBox.style.display = "none";
    sizetag.style.display = "none";
  } else if ((state.phase === "select" || state.phase === "annotate") && state.selection) {
    dim.style.display = "none";
    sizetag.style.display = "none";
    showSelectionBox();
  } else {
    dim.style.display = "none";
    selBox.style.display = "none";
    sizetag.style.display = "none";
  }
}

function positionToolbarNearSelection() {
  const s = state.selection;
  if (!s) return;
  toolbar.style.transform = "none";
  const tw = toolbar.offsetWidth;
  const th = toolbar.offsetHeight;
  let left = s.x + s.w / 2 - tw / 2;
  let top = s.y + s.h + 14;
  if (top + th > window.innerHeight - 4) top = s.y - th - 14;
  if (top < 4) top = 4;
  left = Math.max(4, Math.min(window.innerWidth - tw - 4, left));
  toolbar.style.left = left + "px";
  toolbar.style.top = top + "px";
}

function resetToolbarPosition() {
  toolbar.style.left = "";
  toolbar.style.top = "";
  toolbar.style.transform = "";
}

// ---------------------------------------------------------------------------
// Text editor
// ---------------------------------------------------------------------------
function placeTextEditor(e) {
  commitActiveEditor();
  const x = e.clientX;
  const y = e.clientY;
  const fontPx = Math.max(state.size * 5, 16);
  const ta = document.createElement("textarea");
  ta.className = "text-editor";
  ta.rows = 1;
  ta.style.left = x + "px";
  ta.style.top = y + "px";
  ta.style.color = state.color;
  ta.style.font = `${fontPx}px ${FONT}`;
  ta.style.lineHeight = "1.2";
  ta.dataset.x = x;
  ta.dataset.y = y;
  ta.dataset.font = fontPx;
  ta.dataset.color = state.color;
  document.body.appendChild(ta);

  const autoSize = () => {
    ta.style.width = "auto";
    ta.style.height = "auto";
    ta.style.width = ta.scrollWidth + 6 + "px";
    ta.style.height = ta.scrollHeight + "px";
  };
  // Only act if THIS textarea is still the active editor (guards against
  // stale blur events firing after a new editor has been created).
  const commitThis = () => {
    if (state.textEditor === ta) commitActiveEditor();
  };
  ta.addEventListener("input", autoSize);
  ta.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      commitThis();
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      if (state.textEditor === ta) cancelTextEditor();
    }
  });
  ta.addEventListener("blur", commitThis);

  state.textEditor = ta;
  setTimeout(() => {
    autoSize();
    ta.focus();
  }, 0);
}

function commitActiveEditor() {
  const ta = state.textEditor;
  if (!ta) return;
  state.textEditor = null;
  const text = ta.value.replace(/\s+$/, "");
  const meta = {
    x: parseFloat(ta.dataset.x),
    y: parseFloat(ta.dataset.y),
    font: parseFloat(ta.dataset.font),
    color: ta.dataset.color,
  };
  ta.remove();
  if (text.length) {
    state.elements.push({ tool: "text", color: meta.color, size: state.size, x: meta.x, y: meta.y, text, font: meta.font });
    state.redoStack.length = 0;
    redraw();
  }
}

function cancelTextEditor() {
  const ta = state.textEditor;
  if (!ta) return;
  state.textEditor = null;
  ta.remove();
}

// ---------------------------------------------------------------------------
// Toolbar: tools & style
// ---------------------------------------------------------------------------
document.querySelectorAll("#tools .tool").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.tool = btn.dataset.tool;
    document.querySelectorAll("#tools .tool").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
  });
});

colorInput.addEventListener("input", () => {
  state.color = colorInput.value;
  swatchRing.style.background = colorInput.value;
});
sizeInput.addEventListener("input", () => {
  state.size = parseInt(sizeInput.value, 10);
  sizeLabel.textContent = sizeInput.value;
});

document.getElementById("undo").addEventListener("click", undo);
document.getElementById("redo").addEventListener("click", redo);
document.getElementById("clear").addEventListener("click", clearAll);
document.getElementById("minimize").addEventListener("click", () => invoke("minimize_overlay"));

function undo() {
  const el = state.elements.pop();
  if (el) state.redoStack.push(el);
  redraw();
}
function redo() {
  const el = state.redoStack.pop();
  if (el) state.elements.push(el);
  redraw();
}
function clearAll() {
  state.elements = [];
  state.redoStack = [];
  state.current = null;
  redraw();
}

// ---------------------------------------------------------------------------
// Phase management
// ---------------------------------------------------------------------------
function setPhase(phase) {
  state.phase = phase;
  const cap = phase !== "live";
  document.body.classList.toggle("live", phase === "live");
  document.body.classList.toggle("capture", cap);
  document.body.classList.toggle("selecting", phase === "select");
  toolbar.hidden = phase === "select";
  document.getElementById("capture-actions").hidden = phase !== "annotate";
  updateSelectionUI();
}

function resetSession() {
  cancelTextEditor();
  clearAll();
  shot.width = 0;
  shot.height = 0;
  state.shotW = 0;
  state.shotH = 0;
  state.selection = null;
  resetToolbarPosition();
  setPhase("live");
  resizeCanvas();
  showHint("<b>ESC</b> to exit · drag the grip to move the toolbar");
}

function showHint(html) {
  hint.innerHTML = html;
  hint.classList.add("show");
  clearTimeout(showHint._t);
  showHint._t = setTimeout(() => hint.classList.remove("show"), 2800);
}

// ---------------------------------------------------------------------------
// Screen capture & export
// ---------------------------------------------------------------------------
async function startCaptureFlow() {
  cancelTextEditor();
  toolbar.hidden = true;
  try {
    const buf = await invoke("capture_screen");
    drawShot(buf);
    clearAll();
    state.selection = null;
    resetToolbarPosition();
    setPhase("select");
    resizeCanvas();
    showHint("Drag to select a region · <b>Enter</b> = full screen · <b>ESC</b> to cancel");
  } catch (err) {
    console.error("capture failed", err);
    setPhase("live");
  }
  invoke("reveal_overlay");
}

// buf layout: [width u32 LE][height u32 LE][RGBA pixels]
function drawShot(buf) {
  const dv = new DataView(buf);
  const w = dv.getUint32(0, true);
  const h = dv.getUint32(4, true);
  shot.width = w;
  shot.height = h;
  shotCtx.putImageData(new ImageData(new Uint8ClampedArray(buf, 8, w * h * 4), w, h), 0, 0);
  state.shotW = w;
  state.shotH = h;
}

// Composite the frozen screenshot + annotations, cropped to the selection.
function exportComposite() {
  const sel = state.selection || { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight };
  const rShot = state.shotW ? state.shotW / window.innerWidth : state.dpr;
  const rBoard = board.width / window.innerWidth;
  const sw = Math.max(1, Math.round(sel.w * rShot));
  const sh = Math.max(1, Math.round(sel.h * rShot));

  const out = document.createElement("canvas");
  out.width = sw;
  out.height = sh;
  const c = out.getContext("2d");
  if (state.shotW) {
    c.drawImage(shot, sel.x * rShot, sel.y * rShot, sel.w * rShot, sel.h * rShot, 0, 0, sw, sh);
  }
  c.drawImage(board, sel.x * rBoard, sel.y * rBoard, sel.w * rBoard, sel.h * rBoard, 0, 0, sw, sh);
  return out.toDataURL("image/png");
}

document.getElementById("reselect").addEventListener("click", reselectRegion);
document.getElementById("copy").addEventListener("click", copyToClipboard);
document.getElementById("save").addEventListener("click", saveToDisk);

function reselectRegion() {
  clearAll();
  state.selection = null;
  resetToolbarPosition();
  setPhase("select");
  showHint("Drag to select a region · <b>Enter</b> = full screen");
}

// Guards against a second copy/save (e.g. key auto-repeat) while one is in flight.
let exporting = false;

async function copyToClipboard() {
  if (exporting) return;
  exporting = true;
  try {
    await invoke("copy_image", { data: exportComposite() });
  } catch (err) {
    console.error("copy failed", err);
  } finally {
    exporting = false;
  }
  invoke("stop_overlay");
}

async function saveToDisk() {
  if (exporting) return;
  exporting = true;
  try {
    const saved = await invoke("save_image", { data: exportComposite() });
    if (saved) invoke("stop_overlay");
  } catch (err) {
    console.error("save failed", err);
  } finally {
    exporting = false;
  }
}

document.getElementById("exit").addEventListener("click", () => invoke("stop_overlay"));

// ---------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------
window.addEventListener("keydown", (e) => {
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key.toLowerCase();
  if (e.key === "Escape") {
    e.preventDefault();
    invoke("stop_overlay");
  } else if (state.phase === "select" && e.key === "Enter") {
    e.preventDefault();
    state.selection = { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight };
    enterAnnotate();
  } else if (mod && !e.shiftKey && key === "z") {
    e.preventDefault();
    undo();
  } else if (mod && (key === "y" || (e.shiftKey && key === "z"))) {
    e.preventDefault();
    redo();
  } else if (state.phase !== "select" && e.key === "Delete") {
    e.preventDefault();
    clearAll();
  } else if (state.phase === "annotate" && mod && !e.shiftKey && key === "r") {
    e.preventDefault();
    reselectRegion();
  } else if (state.phase === "annotate" && mod && !e.shiftKey && key === "c") {
    e.preventDefault();
    if (!e.repeat) copyToClipboard();
  } else if (state.phase === "annotate" && mod && !e.shiftKey && key === "s") {
    e.preventDefault();
    if (!e.repeat) saveToDisk();
  } else if (mod && key === "r") {
    // Block WebView reload, which would wipe the overlay.
    e.preventDefault();
  }
});

// ---------------------------------------------------------------------------
// Draggable toolbar
// ---------------------------------------------------------------------------
(function makeDraggable() {
  const handle = document.getElementById("drag-handle");
  let dragging = false;
  let offX = 0;
  let offY = 0;

  handle.addEventListener("pointerdown", (e) => {
    dragging = true;
    handle.setPointerCapture(e.pointerId);
    const r = toolbar.getBoundingClientRect();
    offX = e.clientX - r.left;
    offY = e.clientY - r.top;
    toolbar.style.transform = "none";
    e.preventDefault();
  });
  handle.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const w = toolbar.offsetWidth;
    const h = toolbar.offsetHeight;
    let left = Math.max(4, Math.min(window.innerWidth - w - 4, e.clientX - offX));
    let top = Math.max(4, Math.min(window.innerHeight - h - 4, e.clientY - offY));
    toolbar.style.left = left + "px";
    toolbar.style.top = top + "px";
  });
  const stop = (e) => {
    if (dragging) {
      dragging = false;
      try { handle.releasePointerCapture(e.pointerId); } catch (_) {}
    }
  };
  handle.addEventListener("pointerup", stop);
  handle.addEventListener("pointercancel", stop);
})();

// ---------------------------------------------------------------------------
// Tooltips (custom, so they stay under the button on multi-monitor setups)
// ---------------------------------------------------------------------------
(function setupTooltips() {
  const tip = document.getElementById("tooltip");
  toolbar.querySelectorAll("[title]").forEach((el) => {
    el.dataset.tip = el.getAttribute("title");
    el.removeAttribute("title");
  });

  let timer = null;
  const hide = () => {
    clearTimeout(timer);
    tip.classList.remove("show");
  };
  const show = (el) => {
    tip.textContent = el.dataset.tip;
    const r = el.getBoundingClientRect();
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    let left = r.left + r.width / 2 - tw / 2;
    let top = r.bottom + 8;
    if (top + th > window.innerHeight - 4) top = r.top - th - 8;
    left = Math.max(4, Math.min(window.innerWidth - tw - 4, left));
    tip.style.left = left + "px";
    tip.style.top = top + "px";
    tip.classList.add("show");
  };

  toolbar.addEventListener("pointerover", (e) => {
    const el = e.target.closest("[data-tip]");
    if (!el || el.contains(e.relatedTarget)) return;
    clearTimeout(timer);
    timer = setTimeout(() => show(el), 400);
  });
  toolbar.addEventListener("pointerout", (e) => {
    const el = e.target.closest("[data-tip]");
    if (el && el.contains(e.relatedTarget)) return;
    hide();
  });
  toolbar.addEventListener("pointerdown", hide);
  // Shortcuts may hide the toolbar while a tooltip is visible.
  window.addEventListener("keydown", hide);
})();

// ---------------------------------------------------------------------------
// Backend events
// ---------------------------------------------------------------------------
listen("overlay:start", () => resetSession());
listen("overlay:capture", () => startCaptureFlow());
listen("overlay:stop", () => {
  state.drawing = false;
  state.current = null;
  cancelTextEditor();
});

// Initial setup
setPhase("live");
resizeCanvas();
