'use strict';
/* PDFページ — minimal PDF page editor. All processing is local. */

const { PDFDocument, degrees } = PDFLib;
pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';

const A4 = { width: 595.28, height: 841.89 };

let pages = [];           // { id, bytes:Uint8Array, rotation:0|90|180|270, thumb:string|null }
let selectedId = null;
let multiMode = false;
let checked = new Set();
let lastTapId = null, lastTapTime = 0;
let uid = 1;

/* ---------- IndexedDB autosave (single work-in-progress) ---------- */
function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('pdf-pages', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbSet(key, value) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(value, key);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}
async function idbGet(key) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const req = db.transaction('kv', 'readonly').objectStore('kv').get(key);
    req.onsuccess = () => { db.close(); resolve(req.result); };
    req.onerror = () => { db.close(); reject(req.error); };
  });
}
let saveTimer = null;
function autosave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const data = pages.map(p => ({ bytes: p.bytes, rotation: p.rotation }));
    idbSet('wip', data).catch(() => {});
  }, 300);
}

/* ---------- Page constructors ---------- */
async function splitPdf(arrayBuffer) {
  const src = await PDFDocument.load(arrayBuffer.slice(0));
  const out = [];
  for (let i = 0; i < src.getPageCount(); i++) {
    const doc = await PDFDocument.create();
    const [copied] = await doc.copyPages(src, [i]);
    doc.addPage(copied);
    out.push({ id: uid++, bytes: await doc.save(), rotation: 0, thumb: null });
  }
  return out;
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { resolve({ img, url }); };
    img.onerror = (e) => { URL.revokeObjectURL(url); reject(e); };
    img.src = url;
  });
}

async function pageFromImage(file) {
  const { img, url } = await loadImage(file);
  const w = img.naturalWidth, h = img.naturalHeight;
  URL.revokeObjectURL(url);
  const scale = Math.min(1, 1000 / Math.max(w, h));
  const pw = Math.max(1, Math.round(w * scale)), ph = Math.max(1, Math.round(h * scale));
  const bytes = new Uint8Array(await file.arrayBuffer());
  const doc = await PDFDocument.create();
  const embedded = file.type === 'image/png' ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
  const page = doc.addPage([pw, ph]);
  page.drawImage(embedded, { x: 0, y: 0, width: pw, height: ph });
  return { id: uid++, bytes: await doc.save(), rotation: 0, thumb: null };
}

async function blankPage(afterIndex) {
  let size = A4;
  if (afterIndex >= 0 && pages[afterIndex]) {
    const prev = await PDFDocument.load(pages[afterIndex].bytes.slice(0));
    const s = prev.getPage(0).getSize();
    size = { width: s.width, height: s.height };
  }
  const doc = await PDFDocument.create();
  doc.addPage([size.width, size.height]);
  return { id: uid++, bytes: await doc.save(), rotation: 0, thumb: null };
}

/* ---------- Thumbnails (pdf.js, low scale, cached) ---------- */
async function makeThumb(page) {
  if (page.thumb) return page.thumb;
  const task = pdfjsLib.getDocument({ data: page.bytes.slice(0) });
  const pdf = await task.promise;
  const pg = await pdf.getPage(1);
  const base = pg.getViewport({ scale: 1, rotation: page.rotation });
  const scale = 320 / base.width;
  const viewport = pg.getViewport({ scale, rotation: page.rotation });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  await pg.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
  page.thumb = canvas.toDataURL('image/jpeg', 0.72);
  await pdf.destroy();
  return page.thumb;
}

/* ---------- Rendering ---------- */
const $ = (id) => document.getElementById(id);
const grid = $('grid');

function selectedIndex() { return pages.findIndex(p => p.id === selectedId); }

function showMain() {
  $('start').hidden = pages.length > 0;
  $('main').hidden = pages.length === 0;
}

function render() {
  showMain();
  grid.innerHTML = '';
  pages.forEach((p, i) => {
    const tile = document.createElement('div');
    tile.className = 'tile' + (p.id === selectedId && !multiMode ? ' selected' : '') + (multiMode && checked.has(p.id) ? ' checked' : '');
    tile.dataset.id = String(p.id);
    tile.dataset.index = String(i);
    const img = document.createElement('img');
    img.alt = '';
    if (p.thumb) img.src = p.thumb;
    const num = document.createElement('span');
    num.className = 'num';
    num.textContent = String(i + 1);
    tile.appendChild(img);
    tile.appendChild(num);
    if (multiMode) {
      const chk = document.createElement('span');
      chk.className = 'check';
      tile.appendChild(chk);
    }
    attachTileGestures(tile);
    grid.appendChild(tile);
    if (!p.thumb) {
      makeThumb(p).then(() => {
        if (pages.includes(p)) img.src = p.thumb;
      }).catch(() => {});
    }
  });
  // trailing "+" tile = add at end
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'tileAdd';
  add.setAttribute('aria-label', '追加');
  add.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2" stroke-linecap="round" fill="none"/></svg>';
  add.addEventListener('click', () => { selectedId = null; updateToolbar(); openAddSheet(); });
  grid.appendChild(add);
  updateToolbar();
}

