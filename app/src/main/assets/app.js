// PDF viewer: all pages stacked at full width, pdf.js canvas + text layer per page.
// Buttons in the lower right (a tap shows or hides them): settings, highlight mode, comment mode. In highlight mode, dragging over text marks it;
// in comment mode, dragging over text marks it and asks for a comment (tap a commented passage to read or edit it).
// The PDF's outline (Settings → Contents) and its links jump within the document; back returns.
// Markings are rects in fractions of the page box, saved per document (keyed by a hash of the PDF bytes).
import * as pdfjs from './pdfjs/pdf.min.mjs';

const lib = new URL('pdfjs/', import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = lib + 'pdf.worker.min.mjs';

// The app provides the Android bridge (storage; the mode line is a native view pinned to the screen's top edge).
// In a desktop browser (for testing) localStorage and #mode stand in.
const app = window.Android ?? {
  load: (k) => localStorage.getItem(k) ?? '[]',
  save: (k, v) => localStorage.setItem(k, v),
  setMode: (m) => {
    const line = document.getElementById('mode');
    line.hidden = !m;
    line.className = m;
  },
  // Export: base64 chunks, then a download instead of Android's save dialog.
  exportBegin() {
    this.parts = [];
  },
  exportChunk(b64) {
    this.parts.push(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
  },
  openUrl: (url) => window.open(url, '_blank', 'noopener'),
  exportEnd() {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(this.parts, { type: 'application/pdf' }));
    a.download = 'annotated.pdf';
    a.click();
  },
};

const $ = (id) => document.getElementById(id);
const pagesEl = $('pages');
const uiEl = $('ui');
const settingsEl = $('settings');
const noteEl = $('note');
const noteText = noteEl.querySelector('textarea');
const msgEl = $('msg');
const tocEl = $('toc');

const MAX_CANVAS_PIXELS = 10e6;
const pages = []; // { i, el, page, w, marksEl, canvas, task, want, tl, tlDiv, textReady, near }
let pdfDoc = null;
let docKey = '';
let marks = []; // [{ p: page index, r: [[x, y, w, h], ...], c?: comment text }]
let mode = ''; // '' (reading) | 'mark' | 'comment'

// Called by the app with the camera cutout's safe insets (CSS px).
window.setInsets = (t, r, b, l) => {
  const s = document.documentElement.style;
  s.setProperty('--cut-top', `${t}px`);
  s.setProperty('--cut-right', `${r}px`);
  s.setProperty('--cut-bottom', `${b}px`);
  s.setProperty('--cut-left', `${l}px`);
};

// ---- Loading ----

async function main() {
  const src = new URLSearchParams(location.search).get('src') ?? '/doc';
  const res = await fetch(src);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = new Uint8Array(await res.arrayBuffer());
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  docKey = 'pdf:' + Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
  marks = parseMarks(app.load(docKey));
  const resumeAt = parsePosition(app.load(docKey + ':pos'));

  const task = pdfjs.getDocument({
    data, // transferred to the worker: hash first
    cMapUrl: lib + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: lib + 'standard_fonts/',
    wasmUrl: lib + 'wasm/',
    iccUrl: lib + 'iccs/',
    isEvalSupported: false, // hardening: a crafted PDF can't get code compiled through font rendering
  });
  task.onPassword = (update, reason) => {
    const pw = prompt(reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD ? 'Wrong password, try again:' : 'Password:');
    if (pw === null) task.destroy();
    else update(pw);
  };
  const pdf = (pdfDoc = await task.promise);
  for (let n = 1; n <= pdf.numPages; n++) {
    addPage(await pdf.getPage(n));
    // Back to where reading stopped, re-applied while pages load until the spot is reachable (unless the user moved).
    if (resumeAt && !touched && pages.length > resumeAt.i) scrollToAnchor(resumeAt);
  }
  positionLoaded = true;
  buildToc(await pdf.getOutline().catch(() => null));
}

function parsePosition(json) {
  try {
    const v = JSON.parse(json);
    return Number.isInteger(v?.i) && v.i >= 0 && v.f >= 0 && v.f <= 1 ? v : null;
  } catch {
    return null;
  }
}

function parseMarks(json) {
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

const undoStack = []; // earlier states of `marks`, for undo (this session only)

function setMarks(next) {
  undoStack.push(marks);
  marks = next;
  app.save(docKey, JSON.stringify(marks));
  pages.forEach((p) => drawMarks(p));
}

// ---- Pages ----

const nearObserver = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      const p = pages[e.target.dataset.i];
      p.near = e.isIntersecting;
      if (p.near) showPage(p);
      else hidePage(p);
    }
  },
  { rootMargin: '150% 0px' },
);

