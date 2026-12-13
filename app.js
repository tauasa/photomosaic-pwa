/* Photomosaic — client-side mosaic generator.
   Everything runs in the browser; no uploads, no server. */
(() => {
  "use strict";

  // The release number is the ?v= on this script's own link in index.html,
  // which is bumped with sw.js's CACHE on every release.
  const APP_VERSION =
    (document.currentScript && new URL(document.currentScript.src).searchParams.get("v")) || "dev";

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
  const progressDialog = $("progressDialog");
  const progressTitle = $("progressTitle");
  const progressSub = $("progressSub");
  const progressBar = $("progressBar");
  const progressLabel = $("progressLabel");
  const progressCancel = $("progressCancel");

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
    const run = { cancelled: false };
    const before = tiles.length;
    openProgress("Loading photos", "", () => { run.cancelled = true; });
    await loadTiles(files, decodeTile, run);
    closeProgress();
    if (run.cancelled) {
      const added = tiles.length - before;
      flashHint(`Stopped. Added ${added} of ${files.length} photo${files.length === 1 ? "" : "s"}.`);
    }
  }

  /** Decode items into tiles a few at a time, with progress. Returns how many failed.
      Stops after the current few when run.cancelled is set; what loaded stays. */
  async function loadTiles(items, decode, run = null) {
    setProgress(0, `0/${items.length}`);
    let done = 0, failed = 0;
    const batch = 8; // decode a few at a time
    for (let i = 0; i < items.length && !run?.cancelled; i += batch) {
      const slice = items.slice(i, i + batch);
      const loaded = await Promise.all(slice.map(decode));
      for (const t of loaded) t ? tiles.push(t) : failed++;
      done += slice.length;
      setProgress(done / items.length, `${done}/${items.length}`);
    }
    tileCountEl.textContent = String(tiles.length);
    refresh();
    return failed;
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
  // Google Photos — the Picker API, on when index.html carries a client ID.
  // The token lives in memory only; picks download from Google straight to
  // this page at tile size, like the desktop app's 256 px copies.
  // ============================================================

  const GOOGLE_CLIENT_ID =
    document.querySelector('meta[name="google-client-id"]')?.content.trim() || "";
  const PICKER_API = "https://photospicker.googleapis.com/v1";
  const PICKER_SCOPE = "https://www.googleapis.com/auth/photospicker.mediaitems.readonly";
  const PICK_SIZE = 256;
  const googleBtn = $("googleBtn");
  let tokenClient = null;
  let accessToken = null, tokenExpires = 0;
  let googleRun = null;              // { cancelled } while a pick is in progress

  function initGoogle() {
    if (!GOOGLE_CLIENT_ID) return;
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.async = true;
    s.onload = () => {
      tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: GOOGLE_CLIENT_ID,
        scope: PICKER_SCOPE,
        callback: onGoogleToken,
        error_callback: () => flashHint("Google sign-in was closed before it finished."),
      });
      googleBtn.hidden = false;
    };
    // Offline, or Google unreachable: the button stays hidden.
    document.head.appendChild(s);
  }

  function onGoogleToken(resp) {
    if (resp.error || !resp.access_token) {
      flashHint("Google sign-in didn't complete, so no photos were added.");
      return;
    }
    accessToken = resp.access_token;
    tokenExpires = Date.now() + (Number(resp.expires_in || 3600) - 60) * 1000;
    // Usually allowed straight after the sign-in popup; if not, ask for one more click.
    startPicking(openPickerWindow());
  }

  function openPickerWindow() {
    return window.open("", "gphotos-picker", "popup,width=1000,height=760");
  }

  function onGoogleClick() {
    if (googleRun) return;
    if (!accessToken || Date.now() > tokenExpires) {
      tokenClient.requestAccessToken();
      return;
    }
    startPicking(openPickerWindow()); // opened inside the click, so it isn't blocked
  }

  async function startPicking(win) {
    if (!win) {
      flashHint("Signed in to Google. Click Add from Google Photos again to choose photos.");
      return;
    }
    const run = (googleRun = { cancelled: false });
    openProgress("Waiting for Google Photos",
      "Choose photos in the Google Photos window, then select Done.",
      () => { run.cancelled = true; }, true);
    let session = null;
    try {
      session = await pickerApi("POST", "/sessions", {});
      win.location.href = session.pickerUri + "/autoclose";
      const ready = await waitForPicks(session, run);
      if (!ready) {
        if (!run.cancelled) flashHint("Google Photos timed out before any photos were chosen.");
        else flashHint("Google Photos cancelled.");
        try { win.close(); } catch {}
        return;
      }
      const items = await listPicked(session.id);
      if (!items.length) { flashHint("No photos were chosen."); return; }
      openProgress("Adding photos from Google Photos", "", () => { run.cancelled = true; });
      const before = tiles.length;
      const failed = await loadTiles(items, decodeGoogleTile, run);
      if (run.cancelled) {
        flashHint(`Stopped. Added ${tiles.length - before} of ${items.length} Google photos.`);
      } else if (failed === items.length) {
        flashHint("Google Photos returned your picks, but the browser couldn't download them.");
      } else if (failed) {
        flashHint(`${failed} of ${items.length} Google photos couldn't be downloaded.`);
      } else {
        flashHint(`Added ${items.length} photo${items.length === 1 ? "" : "s"} from Google Photos.`);
      }
    } catch (e) {
      flashHint(e.message || "Google Photos didn't respond. Try again.");
      try { win.close(); } catch {}
    } finally {
      if (session) pickerApi("DELETE", `/sessions/${encodeURIComponent(session.id)}`).catch(() => {});
      googleRun = null;
      closeProgress();
    }
  }

  async function pickerApi(method, path, body) {
    const res = await fetch(PICKER_API + path, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) {
      accessToken = null;
      throw new Error("Your Google sign-in expired. Click Add from Google Photos to sign in again.");
    }
    if (!res.ok) throw new Error(`Google Photos answered ${res.status}. Try again.`);
    return method === "DELETE" ? null : res.json();
  }

  /** Poll the session until the user selects Done. Null on cancel or timeout. */
  async function waitForPicks(session, run) {
    const started = Date.now();
    let s = session;
    while (!run.cancelled) {
      if (s.mediaItemsSet) return s;
      const poll = Math.max(1000, durationMs(s.pollingConfig?.pollInterval, 5000));
      const timeout = durationMs(s.pollingConfig?.timeoutIn, 0);
      if (timeout && Date.now() - started > timeout) return null;
      await sleep(poll);
      if (run.cancelled) return null;
      s = await pickerApi("GET", `/sessions/${encodeURIComponent(session.id)}`);
    }
    return null;
  }

  async function listPicked(sessionId) {
    const items = [];
    let pageToken = "";
    do {
      const q = `?sessionId=${encodeURIComponent(sessionId)}&pageSize=100` +
        (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");
      const page = await pickerApi("GET", "/mediaItems" + q);
      for (const m of page.mediaItems || []) {
        if (m.type === "PHOTO" && m.mediaFile?.baseUrl) items.push(m);
      }
      pageToken = page.nextPageToken || "";
    } while (pageToken);
    return items;
  }

  async function decodeGoogleTile(item) {
    try {
      const res = await fetch(`${item.mediaFile.baseUrl}=w${PICK_SIZE}-h${PICK_SIZE}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) return null;
      const bitmap = await createImageBitmap(await res.blob());
      return { id: item.mediaFile.filename || item.id, bitmap, rgb: averageColor(bitmap), uses: 0 };
    } catch {
      return null;
    }
  }

  /** "3.5s" → 3500. */
  function durationMs(text, fallback) {
    const m = /^([\d.]+)s$/.exec(text || "");
    return m ? Math.round(parseFloat(m[1]) * 1000) : fallback;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

    const run = { cancelled: false };
    openProgress("Generating mosaic", `${cols} × ${rows} cells from ${tiles.length} tiles`,
      () => { run.cancelled = true; });
    setProgress(0, "0%");
    for (let ry = 0; ry < rows && !run.cancelled; ry++) {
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
    closeProgress();

    if (run.cancelled) {          // keep whatever mosaic was there before
      generatingSource = null;
      release(source);
      busy = false;
      setControlsEnabled(true);
      refresh();
      render();
      flashHint("Mosaic cancelled.");
      return;
    }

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

  // The progress dialog: modal, with a Cancel button (Esc cancels too). It opens only
  // if the work is still going after a moment, so quick jobs don't flash it.
  let onProgressCancel = null;
  let progressTimer = 0;

  function openProgress(title, sub, onCancel, indeterminate = false) {
    progressTitle.textContent = title;
    progressSub.textContent = sub;
    onProgressCancel = onCancel;
    progressCancel.disabled = false;
    progressCancel.textContent = "Cancel";
    progressBar.classList.toggle("is-indeterminate", indeterminate);
    if (indeterminate) { progressBar.style.setProperty("--p", "0%"); progressLabel.textContent = ""; }
    if (!progressDialog.open && !progressTimer) {
      progressTimer = setTimeout(() => {
        progressTimer = 0;
        if (onProgressCancel && !progressDialog.open) progressDialog.showModal();
      }, 250);
    }
  }

  function closeProgress() {
    clearTimeout(progressTimer);
    progressTimer = 0;
    onProgressCancel = null;
    if (progressDialog.open) progressDialog.close();
  }

  function setProgress(p, label) {
    progressBar.classList.remove("is-indeterminate");
    const pct = Math.round(p * 100);
    progressBar.style.setProperty("--p", `${pct}%`);
    progressBar.setAttribute("aria-valuenow", String(pct));
    progressLabel.textContent = label;
  }

  function cancelProgress() {
    if (!onProgressCancel) return;
    onProgressCancel();
    progressCancel.disabled = true;
    progressCancel.textContent = "Cancelling…";
  }

  progressCancel.addEventListener("click", cancelProgress);
  progressDialog.addEventListener("cancel", (e) => {   // Esc
    e.preventDefault();
    cancelProgress();
  });

  // ---- about dialog (opened from the copyright notice) ----
  const aboutDialog = $("aboutDialog");
  $("aboutVersion").textContent = APP_VERSION;
  $("aboutBtn").addEventListener("click", () => aboutDialog.showModal());
  aboutDialog.addEventListener("click", (e) => {   // click on the backdrop closes it
    const r = aboutDialog.getBoundingClientRect();
    const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    if (!inside) aboutDialog.close();
  });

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
  googleBtn.addEventListener("click", onGoogleClick);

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
  initGoogle();
  render();
})();
