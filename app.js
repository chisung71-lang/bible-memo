// 성경 메모앱의 본체(성경 쪽 그리기, 펜·형광펜·글자 칠하기, 저장, 길 찾기, 보관 파일)
import * as pdfjsLib from './vendor/pdf.min.mjs';
pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.mjs';

const $ = id => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const clone = o => (o == null ? o : JSON.parse(JSON.stringify(o)));
const GAP = 12;
const ED = { b719f96ee4a766790968b68e768f4ad406077a6b: 'c', '9fc9baa': 'x' };
const ED_C = 'b719f96ee4a766790968b68e768f4ad406077a6b';
const ED_D = '9fc9beb0000000000000000000000000000000000';
const edOf = sha => (sha === ED_C ? 'c' : sha && sha.startsWith('9fc9bdc1be0d20473a1052a0b1be5f65ec03b5b6') ? 'd' : 'other');
const ED_NAME = { c: '고르신 판', d: '고친 판', other: '다른 파일' };

const view = $('view'), pagesEl = $('pages');

/* ---------- 간직 곳(IndexedDB) ---------- */
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open('bible-memo', 1);
  r.onupgradeneeded = () => { const d = r.result; d.createObjectStore('kv'); d.createObjectStore('marks', { keyPath: 'page' }); };
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
async function tx(stores, mode, fn) {
  const d = await dbp;
  return new Promise((res, rej) => {
    const t = d.transaction(stores, mode);
    let out;
    const rq = fn(t);
    if (rq && 'onsuccess' in rq) rq.onsuccess = () => { out = rq.result; };
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
}
const kvGet = k => tx('kv', 'readonly', t => t.objectStore('kv').get(k));
const kvSet = (k, v) => tx('kv', 'readwrite', t => t.objectStore('kv').put(v, k));
const allMarks = () => tx('marks', 'readonly', t => t.objectStore('marks').getAll());

/* ---------- 상태 ---------- */
const PEN_DEF = ['#c62828', '#ef6c00', '#b8860b', '#2e7d32', '#00897b', '#0277bd', '#1c3faa', '#5e35b1', '#ad1457', '#6d4c41', '#546e7a', '#1b1b1f'];
const HL_DEF = ['#ff8a80', '#ffb74d', '#ffd54a', '#dce775', '#81c784', '#80cbc4', '#6ec6ff', '#90a4f4', '#b39ddb', '#f48fb1', '#bcaaa4', '#cfd8dc'];
const mkSlots = cols => cols.map(color => ({ color, meaning: '' }));
const fixSlots = (a, def) => def.map((c, i) => (a && a[i] && a[i].color ? { color: a[i].color, meaning: a[i].meaning || '' } : { color: c, meaning: '' }));

const S = {
  doc: null, N: 0, PW: 595, PH: 841, Z: 1, H: 841, W: 600,
  pages: new Map(), marks: new Map(), ti: new Map(), blocked: new Set(),
  penSlots: mkSlots(PEN_DEF), hlSlots: mkSlots(HL_DEF),
  ui: { page: 1, zoom: null, tool: 'text', penSlot: 0, hlSlot: 2, penW: 1.2, hlW: 12, lastSet: 'pen' },
  meta: null, outline: [], undo: [],
};
const pageTop = p => GAP + (p - 1) * (S.H + GAP);
const pageLeft = () => (S.W - S.PW * S.Z) / 2;
const fitZ = () => clamp((view.clientWidth - 16) / S.PW, 0.5, 4);

/* ---------- 작은 도우미 ---------- */
let toastT = 0;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.remove('show'), 2800);
}
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className = v;
    else if (k in el) el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c != null) el.append(c);
  return el;
}
const dlg = $('dlg');
function showDlg(build) {
  return new Promise(res => {
    dlg.replaceChildren();
    let val = null;
    const close = v => { val = v; if (dlg.open) dlg.close(); };
    dlg.onclose = () => res(val);
    build(close);
    dlg.showModal();
  });
}
const ask = (title, msg, ok = '확인') => showDlg(close => dlg.append(
  h('h2', {}, title), h('p', {}, msg),
  h('div', { class: 'row' }, h('button', { onclick: () => close(false) }, '그만두기'), h('button', { class: 'primary', onclick: () => close(true) }, ok))
)).then(v => v === true);
const tell = (title, ...paras) => showDlg(close => dlg.append(
  h('h2', {}, title), ...paras.map(t => (Array.isArray(t) ? h('ul', {}, t.map(x => h('li', {}, x))) : h('p', {}, t))),
  h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => close(true) }, '닫기'))
));
async function sha1hex(buf) {
  const d = await crypto.subtle.digest('SHA-1', buf);
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/* ---------- 저장(그을 때마다 저절로) ---------- */
const dirty = new Set();
let uiDirty = false, saveT = 0;
function markDirty(p) { dirty.add(p); schedule(); }
function markUi() { uiDirty = true; schedule(); }
function schedule() { clearTimeout(saveT); saveT = setTimeout(flush, 300); }
async function flush() {
  clearTimeout(saveT);
  const ps = [...dirty]; dirty.clear();
  const ui = uiDirty; uiDirty = false;
  if (!ps.length && !ui) return;
  try {
    await tx(['marks', 'kv'], 'readwrite', t => {
      const ms = t.objectStore('marks');
      for (const p of ps) {
        const r = S.marks.get(p);
        if (!r || (!r.spans.length && !r.strokes.length)) { S.marks.delete(p); ms.delete(p); } else ms.put(r);
      }
      if (ui) t.objectStore('kv').put(S.ui, 'ui');
    });
  } catch (e) { console.warn('저장 실패', e); toast('저장하지 못했습니다.'); }
}
addEventListener('pagehide', flush);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
const saveSlots = () => Promise.all([kvSet('penSlots', S.penSlots), kvSet('hlSlots', S.hlSlots)]);

/* ---------- 쪽 배치 ---------- */
function layout() {
  S.H = S.PH * S.Z;
  S.W = Math.max(view.clientWidth, S.PW * S.Z + 16);
  pagesEl.style.width = S.W + 'px';
  pagesEl.style.height = (GAP + S.N * (S.H + GAP)) + 'px';
}
function killPage(pg) {
  pg.dead = true;
  try { pg.task && pg.task.cancel(); } catch (e) { /* 이미 끝남 */ }
  for (const c of [pg.base, pg.tint, pg.hl, pg.pen]) { c.width = 0; c.height = 0; }
  pg.el.remove();
}
function clearPages() {
  for (const pg of S.pages.values()) killPage(pg);
  S.pages.clear();
  pagesEl.replaceChildren();
}
const currentPage = () => clamp(Math.floor((view.scrollTop + 0.3 * view.clientHeight - GAP) / (S.H + GAP)) + 1, 1, S.N || 1);
function syncPages() {
  if (!S.doc || P) return;
  const st = view.scrollTop, ch = view.clientHeight, stride = S.H + GAP;
  const a = clamp(Math.floor((st - GAP) / stride) + 1, 1, S.N), b = clamp(Math.floor((st + ch - GAP) / stride) + 1, 1, S.N);
  const lo = Math.max(1, a - 2), hi = Math.min(S.N, b + 2);
  for (const [p, pg] of [...S.pages]) if (p < lo || p > hi) { killPage(pg); S.pages.delete(p); }
  const mid = (a + b) / 2, need = [];
  for (let p = lo; p <= hi; p++) if (!S.pages.has(p)) need.push(p);
  need.sort((x, y) => Math.abs(x - mid) - Math.abs(y - mid));
  for (const p of need) createPage(p);
}
function createPage(p) {
  const dpr = devicePixelRatio || 1, z = S.Z;
  const el = h('div', { class: 'pg' });
  el.style.left = pageLeft() + 'px';
  el.style.top = pageTop(p) + 'px';
  el.style.width = S.PW * z + 'px';
  el.style.height = S.H + 'px';
  const mk = (cls, s) => {
    const c = h('canvas', { class: cls });
    c.width = Math.max(1, Math.round(S.PW * z * s));
    c.height = Math.max(1, Math.round(S.PH * z * s));
    return c;
  };
  const pg = {
    p, el, dead: false, task: null,
    base: mk('base', Math.min(z * dpr, 2.5)), tint: mk('tint', Math.min(z * dpr, 1.5)),
    hl: mk('hl', Math.min(z * dpr, 1.5)), pen: mk('pen', Math.min(z * dpr, 2)),
    links: h('div', { class: 'links' }),
  };
  el.append(pg.base, pg.tint, pg.hl, pg.pen, pg.links);
  pagesEl.append(el);
  S.pages.set(p, pg);
  drawHl(pg); drawPen(pg);
  renderPage(pg);
}
async function renderPage(pg) {
  const p = pg.p;
  try {
    const page = await S.doc.getPage(p);
    if (pg.dead) return;
    const vp = page.getViewport({ scale: pg.base.width / S.PW });
    pg.task = page.render({ canvasContext: pg.base.getContext('2d'), canvas: pg.base, viewport: vp });
    await pg.task.promise;
    if (pg.dead) return;
    await getTi(p, page);
    if (pg.dead) return;
    drawTint(pg);
    buildLinks(pg, page);
  } catch (e) {
    if (e && e.name !== 'RenderingCancelledException') console.warn('쪽 그리기 실패', p, e);
  }
}

/* ---------- 글자 위치표 ---------- */
async function getTi(p, page) {
  if (S.ti.has(p)) return S.ti.get(p);
  page = page || await S.doc.getPage(p);
  const tc = await page.getTextContent();
  const v = page.view, chars = [];
  let ln = 0, prevBase = null;
  for (const it of tc.items) {
    if (!it.str) continue;
    const e = it.transform[4] - v[0], base = v[3] - it.transform[5], w = it.width, n = it.str.length, hh = it.height;
    if (prevBase !== null && Math.abs(base - prevBase) > 2) ln++;
    prevBase = base;
    for (let k = 0; k < n; k++) chars.push({ x0: e + w * k / n, x1: e + w * (k + 1) / n, top: base - 0.88 * hh, bot: base + 0.22 * hh, ln });
  }
  const ti = { chars };
  S.ti.set(p, ti);
  if (S.ti.size > 30) S.ti.delete(S.ti.keys().next().value);
  return ti;
}
function hitChar(ti, x, y, tolX, tolY) {
  let best = -1, bs = Infinity;
  const cs = ti.chars;
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i];
    const dy = Math.max(0, c.top - y, y - c.bot), dx = Math.max(0, c.x0 - x, x - c.x1);
    if (dy > tolY || dx > tolX) continue;
    const s = 2 * dy + dx;
    if (s < bs) { bs = s; best = i; }
  }
  return best;
}

