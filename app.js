/* Photomosaic — client-side mosaic generator.
   Everything runs in the browser; no uploads, no server. */
(() => {
  "use strict";

  // ---- element refs ----
  const $ = (id) => document.getElementById(id);
  const canvas = $("canvas");
  const ctx = canvas.getContext("2d");
  const canvasWrap = $("canvasWrap");
  const placeholder = $("placeholder");
  const stageMeta = $("stageMeta");

  const targetInput = $("targetInput");
  const tilesInput = $("tilesInput");
  const folderInput = $("folderInput");

  const tileCountEl = $("tileCount");
  const progress = $("progress");
  const progressBar = $("progressBar");
  const progressLabel = $("progressLabel");

  const generateBtn = $("generateBtn");
  const compareTab = $("compareTab");
  const downloadBtn = $("downloadBtn");

  const controls = {
    cols: $("cols"), rows: $("rows"), cell: $("cell"),
    blend: $("blend"), repeat: $("repeat"),
  };
  const outs = {
    cols: $("colsOut"), rows: $("rowsOut"), cell: $("cellOut"),
    blend: $("blendOut"), repeat: $("repeatOut"),
  };

  // ---- state ----
  let targetBitmap = null;          // ImageBitmap of the source picture
  let tiles = [];                   // [{ id, bitmap, rgb:[r,g,b], uses }]
  let mosaicCanvas = null;          // full-resolution output
  let mosaicSource = null;          // the target bitmap the mosaic was made from
  let generatingSource = null;      // the target bitmap being turned into a mosaic
  let comparePos = 0.5;             // compare divider, 0 (all mosaic) … 1 (all original)
  let imageRect = null;             // where the current image sits on the canvas, CSS px
  let activeView = "target";
  let busy = false;

  // reusable offscreen canvas for averaging tile colours
  const avgCanvas = document.createElement("canvas");
  avgCanvas.width = avgCanvas.height = 8;
  const avgCtx = avgCanvas.getContext("2d", { willReadFrequently: true });

  // ============================================================
  // Tile + target loading
  // ============================================================

  async function loadTarget(file) {
    try {
      const bmp = await createImageBitmap(file);
      const old = targetBitmap;
      targetBitmap = bmp;
      release(old);
      activeView = "target";
      setSeg("target");
      render();
      refresh();
    } catch {
      flashHint("That image couldn't be opened. Try a JPEG or PNG.");
    }
  }

  async function addTiles(fileList) {
    const files = [...fileList].filter((f) => f.type.startsWith("image/"));
    if (!files.length) return;

    showProgress(true);
    let done = 0;
    const batch = 8; // decode a few at a time
    for (let i = 0; i < files.length; i += batch) {
      const slice = files.slice(i, i + batch);
      const loaded = await Promise.all(slice.map(decodeTile));
      for (const t of loaded) if (t) tiles.push(t);
      done += slice.length;
      setProgress(done / files.length, `${done}/${files.length}`);
    }
    showProgress(false);
    tileCountEl.textContent = String(tiles.length);
    refresh();
  }

  /** Close a target bitmap once nothing shows or uses it. */
  function release(bmp) {
    if (bmp && bmp !== targetBitmap && bmp !== mosaicSource && bmp !== generatingSource) {
      bmp.close?.();
    }
  }

  async function decodeTile(file) {
    try {
      const bitmap = await createImageBitmap(file);
      return { id: file.name, bitmap, rgb: averageColor(bitmap), uses: 0 };
    } catch {
      return null;
    }
  }

  /** Average colour of an image, via an 8×8 downscale. */
  function averageColor(src) {
    avgCtx.clearRect(0, 0, 8, 8);
    avgCtx.drawImage(src, 0, 0, 8, 8);
    const d = avgCtx.getImageData(0, 0, 8, 8).data;
    let r = 0, g = 0, b = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) {
      r += d[i]; g += d[i + 1]; b += d[i + 2]; n++;
    }
    return [r / n, g / n, b / n];
  }

  // ============================================================
  // Mosaic engine
  // ============================================================

  /** Redmean-weighted squared colour distance — cheap perceptual approximation. */
  function distanceSq(a, b) {
    const rm = (a[0] + b[0]) / 2;
    const dr = a[0] - b[0], dg = a[1] - b[1], db = a[2] - b[2];
    return (2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db;
  }

  function nearestTile(rgb, penalty) {
    let best = tiles[0], bestScore = Infinity;
    for (const t of tiles) {
      const score = distanceSq(rgb, t.rgb) + t.uses * penalty;
      if (score < bestScore) { bestScore = score; best = t; }
    }
    best.uses++;
    return best;
  }

  async function generate() {
    if (busy || !targetBitmap || !tiles.length) return;
    busy = true;
    setControlsEnabled(false);
    const source = targetBitmap;    // a new target chosen mid-run doesn't change this mosaic
    generatingSource = source;

    const cols = +controls.cols.value;
    const rows = +controls.rows.value;
    const cell = +controls.cell.value;
    const blend = +controls.blend.value / 100;
    const penalty = +controls.repeat.value;

    const outW = cols * cell, outH = rows * cell;

    // One pixel per cell = that cell's average colour.
    const small = document.createElement("canvas");
    small.width = cols; small.height = rows;
    const sctx = small.getContext("2d", { willReadFrequently: true });
    sctx.imageSmoothingEnabled = true;
    sctx.imageSmoothingQuality = "high";
    sctx.drawImage(source, 0, 0, cols, rows);
    const cellData = sctx.getImageData(0, 0, cols, rows).data;

    const out = document.createElement("canvas");
    out.width = outW; out.height = outH;
    const octx = out.getContext("2d");
    octx.imageSmoothingEnabled = true;
    octx.imageSmoothingQuality = "high";

    for (const t of tiles) t.uses = 0;

    showProgress(true);
    for (let ry = 0; ry < rows; ry++) {
      for (let cx = 0; cx < cols; cx++) {
        const i = (ry * cols + cx) * 4;
        const rgb = [cellData[i], cellData[i + 1], cellData[i + 2]];
        const tile = nearestTile(rgb, penalty);
        const px = cx * cell, py = ry * cell;
        octx.drawImage(tile.bitmap, px, py, cell, cell);
        if (blend > 0) {
          octx.fillStyle = `rgba(${rgb[0] | 0},${rgb[1] | 0},${rgb[2] | 0},${blend})`;
          octx.fillRect(px, py, cell, cell);
        }
      }
      setProgress((ry + 1) / rows, `${Math.round(((ry + 1) / rows) * 100)}%`);
      await raf(); // keep the UI responsive
    }
    showProgress(false);

    mosaicCanvas = out;
    const oldSource = mosaicSource;
    mosaicSource = source;
    generatingSource = null;
    release(oldSource);
    comparePos = 0.5;
    activeView = "mosaic";
    setSeg("mosaic");
    render();
    refresh();
    busy = false;
    setControlsEnabled(true);
  }

  // ============================================================
  // Rendering
  // ============================================================

  function render() {
    const cw = canvasWrap.clientWidth, ch = canvasWrap.clientHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = cw * dpr; canvas.height = ch * dpr;
    canvas.style.width = cw + "px"; canvas.style.height = ch + "px";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);

    const compare = activeView === "compare";
    const src = activeView === "target" ? targetBitmap : mosaicCanvas;
    updatePlaceholder(src);
    updateMeta();
    updateCompareA11y(compare && !!src);
    imageRect = null;
    if (!src) return;

    const scale = Math.min(cw / src.width, ch / src.height);
    const dw = src.width * scale, dh = src.height * scale;
    const dx = (cw - dw) / 2, dy = (ch - dh) / 2;
    imageRect = { x: dx, y: dy, w: dw, h: dh };
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(src, dx, dy, dw, dh);
    if (compare) drawCompare(dx, dy, dw, dh);
  }

  /** Original on the left of the divider, mosaic on the right, both filling the same frame. */
  function drawCompare(dx, dy, dw, dh) {
    const x = dx + dw * comparePos;
    ctx.save();
    ctx.beginPath();
    ctx.rect(dx, dy, x - dx, dh);
    ctx.clip();
    ctx.drawImage(mosaicSource, dx, dy, dw, dh);
    ctx.restore();

    // labels, each fading out as the divider covers it
    ctx.font = "600 11px Inter, system-ui, sans-serif";
    ctx.textBaseline = "middle";
    label("ORIGINAL", dx + 10, dy + 10, "left", x - dx);
    label("MOSAIC", dx + dw - 10, dy + 10, "right", dx + dw - x);

    // divider line + grip
    ctx.fillStyle = "rgba(236, 238, 243, .95)";
    ctx.fillRect(Math.round(x) - 1, dy, 2, dh);
    const gy = dy + dh / 2, r = 16;
    const gx = Math.min(dx + dw - r, Math.max(dx + r, x));   // keep the grip inside the frame
    ctx.beginPath();
    ctx.arc(gx, gy, r, 0, Math.PI * 2);
    ctx.fillStyle = "#ECEEF3";
    ctx.shadowColor = "rgba(0,0,0,.45)";
    ctx.shadowBlur = 8;
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.fillStyle = "#0E1014";
    for (const s of [-1, 1]) {        // ‹ ›
      ctx.beginPath();
      ctx.moveTo(gx + s * 3, gy - 5);
      ctx.lineTo(gx + s * 9, gy);
      ctx.lineTo(gx + s * 3, gy + 5);
      ctx.closePath();
      ctx.fill();
    }
  }

  function label(text, x, y, align, room) {
    const w = ctx.measureText(text).width + 16;
    if (room < w + 20) return;          // the divider is over it
    const left = align === "left" ? x : x - w;
    ctx.fillStyle = "rgba(14, 16, 20, .72)";
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(left, y, w, 22, 6) : ctx.rect(left, y, w, 22);
    ctx.fill();
    ctx.fillStyle = "#ECEEF3";
    ctx.textAlign = "left";
    ctx.fillText(text, left + 8, y + 11);
  }

  function updateCompareA11y(on) {
    canvas.classList.toggle("is-compare", on);
    if (on) {
      canvas.tabIndex = 0;
      canvas.setAttribute("role", "slider");
      canvas.setAttribute("aria-label", "Compare divider: original on the left, mosaic on the right");
      canvas.setAttribute("aria-valuemin", "0");
      canvas.setAttribute("aria-valuemax", "100");
      canvas.setAttribute("aria-valuenow", String(Math.round(comparePos * 100)));
      canvas.setAttribute("aria-valuetext", `${Math.round(comparePos * 100)}% original`);
    } else {
      canvas.removeAttribute("tabindex");
      canvas.removeAttribute("role");
      for (const a of ["aria-valuemin", "aria-valuemax", "aria-valuenow", "aria-valuetext"]) {
        canvas.removeAttribute(a);
      }
      canvas.setAttribute("aria-label", "Preview");
    }
  }

  function setComparePos(p) {
    comparePos = Math.min(1, Math.max(0, p));
    render();
  }

  function comparePosAt(clientX) {
    const box = canvas.getBoundingClientRect();
    return (clientX - box.left - imageRect.x) / imageRect.w;
  }

  function updatePlaceholder(src) {
    const has = !!src;
    placeholder.classList.toggle("is-hidden", has);
    if (!has) {
      const title = placeholder.querySelector(".placeholder__title");
      const sub = placeholder.querySelector(".placeholder__sub");
      if (activeView === "mosaic" && targetBitmap) {
        title.textContent = "Ready when you are";
        sub.textContent = "Add some tile photos, then hit Generate mosaic.";
      } else {
        title.textContent = "Start with a target image";
        sub.textContent = "Then add the photos to build it from — or drop an image here.";
      }
    }
  }

  function updateMeta() {
    if (activeView === "compare" && mosaicCanvas) {
      stageMeta.textContent = "Drag to compare";
    } else if (activeView === "mosaic" && mosaicCanvas) {
      stageMeta.textContent = `${mosaicCanvas.width}×${mosaicCanvas.height}px · ${tiles.length} tiles`;
    } else if (activeView === "target" && targetBitmap) {
      stageMeta.textContent = `${targetBitmap.width}×${targetBitmap.height}px`;
    } else {
      stageMeta.textContent = "";
    }
  }

  // ============================================================
  // UI plumbing
  // ============================================================

  function refresh() {
    generateBtn.disabled = busy || !targetBitmap || !tiles.length;
    downloadBtn.disabled = !mosaicCanvas;
    compareTab.disabled = !mosaicCanvas;
  }

  function setControlsEnabled(on) {
    Object.values(controls).forEach((c) => (c.disabled = !on));
    generateBtn.disabled = !on || !targetBitmap || !tiles.length;
  }

  function setSeg(view) {
    document.querySelectorAll(".seg").forEach((s) =>
      s.classList.toggle("is-active", s.dataset.view === view));
  }

  function showProgress(on) {
    progress.hidden = !on;
    if (!on) setProgress(0, "");
  }
  function setProgress(p, label) {
    progressBar.style.setProperty("--p", `${Math.round(p * 100)}%`);
    progressLabel.textContent = label;
  }

  function flashHint(msg) {
    stageMeta.textContent = msg;
  }

  const raf = () => new Promise((r) => requestAnimationFrame(() => r()));

  function download() {
    if (!mosaicCanvas) return;
    mosaicCanvas.toBlob((blob) => {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "mosaic.png";
      a.click();
      URL.revokeObjectURL(url);
    }, "image/png");
  }

  // ---- events ----
  $("targetBtn").addEventListener("click", () => targetInput.click());
  $("tilesBtn").addEventListener("click", () => tilesInput.click());
  $("folderBtn").addEventListener("click", () => folderInput.click());

  targetInput.addEventListener("change", (e) => { if (e.target.files[0]) loadTarget(e.target.files[0]); });
  tilesInput.addEventListener("change", (e) => addTiles(e.target.files));
  folderInput.addEventListener("change", (e) => addTiles(e.target.files));

  generateBtn.addEventListener("click", generate);
  downloadBtn.addEventListener("click", download);

  document.querySelectorAll(".seg").forEach((s) =>
    s.addEventListener("click", () => { activeView = s.dataset.view; setSeg(activeView); render(); }));

  // compare divider: drag with a mouse, pen or finger, or use the arrow keys
  let dragging = false;
  canvas.addEventListener("pointerdown", (e) => {
    if (activeView !== "compare" || !imageRect || e.button !== 0) return;
    dragging = true;
    canvas.setPointerCapture(e.pointerId);
    setComparePos(comparePosAt(e.clientX));
    e.preventDefault();
  });
  canvas.addEventListener("pointermove", (e) => {
    if (dragging && imageRect) setComparePos(comparePosAt(e.clientX));
  });
  const endDrag = () => { dragging = false; };
  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", endDrag);
  canvas.addEventListener("keydown", (e) => {
    if (activeView !== "compare" || !imageRect) return;
    const step = e.shiftKey ? 0.1 : 0.02;
    const keys = {
      ArrowLeft: comparePos - step, ArrowDown: comparePos - step,
      ArrowRight: comparePos + step, ArrowUp: comparePos + step,
      Home: 0, End: 1,
    };
    if (e.key in keys) { setComparePos(keys[e.key]); e.preventDefault(); }
  });

  // live range readouts
  const fmt = {
    cols: (v) => v, rows: (v) => v,
    cell: (v) => `${v}\u00A0px`, blend: (v) => `${v}%`, repeat: (v) => v,
  };
  for (const key of Object.keys(controls)) {
    const sync = () => (outs[key].innerHTML = fmt[key](controls[key].value));
    controls[key].addEventListener("input", sync);
    sync();
  }

  // drag & drop a target image onto the stage
  ["dragenter", "dragover"].forEach((t) =>
    canvasWrap.addEventListener(t, (e) => { e.preventDefault(); canvasWrap.classList.add("is-drop"); }));
  ["dragleave", "drop"].forEach((t) =>
    canvasWrap.addEventListener(t, (e) => { e.preventDefault(); canvasWrap.classList.remove("is-drop"); }));
  canvasWrap.addEventListener("drop", (e) => {
    const f = e.dataTransfer?.files?.[0];
    if (f && f.type.startsWith("image/")) loadTarget(f);
  });

  // re-render on resize
  let resizeRaf;
  window.addEventListener("resize", () => {
    cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(render);
  });

  // ---- PWA: install prompt + service worker ----
  let deferredPrompt = null;
  const installBtn = $("installBtn");
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredPrompt = e;
    installBtn.hidden = false;
  });
  installBtn.addEventListener("click", async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    installBtn.hidden = true;
  });
  window.addEventListener("appinstalled", () => { installBtn.hidden = true; });

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () =>
      navigator.serviceWorker.register("./sw.js").catch(() => {}));
  }

  // first paint
  render();
})();