function addPage(page) {
  const vp = page.getViewport({ scale: 1 });
  const el = document.createElement('div');
  el.className = 'page';
  el.style.aspectRatio = `${vp.width} / ${vp.height}`;
  el.dataset.i = String(pages.length);
  const marksEl = document.createElement('div');
  marksEl.className = 'marks';
  el.append(marksEl);
  const p = { i: pages.length, el, page, w: vp.width, vertical: vp.rotation % 180 !== 0, marksEl, canvas: null, task: null, want: null, tl: null, tlDiv: null, textReady: false, near: false };
  pages.push(p);
  pagesEl.append(el);
  drawMarks(p);
  nearObserver.observe(el);
}

const cssScale = (p) => p.el.clientWidth / p.w;

function showPage(p) {
  renderCanvas(p);
  buildText(p);
}

function hidePage(p) {
  p.task?.cancel();
  p.task = null;
  p.want = null;
  p.canvas?.remove();
  p.canvas = null;
  p.tl?.cancel();
  p.tl = null;
  p.tlDiv?.remove();
  p.tlDiv = null;
  p.textReady = false;
}

// Device pixels per CSS px, raised while pinch-zoomed so text stays sharp; capped per page.
function outputScale(p) {
  const zoom = Math.min(Math.max(window.visualViewport?.scale ?? 1, 1), 4);
  let s = devicePixelRatio * zoom;
  const px = p.el.clientWidth * p.el.clientHeight * s * s;
  if (px > MAX_CANVAS_PIXELS) s *= Math.sqrt(MAX_CANVAS_PIXELS / px);
  return s;
}

async function renderCanvas(p) {
  const out = outputScale(p);
  const w = p.el.clientWidth;
  if (p.want && p.want.w === w && Math.abs(p.want.out - out) < 0.05) return;
  p.task?.cancel();
  p.want = { w, out };
  const viewport = p.page.getViewport({ scale: cssScale(p) });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width * out);
  canvas.height = Math.floor(viewport.height * out);
  const task = p.page.render({ canvasContext: canvas.getContext('2d'), viewport, transform: [out, 0, 0, out, 0, 0] });
  p.task = task;
  try {
    await task.promise;
  } catch (e) {
    if (!(e instanceof pdfjs.RenderingCancelledException)) console.error(e);
    return;
  }
  if (p.task !== task) return;
  p.task = null;
  p.canvas?.remove();
  p.canvas = canvas;
  p.el.prepend(canvas); // new canvas replaces the old one only when done: no blank flash
}

function buildText(p) {
  const scale = cssScale(p);
  p.el.style.setProperty('--total-scale-factor', String(scale));
  const viewport = p.page.getViewport({ scale });
  if (p.tl) {
    p.tl.update({ viewport });
    sizeText(p, viewport);
    return;
  }
  const div = document.createElement('div');
  div.className = 'textLayer';
  p.el.append(div);
  const tl = new pdfjs.TextLayer({ textContentSource: p.page.streamTextContent(), container: div, viewport });
  p.tl = tl;
  p.tlDiv = div;
  p.textReady = false;
  sizeText(p, viewport);
  tl.render().then(
    () => { if (p.tl === tl) p.textReady = true; },
    () => {},
  );
}

