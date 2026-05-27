// Overlay window: drawing engine + floating toolbar + screen-capture flow.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

// ---- DOM ----
const board = document.getElementById("board");
const ctx = board.getContext("2d");
const shot = document.getElementById("shot");
const toolbar = document.getElementById("toolbar");
const hint = document.getElementById("hint");
const colorInput = document.getElementById("color");
const swatchRing = document.getElementById("swatch-ring");
const sizeInput = document.getElementById("size");
const sizeLabel = document.getElementById("size-label");

// ---- State ----
const state = {
  mode: "live", // "live" | "capture"
  tool: "pen",
  color: colorInput.value,
  size: parseInt(sizeInput.value, 10),
  elements: [], // committed shapes/strokes
  current: null, // shape currently being drawn
  drawing: false,
  dpr: window.devicePixelRatio || 1,
  shotW: 0,
  shotH: 0,
};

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

function drawElement(el) {
  applyStroke(el);
  switch (el.tool) {
    case "pen":
      drawPen(el);
      break;
    case "rect": {
      const { x, y, w, h } = norm(el);
      ctx.strokeRect(x, y, w, h);
      break;
    }
    case "ellipse": {
      const { x, y, w, h } = norm(el);
      ctx.beginPath();
      ctx.ellipse(x + w / 2, y + h / 2, Math.abs(w / 2), Math.abs(h / 2), 0, 0, Math.PI * 2);
      ctx.stroke();
      break;
    }
    case "line":
      ctx.beginPath();
      ctx.moveTo(el.x0, el.y0);
      ctx.lineTo(el.x1, el.y1);
      ctx.stroke();
      break;
    case "arrow":
      drawArrow(el);
      break;
  }
}