function updateToolbar() {
  const bar = $('toolbar');
  if (multiMode) {
    bar.hidden = pages.length === 0;
    $('addSheet').hidden = true;
    $('btnPreview').style.display = 'none';
    $('btnDuplicate').style.display = 'none';
    $('btnAdd').style.display = 'none';
    $('btnSelectAll').style.display = '';
    $('btnInvert').style.display = '';
    $('btnMulti').classList.add('active');
    $('btnDelete').classList.toggle('dim', checked.size === 0);
    $('btnRotate').classList.toggle('dim', checked.size === 0);
    $('btnSelectAll').classList.toggle('dim', pages.length > 0 && checked.size === pages.length);
    return;
  }
  $('btnPreview').style.display = '';
  $('btnDuplicate').style.display = '';
  $('btnAdd').style.display = '';
  $('btnSelectAll').style.display = 'none';
  $('btnInvert').style.display = 'none';
  $('btnMulti').classList.remove('active');
  $('btnDelete').classList.remove('dim');
  $('btnRotate').classList.remove('dim');
  bar.hidden = selectedIndex() < 0;
  if (selectedIndex() < 0) $('addSheet').hidden = true;
}

/* ---------- Selection + long-press drag reorder (Pointer Events) ---------- */
function attachTileGestures(tile) {
  let pressTimer = null, dragging = false, startX = 0, startY = 0, moved = false;
  let lastX = 0, lastY = 0, scrollTimer = null;

  function stopAutoScroll() { if (scrollTimer) { clearInterval(scrollTimer); scrollTimer = null; } }
  function startAutoScroll() {
    stopAutoScroll();
    scrollTimer = setInterval(() => {
      const wrap = $('gridWrap');
      const r = wrap.getBoundingClientRect();
      const M = 64, S = 18;
      if (lastY < r.top + M) wrap.scrollTop -= S;
      else if (lastY > r.bottom - M) wrap.scrollTop += S;
    }, 16);
  }

  // Once a drag has started (long-press, finger still), block the browser
  // from taking the gesture over as a scroll. Without this, iOS Safari
  // fires pointercancel and the drag dies.
  tile.addEventListener('touchmove', (e) => { if (dragging) e.preventDefault(); }, { passive: false });

  tile.addEventListener('pointerdown', (e) => {
    if (multiMode) { moved = false; dragging = false; return; }
    startX = lastX = e.clientX; startY = lastY = e.clientY; moved = false; dragging = false;
    pressTimer = setTimeout(() => {
      dragging = true;
      tile.classList.add('dragging');
      tile.style.width = tile.offsetWidth + 'px';
      try { tile.setPointerCapture(e.pointerId); } catch (_) {}
      $('gridWrap').style.overflowY = 'hidden';
      if (navigator.vibrate) navigator.vibrate(10);
      startAutoScroll();
    }, 350);
  });

  tile.addEventListener('pointermove', (e) => {
    lastX = e.clientX; lastY = e.clientY;
    if (!dragging) {
      if (Math.abs(e.clientX - startX) + Math.abs(e.clientY - startY) > 10) {
        moved = true;
        if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
      }
      return;
    }
    e.preventDefault();
    // Find the drop target from pointer geometry. elementFromPoint cannot
    // be used: the dragged tile follows the pointer, so it would always
    // report itself as the tile under the pointer.
    const tiles = Array.from(grid.querySelectorAll('.tile'));
    let target = null, best = Infinity;
    for (const t of tiles) {
      if (t === tile) continue;
      const r = t.getBoundingClientRect();
      const dx = Math.max(Math.abs(e.clientX - (r.left + r.width / 2)) - r.width / 2, 0);
      const dy = Math.max(Math.abs(e.clientY - (r.top + r.height / 2)) - r.height / 2, 0);
      const d = Math.hypot(dx, dy);
      if (d < best) { best = d; target = t; }
    }
    if (target && best <= 28) {
      const from = pages.findIndex(p => p.id === Number(tile.dataset.id));
      const to = Number(target.dataset.index);
      if (from >= 0 && to >= 0 && from !== to) {
        const before = tile.getBoundingClientRect();
        const [item] = pages.splice(from, 1);
        pages.splice(to, 0, item);
        selectedId = item.id;
        const ordered = tiles.sort((a, b) =>
          pages.findIndex(p => p.id === Number(a.dataset.id)) - pages.findIndex(p => p.id === Number(b.dataset.id)));
        ordered.forEach((t, idx) => {
          grid.insertBefore(t, grid.querySelector('.tileAdd'));
          t.dataset.index = String(idx);
          const n = t.querySelector('.num'); if (n) n.textContent = String(idx + 1);
        });
        // The dragged tile's layout slot just moved; shift the drag origin
        // by the same amount so the tile does not jump away from the finger.
        const after = tile.getBoundingClientRect();
        startX += after.left - before.left;
        startY += after.top - before.top;
      }
    }
    tile.style.transform = 'translate(' + (e.clientX - startX) + 'px,' + (e.clientY - startY) + 'px) scale(1.04)';
  });

  function end(e) {
    if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
    stopAutoScroll();
    if (dragging) {
      dragging = false;
      tile.classList.remove('dragging');
      tile.style.transform = '';
      tile.style.width = '';
      $('gridWrap').style.overflowY = '';
      autosave();
      render();
      return;
    }
    if (!moved && e.type === 'pointerup') {
      const id = Number(tile.dataset.id);
      const now = Date.now();
      const isDouble = (lastTapId === id && now - lastTapTime < 350);
      lastTapId = isDouble ? null : id;
      lastTapTime = isDouble ? 0 : now;
      if (multiMode) {
        if (checked.has(id)) checked.delete(id); else checked.add(id);
        render();
      } else {
        selectedId = (selectedId === id) ? null : id;
        render();
      }
      if (isDouble) {
        const idx = pages.findIndex((p) => p.id === id);
        if (idx >= 0) openPreview(idx);
      }
    }
  }
  tile.addEventListener('pointerup', end);
  tile.addEventListener('pointercancel', end);
  tile.addEventListener('contextmenu', (e) => e.preventDefault());
}