// The text layer is laid out in unrotated page space and turned by CSS ([data-main-rotation]).
// Plain px sizes instead of pdf.js's CSS round(), which older WebViews lack.
function sizeText(p, viewport) {
  const { pageWidth, pageHeight } = viewport.rawDims;
  p.tlDiv.style.width = `${pageWidth * viewport.scale}px`;
  p.tlDiv.style.height = `${pageHeight * viewport.scale}px`;
}

// ---- Markings ----

function rectDiv([x, y, w, h]) {
  const d = document.createElement('div');
  d.style.cssText = `left:${x * 100}%;top:${y * 100}%;width:${w * 100}%;height:${h * 100}%`;
  return d;
}

// preview: a mark being dragged or written ({ r, c? }).
function drawMarks(p, preview = null) {
  const shown = marks.filter((m) => m.p === p.i);
  if (preview) shown.push(preview);
  p.marksEl.replaceChildren(...shown.flatMap((m) => {
    const divs = m.r.map(rectDiv);
    if (m.c != null) {
      divs.forEach((d) => d.classList.add('c'));
      const [x, y, w] = m.r[m.r.length - 1];
      const dot = document.createElement('div'); // marks a commented passage
      dot.className = 'dot';
      dot.style.cssText = `left:${(x + w) * 100}%;top:${y * 100}%`;
      divs.push(dot);
    }
    return divs;
  }));
}

// Text spans of a page with their screen boxes (valid until the page scrolls or zooms).
function spanBoxes(p) {
  if (!p.textReady) return [];
  const out = [];
  p.tl.textDivs.forEach((span, i) => {
    const node = span.firstChild;
    if (!node || node.nodeType !== Node.TEXT_NODE || !node.length || !node.data.trim()) return;
    const r = span.getBoundingClientRect();
    if (r.width && r.height) out.push({ i, node, r });
  });
  return out;
}

const range = document.createRange();

// Distance from (x, y) to a box: along and across the line (lines run down the screen on pages turned 90°).
function distance(r, x, y, vertical) {
  const dx = Math.max(r.left - x, 0, x - r.right);
  const dy = Math.max(r.top - y, 0, y - r.bottom);
  return vertical ? { along: dy, across: dx } : { along: dx, across: dy };
}

// The character under (x, y): { i: span index, c: char index }. strict: the finger must be on text.
function charAt(boxes, x, y, strict, vertical) {
  let best = null;
  let bestD = Infinity;
  for (const b of boxes) {
    const { along, across } = distance(b.r, x, y, vertical);
    const d = across * 3 + along; // prefer the finger's own line
    if (d < bestD) {
      bestD = d;
      best = { b, along, across };
    }
  }
  if (!best || (strict && (best.along > 8 || best.across > 4))) return null;
  const { node, i } = best.b;
  let c = 0;
  bestD = Infinity;
  for (let k = 0; k < node.length; k++) {
    range.setStart(node, k);
    range.setEnd(node, k + 1);
    const { along, across } = distance(range.getBoundingClientRect(), x, y, vertical);
    if (along + across < bestD) {
      bestD = along + across;
      c = k;
    }
  }
  return { i, c };
}

// Rects covering the text from a to b (inclusive), in fractions of the page box.
function markRects(p, a, b) {
  if (a.i > b.i || (a.i === b.i && a.c > b.c)) [a, b] = [b, a];
  const box = p.el.getBoundingClientRect();
  const divs = p.tl.textDivs;
  const rects = [];
  for (let i = a.i; i <= b.i; i++) {
    const node = divs[i].firstChild;
    if (!node || node.nodeType !== Node.TEXT_NODE) continue;
    const s = i === a.i ? a.c : 0;
    const e = i === b.i ? Math.min(b.c + 1, node.length) : node.length;
    if (e <= s) continue;
    range.setStart(node, s);
    range.setEnd(node, e);
    for (const r of range.getClientRects()) {
      if (r.width > 0.5 && r.height > 0.5) rects.push({ l: r.left - box.left, t: r.top - box.top, r: r.right - box.left, b: r.bottom - box.top });
    }
  }
  const round = (v) => Math.round(v * 1e4) / 1e4;
  const flip = (q) => ({ l: q.t, t: q.l, r: q.b, b: q.r });
  const merged = p.vertical ? mergeLines(rects.map(flip)).map(flip) : mergeLines(rects);
  return merged.map((q) => [q.l / box.width, q.t / box.height, (q.r - q.l) / box.width, (q.b - q.t) / box.height].map(round));
}