/* ---------- 칠한 곳, 획 ---------- */
function ctxOf(c) {
  const x = c.getContext('2d');
  x.setTransform(1, 0, 0, 1, 0, 0);
  x.clearRect(0, 0, c.width, c.height);
  const sc = c.width / S.PW;
  x.setTransform(sc, 0, 0, sc, 0, 0);
  return x;
}
function drawTint(pg) {
  if (!pg.tint.width) return;
  const ctx = ctxOf(pg.tint), rec = S.marks.get(pg.p), ti = S.ti.get(pg.p);
  if (!rec || !ti) return;
  for (const s of rec.spans) {
    ctx.fillStyle = (S.penSlots[s.slot] || S.penSlots[0]).color;
    let run = null;
    const out = () => { if (run) ctx.fillRect(run.x0, run.top, run.x1 - run.x0, run.bot - run.top); run = null; };
    for (let i = s.startCharIdx; i < s.endCharIdx && i < ti.chars.length; i++) {
      const c = ti.chars[i];
      if (run && run.ln === c.ln) {
        run.x0 = Math.min(run.x0, c.x0); run.x1 = Math.max(run.x1, c.x1);
        run.top = Math.min(run.top, c.top); run.bot = Math.max(run.bot, c.bot);
      } else { out(); run = { x0: c.x0, x1: c.x1, top: c.top, bot: c.bot, ln: c.ln }; }
    }
    out();
  }
}
function drawHl(pg) {
  if (!pg.hl.width) return;
  const ctx = ctxOf(pg.hl), rec = S.marks.get(pg.p);
  if (!rec) return;
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  for (const s of rec.strokes) {
    if (s.kind !== 'hl' || !s.points.length) continue;
    ctx.strokeStyle = (S.hlSlots[s.slot] || S.hlSlots[0]).color;
    ctx.lineWidth = s.width;
    ctx.beginPath();
    ctx.moveTo(s.points[0][0], s.points[0][1]);
    if (s.points.length === 1) ctx.lineTo(s.points[0][0] + 0.01, s.points[0][1]);
    for (let i = 1; i < s.points.length; i++) ctx.lineTo(s.points[i][0], s.points[i][1]);
    ctx.stroke();
  }
}
function penSeg(ctx, s, i) {
  const pt = s.points[i], pr = x => (x[2] > 0 ? x[2] : 0.5);
  ctx.strokeStyle = ctx.fillStyle = (S.penSlots[s.slot] || S.penSlots[0]).color;
  ctx.lineCap = 'round';
  if (i === 0) {
    ctx.beginPath();
    ctx.arc(pt[0], pt[1], s.width * (0.6 + 0.8 * pr(pt)) / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  const q = s.points[i - 1];
  ctx.lineWidth = s.width * (0.6 + 0.8 * (pr(pt) + pr(q)) / 2);
  ctx.beginPath(); ctx.moveTo(q[0], q[1]); ctx.lineTo(pt[0], pt[1]); ctx.stroke();
}
function drawPen(pg) {
  if (!pg.pen.width) return;
  const ctx = ctxOf(pg.pen), rec = S.marks.get(pg.p);
  if (!rec) return;
  for (const s of rec.strokes) if (s.kind === 'pen') for (let i = 0; i < s.points.length; i++) penSeg(ctx, s, i);
}
function redrawPage(p) {
  const pg = S.pages.get(p);
  if (pg) { drawTint(pg); drawHl(pg); drawPen(pg); }
}
const redrawAll = () => { for (const pg of S.pages.values()) { drawTint(pg); drawHl(pg); drawPen(pg); } };

/* ---------- 쪽 안의 고리 ---------- */
async function buildLinks(pg, page) {
  try {
    const anns = await page.getAnnotations({ intent: 'display' });
    if (pg.dead) return;
    const v = page.view, W = v[2] - v[0], Hh = v[3] - v[1];
    let i = 0;
    for (const a of anns) {
      i++;
      if (a.subtype !== 'Link' || !a.rect) continue;
      let dest = a.dest;
      if (!dest) continue;
      if (typeof dest === 'string') dest = await S.doc.getDestination(dest);
      if (!Array.isArray(dest) || !dest.length) continue;
      if (typeof dest[0] !== 'object' || dest[0] === null) { S.blocked.add(pg.p + ':' + i); continue; }
      const target = (await S.doc.getPageIndex(dest[0])) + 1;
      if (pg.dead) return;
      const [x1, y1, x2, y2] = a.rect;
      const el = h('a', { 'data-p': String(target), role: 'link', 'aria-label': target + '쪽으로 가기' });
      el.style.cssText = `left:${(x1 - v[0]) / W * 100}%;top:${(v[3] - y2) / Hh * 100}%;width:${(x2 - x1) / W * 100}%;height:${(y2 - y1) / Hh * 100}%;cursor:pointer`;
      pg.links.append(el);
    }
  } catch (e) { console.warn('고리 만들기 실패', e); }
}

/* ---------- 칠한 곳 계산 ---------- */
function cutSpans(sp, lo, hi) {
  const out = [];
  for (const s of sp) {
    if (s.endCharIdx <= lo || s.startCharIdx >= hi) { out.push(s); continue; }
    if (s.startCharIdx < lo) out.push({ ...s, endCharIdx: lo });
    if (s.endCharIdx > hi) out.push({ ...s, startCharIdx: hi });
  }
  return out;
}
function putSpan(sp, p, lo, hi, slot) {
  const out = cutSpans(sp, lo, hi);
  out.push({ page: p, startCharIdx: lo, endCharIdx: hi, slot });
  out.sort((a, b) => a.startCharIdx - b.startCharIdx);
  const m = [];
  for (const s of out) {
    const l = m[m.length - 1];
    if (l && l.slot === s.slot && l.endCharIdx === s.startCharIdx) l.endCharIdx = s.endCharIdx; else m.push({ ...s });
  }
  return m;
}
function getRec(p, create) {
  let r = S.marks.get(p);
  if (!r && create) { r = { page: p, spans: [], strokes: [] }; S.marks.set(p, r); }
  return r;
}
const norm = r => (r && (r.spans.length || r.strokes.length) ? r : null);

/* ---------- 위치 바꾸기 ---------- */
function locate(cx, cy) {
  if (!S.doc) return null;
  const vr = view.getBoundingClientRect();
  const x = view.scrollLeft + cx - vr.left, y = view.scrollTop + cy - vr.top;
  const p = Math.floor((y - GAP) / (S.H + GAP)) + 1;
  if (p < 1 || p > S.N) return null;
  const top = pageTop(p), left = pageLeft();
  if (y < top || y > top + S.H || x < left || x > left + S.PW * S.Z) return null;
  return { p, x: (x - left) / S.Z, y: (y - top) / S.Z };
}
function ptOf(p, cx, cy) {
  const vr = view.getBoundingClientRect();
  return { x: (view.scrollLeft + cx - vr.left - pageLeft()) / S.Z, y: (view.scrollTop + cy - vr.top - pageTop(p)) / S.Z };
}
function clientOf(p, x, y) {
  const vr = view.getBoundingClientRect();
  return { x: vr.left + pageLeft() + x * S.Z - view.scrollLeft, y: vr.top + pageTop(p) + y * S.Z - view.scrollTop };
}
function go(p) {
  p = clamp(Math.round(p) || 1, 1, S.N);
  view.scrollTop = pageTop(p) - 6;
  syncPages(); updateWhere();
  S.ui.page = p; markUi();
}

/* ---------- 펜 한 동작 ---------- */
let G = null, lastPenT = 0;
function snap(p) {
  if (!G.undo.has(p)) G.undo.set(p, clone(S.marks.get(p) || null));
}
function penDown(e) {
  e.preventDefault();
  if (G) return;
  try { view.setPointerCapture(e.pointerId); } catch (x) { /* 없어도 됨 */ }
  cancelMom(); ptrs.clear(); pan = null;
  if (P) { pagesEl.style.transform = ''; P = null; }
  lastPenT = Date.now();
  G = { id: e.pointerId, undo: new Map(), erased: new Set(), mode: 'none', lastX: e.clientX, lastY: e.clientY };
  const loc = locate(e.clientX, e.clientY);
  if (!loc) return;
  G.p = loc.p;
  const tool = S.ui.tool;
  if (tool === 'erase') { G.mode = 'erase'; eraseAt(loc.p, loc.x, loc.y); return; }
  if (tool === 'text') {
    const ti = S.ti.get(loc.p), i = ti ? hitChar(ti, loc.x, loc.y, 8, 8) : -1;
    if (i >= 0) {
      G.mode = 'text'; G.ti = ti; G.start = G.end = i;
      snap(loc.p);
      G.base = clone(getRec(loc.p, true).spans);
      return;
    }
  }
  const kind = tool === 'hl' ? 'hl' : 'pen';
  G.mode = 'stroke';
  snap(loc.p);
  G.st = { page: loc.p, kind, width: kind === 'hl' ? S.ui.hlW : S.ui.penW, slot: kind === 'hl' ? S.ui.hlSlot : S.ui.penSlot, points: [] };
  getRec(loc.p, true).strokes.push(G.st);
  addPt(e);
}
function addPt(ev) {
  const st = G.st, { x, y } = ptOf(G.p, ev.clientX, ev.clientY);
  const px = +x.toFixed(2), py = +y.toFixed(2), n = st.points.length;
  if (n) { const q = st.points[n - 1]; if (Math.hypot(q[0] - px, q[1] - py) < 0.15) return; }
  st.points.push([px, py, +(ev.pressure || 0).toFixed(3)]);
  const pg = S.pages.get(G.p);
  if (!pg) return;
  if (st.kind === 'hl') drawHl(pg); else penSeg(pg.pen.getContext('2d'), st, st.points.length - 1);
}
function penMove(e) {
  const evs = (e.getCoalescedEvents && e.getCoalescedEvents()) || [];
  for (const ev of (evs.length ? evs : [e])) {
    if (G.mode === 'stroke') addPt(ev);
    else if (G.mode === 'text') {
      const { x, y } = ptOf(G.p, ev.clientX, ev.clientY), i = hitChar(G.ti, x, y, 20, 14);
      if (i >= 0) G.end = i;
      const rec = getRec(G.p, true);
      rec.spans = putSpan(clone(G.base), G.p, Math.min(G.start, G.end), Math.max(G.start, G.end) + 1, S.ui.penSlot);
      const pg = S.pages.get(G.p);
      if (pg) drawTint(pg);
      markDirty(G.p);
    } else if (G.mode === 'erase') {
      const dx = ev.clientX - G.lastX, dy = ev.clientY - G.lastY;
      const n = Math.max(1, Math.ceil(Math.hypot(dx, dy) / (3 * S.Z)));
      for (let k = 1; k <= n; k++) {
        const l = locate(G.lastX + dx * k / n, G.lastY + dy * k / n);
        if (l) eraseAt(l.p, l.x, l.y);
      }
    }
    G.lastX = ev.clientX; G.lastY = ev.clientY;
  }
}
function segDist(x, y, a, b) {
  const vx = b[0] - a[0], vy = b[1] - a[1], l = vx * vx + vy * vy;
  const t = l ? clamp(((x - a[0]) * vx + (y - a[1]) * vy) / l, 0, 1) : 0;
  return Math.hypot(x - (a[0] + t * vx), y - (a[1] + t * vy));
}
function strokeHit(s, x, y) {
  const r = Math.max(s.width / 2, 6), pts = s.points;
  if (pts.length === 1) return Math.hypot(x - pts[0][0], y - pts[0][1]) <= r;
  for (let i = 1; i < pts.length; i++) if (segDist(x, y, pts[i - 1], pts[i]) <= r) return true;
  return false;
}
function eraseAt(p, x, y) {
  const rec = S.marks.get(p);
  if (!rec) return;
  let ch = false;
  const keep = rec.strokes.filter(s => !strokeHit(s, x, y));
  if (keep.length !== rec.strokes.length) { snap(p); rec.strokes = keep; ch = true; }
  const ti = S.ti.get(p);
  if (ti && rec.spans.length) {
    const hit = [];
    ti.chars.forEach((c, i) => {
      if (G.erased.has(p + ':' + i)) return;
      if (x >= c.x0 - 3 && x <= c.x1 + 3 && y >= c.top - 3 && y <= c.bot + 3) hit.push(i);
    });
    if (hit.length) {
      snap(p);
      for (const i of hit) { G.erased.add(p + ':' + i); rec.spans = cutSpans(rec.spans, i, i + 1); }
      ch = true;
    }
  }
  if (ch) { redrawPage(p); markDirty(p); }
}
function penEnd() {
  if (G.mode === 'stroke' && !G.st.points.length) {
    const rec = S.marks.get(G.p);
    if (rec) rec.strokes = rec.strokes.filter(s => s !== G.st);
  }
  const entries = [];
  for (const [p, before] of G.undo) {
    const now = norm(S.marks.get(p));
    if (!now) S.marks.delete(p);
    if (JSON.stringify(before) !== JSON.stringify(now)) entries.push({ p, before });
    markDirty(p);
  }
  if (entries.length) { S.undo.push(entries); if (S.undo.length > 100) S.undo.shift(); }
  try { view.releasePointerCapture(G.id); } catch (x) { /* 없어도 됨 */ }
  G = null;
}
function undo() {
  const ent = S.undo.pop();
  if (!ent) { toast('되돌릴 것이 없습니다.'); return; }
  for (const { p, before } of ent) {
    if (before) S.marks.set(p, clone(before)); else S.marks.delete(p);
    markDirty(p);
    redrawPage(p);
  }
  if (!S.pages.has(ent[0].p)) go(ent[0].p);
  toast('방금 한 일을 되돌렸습니다.');
}

/* ---------- 손가락(넘기기, 키우기) ---------- */
const ptrs = new Map();
let pan = null, P = null, mom = 0, lastMoved = 0;
const cancelMom = () => { mom++; };
function startMom(vx, vy) {
  let last = performance.now();
  const id = ++mom;
  const step = t => {
    if (id !== mom) return;
    const dt = t - last; last = t;
    view.scrollLeft -= vx * dt; view.scrollTop -= vy * dt;
    const d = Math.pow(0.95, dt / 16);
    vx *= d; vy *= d;
    if (Math.abs(vx) > 0.02 || Math.abs(vy) > 0.02) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
function newPan(x, y, moved) {
  return { x, y, sl: view.scrollLeft, st: view.scrollTop, lx: x, ly: y, lt: performance.now(), vx: 0, vy: 0, moved };
}
const two = () => { const [a, b] = [...ptrs.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 }; };
function pinchStart() {
  const t = two(), vr = view.getBoundingClientRect();
  P = { d0: t.d, f: 1, cx: t.cx, cy: t.cy, ax: view.scrollLeft + t.cx - vr.left, ay: view.scrollTop + t.cy - vr.top };
  pagesEl.style.transformOrigin = `${P.ax}px ${P.ay}px`;
}
function pinchMove() {
  const t = two(), vr = view.getBoundingClientRect();
  P.f = clamp(t.d / P.d0, 0.5 / S.Z, 4 / S.Z);
  P.cx = t.cx; P.cy = t.cy;
  pagesEl.style.transform = `scale(${P.f})`;
  view.scrollLeft = P.ax - (t.cx - vr.left);
  view.scrollTop = P.ay - (t.cy - vr.top);
}
function setZoom(z) {
  S.Z = clamp(z, 0.5, 4);
  S.ui.zoom = S.Z; markUi();
  clearPages(); layout();
}
function pinchEnd() {
  const vr = view.getBoundingClientRect(), f = P.f;
  const p = clamp(Math.floor((P.ay - GAP) / (S.H + GAP)) + 1, 1, S.N);
  const xPt = (P.ax - pageLeft()) / S.Z, yPt = (P.ay - pageTop(p)) / S.Z;
  pagesEl.style.transform = '';
  setZoom(S.Z * f);
  view.scrollLeft = pageLeft() + xPt * S.Z - (P.cx - vr.left);
  view.scrollTop = pageTop(p) + yPt * S.Z - (P.cy - vr.top);
  P = null;
  syncPages(); updateWhere();
}
view.addEventListener('pointerdown', e => {
  if (e.pointerType === 'pen') { penDown(e); return; }
  if (G) return;
  cancelMom();
  ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (ptrs.size === 1) pan = newPan(e.clientX, e.clientY, 0);
  else if (ptrs.size === 2) { pan = null; pinchStart(); }
});
addEventListener('pointermove', e => {
  if (G && e.pointerId === G.id) { penMove(e); return; }
  const q = ptrs.get(e.pointerId);
  if (!q) return;
  q.x = e.clientX; q.y = e.clientY;
  if (P) { if (ptrs.size >= 2) pinchMove(); return; }
  if (!pan) return;
  view.scrollLeft = pan.sl - (e.clientX - pan.x);
  view.scrollTop = pan.st - (e.clientY - pan.y);
  const t = performance.now(), dt = Math.max(1, t - pan.lt);
  pan.vx = 0.7 * pan.vx + 0.3 * (e.clientX - pan.lx) / dt;
  pan.vy = 0.7 * pan.vy + 0.3 * (e.clientY - pan.ly) / dt;
  pan.lx = e.clientX; pan.ly = e.clientY; pan.lt = t;
  pan.moved = Math.max(pan.moved, Math.abs(e.clientX - pan.x), Math.abs(e.clientY - pan.y));
});
function pointerEnd(e) {
  if (G && e.pointerId === G.id) { penEnd(); return; }
  if (!ptrs.has(e.pointerId)) return;
  ptrs.delete(e.pointerId);
  if (P) {
    if (ptrs.size < 2) {
      pinchEnd();
      const rest = [...ptrs.values()][0];
      if (rest) pan = newPan(rest.x, rest.y, 100);
    }
    return;
  }
  if (pan && ptrs.size === 0) {
    lastMoved = pan.moved;
    if (performance.now() - pan.lt < 80 && (Math.abs(pan.vx) > 0.05 || Math.abs(pan.vy) > 0.05)) startMom(pan.vx, pan.vy);
    pan = null;
  }
}
addEventListener('pointerup', pointerEnd);
addEventListener('pointercancel', pointerEnd);
view.addEventListener('contextmenu', e => e.preventDefault());
document.addEventListener('gesturestart', e => e.preventDefault());
view.addEventListener('click', e => {
  const a = e.target.closest && e.target.closest('a[data-p]');
  if (!a) return;
  e.preventDefault();
  if (lastMoved > 8 || Date.now() - lastPenT < 600) return;
  go(+a.dataset.p);
});
let scrollQ = 0;
view.addEventListener('scroll', () => {
  if (scrollQ) return;
  scrollQ = requestAnimationFrame(() => {
    scrollQ = 0;
    if (!S.doc || P) return;
    syncPages(); updateWhere();
    const p = currentPage();
    if (p !== S.ui.page) { S.ui.page = p; markUi(); }
  });
});
new ResizeObserver(() => {
  if (!S.doc) return;
  const p = currentPage(), frac = (view.scrollTop - pageTop(p)) / S.H;
  if (S.ui.zoom == null) S.Z = fitZ();
  clearPages(); layout();
  view.scrollTop = pageTop(p) + frac * S.H;
  syncPages(); updateWhere();
}).observe(view);

/* ---------- 목차, 위쪽 줄 글 ---------- */
function titleAt(p) {
  const t = S.outline;
  let lo = 0, hi = t.length - 1, r = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (t[m].page <= p) { r = m; lo = m + 1; } else hi = m - 1; }
  return r >= 0 ? t[r].label : null;
}
function updateWhere() { $('where').textContent = titleAt(currentPage()) || (currentPage() + '쪽'); }
async function resolveDest(dest) {
  try {
    if (typeof dest === 'string') dest = await S.doc.getDestination(dest);
    if (!Array.isArray(dest) || !dest.length || typeof dest[0] !== 'object' || dest[0] === null) return 0;
    return (await S.doc.getPageIndex(dest[0])) + 1;
  } catch (e) { return 0; }
}
async function buildOutline(doc, N) {
  const raw = await doc.getOutline();
  if (!raw) return { list: [], fallback: 0, unresolved: 0 };
  const flat = [];
  const walk = (items, d) => { for (const it of items) { flat.push({ d, title: (it.title || '').trim(), dest: it.dest }); if (it.items && it.items.length) walk(it.items, d + 1); } };
  walk(raw, 0);
  for (const e of flat) { e.page = e.dest ? await resolveDest(e.dest) : 0; e.orig = e.page; delete e.dest; }
  const texts = new Map();
  const text = async p => {
    if (!texts.has(p)) { const pg = await doc.getPage(p); const tc = await pg.getTextContent(); texts.set(p, tc.items.map(i => i.str).join(' ')); }
    return texts.get(p);
  };
  let fallback = 0, unresolved = 0, parent = 0;
  for (let i = 0; i < flat.length; i++) {
    const e = flat[i];
    if (e.d === 3 && e.page) parent = e.page;
    if (e.d < 3 || e.page) continue;
    unresolved++;
    const lo = (i && flat[i - 1].page) || 1;
    let hi = N;
    for (let j = i + 1; j < flat.length; j++) if (flat[j].orig) { hi = flat[j].page; break; }
    hi = Math.max(lo, hi);
    let found = 0;
    if (e.d === 3) {
      for (let p = lo; p <= hi && !found; p++) if ((await text(p)).slice(0, 60).includes(e.title)) found = p;
      if (found) parent = found;
    } else {
      const m = e.title.match(/^(.*?)\s*(\d+)장\s*$/);
      if (m && +m[2] === 1) found = parent;
      else if (m) {
        const re = new RegExp('(?<!\\d)' + m[2] + '장\\s*' + m[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        for (let p = lo; p <= hi && !found; p++) if (re.test(await text(p))) found = p;
      }
    }
    if (!found) { found = lo; fallback++; }
    e.page = found;
  }
  const list = [];
  let book = '';
  flat.forEach((e, order) => {
    if (e.d === 3) { book = e.title; list.push({ d: 3, title: e.title, label: e.title, page: e.page, order }); }
    else if (e.d === 4) {
      const n = (e.title.match(/(\d+)\s*장/) || [])[1];
      list.push({ d: 4, title: n ? n + '장' : e.title, label: book + (n ? ' ' + n + '장' : ''), page: e.page, order });
    }
  });
  return { list, fallback, unresolved };
}
function setOutline(list) {
  S.outline = list.map((e, order) => ({ ...e, order })).sort((a, b) => a.page - b.page || a.order - b.order);
  S.outlineFlat = list;
  updateWhere();
}
async function loadOutline() {
  const key = 'outline:' + S.meta.sha1;
  try {
    let c = await kvGet(key);
    if (!c) { c = await buildOutline(S.doc, S.N); await kvSet(key, c); }
    S.outlineInfo = { fallback: c.fallback, unresolved: c.unresolved };
    setOutline(c.list);
  } catch (e) { console.warn('목차 만들기 실패', e); }
}
function outlineDialog() {
  return showDlg(close => {
    const num = h('input', { type: 'number', min: 1, max: S.N, placeholder: '1 ~ ' + S.N });
    const jump = () => { const v = +num.value; if (v >= 1 && v <= S.N) close(v); };
    num.addEventListener('keydown', e => { if (e.key === 'Enter') jump(); });
    const books = (S.outlineFlat || []).filter(e => e.d === 3);
    const render = bi => {
      dlg.replaceChildren();
      if (bi == null) {
        dlg.append(
          h('h2', {}, '책·장으로 가기'),
          h('p', {}, '쪽 번호로 가기'),
          h('div', { class: 'row', style: 'justify-content:stretch;margin-top:0' }, num, h('button', { class: 'primary', onclick: jump }, '가기')),
          h('p', {}, books.length ? '책을 고르세요.' : '목차를 만드는 중입니다. 잠시 뒤에 다시 열어 주세요.'),
          h('div', { class: 'grid' }, books.map((b, i) => h('button', { onclick: () => render(i) }, b.title))),
          h('div', { class: 'row' }, h('button', { onclick: () => close(null) }, '닫기'))
        );
      } else {
        const b = books[bi], flat = S.outlineFlat, i0 = flat.indexOf(b), chs = [];
        for (let i = i0 + 1; i < flat.length && flat[i].d > 3; i++) if (flat[i].d === 4) chs.push(flat[i]);
        dlg.append(
          h('h2', {}, b.title),
          h('div', { class: 'grid' }, h('button', { class: 'primary', onclick: () => close(b.page) }, '처음으로'), chs.map(c => h('button', { onclick: () => close(c.page) }, c.title))),
          h('div', { class: 'row' }, h('button', { onclick: () => render(null) }, '← 책 목록'), h('button', { onclick: () => close(null) }, '닫기'))
        );
      }
    };
    render(null);
  }).then(v => { if (typeof v === 'number') go(v); });
}

/* ---------- 오른쪽 색 칸과 도구 ---------- */
const curSet = () => (S.ui.tool === 'hl' ? 'hl' : S.ui.tool === 'erase' ? (S.ui.lastSet || 'pen') : 'pen');
function renderRail() {
  const set = curSet(), slots = set === 'hl' ? S.hlSlots : S.penSlots, on = set === 'hl' ? S.ui.hlSlot : S.ui.penSlot;
  $('setLabel').textContent = set === 'hl' ? '형광펜 색' : '펜 색';
  const box = $('slots');
  box.replaceChildren();
  slots.forEach((s, i) => {
    const b = h('button', { class: 'slot' + (i === on ? ' on' : ''), 'aria-label': (set === 'hl' ? '형광펜 ' : '펜 ') + (i + 1) + '번 색' + (s.meaning ? ', ' + s.meaning : ''), title: s.meaning || '' }, h('i'));
    b.firstChild.style.background = s.color;
    let lp = null;
    b.addEventListener('pointerdown', () => { lp = setTimeout(() => { lp = null; editSlot(set, i); }, 600); });
    b.addEventListener('pointerup', () => { if (lp) { clearTimeout(lp); lp = null; pickSlot(set, i); } });
    const stop = () => { clearTimeout(lp); lp = null; };
    b.addEventListener('pointercancel', stop); b.addEventListener('pointerleave', stop);
    b.addEventListener('contextmenu', e => e.preventDefault());
    box.append(b);
  });
  $('meaning').textContent = set === 'pen' ? (S.penSlots[S.ui.penSlot].meaning || '') : '';
  document.querySelectorAll('.tool').forEach(t => t.classList.toggle('on', t.dataset.tool === S.ui.tool));
  const r = $('wRange'), tool = S.ui.tool;
  if (tool === 'hl') { r.min = 6; r.max = 24; r.step = 1; r.value = S.ui.hlW; r.disabled = false; $('wVal').textContent = S.ui.hlW; }
  else if (tool === 'pen') { r.min = 0.5; r.max = 4; r.step = 0.1; r.value = S.ui.penW; r.disabled = false; $('wVal').textContent = S.ui.penW; }
  else { r.disabled = true; $('wVal').textContent = ''; }
}
function pickSlot(set, i) {
  if (set === 'hl') S.ui.hlSlot = i; else S.ui.penSlot = i;
  markUi(); renderRail();
}
function selectTool(t) {
  S.ui.tool = t;
  if (t === 'pen' || t === 'text') S.ui.lastSet = 'pen'; else if (t === 'hl') S.ui.lastSet = 'hl';
  markUi(); renderRail();
}
document.querySelectorAll('.tool').forEach(b => b.addEventListener('click', () => selectTool(b.dataset.tool)));
$('wRange').addEventListener('input', e => {
  const v = parseFloat(e.target.value);
  if (S.ui.tool === 'hl') S.ui.hlW = v; else if (S.ui.tool === 'pen') S.ui.penW = v;
  $('wVal').textContent = v; markUi();
});
function editSlot(set, i) {
  const slots = set === 'hl' ? S.hlSlots : S.penSlots, s = slots[i];
  return showDlg(close => {
    const col = h('input', { type: 'color', value: s.color });
    const mean = h('input', { type: 'text', value: s.meaning, placeholder: '예: 하나님, 명령', maxLength: 30 });
    dlg.append(
      h('h2', {}, (set === 'hl' ? '형광펜 ' : '펜 ') + (i + 1) + '번 색 고치기'),
      h('p', {}, '색을 바꾸면 그 칸으로 이미 칠한 곳과 이미 그은 획도 함께 바뀝니다.'),
      h('div', { class: 'row', style: 'justify-content:flex-start' }, col),
      ...(set === 'pen' ? [h('p', {}, '이 색의 뜻'), mean] : []),
      h('div', { class: 'row' }, h('button', { onclick: () => close(false) }, '닫기'), h('button', { class: 'primary', onclick: () => close(true) }, '저장'))
    );
    dlg.onsave = () => { s.color = col.value; if (set === 'pen') s.meaning = mean.value.trim(); };
  }).then(async ok => {
    if (!ok) return;
    const col = dlg.querySelector('input[type=color]'), mean = dlg.querySelector('input[type=text]');
    s.color = col.value;
    if (set === 'pen' && mean) s.meaning = mean.value.trim();
    await saveSlots();
    redrawAll(); renderRail();
  });
}

/* ---------- 더 보기 ---------- */
function installGuide() {
  return tell('첫 화면에 놓는 법',
    '한 번 첫 화면에 올려 두면 그 뒤로는 아이콘을 눌러 바로 엽니다.',
    h('b', {}, '아이패드'),
    ['화면 위쪽이나 아래쪽의 공유 단추(네모에서 화살표가 나온 모양)를 누릅니다.', '목록에서 "화면에 추가"를 누릅니다.', '오른쪽 위의 "추가"를 누르면 아이콘이 생깁니다.'],
    h('b', {}, '갤럭시 탭'),
    ['인터넷 앱의 오른쪽 위에 있는 점 세 개 단추를 누릅니다.', '"앱 설치" 또는 "화면에 추가"를 누릅니다.', '나오는 창에서 "설치"를 누르면 아이콘이 생깁니다.']);
}
function howto() {
  return tell('쓰는 법',
    ['손가락으로 위아래로 넘기고, 두 손가락으로 키우고 줄입니다.', '펜은 쓰고 칠합니다. 손가락은 넘기고 키웁니다.', '"가 글자 칠하기"를 고르고 펜으로 본문 위를 그으면 그은 글자에 색이 칠해집니다. 글자가 없는 곳에서 그으면 펜 글씨가 됩니다.', '"✎ 펜"은 가는 선, "▌ 형광펜"은 굵고 비치는 선입니다. 쪽 어디에나 쓸 수 있고, 굵기는 아래 막대로 고릅니다.', '색 칸을 길게 누르면 색을 바꿀 수 있습니다. 펜 색에는 뜻도 적을 수 있습니다.', '지우개는 칠한 곳과 획을 지웁니다. "↶ 되돌리기"는 방금 한 일을 물립니다.', '저장 단추는 없습니다. 그을 때마다 이 기기 안에 저장됩니다.', '"더 보기"의 "보관 파일 꺼내기"로 색과 메모를 파일로 꺼내 둘 수 있습니다.']);
}
function jsonBackup() {
  return {
    format: 'bible-memo-backup', version: 1, sha1: S.meta ? S.meta.sha1 : null, edition: S.meta ? S.meta.edition : null,
    penSlots: S.penSlots, hlSlots: S.hlSlots,
    marks: [...S.marks.values()].filter(norm).map(r => ({ page: r.page, spans: r.spans, strokes: r.strokes })),
    ui: S.ui,
  };
}
async function exportBackup() {
  await flush();
  const d = new Date(), pad = n => String(n).padStart(2, '0');
  const name = `성경메모_보관_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.json`;
  const url = URL.createObjectURL(new Blob([JSON.stringify(jsonBackup())], { type: 'application/json' }));
  const a = h('a', { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast('보관 파일을 꺼냈습니다.');
}
let jsonCtx = 'app';
async function importBackup(file) {
  let j;
  try { j = JSON.parse(await file.text()); } catch (e) { j = null; }
  if (!j || j.format !== 'bible-memo-backup' || !Array.isArray(j.marks)) { toast('보관 파일이 아닌 것 같습니다.'); return; }
  const diff = S.meta && j.sha1 && j.sha1 !== S.meta.sha1;
  const msg = '지금 이 기기에 있는 칠한 곳과 메모가 모두 이 보관 파일의 것으로 바뀝니다.' + (diff ? ' 이 보관 파일은 지금 성경과 다른 성경 파일로 만든 것입니다.' : '');
  if (!await ask('보관 파일 넣기', msg, '바꾸기')) return;
  S.penSlots = fixSlots(j.penSlots, PEN_DEF); S.hlSlots = fixSlots(j.hlSlots, HL_DEF);
  if (j.ui) S.ui = { ...S.ui, tool: j.ui.tool || S.ui.tool, penSlot: j.ui.penSlot ?? 0, hlSlot: j.ui.hlSlot ?? 2, penW: j.ui.penW || 1.2, hlW: j.ui.hlW || 12, lastSet: j.ui.lastSet || 'pen', page: j.ui.page || S.ui.page };
  S.marks = new Map(j.marks.map(r => [r.page, { page: r.page, spans: r.spans || [], strokes: r.strokes || [] }]));
  S.undo = [];
  await tx(['marks', 'kv'], 'readwrite', t => {
    t.objectStore('marks').clear();
    for (const r of S.marks.values()) t.objectStore('marks').put(r);
    t.objectStore('kv').put(S.penSlots, 'penSlots'); t.objectStore('kv').put(S.hlSlots, 'hlSlots'); t.objectStore('kv').put(S.ui, 'ui');
  });
  renderRail();
  if (S.doc) { redrawAll(); toast('보관 파일을 넣었습니다.'); } else toast('되살렸습니다. 이제 성경 파일을 골라 주세요.');
}
async function menu() {
  const act = await showDlg(close => {
    const b = (t, a) => h('button', { onclick: () => close(a) }, t);
    dlg.append(
      h('h2', {}, '더 보기'),
      h('p', {}, '지금 성경: ' + (S.meta ? ED_NAME[S.meta.edition] + ' (' + S.meta.name + ')' : '없음')),
      h('div', { class: 'list' }, b('보관 파일 꺼내기', 'export'), b('보관 파일 넣기', 'import'), b('성경 파일 바꾸기', 'replace'), b('첫 화면에 놓는 법', 'install'), b('쓰는 법', 'howto')),
      h('div', { class: 'row' }, h('button', { onclick: () => close(null) }, '닫기'))
    );
  });
  if (act === 'export') exportBackup();
  else if (act === 'import') { jsonCtx = 'app'; $('fileJson').value = ''; $('fileJson').click(); }
  else if (act === 'replace') { $('filePdf').value = ''; $('filePdf').click(); }
  else if (act === 'install') installGuide();
  else if (act === 'howto') howto();
}

/* ---------- 성경 열기 ---------- */
const docOpts = { cMapUrl: 'vendor/cmaps/', cMapPacked: true, standardFontDataUrl: 'vendor/standard_fonts/', wasmUrl: 'vendor/wasm/', iccUrl: 'vendor/iccs/' };
async function openBible(buf, meta) {
  const data = new Uint8Array(buf.slice(0));
  const doc = await pdfjsLib.getDocument({ data, ...docOpts }).promise;
  const first = await doc.getPage(1);
  if (S.doc) { clearPages(); try { S.doc.destroy(); } catch (e) { /* 무시 */ } }
  S.doc = doc; S.N = doc.numPages; S.meta = meta; S.ti.clear(); S.blocked.clear(); S.outline = []; S.outlineFlat = [];
  const v = first.view;
  S.PW = v[2] - v[0]; S.PH = v[3] - v[1];
  S.Z = S.ui.zoom ? clamp(S.ui.zoom, 0.5, 4) : fitZ();
  $('welcome').hidden = true; $('app').hidden = false;
  layout();
  view.scrollTop = pageTop(clamp(S.ui.page || 1, 1, S.N)) - 6;
  syncPages(); updateWhere(); renderRail();
  loadOutline();
}
async function onPdfChosen(file) {
  if (!file) return;
  try {
    const buf = await file.arrayBuffer();
    const sha = await sha1hex(buf), ed = edOf(sha);
    if (ed === 'other' && !await ask('이 파일을 확인해 주세요', '빈칸 있는 성경 파일이 아닌 것 같습니다. 그래도 이 파일을 쓰시겠습니까?', '그래도 쓰기')) return;
    $('busy').hidden = false;
    const meta = { sha1: sha, name: file.name, edition: ed };
    await openBible(buf, meta);
    await tx('kv', 'readwrite', t => { t.objectStore('kv').put(new Blob([buf], { type: 'application/pdf' }), 'pdf'); t.objectStore('kv').put(meta, 'meta'); });
  } catch (e) {
    console.warn('성경 열기 실패', e);
    toast('이 파일을 열 수 없습니다.');
  } finally { $('busy').hidden = true; }
}
$('filePdf').addEventListener('change', e => onPdfChosen(e.target.files[0]));
$('fileJson').addEventListener('change', e => { const f = e.target.files[0]; if (f) importBackup(f); });
$('btnPick').addEventListener('click', () => { $('filePdf').value = ''; $('filePdf').click(); });
$('btnWelcomeImport').addEventListener('click', () => { jsonCtx = 'welcome'; $('fileJson').value = ''; $('fileJson').click(); });
$('btnWelcomeGuide').addEventListener('click', installGuide);
$('btnOutline').addEventListener('click', outlineDialog);
$('btnUndo').addEventListener('click', undo);
$('btnMenu').addEventListener('click', menu);

/* ---------- 처음 열기 ---------- */
async function startup() {
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) { /* 무시 */ }
  const [ps, hs, ui, meta, blob, ms] = await Promise.all([kvGet('penSlots'), kvGet('hlSlots'), kvGet('ui'), kvGet('meta'), kvGet('pdf'), allMarks()]);
  S.penSlots = fixSlots(ps, PEN_DEF); S.hlSlots = fixSlots(hs, HL_DEF);
  if (ui) S.ui = { ...S.ui, ...ui };
  for (const r of ms) S.marks.set(r.page, r);
  renderRail();
  if (blob && meta) {
    try { await openBible(await blob.arrayBuffer(), meta); return; } catch (e) { console.warn('저장된 성경 열기 실패', e); toast('저장된 성경을 열 수 없습니다. 다시 골라 주세요.'); }
  }
  $('welcome').hidden = false;
}
const ready = startup();
if ('serviceWorker' in navigator) {
  try { navigator.serviceWorker.register('sw.js').catch(() => {}); } catch (e) { /* 무시 */ }
}

/* 시험용 손잡이(화면에는 나타나지 않음) */
window.__bm = {
  S, ready, flush, locate, clientOf, go, jsonBackup, undo, cutSpans, putSpan,
  marks: S.marks, ti: p => S.ti.get(p), charBox: (p, i) => (S.ti.get(p) || { chars: [] }).chars[i],
  getTi: p => getTi(p), blocked: () => S.blocked.size, titleAt, currentPage, hitChar,
  outlineInfo: () => S.outlineInfo,
};