/* Bulk image import keeps the picker's delivery order exactly as-is
   (on iOS the Photos picker delivers files in selection order).
   No sorting is applied; conversion runs strictly one file at a time
   so completion order can never shuffle the pages. */
async function pagesFromImages(fileList, onProgress) {
  const files = Array.from(fileList);
  const out = [];
  for (let i = 0; i < files.length; i++) {
    out.push(await pageFromImage(files[i]));
    if (onProgress) onProgress(i + 1, files.length);
  }
  return out;
}

/* ---------- Import progress ---------- */
let importing = false;
function showBusy(total) {
  $('busy').hidden = false;
  $('busyCount').textContent = total > 1 ? '0 / ' + total : '';
}
function updateBusy(done, total) {
  if (total > 1) $('busyCount').textContent = done + ' / ' + total;
}
function hideBusy() { $('busy').hidden = true; }

/* ---------- Insert helper ---------- */
function insertAt(newPages) {
  const idx = selectedIndex();
  const at = idx >= 0 ? idx + 1 : pages.length;
  pages.splice(at, 0, ...newPages);
  if (newPages.length) selectedId = newPages[0].id;
  autosave();
  render();
  return at;
}

/* ---------- Start screen ---------- */
$('btnOpenPdf').addEventListener('click', () => $('filePdf').click());
$('btnImages').addEventListener('click', () => $('fileImages').click());

$('filePdf').addEventListener('change', async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f || importing) return;
  importing = true; showBusy(0);
  try {
    pages = await splitPdf(await f.arrayBuffer());
    selectedId = null; multiMode = false; checked.clear();
    autosave(); render();
  } catch (_) { toast('開けませんでした'); }
  finally { importing = false; hideBusy(); }
});
$('fileImages').addEventListener('change', async (e) => {
  // Copy the FileList BEFORE clearing the input: e.target.files is a live
  // list, and setting value='' empties it in place.
  const files = Array.from(e.target.files); e.target.value = '';
  if (!files.length || importing) return;
  importing = true; showBusy(files.length);
  try {
    pages = await pagesFromImages(files, updateBusy);
    selectedId = null; multiMode = false; checked.clear();
    autosave(); render();
  } catch (_) { toast('追加できませんでした'); }
  finally { importing = false; hideBusy(); }
});