// Joins rects on the same horizontal line that touch or nearly touch (fills the gaps between words).
function mergeLines(rects) {
  rects.sort((m, n) => m.t - n.t || m.l - n.l);
  const out = [];
  for (const r of rects) {
    const h = r.b - r.t;
    const line = out.find((o) => {
      const overlap = Math.min(o.b, r.b) - Math.max(o.t, r.t);
      return overlap > 0.5 * Math.min(h, o.b - o.t) && r.l - o.r < h && o.l - r.r < h;
    });
    if (line) {
      line.l = Math.min(line.l, r.l);
      line.t = Math.min(line.t, r.t);
      line.r = Math.max(line.r, r.r);
      line.b = Math.max(line.b, r.b);
    } else {
      out.push({ ...r });
    }
  }
  return out;
}

// ---- Controls: settings, highlight and comment buttons ----

function setMode(next) {
  mode = next;
  app.setMode(next);
  $('btn-mark').setAttribute('aria-pressed', String(next === 'mark'));
  $('btn-comment').setAttribute('aria-pressed', String(next === 'comment'));
  document.body.classList.toggle('marking', !!next);
  getSelection()?.removeAllRanges();
}

$('btn-mark').addEventListener('click', () => {
  settingsEl.hidden = true;
  setMode(mode === 'mark' ? '' : 'mark');
});
$('btn-comment').addEventListener('click', () => {
  settingsEl.hidden = true;
  setMode(mode === 'comment' ? '' : 'comment');
});
$('btn-settings').addEventListener('click', () => {
  settingsEl.querySelector('[data-action=undo]').disabled = !undoStack.length;
  settingsEl.querySelector('[data-action=export]').disabled = !marks.length || !pdfDoc;
  settingsEl.hidden = !settingsEl.hidden;
});

// Each returns true to keep the settings open.
const settingsActions = {
  undo() {
    if (!undoStack.length) return false;
    marks = undoStack.pop();
    app.save(docKey, JSON.stringify(marks));
    pages.forEach((p) => drawMarks(p));
    settingsEl.querySelector('[data-action=undo]').disabled = !undoStack.length;
    return true; // for undoing several steps
  },
  clear() {
    if (marks.length && confirm('Remove all highlights and comments in this document?')) setMarks([]);
    return false;
  },
  export() {
    exportPdf().catch((e) => alert('Export failed: ' + (e?.message ?? e)));
    return false;
  },
  contents() {
    tocEl.hidden = false;
    return false;
  },
  night: () => flipSwitch('night'),
  row: () => flipSwitch('row'),
};

settingsEl.addEventListener('click', (e) => {
  const action = e.target.closest('[data-action]')?.dataset.action;
  if (action && !settingsActions[action]()) settingsEl.hidden = true;
});

// Switches in the settings, each one setting for all documents: a class on <html>, saved under a key.
const SWITCHES = {
  night: { cls: 'dark', key: 'settings:dark' }, // night mode: pages inverted
  row: { cls: 'row', key: 'settings:row' }, // the buttons side by side instead of stacked
};

function setSwitch(name, on) {
  document.documentElement.classList.toggle(SWITCHES[name].cls, on);
  settingsEl.querySelector(`[data-action=${name}]`).setAttribute('aria-pressed', String(on));
}

function flipSwitch(name) {
  const on = !document.documentElement.classList.contains(SWITCHES[name].cls);
  setSwitch(name, on);
  app.save(SWITCHES[name].key, on ? '1' : '0');
  return true; // the settings stay open: the switch shows the new state
}

for (const name in SWITCHES) setSwitch(name, app.load(SWITCHES[name].key) === '1');