function drawPen(el) {
  const p = el.points;
  if (p.length < 2) {
    // a single dot
    ctx.beginPath();
    ctx.arc(p[0].x, p[0].y, el.size / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.beginPath();
  ctx.moveTo(p[0].x, p[0].y);
  for (let i = 1; i < p.length - 1; i++) {
    const mx = (p[i].x + p[i + 1].x) / 2;
    const my = (p[i].y + p[i + 1].y) / 2;
    ctx.quadraticCurveTo(p[i].x, p[i].y, mx, my);
  }
  ctx.lineTo(p[p.length - 1].x, p[p.length - 1].y);
  ctx.stroke();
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

// Normalize a two-point shape into {x,y,w,h}
function norm(el) {
  return { x: el.x0, y: el.y0, w: el.x1 - el.x0, h: el.y1 - el.y0 };
}

function redraw() {
  ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
  for (const el of state.elements) drawElement(el);
  if (state.current) drawElement(state.current);
}

// ---------------------------------------------------------------------------
// Pointer drawing
// ---------------------------------------------------------------------------
function pos(e) {
  return { x: e.clientX, y: e.clientY };
}

board.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  board.setPointerCapture(e.pointerId);
  state.drawing = true;
  const { x, y } = pos(e);
  const base = { tool: state.tool, color: state.color, size: state.size };
  if (state.tool === "pen") {
    state.current = { ...base, points: [{ x, y }] };
  } else {
    state.current = { ...base, x0: x, y0: y, x1: x, y1: y };
  }
  redraw();
});

board.addEventListener("pointermove", (e) => {
  if (!state.drawing || !state.current) return;
  const { x, y } = pos(e);
  if (state.current.tool === "pen") {
    state.current.points.push({ x, y });
  } else {
    // hold Shift to constrain lines/arrows to 45° and shapes to squares
    if (e.shiftKey) {
      const dx = x - state.current.x0;
      const dy = y - state.current.y0;
      if (state.current.tool === "line" || state.current.tool === "arrow") {
        const a = Math.atan2(dy, dx);
        const snapped = (Math.round(a / (Math.PI / 4)) * Math.PI) / 4;
        const len = Math.hypot(dx, dy);
        state.current.x1 = state.current.x0 + Math.cos(snapped) * len;
        state.current.y1 = state.current.y0 + Math.sin(snapped) * len;
      } else {
        const side = Math.max(Math.abs(dx), Math.abs(dy));
        state.current.x1 = state.current.x0 + Math.sign(dx || 1) * side;
        state.current.y1 = state.current.y0 + Math.sign(dy || 1) * side;
      }
    } else {
      state.current.x1 = x;
      state.current.y1 = y;
    }
  }
  redraw();
});

function finishStroke(e) {
  if (!state.drawing) return;
  state.drawing = false;
  if (state.current) {
    // ignore zero-size shapes
    const c = state.current;
    const meaningful =
      c.tool === "pen" || Math.hypot(c.x1 - c.x0, c.y1 - c.y0) > 2;
    if (meaningful) state.elements.push(c);
    state.current = null;
    redraw();
  }
}
board.addEventListener("pointerup", finishStroke);
board.addEventListener("pointercancel", finishStroke);

// ---------------------------------------------------------------------------
// Toolbar: tool selection & style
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
document.getElementById("clear").addEventListener("click", clearAll);

function undo() {
  state.elements.pop();
  redraw();
}
function clearAll() {
  state.elements = [];
  state.current = null;
  redraw();
}

// ---------------------------------------------------------------------------
// Mode management
// ---------------------------------------------------------------------------
function setMode(mode) {
  state.mode = mode;
  document.body.classList.toggle("live", mode === "live");
  document.body.classList.toggle("capture", mode === "capture");
  document.getElementById("live-actions").hidden = mode !== "live";
  document.getElementById("div-capture").hidden = false;
  document.getElementById("capture-actions").hidden = mode !== "capture";
}

function resetSession() {
  clearAll();
  shot.removeAttribute("src");
  state.shotW = 0;
  state.shotH = 0;
  setMode("live");
  resizeCanvas();
  showHint();
}

function showHint() {
  hint.classList.add("show");
  setTimeout(() => hint.classList.remove("show"), 2600);
}

// ---------------------------------------------------------------------------
// Screen capture & export
// ---------------------------------------------------------------------------
document.getElementById("capture").addEventListener("click", async () => {
  // Briefly hide the toolbar for the "split second" before the shot.
  toolbar.style.visibility = "hidden";
  try {
    const res = await invoke("capture_screen");
    await loadShot(res.data_url);
    state.shotW = res.width;
    state.shotH = res.height;
    clearAll();
    setMode("capture");
  } catch (err) {
    console.error("capture failed", err);
  } finally {
    toolbar.style.visibility = "visible";
  }
});

function loadShot(dataUrl) {
  return new Promise((resolve, reject) => {
    shot.onload = () => resolve();
    shot.onerror = reject;
    shot.src = dataUrl;
  });
}

// Composite the frozen screenshot + annotations at native resolution.
function exportComposite() {
  const out = document.createElement("canvas");
  out.width = state.shotW || board.width;
  out.height = state.shotH || board.height;
  const c = out.getContext("2d");
  if (shot.getAttribute("src")) c.drawImage(shot, 0, 0, out.width, out.height);
  c.drawImage(board, 0, 0, out.width, out.height);
  return out.toDataURL("image/png");
}

document.getElementById("copy").addEventListener("click", async () => {
  try {
    await invoke("copy_image", { data: exportComposite() });
  } catch (err) {
    console.error("copy failed", err);
  }
  invoke("stop_overlay");
});

document.getElementById("save").addEventListener("click", async () => {
  try {
    const saved = await invoke("save_image", { data: exportComposite() });
    if (saved) invoke("stop_overlay");
    // if the user cancelled, stay in capture mode so annotations aren't lost
  } catch (err) {
    console.error("save failed", err);
  }
});

document.getElementById("exit").addEventListener("click", () => invoke("stop_overlay"));

// ---------------------------------------------------------------------------
// Keyboard shortcuts
// ---------------------------------------------------------------------------
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.preventDefault();
    invoke("stop_overlay");
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
    e.preventDefault();
    undo();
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
    let left = e.clientX - offX;
    let top = e.clientY - offY;
    left = Math.max(4, Math.min(window.innerWidth - w - 4, left));
    top = Math.max(4, Math.min(window.innerHeight - h - 4, top));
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
// Backend events
// ---------------------------------------------------------------------------
listen("overlay:start", () => resetSession());
listen("overlay:stop", () => {
  state.drawing = false;
  state.current = null;
});

// Initial setup
setMode("live");
resizeCanvas();