/* ---------- Top bar ---------- */
$('btnClose').addEventListener('click', () => {
  pages = []; selectedId = null; multiMode = false; checked.clear();
  hideShareReady();
  autosave(); render();
});

/* ---------- Share / export ---------- */
async function buildPdfBytes() {
  const out = await PDFDocument.create();
  for (const p of pages) {
    const src = await PDFDocument.load(p.bytes.slice(0));
    const [copied] = await out.copyPages(src, [0]);
    const existing = copied.getRotation().angle;
    copied.setRotation(degrees((existing + p.rotation) % 360));
    out.addPage(copied);
  }
  return out.save();
}

async function buildCompressedPdfBytes(onProgress) {
  const out = await PDFDocument.create();
  for (let i = 0; i < pages.length; i++) {
    const { canvas, dims } = await renderPageToCanvas(pages[i], 1600, 1600);
    const blob = await canvasToBlob(canvas, 'image/jpeg', 0.75);
    const jpg = await out.embedJpg(await blob.arrayBuffer());
    const pg = out.addPage([dims.w, dims.h]);
    pg.drawImage(jpg, { x: 0, y: 0, width: dims.w, height: dims.h });
    if (onProgress) onProgress(i + 1, pages.length);
  }
  return out.save();
}

async function buildImageFiles(onProgress, baseName) {
  const files = [];
  for (let i = 0; i < pages.length; i++) {
    const { canvas } = await renderPageToCanvas(pages[i], 2400, 2400);
    const blob = await canvasToBlob(canvas, 'image/jpeg', 0.92);
    const name = (baseName ? baseName + '-' : 'page-') + (i + 1) + '.jpg';
    files.push(new File([blob], name, { type: 'image/jpeg' }));
    if (onProgress) onProgress(i + 1, pages.length);
  }
  return files;
}

/* Export file name: one editable base name for every format. */
function sanitizeBaseName(raw) {
  let s = String(raw || '').trim()
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\.(pdf|zip|jpe?g|png)$/i, '')
    .replace(/[. ]+$/g, '')
    .trim();
  return s || 'document';
}
function getExportBase() {
  const base = sanitizeBaseName($('exportName').value);
  $('exportName').value = base;
  try { localStorage.setItem('pdf-pages-name', base); } catch (_) {}
  return base;
}
try { $('exportName').value = localStorage.getItem('pdf-pages-name') || 'document'; } catch (_) {}
$('exportName').addEventListener('focus', () => {
  setTimeout(() => { try { $('exportName').select(); } catch (_) {} }, 0);
});

/* Minimal store-only ZIP writer (JPEG files are already compressed,
   so storing them uncompressed loses nothing and needs no library). */