// ---- Export: a copy of the PDF with the highlights and comments as standard PDF annotations ----
// pdf.js writes them (incremental update of the original bytes) from "new annotation" entries in its annotation storage.

const EXPORT_KEY = 'pdfjs_internal_editor_export_'; // the prefix pdf.js reads new annotations from
const HIGHLIGHT = 9; // pdfjs AnnotationEditorType.HIGHLIGHT
const MARK_RGB = [255, 195, 138]; // --mark
const COMMENT_RGB = [188, 220, 255]; // --comment

// One mark as a pdf.js highlight: quad points and outlines in PDF user space.
function annotationFor(m) {
  const page = pages[m.p].page;
  const vp = page.getViewport({ scale: 1 });
  // The lines of one mark must not overlap: the appearance is filled even-odd, an overlap would be a hole.
  const rects = m.r.map(([x, y, w, h]) => [x, y, x + w, y + h]).sort((a, b) => a[1] - b[1]);
  for (let k = 1; k < rects.length; k++) {
    for (let j = 0; j < k; j++) {
      const [a, b] = [rects[j], rects[k]];
      if (a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]) b[1] = Math.min(a[3], b[3]);
    }
  }
  const quadPoints = [];
  const outlines = [];
  const xs = [];
  const ys = [];
  for (const [l, t, r, b] of rects) {
    if (b <= t) continue;
    const pt = (fx, fy) => vp.convertToPdfPoint(fx * vp.width, fy * vp.height);
    const [tl, tr, bl, br] = [pt(l, t), pt(r, t), pt(l, b), pt(r, b)];
    quadPoints.push(...tl, ...tr, ...bl, ...br);
    outlines.push([...tl, ...tr, ...br, ...bl]);
    for (const q of [tl, tr, bl, br]) {
      xs.push(q[0]);
      ys.push(q[1]);
    }
  }
  const rect = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  const a = { annotationType: HIGHLIGHT, pageIndex: m.p, color: m.c != null ? COMMENT_RGB : MARK_RGB, opacity: 1, rotation: 0, quadPoints, outlines, rect };
  if (m.c) {
    const right = page.view[2] + 1; // the note opens beside the page, as pdf.js places it
    a.popup = { contents: m.c, deleted: false, rect: [right, rect[3] - 100, right + 180, rect[3]] };
  }
  return a;
}

async function exportPdf() {
  const storage = pdfDoc.annotationStorage;
  const keys = [];
  marks.forEach((m, k) => {
    if (!pages[m.p] || !m.r.length) return;
    keys.push(EXPORT_KEY + k);
    storage.setValue(EXPORT_KEY + k, annotationFor(m));
  });
  let bytes;
  try {
    bytes = await pdfDoc.saveDocument();
  } finally {
    keys.forEach((k) => storage.remove(k));
  }
  const ok = (r) => {
    if (r === false) throw new Error('could not write the file');
  };
  ok(app.exportBegin());
  const CHUNK = 3 * 65536; // a multiple of 3: chunks encode to base64 without padding in between
  for (let o = 0; o < bytes.length; o += CHUNK) {
    const part = bytes.subarray(o, o + CHUNK);
    let bin = '';
    for (let k = 0; k < part.length; k += 8192) bin += String.fromCharCode(...part.subarray(k, k + 8192));
    ok(app.exportChunk(btoa(bin)));
  }
  ok(app.exportEnd());
}

// ---- Navigation: outline, links, back ----

const jumps = []; // where each jump started, for back

// Scrolls to page i, fraction f from its top; remembers where it came from.
function jumpTo(i, f = 0) {
  if (!pages[i]) return;
  const from = topAnchor();
  if (from) jumps.push(from);
  if (jumps.length > 50) jumps.shift();
  scrollToAnchor({ i, f });
}

// Back (Android back gesture): closes the contents or the comment editor, else undoes the last jump.
// Returns false when there is nothing to go back from, and the app closes.
window.goBack = () => {
  if (!tocEl.hidden || !settingsEl.hidden) {
    tocEl.hidden = settingsEl.hidden = true;
    return true;
  }
  if (!noteEl.hidden) {
    closeNote();
    return true;
  }
  const a = jumps.pop();
  if (!a) return false;
  scrollToAnchor(a);
  return true;
};

// A destination (named or explicit) → { i, f }, or null.
async function resolveDest(dest) {
  if (typeof dest === 'string') dest = await pdfDoc.getDestination(dest).catch(() => null);
  if (!Array.isArray(dest)) return null;
  const [ref, kind, ...args] = dest;
  const i = Number.isInteger(ref) ? ref : ref && typeof ref === 'object' ? await pdfDoc.getPageIndex(ref).catch(() => -1) : -1;
  if (!pages[i]) return null;
  const top = { XYZ: args[1], FitH: args[0], FitBH: args[0], FitR: args[3] }[kind?.name];
  if (typeof top !== 'number') return { i, f: 0 };
  const vp = pages[i].page.getViewport({ scale: 1 });
  const left = kind.name === 'XYZ' && typeof args[0] === 'number' ? args[0] : 0;
  const [, y] = vp.convertToViewportPoint(left, top);
  return { i, f: Math.min(1, Math.max(0, y / vp.height)) };
}

// Link or outline target: { dest } | { url } | { action } (named actions).
async function followLink(link) {
  if (link.dest != null) {
    const to = await resolveDest(link.dest);
    if (to) jumpTo(to.i, to.f);
  } else if (link.action) {
    const now = topAnchor()?.i ?? 0;
    const i = { NextPage: now + 1, PrevPage: now - 1, FirstPage: 0, LastPage: pages.length - 1 }[link.action];
    if (i != null) jumpTo(Math.min(pages.length - 1, Math.max(0, i)));
  } else if (link.url && confirm(`Open this link in the browser?\n\n${link.url}`)) {
    app.openUrl(link.url);
  }
}

// Link annotations of a page as rects in fractions of the page box (loaded once, on the first tap).
function pageLinks(p) {
  p.links ??= p.page.getAnnotations({ intent: 'display' }).then((annots) => {
    const vp = p.page.getViewport({ scale: 1 });
    return annots
      .filter((a) => a.subtype === 'Link' && (a.dest != null || a.url || a.action))
      .map((a) => {
        const [x1, y1] = vp.convertToViewportPoint(a.rect[0], a.rect[1]);
        const [x2, y2] = vp.convertToViewportPoint(a.rect[2], a.rect[3]);
        const r = [Math.min(x1, x2) / vp.width, Math.min(y1, y2) / vp.height, Math.abs(x2 - x1) / vp.width, Math.abs(y2 - y1) / vp.height];
        return { r, dest: a.dest, url: a.url, action: a.action };
      });
  }).catch(() => []);
  return p.links;
}

// The link under (x, y), or null.
async function linkAt(x, y) {
  const el = document.elementFromPoint(x, y)?.closest('.page');
  if (!el) return null;
  const p = pages[el.dataset.i];
  const box = el.getBoundingClientRect();
  const fx = (x - box.left) / box.width;
  const fy = (y - box.top) / box.height;
  const pad = 4 / box.width; // a little forgiving for fingers
  return (await pageLinks(p)).find(({ r: [lx, ly, w, h] }) => fx >= lx - pad && fx <= lx + w + pad && fy >= ly - pad && fy <= ly + h + pad) ?? null;
}

// Settings → Contents: the outline as a list, nested items indented.
function buildToc(outline) {
  if (!outline?.length) return;
  const list = tocEl.querySelector('.list');
  const add = (items, depth) => {
    for (const item of items) {
      const b = document.createElement('button');
      b.textContent = item.title || '…';
      b.style.paddingLeft = `${14 + depth * 16}px`;
      if (item.bold) b.style.fontWeight = '600';
      b.addEventListener('click', () => {
        tocEl.hidden = true;
        followLink({ dest: item.dest, url: item.url, action: item.action });
      });
      list.append(b);
      if (item.items?.length) add(item.items, depth + 1);
    }
  };
  add(outline, 0);
  settingsEl.querySelector('[data-action=contents]').hidden = false;
}