const crcTable = (() => {
  const t = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
async function buildZipFile(imageFiles, zipName) {
  const DOS_DATE = ((2024 - 1980) << 9) | (1 << 5) | 1; // 2024-01-01
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const f of imageFiles) {
    const data = new Uint8Array(await f.arrayBuffer());
    const nameBytes = enc.encode(f.name);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint16(8, 0, true);
    local.setUint16(10, 0, true);
    local.setUint16(12, DOS_DATE, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true);
    parts.push(new Uint8Array(local.buffer), nameBytes, data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint16(10, 0, true);
    cen.setUint16(12, 0, true);
    cen.setUint16(14, DOS_DATE, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, data.length, true);
    cen.setUint32(24, data.length, true);
    cen.setUint16(28, nameBytes.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralSize = central.reduce((s, p) => s + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, imageFiles.length, true);
  end.setUint16(10, imageFiles.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const blob = new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
  return new File([blob], zipName || 'pages.zip', { type: 'application/zip' });
}

function downloadFile(file) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url; a.download = file.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
let pendingShareFiles = null;
function showShareReady(files, label) {
  pendingShareFiles = files;
  $('shareReadyLabel').textContent = label || '共有する';
  $('shareReady').hidden = false;
}
function hideShareReady() {
  pendingShareFiles = null;
  $('shareReady').hidden = true;
}
$('btnShareReady').addEventListener('click', async () => {
  const files = pendingShareFiles;
  hideShareReady();
  if (!files) return;
  // Called directly from this tap, so the share sheet has a fresh user gesture.
  try { await navigator.share({ files }); }
  catch (e) {
    if (e && e.name === 'AbortError') return;
    files.forEach(downloadFile);
  }
});
$('btnShareReadyClose').addEventListener('click', hideShareReady);

async function shareFiles(files, label) {
  if (navigator.canShare && navigator.canShare({ files })) {
    try { await navigator.share({ files }); return; }
    catch (e) {
      if (e && e.name === 'AbortError') return; // user cancelled the sheet
      // iOS only allows the share sheet right after a tap. A long build
      // (compression / image export) uses up that window, so the call is
      // rejected: fall back to a labelled button the user taps to share.
      showShareReady(files, label);
      return;
    }
  }
  files.forEach(downloadFile);
}

function closeShareSheet() { $('shareSheet').hidden = true; }
$('btnShare').addEventListener('click', () => {
  if (!pages.length) return;
  $('shareSheet').hidden = !$('shareSheet').hidden;
});
document.addEventListener('pointerdown', (e) => {
  if (!$('shareSheet').hidden && !e.target.closest('#shareSheet') && !e.target.closest('#btnShare')) closeShareSheet();
});

$('sharePdf').addEventListener('click', async () => {
  closeShareSheet();
  try {
    const bytes = await buildPdfBytes();
    await shareFiles([new File([bytes], getExportBase() + '.pdf', { type: 'application/pdf' })], 'PDFを共有');
  } catch (_) { toast('保存できませんでした'); }
});
$('sharePdfSmall').addEventListener('click', async () => {
  closeShareSheet();
  if (importing) return;
  importing = true; showBusy(pages.length);
  try {
    const base = getExportBase();
    const small = await buildCompressedPdfBytes(updateBusy);
    const normal = await buildPdfBytes();
    if (small.length >= normal.length) {
      toast('小さくなりませんでした');
      await shareFiles([new File([normal], base + '.pdf', { type: 'application/pdf' })], 'PDFを共有');
    } else {
      await shareFiles([new File([small], base + '.pdf', { type: 'application/pdf' })], '圧縮PDFを共有');
    }
  } catch (_) { toast('保存できませんでした'); }
  finally { importing = false; hideBusy(); }
});
$('shareImages').addEventListener('click', async () => {
  closeShareSheet();
  if (importing) return;
  importing = true; showBusy(pages.length);
  try {
    const files = await buildImageFiles(updateBusy, getExportBase());
    await shareFiles(files, '画像を共有');
  } catch (_) { toast('保存できませんでした'); }
  finally { importing = false; hideBusy(); }
});
$('shareZip').addEventListener('click', async () => {
  closeShareSheet();
  if (importing) return;
  importing = true; showBusy(pages.length);
  try {
    const base = getExportBase();
    const images = await buildImageFiles(updateBusy, base);
    const zip = await buildZipFile(images, base + '.zip');
    await shareFiles([zip], 'ZIPを共有');
  } catch (_) { toast('保存できませんでした'); }
  finally { importing = false; hideBusy(); }
});

/* ---------- Bottom toolbar ---------- */
let undoInfo = null, undoTimer = null;
function showUndo(items) {
  undoInfo = { items };
  $('btnUndo').hidden = false;
  clearTimeout(undoTimer);
  undoTimer = setTimeout(() => { $('btnUndo').hidden = true; undoInfo = null; }, 5000);
}
$('btnUndo').addEventListener('click', () => {
  if (!undoInfo) return;
  const items = undoInfo.items.slice().sort((a, b) => a.index - b.index);
  for (const it of items) pages.splice(Math.min(it.index, pages.length), 0, it.page);
  selectedId = items.length ? items[0].page.id : null;
  undoInfo = null;
  $('btnUndo').hidden = true;
  autosave(); render();
});

$('btnDelete').addEventListener('click', () => {
  if (multiMode) {
    if (!checked.size) return;
    const items = [];
    pages = pages.filter((p, i) => {
      if (checked.has(p.id)) { items.push({ page: p, index: i }); return false; }
      return true;
    });
    checked.clear();
    multiMode = false;
    selectedId = null;
    autosave(); render();
    showUndo(items);
    return;
  }
  const idx = selectedIndex();
  if (idx < 0) return;
  const [removed] = pages.splice(idx, 1);
  selectedId = null;
  autosave(); render();
  showUndo([{ page: removed, index: idx }]);
});

$('btnDuplicate').addEventListener('click', () => {
  const idx = selectedIndex();
  if (idx < 0) return;
  const src = pages[idx];
  const copy = { id: uid++, bytes: src.bytes, rotation: src.rotation, thumb: src.thumb };
  pages.splice(idx + 1, 0, copy);
  selectedId = copy.id;
  autosave(); render();
});

$('btnRotate').addEventListener('click', () => {
  if (multiMode) {
    if (!checked.size) return;
    pages.forEach((p) => {
      if (checked.has(p.id)) { p.rotation = (p.rotation + 90) % 360; p.thumb = null; }
    });
    autosave(); render();
    return;
  }
  const idx = selectedIndex();
  if (idx < 0) return;
  const p = pages[idx];
  p.rotation = (p.rotation + 90) % 360;
  p.thumb = null;
  autosave(); render();
});

$('btnMulti').addEventListener('click', () => {
  multiMode = !multiMode;
  checked.clear();
  if (multiMode && selectedId !== null) checked.add(selectedId);
  render();
});

$('btnSelectAll').addEventListener('click', () => {
  if (!multiMode) return;
  pages.forEach((p) => checked.add(p.id));
  render();
});
$('btnInvert').addEventListener('click', () => {
  if (!multiMode) return;
  const next = new Set();
  pages.forEach((p) => { if (!checked.has(p.id)) next.add(p.id); });
  checked = next;
  render();
});

/* ---------- Preview (continuous scroll, vertical or horizontal) ---------- */
let previewIndex = -1;
let previewDir = 'v';
let previewZoom = 1;
try {
  previewDir = localStorage.getItem('pdf-pages-dir') === 'h' ? 'h' : 'v';
  const z = parseFloat(localStorage.getItem('pdf-pages-zoom'));
  if (z >= 0.4 && z <= 1.6) previewZoom = z;
} catch (_) {}

function applyZoom() {
  $('previewStrip').style.setProperty('--pvz', String(previewZoom));
  $('btnZoomReset').textContent = Math.round(previewZoom * 100) + '%';
}
function applyZoomValue(z) {
  previewZoom = Math.min(1.6, Math.max(0.4, Math.round(z * 1000) / 1000));
  applyZoom();
}
function commitZoom() {
  previewZoom = Math.round(previewZoom * 100) / 100;
  try { localStorage.setItem('pdf-pages-zoom', String(previewZoom)); } catch (_) {}
  applyZoom();
  const cur = Math.max(0, previewIndex);
  requestAnimationFrame(() => scrollToPreviewPage(cur, false));
}
function setZoom(z) { applyZoomValue(z); commitZoom(); }
$('btnZoomIn').addEventListener('click', (e) => { e.stopPropagation(); setZoom(previewZoom + 0.15); });
$('btnZoomOut').addEventListener('click', (e) => { e.stopPropagation(); setZoom(previewZoom - 0.15); });
$('btnZoomReset').addEventListener('click', (e) => { e.stopPropagation(); setZoom(1); });

async function renderPageToCanvas(p, maxW, maxH) {
  const task = pdfjsLib.getDocument({ data: p.bytes.slice(0) });
  const pdf = await task.promise;
  const pg = await pdf.getPage(1);
  const base = pg.getViewport({ scale: 1, rotation: p.rotation });
  const scale = Math.min(maxW / base.width, maxH / base.height);
  const viewport = pg.getViewport({ scale, rotation: p.rotation });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await pg.render({ canvasContext: ctx, viewport }).promise;
  const dims = { w: base.width, h: base.height };
  await pdf.destroy();
  return { canvas, dims };
}
async function pageImageURL(p, maxW, maxH) {
  const { canvas } = await renderPageToCanvas(p, maxW, maxH);
  return canvas.toDataURL('image/jpeg', 0.85);
}
function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

let pvObserver = null;
function buildPreview() {
  const strip = $('previewStrip');
  applyZoom();
  strip.className = previewDir === 'h' ? 'dir-h' : 'dir-v';
  $('preview').classList.toggle('hMode', previewDir === 'h');
  strip.innerHTML = '';
  if (pvObserver) pvObserver.disconnect();
  pvObserver = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      const item = en.target;
      if (item.dataset.done) continue;
      item.dataset.done = '1';
      const pg = pages[Number(item.dataset.index)];
      const img = item.querySelector('img');
      if (pg && img) pageImageURL(pg, 2000, 2600).then((url) => { img.src = url; }).catch((e) => console.error(e));
    }
  }, { root: strip, rootMargin: '60% 60% 60% 60%' });
  pages.forEach((pg, i) => {
    const item = document.createElement('div');
    item.className = 'pvItem';
    item.dataset.index = String(i);
    const img = document.createElement('img');
    img.alt = '';
    img.draggable = false;
    if (pg.thumb) img.src = pg.thumb;
    item.appendChild(img);
    strip.appendChild(item);
    pvObserver.observe(item);
    if (!pg.thumb) makeThumb(pg).then(() => { if (!item.dataset.done && pg.thumb) img.src = pg.thumb; }).catch(() => {});
  });
}

function scrollToPreviewPage(i, smooth) {
  const strip = $('previewStrip');
  const item = strip.children[i];
  if (!item) return;
  if (previewDir === 'h') {
    strip.scrollTo({ left: item.offsetLeft - strip.offsetLeft - (strip.clientWidth - item.offsetWidth) / 2, behavior: smooth ? 'smooth' : 'auto' });
  } else {
    strip.scrollTo({ top: item.offsetTop - strip.offsetTop - (strip.clientHeight - item.offsetHeight) / 2, behavior: smooth ? 'smooth' : 'auto' });
  }
  previewIndex = i;
  $('previewNum').textContent = (i + 1) + ' / ' + pages.length;
}

function updatePreviewNum() {
  const strip = $('previewStrip');
  if (!strip.children.length) return;
  const cx = strip.scrollLeft + strip.clientWidth / 2;
  const cy = strip.scrollTop + strip.clientHeight / 2;
  let best = -1, bestD = Infinity;
  Array.from(strip.children).forEach((item, i) => {
    const ix = item.offsetLeft - strip.offsetLeft + item.offsetWidth / 2;
    const iy = item.offsetTop - strip.offsetTop + item.offsetHeight / 2;
    const d = previewDir === 'h' ? Math.abs(ix - cx) : Math.abs(iy - cy);
    if (d < bestD) { bestD = d; best = i; }
  });
  if (best >= 0 && best !== previewIndex) {
    previewIndex = best;
    $('previewNum').textContent = (best + 1) + ' / ' + pages.length;
  }
}
let pvScrollRaf = false;
$('previewStrip').addEventListener('scroll', () => {
  if (pvScrollRaf) return;
  pvScrollRaf = true;
  requestAnimationFrame(() => { pvScrollRaf = false; updatePreviewNum(); });
}, { passive: true });

function openPreview(i) {
  buildPreview();
  $('preview').hidden = false;
  previewIndex = i;
  $('previewNum').textContent = (i + 1) + ' / ' + pages.length;
  requestAnimationFrame(() => scrollToPreviewPage(i, false));
}
function closePreview() { $('preview').hidden = true; }
$('btnPreview').addEventListener('click', () => {
  const i = selectedIndex();
  if (i >= 0) openPreview(i);
});
$('btnDir').addEventListener('click', (e) => {
  e.stopPropagation();
  previewDir = previewDir === 'h' ? 'v' : 'h';
  try { localStorage.setItem('pdf-pages-dir', previewDir); } catch (_) {}
  const cur = Math.max(0, previewIndex);
  buildPreview();
  requestAnimationFrame(() => scrollToPreviewPage(cur, false));
});
/* Pinch zoom: pointer-based (standards) + gesture events (iPad Safari) */
const pvPointers = new Map();
let pinchStart = null;
let gestureZoomBase = null;
const stripEl = $('previewStrip');
stripEl.addEventListener('pointerdown', (e) => {
  pvPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pvPointers.size === 2 && gestureZoomBase === null) {
    const pts = Array.from(pvPointers.values());
    pinchStart = { dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y), zoom: previewZoom };
  }
});
stripEl.addEventListener('pointermove', (e) => {
  if (!pvPointers.has(e.pointerId)) return;
  pvPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pinchStart && pvPointers.size === 2 && gestureZoomBase === null) {
    const pts = Array.from(pvPointers.values());
    const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    if (pinchStart.dist > 0) applyZoomValue(pinchStart.zoom * d / pinchStart.dist);
  }
});
function pvPointerEnd(e) {
  pvPointers.delete(e.pointerId);
  if (pinchStart && pvPointers.size < 2) { pinchStart = null; commitZoom(); }
}
stripEl.addEventListener('pointerup', pvPointerEnd);
stripEl.addEventListener('pointercancel', pvPointerEnd);
stripEl.addEventListener('gesturestart', (e) => { e.preventDefault(); gestureZoomBase = previewZoom; pinchStart = null; });
stripEl.addEventListener('gesturechange', (e) => { e.preventDefault(); if (gestureZoomBase !== null) applyZoomValue(gestureZoomBase * e.scale); });
stripEl.addEventListener('gestureend', () => { if (gestureZoomBase !== null) { gestureZoomBase = null; commitZoom(); } });