// ---- Comments ----

let noteFor = null; // { i } an existing comment (index in marks) | { p, r } a new one

function openNote(target) {
  noteFor = target;
  const existing = target.i != null;
  noteText.value = existing ? marks[target.i].c : '';
  noteEl.querySelector('[data-note=delete]').hidden = !existing;
  noteEl.hidden = false;
  if (!existing) noteText.focus();
}

function closeNote() {
  if (noteFor?.p != null) drawMarks(pages[noteFor.p]); // redraw without the preview of a new comment
  noteFor = null;
  noteText.blur();
  noteEl.hidden = true;
}

noteEl.addEventListener('click', (e) => {
  const act = e.target.closest('[data-note]')?.dataset.note;
  if (!act || !noteFor) return;
  const text = noteText.value.trim();
  const { i } = noteFor;
  if (act === 'save' && i == null && text) {
    setMarks([...marks, { p: noteFor.p, r: noteFor.r, c: text }]);
  } else if ((act === 'save' && i != null && !text) || act === 'delete') {
    setMarks(marks.filter((_, k) => k !== i));
  } else if (act === 'save' && i != null && text !== marks[i].c) {
    setMarks(marks.map((m, k) => (k === i ? { ...m, c: text } : m)));
  }
  closeNote(); // an empty new comment is dropped with its preview
});

// The comment under (x, y), as an index in marks, or -1.
function commentAt(x, y) {
  const el = document.elementFromPoint(x, y)?.closest('.page');
  if (!el) return -1;
  const box = el.getBoundingClientRect();
  const fx = (x - box.left) / box.width;
  const fy = (y - box.top) / box.height;
  const px = 6 / box.width;
  const py = 6 / box.height;
  for (let k = marks.length - 1; k >= 0; k--) {
    const m = marks[k];
    if (m.c == null || m.p !== Number(el.dataset.i)) continue;
    if (m.r.some(([rx, ry, rw, rh]) => fx >= rx - px && fx <= rx + rw + px && fy >= ry - py && fy <= ry + rh + py)) return k;
  }
  return -1;
}

// ---- Touch: in highlight or comment mode a drag that starts on text marks it; a tap on a comment opens it,
// any other tap shows or hides the buttons ----

let touch = null; // current single-finger touch
let drag = null; // { p, boxes, a, b, started, kind }

document.addEventListener('touchstart', (e) => {
  touch = null;
  if (e.touches.length !== 1) {
    endDrag(false);
    return;
  }
  if (e.target.closest?.('#controls, #settings, #note, #toc')) return; // they handle their own taps
  if (!tocEl.hidden) {
    tocEl.hidden = true; // a tap beside the contents only closes them
    e.preventDefault();
    return;
  }
  if (!settingsEl.hidden) {
    settingsEl.hidden = true; // a tap beside the settings only closes them
    e.preventDefault();
    return;
  }
  const t = e.touches[0];
  touch = { x: t.clientX, y: t.clientY, time: e.timeStamp, moved: false };
  if (!mode || !noteEl.hidden) return;
  const el = document.elementFromPoint(t.clientX, t.clientY)?.closest('.page');
  const p = el && pages[el.dataset.i];
  if (!p) return;
  const boxes = spanBoxes(p);
  const a = charAt(boxes, t.clientX, t.clientY, true, p.vertical);
  if (!a) return; // not on text: scroll as usual
  e.preventDefault(); // no scrolling, no native selection
  drag = { p, boxes, a, b: a, started: false, kind: mode };
}, { passive: false });

document.addEventListener('touchmove', (e) => {
  const t = e.touches[0];
  if (touch && Math.hypot(t.clientX - touch.x, t.clientY - touch.y) > 10) touch.moved = true;
  if (!drag) return;
  e.preventDefault();
  if (!touch?.moved && !drag.started) return;
  drag.started = true;
  drag.b = charAt(drag.boxes, t.clientX, t.clientY, false, drag.p.vertical) ?? drag.b;
  drawMarks(drag.p, { r: markRects(drag.p, drag.a, drag.b), c: drag.kind === 'comment' ? '' : undefined });
}, { passive: false });

document.addEventListener('touchend', (e) => {
  const dragged = drag?.started;
  endDrag(true);
  if (!e.touches.length && touch && !dragged && !touch.moved && e.timeStamp - touch.time < 300 && noteEl.hidden) {
    const { x, y } = touch;
    const k = commentAt(x, y);
    if (k >= 0) openNote({ i: k });
    else linkAt(x, y).then((link) => (link ? followLink(link) : ($('controls').hidden = !$('controls').hidden)));
    e.preventDefault(); // no click: a tap does just this
  }
  touch = null;
}, { passive: false });

document.addEventListener('touchcancel', () => {
  endDrag(false);
  touch = null;
});

function endDrag(commit) {
  if (!drag) return;
  const { p, a, b, started, kind } = drag;
  drag = null;
  const r = commit && started ? markRects(p, a, b) : [];
  if (r.length && kind === 'comment') {
    drawMarks(p, { r, c: '' }); // stays shown while the comment is written
    openNote({ p: p.i, r });
    return;
  }
  if (r.length) setMarks([...marks, { p: p.i, r }]);
  else drawMarks(p);
}

// ---- Controls stay on screen while pinch-zoomed ----
// Fixed elements stick to the layout viewport, which a pinch zoom enlarges; this layer is kept on the visual one at a constant size.

function pinUi() {
  const vv = window.visualViewport;
  if (!vv) return;
  const s = vv.scale;
  uiEl.style.width = `${vv.width * s}px`;
  uiEl.style.height = `${vv.height * s}px`;
  uiEl.style.transform = `translate(${vv.offsetLeft}px, ${vv.offsetTop}px) scale(${1 / s})`;
}
window.visualViewport?.addEventListener('resize', pinUi);
window.visualViewport?.addEventListener('scroll', pinUi);
addEventListener('resize', pinUi);
pinUi();

// ---- Resize (rotation) and pinch zoom ----

let anchor = null; // { i, f }: page at the top of the screen and how far into it
let touched = false; // the user has touched the screen since the document opened
let positionLoaded = false; // all pages added: the reading position may be saved
let saveTimer = 0;
addEventListener('touchstart', () => { touched = true; }, { passive: true, capture: true });
addEventListener('scroll', () => {
  anchor = topAnchor();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(savePosition, 400);
}, { passive: true });
document.addEventListener('visibilitychange', () => { if (document.hidden) savePosition(); });

// Remembers the reading position per document.
function savePosition() {
  if (!docKey || !anchor || (!positionLoaded && !touched)) return; // don't overwrite it while restoring
  app.save(docKey + ':pos', JSON.stringify({ i: anchor.i, f: Math.round(anchor.f * 1e4) / 1e4 }));
}

function scrollToAnchor(a) {
  const r = pages[a.i].el.getBoundingClientRect();
  scrollTo(0, scrollY + r.top + a.f * r.height);
}

function topAnchor() {
  for (const p of pages) {
    const r = p.el.getBoundingClientRect();
    if (r.bottom > 0) return { i: p.i, f: Math.max(0, -r.top) / r.height };
  }
  return null;
}

let lastWidth = innerWidth;
addEventListener('resize', () => {
  if (innerWidth === lastWidth) return;
  lastWidth = innerWidth;
  if (anchor) scrollToAnchor(anchor);
  pages.filter((p) => p.near).forEach(showPage);
});

let zoomTimer = 0;
window.visualViewport?.addEventListener('resize', () => {
  clearTimeout(zoomTimer);
  zoomTimer = setTimeout(() => pages.filter((p) => p.near).forEach(renderCanvas), 250);
});

main().catch((e) => {
  console.error(e);
  msgEl.textContent = `Could not open this PDF (${e?.message ?? e}).`;
});