let pvDownX = null, pvDownY = null, pvDownT = 0;
$('preview').addEventListener('pointerdown', (e) => { pvDownX = e.clientX; pvDownY = e.clientY; pvDownT = Date.now(); });
$('preview').addEventListener('pointerup', (e) => {
  if (pvDownX === null) return;
  const dx = Math.abs(e.clientX - pvDownX), dy = Math.abs(e.clientY - pvDownY);
  const dt = Date.now() - pvDownT;
  pvDownX = pvDownY = null;
  if (e.target.closest('#btnDir, #zoomBar')) return;
  if (dx <= 10 && dy <= 10 && dt < 400) closePreview();
});

/* ---------- Add sheet ---------- */
function openAddSheet() { $('addSheet').hidden = false; }
function closeAddSheet() { $('addSheet').hidden = true; }
$('btnAdd').addEventListener('click', () => {
  $('addSheet').hidden = !$('addSheet').hidden;
});
document.addEventListener('pointerdown', (e) => {
  if (!$('addSheet').hidden && !e.target.closest('#addSheet') && !e.target.closest('#btnAdd') && !e.target.closest('.tileAdd')) closeAddSheet();
});

$('addBlank').addEventListener('click', async () => {
  closeAddSheet();
  const idx = selectedIndex();
  const page = await blankPage(idx);
  insertAt([page]);
});
$('addImage').addEventListener('click', () => { closeAddSheet(); $('fileImageAdd').click(); });
$('addPdf').addEventListener('click', () => { closeAddSheet(); $('filePdfAdd').click(); });

$('fileImageAdd').addEventListener('change', async (e) => {
  const files = Array.from(e.target.files); e.target.value = '';
  if (!files.length || importing) return;
  importing = true; showBusy(files.length);
  try {
    insertAt(await pagesFromImages(files, updateBusy));
  } catch (_) { toast('追加できませんでした'); }
  finally { importing = false; hideBusy(); }
});
$('filePdfAdd').addEventListener('change', async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f || importing) return;
  importing = true; showBusy(0);
  try {
    insertAt(await splitPdf(await f.arrayBuffer()));
  } catch (_) { toast('追加できませんでした'); }
  finally { importing = false; hideBusy(); }
});

/* ---------- Restore work-in-progress ---------- */
(async () => {
  try {
    const data = await idbGet('wip');
    if (Array.isArray(data) && data.length) {
      pages = data.map(d => ({ id: uid++, bytes: d.bytes, rotation: d.rotation || 0, thumb: null }));
      selectedId = null;
    }
  } catch (_) {}
  render();
})();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('service-worker.js').catch(() => {});
  });
}

/* ---------- Version label + tap-to-update ---------- */
const APP_VERSION = 'v17';
document.querySelectorAll('.verBtn').forEach((b) => { b.textContent = APP_VERSION; });

let toastTimer = null;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  requestAnimationFrame(() => t.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    t.classList.remove('show');
    setTimeout(() => { t.hidden = true; }, 300);
  }, 2000);
}

let checkingUpdate = false;
async function checkUpdate() {
  if (checkingUpdate) return;
  checkingUpdate = true;
  const btns = document.querySelectorAll('.verBtn');
  btns.forEach((b) => b.classList.add('checking'));
  let settled = false;
  const finish = (msg) => {
    if (settled) return;
    settled = true;
    checkingUpdate = false;
    btns.forEach((b) => b.classList.remove('checking'));
    if (msg) toast(msg);
  };
  try {
    if (!('serviceWorker' in navigator)) { finish('確認できませんでした'); return; }
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) { finish('確認できませんでした'); return; }
    let found = false;
    reg.addEventListener('updatefound', () => { found = true; });
    // When the new worker takes over, reload once to run the new version.
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (settled) return;
      settled = true;
      try { sessionStorage.setItem('pdf-pages-updated', '1'); } catch (_) {}
      location.reload();
    });
    await reg.update();
    // Give a possible install a moment to appear, then judge.
    setTimeout(() => {
      if (reg.installing || reg.waiting || found) {
        // Update is on its way; controllerchange reloads. Fallback if the
        // takeover somehow never happens.
        setTimeout(() => finish('最新です'), 6000);
      } else {
        finish('最新です');
      }
    }, 1500);
  } catch (_) {
    finish('確認できませんでした');
  }
}
document.querySelectorAll('.verBtn').forEach((b) => b.addEventListener('click', checkUpdate));

try {
  if (sessionStorage.getItem('pdf-pages-updated')) {
    sessionStorage.removeItem('pdf-pages-updated');
    toast('更新しました');
  }
} catch (_) {}
