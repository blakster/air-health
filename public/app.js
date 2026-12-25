/* Air Health — single-page dashboard (vanilla JS + Chart.js). v2 visual design. */
const $ = (s, el = document) => el.querySelector(s);
const view = $('#view');
let D = null; // dashboard payload
let charts = [];
let range = +(localStorage.getItem('range') || 30);
let firstPaint = true;   // the one orchestrated entrance happens only on first load
let animMode = 'page';   // 'page' | 'range' — how long chart draw-in runs
let chat = [];
let chatStorageKey = null;
let chatEpoch = 0;
const tagQueues = new Map(); // module-scoped check-in save queues keyed by dataset:clearGen:account:date
function currentChatKey() {
  const mode = D && D.isSample ? 'sample' : 'real';
  const acct = D && D.status && D.status.accountKey ? D.status.accountKey : 'local';
  const gen = D && D.status && Number.isFinite(D.status.clearGen) ? D.status.clearGen : 0;
  return `air_chat:${mode}:${mode === 'real' ? acct : 'sample'}:${gen}`;
}
function syncChatStore() {
  const nextKey = currentChatKey();
  if (nextKey === chatStorageKey) return;
  chatStorageKey = nextKey;
  chatEpoch++;
  try {
    const raw = sessionStorage.getItem(nextKey);
    const parsed = raw ? JSON.parse(raw) : [];
    chat = Array.isArray(parsed) ? parsed : [];
  } catch { chat = []; }
}
function saveChatStore() {
  if (!chatStorageKey) return;
  try { sessionStorage.setItem(chatStorageKey, JSON.stringify(chat.filter((m) => m.role !== 'sys'))); } catch {}
}
function clearAllChats() {
  chat = [];
  chatStorageKey = null;
  chatEpoch++;
  for (const q of tagQueues.values()) {
    if (q.timer) clearTimeout(q.timer);
    q.cancelled = true;
  }
  tagQueues.clear();
  try {
    sessionStorage.removeItem('chat');
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith('air_chat:')) sessionStorage.removeItem(k);
    }
  } catch {}
}
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const C = () => ({ sleep: css('--sleep'), sleepLight: css('--sleep-light'), rem: css('--rem'), wake: css('--wake'), heart: css('--heart'), hrv: css('--hrv'), steps: css('--steps'), recov: css('--recov'), cal: css('--cal'), barMuted: css('--bar-muted'), goal: css('--goal'), ink: css('--text'), ground: css('--sheet'), surface: css('--surface'), ink2: css('--ink-2'), ink3: css('--ink-3'), rule: css('--rule'), sheet: css('--sheet'), tipBg: css('--tip-bg'), tipInk: css('--tip-ink'), pos: css('--pos'), neg: css('--neg') });
const alpha = (hex, a) => { const h = hex.replace('#', ''); const n = parseInt(h.length === 3 ? h.split('').map((x) => x + x).join('') : h, 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; };

// ---------------- ordered dither engine (Bayer 4x4, modeled on dithercn.dev) ----------------
const BAYER4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];
const bayerAt = (x, y) => (BAYER4[y & 3][x & 3] + 0.5) / 16;
let _ditherCache = new Map();
let _rgbCache = new Map();
function clearDitherCache() { _ditherCache.clear(); _rgbCache.clear(); }
function resolveCssColor(val) {
  if (!val) return '#888888';
  const m = String(val).match(/^var\((--[^)]+)\)$/);
  return m ? css(m[1]) : val;
}
function colorRgb(val) {
  const key = resolveCssColor(val);
  if (_rgbCache.has(key)) return _rgbCache.get(key);
  const cv = document.createElement('canvas'); cv.width = cv.height = 1;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = key || '#888'; ctx.fillRect(0, 0, 1, 1);
  const d = ctx.getImageData(0, 0, 1, 1).data;
  const rgb = [d[0], d[1], d[2]];
  _rgbCache.set(key, rgb);
  return rgb;
}
function ditherPattern(color, tone = 0.16, { cell = 3, variant = 'bayer', bgAlpha = 0 } = {}) {
  const resolved = resolveCssColor(color);
  const qTone = Math.round(tone * 16) / 16;
  const key = `${resolved}|${qTone}|${cell}|${variant}|${bgAlpha}`;
  if (_ditherCache.has(key)) return _ditherCache.get(key);
  const tile = document.createElement('canvas');
  const size = cell * 4;
  tile.width = tile.height = size;
  const g = tile.getContext('2d');
  if (bgAlpha > 0) { g.fillStyle = alpha(resolved, bgAlpha); g.fillRect(0, 0, size, size); }
  g.fillStyle = resolved;
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      let hit = false;
      if (variant === 'dots' || variant === 'dotted') hit = (y & 1) === 0 && ((x + (y >> 1)) & 1) === 0;
      else if (variant === 'hatched') hit = (x + y) % 4 === 3;
      else hit = qTone > bayerAt(x, y);
      if (hit) g.fillRect(x * cell, y * cell, cell, cell);
    }
  }
  const pat = document.createElement('canvas').getContext('2d').createPattern(tile, 'repeat');
  _ditherCache.set(key, pat);
  return pat;
}
// Global Chart.js bar renderer: pattern-cached 120fps dithercn BarChart
// (4-band ordered Bayer ramp + soft base tint + crisp 2px solid cap + hover spotlight & dim).
const ditherBarsPlugin = {
  id: 'ditherBars',
  afterDatasetsDraw(ch) {
    const a = ch.chartArea; if (!a) return;
    const g = ch.ctx;
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const plotH = Math.max(1, a.bottom - a.top);
    const activeEls = (ch.tooltip && ch.tooltip.getActiveElements && ch.tooltip.getActiveElements()) || [];
    const activeIdx = activeEls.length ? activeEls[0].index : -1;
    const hoverDs = ch._hoverDs != null ? ch._hoverDs : -1;
    g.save();
    g.beginPath(); g.rect(a.left, a.top - 2, a.right - a.left, a.bottom - a.top + 4); g.clip();
    ch.data.datasets.forEach((ds, dsIdx) => {
      if (!ds._dither || !ch.isDatasetVisible(dsIdx)) return;
      const meta = ch.getDatasetMeta(dsIdx);
      if (!meta || meta.type !== 'bar') return;
      const stacked = !!ds.stack;
      const dsDimmed = hoverDs >= 0 && hoverDs !== dsIdx;
      meta.data.forEach((bar, i) => {
        if (!bar || bar.skip) return;
        const spec = typeof ds._dither === 'function' ? ds._dither(i) : ds._dither;
        if (!spec) return;
        const col = resolveCssColor(spec.color);
        const p = bar.getProps(['x', 'y', 'base', 'width'], false);
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.base) || !p.width) return;
        let top = Math.min(p.y, p.base);
        let bot = Math.max(p.y, p.base);
        if (stacked && bot - top > 4) bot -= 2; // clean 2px surface gap between stacked segments
        const bh = bot - top;
        if (bh < 1) return;
        const left = p.x - p.width / 2;
        const barW = p.width;
        const cell = barW < 10 ? 2 : 3;
        const isHovered = activeIdx >= 0 && i === activeIdx && !dsDimmed;
        const isDimmed = dsDimmed || (activeIdx >= 0 && i !== activeIdx);
        const level = isHovered ? Math.min(1, (spec.level ?? 0.8) + 0.2) : (spec.level ?? 0.8);
        const floor = isHovered ? Math.min(0.85, (spec.floor ?? 0.24) + 0.18) : Math.max(0.2, spec.floor ?? 0.24);
        const variant = spec.variant || 'gradient';

        g.save();
        g.globalAlpha = isDimmed ? 0.28 : 1;
        // Subtle solid tint behind Bayer dots so short/narrow bars always keep an unmistakable silhouette
        g.fillStyle = alpha(col, isHovered ? (isDark ? 0.34 : 0.26) : (variant === 'hatched' ? (isDark ? 0.24 : 0.2) : (isDark ? 0.17 : 0.14)));
        g.fillRect(left, top, barW, bh);

        if (variant === 'hatched' || variant === 'dotted') {
          g.fillStyle = ditherPattern(col, level, { cell, variant });
          g.fillRect(left, top, barW, bh);
        } else {
          // 4 quantized dithercn Bayer tone bands using cached CanvasPatterns (phase-locked & 120fps)
          const bands = 4;
          const fadeH = Math.max(cell * 4, spec.localFade ? bh : Math.min(bh, plotH * 0.78));
          const stepH = fadeH / bands;
          for (let b = 0; b < bands; b++) {
            const by0 = top + b * stepH;
            const by1 = b === bands - 1 ? bot : Math.min(bot, top + (b + 1) * stepH);
            if (by1 <= by0) continue;
            const tone = level + (floor - level) * (b / (bands - 1));
            g.fillStyle = ditherPattern(col, tone, { cell });
            g.fillRect(left, by0, barW, by1 - by0);
          }
        }
        // Crisp solid top cap (dithercn BarChart signature — brighter & 3px on hover)
        if (isHovered) {
          g.shadowColor = alpha(col, isDark ? 0.65 : 0.38);
          g.shadowBlur = isDark ? 10 : 6;
        }
        g.fillStyle = col;
        g.fillRect(left, top, barW, Math.min(isHovered ? 3 : 2, bh));
        g.restore();
      });
    });
    g.restore();
  },
};
// dithercn AreaChart: stepped Bayer contour bands hugging under the line + subtle colored bloom + left-to-right sweep.
function ditherAreaPlugin({ color, level = 0.625, cell = 3, datasetIndex = 0, intraday = false }) {
  const BANDS = [
    { depth: 0.06, share: 1.0 },
    { depth: 0.16, share: 0.78 },
    { depth: 0.32, share: 0.52 },
    { depth: 0.55, share: 0.30 },
    { depth: 1.00, share: 0.14 },
  ];
  const bandTone = (depthFrac) => {
    for (const b of BANDS) if (depthFrac <= b.depth) return level * b.share;
    return level * 0.12;
  };
  return {
    id: 'ditherArea',
    beforeDatasetsDraw(ch) {
      const { ctx: g, chartArea: a, scales } = ch;
      const meta = ch.getDatasetMeta(datasetIndex);
      if (!a || !meta || !meta.data || !meta.data.length || !ch.isDatasetVisible(datasetIndex)) return;
      const col = typeof color === 'function' ? color() : resolveCssColor(color);
      const baseY = a.bottom;
      const plotW = Math.max(1, a.right - a.left);
      const plotH = Math.max(1, a.bottom - a.top);
      const prog = ch._areaProg != null ? ch._areaProg : 1;
      const clipW = plotW * prog;
      if (clipW < 1) return;
      const gxStart = Math.floor(a.left / cell);
      const gxEnd = Math.ceil((a.left + clipW) / cell);
      g.save();
      g.beginPath(); g.rect(a.left, a.top, clipW, a.bottom - a.top); g.clip();
      g.fillStyle = col;
      if (intraday) {
        const xScale = scales.x, yScale = scales.y;
        const raw = ch.data.datasets[datasetIndex].data || [];
        for (let gx = gxStart; gx < gxEnd; gx++) {
          const px = gx * cell + cell * 0.5;
          const m = Math.floor(xScale.getValueForPixel(px));
          if (m < 0 || m >= raw.length) continue;
          const pt = raw[m]; const el = meta.data[m];
          if (!pt || pt.y == null || (el && el.skip)) continue;
          const topY = el && Number.isFinite(el.y) ? el.y : yScale.getPixelForValue(pt.y);
          const gyTop = Math.floor(topY / cell);
          const gyBot = Math.floor(baseY / cell);
          for (let gy = gyTop; gy < gyBot; gy++) {
            const depthFrac = Math.max(0, (gy * cell - topY) / plotH);
            if (bandTone(depthFrac) > bayerAt(gx, gy)) g.fillRect(gx * cell, gy * cell, cell, cell);
          }
        }
      } else {
        const pts = meta.data.map((el, i) => ({ x: el.x, y: el.y, skip: el.skip || ch.data.datasets[datasetIndex].data[i] == null }));
        for (let i = 0; i < pts.length - 1; i++) {
          const p0 = pts[i], p1 = pts[i + 1];
          if (p0.skip || p1.skip || !Number.isFinite(p0.x) || !Number.isFinite(p1.x)) continue;
          const x0 = Math.max(a.left, p0.x), x1 = Math.min(a.left + clipW, p1.x);
          if (x1 <= x0) continue;
          const s0 = Math.floor(x0 / cell), s1 = Math.ceil(x1 / cell);
          const dx = Math.max(1e-4, p1.x - p0.x);
          for (let gx = s0; gx < s1; gx++) {
            const px = gx * cell + cell * 0.5;
            if (px < x0 || px > x1) continue;
            const t = Math.max(0, Math.min(1, (px - p0.x) / dx));
            const topY = p0.y + (p1.y - p0.y) * t;
            const gyTop = Math.floor(topY / cell);
            const gyBot = Math.floor(baseY / cell);
            for (let gy = gyTop; gy < gyBot; gy++) {
              const depthFrac = Math.max(0, (gy * cell - topY) / plotH);
              if (bandTone(depthFrac) > bayerAt(gx, gy)) g.fillRect(gx * cell, gy * cell, cell, cell);
            }
          }
        }
      }
      g.restore();
    },
    afterDatasetsDraw(ch) {
      // Subtle colored bloom along the top line (dithercn bloom="low")
      const meta = ch.getDatasetMeta(datasetIndex);
      const a = ch.chartArea;
      if (!a || !meta || !meta.data || !meta.data.length || !ch.isDatasetVisible(datasetIndex)) return;
      const col = typeof color === 'function' ? color() : resolveCssColor(color);
      const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
      const prog = ch._areaProg != null ? ch._areaProg : 1;
      const clipW = Math.max(0, (a.right - a.left) * prog);
      const g = ch.ctx;
      g.save();
      g.beginPath(); g.rect(a.left, a.top - 4, clipW, a.bottom - a.top + 8); g.clip();
      g.strokeStyle = col;
      g.lineWidth = intraday ? 1.9 : 2;
      g.lineJoin = 'round'; g.lineCap = 'round';
      g.shadowColor = alpha(col, isDark ? 0.55 : 0.3);
      g.shadowBlur = isDark ? 10 : 6;
      g.beginPath();
      let open = false;
      const raw = ch.data.datasets[datasetIndex].data || [];
      meta.data.forEach((el, i) => {
        const v = raw[i];
        const miss = !el || el.skip || v == null || (typeof v === 'object' && v.y == null) || !Number.isFinite(el.x) || !Number.isFinite(el.y);
        if (miss) { open = false; return; }
        if (!open) { g.moveTo(el.x, el.y); open = true; }
        else g.lineTo(el.x, el.y);
      });
      g.stroke();
      g.restore();
    },
  };
}
let _ditherAnimRaf = 0;
let _skipNextDitherAnim = false;
function drawDitherCanvases(root = view, { animate = false } = {}) {
  if (!root) return;
  if (_ditherAnimRaf) { cancelAnimationFrame(_ditherAnimRaf); _ditherAnimRaf = 0; }
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';

  const drawRingAt = (cv, prog) => {
    const r = cv.getBoundingClientRect();
    const size = Math.max(54, Math.round(r.width || 84));
    const pct = Math.max(0, Math.min(1, parseFloat(cv.dataset.ring) || 0)) * prog;
    const hasVal = cv.dataset.has !== '0';
    const col = resolveCssColor(cv.dataset.color);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (cv.width !== size * dpr || cv.height !== size * dpr) { cv.width = size * dpr; cv.height = size * dpr; }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, size, size);

    const cell = 2;
    const count = 40;
    const cx = size / 2, cy = size / 2;
    const thickness = Math.max(8, Math.round((size * 0.14) / cell) * cell);
    const outer = size / 2 - cell - 2;
    const inner = outer - thickness;
    const middle = outer - thickness / 2;
    const stepDeg = 360 / count;
    const gapDeg = (2 / middle) * (180 / Math.PI);
    const filled = hasVal ? pct * count : 0;
    const active = hasVal && pct > 0 ? Math.min(count, Math.ceil(filled - 1e-6)) : 0;

    const sectorPath = (radIn, radOut, fromDeg, toDeg) => {
      const a0 = ((fromDeg - 90) * Math.PI) / 180;
      const a1 = ((toDeg - 90) * Math.PI) / 180;
      g.beginPath();
      g.arc(cx, cy, radOut, a0, a1, false);
      g.arc(cx, cy, radIn, a1, a0, true);
      g.closePath();
    };

    g.fillStyle = alpha(col, isDark ? 0.16 : 0.13);
    for (let i = 0; i < count; i++) {
      sectorPath(inner, outer, i * stepDeg + gapDeg / 2, (i + 1) * stepDeg - gapDeg / 2);
      g.fill();
    }
    if (active > 0) {
      g.save();
      g.shadowColor = alpha(col, isDark ? 0.55 : 0.28);
      g.shadowBlur = isDark ? 9 : 5;
      g.fillStyle = alpha(col, isDark ? 0.22 : 0.12);
      for (let i = 0; i < active; i++) {
        const from = i * stepDeg + gapDeg / 2;
        const partial = i === active - 1 ? Math.max(0.2, filled - i) : 1;
        const to = from + (stepDeg - gapDeg) * Math.min(1, partial);
        sectorPath(inner, i === active - 1 ? outer + cell : outer, from, to);
        g.fill();
      }
      g.restore();

      for (let i = 0; i < active; i++) {
        const isHead = i === active - 1;
        const from = i * stepDeg + gapDeg / 2;
        const partial = isHead ? Math.max(0.2, filled - i) : 1;
        const to = from + (stepDeg - gapDeg) * Math.min(1, partial);
        const radOut = isHead ? outer + cell : outer;
        const level = isHead ? 1 : Math.max(9 / 16, 1 - (active - 1 - i) * (1 / 16));
        sectorPath(inner, radOut, from, to);
        g.fillStyle = isHead ? col : ditherPattern(col, level, { cell });
        g.fill();
      }
    }
  };

  const drawBarAt = (cv, prog) => {
    const parent = cv.parentElement; if (!parent) return;
    const r = parent.getBoundingClientRect(); if (!r.width || !r.height) return;
    const cell = 3;
    const gw = Math.max(1, Math.ceil(r.width / cell));
    const gh = Math.max(1, Math.ceil(r.height / cell));
    if (cv.width !== gw || cv.height !== gh) { cv.width = gw; cv.height = gh; }
    const ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, gw, gh);
    const pct = Math.max(0, Math.min(1, parseFloat(cv.dataset.pct) || 0)) * prog;
    const fillEnd = Math.round(gw * pct);
    if (fillEnd <= 0) return;
    ctx.fillStyle = resolveCssColor(cv.dataset.color);
    const fadeCells = 36;
    for (let gx = 0; gx < fillEnd; gx++) {
      const distFromEdge = fillEnd - 1 - gx;
      const frac = Math.min(1, distFromEdge / fadeCells);
      const tone = distFromEdge === 0 ? 1 : (1 - frac * (11 / 16));
      for (let gy = 0; gy < gh; gy++) if (tone > bayerAt(gx, gy)) ctx.fillRect(gx, gy, 1, 1);
    }
  };

  const drawDonutAt = (cv, prog, state = null) => {
    const slices = JSON.parse(cv.dataset.slices || '[]').filter((s) => s.v > 0);
    const total = slices.reduce((a, s) => a + s.v, 0);
    if (!total) return;
    const size = 156, cell = 3;
    const side = Math.floor(size / cell); // 52x52 Bayer grid
    if (cv.width !== side || cv.height !== side) { cv.width = side; cv.height = side; }
    const ctx = cv.getContext('2d');
    const img = ctx.createImageData(side, side);
    const d = img.data;
    const popMax = 2.2; // cell units outward pop (~6.5px) on active slice
    const outer = side / 2 - popMax - 1;
    const inner = Math.round(outer * 0.62);
    const TAU = Math.PI * 2;
    const maxAngle = TAU * prog;
    const activeIdx = state ? state.activeIdx : -1;
    const activeMix = state ? state.mix : 0;
    let ang = 0;
    const geom = slices.map((s, idx) => {
      const from = ang; ang += (s.v / total) * TAU;
      const mid = (from + ang) / 2;
      const isAct = idx === activeIdx;
      const pop = isAct && !reduceMotion() ? popMax * activeMix : 0;
      return {
        idx, from, to: ang, mid,
        ox: Math.sin(mid) * pop,
        oy: -Math.cos(mid) * pop,
        rgb: colorRgb(s.color),
        fill: s.fill || 'gradient',
      };
    });
    const nearRay = (dx, dy, a, half) => {
      const sx = Math.sin(a), sy = -Math.cos(a);
      const along = dx * sx + dy * sy;
      return along > -half && Math.abs(dx * sy - dy * sx) < half;
    };
    // Render dimmed slices first, then active popped slice on top so pop-out never clips behind neighbors
    const order = activeIdx >= 0
      ? [...geom.filter((g) => g.idx !== activeIdx), ...geom.filter((g) => g.idx === activeIdx)]
      : geom;
    for (const sl of order) {
      const isAct = sl.idx === activeIdx;
      const isDim = activeIdx >= 0 && !isAct;
      const alphaScale = isDim ? (1 - 0.68 * activeMix) : 1;
      for (let y = 0; y < side; y++) {
        for (let x = 0; x < side; x++) {
          const dx = x + 0.5 - side / 2 - sl.ox;
          const dy = y + 0.5 - side / 2 - sl.oy;
          const rad = Math.hypot(dx, dy);
          if (rad >= outer || rad < inner) continue;
          let a = Math.atan2(dx, -dy); if (a < 0) a += TAU;
          if (a > maxAngle || a < sl.from || a >= sl.to) continue;
          if (geom.length > 1 && (nearRay(dx, dy, sl.from, 0.45) || nearRay(dx, dy, sl.to, 0.45))) continue;
          const edge = geom.length > 1 && (nearRay(dx, dy, sl.from, 1.35) || nearRay(dx, dy, sl.to, 1.35));
          const outline = outer - rad < 1.05 || rad - inner < 1.05 || edge;
          const depth = (outer - rad) / Math.max(1, outer - inner);
          let on = outline;
          if (!on) {
            const boost = isAct ? 0.22 * activeMix : 0;
            if (sl.fill === 'hatched') on = ((x + y) % 4 === 3) || (isAct && activeMix > 0.5 && (x + y) % 4 === 1);
            else if (sl.fill === 'dotted') on = ((y & 1) === 0 && ((x + (y >> 1)) & 1) === 0) || (isAct && activeMix > 0.5 && ((x + y) & 1) === 0);
            else on = Math.min(1, 3 / 16 + (13 / 16) * Math.pow(1 - depth, 1.35) + boost) > bayerAt(x, y);
          }
          const i = (y * side + x) * 4;
          if (on) {
            d[i] = sl.rgb[0]; d[i + 1] = sl.rgb[1]; d[i + 2] = sl.rgb[2]; d[i + 3] = Math.round(255 * alphaScale);
          } else {
            // Subtle base tint inside each slice so patterns stay solid & legible on light/dark backgrounds
            const tintA = Math.round((isAct ? 64 : 36) * alphaScale);
            if (tintA > d[i + 3]) {
              d[i] = sl.rgb[0]; d[i + 1] = sl.rgb[1]; d[i + 2] = sl.rgb[2]; d[i + 3] = tintA;
            }
          }
        }
      }
    }
    ctx.putImageData(img, 0, 0);
  };

  const bindDonutInteractive = (cv) => {
    if (cv._donutBound) return;
    cv._donutBound = true;
    const wrap = cv.closest('.ring');
    const centerEl = wrap && wrap.querySelector('.donut-center');
    const rowBtns = wrap ? [...wrap.querySelectorAll('.ring-row[data-slice]')] : [];
    const slices = JSON.parse(cv.dataset.slices || '[]').filter((s) => s.v > 0);
    const total = slices.reduce((a, s) => a + s.v, 0);
    if (!total) return;
    const defaultVal = centerEl ? centerEl.dataset.defaultVal : '';
    const defaultSub = centerEl ? centerEl.dataset.defaultSub : '';
    const st = { activeIdx: -1, lockedIdx: -1, mix: 0, targetMix: 0, raf: 0 };
    cv._donutState = st;

    const updateCenter = () => {
      if (centerEl) {
        if (st.activeIdx >= 0 && slices[st.activeIdx]) {
          const sl = slices[st.activeIdx];
          centerEl.innerHTML = `<strong style="color:${esc(sl.color)}">${esc(sl.val || hm(sl.v))}</strong><span>${esc(sl.label || '')}${sl.pct != null ? ` · ${sl.pct}%` : ''}</span>`;
        } else {
          centerEl.innerHTML = `<strong>${esc(defaultVal)}</strong><span>${esc(defaultSub)}</span>`;
        }
      }
      rowBtns.forEach((b) => {
        const idx = +b.dataset.slice;
        const on = st.activeIdx === idx;
        b.classList.toggle('is-active', on);
        b.classList.toggle('is-dim', st.activeIdx >= 0 && !on);
        b.setAttribute('aria-pressed', String(st.lockedIdx === idx));
      });
    };

    const animateMix = () => {
      if (st.raf) cancelAnimationFrame(st.raf);
      if (reduceMotion()) {
        st.mix = st.targetMix;
        drawDonutAt(cv, 1, st);
        st.raf = 0;
        return;
      }
      const from = st.mix, to = st.targetMix;
      const t0 = performance.now(), dur = 180;
      const step = (now) => {
        if (!cv.isConnected) { st.raf = 0; return; }
        const raw = Math.min(1, (now - t0) / dur);
        const e = 1 - Math.pow(1 - raw, 3);
        st.mix = from + (to - from) * e;
        drawDonutAt(cv, 1, st);
        if (raw < 1) st.raf = requestAnimationFrame(step);
        else { st.mix = to; if (to === 0) st.activeIdx = -1; st.raf = 0; }
      };
      st.raf = requestAnimationFrame(step);
    };

    const setActive = (idx) => {
      if (idx >= 0) {
        st.activeIdx = idx;
        st.targetMix = 1;
      } else {
        st.targetMix = 0;
        if (reduceMotion()) st.activeIdx = -1;
      }
      updateCenter();
      animateMix();
    };

    const sliceAtPoint = (e) => {
      const r = cv.getBoundingClientRect();
      if (!r.width || !r.height) return -1;
      const dx = e.clientX - (r.left + r.width / 2);
      const dy = e.clientY - (r.top + r.height / 2);
      const rad = Math.hypot(dx, dy) / (r.width / 2);
      if (rad < 0.45 || rad > 1.02) return -1;
      let a = Math.atan2(dx, -dy); if (a < 0) a += Math.PI * 2;
      let acc = 0;
      for (let i = 0; i < slices.length; i++) {
        acc += (slices[i].v / total) * Math.PI * 2;
        if (a <= acc) return i;
      }
      return slices.length - 1;
    };

    const canHover = matchMedia('(hover: hover) and (pointer: fine)').matches;
    if (canHover) {
      cv.addEventListener('pointermove', (e) => {
        if (st.lockedIdx >= 0) return;
        const hit = sliceAtPoint(e);
        cv.style.cursor = hit >= 0 ? 'pointer' : '';
        if (hit !== (st.targetMix > 0 ? st.activeIdx : -1)) setActive(hit);
      });
      cv.addEventListener('pointerleave', () => {
        cv.style.cursor = '';
        if (st.lockedIdx < 0 && st.targetMix > 0) setActive(-1);
      });
    }
    cv.addEventListener('click', (e) => {
      const hit = sliceAtPoint(e);
      if (hit < 0) { st.lockedIdx = -1; setActive(-1); return; }
      st.lockedIdx = st.lockedIdx === hit ? -1 : hit;
      setActive(st.lockedIdx);
    });
    rowBtns.forEach((b) => {
      const idx = +b.dataset.slice;
      if (canHover) {
        b.addEventListener('pointerenter', () => { if (st.lockedIdx < 0) setActive(idx); });
        b.addEventListener('pointerleave', () => { if (st.lockedIdx < 0) setActive(-1); });
      }
      b.addEventListener('click', () => {
        st.lockedIdx = st.lockedIdx === idx ? -1 : idx;
        setActive(st.lockedIdx);
      });
    });
  };

  // Trend sparklines draw once immediately (removed decorative corner dot noise)
  root.querySelectorAll('canvas.ro-trend').forEach((cv) => {
    const r = cv.getBoundingClientRect(); if (!r.width || !r.height) return;
    const vals = JSON.parse(cv.dataset.vals || '[]');
    const nums = vals.filter((v) => v != null);
    if (nums.length < 2) return;
    const col = resolveCssColor(cv.dataset.color);
    const goal = cv.dataset.goal ? parseFloat(cv.dataset.goal) : null;
    const W = Math.round(r.width), H = Math.round(r.height);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    cv.width = W * dpr; cv.height = H * dpr;
    const g = cv.getContext('2d');
    g.scale(dpr, dpr);
    g.clearRect(0, 0, W, H);
    let lo = Math.min(...nums), hi = Math.max(...nums);
    if (goal != null && Number.isFinite(goal)) { lo = Math.min(lo, goal); hi = Math.max(hi, goal); }
    const span = hi - lo || 1;
    const topPad = 7, floorPad = H * 0.26;
    const xAt = (i) => (i / Math.max(1, vals.length - 1)) * W;
    const yAt = (v) => topPad + (1 - (v - lo) / span) * (H - topPad - floorPad);
    const cell = 3;
    const BANDS = [10 / 16, 6 / 16, 3 / 16, 1 / 16];
    const BAND_DEPTH = 7;
    g.fillStyle = col;
    for (let i = 0; i < vals.length - 1; i++) {
      if (vals[i] == null || vals[i + 1] == null) continue;
      const x0 = xAt(i), x1 = xAt(i + 1), y0 = yAt(vals[i]), y1 = yAt(vals[i + 1]);
      const gx0 = Math.floor(x0 / cell), gx1 = Math.ceil(x1 / cell);
      const dx = Math.max(1e-4, x1 - x0);
      for (let gx = gx0; gx < gx1; gx++) {
        const px = gx * cell + cell * 0.5;
        if (px < x0 || px > x1) continue;
        const t = Math.max(0, Math.min(1, (px - x0) / dx));
        const ly = y0 + (y1 - y0) * t;
        const gy0 = Math.floor(ly / cell), gy1 = Math.ceil(H / cell);
        for (let gy = gy0; gy < gy1; gy++) {
          const depth = Math.max(0, gy * cell - ly);
          const bIdx = Math.min(BANDS.length - 1, Math.floor(depth / BAND_DEPTH));
          if (BANDS[bIdx] > bayerAt(gx, gy)) g.fillRect(gx * cell, gy * cell, cell, cell);
        }
      }
    }
    if (goal != null && Number.isFinite(goal)) {
      const gy = Math.round(yAt(goal)) + 0.5;
      g.save(); g.strokeStyle = alpha(css('--text-3'), 0.35); g.setLineDash([2, 3]); g.lineWidth = 1;
      g.beginPath(); g.moveTo(0, gy); g.lineTo(W, gy); g.stroke(); g.restore();
    }
    g.save();
    g.strokeStyle = col; g.lineWidth = 1.6; g.lineJoin = 'round'; g.lineCap = 'round';
    g.shadowColor = alpha(col, isDark ? 0.65 : 0.32);
    g.shadowBlur = isDark ? 10 : 5;
    g.beginPath();
    let pen = false, lastX = 0, lastY = 0;
    vals.forEach((v, i) => {
      if (v == null) { pen = false; return; }
      const x = xAt(i), y = yAt(v);
      if (!pen) { g.moveTo(x, y); pen = true; } else g.lineTo(x, y);
      lastX = x; lastY = y;
    });
    g.stroke();
    const mk = cell * 2;
    g.fillStyle = col;
    g.fillRect(Math.min(lastX, W - mk / 2) - mk / 2, lastY - mk / 2, mk, mk);
    g.restore();
  });

  root.querySelectorAll('canvas.dither-mix').forEach((cv) => {
    const parent = cv.parentElement; if (!parent) return;
    const r = parent.getBoundingClientRect(); if (!r.width || !r.height) return;
    const segs = JSON.parse(cv.dataset.segs || '[]');
    const cell = 3;
    const gw = Math.max(1, Math.ceil(r.width / cell));
    const gh = Math.max(1, Math.ceil(r.height / cell));
    cv.width = gw; cv.height = gh;
    const ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, gw, gh);
    const varMap = { light: '--chartreuse', fair: '--persimmon', very: '--very', still: '--still' };
    const toneMap = { light: 0.72, fair: 0.85, very: 0.94, still: 0.34 };
    let gx0 = 0;
    segs.forEach((s, idx) => {
      const rawEnd = idx === segs.length - 1 ? gw : Math.min(gw, Math.round(gx0 + s.frac * gw));
      const drawEnd = idx < segs.length - 1 && rawEnd - gx0 > 2 ? rawEnd - 1 : rawEnd;
      ctx.fillStyle = css(varMap[s.tone] || '--steps');
      const baseTone = toneMap[s.tone] ?? 0.65;
      for (let gx = gx0; gx < drawEnd; gx++) {
        const tone = gx === drawEnd - 1 ? 1 : baseTone;
        for (let gy = 0; gy < gh; gy++) if (tone > bayerAt(gx, gy)) ctx.fillRect(gx, gy, 1, 1);
      }
      gx0 = rawEnd;
    });
  });

  const rings = [...root.querySelectorAll('canvas.ring-canvas')];
  const bars = [...root.querySelectorAll('canvas.dither-bar')];
  const donuts = [...root.querySelectorAll('canvas.dither-donut')];
  donuts.forEach(bindDonutInteractive);
  const shouldAnim = animate && !reduceMotion() && !_skipNextDitherAnim && (rings.length || bars.length || donuts.length);
  _skipNextDitherAnim = false;
  if (!shouldAnim) {
    rings.forEach((cv) => drawRingAt(cv, 1));
    bars.forEach((cv) => drawBarAt(cv, 1));
    donuts.forEach((cv) => drawDonutAt(cv, 1, cv._donutState));
    return;
  }
  const t0 = performance.now();
  const dur = donuts.length ? 420 : 280;
  const tick = (now) => {
    const raw = Math.min(1, (now - t0) / dur);
    const p = 1 - Math.pow(1 - raw, 3); // strong ease-out
    rings.forEach((cv) => drawRingAt(cv, Math.min(1, (now - t0) / 280 < 1 ? 1 - Math.pow(1 - (now - t0) / 280, 3) : 1)));
    bars.forEach((cv) => drawBarAt(cv, Math.min(1, (now - t0) / 280 < 1 ? 1 - Math.pow(1 - (now - t0) / 280, 3) : 1)));
    donuts.forEach((cv) => drawDonutAt(cv, p, cv._donutState));
    if (raw < 1) _ditherAnimRaf = requestAnimationFrame(tick);
    else _ditherAnimRaf = 0;
  };
  _ditherAnimRaf = requestAnimationFrame(tick);
}
const NF = {}; const nf = (d) => (NF[d] ||= new Intl.NumberFormat('en-IN', { maximumFractionDigits: d, minimumFractionDigits: 0 }));
const fmt = (v, d = 0) => (v == null || Number.isNaN(v) ? '—' : nf(d).format(v));
const ordinal = (n) => { const v = Math.abs(Math.round(+n || 0)), m = v % 100; return `${v}${m >= 11 && m <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][v % 10] || 'th')}`; };
const plural = (n, one, many = `${one}s`) => `${fmt(n)} ${n === 1 ? one : many}`;
const compact = (v) => (Math.abs(v) >= 1000 ? `${nf(1).format(v / 1000)}k` : nf(0).format(v));
const hm = (m) => (m == null ? '—' : `${Math.floor(m / 60)}h ${String(Math.round(m % 60)).padStart(2, '0')}m`);
const hmSpaced = (m) => (m == null ? '—' : `${Math.floor(m / 60)}\u202fh ${String(Math.round(m % 60)).padStart(2, '0')}\u202fm`);
const clock = (v) => { if (v == null) return '—'; const t = Math.round(v + 720) % 1440; return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; };
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DOWL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const dd = (d) => new Date(d + 'T00:00:00Z');
const dShort = (d) => { const x = dd(d); return `${x.getUTCDate()} ${MON[x.getUTCMonth()]}`; };
const dLong = (d) => { const x = dd(d); return `${DOW[x.getUTCDay()]} ${x.getUTCDate()} ${MON[x.getUTCMonth()]}`; };
const dFull = (d) => { const x = dd(d); return `${DOWL[x.getUTCDay()]} ${x.getUTCDate()} ${MONL[x.getUTCMonth()]}`; };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Safe markdown for coach replies (escape via marked + DOMPurify; never trust model HTML).
(function initMd() {
  try {
    if (typeof marked !== 'undefined') {
      if (marked.setOptions) marked.setOptions({ gfm: true, breaks: true });
      else if (marked.use) marked.use({ gfm: true, breaks: true });
    }
    if (typeof DOMPurify !== 'undefined' && !DOMPurify.__airHealthHook) {
      DOMPurify.__airHealthHook = true;
      DOMPurify.addHook('afterSanitizeAttributes', (node) => {
        if (node.tagName !== 'A') return;
        const href = node.getAttribute('href') || '';
        if (!/^(https?:|mailto:)/i.test(href)) node.removeAttribute('href');
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
      });
    }
  } catch (_) { /* libs optional at parse time */ }
})();
const mdHtml = (s) => {
  const text = String(s ?? '');
  try {
    let html;
    if (typeof marked !== 'undefined' && typeof marked.parse === 'function') {
      html = marked.parse(text, { async: false });
    } else {
      html = esc(text).replace(/\n/g, '<br>');
    }
    if (typeof DOMPurify !== 'undefined') {
      return DOMPurify.sanitize(html, {
        ALLOWED_TAGS: ['p', 'br', 'strong', 'em', 'b', 'i', 'code', 'pre', 'a', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'blockquote', 'hr', 'span'],
        ALLOWED_ATTR: ['href', 'title', 'target', 'rel', 'class'],
        ALLOW_DATA_ATTR: false,
      });
    }
    return esc(text).replace(/\n/g, '<br>');
  } catch (_) {
    return esc(text).replace(/\n/g, '<br>');
  }
};

async function api(path, opts = {}) {
  const r = await fetch(path, { headers: { 'content-type': 'application/json' }, ...opts });
  if (r.status === 401) { location.href = '/login'; throw new Error('auth'); }
  return r;
}
async function load() {
  D = await (await api('/api/dashboard')).json();
  syncChatStore();
  // A source switch or reimport may change readings for the same date.
  IH.dates = null;
  IH.cache.clear();
  IH.date = null;
}

// ---------------- charts ----------------
// dithercn crosshair guide: crisp dashed vertical line + glowing halo dots on active line datasets.
const guide = { id: 'guide', afterDatasetsDraw(ch) {
  const a = ch.tooltip && ch.tooltip.getActiveElements && ch.tooltip.getActiveElements();
  if (!a || !a.length || ch.config.type === 'doughnut') return;
  const x = a[0].element.x; const { top, bottom } = ch.chartArea; const g = ch.ctx;
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  g.save();
  g.strokeStyle = alpha(C().ink, isDark ? 0.28 : 0.24);
  g.lineWidth = 1;
  g.setLineDash([3, 3]);
  g.beginPath(); g.moveTo(Math.round(x) + 0.5, top); g.lineTo(Math.round(x) + 0.5, bottom); g.stroke();
  g.setLineDash([]);
  // Halo dot on each active line point so values pop cleanly under the crosshair
  for (const act of a) {
    const ds = ch.data.datasets[act.datasetIndex];
    if (!ds || ds._aux || AUX.has(ds.label)) continue;
    const meta = ch.getDatasetMeta(act.datasetIndex);
    if (!meta || meta.type !== 'line' || !act.element || act.element.skip) continue;
    const col = resolveCssColor(ds._tip || ds.borderColor);
    g.fillStyle = alpha(col, isDark ? 0.26 : 0.18);
    g.beginPath(); g.arc(act.element.x, act.element.y, 8, 0, Math.PI * 2); g.fill();
    g.fillStyle = col;
    g.strokeStyle = C().surface;
    g.lineWidth = 2;
    g.beginPath(); g.arc(act.element.x, act.element.y, 4, 0, Math.PI * 2); g.fill(); g.stroke();
  }
  g.restore();
} };
let chartDefaultsSet = false;
function setChartDefaults() {
  const c = C(); const d = Chart.defaults;
  d.font.family = '"Instrument Sans","Avenir Next",system-ui,sans-serif'; d.font.size = 11.5; d.color = c.ink3; d.borderColor = alpha(c.ink, 0.08);
  d.elements.line.borderWidth = 2.2; d.elements.line.borderCapStyle = 'round'; d.elements.line.borderJoinStyle = 'round';
  d.elements.point.radius = 0; d.elements.point.hoverRadius = 4; d.elements.point.hoverBorderWidth = 2; d.elements.point.hoverBorderColor = c.surface;
  d.elements.bar.borderRadius = 3; d.elements.bar.borderSkipped = 'start';
  d.datasets.bar.categoryPercentage = 0.8; d.datasets.bar.barPercentage = 0.9;
  const t = d.plugins.tooltip;
  Object.assign(t, { backgroundColor: c.tipBg, titleColor: c.tipInk, bodyColor: c.tipInk, padding: { x: 12, y: 9 }, cornerRadius: 9, caretSize: 0, caretPadding: 12,
    titleFont: { weight: '600', size: 12 }, bodyFont: { size: 12 }, titleMarginBottom: 6, bodySpacing: 5, boxWidth: 9, boxHeight: 9, boxPadding: 6, usePointStyle: true, multiKeyBackground: 'transparent' });
  t.animation = { duration: 110, easing: 'easeOutQuart' };
  d.plugins.legend.display = false;
  chartDefaultsSet = true;
}
const xScale = (extra = {}) => ({ grid: { display: false }, border: { display: false }, ticks: { maxTicksLimit: 7, maxRotation: 0, autoSkipPadding: 14, padding: 6 }, ...extra });
const yScale = (extra = {}) => { const { ticks, grid, ...rest } = extra; return { border: { display: false }, grid: { color: alpha(C().ink, 0.08), drawTicks: false, ...(grid || {}) }, ticks: { padding: 8, maxTicksLimit: 5, ...(ticks || {}) }, ...rest }; };
function destroyCharts() {
  charts.forEach((c) => {
    if (c._areaRaf) { cancelAnimationFrame(c._areaRaf); c._areaRaf = 0; }
    c.destroy();
  });
  charts = [];
  IH.chart = null;
}
// Reference lines (goal, usual range) don't count as data: a panel with only those shows a quiet empty state.
const AUX = new Set(['Goal', 'Usual high', 'Usual low']);
const hasValue = (v) => (Array.isArray(v) ? v.some(hasValue) : v && typeof v === 'object' ? hasValue(v.y) : v != null && Number.isFinite(+v) && v !== '');
function hasChartData(cfg) {
  const ds = (cfg.data && cfg.data.datasets) || [];
  return ds.some((d) => !AUX.has(d.label) && !d._aux && (d.data || []).some((v) => hasValue(v) && (cfg.type !== 'doughnut' || +v > 0)));
}
function pointCount(cfg) { const ds = ((cfg.data && cfg.data.datasets) || []).filter((d) => !AUX.has(d.label) && !d._aux); return Math.max(0, ...ds.map((d) => (d.data || []).filter(hasValue).length)); }
function emptyChart(el, text) {
  const box = el.closest('.chart, .ring') || el.parentElement;
  box.classList.add('is-empty');
  const card = box.closest('.card');
  if (card) card.querySelectorAll('.legend').forEach((l) => { l.hidden = true; if (l.parentElement !== card && !l.parentElement.matches('h2, h3')) l.parentElement.hidden = true; });
  box.innerHTML = `<p class="nodata">${esc(text || 'No data yet')}</p>`;
}
function bindChartLegend(ch, canvasEl) {
  const card = canvasEl && canvasEl.closest('.card');
  if (!card) return;
  const btns = [...card.querySelectorAll('.legend button.leg-btn[data-ds]')];
  if (!btns.length) return;
  const canHover = matchMedia('(hover: hover) and (pointer: fine)').matches;
  btns.forEach((btn) => {
    const idx = +btn.dataset.ds;
    if (!Number.isInteger(idx) || idx < 0 || idx >= ch.data.datasets.length) return;
    if (canHover) {
      btn.addEventListener('pointerenter', () => {
        if (!ch.isDatasetVisible(idx)) return;
        ch._hoverDs = idx;
        ch.draw();
      });
      btn.addEventListener('pointerleave', () => {
        if (ch._hoverDs === idx) { ch._hoverDs = -1; ch.draw(); }
      });
    }
    btn.addEventListener('click', () => {
      const nextVis = !ch.isDatasetVisible(idx);
      ch.setDatasetVisibility(idx, nextVis);
      btn.classList.toggle('is-off', !nextVis);
      btn.setAttribute('aria-pressed', String(nextVis));
      ch._hoverDs = -1;
      ch.update('none');
    });
  });
}
function chart(id, cfg) {
  const el = document.getElementById(id); if (!el) return;
  if (!hasChartData(cfg)) { emptyChart(el, cfg._empty); return; }
  if (cfg.type === 'line' && pointCount(cfg) < 2) { emptyChart(el, 'One reading so far. The trend appears after a few more days.'); return; }
  if (!chartDefaultsSet) setChartDefaults();
  const o = cfg.options || {};
  const isReduced = reduceMotion();
  const hasBar = cfg.type === 'bar' || (cfg.data && cfg.data.datasets || []).some((d) => d.type === 'bar');
  const hasArea = (cfg.plugins || []).some((p) => p && p.id === 'ditherArea');
  const barCount = Math.max(1, (cfg.data && cfg.data.labels && cfg.data.labels.length) || 1);
  const animCfg = isReduced
    ? false
    : (o.animation !== undefined
      ? o.animation
      : hasBar
        ? {
            duration: animMode === 'range' ? 240 : 320,
            easing: 'easeOutQuart',
            delay: (ctx) => (ctx.type === 'data' && ctx.mode === 'default' ? Math.min(180, Math.round(ctx.dataIndex * (180 / barCount))) : 0),
          }
        : { duration: animMode === 'range' ? 220 : 300, easing: 'easeOutQuart' });
  cfg.options = Object.assign({ responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false }, animation: animCfg, layout: { padding: { top: 6 } } }, o,
    { plugins: Object.assign({ legend: { display: false } }, o.plugins || {}) });
  cfg.options.plugins.tooltip = Object.assign({ callbacks: {} }, cfg.options.plugins.tooltip || {});
  const solid = (it) => { const ds = it.dataset; if (ds._tip) return typeof ds._tip === 'function' ? ds._tip(it.dataIndex) : ds._tip; if (ds.type === 'line' || cfg.type === 'line') return ds.borderColor; return Array.isArray(ds.backgroundColor) ? ds.backgroundColor[it.dataIndex] : ds.backgroundColor; };
  cfg.options.plugins.tooltip.callbacks = Object.assign({ labelColor: (it) => ({ borderColor: 'transparent', backgroundColor: solid(it), borderWidth: 0, borderRadius: 4 }), title: (items) => (items[0] && items[0].dataIndex != null && cfg._dates ? dLong(cfg._dates[items[0].dataIndex]) : items[0]?.label) }, cfg.options.plugins.tooltip.callbacks);
  cfg.plugins = [ditherBarsPlugin, ...(cfg._noGuide ? [] : [guide]), ...(cfg.plugins || [])];
  const ch = new Chart(el, cfg);
  ch._hoverDs = -1;
  // Smooth left-to-right Bayer contour sweep for ditherArea charts (dithercn AreaChart signature)
  if (hasArea && !isReduced) {
    ch._areaProg = 0;
    const t0 = performance.now();
    const sweepDur = 360;
    const step = (now) => {
      if (!ch.canvas || !ch.canvas.isConnected) { ch._areaRaf = 0; return; }
      const raw = Math.min(1, (now - t0) / sweepDur);
      ch._areaProg = 1 - Math.pow(1 - raw, 3);
      ch.draw();
      if (raw < 1) ch._areaRaf = requestAnimationFrame(step);
      else { ch._areaProg = 1; ch._areaRaf = 0; }
    };
    ch._areaRaf = requestAnimationFrame(step);
  }
  bindChartLegend(ch, el);
  charts.push(ch);
}
const rows = () => (range ? D.rows.slice(-range) : D.rows);
const labels = (rs) => rs.map((r) => dShort(r.date));
const dates = (rs) => rs.map((r) => r.date);
const legend = (items) => `<span class="legend">${items.map(([kind, color, text, dsIdx]) => (dsIdx != null
  ? `<button type="button" class="leg-btn" data-ds="${dsIdx}" aria-pressed="true" title="Click to toggle · hover to highlight"><i class="${kind}" style="${kind === 'dash' ? `color:${color}` : `background:${color}`}"></i>${text}</button>`
  : `<span><i class="${kind}" style="${kind === 'dash' ? `color:${color}` : `background:${color}`}"></i>${text}</span>`)).join('')}</span>`;

// ---------------- shared bits ----------------
function srcPill() {
  const datesLabel = D.range ? `<small>${dShort(D.range[0])} – ${dShort(D.range[1])}</small>` : '';
  const html = D.isSample ? '<div class="srcline"><i></i><span>Sample data</span></div>'
    : `<div class="srcline real"><i></i><span>Your data${datesLabel}</span></div>`;
  $('#srcpill').setAttribute('aria-label', (D.isSample ? 'Sample data' : 'Your data') + ', open settings');
  $('#srcpill').innerHTML = html + '<svg aria-hidden="true"><use href="/vendor/health-icons.svg#gear-six"/></svg>'; const t = $('#srcpillTop'); if (t) t.innerHTML = html;
}
function rangeSeg() {
  const opts = [[14, '14d'], [30, '30d'], [60, '60d'], [90, '90d'], [0, 'All']];
  return `<div class="seg" id="rangeSeg" role="group" aria-label="Date range"><span class="seg-thumb" aria-hidden="true"></span>${opts.map(([v, l]) => `<button type="button" data-v="${v}" aria-pressed="${v === range}" class="${v === range ? 'on' : ''}">${l}</button>`).join('')}</div>`;
}
function placeThumb(seg, fromX) {
  const th = seg.querySelector('.seg-thumb'); const on = seg.querySelector('button.on'); if (!th || !on) return;
  th.style.width = on.offsetWidth + 'px'; const x = on.offsetLeft - 3; th.style.transform = `translateX(${x}px)`;
  if (fromX != null && fromX !== x && !reduceMotion()) th.animate([{ transform: `translateX(${fromX}px)` }, { transform: `translateX(${x}px)` }], { duration: 180, easing: 'cubic-bezier(.23,1,.32,1)' });
}
function bindRange() {
  const s = $('#rangeSeg'); if (!s) return; placeThumb(s);
  s.onclick = (e) => {
    const b = e.target.closest('button'); if (!b || +b.dataset.v === range) return;
    const th = s.querySelector('.seg-thumb'); const fromX = th ? new DOMMatrix(getComputedStyle(th).transform).m41 : null;
    range = +b.dataset.v; localStorage.setItem('range', range); animMode = 'range'; render({ keepScroll: true });
    const ns = $('#rangeSeg');
    if (ns) { placeThumb(ns, fromX); $('button.on', ns).focus({ preventScroll: true }); }
  };
}
// Quiet week-over-week delta (Fathom-calm). goodUp colours only; arrow carries direction.
function delta(cur, prev, unit = '', goodUp = true, d = 0) {
  if (cur == null || prev == null) return '';
  const diff = cur - prev; const flat = Math.abs(diff) < 1e-9 || fmt(Math.abs(diff), d) === '0';
  if (flat) return '<span class="d-flat">Steady</span><span class="d-vs"> week</span>';
  const up = diff > 0; const good = up === goodUp;
  return `<span class="${up ? 'd-up' : 'd-down'} ${good ? 'good' : 'bad'}">${up ? '↑' : '↓'} ${fmt(Math.abs(diff), d)}${unit}</span><span class="d-vs"> week</span>`;
}
function spark(values, color, { goal } = {}) {
  const v = values.map((x) => (x == null ? null : +x));
  if (v.filter((x) => x != null).length < 2) return '';
  return `<div class="ro-trend-wrap" aria-hidden="true"><canvas class="ro-trend" data-vals='${JSON.stringify(v)}' data-color="${esc(color)}"${goal != null ? ` data-goal="${goal}"` : ''}></canvas></div>`;
}
function readout(label, color, val, unit, sub, sparkline = '') {
  return `<div class="ro"><div class="ro-body"><div class="label"><i style="background:${esc(color)}"></i>${label}</div><div class="val">${val}${unit ? `<small>${unit}</small>` : ''}</div><div class="sub">${sub || ''}</div></div>${sparkline}</div>`;
}
const last = (k) => [...D.rows].reverse().find((r) => r[k] != null);
const tail = (k, n = 14) => D.rows.slice(-n).map((r) => r[k]);
function greet() { const h = +new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone: 'Asia/Kolkata' }).format(new Date()); return h < 12 ? 'morning' : h < 17 ? 'afternoon' : 'evening'; }
const metricColor = (m) => ({ resting_hr: C().heart, hrv: C().hrv, sleep_minutes: C().sleep, steps: C().steps, recovery: C().recov, readiness: C().recov }[m] || C().ink3);
function flagIcon(metric) {
  const tone = metric === 'resting_hr' ? 'var(--heart-ink)' : metric === 'hrv' ? 'var(--hrv)' : metric === 'sleep_minutes' ? 'var(--sleep-ink)' : metric === 'steps' ? 'var(--steps-ink)' : 'var(--recov-ink)';
  const path = metric === 'resting_hr'
    ? '<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>'
    : metric === 'hrv'
      ? '<path d="M3 12h3.5l2-5 3.2 10 2.3-5H21" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>'
      : metric === 'sleep_minutes'
        ? '<path d="M19 14.5A7.5 7.5 0 0 1 9.5 5a7.5 7.5 0 1 0 9.5 9.5z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>'
        : '<path d="M13 3L5.5 13.5h5.5L10 21l8.5-10.5H13z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>';
  return `<span class="flag-ico" style="--flag-tone:${tone}" aria-hidden="true"><svg viewBox="0 0 24 24">${path}</svg></span>`;
}
function divBar(val, maxAbs = 2, goodWhenPos = true) {
  if (val == null || !Number.isFinite(+val)) return '<span class="div-bar" aria-hidden="true"><i class="div-mid"></i></span>';
  const n = +val;
  const mag = Math.min(1, Math.abs(n) / Math.max(0.01, maxAbs));
  const w = Math.max(mag > 0.02 ? 4 : 0, mag * 50);
  const left = n >= 0 ? 50 : 50 - w;
  const cls = Math.abs(n) < 0.05 ? '' : ((n > 0) === goodWhenPos ? 'good' : 'bad');
  return `<span class="div-bar" aria-hidden="true"><i class="div-mid"></i><i class="div-fill ${cls}" style="left:${left.toFixed(1)}%;width:${w.toFixed(1)}%"></i></span>`;
}
function strainMeter(strain, target, acwr, acwrBand) {
  const pct = (v) => Math.max(0, Math.min(100, (v / 21) * 100));
  const sPct = strain != null ? pct(strain) : null;
  const loPct = target ? pct(target.low) : null;
  const hiPct = target ? pct(target.high) : null;
  const tone = !target || strain == null ? 'var(--recov)'
    : strain > target.high ? 'var(--heart)'
    : strain >= target.low ? 'var(--sleep)' : 'var(--steps)';
  const statusTag = target ? (strain != null && strain > target.high ? 'Over target' : strain != null && strain >= target.low ? 'In target' : (target.easyDay ? 'Easy day' : 'Room to push')) : '';
  return `<div class="strain-vis">
    <div class="strain-num"><span class="strain-k">Strain</span><strong>${strain != null ? fmt(strain, 1) : '—'}<small>/21</small></strong></div>
    <div class="strain-meter" style="--strain-tone:${tone}">
      <div class="strain-track" role="img" aria-label="Day strain ${strain != null ? fmt(strain, 1) : 'unrecorded'} out of 21${target ? `, target ${fmt(target.low, 1)} to ${fmt(target.high, 1)}` : ''}">
        ${loPct != null && hiPct != null ? `<i class="strain-zone" style="left:${loPct.toFixed(1)}%;width:${Math.max(4, hiPct - loPct).toFixed(1)}%"></i>` : ''}
        ${sPct != null ? `<i class="strain-fill" style="width:${sPct.toFixed(1)}%"></i><i class="strain-pin" style="left:${sPct.toFixed(1)}%"></i>` : ''}
      </div>
      <div class="strain-scale"><span>0</span>${target ? `<span>Target <b>${fmt(target.low, 1)}–${fmt(target.high, 1)}</b>${statusTag ? ` · ${esc(statusTag)}` : ''}</span>` : '<span></span>'}<span>21</span></div>
    </div>
    ${acwr != null ? `<span class="pill ${acwr <= 1.3 && acwr >= 0.8 ? 'real' : 'sample'}"><i></i>Load ${fmt(acwr, 2)} · ${esc(acwrBand)}</span>` : ''}
  </div>`;
}
function ageRuler(fa) {
  if (!fa) return '';
  const d = Number(fa.deltaYears) || 0;
  const pos = Math.max(6, Math.min(94, 50 + (d / 6) * 44));
  const isBad = d > 0.25;
  const chron = fa.chronologicalAge != null ? `${fa.chronologicalAge}y` : 'Baseline';
  return `<div class="age-ruler" role="img" aria-label="Fitness age ${d > 0 ? '+' : ''}${fmt(d, 1)} years vs chronological age">
    <div class="age-track"><i class="age-chron"></i><i class="age-pin${isBad ? ' bad' : ''}" style="left:${pos.toFixed(1)}%"></i></div>
    <div class="age-labels"><span>−6y younger</span><span>${esc(chron)}</span><span>+6y older</span></div>
  </div>`;
}
function flagList(list, emptyText) {
  if (!list.length) return `<p class="calm">${emptyText}</p>`;
  return `<ul class="flags">${list.map((f) => `<li><a class="flag-link" href="#/today?day=${esc(f.date)}">${flagIcon(f.metric)}<span class="d">${dShort(f.date)}</span><span class="ft">${esc(f.text)}</span>${chev(1, 'flag-chev')}</a></li>`).join('')}</ul>`;
}
function coachLink(prompt, label = 'Ask Coach') {
  return `<a class="btn ghost ask-coach-link" href="#/coach?q=${encodeURIComponent(prompt)}">${esc(label)}</a>`;
}

// ---------------- pages ----------------
function lede(ls, rec) {
  const parts = [];
  if (ls) parts.push(`Slept <span class="n" style="color:var(--sleep-ink)">${hmSpaced(ls.sleep_minutes)}</span>${ls.wake_clock != null ? ` · woke <span class="n">${clock(ls.wake_clock)}</span>` : ''}.`);
  if (rec) parts.push(`${rec.recovery_src === 'readiness' ? 'Readiness' : 'Recovery'} <span class="n" style="color:var(--recov-ink)">${rec.recovery}</span>${rec.readiness_state ? ` (${esc(rec.readiness_state)})` : ''}.`);
  if (!ls) parts.unshift('No sleep logged last night.');
  return parts.join(' ');
}
// ---------------- Today (day-scoped, Fathom-like) ----------------
function todayIST() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function addDayISO(iso, n) {
  const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function rowOn(date) { return D.rows.find((r) => r.date === date) || null; }
/** Calendar today in IST when present in the series; otherwise the latest day with data. */
function resolveToday() {
  const t = todayIST();
  if (rowOn(t) || (D.range && t >= D.range[0] && t <= D.range[1])) return { date: t, row: rowOn(t) || { date: t }, isCalendar: true };
  const last = D.rows[D.rows.length - 1];
  return { date: last ? last.date : t, row: last || { date: t }, isCalendar: false };
}
/** Sleep ending this morning: prefer today's sleep row, else yesterday if recent. */
function sleepForToday(date) {
  const today = rowOn(date);
  if (today && today.sleep_minutes != null) return today;
  const y = rowOn(addDayISO(date, -1));
  if (!y || y.sleep_minutes == null) return null;
  const age = (Date.parse(date) - Date.parse(y.date)) / 864e5;
  return age <= 1.5 ? y : null;
}
function chip(label, value, detail) {
  return `<li title="${esc(detail || '')}"><span>${esc(label)}</span><strong>${value}</strong></li>`;
}
function markbar(pct) {
  const w = Math.max(0, Math.min(100, pct || 0));
  return `<div class="markbar" aria-hidden="true"><span style="width:${w.toFixed(1)}%"></span></div>`;
}
function mixBar(parts) {
  const total = parts.reduce((s, p) => s + (p.value || 0), 0);
  if (!total) return '';
  const tones = { very: 'var(--heart)', fair: 'var(--recov)', light: 'var(--steps)', still: 'var(--still)' };
  const maxVal = Math.max(1, ...parts.map((p) => p.value || 0));
  return `<ul class="act-rows" aria-label="Activity breakdown">${parts.filter((p) => p.value > 0).map((p) => {
    const w = Math.max(4, (p.value / maxVal) * 100);
    return `<li><span class="act-k">${esc(p.label)}</span><span class="act-track" aria-hidden="true"><i style="width:${w.toFixed(1)}%;--act-tone:${tones[p.tone] || 'var(--steps)'}"></i></span><span class="act-v">${fmt(p.value)}m</span></li>`;
  }).join('')}</ul>`;
}

/** Pack / merge adjacent stage epochs [{t,s,d}]. */
function packSleepEpochs(segs) {
  if (!segs || !segs.length) return null;
  const out = [];
  for (const g of segs) {
    if (!g || !g.t || !(g.d > 0)) continue;
    const s = Math.max(0, +g.s || 0), d = Math.max(1, Math.round(+g.d));
    const last = out[out.length - 1];
    if (last && last.t === g.t && last.s + last.d === Math.round(s)) last.d += d;
    else out.push({ t: g.t, s: Math.round(s), d });
  }
  return out.length ? out : null;
}
/** Prefer real epoch series from the day row or matching sleep session. */
function sleepEpochsFor(sleep) {
  if (!sleep) return null;
  const fromRow = packSleepEpochs(sleep.sleep_stages);
  if (fromRow) return { epochs: fromRow, source: 'real' };
  const sess = (D.sleep || []).find((s) => s.date === sleep.date && Array.isArray(s.stages) && s.stages.length);
  const fromSess = packSleepEpochs(sess && sess.stages);
  if (fromSess) return { epochs: fromSess, source: 'real' };
  return null;
}
/**
 * Plausible chronological stage sequence from aggregate minutes
 * (when Takeout/HC only shipped totals). Consumes all minutes; early deep, late REM.
 */
function synthSleepEpochs(deep, light, rem, wake) {
  const left = { deep: deep || 0, light: light || 0, rem: rem || 0, wake: wake || 0 };
  const total = left.deep + left.light + left.rem + left.wake;
  if (total <= 0) return null;
  const cycles = Math.max(1, Math.round(total / 90));
  const out = []; let t = 0;
  const emit = (k, n) => {
    n = Math.min(left[k], Math.max(0, Math.round(n)));
    if (n <= 0) return;
    left[k] -= n;
    const last = out[out.length - 1];
    if (last && last.t === k) last.d += n;
    else out.push({ t: k, s: t, d: n });
    t += n;
  };
  emit('wake', Math.min(left.wake, Math.max(1, Math.round((wake || 0) * 0.12))));
  for (let c = 0; c < cycles; c++) {
    const frac = (c + 0.5) / cycles;
    const budget = total / cycles;
    const deepW = frac < 0.5 ? 1.35 : 0.45;
    const remW = frac < 0.35 ? 0.35 : 1.45;
    emit('light', budget * 0.22);
    emit('deep', budget * 0.28 * deepW);
    emit('light', budget * 0.18);
    emit('rem', budget * 0.22 * remW);
    if (c < cycles - 1) emit('wake', budget * 0.08);
  }
  for (const k of ['light', 'deep', 'rem', 'wake']) emit(k, left[k]);
  return out.length ? out : null;
}
/** Apple Health–style hypnogram: X = bed→wake, Y = Awake/REM/Light/Deep lanes. */
function sleepHypnoSvg(epochs, bedClock, wakeClock, totalMin) {
  const W = 420, H = 126;
  const padL = 48, padR = 10, padT = 8, padB = 24;
  const lanes = [
    { t: 'wake', label: 'Awake' },
    { t: 'rem', label: 'REM' },
    { t: 'light', label: 'Light' },
    { t: 'deep', label: 'Deep' },
  ];
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const laneH = plotH / 4, barH = laneH * 0.7;
  const xOf = (m) => padL + (Math.max(0, Math.min(totalMin, m)) / Math.max(1, totalMin)) * plotW;
  const laneY = (i) => padT + i * laneH + (laneH - barH) / 2;
  const laneIx = Object.fromEntries(lanes.map((l, i) => [l.t, i]));
  const labs = lanes.map((l, i) => {
    const y = padT + i * laneH + laneH / 2;
    return `<text class="lane-lab" x="${padL - 6}" y="${y}" dominant-baseline="middle" text-anchor="end">${esc(l.label)}</text>`;
  }).join('');
  const grids = lanes.map((_, i) => (i < 3 ? `<line class="grid" x1="${padL}" x2="${W - padR}" y1="${padT + (i + 1) * laneH}" y2="${padT + (i + 1) * laneH}" />` : '')).join('');
  const rects = epochs.map((g, ei) => {
    const i = laneIx[g.t]; if (i == null) return '';
    const x = xOf(g.s), w = Math.max(2, xOf(g.s + g.d) - x);
    const label = ({ deep: 'Deep', light: 'Light', rem: 'REM', wake: 'Awake' })[g.t] || g.t;
    return `<rect class="${g.t}" data-i="${ei}" x="${x.toFixed(2)}" y="${laneY(i).toFixed(2)}" width="${w.toFixed(2)}" height="${barH.toFixed(2)}" rx="3"><title>${esc(label)} ${hm(g.d)}</title></rect>`;
  }).join('');
  const bedMin = bedClock != null ? Math.round(bedClock + 720) % 1440 : 0;
  const fmtAbs = (abs) => `${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  const ticks = [];
  const pushTick = (off, label, major) => {
    const x = xOf(off);
    ticks.push(`<line class="tick${major ? ' major' : ''}" x1="${x.toFixed(2)}" x2="${x.toFixed(2)}" y1="${H - padB}" y2="${H - padB + (major ? 5 : 3)}" />`);
    if (label) ticks.push(`<text class="axis" x="${x.toFixed(2)}" y="${H - 4}" text-anchor="${off === 0 ? 'start' : off >= totalMin ? 'end' : 'middle'}">${esc(label)}</text>`);
  };
  pushTick(0, bedClock != null ? clock(bedClock) : fmtAbs(bedMin), true);
  const step = Math.max(30, Math.ceil(totalMin / 180) * 30);
  for (let m = step; m < totalMin * 0.86; m += step) pushTick(m, fmtAbs((bedMin + m) % 1440), false);
  pushTick(totalMin, wakeClock != null ? clock(wakeClock) : fmtAbs((bedMin + totalMin) % 1440), true);
  return `<svg class="ts-hypno-svg" viewBox="0 0 ${W} ${H}" data-pad-l="${padL}" data-pad-r="${padR}" data-pad-t="${padT}" data-pad-b="${padB}" data-w="${W}" data-h="${H}" data-total="${totalMin}" data-bed="${bedClock ?? ''}" role="img" aria-label="Sleep stages from bedtime to wake — scrub to inspect" preserveAspectRatio="xMidYMid meet">${labs}${grids}${rects}${ticks.join('')}<line class="scrub-guide" x1="${padL}" x2="${padL}" y1="${padT}" y2="${H - padB}" visibility="hidden" /></svg>`;
}

/** Last-night sleep: real time-axis hypnogram (Apple Health / Fitbit stage timeline). */
function sleepStageStrip(sleep) {
  if (!sleep || sleep.sleep_minutes == null) {
    return `<section class="today-sleep empty" aria-label="Last night sleep">
      <h2 class="section-label">Sleep stages</h2>
      <p class="calm">No sleep recorded. Wear the band to bed to see stages here.</p>
    </section>`;
  }
  const deep = sleep.sleep_deep, light = sleep.sleep_light, rem = sleep.sleep_rem, wake = sleep.sleep_wake;
  const hasStages = [deep, light, rem].some((v) => v != null && v > 0);
  const stageMeta = [
    { key: 'deep', label: 'Deep', tone: 'deep', min: deep || 0 },
    { key: 'light', label: 'Light', tone: 'light', min: light || 0 },
    { key: 'rem', label: 'REM', tone: 'rem', min: rem || 0 },
    { key: 'wake', label: 'Awake', tone: 'wake', min: wake || 0 },
  ];
  const tib = sleep.time_in_bed || (stageMeta.reduce((s, x) => s + x.min, 0)) || sleep.sleep_minutes;
  let epochs = null, epochSource = null;
  if (hasStages) {
    const real = sleepEpochsFor(sleep);
    if (real) { epochs = real.epochs; epochSource = 'real'; }
    else { epochs = synthSleepEpochs(deep, light, rem, wake); epochSource = 'synth'; }
  }
  const span = epochs && epochs.length
    ? Math.max(tib, ...epochs.map((g) => g.s + g.d))
    : tib;
  const bed = clock(sleep.bed_clock);
  const wakeClk = clock(sleep.wake_clock);
  const timing = (sleep.bed_clock != null || sleep.wake_clock != null)
    ? `<span class="ts-timing"><span class="n">${bed}</span><span class="ts-arrow" aria-hidden="true">→</span><span class="n">${wakeClk}</span></span>`
    : '';
  const score = sleep.sleep_score_val != null
    ? `<li><span>${sleep.sleep_score_src === 'estimate' ? 'Score (est.)' : 'Score'}</span><strong class="n">${fmt(sleep.sleep_score_val)}</strong></li>`
    : '';
  const sub = sleep.date ? `Night ending ${esc(dShort(sleep.date))}` : 'Asleep last night';
  const legend = hasStages
    ? stageMeta.filter((x) => x.min > 0).map((x) => `<span><b class="${x.tone}"></b>${esc(x.label)} <em class="n">${hm(x.min)}</em></span>`).join('')
    : `<span><b class="asleep"></b>Asleep <em class="n">${hm(sleep.sleep_minutes)}</em></span>`;
  const note = epochSource === 'synth'
    ? `<p class="ts-note">Estimated stage order from totals</p>`
    : '';
  const idleSleep = `<strong class="idle">—</strong><span>scrub for stage · time</span>`;
  const figure = epochs && epochs.length && sleep.bed_clock != null
    ? `<figure class="ts-hypno">
        <div class="scrub-host" data-scrub="sleep-hypno">${sleepHypnoSvg(epochs, sleep.bed_clock, sleep.wake_clock, span)}</div>
        <p class="scrub-readout" id="sleepScrub" aria-live="polite">${idleSleep}</p>
        <figcaption>${legend}</figcaption>
        ${note}
      </figure>`
    : hasStages
      ? (() => {
          // Fallback chronological strip (no bed clock): widths = duration along time, not % mix.
          const bands = epochs.map((g, ei) => {
            const pct = (g.d / span) * 100;
            const label = ({ deep: 'Deep', light: 'Light', rem: 'REM', wake: 'Awake' })[g.t] || g.t;
            return `<i class="${g.t}" data-i="${ei}" style="width:${pct.toFixed(2)}%" title="${esc(label)} ${hm(g.d)}"></i>`;
          }).join('');
          return `<figure class="ts-stages">
            <div class="scrub-host" data-scrub="sleep-band"><div class="ts-band" role="img" aria-label="Sleep stages along the night — scrub to inspect">${bands}</div></div>
            <p class="scrub-readout" id="sleepScrub" aria-live="polite">${idleSleep}</p>
            <figcaption>${legend}</figcaption>
            ${note}
          </figure>`;
        })()
      : `<figure class="ts-stages classic">
          <div class="ts-band" role="img" aria-label="Time asleep"><i class="asleep" style="width:100%" title="Asleep ${hm(sleep.sleep_minutes)}"></i></div>
          <figcaption>${legend}</figcaption>
        </figure>`;
  return `<section class="today-sleep" aria-label="Last night sleep">
    <div class="ts-head">
      <h2 class="section-label">Sleep stages</h2>
      <p class="ts-sub">${sub}</p>
    </div>
    <ul class="ts-stats">
      <li><span>Asleep</span><strong class="n" style="color:var(--sleep-ink)">${hmSpaced(sleep.sleep_minutes)}</strong></li>
      ${score}
      ${timing ? `<li class="ts-span"><span>Bed → wake</span><strong>${timing}</strong></li>` : ''}
    </ul>
    ${figure}
  </section>`;
}

/**
 * Today steps: hourly bars through the day + cumulative progress vs goal
 * (Apple Fitness / Fitbit activity inspired; open ledger).
 */
function stepsDayStrip(row, goal) {
  const steps = row && row.steps != null ? row.steps : null;
  const hourly = Array.isArray(row && row.steps_hourly) && row.steps_hourly.length === 24
    ? row.steps_hourly.map((n) => Math.max(0, +n || 0))
    : null;
  const pct = steps != null && goal ? Math.min(100, (steps / goal) * 100) : 0;
  const rawPct = steps != null && goal ? Math.round((steps / goal) * 100) : null;
  if (steps == null && !hourly) {
    return `<section class="today-steps empty" aria-label="Movement">
      <h2 class="section-label">Movement</h2>
      <p class="calm">No steps recorded. Wear the band and sync to fill the day.</p>
    </section>`;
  }
  const nowParts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(new Date());
  const nowH = +nowParts.find((x) => x.type === 'hour').value;
  const nowM = +nowParts.find((x) => x.type === 'minute').value;
  const isToday = row.date === todayIST();
  const nowMin = isToday ? nowH * 60 + nowM : 1440;
  const nowHour = Math.floor(nowMin / 60);
  const diffGoal = steps != null && goal ? steps - goal : null;
  const goalSub = diffGoal == null ? '' : (diffGoal >= 0 ? `+${fmt(diffGoal)} over goal` : `${fmt(-diffGoal)} to go`);
  const activeMin = row && row.active_minutes != null ? row.active_minutes : ((row && (row.fairly_active_minutes || 0) + (row.very_active_minutes || 0)) || null);

  let chart = '';
  if (hourly) {
    const peak = Math.max(1, ...hourly);
    const peakHr = hourly.indexOf(peak);
    const bars = hourly.map((n, i) => {
      const h = Math.max(n > 0 ? 5 : 0, (n / peak) * 100);
      const on = i <= nowHour;
      const isPeak = n > 0 && i === peakHr;
      return `<i class="hr${on ? ' on' : ''}${isPeak ? ' peak' : ''}${isToday && i === nowHour ? ' now' : ''}" data-i="${i}" style="--i:${i};height:${h.toFixed(1)}%" title="${String(i).padStart(2, '0')}:00 · ${fmt(n)} steps"></i>`;
    }).join('');
    chart = `<figure class="st-day">
      <div class="scrub-host st-plot" data-scrub="steps-day">
        <div class="st-bars" role="img" aria-label="Steps each hour — scrub to inspect">${bars}</div>
        <div class="st-guide" hidden aria-hidden="true"></div>
      </div>
      <div class="st-axis"><span>00</span><span>06</span><span>12</span><span>18</span>${peak > 0 ? `<span>Peak ${String(peakHr).padStart(2, '0')}:00 (${fmt(peak)})</span>` : '<span>24</span>'}</div>
      <p class="scrub-readout" id="stepsScrub" aria-live="polite"><strong class="idle">—</strong><span>scrub for hour · steps</span></p>
    </figure>`;
  } else {
    // Clean goal progress bar (only show labeled pace marker on calendar today — never an unexplained line on finished days)
    const expected = isToday && goal ? Math.round(goal * (nowMin / 1440)) : null;
    const ahead = steps != null && expected != null ? steps - expected : null;
    const paceText = ahead == null
      ? (diffGoal != null ? (diffGoal >= 0 ? `Goal reached (${rawPct}%)` : `${fmt(-diffGoal)} short of ${fmt(goal)}`) : '')
      : ahead >= 0
        ? `Even pace ${fmt(expected)} by now · <b>+${fmt(ahead)} ahead</b>`
        : `Even pace ${fmt(expected)} by now · <b>${fmt(-ahead)} behind</b>`;
    chart = `<figure class="st-progress">
      <div class="st-track" role="img" aria-label="${rawPct ?? 0} percent of step goal">
        <canvas class="dither-bar" data-pct="${(pct / 100).toFixed(4)}" data-color="var(--steps)" aria-hidden="true"></canvas>
        ${expected != null && goal ? `<i class="st-pace" style="left:${Math.min(100, (expected / goal) * 100).toFixed(1)}%" title="Even pace by now: ${fmt(expected)} steps"></i>` : ''}
      </div>
      <div class="st-prog-meta"><span>${paceText}</span><span>${fmt(goal)} goal</span></div>
    </figure>`;
  }
  return `<section class="today-steps" aria-label="Movement">
    <div class="ts-head">
      <h2 class="section-label">Movement</h2>
      ${rawPct != null ? `<span class="pill ${rawPct >= 100 ? 'real' : 'sample'}"><i></i>${rawPct >= 100 ? `Goal met · ${rawPct}%` : `${rawPct}% of goal`}</span>` : ''}
    </div>
    <div class="mv-stats">
      <div class="mv-stat"><span>Steps</span><strong style="color:var(--steps-ink)">${steps != null ? fmt(steps) : '—'}</strong><small>${esc(goalSub || `Goal ${fmt(goal)}`)}</small></div>
      <div class="mv-stat"><span>Active</span><strong>${activeMin != null ? `${fmt(activeMin)} min` : '—'}</strong><small>${row && row.very_active_minutes != null ? `${fmt(row.very_active_minutes)}m very · ${fmt(row.fairly_active_minutes || 0)}m fair` : 'Moderate + vigorous'}</small></div>
      <div class="mv-stat"><span>${row && row.distance_km != null ? 'Distance' : 'Calories'}</span><strong>${row && row.distance_km != null ? `${fmt(row.distance_km, 2)} km` : (row && row.calories != null ? `${fmt(row.calories)}` : '—')}</strong><small>${row && row.distance_km != null ? (row.calories != null ? `${fmt(row.calories)} kcal` : 'Walked') : 'kcal burned'}</small></div>
    </div>
    ${chart}
  </section>`;
}


/** Shared pointer scrub (desktop + mobile): rAF-throttled, mouse leave clears, touch sticks. */
function bindPointerScrub(el, { onMove, onClear }) {
  if (!el) return;
  let raf = 0, pending = null;
  const schedule = (e) => {
    pending = e;
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      const ev = pending; pending = null;
      if (ev) onMove(ev);
    });
  };
  const clear = () => {
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    pending = null;
    onClear();
  };
  el.style.touchAction = 'none';
  el.onpointermove = schedule;
  el.onpointerdown = (e) => { try { el.setPointerCapture(e.pointerId); } catch (_) {} onMove(e); };
  el.onpointerleave = (e) => { if (e.pointerType === 'mouse') clear(); };
  el.onpointercancel = clear;
}
const STAGE_LABEL = { deep: 'Deep', light: 'Light', rem: 'REM', wake: 'Awake' };
function sleepIdleReadout() {
  const el = document.getElementById('sleepScrub');
  if (el) el.innerHTML = `<strong class="idle">—</strong><span>scrub for stage · time</span>`;
}
function stepsIdleReadout(steps) {
  const el = document.getElementById('stepsScrub');
  if (!el) return;
  if (steps != null) el.innerHTML = `<strong>${fmt(steps)}</strong><span>steps so far</span>`;
  else el.innerHTML = `<strong class="idle">—</strong><span>scrub for hour · steps</span>`;
}
function setSleepReadout(stage, clockLabel, durMin) {
  const el = document.getElementById('sleepScrub'); if (!el) return;
  const tone = stage && STAGE_LABEL[stage] ? stage : '';
  el.innerHTML = `<strong class="${tone}">${esc(STAGE_LABEL[stage] || stage || '—')}</strong><span>${esc(clockLabel)}${durMin != null ? ` · ${hm(durMin)}` : ''}</span>`;
}
/** Map clientX into SVG user space (viewBox). */
function svgUserX(svg, clientX) {
  const ctm = svg.getScreenCTM(); if (!ctm) return null;
  try {
    const pt = svg.createSVGPoint();
    pt.x = clientX; pt.y = 0;
    return pt.matrixTransform(ctm.inverse()).x;
  } catch (_) {
    const r = svg.getBoundingClientRect();
    if (!r.width) return null;
    const vb = (svg.viewBox && svg.viewBox.baseVal) || { width: 640 };
    return ((clientX - r.left) / r.width) * (vb.width || 640);
  }
}
function bindSleepHypnoScrub(epochs, bedClock, totalMin) {
  const host = document.querySelector('[data-scrub="sleep-hypno"]');
  const svg = host && host.querySelector('.ts-hypno-svg');
  if (!host || !svg || !epochs || !epochs.length) return;
  const padL = +(svg.dataset.padL || 48), padR = +(svg.dataset.padR || 10);
  const W = +(svg.dataset.w || 640);
  const plotW = W - padL - padR;
  const guide = svg.querySelector('.scrub-guide');
  const rects = [...svg.querySelectorAll('rect[data-i]')];
  let active = -1;
  const bedMin = bedClock != null ? Math.round(bedClock + 720) % 1440 : 0;
  const absClock = (off) => {
    const abs = (bedMin + Math.max(0, Math.min(totalMin, Math.round(off)))) % 1440;
    return `${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  };
  const applyX = (clientX) => {
    const ux = svgUserX(svg, clientX); if (ux == null) return;
    const frac = (ux - padL) / Math.max(1, plotW);
    const m = Math.max(0, Math.min(totalMin, frac * totalMin));
    let ei = epochs.findIndex((g) => m >= g.s && m < g.s + g.d);
    if (ei < 0) ei = m >= totalMin ? epochs.length - 1 : 0;
    const g = epochs[ei]; if (!g) return;
    // Guide at cursor (clamped to plot)
    const cx = Math.max(padL, Math.min(W - padR, ux));
    if (guide) {
      guide.setAttribute('x1', cx.toFixed(2));
      guide.setAttribute('x2', cx.toFixed(2));
      guide.setAttribute('visibility', 'visible');
    }
    if (ei !== active) {
      active = ei;
      rects.forEach((r) => r.classList.toggle('is-active', +r.dataset.i === ei));
      svg.classList.add('is-scrubbing');
    }
    setSleepReadout(g.t, absClock(m), g.d);
  };
  const clear = () => {
    active = -1;
    if (guide) guide.setAttribute('visibility', 'hidden');
    rects.forEach((r) => r.classList.remove('is-active'));
    svg.classList.remove('is-scrubbing');
    sleepIdleReadout();
  };
  bindPointerScrub(host, { onMove: (e) => applyX(e.clientX), onClear: clear });
}
function bindSleepBandScrub(epochs, span, bedClock) {
  const host = document.querySelector('[data-scrub="sleep-band"]');
  const band = host && host.querySelector('.ts-band');
  if (!host || !band || !epochs || !epochs.length) return;
  const segs = [...band.querySelectorAll('i[data-i]')];
  let active = -1;
  const bedMin = bedClock != null ? Math.round(bedClock + 720) % 1440 : null;
  const applyX = (clientX) => {
    const r = band.getBoundingClientRect(); if (!r.width) return;
    const frac = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    const m = frac * span;
    let ei = epochs.findIndex((g) => m >= g.s && m < g.s + g.d);
    if (ei < 0) ei = m >= span ? epochs.length - 1 : 0;
    const g = epochs[ei]; if (!g) return;
    if (ei !== active) {
      active = ei;
      segs.forEach((s) => s.classList.toggle('is-active', +s.dataset.i === ei));
      band.classList.add('is-scrubbing');
    }
    const clockLabel = bedMin != null
      ? (() => { const abs = (bedMin + Math.round(m)) % 1440; return `${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`; })()
      : hm(Math.round(m));
    setSleepReadout(g.t, clockLabel, g.d);
  };
  const clear = () => {
    active = -1;
    segs.forEach((s) => s.classList.remove('is-active'));
    band.classList.remove('is-scrubbing');
    sleepIdleReadout();
  };
  bindPointerScrub(host, { onMove: (e) => applyX(e.clientX), onClear: clear });
}
function bindStepsDayScrub(hourly, cum, goal, totalSteps) {
  const host = document.querySelector('[data-scrub="steps-day"]');
  if (!host || !hourly || hourly.length !== 24) return;
  const bars = [...host.querySelectorAll('.st-bars i[data-i]')];
  const guide = host.querySelector('.st-guide');
  let active = -1;
  const applyX = (clientX) => {
    const r = host.getBoundingClientRect(); if (!r.width) return;
    const frac = Math.max(0, Math.min(0.999, (clientX - r.left) / r.width));
    const hour = Math.min(23, Math.floor(frac * 24));
    const n = hourly[hour] || 0;
    const c = cum[hour] || 0;
    if (guide) {
      guide.hidden = false;
      guide.style.left = `${((hour + 0.5) / 24) * 100}%`;
    }
    if (hour !== active) {
      active = hour;
      bars.forEach((b) => b.classList.toggle('is-active', +b.dataset.i === hour));
      host.classList.add('is-scrubbing');
    }
    const el = document.getElementById('stepsScrub');
    if (el) {
      const goalBit = goal ? ` · ${Math.min(100, Math.round((c / goal) * 100))}% of goal` : '';
      el.innerHTML = `<strong>${String(hour).padStart(2, '0')}:00</strong><span>${fmt(n)} this hour · ${fmt(c)} cumulative${goalBit}</span>`;
    }
  };
  const clear = () => {
    active = -1;
    if (guide) guide.hidden = true;
    bars.forEach((b) => b.classList.remove('is-active'));
    host.classList.remove('is-scrubbing');
    stepsIdleReadout(totalSteps);
  };
  stepsIdleReadout(totalSteps);
  bindPointerScrub(host, { onMove: (e) => applyX(e.clientX), onClear: clear });
}
/** Wire Today sleep hypnogram + steps scrub after paint. Heart already has ihBindPointer. */
function bindTodayScrubs(sleep, row, goal) {
  // Sleep
  if (sleep && sleep.sleep_minutes != null) {
    const deep = sleep.sleep_deep, light = sleep.sleep_light, rem = sleep.sleep_rem, wake = sleep.sleep_wake;
    const hasStages = [deep, light, rem].some((v) => v != null && v > 0);
    if (hasStages) {
      let epochs = null;
      const real = sleepEpochsFor(sleep);
      if (real) epochs = real.epochs;
      else epochs = synthSleepEpochs(deep, light, rem, wake);
      if (epochs && epochs.length) {
        const tib = sleep.time_in_bed || (epochs.reduce((s, x) => s + x.d, 0)) || sleep.sleep_minutes;
        const span = Math.max(tib, ...epochs.map((g) => g.s + g.d));
        if (document.querySelector('[data-scrub="sleep-hypno"]')) bindSleepHypnoScrub(epochs, sleep.bed_clock, span);
        else if (document.querySelector('[data-scrub="sleep-band"]')) bindSleepBandScrub(epochs, span, sleep.bed_clock);
      }
    }
  }
  // Steps hourly
  const hourly = Array.isArray(row && row.steps_hourly) && row.steps_hourly.length === 24
    ? row.steps_hourly.map((n) => Math.max(0, +n || 0))
    : null;
  if (hourly) {
    const cum = []; let run = 0;
    for (let i = 0; i < 24; i++) { run += hourly[i]; cum.push(run); }
    bindStepsDayScrub(hourly, cum, goal, row && row.steps != null ? row.steps : cum[23]);
  }
}

function gauge(tone, icon, label, value, goal, display, detail, route) {
  const pct = value != null && goal ? Math.max(0, Math.min(1, value / goal)) : 0;
  return `<a class="gauge" href="#/${route}" style="--tone:var(--${tone})">
    <span class="ring-wrap" aria-hidden="true">
      <canvas class="ring-canvas" data-ring="${pct.toFixed(4)}" data-has="${value == null ? '0' : '1'}" data-color="var(--${tone})"></canvas>
      <svg class="ring-ico" viewBox="0 0 24 24"><use href="/vendor/health-icons.svg#${icon}"/></svg>
    </span>
    <span class="gauge-meta">${esc(label)}<strong>${display}</strong><small>${value == null ? 'No reading' : esc(detail)}</small></span>
    ${chev(1, 'chev')}
  </a>`;
}

function pageToday() {
  const latest = resolveToday();
  const requested = new URLSearchParams(location.hash.split('?')[1]).get('day');
  const row = rowOn(requested) || latest.row;
  const date = row.date;
  const index = D.rows.indexOf(row);
  const current = date === latest.date;
  const dayLink = (offset) => {
    const target = index < 0 ? null : D.rows[index + offset];
    const label = `${offset < 0 ? 'Previous' : 'Next'} recorded day`;
    const href = target?.date === latest.date ? '#/today' : target && '#/today?day=' + target.date;
    return href ? `<a class="dp-btn" href="${href}" aria-label="${label}">${chev(offset)}</a>`
      : `<button type="button" disabled class="dp-btn" aria-label="${label}">${chev(offset)}</button>`;
  };
  const goal = D.settings.stepGoal || 10000;
  const sleep = current ? sleepForToday(date) : (row.sleep_minutes != null ? row : null);
  const steps = row.steps != null ? row.steps : null;
  const chips = [];
  const missing = [];
  const push = (label, ok, value, detail) => { if (ok) chips.push(chip(label, value, detail)); else missing.push(label); };

  push('Sleep', sleep && sleep.sleep_minutes != null, sleep ? hm(sleep.sleep_minutes) : '—',
    sleep && sleep.sleep_score != null
      ? `Sleep score ${sleep.sleep_score}`
      : (sleep && sleep.date !== date
        ? `Logged ${dShort(sleep.date)}`
        : (sleep && sleep.sleep_score_val != null ? `Score ${sleep.sleep_score_val} (est.)` : 'Asleep last night')));
  const rec = (row.recovery != null ? row : null) || (sleep && sleep.recovery != null ? sleep : null);
  const recLabel = rec && rec.recovery_src === 'readiness' ? 'Readiness' : 'Recovery';
  push(recLabel, rec && rec.recovery != null, rec ? String(rec.recovery) : '—',
    rec && rec.readiness_state ? rec.readiness_state : (rec && rec.recovery_src === 'readiness' ? 'Daily readiness' : 'From HRV, resting HR and sleep'));
  push('Steps', steps != null, fmt(steps), steps != null ? `${Math.round((steps / goal) * 100)}% of ${fmt(goal)}` : 'No steps yet');
  push('Distance', row.distance_km != null, `${fmt(row.distance_km, 2)} km`, 'Today');
  push('Calories', row.calories != null, fmt(row.calories), 'kcal');
  push('Active minutes', row.active_minutes != null, fmt(row.active_minutes), 'Fairly + very active');
  push('Zone minutes', row.azm != null, fmt(row.azm), 'Active zone minutes');
  push('Resting heart rate', row.resting_hr != null, `${fmt(row.resting_hr, 1)} bpm`, 'From the band');
  const hrv = row.hrv != null ? row : (sleep && sleep.hrv != null ? sleep : null);
  push('HRV', hrv && hrv.hrv != null, `${fmt(hrv && hrv.hrv, 1)} ms`, 'RMSSD during sleep');
  const spo2 = row.spo2_avg != null ? row : (sleep && sleep.spo2_avg != null ? sleep : null);
  push('Blood oxygen', spo2 && spo2.spo2_avg != null, `${fmt(spo2 && spo2.spo2_avg, 1)}%`, 'Overnight average');
  const br = row.breathing_rate != null ? row : (sleep && sleep.breathing_rate != null ? sleep : null);
  push('Breathing rate', br && br.breathing_rate != null, `${fmt(br && br.breathing_rate, 1)} /min`, 'During sleep');
  push('Skin temperature', row.skin_temp_c != null, `${fmt(row.skin_temp_c, 1)}°C`, 'Wrist / skin, not core');
  push('VO₂ max', row.vo2_max != null, fmt(row.vo2_max, 1), 'Demographic estimate');
  if (row.light_minutes != null) push('Lightly active', true, `${fmt(row.light_minutes)} min`, 'Today');
  if (row.fairly_active_minutes != null) push('Fairly active', true, `${fmt(row.fairly_active_minutes)} min`, 'Today');
  if (row.very_active_minutes != null) push('Very active', true, `${fmt(row.very_active_minutes)} min`, 'Today');
  if (row.sedentary_minutes != null) push('Sedentary', true, `${fmt(row.sedentary_minutes)} min`, 'Today');

  const sleepGoal = D.settings.sleepGoalMinutes;
  const sleepDetail = sleep && sleep.date !== date ? 'Logged ' + dShort(sleep.date) : 'Goal ' + hm(sleepGoal);
  const hmData = row.health_monitor || (sleep && sleep.health_monitor) || null;
  const whyData = (rec && rec.recovery_why) || row.recovery_why || null;
  const stTarget = row.strain_target || null;
  const dayTag = row.tag || { sick: false, habits: [] };
  const dayBriefParts = [];
  if (sleep && sleep.sleep_minutes != null) dayBriefParts.push(`Slept ${hm(sleep.sleep_minutes)}${sleep.sleep_perf != null ? ` (${sleep.sleep_perf}% rest)` : ''}`);
  if (rec && rec.recovery != null) dayBriefParts.push(`${recLabel} ${rec.recovery}${rec.readiness_state ? `, ${rec.readiness_state}` : ''}`);
  if (row.strain != null && stTarget) dayBriefParts.push(`Strain ${fmt(row.strain, 1)}/21 (target ${fmt(stTarget.low, 1)}–${fmt(stTarget.high, 1)})`);
  else if (stTarget) dayBriefParts.push(`Suggested strain ${fmt(stTarget.low, 1)}–${fmt(stTarget.high, 1)}`);
  if (steps != null) dayBriefParts.push(`${fmt(steps)} steps (${Math.round((steps / goal) * 100)}% of goal)`);

  const whyPrompt = `Explain my ${recLabel} of ${rec && rec.recovery != null ? rec.recovery : 'today'} on ${dLong(date)} and what I should focus on today.`;
  const whyHtml = whyData ? `<div class="why-panel" id="whyPanel" hidden>
    <div class="why-head"><strong>Why ${esc(recLabel)} is ${rec && rec.recovery != null ? rec.recovery : '—'}</strong>
      <div class="row" style="gap:8px"><span class="pill">${whyData.source === 'readiness' ? 'Google Health' : whyData.source === 'estimate' ? 'EWMA estimate' : 'Calibrating'}</span>${coachLink(whyPrompt)}</div></div>
    ${whyData.excludedFromBaseline ? '<p class="note" style="margin:0 0 10px;color:var(--recov-ink)">Marked unwell — excluded from baselines.</p>' : ''}
    ${whyData.parasympWatch ? '<p class="note" style="margin:0 0 10px">HRV and resting HR both below baseline.</p>' : ''}
    <ul class="why-list">${(whyData.factors || []).map((f) => {
      const zTxt = f.used && f.z != null ? `${f.z >= 0 ? '+' : ''}${f.z}σ` : '—';
      const tone = !f.used ? 'muted' : (f.z >= 0.35 ? 'good' : f.z <= -0.35 ? 'bad' : '');
      return `<li>
        <span class="why-k">${esc(f.label)} <small>${Math.round(f.weight * 100)}%</small></span>
        ${divBar(f.used ? f.z : null, 2.2, true)}
        <span class="why-v">${f.value != null ? `${esc(f.value)} ${esc(f.unit)}` : '—'}${f.baseline != null && f.key !== 'skin_temp_c' ? ` <small>base ${esc(f.baseline)}</small>` : ''}</span>
        <span class="why-z ${tone}">${f.used ? zTxt : esc(f.note || 'Skipped')}</span>
      </li>`;
    }).join('')}</ul>
  </div>` : '';

  const hmOpenDefault = !!(hmData && hmData.multiShift);
  const monitorHtml = hmData && hmData.checked > 0 ? `<div class="why-panel hm-panel" id="hmPanel"${hmOpenDefault ? '' : ' hidden'}>
    <div class="why-head"><strong>Health Monitor</strong>
      <span class="pill ${hmData.allGood ? 'real' : hmData.multiShift ? 'sample' : ''}"><i></i>${hmData.allGood ? `${hmData.inRange} of ${hmData.checked} in personal ±2σ range` : hmData.multiShift ? 'Easy day heads-up' : `${hmData.checked - hmData.inRange} of ${hmData.checked} shifted`}</span></div>
    <ul class="hm-list">${hmData.vitals.map((v) => {
      const pct = v.pos != null ? Math.max(4, Math.min(96, v.pos * 100)) : 50;
      const cls = v.status === 'in_range' ? 'ok' : (v.status === 'high' || v.status === 'low') ? 'out' : 'na';
      const rangeTxt = v.low != null && v.high != null ? `${v.low}–${v.high} ${v.unit}` : (v.status === 'calibrating' ? 'Building baseline' : 'No reading');
      return `<li class="hm-row ${cls}">
        <span class="hm-k">${esc(v.label)}</span>
        <span class="hm-bar" aria-hidden="true"><i class="hm-mid"></i>${v.pos != null ? `<i class="hm-dot" style="left:${pct.toFixed(1)}%"></i>` : ''}</span>
        <span class="hm-v"><b>${v.value != null ? `${v.value} ${esc(v.unit)}` : '—'}</b><small>${esc(rangeTxt)}</small></span>
      </li>`;
    }).join('')}</ul>
    ${hmData.multiShift ? `<p class="note" style="margin:10px 0 0">${esc(hmData.shiftedLabels.join(' · '))}. Two or more vitals shifted beyond your personal range at once — consider extra rest or hydration (wellness signal, not a medical diagnosis).</p>` : ''}
  </div>` : '';

  const normalizeHabits = (raw) => {
    const out = {};
    if (Array.isArray(raw)) { for (const h of raw) out[h] = true; }
    else if (raw && typeof raw === 'object') { for (const [k, v] of Object.entries(raw)) if (v === true || v === false) out[k] = v; }
    return out;
  };
  const expectedDataset = D.isSample ? 'sample' : 'real';
  const expectedClearGen = D.status && Number.isFinite(D.status.clearGen) ? D.status.clearGen : 0;
  const expectedAccountKey = D.status && D.status.accountKey ? D.status.accountKey : 'local';
  const tagQueueKey = `${expectedDataset}:${expectedClearGen}:${expectedAccountKey}:${date}`;
  const existingQueue = tagQueues.get(tagQueueKey);
  const localTag = existingQueue && existingQueue.latestTag
    ? { sick: !!existingQueue.latestTag.sick, habits: { ...existingQueue.latestTag.habits } }
    : { sick: !!dayTag.sick, habits: normalizeHabits(dayTag.habits) };
  const habitCount = Object.keys(localTag.habits).length;
  const tagCount = habitCount + (localTag.sick ? 1 : 0);
  const habitAria = (label, st) => (st === true ? `${label}: Yes (tap for No)` : st === false ? `${label}: No (tap to clear)` : `${label}: Unlogged (tap for Yes)`);
  const chipMarkup = (h) => {
    const st = localTag.habits[h.id];
    const cls = st === true ? ' is-on' : st === false ? ' is-no' : '';
    const mark = st === true ? '<i class="ch-m" aria-hidden="true">✓</i>' : st === false ? '<i class="ch-m" aria-hidden="true">✕</i>' : '';
    return `<button type="button" class="chip${cls}" data-habit="${esc(h.id)}" data-state="${st === true ? 'yes' : st === false ? 'no' : ''}" aria-label="${esc(habitAria(h.label, st))}">${mark}${esc(h.label)}</button>`;
  };
  const checkinHtml = `<details class="card checkin-card"${tagCount ? ' open' : ''}>
    <summary class="disc-sum">
      <span class="disc-title"><b>Day check-in</b><span id="checkinSummary">${localTag.sick ? 'Marked unwell (excluded from baselines)' : (habitCount ? `${habitCount} habit${habitCount === 1 ? '' : 's'} logged` : 'Log habits or exclude an unwell day')}</span></span>
      <span class="disc-right">${tagCount ? `<span class="pill real" id="tagCountPill"><i></i>${tagCount} logged</span>` : '<span class="pill real" id="tagCountPill" hidden><i></i>0 logged</span>'}<svg class="disc-chev" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
    </summary>
    <div class="disc-body">
      <div class="checkin-head">
        <span class="checkin-legend"><span><b>✓</b> Yes</span><span><b>✕</b> No</span><span>Tap to cycle</span></span>
        <button type="button" class="btn ${localTag.sick ? '' : 'ghost'} why-btn" id="sickToggle" aria-pressed="${localTag.sick ? 'true' : 'false'}">${localTag.sick ? 'Marked unwell (excluded)' : 'Mark unwell / exclude'}</button>
      </div>
      <div class="chips" id="habitTags" style="padding:12px 0 0">${(D.habits || []).map(chipMarkup).join('')}</div>
      <output class="tag-status" id="tagStatus" role="status" aria-live="polite"></output>
    </div>
  </details>`;

  view.innerHTML = `<header class="page dayhead">
    <div><h1>${current ? (latest.isCalendar ? 'Today' : 'Latest day') : 'Day summary'}</h1></div>
    <div class="date-tools">${current ? '' : '<a href="#/today">Latest</a>'}
      <div class="daypick" id="todayDaypick">${dayLink(-1)}<button type="button" class="dp-jump" id="todayJumpBtn" aria-expanded="false" aria-haspopup="dialog" title="Jump to any recorded day">${CAL_ICO}<span class="dp-date">${dLong(date)}, ${dd(date).getUTCFullYear()}</span>${CHEV_DN}</button>${dayLink(1)}</div>
    </div>
  </header>
  <div class="daily">
    ${gauge('recov', 'battery-high', recLabel, rec?.recovery, 100, fmt(rec?.recovery), rec?.readiness_state || 'Out of 100', 'sleep')}
    ${gauge('sleep', 'moon-stars', 'Sleep', sleep?.sleep_minutes, sleepGoal, hm(sleep?.sleep_minutes), sleepDetail, 'sleep')}
    ${gauge('steps', 'sneaker-move', 'Steps', steps, goal, fmt(steps), 'Goal ' + fmt(goal), 'activity')}
  </div>
  <div class="day-strip">
    ${strainMeter(row.strain, stTarget, row.acwr, row.acwr_band)}
    <div class="day-actions">
      ${hmData && hmData.checked > 0 ? `<button type="button" class="btn ghost why-btn${hmData.multiShift ? ' is-warn' : ''}" id="hmBtn" aria-expanded="${hmOpenDefault ? 'true' : 'false'}" aria-controls="hmPanel"><span class="dot ${hmData.allGood ? 'ok' : 'warn'}" aria-hidden="true"></span>Vitals ${hmData.inRange}/${hmData.checked}</button>` : ''}
      ${whyData ? '<button type="button" class="btn ghost why-btn" id="whyBtn" aria-expanded="false" aria-controls="whyPanel">Why this number</button>' : ''}
    </div>
  </div>
  ${whyHtml}
  ${monitorHtml}
  ${intradayCard()}
  <div class="grid g2 day-detail">
  ${sleepStageStrip(sleep)}
  <div class="movement">${stepsDayStrip(row, goal)}
  <section class="today-activity" aria-label="Activity mix">
    ${mixBar([
      { label: 'Very', value: row.very_active_minutes || 0, tone: 'very' },
      { label: 'Fair', value: row.fairly_active_minutes || 0, tone: 'fair' },
      { label: 'Light', value: row.light_minutes || 0, tone: 'light' },
      { label: 'Still', value: row.sedentary_minutes || 0, tone: 'still' },
    ])}
  </section></div></div>
  <div class="today-foot">
  ${checkinHtml}
  <details class="today-board" aria-label="Daily readings">
    <summary class="disc-sum">
      <span class="disc-title"><b>All readings</b><span>${chips.length} metrics recorded${missing.length ? ` · ${missing.length} unavailable` : ''}</span></span>
      <svg class="disc-chev" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </summary>
    <div class="disc-body">
      ${chips.length ? `<ul class="signal-chips">${chips.join('')}</ul>` : `<p class="calm">No readings for this day yet.</p>`}
      <p class="missing">${missing.length ? 'No data for ' + missing.join(', ') : ''}</p>
    </div>
  </details></div>`;
  const whyBtn = $('#whyBtn');
  if (whyBtn) whyBtn.onclick = () => {
    const panel = $('#whyPanel'); if (!panel) return;
    const open = panel.hidden;
    panel.hidden = !open;
    whyBtn.setAttribute('aria-expanded', String(open));
  };
  const hmBtn = $('#hmBtn');
  if (hmBtn) hmBtn.onclick = () => {
    const panel = $('#hmPanel'); if (!panel) return;
    const open = panel.hidden;
    panel.hidden = !open;
    hmBtn.setAttribute('aria-expanded', String(open));
  };
  const todayPick = $('#todayDaypick');
  const todayJumpBtn = $('#todayJumpBtn');
  if (todayPick && todayJumpBtn && D.rows.length) {
    mountCalendarPopover(todayPick, todayJumpBtn, {
      selectedDate: date,
      availableDates: D.rows.map((r) => r.date),
      latestDate: latest.date,
      onSelect: (picked) => {
        location.hash = picked === latest.date ? '#/today' : `#/today?day=${picked}`;
      },
    });
  }
  const getTagQueue = () => {
    let q = tagQueues.get(tagQueueKey);
    if (!q) {
      q = { timer: null, inFlight: false, dirty: false, cancelled: false, latestTag: null, initialSick: !!dayTag.sick, lastStatus: null };
      tagQueues.set(tagQueueKey, q);
    }
    return q;
  };
  const setTagStatus = (cls, text) => {
    const st = $('#tagStatus');
    if (st && st.closest('[data-checkin-key]')?.dataset.checkinKey === tagQueueKey) {
      st.className = cls ? `tag-status ${cls}` : 'tag-status';
      st.textContent = text;
    }
  };
  const checkinCardEl = view.querySelector('.checkin-card');
  if (checkinCardEl) checkinCardEl.dataset.checkinKey = tagQueueKey;
  if (existingQueue && existingQueue.lastStatus) setTagStatus(existingQueue.lastStatus.cls, existingQueue.lastStatus.text);
  const syncCheckinMeta = () => {
    const cnt = Object.keys(localTag.habits).length + (localTag.sick ? 1 : 0);
    const sum = $('#checkinSummary');
    if (sum) sum.textContent = localTag.sick ? 'Marked unwell (excluded from baselines)'
      : (Object.keys(localTag.habits).length ? `${Object.keys(localTag.habits).length} habit${Object.keys(localTag.habits).length === 1 ? '' : 's'} logged` : 'Log habits or exclude an unwell day');
    const pill = $('#tagCountPill');
    if (pill) { pill.hidden = !cnt; pill.innerHTML = `<i></i>${cnt} logged`; }
  };
  const flushTagQueue = async (q) => {
    if (q.inFlight || q.cancelled) return;
    if (!q.dirty) return;
    if (D && ((D.isSample ? 'sample' : 'real') !== expectedDataset
        || (D.status && Number.isFinite(D.status.clearGen) ? D.status.clearGen : 0) !== expectedClearGen
        || (D.status && D.status.accountKey ? D.status.accountKey : 'local') !== expectedAccountKey)) {
      q.dirty = false;
      tagQueues.delete(tagQueueKey);
      return;
    }
    q.inFlight = true;
    try {
      while (q.dirty && !q.cancelled) {
        let lastSickChanged = false;
        while (q.dirty && !q.cancelled) {
          q.dirty = false;
          const snap = q.latestTag || { sick: false, habits: {} };
          const payload = {
            date,
            expectedDataset,
            clearGen: expectedClearGen,
            accountKey: expectedAccountKey,
            sick: !!snap.sick,
            habits: { ...snap.habits },
          };
          q.lastStatus = { cls: '', text: 'Saving…' };
          setTagStatus('', 'Saving…');
          const r = await api('/api/day-tag', { method: 'POST', body: JSON.stringify(payload) });
          if (r.status === 409) {
            const j = await r.json().catch(() => ({}));
            q.lastStatus = { cls: 'err', text: j.error || 'Dataset changed — reloading…' };
            setTagStatus('err', q.lastStatus.text);
            tagQueues.delete(tagQueueKey);
            const prevKey = currentChatKey();
            await load();
            if (currentChatKey() !== prevKey || view.querySelector('#habitTags')) {
              _skipNextDitherAnim = true;
              render({ keepScroll: true });
            }
            return;
          }
          if (!r.ok) {
            const j = await r.json().catch(() => ({}));
            throw new Error(j.error || `HTTP ${r.status}`);
          }
          lastSickChanged = payload.sick !== q.initialSick;
          q.initialSick = payload.sick;
        }
        if (q.cancelled) return;
        const prevKey = currentChatKey();
        await load();
        if (currentChatKey() !== prevKey) {
          tagQueues.delete(tagQueueKey);
          _skipNextDitherAnim = true;
          render({ keepScroll: true });
          return;
        }
        if (!q.dirty && !q.cancelled) {
          tagQueues.delete(tagQueueKey);
          if (view.querySelector(`.checkin-card[data-checkin-key="${CSS.escape(tagQueueKey)}"]`)) {
            if (lastSickChanged) {
              _skipNextDitherAnim = true;
              render({ keepScroll: true });
            } else {
              setTagStatus('ok', 'Saved');
            }
          }
        }
      }
    } catch (err) {
      q.dirty = true;
      q.lastStatus = { cls: 'err', text: `Save failed (${err.message || 'network'})` };
      setTagStatus('err', q.lastStatus.text);
    } finally {
      q.inFlight = false;
    }
  };
  const scheduleTagSave = () => {
    const q = getTagQueue();
    q.latestTag = { sick: !!localTag.sick, habits: { ...localTag.habits } };
    q.dirty = true;
    q.lastStatus = { cls: '', text: 'Saving…' };
    syncCheckinMeta();
    setTagStatus('', 'Saving…');
    if (q.timer) clearTimeout(q.timer);
    q.timer = setTimeout(() => { q.timer = null; flushTagQueue(q); }, 220);
  };
  const sickBtn = $('#sickToggle');
  if (sickBtn) sickBtn.onclick = () => {
    localTag.sick = !localTag.sick;
    sickBtn.setAttribute('aria-pressed', String(localTag.sick));
    sickBtn.classList.toggle('ghost', !localTag.sick);
    sickBtn.textContent = localTag.sick ? 'Marked unwell (excluded)' : 'Mark unwell / exclude';
    scheduleTagSave();
  };
  const habWrap = $('#habitTags');
  if (habWrap) habWrap.onclick = (e) => {
    const b = e.target.closest('[data-habit]'); if (!b) return;
    const id = b.dataset.habit;
    const cur = localTag.habits[id];
    const next = cur === undefined ? true : cur === true ? false : undefined;
    if (next === undefined) delete localTag.habits[id];
    else localTag.habits[id] = next;
    const hDef = (D.habits || []).find((x) => x.id === id) || { id, label: id };
    b.classList.toggle('is-on', next === true);
    b.classList.toggle('is-no', next === false);
    b.dataset.state = next === true ? 'yes' : next === false ? 'no' : '';
    b.setAttribute('aria-label', habitAria(hDef.label, next));
    b.innerHTML = `${next === true ? '<i class="ch-m" aria-hidden="true">✓</i>' : next === false ? '<i class="ch-m" aria-hidden="true">✕</i>' : ''}${esc(hDef.label)}`;
    scheduleTagSave();
  };
  initIntraday({ locked: true, date });
  bindTodayScrubs(sleep, row, goal);
}

function pageOverview() {
  const s = D.summary; const lsAny = last('sleep_minutes'); const rec = last('recovery');
  // "Last night" only if the newest sleep is from the last day or two; an old manual log must not read as last night.
  const recent = (r) => r && (Date.parse(D.range[1]) - Date.parse(r.date)) / 864e5 <= 1;
  const ls = recent(lsAny) ? lsAny : null;
  const recLabel = rec ? (rec.recovery_src === 'readiness' ? 'Daily Readiness' : 'Recovery (estimate)') : 'Recovery';
  const c = C();
  view.innerHTML = `
  <header class="page"><div><h1>Good ${greet()}${D.settings.displayName && D.settings.displayName !== "there" ? `, ${esc(D.settings.displayName)}` : ""}</h1><p>Latest data ${dFull(D.range[1])}</p></div>${rangeSeg()}</header>
  <section class="report-sheet" aria-label="Last night">
    <p class="lede">${lede(ls, rec)}</p>
    <div class="readouts">
      ${readout('Sleep', c.sleep, ls ? hm(ls.sleep_minutes) : '—', '', ls && ls.sleep_score_val != null ? (ls.sleep_score != null ? `Score <b>${ls.sleep_score}</b>` : `Score <b>${ls.sleep_score_val}</b> est.`) : ls ? delta(s.sleep_minutes.avg7, s.sleep_minutes.prev7, ' min', true) : lsAny ? `Last ${dShort(lsAny.date)}` : 'No sleep', spark(tail('sleep_minutes'), c.sleep))}
      ${readout(recLabel, c.recov, rec ? rec.recovery : '—', '/100', rec && rec.readiness_state ? `<b>${esc(rec.readiness_state)}</b>` : '', spark(tail('recovery'), c.recov))}
      ${readout('Steps · 7d avg', c.steps, fmt(s.steps.avg7), '', delta(s.steps.avg7, s.steps.prev7, '', true), spark(tail('steps'), c.steps, { goal: D.settings.stepGoal }))}
      ${readout('Resting HR', c.heart, fmt(s.resting_hr.latest, 1), 'bpm', delta(s.resting_hr.avg7, s.resting_hr.prev7, ' bpm', false, 1), spark(tail('resting_hr'), c.heart))}
      ${readout('HRV', c.hrv, fmt(s.hrv.latest, 1), 'ms', delta(s.hrv.avg7, s.hrv.prev7, ' ms', true, 1), spark(tail('hrv'), c.hrv))}
    </div>
  </section>
  <div class="grid split">
    <div class="card"><h2>Recovery &amp; sleep ${legend([['ln', c.recov, recLabel, 0], ['', c.sleep, 'Asleep', 1]])}</h2><div class="chart"><canvas id="c1"></canvas></div></div>
    <div class="card"><h2>Resting HR &amp; HRV ${legend([['ln', c.heart, 'RHR bpm', 0], ['ln', c.hrv, 'HRV ms', 1]])}</h2><div class="chart"><canvas id="c3"></canvas></div></div>
    <div class="card"><h2>What moves Recovery <small>90d next-day · 90% CI</small></h2>
      ${D.impacts && D.impacts.length ? (() => {
        const list = D.impacts.slice(0, 6);
        const maxImp = Math.max(4, ...list.map((x) => Math.abs(x.delta || 0)));
        const best = list.filter((x) => x.delta > 0).sort((a, b) => b.delta - a.delta)[0] || null;
        const drag = list.filter((x) => x.delta < 0).sort((a, b) => a.delta - b.delta)[0] || null;
        const tiles = (best || drag) ? `<div class="imp-summary">
          ${best ? `<div class="imp-tile"><span>Top lift</span><strong class="good">+${fmt(best.delta, 1)} pts</strong><small title="${esc(best.label)}">${esc(best.label)}</small></div>` : ''}
          ${drag ? `<div class="imp-tile"><span>Biggest drag</span><strong class="bad">${fmt(drag.delta, 1)} pts</strong><small title="${esc(drag.label)}">${esc(drag.label)}</small></div>` : ''}
        </div>` : '';
        return `${tiles}<ul class="impact-list">${list.map((x) => `<li>
          <span class="imp-k">${esc(x.label)} <small>${x.yesN}/${x.noN}</small></span>
          ${divBar(x.delta, maxImp, true)}
          <span class="imp-d ${x.tone}">${x.delta >= 0 ? '+' : ''}${fmt(x.delta, 1)}<small> pts</small></span>
        </li>`).join('')}</ul>
        <div class="imp-foot"><span>Associations from your history</span><a class="btn ghost ask-coach-link" href="#/today">Tag habits</a></div>`;
      })()
      : '<p class="calm">Log 4 yes &amp; 4 no days on Today to unlock impacts.</p>'}
    </div>
    <div class="card"><h2>Fitness age ${D.fitnessLevel ? `<span class="pill real"><i></i>VO₂ ${ordinal(D.fitnessLevel.percentile)}${D.fitnessLevel.assumedDefaults ? ' est.' : ''} · ${esc(D.fitnessLevel.category)}</span>` : ''}</h2>
      ${D.fitnessAge ? `<div class="fa-head">
        <strong>${D.fitnessAge.estimatedAge != null ? `${fmt(D.fitnessAge.estimatedAge, 1)} yrs` : `${D.fitnessAge.deltaYears > 0 ? '+' : ''}${fmt(D.fitnessAge.deltaYears, 1)} yrs`}</strong>
        <span>${D.fitnessAge.estimatedAge != null ? `vs ${D.fitnessAge.chronologicalAge} (${D.fitnessAge.deltaYears > 0 ? '+' : ''}${fmt(D.fitnessAge.deltaYears, 1)}y)` : 'add Age in Settings'}</span>
      </div>
      ${ageRuler(D.fitnessAge)}
      ${D.fitnessAge.biggestLever ? `<div class="fa-lever"><span><b>Top lever:</b> ${esc(D.fitnessAge.biggestLever.label)} (${D.fitnessAge.biggestLever.years > 0 ? '+' : ''}${fmt(D.fitnessAge.biggestLever.years, 1)}y)</span>${coachLink(`How can I improve my ${D.fitnessAge.biggestLever.label.toLowerCase()} to lower my Fitness Age?`, 'Ask Coach')}</div>` : ''}
      <ul class="why-list">${D.fitnessAge.factors.map((f) => `<li><span class="why-k">${esc(f.label)}</span>${divBar(f.years, 2.5, false)}<span class="why-v">${esc(f.detail)}</span><span class="why-z ${f.years <= -0.3 ? 'good' : f.years >= 0.4 ? 'bad' : ''}">${f.years > 0 ? '+' : ''}${fmt(f.years, 1)}y</span></li>`).join('')}</ul>`
      : '<p class="calm">Needs a few more days of data.</p>'}
    </div>
    <div class="card full worth-card"><h2>Worth a look <span class="row" style="gap:10px"><small>vs 30d baseline</small>${D.recentFlags.length ? coachLink('Review my recent "Worth a look" observations against my 30-day baseline and tell me what stands out.') : ''}</span></h2>
      ${flagList(D.recentFlags.slice(-6).reverse(), 'Everything steady in the last 14 days.')}</div>
  </div>`;
  const rs = rows();
  chart('c1', { _dates: dates(rs), type: 'bar', data: { labels: labels(rs), datasets: [
    { type: 'line', label: recLabel, data: rs.map((r) => r.recovery), borderColor: c.recov, backgroundColor: c.recov, tension: 0.35, yAxisID: 'y', borderWidth: 2.4, order: 0 },
    { label: 'Asleep', data: rs.map((r) => (r.sleep_minutes != null ? +(r.sleep_minutes / 60).toFixed(2) : null)), _tip: c.sleep, backgroundColor: 'transparent', _dither: { color: c.sleep, level: 0.76, floor: 0.24 }, yAxisID: 'y1', order: 1 }] },
    options: { plugins: { tooltip: { callbacks: { label: (x) => (x.dataset.yAxisID === 'y1' ? ` Asleep ${hm(x.raw * 60)}` : ` ${x.dataset.label} ${x.raw ?? '—'}`) } } },
      scales: { y: yScale({ min: 0, max: 100, ticks: { stepSize: 25 } }), y1: yScale({ position: 'right', min: 0, max: 12, grid: { display: false }, ticks: { stepSize: 3, callback: (v) => `${v}h` } }), x: xScale() } } });
  chart('c3', { _empty: s.resting_hr.count ? 'Needs a few more days of band data' : 'No data yet', _dates: dates(rs), type: 'line', data: { labels: labels(rs), datasets: [
    { label: 'Resting HR', data: rs.map((r) => r.resting_hr_avg7), borderColor: c.heart, backgroundColor: c.heart, tension: 0.35, yAxisID: 'y', borderWidth: 2.4 },
    { label: 'HRV', data: rs.map((r) => r.hrv_avg7), borderColor: c.hrv, backgroundColor: c.hrv, tension: 0.35, yAxisID: 'y1', borderWidth: 2.4 }] },
    options: { plugins: { tooltip: { callbacks: { label: (x) => ` ${x.dataset.label} ${fmt(x.raw, 1)} ${x.datasetIndex ? 'ms' : 'bpm'}` } } },
      scales: { y: yScale({ grace: '8%', ticks: { callback: (v) => fmt(v, 0) } }), y1: yScale({ position: 'right', grace: '8%', grid: { display: false }, ticks: { callback: (v) => fmt(v, 0) } }), x: xScale() } } });
}
function stepsChart(id, rs) {
  const c = C(); const goal = D.settings.stepGoal;
  chart(id, { _dates: dates(rs), type: 'bar', data: { labels: labels(rs), datasets: [
    { type: 'line', label: '7-day avg', data: rs.map((r) => r.steps_avg7), borderColor: c.ink, backgroundColor: c.ink, borderWidth: 1.85, tension: 0.35, order: 0 },
    { type: 'line', label: 'Goal', data: rs.map(() => goal), borderColor: alpha(c.goal, 0.45), borderDash: [3, 4], borderWidth: 1.25, pointHoverRadius: 0, order: 1 },
    { label: 'Steps', _tip: (i) => (rs[i] && rs[i].steps >= goal ? c.steps : c.barMuted), data: rs.map((r) => r.steps), backgroundColor: 'transparent', _dither: (i) => (rs[i].steps >= goal ? { color: c.steps, level: 1, floor: 0.44 } : { color: c.barMuted, level: 0.68, floor: 0.24 }), order: 2 }] },
    options: { plugins: { tooltip: { filter: (x) => x.dataset.label !== 'Goal', callbacks: { label: (x) => ` ${x.dataset.label} ${fmt(x.raw)}` } } },
      scales: { x: xScale(), y: yScale({ beginAtZero: true, ticks: { callback: (v) => compact(v) } }) } } });
}

function parseHHMM(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
  if (!m) return null;
  const h = +m[1], min = +m[2];
  return (h >= 0 && h < 24 && min >= 0 && min < 60) ? h * 60 + min : null;
}
function fmtClock24(min) {
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}
function computeBedTargets(wakeHHMM, needMin, effPct) {
  const wakeMin = parseHHMM(wakeHHMM);
  if (wakeMin == null) return null;
  const eff = Math.max(0.7, Math.min(1, (effPct || 90) / 100));
  return [100, 85, 70].map((pct) => {
    const asleepMin = Math.round((needMin * pct) / 100);
    const inBedMin = Math.round(asleepMin / eff);
    return { pct, asleepMin, bedtime: fmtClock24(wakeMin - inBedMin), cycles: +(asleepMin / 90).toFixed(1) };
  });
}
function bedTiersHtml(targets) {
  return (targets || []).map((t, idx) => `<div class="bed-tier${idx === 0 ? ' is-peak' : ''}">
    <span class="tier-pct">${t.pct}% · ${idx === 0 ? 'Peak' : idx === 1 ? 'Perform' : 'Get by'}</span>
    <strong>${esc(t.bedtime)}</strong>
    <small>${hm(t.asleepMin)} asleep · ~${t.cycles} cycles</small>
  </div>`).join('');
}

function pageSleep() {
  const rs = rows(); const s = D.summary; const cons = D.consistency; const st = D.stages; const hasStages = D.available.sleep_deep;
  const tot = (st.sleep_deep || 0) + (st.sleep_light || 0) + (st.sleep_rem || 0) || 1;
  const rec = last('recovery'); const c = C();
  const nights = D.rows.slice(-14).filter((r) => r.sleep_minutes != null).reverse(); const lastNight = last('sleep_minutes');
  const recName = rec && rec.recovery_src === 'readiness' ? 'Daily Readiness' : 'Recovery (estimate)';
  const sp = D.sleepPlanner;
  const savedWake = localStorage.getItem('air-planner-wake');
  const customWake = savedWake && parseHHMM(savedWake) != null ? savedWake : null;
  const activeWake = sp ? (customWake || sp.expectedWake) : null;
  const plannerTargets = sp ? (customWake ? computeBedTargets(customWake, sp.tonightNeedMin, sp.efficiencyPct) : sp.targets) : null;
  const ss = D.sleepScore || { avg7: s.sleep_score.avg7, prev7: s.sleep_score.prev7, count: s.sleep_score.count, isEstimate: false, hasEstimate: false };
  const hasSleepScore = ss.count > 0;
  const ssTitle = ss.isEstimate ? 'Sleep score (estimate)' : 'Sleep score';
  const ssReadoutLabel = ss.isEstimate ? 'Sleep score (est.), 7 days' : 'Sleep score, 7 days';
  const ssSub = hasSleepScore
    ? (delta(ss.avg7, ss.prev7, '', true) || (ss.isEstimate ? 'Duration, efficiency, stages & timing' : ''))
    : 'No sleep logged yet';
  view.innerHTML = `
  <header class="page"><div><h1>Sleep and recovery</h1><p>Duration, stages, timing and readiness</p></div>${rangeSeg()}</header>
  <section class="report-sheet"><div class="readouts r4">
    ${readout('Average sleep, 7 days', c.sleep, hm(s.sleep_minutes.avg7), '', delta(s.sleep_minutes.avg7, s.sleep_minutes.prev7, ' min', true), spark(tail('sleep_minutes', 30), c.sleep))}
    ${readout(ssReadoutLabel, c.sleepLight, fmt(ss.avg7), hasSleepScore ? 'of 100' : '', ssSub, hasSleepScore ? spark(tail('sleep_score_val', 30), c.sleepLight) : '')}
    ${readout('Bed and wake, 14-day average', c.ink3, cons ? `${cons.avgBedtime}<small>to</small> ${cons.avgWaketime}` : '—', '', cons ? `Regularity <b>${cons.score}</b> of 100, bedtime ±${cons.sdBedMin} min` : '')}
    ${readout(rec && rec.recovery_src === 'readiness' ? 'Readiness today' : 'Recovery (estimate)', c.recov, rec ? rec.recovery : '—', 'of 100', rec ? (rec.readiness_state ? `State <b>${esc(rec.readiness_state)}</b>` : 'HRV, resting HR and sleep against baseline') : '', spark(tail('recovery', 30), c.recov))}
  </div></section>
  <div class="grid g2">
    ${sp ? `<div class="card full"><h2>Tonight’s sleep planner <span class="planner-ctl" id="plannerCtl"><label for="plannerWake">Wake</label><span class="time-pill"><input type="time" id="plannerWake" value="${esc(activeWake)}" aria-label="Target wake time"><button type="button" class="time-pop-btn" id="plannerWakeBtn" aria-expanded="false" aria-haspopup="dialog" aria-label="Choose target wake time">${CHEV_DN}</button></span><button type="button" class="planner-reset" id="plannerReset"${customWake ? '' : ' hidden'}>Reset (${esc(sp.expectedWake)})</button><small>${sp.efficiencyPct}% avg efficiency</small></span></h2>
      <div class="planner-grid">
        <div class="planner-meta">
          <div><span>Tonight’s need</span><strong>${hm(sp.tonightNeedMin)}</strong><small>Base ${hm(sp.baseNeedMin)}${sp.debtMin ? ` + debt` : ''}${sp.strainExtraMin ? ` + ${sp.strainExtraMin}m strain` : ''}</small></div>
          <div><span>14-night sleep debt</span><strong>${sp.debtMin ? hm(sp.debtMin) : '0m'}</strong><small>${sp.debtMin ? '20% folded into tonight’s need' : 'Bank is clear'}</small></div>
        </div>
        <div class="planner-beds" id="plannerBeds">${bedTiersHtml(plannerTargets)}</div>
      </div>
    </div>` : ''}
    <div class="card full"><h2>${hasStages ? 'Sleep stages per night' : 'Sleep duration'} ${hasStages ? legend([['', c.sleep, 'Deep', 0], ['', c.sleepLight, 'Light', 1], ['', c.rem, 'REM', 2], ['', c.wake, 'Awake', 3], ['dash', c.goal, 'Goal']]) : ''}</h2><div class="chart lg"><canvas id="s1"></canvas></div></div>
    <div class="card"><h2>Bed &amp; wake <small>Target ±30m</small></h2><div class="chart"><canvas id="s2"></canvas></div></div>
    <div class="card"><h2>Stage mix <small>14-night avg · hover or tap</small></h2>${hasStages ? (() => {
      const stageRows = [
        { label: 'Deep', v: st.sleep_deep || 0, color: c.sleep, fill: 'gradient', pct: Math.round((st.sleep_deep || 0) / tot * 100) },
        { label: 'Light', v: st.sleep_light || 0, color: c.sleepLight, fill: 'dotted', pct: Math.round((st.sleep_light || 0) / tot * 100) },
        { label: 'REM', v: st.sleep_rem || 0, color: c.rem, fill: 'hatched', pct: Math.round((st.sleep_rem || 0) / tot * 100) },
        { label: 'Awake', v: st.sleep_wake || 0, color: c.wake, fill: 'gradient', pct: null },
      ];
      const activeSlices = stageRows.filter((x) => x.v > 0);
      const sliceData = activeSlices.map((x) => ({ label: x.label, v: x.v, val: hm(x.v), pct: x.pct, color: x.color, fill: x.fill }));
      return `<div class="ring">
        <div class="donut-wrap">
          <canvas class="dither-donut" id="s4" width="52" height="52" role="img" aria-label="Sleep stage mix" data-slices='${JSON.stringify(sliceData)}'></canvas>
          <div class="donut-center" data-default-val="${esc(hm(tot))}" data-default-sub="asleep" aria-live="polite"><strong>${hm(tot)}</strong><span>asleep</span></div>
        </div>
        <div class="ring-list">${stageRows.map((x) => {
          const sIdx = activeSlices.indexOf(x);
          return `<button type="button" class="ring-row"${sIdx >= 0 ? ` data-slice="${sIdx}" aria-pressed="false"` : ' disabled'}><span class="rr-k"><i style="background:${x.color}"></i>${x.label}</span><span class="rr-v">${hm(x.v)}</span><span class="rr-p">${x.pct != null ? `${x.pct}%` : ''}</span></button>`;
        }).join('')}</div>
      </div>`;
    })() : '<p class="calm">No stage data.</p>'}</div>
    <div class="card"><h2>${recName} ${legend([['', c.pos, '70+'], ['', c.recov, '45–69'], ['', c.heart, '<45']])}</h2><div class="chart"><canvas id="s3"></canvas></div></div>
    <div class="card"><h2>${ssTitle} ${hasSleepScore ? legend([['ln', c.sleep, 'Nightly', 0], ['ln', c.ink, '7-day average', 1]]) : ''}</h2>${hasSleepScore ? '<div class="chart"><canvas id="s5"></canvas></div>' : '<p class="calm">No sleep nights logged yet.</p>'}</div>
    <div class="card full"><h2>Recent nights ${nights.length > 7 ? `<button type="button" class="btn ghost why-btn" id="nightsMore" aria-expanded="false">Show all ${nights.length}</button>` : ''}</h2>${nights.length ? `<div class="tablewrap"><table><thead><tr><th>Night ending</th><th class="num">Bed</th><th class="num">Wake</th><th class="num">Asleep</th><th class="num">Deep</th><th class="num">REM</th><th class="num">Awake</th><th class="num">${ss.isEstimate ? 'Score (est.)' : 'Score'}</th><th class="num">Readiness</th></tr></thead><tbody>
      ${nights.map((r, i) => `<tr class="is-link${i >= 7 ? ' night-extra' : ''}" data-href="#/today?day=${esc(r.date)}"${i >= 7 ? ' hidden' : ''}><td><a class="row-date" href="#/today?day=${esc(r.date)}">${dLong(r.date)}</a></td><td class="num">${clock(r.bed_clock)}</td><td class="num">${clock(r.wake_clock)}</td><td class="num">${hm(r.sleep_minutes)}</td><td class="num">${r.sleep_deep != null ? r.sleep_deep + ' min' : '—'}</td><td class="num">${r.sleep_rem != null ? r.sleep_rem + ' min' : '—'}</td><td class="num">${r.sleep_wake != null ? r.sleep_wake + ' min' : '—'}</td><td class="num"${r.sleep_score_src === 'estimate' ? ' title="Estimated from duration, efficiency, stages &amp; timing"' : ''}>${r.sleep_score_val ?? '—'}</td><td class="num">${r.readiness ?? '—'}</td></tr>`).join('')}</tbody></table></div>` : `<p class="calm">No nights tracked in the last two weeks.${lastNight ? ` The last sleep on record ends ${dLong(lastNight.date)}.` : ''} Wear the band to bed to fill this in.</p>`}</div>
  </div>`;
  const wakeIn = $('#plannerWake');
  const wakeReset = $('#plannerReset');
  if (wakeIn && sp) {
    const applyWake = (val, isReset = false) => {
      const next = computeBedTargets(val, sp.tonightNeedMin, sp.efficiencyPct);
      const beds = $('#plannerBeds');
      if (next && beds) beds.innerHTML = bedTiersHtml(next);
      if (isReset || val === sp.expectedWake) {
        localStorage.removeItem('air-planner-wake');
        if (wakeReset) wakeReset.hidden = true;
      } else {
        localStorage.setItem('air-planner-wake', val);
        if (wakeReset) wakeReset.hidden = false;
      }
    };
    wakeIn.addEventListener('input', () => { if (parseHHMM(wakeIn.value) != null) applyWake(wakeIn.value); });
    wakeIn.addEventListener('change', () => { if (parseHHMM(wakeIn.value) != null) applyWake(wakeIn.value); });
    if (wakeReset) wakeReset.onclick = () => { wakeIn.value = sp.expectedWake; applyWake(sp.expectedWake, true); };
    mountTimePopover($('#plannerCtl'), $('#plannerWakeBtn'), wakeIn, {
      onPick: (t) => { wakeIn.value = t; applyWake(t); },
    });
  }
  const nightsMore = $('#nightsMore');
  if (nightsMore) nightsMore.onclick = () => {
    const extras = [...document.querySelectorAll('.night-extra')];
    const show = extras[0] && extras[0].hidden;
    extras.forEach((tr) => { tr.hidden = !show; });
    nightsMore.textContent = show ? 'Show 7 nights' : `Show all ${nights.length}`;
    nightsMore.setAttribute('aria-expanded', String(!!show));
  };
  const h = (k) => rs.map((r) => (r[k] != null ? +(r[k] / 60).toFixed(2) : null));
  chart('s1', { _dates: dates(rs), type: 'bar', data: { labels: labels(rs), datasets: hasStages ? [
    { label: 'Deep', _tip: c.sleep, data: h('sleep_deep'), backgroundColor: 'transparent', _dither: { color: c.sleep, level: 0.94, floor: 0.5, localFade: true }, stack: 's' },
    { label: 'Light', _tip: c.sleepLight, data: h('sleep_light'), backgroundColor: 'transparent', _dither: { color: c.sleepLight, level: 0.78, floor: 0.36, localFade: true }, stack: 's' },
    { label: 'REM', _tip: c.rem, data: h('sleep_rem'), backgroundColor: 'transparent', _dither: { color: c.rem, variant: 'hatched', level: 0.9 }, stack: 's' },
    { label: 'Awake', _tip: c.wake, data: h('sleep_wake'), backgroundColor: 'transparent', _dither: { color: c.wake, level: 0.92, floor: 0.48, localFade: true }, stack: 's' },
    { type: 'line', label: 'Goal', data: rs.map(() => D.settings.sleepGoalMinutes / 60), borderColor: alpha(c.goal, 0.5), borderDash: [3, 4], borderWidth: 1.25, pointHoverRadius: 0 }]
    : [{ label: 'Asleep', _tip: c.sleep, data: h('sleep_minutes'), backgroundColor: 'transparent', _dither: { color: c.sleep, level: 0.85, floor: 0.24 } }] },
    options: { plugins: { tooltip: { filter: (x) => x.dataset.label !== 'Goal', callbacks: { label: (x) => ` ${x.dataset.label} ${hm(x.raw * 60)}` } } }, scales: { x: xScale({ stacked: true, ticks: { maxTicksLimit: 10, maxRotation: 0, autoSkipPadding: 14, padding: 6 } }), y: yScale({ stacked: true, ticks: { stepSize: 2, callback: (v) => `${v}h` } }) } } });
  const bc = rs.map((r) => r.bed_clock).filter((v) => v != null), wc = rs.map((r) => r.wake_clock).filter((v) => v != null);
  const yMin = bc.length ? Math.floor((Math.min(...bc) - 30) / 60) * 60 : 600, yMax = wc.length ? Math.ceil((Math.max(...wc) + 30) / 60) * 60 : 1200;
  chart('s2', { _dates: dates(rs), type: 'bar', data: { labels: labels(rs), datasets: [{ label: 'In bed', _tip: c.sleep, data: rs.map((r) => (r.bed_clock != null && r.wake_clock != null ? [r.bed_clock, r.wake_clock] : null)), backgroundColor: 'transparent', _dither: { color: c.sleep, level: 0.85, floor: 0.28, localFade: true }, borderSkipped: false }] },
    options: { plugins: { tooltip: { callbacks: { label: (x) => ` ${clock(x.raw[0])} to ${clock(x.raw[1])}` } } }, scales: { x: xScale(), y: yScale({ reverse: true, min: yMin, max: yMax, ticks: { stepSize: 120, callback: (v) => clock(v) } }) } } });
  const recTierColor = (v) => (v >= 70 ? c.pos : v >= 45 ? c.recov : c.heart);
  chart('s3', { _dates: dates(rs), type: 'bar', data: { labels: labels(rs), datasets: [{ label: recName, _tip: (i) => recTierColor(rs[i] && rs[i].recovery), data: rs.map((r) => r.recovery), backgroundColor: 'transparent', _dither: (i) => { const v = rs[i].recovery; return v >= 70 ? { color: c.pos, level: 0.94, floor: 0.34 } : v >= 45 ? { color: c.recov, level: 0.86, floor: 0.3 } : { color: c.heart, level: 0.88, floor: 0.32 }; } }] },
    options: { plugins: { tooltip: { callbacks: { label: (x) => ` ${x.dataset.label} ${x.raw ?? '—'}` } } }, scales: { y: yScale({ min: 0, max: 100, ticks: { stepSize: 25 } }), x: xScale() } } });
  if (hasSleepScore) chart('s5', { _dates: dates(rs), type: 'line', data: { labels: labels(rs), datasets: [{ label: ss.isEstimate ? 'Score (est.)' : 'Score', data: rs.map((r) => r.sleep_score_val), borderColor: c.sleep, backgroundColor: 'transparent', fill: false, tension: 0.35, borderWidth: 1.75 }, { label: '7-day avg', data: rs.map((r) => r.sleep_score_val_avg7), borderColor: c.ink, backgroundColor: c.ink, borderWidth: 1.5, tension: 0.35 }] },
    options: { plugins: { tooltip: { callbacks: { label: (x) => { const row = rs[x.dataIndex]; const est = x.datasetIndex === 0 && row && row.sleep_score_src === 'estimate' && !ss.isEstimate ? ' (est.)' : ''; return ` ${x.dataset.label} ${fmt(x.raw, 0)}${est}`; } } } }, scales: { y: yScale({ suggestedMin: 50, max: 100 }), x: xScale() } },
    plugins: [ditherAreaPlugin({ color: () => C().sleep, level: 0.56, cell: 3 })] });
}

function pageActivity() {
  const rs = rows(); const s = D.summary; const k = D.streaks; const c = C();
  const workouts = (D.exercises || []).slice().reverse();
  view.innerHTML = `
  <header class="page"><div><h1>Steps and activity</h1><p>Daily movement, active minutes and streaks</p></div>${rangeSeg()}</header>
  <section class="report-sheet"><div class="readouts r4">
    ${readout('Steps, 7-day average', c.steps, fmt(s.steps.avg7), '', delta(s.steps.avg7, s.steps.prev7, '', true), spark(tail('steps', 30), c.steps, { goal: D.settings.stepGoal }))}
    ${readout('Active minutes, 7-day average', c.steps, fmt(s.active_minutes.avg7), 'min', delta(s.active_minutes.avg7, s.active_minutes.prev7, ' min', true), spark(tail('active_minutes', 30), c.steps))}
    ${readout('Goal streak', c.ink3, k.current, k.current === 1 ? 'day' : 'days', `Longest <b>${k.longest}</b>. Goal met ${k.hitLast30} of the last ${plural(k.daysLast30, 'day')}`)}
    ${readout('Calories, 7-day average', c.ink3, fmt(s.calories.avg7), D.available.calories ? 'kcal' : '', D.available.calories ? delta(s.calories.avg7, s.calories.prev7, '', true) : 'Not in this data', D.available.calories ? spark(tail('calories', 30), c.ink3) : '')}
  </div></section>
  <div class="grid g2">
    <div class="card full"><h2>Daily steps ${legend([['', c.steps, `Goal met (${fmt(D.settings.stepGoal)})`], ['', c.barMuted, 'Under goal'], ['ln', c.ink, '7-day average', 0], ['dash', c.goal, 'Goal']])}</h2><div class="chart lg"><canvas id="a1"></canvas></div></div>
    <div class="card"><h2>Day strain <span class="row" style="gap:8px">${legend([['', c.sleepLight, '<9'], ['', c.recov, '9–14'], ['', c.heart, '14+']])}${(() => { const lr = D.rows[D.rows.length - 1]; return lr && lr.acwr != null ? `<span class="pill ${lr.acwr <= 1.3 && lr.acwr >= 0.8 ? 'real' : 'sample'}"><i></i>ACWR ${fmt(lr.acwr, 2)} · ${esc(lr.acwr_band)}</span>` : ''; })()}</span></h2><div class="chart"><canvas id="a5"></canvas></div></div>
    <div class="card"><h2>Active minutes ${legend([['', c.recov, 'Very', 0], ['', c.steps, 'Fairly', 1]])}</h2><div class="chart"><canvas id="a2"></canvas></div></div>
    <div class="card"><h2>Weekly averages <small>Steps per day</small></h2><div class="chart sm"><canvas id="a3"></canvas></div></div>
    <div class="card"><h2>Calories burned</h2>${D.available.calories ? '<div class="chart sm"><canvas id="a4"></canvas></div>' : '<p class="calm">Calories are not in this data.</p>'}</div>
    ${workouts.length ? `<div class="card"><h2>Recent workouts <span class="row" style="gap:8px"><small>${plural(workouts.length, 'session')} logged</small>${workouts.length > 8 ? `<button type="button" class="btn ghost why-btn" id="workoutsMore" aria-expanded="false">Show all ${workouts.length}</button>` : ''}</span></h2><div class="tablewrap"><table><thead><tr><th>Date</th><th>Activity</th><th class="num">Duration</th><th class="num">Distance</th><th class="num">Calories</th></tr></thead><tbody>
      ${workouts.map((ex, i) => { const nm = ex.name || ex.type || 'Workout'; return `<tr class="is-link${i >= 8 ? ' workout-extra' : ''}" data-href="#/today?day=${esc(ex.date)}"${i >= 8 ? ' hidden' : ''}><td><a class="row-date" href="#/today?day=${esc(ex.date)}">${dShort(ex.date)}</a></td><td class="workout-name" title="${esc(nm)}">${esc(nm)}</td><td class="num">${fmt(ex.duration_min)} min</td><td class="num">${ex.distance_km != null ? `${fmt(ex.distance_km, 2)} km` : '—'}</td><td class="num">${ex.calories != null ? `${fmt(ex.calories)} kcal` : '—'}</td></tr>`; }).join('')}</tbody></table></div></div>` : ''}
    <div class="card"><h2>Week by week</h2><div class="tablewrap"><table><thead><tr><th>Week of</th><th class="num">Steps a day</th><th class="num">Active min a day</th><th class="num">Sleep</th></tr></thead><tbody>
      ${D.weekly.slice(-8).reverse().map((w) => `<tr><td>${dShort(w.week)}</td><td class="num">${fmt(w.steps)}</td><td class="num">${fmt(w.active_minutes)}</td><td class="num">${hm(w.sleep_minutes)}</td></tr>`).join('')}</tbody></table></div></div>
  </div>`;
  const workoutsMore = $('#workoutsMore');
  if (workoutsMore) workoutsMore.onclick = () => {
    const extras = [...document.querySelectorAll('.workout-extra')];
    const show = extras[0] && extras[0].hidden;
    extras.forEach((tr) => { tr.hidden = !show; });
    workoutsMore.textContent = show ? 'Show 8 sessions' : `Show all ${workouts.length}`;
    workoutsMore.setAttribute('aria-expanded', String(!!show));
  };
  stepsChart('a1', rs);
  chart('a2', { _dates: dates(rs), type: 'bar', data: { labels: labels(rs), datasets: [
    { label: 'Very active', _tip: c.recov, data: rs.map((r) => r.very_active_minutes ?? r.active_minutes), backgroundColor: 'transparent', _dither: { color: c.recov, level: 0.94, floor: 0.4, localFade: true }, stack: 'a' },
    { label: 'Fairly active', data: rs.map((r) => r.fairly_active_minutes), _tip: c.steps, backgroundColor: 'transparent', _dither: { color: c.steps, level: 0.78, floor: 0.3, localFade: true }, stack: 'a' }] },
    options: { plugins: { tooltip: { callbacks: { label: (x) => ` ${x.dataset.label} ${fmt(x.raw)} min` } } }, scales: { x: xScale({ stacked: true }), y: yScale({ stacked: true, beginAtZero: true }) } } });
  const wk = D.weekly.slice(range ? -Math.ceil(range / 7) - 1 : 0);
  chart('a3', { type: 'bar', data: { labels: wk.map((w) => dShort(w.week)), datasets: [{ label: 'Average steps', _tip: (i) => (i === wk.length - 1 ? c.steps : c.barMuted), data: wk.map((w) => w.steps), backgroundColor: 'transparent', _dither: (i) => (i === wk.length - 1 ? { color: c.steps, level: 1, floor: 0.48 } : { color: c.barMuted, level: 0.72, floor: 0.26 }) }] },
    options: { plugins: { tooltip: { callbacks: { title: (i) => `Week of ${i[0].label}`, label: (x) => ` ${fmt(x.raw)} steps a day` } } }, scales: { x: xScale(), y: yScale({ beginAtZero: true, ticks: { callback: (v) => compact(v) } }) } } });
  if (D.available.calories) chart('a4', { _dates: dates(rs), type: 'line', data: { labels: labels(rs), datasets: [{ label: 'Calories', data: rs.map((r) => r.calories), borderColor: c.cal, backgroundColor: 'transparent', fill: false, tension: 0.35, borderWidth: 2 }] },
    options: { plugins: { tooltip: { callbacks: { label: (x) => ` ${fmt(x.raw)} kcal` } } }, scales: { x: xScale(), y: yScale({ ticks: { callback: (v) => compact(v) } }) } },
    plugins: [ditherAreaPlugin({ color: () => C().cal, level: 0.56, cell: 3 })] });
  const strainTierColor = (v) => (v >= 14 ? c.heart : v >= 9 ? c.recov : c.sleepLight);
  chart('a5', { _dates: dates(rs), type: 'bar', data: { labels: labels(rs), datasets: [{ label: 'Day strain', _tip: (i) => strainTierColor((rs[i] && rs[i].strain) || 0), data: rs.map((r) => r.strain), backgroundColor: 'transparent', _dither: (i) => { const v = rs[i].strain || 0; return v >= 14 ? { color: c.heart, level: 0.96, floor: 0.36 } : v >= 9 ? { color: c.recov, level: 0.86, floor: 0.3 } : { color: c.sleepLight, level: 0.76, floor: 0.26 }; } }] },
    options: { plugins: { tooltip: { callbacks: { label: (x) => ` Strain ${fmt(x.raw, 1)} / 21` } } }, scales: { x: xScale(), y: yScale({ min: 0, max: 21, ticks: { stepSize: 7 } }) } } });
}

function pageHeart() {
  const rs = rows(); const s = D.summary; const c = C();
  const hrFlags = D.flags.filter((f) => f.metric === 'resting_hr' || f.metric === 'hrv');
  view.innerHTML = `
  <header class="page"><div><h1>Heart rate and HRV</h1><p>Resting heart rate, heart-rate variability and your personal baseline</p></div>${rangeSeg()}</header>
  <section class="report-sheet"><div class="readouts r4">
    ${readout('Resting heart rate, latest', c.heart, fmt(s.resting_hr.latest, 1), 'bpm', `7-day <b>${fmt(s.resting_hr.avg7, 1)}</b>, 30-day <b>${fmt(s.resting_hr.avg30, 1)}</b>`, spark(tail('resting_hr', 30), c.heart))}
    ${readout('HRV, latest', c.hrv, fmt(s.hrv.latest, 1), 'ms', `7-day <b>${fmt(s.hrv.avg7, 1)}</b>, 30-day <b>${fmt(s.hrv.avg30, 1)}</b>`, spark(tail('hrv', 30), c.hrv))}
    ${readout('SpO₂, 7-day average', c.recov, fmt(s.spo2_avg.avg7, 1), D.available.spo2_avg ? '%' : '', D.available.spo2_avg ? 'Overnight average' : 'Not in this data', D.available.spo2_avg ? spark(tail('spo2_avg', 30), c.recov) : '')}
    ${readout('Breathing rate, 7 days', c.ink3, fmt(s.breathing_rate.avg7, 1), D.available.breathing_rate ? 'per min' : '', D.available.breathing_rate ? 'During sleep' : 'Not in this data', D.available.breathing_rate ? spark(tail('breathing_rate', 30), c.ink3) : '')}
  </div></section>
  ${intradayCard()}
  <div class="grid g2">
    <div class="card"><h2>Resting heart rate ${legend([['ln', c.heart, '7d avg'], ['', alpha(c.heart, 0.15), 'Usual band']])}</h2><div class="chart"><canvas id="h1"></canvas></div></div>
    <div class="card"><h2>HRV (RMSSD) ${legend([['ln', c.hrv, '7d avg'], ['', alpha(c.hrv, 0.15), 'Usual band']])}</h2><div class="chart"><canvas id="h2"></canvas></div></div>
    <div class="card"><h2>Notable deviations <small>${hrFlags.length ? `${hrFlags.length} vs 30d baseline` : 'Steady'}</small></h2>
      ${flagList(hrFlags.slice(-6).reverse(), 'No notable deviations from your baseline.')}</div>
    <div class="card"><h2>${D.available.spo2_avg ? 'SpO₂ &amp; breathing' : 'All-day heart rate'} ${D.available.spo2_avg ? legend([['ln', c.sleepLight, 'SpO₂ %', 0], ['ln', c.rem, 'Breaths/m', 1]]) : legend([['ln', c.heart, 'Daily avg', 0], ['', alpha(c.heart, 0.32), 'Low–high', 1]])}</h2><div class="chart"><canvas id="h3"></canvas></div></div>
  </div>`;
  initIntraday();
  const band = (k, color) => [
    { label: 'Usual high', data: rs.map((r) => (r[k + '_base'] != null ? r[k + '_base'] + (r[k + '_sd'] || 0) : null)), borderWidth: 0, pointHoverRadius: 0, backgroundColor: ditherPattern(color, 0.14, { cell: 3, bgAlpha: 0.05 }), fill: '+1', tension: 0.35 },
    { label: 'Usual low', data: rs.map((r) => (r[k + '_base'] != null ? r[k + '_base'] - (r[k + '_sd'] || 0) : null)), borderWidth: 0, pointHoverRadius: 0, tension: 0.35 }];
  const flagged = (k) => new Set(D.flags.filter((f) => f.metric === k).map((f) => f.date));
  const line = (id, k, color, unit) => { const fl = flagged(k); chart(id, { _dates: dates(rs), type: 'line', data: { labels: labels(rs), datasets: [
    ...band(k, color),
    { label: 'Daily', data: rs.map((r) => r[k]), borderColor: alpha(color, 0.35), backgroundColor: color, borderWidth: 1, tension: 0.25,
      pointRadius: rs.map((r) => (fl.has(r.date) ? 4.5 : 1.75)), pointBackgroundColor: rs.map((r) => (fl.has(r.date) ? c.sheet : alpha(color, 0.6))), pointBorderColor: rs.map((r) => (fl.has(r.date) ? color : 'transparent')), pointBorderWidth: rs.map((r) => (fl.has(r.date) ? 2 : 0)) },
    { label: '7-day avg', data: rs.map((r) => r[k + '_avg7']), borderColor: color, backgroundColor: color, borderWidth: 2.5, tension: 0.35 }] },
    options: { plugins: { tooltip: { filter: (x) => x.datasetIndex >= 2, callbacks: { label: (x) => ` ${x.dataset.label} ${fmt(x.raw, 1)} ${unit}`, afterBody: (items) => (items[0] && fl.has(rs[items[0].dataIndex].date) ? 'Flagged: outside your usual range' : '') } } },
      scales: { x: xScale(), y: yScale({ grace: '6%', ticks: { callback: (v) => fmt(v, 0) } }) } } }); };
  line('h1', 'resting_hr', c.heart, 'bpm'); line('h2', 'hrv', c.hrv, 'ms');
  if (D.available.spo2_avg) chart('h3', { _dates: dates(rs), type: 'line', data: { labels: labels(rs), datasets: [{ label: 'SpO₂', data: rs.map((r) => r.spo2_avg), borderColor: c.sleepLight, backgroundColor: c.sleepLight, tension: 0.3, yAxisID: 'y', borderWidth: 2.2 }, { label: 'Breathing', data: rs.map((r) => r.breathing_rate), borderColor: c.rem, backgroundColor: c.rem, tension: 0.3, yAxisID: 'y1', borderWidth: 2 }] },
    options: { plugins: { tooltip: { callbacks: { label: (x) => ` ${x.dataset.label} ${fmt(x.raw, 1)}${x.datasetIndex ? ' per min' : '%'}` } } }, scales: { y: yScale({ suggestedMin: 92, suggestedMax: 100 }), y1: yScale({ position: 'right', grid: { display: false } }), x: xScale() } } });
  else chart('h3', { _dates: dates(rs), type: 'bar', data: { labels: labels(rs), datasets: [
    { type: 'line', label: 'Average', data: rs.map((r) => r.hr_avg), borderColor: c.heart, backgroundColor: c.heart, tension: 0.3, borderWidth: 2, pointRadius: 3, order: 0 },
    { label: 'Range', data: rs.map((r) => (r.hr_min != null && r.hr_max != null ? [r.hr_min, r.hr_max] : null)), _tip: c.heart, backgroundColor: alpha(c.heart, 0.18), hoverBackgroundColor: alpha(c.heart, 0.3), borderRadius: 3, borderSkipped: false, order: 1 }] },
    options: { plugins: { tooltip: { callbacks: { label: (x) => (Array.isArray(x.raw) ? ` Range ${fmt(x.raw[0], 0)}–${fmt(x.raw[1], 0)} bpm` : ` Average ${fmt(x.raw, 0)} bpm`) } } }, scales: { x: xScale(), y: yScale({ grace: '6%', ticks: { callback: (v) => fmt(v, 0) } }) } } });
}

// ---------------- intraday heart rate (Fathom-like quiet trace) ----------------
const IH = { dates: null, date: null, cache: new Map(), chart: null, sample: false, last: null };
const hhmm = (m) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(Math.round(m) % 60).padStart(2, '0')}`;
const ZONE_NAME = { LIGHT: 'Light', MODERATE: 'Moderate', VIGOROUS: 'Vigorous', PEAK: 'Peak' };
function intradayCard() {
  return `<section class="card ih" id="ih" aria-labelledby="ihTitle" aria-busy="true">
    <div class="ih-head"><h2 id="ihTitle">Heart rate through the day <small id="ihSub">Loading…</small></h2>
      <div class="daypick" id="ihPick" hidden><button type="button" class="dp-btn" id="ihPrev" aria-label="Previous day with heart-rate data">${chev(-1)}</button><button type="button" class="dp-jump" id="ihDateBtn" aria-expanded="false" aria-haspopup="dialog" title="Jump to any day with heart-rate data">${CAL_ICO}<span class="dp-date" id="ihDate" aria-live="polite"></span>${CHEV_DN}</button><button type="button" class="dp-btn" id="ihNext" aria-label="Next day with heart-rate data">${chev(1)}</button></div></div>
    <div class="ih-body"><div class="ih-trace"><div class="chart ih-chart"><canvas id="ihc" role="img" aria-label="Heart rate across the selected day"></canvas></div>
      <p class="ih-readout" id="ihReadout" aria-live="polite"><strong>—</strong><span>bpm</span></p>
      <p class="ih-legend" id="ihLegend"></p></div>
      <dl class="ih-stats" id="ihStats"><div class="ih-mets">${['Lowest', 'Highest', 'Average', 'Time worn'].map((l) => `<div class="ih-stat"><dt>${l}</dt><dd>—</dd><dd class="s"></dd></div>`).join('')}</div></dl></div>
  </section>`;
}
function chev(dir, cls = '') { return `<svg${cls ? ` class="${cls}"` : ''} viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="${dir < 0 ? 'M10 3.5 5.5 8l4.5 4.5' : 'M6 3.5 10.5 8 6 12.5'}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`; }
async function initIntraday(opts = {}) {
  const host = $('#ih');
  if (!host) return;
  try {
    if (!IH.dates) {
      const j = await (await api('/api/intraday')).json();
      if (!host.isConnected) return;
      IH.dates = j.dates || [];
      IH.sample = !!j.sample;
    }
    if (!IH.dates.length) return ihEmpty('No all-day heart rate yet. Wear the band and upload a new export.');
    const pick = $('#ihPick');
    if (opts.locked) {
      if (pick) pick.hidden = true;
      if (opts.date && IH.dates.includes(opts.date)) IH.date = opts.date;
      else return ihEmpty(opts.date ? 'No heart rate for this day. Wear the band and sync.' : 'No all-day heart rate yet.');
    } else {
      if (!IH.date || !IH.dates.includes(IH.date)) IH.date = IH.dates[IH.dates.length - 1];
      if (pick) pick.hidden = false;
      $('#ihPrev').onclick = () => ihStep(-1); $('#ihNext').onclick = () => ihStep(1);
      $('#ihPick').onkeydown = (e) => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); ihStep(e.key === 'ArrowLeft' ? -1 : 1); } };
    }
    await ihShow(IH.date);
  } catch (e) { if (host?.isConnected) ihEmpty('Could not load heart rate for this day.'); }
}
function ihEmpty(text) {
  const card = document.getElementById('ih'); if (!card) return; card.setAttribute('aria-busy', 'false');
  $('#ihSub').textContent = ''; card.querySelector('.ih-body').innerHTML = `<div class="chart is-empty"><p class="nodata">${esc(text)}</p></div>`;
  const leg = $('#ihLegend'); if (leg) leg.textContent = '';
}
async function ihStep(d) { const i = IH.dates.indexOf(IH.date) + d; if (i < 0 || i >= IH.dates.length) return; IH.date = IH.dates[i]; await ihShow(IH.date); }
async function ihDay(date) {
  if (!IH.cache.has(date)) IH.cache.set(date, api(`/api/intraday/${date}`).then((r) => (r.ok ? r.json() : null)));
  return IH.cache.get(date);
}
function ihAnalyse(day) {
  const pts = []; let lo = null, hi = null, loAt = 0, hiAt = 0, sum = 0, n = 0, above = 0, first = null, last = null;
  const zones = (day.zones || []).filter((z) => z.type !== 'LIGHT'); const inZone = Object.fromEntries(zones.map((z) => [z.type, 0]));
  for (let i = 0; i < day.avg.length; i++) {
    const v = day.avg[i]; if (v == null) continue;
    if (first == null) first = i; last = i; sum += v; n++;
    if (lo == null || day.min[i] < lo) { lo = day.min[i]; loAt = i; } if (hi == null || day.max[i] > hi) { hi = day.max[i]; hiAt = i; }
    if (v >= 100) above++;
    for (const z of zones) if (v >= z.min && v <= z.max) inZone[z.type]++;
    pts.push({ x: i + 0.5, y: v });
  }
  // densify to full day with nulls so Chart.js can break the stroke on gaps (Fathom: gap > 8 min → new path)
  const series = [];
  for (let i = 0; i < 1440; i++) series.push({ x: i + 0.5, y: day.avg[i] == null ? null : day.avg[i] });
  return { pts: series, wornPts: pts, lo, hi, loAt, hiAt, avg: n ? sum / n : null, worn: n, above, first, last, zones, inZone };
}
// Custom pointer owns scrub — Chart.js hover modes stay off for this chart (avoids fight + wobble).
function ihSetReadout(bpm, minute, hovering) {
  const el = document.getElementById('ihReadout'); if (!el) return;
  // Keep DOM shape stable so Literata bpm doesn't reflow/wobble while scrubbing.
  if (bpm == null) {
    el.innerHTML = hovering
      ? `<strong class="ih-gap">—</strong><span>no sample here</span>`
      : `<strong>—</strong><span>bpm</span>`;
    return;
  }
  el.innerHTML = `<strong>${fmt(bpm, 0)}</strong><span>bpm at ${hhmm(minute)} IST</span>`;
}
// Quiet flat zone washes (never dithered, so they never collide with the Bayer HR area below).
function zoneWashPlugin(zones) {
  return { id: 'zoneWash', beforeDatasetsDraw(ch) {
    if (!zones || !zones.length) return;
    const { ctx: g, chartArea: a, scales: { y } } = ch;
    if (!a || !y) return;
    g.save();
    const heart = C().heart;
    const opac = { MODERATE: 0.032, VIGOROUS: 0.055, PEAK: 0.085 };
    zones.forEach((z) => {
      const pMax = y.getPixelForValue(Math.min(z.max, y.max));
      const pMin = y.getPixelForValue(z.min);
      const top = Math.max(a.top, Math.min(pMax, pMin));
      const bot = Math.min(a.bottom, Math.max(pMax, pMin));
      if (bot - top < 2) return;
      g.fillStyle = alpha(heart, opac[z.type] ?? 0.04);
      g.fillRect(a.left, top, a.right - a.left, bot - top);
    });
    g.restore();
  } };
}
// Quiet hover: paper disc on the active sample (Fathom circle), no floating tooltip chrome.
const ihHoverDot = { id: 'ihHoverDot', afterDatasetsDraw(ch) {
  const a = ch.getActiveElements && ch.getActiveElements();
  if (!a || !a.length) return;
  const el = a[0].element; if (!el || el.skip) return;
  const g = ch.ctx; g.save();
  g.fillStyle = C().ink; g.beginPath(); g.arc(el.x, el.y, 5.5, 0, Math.PI * 2); g.fill();
  g.restore();
} };
async function ihShow(date) {
  const card = document.getElementById('ih'); if (!card) return;
  const i = IH.dates.indexOf(date); $('#ihPrev').disabled = i <= 0; $('#ihNext').disabled = i >= IH.dates.length - 1;
  $('#ihDate').textContent = dFull(date);
  const ihPick = $('#ihPick'), ihDateBtn = $('#ihDateBtn');
  if (ihPick && ihDateBtn && !ihPick.hidden) {
    mountCalendarPopover(ihPick, ihDateBtn, {
      selectedDate: date,
      availableDates: IH.dates,
      latestDate: IH.dates[IH.dates.length - 1],
      onSelect: (picked) => { IH.date = picked; ihShow(picked); },
    });
  }
  const day = await ihDay(date); if (!card.isConnected || IH.date !== date) return;
  if (!day) return ihEmpty('No heart rate for this day.');
  const c = C(); const A = ihAnalyse(day); const row = D.rows.find((r) => r.date === date); const rhr = row && row.resting_hr != null ? row.resting_hr : null;
  card.setAttribute('aria-busy', 'false');
  $('#ihSub').textContent = A.first != null ? `Readings from ${hhmm(A.first)} to ${A.last === 1439 ? '24:00' : hhmm(A.last + 1)} IST` : '';
  const zoneStat = A.zones.length ? A.zones.map((z) => [`${ZONE_NAME[z.type] || z.type} <small>${z.min}+</small>`, hmShort(A.inZone[z.type])]) : [['Above 100 bpm', hmShort(A.above)]];
  const mets = [
    ['Lowest', `${fmt(A.lo)}<small>bpm</small>`, `at ${hhmm(A.loAt)}`],
    ['Highest', `${fmt(A.hi)}<small>bpm</small>`, `at ${hhmm(A.hiAt)}`],
    ['Average', `${fmt(A.avg)}<small>bpm</small>`, rhr != null ? `resting ${fmt(rhr)}` : 'while worn'],
    ['Time worn', hmShort(A.worn), `${fmt(day.samples)} readings`],
  ];
  const metHtml = mets.map(([l, v, sub]) => `<div class="ih-stat"><dt>${l}</dt><dd>${v}</dd><dd class="s">${sub}</dd></div>`).join('');
  const zoneHtml = `<div class="zrow"><dt>${A.zones.length ? 'Time in zones <small>by 1-minute average</small>' : 'Elevated heart rate'}</dt><div class="zlines">${zoneStat.map(([l, v]) => `<span>${l}</span><b>${v}</b>`).join('')}</div></div>`;
  $('#ihStats').innerHTML = `<div class="ih-mets">${metHtml}</div>${zoneHtml}`;
  const zoneLeg = A.zones.length
    ? A.zones.map((z) => {
        const o = ({ MODERATE: 0.22, VIGOROUS: 0.36, PEAK: 0.55 })[z.type] ?? 0.3;
        return `<span class="zleg"><i style="background:${alpha(c.heart, o)}"></i>${ZONE_NAME[z.type] || z.type} <small>${z.min}+</small></span>`;
      }).join('')
    : '';
  $('#ihLegend').innerHTML = `${zoneLeg}<span class="gapnote">Gaps indicate missing readings.</span>`;
  // Default readout = last worn sample (Fathom: show last until pointer moves)
  IH.last = A.last != null ? { bpm: day.avg[A.last], minute: A.last } : null;
  ihSetReadout(IH.last ? IH.last.bpm : null, IH.last ? IH.last.minute : 0, false);
  const yPad = 4;
  const yMin = Math.max(40, Math.floor(((A.lo || 60) - yPad) / 5) * 5);
  const zoneTop = A.zones.length ? A.zones[A.zones.length - 1].min + 8 : 0;
  const yMax = Math.ceil((Math.max(A.hi || 120, zoneTop) + yPad) / 5) * 5;
  const cfg = { type: 'line', _noGuide: true, data: { datasets: [
    { label: 'Heart rate', data: A.pts, borderColor: c.heart, backgroundColor: 'transparent', fill: false, borderWidth: 1.85,
      spanGaps: false, tension: 0, pointRadius: 0, pointHoverRadius: 0, pointHitRadius: 0,
      borderCapStyle: 'round', borderJoinStyle: 'round' }] },
    options: { parsing: false, normalized: true,
      // Pointer scrub owns hover; Chart.js events off so they cannot fight setActiveElements.
      interaction: { mode: 'nearest', intersect: false, axis: 'x' },
      events: [],
      animation: reduceMotion() ? false : { duration: 420, easing: 'easeOutCubic' },
      layout: { padding: { top: 14, bottom: 6, left: 4, right: 4 } },
      plugins: { tooltip: { enabled: false } },
      scales: {
        x: { type: 'linear', min: 0, max: 1440, grid: { display: false },
          border: { display: true, color: alpha(c.ink, 0.22), width: 1 },
          ticks: { stepSize: 360, maxRotation: 0, padding: 10, autoSkip: false, color: c.ink3,
            font: { size: 11, family: '"Instrument Sans","Avenir Next",system-ui,sans-serif' },
            callback: (v) => (v % 360 === 0 ? (v === 1440 ? '24:00' : hhmm(v)) : '') } },
        y: yScale({ min: yMin, max: yMax, ticks: { maxTicksLimit: 5 } }) } },
    plugins: [zoneWashPlugin(A.zones), ditherAreaPlugin({ color: () => C().heart, level: 0.66, cell: 3, intraday: true }), ihHoverDot] };
  if (IH.chart) { charts = charts.filter((x) => x !== IH.chart); IH.chart.destroy(); IH.chart = null; }
  const cv = $('#ihc'); if (!cv) return;
  chart('ihc', cfg); IH.chart = charts[charts.length - 1];
  ihBindPointer(cv, A.pts);
  const nb = IH.dates[i - 1], na = IH.dates[i + 1]; [nb, na].forEach((d) => d && ihDay(d));
}
// Native pointer scrub (desktop + mobile) — x→minute from chartArea only, sticky & rAF-throttled.
function ihBindPointer(cv, pts) {
  const worn = [];
  pts.forEach((p, index) => { if (p && p.y != null) worn.push({ index, minute: Math.floor(p.x), bpm: p.y }); });
  // Binary search nearest worn minute (x-distance only — never Euclidean nearest-point).
  const nearestWorn = (minute) => {
    if (!worn.length) return null;
    let lo = 0, hi = worn.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (worn[mid].minute < minute) lo = mid + 1; else hi = mid;
    }
    let best = worn[lo];
    if (lo > 0 && Math.abs(worn[lo - 1].minute - minute) < Math.abs(best.minute - minute)) best = worn[lo - 1];
    return best;
  };
  let raf = 0, pendingX = null, activeIdx = -1, hovering = false;
  const apply = (clientX) => {
    const ch = IH.chart; if (!ch || !worn.length) return;
    const area = ch.chartArea; const xScale = ch.scales && ch.scales.x;
    if (!area || !xScale || area.right <= area.left) return;
    // Chart.js relative position (CSS px, DPR-safe) — not full canvas width (that skipped padding → wobble).
    const pos = Chart.helpers.getRelativePosition({ clientX, clientY: area.top + 1 }, ch);
    const clamped = Math.min(area.right, Math.max(area.left, pos.x));
    const minute = Math.min(1439, Math.max(0, Math.floor(xScale.getValueForPixel(clamped))));
    const best = nearestWorn(minute);
    if (!best) return;
    const dist = Math.abs(best.minute - minute);
    // Over a long gap: keep last sticky disc (Fathom) instead of clearing → no readout thrash.
    if (dist > 22) {
      if (!hovering) return;
      if (activeIdx !== -2) { activeIdx = -2; ihSetReadout(null, 0, true); }
      return;
    }
    if (best.index === activeIdx && hovering) {
      // Same minute — skip setActiveElements/draw (stops disc flicker).
      return;
    }
    activeIdx = best.index;
    hovering = true;
    ch.setActiveElements([{ datasetIndex: 0, index: best.index }]);
    ch.draw();
    ihSetReadout(best.bpm, best.minute, true);
  };
  const schedule = (clientX) => {
    pendingX = clientX;
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      const x = pendingX; pendingX = null;
      if (x != null) apply(x);
    });
  };
  const clear = () => {
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    pendingX = null; activeIdx = -1; hovering = false;
    const ch = IH.chart; if (ch) { ch.setActiveElements([]); ch.draw(); }
    if (IH.last) ihSetReadout(IH.last.bpm, IH.last.minute, false);
  };
  cv.style.touchAction = 'none';
  cv.onpointermove = (e) => schedule(e.clientX);
  cv.onpointerdown = (e) => { try { cv.setPointerCapture(e.pointerId); } catch (_) {} apply(e.clientX); };
  // Mouse leaving resets to last sample; touch keeps the tapped minute (Fathom-like scrub).
  cv.onpointerleave = (e) => { if (e.pointerType === 'mouse') clear(); };
  cv.onpointercancel = clear;
  cv.onpointerup = (e) => {
    if (e.pointerType === 'mouse') return;
    // Touch end: leave disc + readout on the last scrubbed minute.
  };
}
const XSTEP = () => (matchMedia('(max-width: 760px)').matches ? 360 : 180);
function hmShort(min) { if (min == null) return '—'; const h = Math.floor(min / 60), m = Math.round(min % 60); return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`; }

function pageCoach() {
  const cs = D.coach || {};
  const dynamicSugg = [];
  if (D.recentFlags && D.recentFlags.length) {
    const f = D.recentFlags[D.recentFlags.length - 1];
    dynamicSugg.push(`What could explain "${f.text}" on ${dShort(f.date)}?`);
  }
  if (D.sleepPlanner && D.sleepPlanner.debtMin >= 45) {
    dynamicSugg.push(`How should I clear my ${hm(D.sleepPlanner.debtMin)} sleep debt over the next few nights?`);
  }
  if (D.fitnessAge && D.fitnessAge.biggestLever) {
    dynamicSugg.push(`How can I improve my ${D.fitnessAge.biggestLever.label.toLowerCase()} to lower my Fitness Age?`);
  }
  const baseSugg = ['How has my sleep been this week?', 'Why might my resting HR have gone up recently?', 'Am I recovered enough for a hard workout today?', 'How can I make my bedtime more consistent?', 'Compare my steps this week with last week'];
  const sugg = [...dynamicSugg, ...baseSugg].slice(0, 5);
  const prefillQ = new URLSearchParams(location.hash.split('?')[1]).get('q');
  const pathLabel = cs.path === 'oauth' ? 'SuperGrok' : (cs.path === 'apikey' ? (cs.provider || 'API key') : null);
  view.innerHTML = `<div class="coach-page">
  <header class="page"><div><h1>Coach</h1><p>Wellness guidance only · not medical advice</p></div>
  <div class="row">${cs.configured && pathLabel ? `<span class="pill real"><i></i>${esc(pathLabel)}</span>` : ''}<button type="button" class="btn ghost" id="ctxBtn" aria-expanded="false" aria-controls="ctx">What the coach sees</button>${cs.configured ? '<button type="button" class="btn ghost" id="coachConnBtn">Connection</button>' : ''}${cs.configured ? '<button type="button" class="btn ghost" id="clearChat">New chat</button>' : ''}</div></header>
  <pre class="report" id="ctx" hidden style="margin:0 0 16px"></pre>
  <div id="coachSetup" class="coach-setup" ${cs.configured ? 'hidden' : ''}></div>
  <div class="chat" id="coachChat"${cs.configured ? '' : ' hidden'}>
    <div class="msgs" id="msgs" aria-live="polite"></div>
    ${cs.configured ? `<div class="chips" id="chips">${sugg.map((q) => `<button type="button" class="chip">${esc(q)}</button>`).join('')}</div>` : ''}
    <form class="composer" id="composer"${cs.configured ? '' : ' hidden'}><label for="q" class="sr" style="position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)">Message</label><textarea id="q" rows="1" enterkeyhint="send" placeholder="${cs.configured ? 'Ask about your data…' : 'Coach is off'}" ${cs.configured ? '' : 'disabled'}></textarea><button class="btn" ${cs.configured ? '' : 'disabled'}>Send</button></form>
  </div></div>`;

  const box = $('#msgs');
  const setupEl = $('#coachSetup');
  let pollTimer = null;
  let leftTimer = null;

  const paintChat = () => {
    if (!box) return;
    if (!cs.configured && !chat.length) { box.innerHTML = ''; return; }
    const welcome = chat.length ? '' : `<div class="msg assistant md">${mdHtml(`Hi${D.settings.displayName && D.settings.displayName !== "there" ? " " + D.settings.displayName : ""}. I can see ${D.isSample ? '**sample** data, not yours yet,' : 'your data'} from ${dShort(D.range[0])} to ${dShort(D.range[1])}. Ask me about trends, recovery or habits.`)}</div>`;
    box.innerHTML = welcome + chat.map((m) => {
      if (m.role === 'assistant') return `<div class="msg assistant md">${mdHtml(m.content)}</div>`;
      return `<div class="msg ${m.role}">${esc(m.content)}</div>`;
    }).join('');
    saveChatStore(); requestAnimationFrame(() => { const c = document.getElementById('composer'); if (c) c.scrollIntoView({ block: 'end' }); else window.scrollTo(0, document.documentElement.scrollHeight); });
  };

  function stopPoll() { if (pollTimer) clearInterval(pollTimer); pollTimer = null; if (leftTimer) clearInterval(leftTimer); leftTimer = null; }

  async function refreshCoach() {
    const j = await (await api('/api/coach/auth')).json();
    D.coach = j.coach; Object.assign(cs, j.coach);
    return j.coach;
  }

  function renderSetup() {
    const oa = cs.oauth || {};
    const ak = cs.apikey || {};
    const oauthCard = oa.connected
      ? `<div class="conn-card is-on">
          <div class="conn-head"><h3>SuperGrok</h3><span class="pill real"><i></i>Connected</span></div>
          <p>Using your SuperGrok / X Premium+ subscription through the Grok CLI path. Tokens stay on this server.</p>
          <div class="row">
            ${cs.path === 'oauth' ? '<span class="calm">Active path</span>' : '<button type="button" class="btn ghost" id="preferOAuth">Use SuperGrok</button>'}
            <button type="button" class="btn danger" id="oauthDisconnect">Disconnect</button>
          </div>
        </div>`
      : `<div class="conn-card" id="oauthCard">
          <div class="conn-head"><h3>Connect SuperGrok</h3><span class="pill">Subscription</span></div>
          <p>Sign in with your SuperGrok or X Premium+ account. Usage comes from your subscription.</p>
          <div class="row"><button type="button" class="btn" id="oauthStart">Connect SuperGrok</button></div>
          <div id="oauthFlow"></div>
          <p class="note">If your plan blocks this connection, use an API key from console.x.ai instead.</p>
        </div>`;

    const keyForm = ak.configured
      ? `<div class="conn-card ${cs.path === 'apikey' ? 'is-on' : ''}">
          <div class="conn-head"><h3>API key</h3><span class="pill real"><i></i>Saved</span></div>
          <p>${esc((ak.provider || 'key').toUpperCase())} key on this server: <code>${esc(ak.masked || '••••')}</code>${ak.source === 'env' ? ' (from .env)' : ''}.</p>
          <div class="row">
            ${cs.path === 'apikey' ? '<span class="calm">Active path</span>' : '<button type="button" class="btn ghost" id="preferKey">Use API key</button>'}
            <button type="button" class="btn ghost" id="keyChange">Change key</button>
            <button type="button" class="btn danger" id="keyClear">Remove key</button>
          </div>
          <form id="keyForm" class="key-form" hidden>
            <label>Provider<select name="provider"><option value="xai">xAI (Grok)</option><option value="openai">OpenAI</option><option value="anthropic">Anthropic</option><option value="gemini">Gemini</option></select></label>
            <label>API key<input name="key" type="password" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="Paste your API key" required minlength="8"></label>
            <div class="row"><button class="btn" type="submit">Save key</button><button class="btn ghost" type="button" id="keyCancel">Cancel</button></div>
          </form>
        </div>`
      : `<div class="conn-card">
          <div class="conn-head"><h3>Use an API key</h3><span class="pill">Pay per token</span></div>
          <p>Add a key from console.x.ai (or OpenAI, Anthropic, Gemini). It is saved on this server only and never shown again in full.</p>
          <form id="keyForm" class="key-form">
            <label>Provider<select name="provider"><option value="xai" selected>xAI (Grok)</option><option value="openai">OpenAI</option><option value="anthropic">Anthropic</option><option value="gemini">Gemini</option></select></label>
            <label>API key<input name="key" type="password" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="Paste your API key" required minlength="8"></label>
            <div class="row"><button class="btn" type="submit">Save key</button></div>
          </form>
        </div>`;

    setupEl.innerHTML = `<div class="setup">
      <h2>${cs.configured ? 'Coach connection' : 'Connect the coach'}</h2>
      <p>When you send a message, your provider receives the conversation and a summary of ${D.isSample ? 'sample data' : 'your health data'} from ${dShort(D.range[0])} to ${dShort(D.range[1])}.</p>
      <div class="conn-grid">${oauthCard}${keyForm}</div>
      ${cs.configured ? '<div class="row" style="margin-top:14px"><button type="button" class="btn ghost" id="setupDone">Back to chat</button></div>' : `<p class="asks">Once it’s on, you can ask things like:</p><div class="chips">${sugg.slice(0, 3).map((q) => `<button type="button" class="chip" disabled>${esc(q)}</button>`).join('')}</div>`}
      <p id="setupMsg" class="note" role="status"></p>
    </div>`;
    bindSetup();
  }

  function showSetupMsg(text, bad) {
    const el = $('#setupMsg'); if (!el) return;
    el.textContent = text || '';
    el.style.color = bad ? 'var(--neg)' : 'var(--text-3)';
  }

  function showOAuthFlow(j) {
    const flow = $('#oauthFlow'); if (!flow) return;
    stopPoll();
    const link = j.verification_uri_complete || j.verification_uri;
    flow.innerHTML = `<div class="pairbox coach-pair">${j.qr ? `<div class="qr" aria-label="SuperGrok login QR">${j.qr}</div>` : ''}<div>
      <div class="note" style="margin:0">Open this link and enter the code</div>
      <div class="paircode">${esc(j.user_code)}</div>
      <p class="note" style="margin:6px 0"><a href="${esc(link)}" target="_blank" rel="noopener">${esc(j.verification_uri || link)}</a></p>
      <div class="note" id="oauthLeft" style="margin:0"></div>
      <div class="row" style="margin-top:8px"><button type="button" class="btn ghost" id="oauthCancel">Cancel</button></div>
    </div></div>`;
    const tick = () => {
      const left = Math.max(0, Math.round((j.expires_at - Date.now()) / 1000));
      const t = $('#oauthLeft'); if (t) t.textContent = left ? `Code expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} · waiting for approval…` : 'Expired. Connect again.';
      if (!left) stopPoll();
    };
    tick(); leftTimer = setInterval(tick, 1000);
    const cancel = $('#oauthCancel'); if (cancel) cancel.onclick = async () => { stopPoll(); await api('/api/coach/auth/cancel', { method: 'POST', body: '{}' }); await refreshCoach(); renderSetup(); };
    pollTimer = setInterval(async () => {
      try {
        const r = await api('/api/coach/auth/poll');
        const p = await r.json();
        if (p.status === 'connected') {
          stopPoll();
          Object.assign(cs, p.coach || {});
          D.coach = cs;
          showSetupMsg('SuperGrok connected.');
          await afterConfigured();
          return;
        }
        if (p.status === 'expired' || p.status === 'error') {
          stopPoll();
          showSetupMsg(p.error || 'Login failed.', true);
          await refreshCoach(); renderSetup();
        }
      } catch (e) { /* keep polling */ }
    }, Math.max(2000, (j.interval || 5) * 1000));
  }

  async function afterConfigured() {
    stopPoll();
    await refreshCoach();
    // Rebuild page so chat + chips appear
    render();
  }

  function bindSetup() {
    const start = $('#oauthStart');
    if (start) start.onclick = async () => {
      start.disabled = true; showSetupMsg('Starting SuperGrok login…');
      try {
        const r = await api('/api/coach/auth/start', { method: 'POST', body: '{}' });
        const j = await r.json();
        if (!r.ok) { showSetupMsg(j.error || 'Could not start login.', true); start.disabled = false; return; }
        showSetupMsg('');
        showOAuthFlow(j);
      } catch (e) { showSetupMsg('Unable to reach the server.', true); start.disabled = false; }
    };
    const disc = $('#oauthDisconnect');
    if (disc) disc.onclick = async () => {
      if (!confirm('Disconnect SuperGrok? The coach will use an API key if one is saved, or turn off.')) return;
      await api('/api/coach/auth/disconnect', { method: 'POST', body: '{}' });
      await afterConfigured();
    };
    const po = $('#preferOAuth'); if (po) po.onclick = async () => { await api('/api/coach/prefer', { method: 'POST', body: JSON.stringify({ prefer: 'oauth' }) }); await afterConfigured(); };
    const pk = $('#preferKey'); if (pk) pk.onclick = async () => { await api('/api/coach/prefer', { method: 'POST', body: JSON.stringify({ prefer: 'apikey' }) }); await afterConfigured(); };
    const kc = $('#keyChange'); if (kc) kc.onclick = () => { const f = $('#keyForm'); if (f) f.hidden = false; };
    const kcan = $('#keyCancel'); if (kcan) kcan.onclick = () => { const f = $('#keyForm'); if (f) f.hidden = true; };
    const kclear = $('#keyClear');
    if (kclear) kclear.onclick = async () => {
      if (!confirm('Remove the saved API key from this server?')) return;
      await api('/api/coach/secrets/clear', { method: 'POST', body: '{}' });
      await afterConfigured();
    };
    const kf = $('#keyForm');
    if (kf) kf.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(kf);
      const body = { provider: fd.get('provider'), key: fd.get('key'), prefer: 'apikey' };
      const btn = kf.querySelector('button[type=submit]');
      if (btn) btn.disabled = true;
      showSetupMsg('Saving key…');
      try {
        const r = await api('/api/coach/secrets', { method: 'POST', body: JSON.stringify(body) });
        const j = await r.json();
        if (!r.ok) { showSetupMsg(j.error || 'Could not save key.', true); if (btn) btn.disabled = false; return; }
        kf.reset();
        showSetupMsg('API key saved.');
        await afterConfigured();
      } catch (err) { showSetupMsg('Unable to reach the server.', true); if (btn) btn.disabled = false; }
    };
    const done = $('#setupDone'); if (done) done.onclick = () => { setupEl.hidden = true; const chatEl = $('#coachChat'); if (chatEl) chatEl.hidden = false; };
  }

  renderSetup();
  if (!cs.configured) setupEl.hidden = false;
  paintChat();

  const connBtn = $('#coachConnBtn');
  if (connBtn) connBtn.onclick = () => {
    const open = setupEl.hidden;
    setupEl.hidden = !open;
    if (open) { renderSetup(); const chatEl = $('#coachChat'); if (chatEl && !cs.configured) chatEl.hidden = true; }
    else if (cs.configured) { const chatEl = $('#coachChat'); if (chatEl) chatEl.hidden = false; }
  };

  const q = $('#q');
  const pageChatKey = currentChatKey();
  const pageDataset = D.isSample ? 'sample' : 'real';
  const pageClearGen = D.status && Number.isFinite(D.status.clearGen) ? D.status.clearGen : 0;
  const pageAccountKey = D.status && D.status.accountKey ? D.status.accountKey : 'local';
  if (q) {
    const grow = () => { q.style.height = 'auto'; q.style.height = Math.min(q.scrollHeight + 2, 160) + 'px'; };
    q.addEventListener('input', grow);
    const send = async (text) => {
      if (!text.trim() || !cs.configured) return;
      if (currentChatKey() !== pageChatKey) { render(); return; }
      syncChatStore();
      const sendKey = chatStorageKey;
      const sendEpoch = chatEpoch;
      chat.push({ role: 'user', content: text.trim() }); paintChat(); q.value = ''; grow();
      const thinking = document.createElement('div'); thinking.className = 'msg assistant thinking'; thinking.setAttribute('aria-label', 'Thinking'); thinking.innerHTML = 'Thinking<span>.</span><span>.</span><span>.</span>'; box.appendChild(thinking); requestAnimationFrame(() => { const c = document.getElementById('composer'); if (c) c.scrollIntoView({ block: 'end' }); else window.scrollTo(0, document.documentElement.scrollHeight); });
      try {
        const r = await api('/api/coach', {
          method: 'POST',
          body: JSON.stringify({
            messages: chat.filter((m) => m.role !== 'sys'),
            expectedDataset: pageDataset,
            clearGen: pageClearGen,
            accountKey: pageAccountKey,
          }),
        });
        const j = await r.json().catch(() => ({}));
        if (chatStorageKey !== sendKey || chatEpoch !== sendEpoch) return;
        if (r.status === 409) {
          chat.pop();
          saveChatStore();
          await load();
          render();
          return;
        }
        chat.push(r.ok ? { role: 'assistant', content: j.answer || '(empty reply)' } : { role: 'sys', content: j.error || 'The coach returned an error. Try again.' });
      } catch (e) {
        if (chatStorageKey !== sendKey || chatEpoch !== sendEpoch) return;
        chat.push({ role: 'sys', content: 'Unable to reach the server. Check your connection and try again.' });
      }
      paintChat();
    };
    const composer = $('#composer'); if (composer) composer.onsubmit = (e) => { e.preventDefault(); send(q.value); };
    q.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(q.value); } };
    const chips = $('#chips'); if (chips) chips.onclick = (e) => { const b = e.target.closest('.chip'); if (b) send(b.textContent); };
    if (prefillQ && cs.configured) {
      q.value = prefillQ;
      grow();
      requestAnimationFrame(() => q.focus());
    }
  }
  const cc = $('#clearChat'); if (cc) cc.onclick = () => { chat.length = 0; chatEpoch++; paintChat(); };
  $('#ctxBtn').onclick = async (e) => {
    const btn = e.currentTarget; const el = $('#ctx'); const open = el.hidden;
    if (currentChatKey() !== pageChatKey) { render(); return; }
    if (open && !el.textContent) {
      const qs = new URLSearchParams({ expectedDataset: pageDataset, clearGen: String(pageClearGen), accountKey: pageAccountKey });
      const r = await api(`/api/coach/context?${qs}`);
      if (r.status === 409) { await load(); render(); return; }
      if (currentChatKey() !== pageChatKey) return;
      el.textContent = await r.text();
    }
    el.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
  };
}

function fmtIstShort(ts) {
  return ts ? `${new Date(ts).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })} IST` : '—';
}

const GH_ICO = '<span class="svc-ico" style="--svc-tone:var(--heart-ink)" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7.5 18h9.5a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 7.1 8.5 3.8 3.8 0 0 0 7.5 18z"/><path d="M8.5 13h2l1.2-2.6 1.6 4.2 1.2-1.6h1.5"/></svg></span>';
const DROP_ART = `<svg class="drop-art" viewBox="0 0 84 64" fill="none" aria-hidden="true">
  <rect x="20" y="6" width="44" height="44" rx="9" fill="var(--sheet-2)" stroke="var(--hairline)" stroke-width="1.2"/>
  <rect x="13" y="13" width="58" height="44" rx="10" fill="var(--raise)" stroke="var(--hairline)" stroke-width="1.2"/>
  <path d="M13 24h58" stroke="var(--line)" stroke-width="1.2"/>
  <rect x="21" y="18" width="14" height="3" rx="1.5" fill="var(--steps)" opacity=".85"/>
  <rect x="38" y="18" width="9" height="3" rx="1.5" fill="var(--sleep)" opacity=".85"/>
  <rect x="50" y="18" width="7" height="3" rx="1.5" fill="var(--recov)" opacity=".85"/>
  <path d="M42 48V32M36.5 37.5L42 32l5.5 5.5" stroke="var(--text)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;
const MINI_CHEV = '<svg class="disc-chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const DATA_ICO = '<span class="svc-ico" style="--svc-tone:var(--recov-ink)" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="6" rx="7" ry="2.8"/><path d="M5 6v6c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8V6"/><path d="M5 12v6c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8v-6"/></svg></span>';
function groupImports(list) {
  const out = [];
  const srcName = (s) => (s === 'health-connect' ? 'Phone sync' : s === 'google-health-api' ? 'Google Health API' : 'Upload');
  for (const item of (list || []).slice().reverse()) {
    const t = Date.parse(item.at) || 0;
    const src = item.source || 'upload';
    const prev = out[out.length - 1];
    // Coalesce rapid consecutive sync bursts from the same source within 10 minutes
    if (prev && prev.src === src && src !== 'upload' && prev.t && t && Math.abs(prev.t - t) <= 10 * 60 * 1000) {
      prev.count++;
      prev.maxDays = Math.max(prev.maxDays, item.days || 0);
      prev.sumDays += item.days || 0;
      continue;
    }
    out.push({ at: item.at, t, src, label: srcName(src), days: item.days || 0, maxDays: item.days || 0, sumDays: item.days || 0, files: item.files || 0, count: 1 });
  }
  return out;
}

function pageData() {
  const st = D.status;
  const realDays = st.real && st.real.days ? st.real.days : 0;
  const realSleep = st.real && Number.isFinite(st.real.sleepSessions) ? st.real.sleepSessions : 0;
  const realRangeTxt = st.real && Array.isArray(st.real.range) && st.real.range.length === 2 ? `${dShort(st.real.range[0])} – ${dShort(st.real.range[1])}` : 'No real data';
  const rawImports = (st.real && Array.isArray(st.real.imports)) ? st.real.imports : [];
  const grouped = groupImports(rawImports);
  const latestImp = grouped[0] || null;
  const importsHtml = grouped.length
    ? `<div class="imports-scroll"><div class="tablewrap"><table><tbody>${grouped.slice(0, 15).map((g) => {
        const detail = g.src === 'upload'
          ? `${plural(g.days, 'day')}, ${plural(g.files, 'file')}`
          : g.count > 1
            ? `${g.label} · ${plural(g.count, 'batch', 'batches')} (${plural(g.maxDays, 'day')})`
            : `${g.label} · ${plural(g.days, 'day')}`;
        return `<tr><td>${esc(fmtIstShort(g.at))}</td><td class="num">${esc(detail)}</td></tr>`;
      }).join('')}</tbody></table></div></div>`
    : '<p class="calm">No imports yet.</p>';
  view.innerHTML = `
  <header class="page"><div><h1>Settings</h1><p>Goals, sync connections &amp; local data</p></div></header>
  <div class="grid g2 settings">
    <div class="card full"><h2>Goals &amp; profile <small>Age &amp; sex power Fitness Age and VO₂ max</small></h2>
      <form id="setForm" class="set-fields"><label class="f-wide">Display name<input name="displayName" type="text" maxlength="40" value="${D.settings.displayName === 'there' ? '' : esc(D.settings.displayName || '')}" placeholder="Optional"></label>
      <label>Daily step goal<input name="stepGoal" type="number" inputmode="numeric" min="1000" step="500" value="${D.settings.stepGoal}"></label>
      <label>Sleep goal (hrs)<input name="sleepH" type="number" inputmode="decimal" min="4" max="12" step="0.25" value="${D.settings.sleepGoalMinutes / 60}"></label>
      <label>Age<input name="age" type="number" inputmode="numeric" min="13" max="100" value="${D.settings.age || ''}" placeholder="Optional"></label>
      <label>Sex<select name="sex" class="set-sel"><option value="">Optional</option><option value="male"${D.settings.sex === 'male' ? ' selected' : ''}>Male</option><option value="female"${D.settings.sex === 'female' ? ' selected' : ''}>Female</option></select></label>
      <div class="row" style="flex-basis:100%"><button class="btn">Save goals</button><output id="goalStatus" role="status"></output></div></form>
    </div>
    <div class="card" id="ghCard"><h2><span class="card-title-ico">${GH_ICO}Google Health API</span></h2><p class="calm">Loading…</p></div>
    <div class="card"><h2><span class="card-title-ico">${DATA_ICO}Showing now</span> ${D.isSample ? '<span class="pill sample"><i></i>Sample data</span>' : '<span class="pill real"><i></i>Your data</span>'}</h2>
      <div class="data-stats">
        <div class="data-stat"><span>Days</span><strong>${realDays ? fmt(realDays) : 'Sample'}</strong><small>${esc(realRangeTxt)}</small></div>
        <div class="data-stat"><span>Sleep</span><strong>${realDays ? fmt(realSleep) : '—'}</strong><small>${realDays ? (realSleep === 1 ? 'session' : 'sessions') : 'Demo dataset'}</small></div>
        <div class="data-stat"><span>Last sync</span><strong>${latestImp ? esc(new Date(latestImp.at).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false })) : '—'}</strong><small>${latestImp ? `${esc(new Date(latestImp.at).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' }))} · ${esc(latestImp.label)}` : 'Not synced'}</small></div>
      </div>
      ${realDays ? `<div class="row"><button type="button" class="btn${D.isSample ? '' : ' ghost'}" id="toggleSrc">${D.isSample ? 'Show my data' : 'Show sample data'}</button><a class="btn ghost" href="/api/export.csv" download>Export CSV</a><a class="btn ghost" href="/api/export.json" download>Export JSON</a><button type="button" class="btn danger" id="clearReal">Delete uploaded data</button></div>` : `<div class="row"><a class="btn ghost" href="/api/export.csv" download>Export CSV</a><a class="btn ghost" href="/api/export.json" download>Export JSON</a></div>`}
      ${grouped.length ? `<details class="mini-disc"><summary>Sync history (${grouped.length})${MINI_CHEV}</summary>${importsHtml}</details>` : ''}
    </div>
    <div class="card"><h2>Upload export</h2>
      <div class="drop" id="drop">${DROP_ART}<p><b>Drop Takeout .zip or folder</b><br>JSON &amp; CSV exports also supported</p>
        <div class="row" style="justify-content:center"><label class="btn">Choose files<input type="file" id="fileIn" multiple accept=".zip,.json,.csv" hidden></label><label class="btn ghost">Choose folder<input type="file" id="dirIn" webkitdirectory multiple hidden></label></div></div>
      <div id="upStatus" class="note" role="status"></div><pre class="report" id="upReport" style="display:none"></pre>
      <details class="mini-disc"><summary>Local storage details${MINI_CHEV}</summary><p class="note" style="margin:0">Parsed locally into <code>data/store.json</code>. Raw export kept in <code>data/takeout-raw/</code>. Re-uploading merges new days.</p></details>
    </div>
    <details class="card full"><summary>How to get your export</summary>
      <h3 style="margin-top:0">Google Takeout (full history, recommended)</h3>
      <ol class="steps"><li>Open <a href="https://takeout.google.com/" target="_blank" rel="noopener">takeout.google.com</a> with your Google Health account.</li>
      <li>Select <b>Deselect all</b> → tick <b>Google Health</b> (or <b>Fitbit</b>) → <b>.zip</b> (2 GB) → <b>Create export</b>.</li>
      <li>Drop the downloaded zip(s) above.</li></ol>
      <h3>Quick option</h3>
      <ol class="steps"><li>Google Account → <b>Data &amp; privacy</b> → Google Health export (or legacy fitbit.com CSV/JSON).</li></ol>
    </details>
  </div>`;
  const drop = $('#drop');
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', async (e) => { const files = await filesFromDrop(e.dataTransfer); uploadFiles(files); });
  $('#fileIn').onchange = (e) => uploadFiles([...e.target.files].map((f) => ({ file: f, path: f.name })));
  $('#dirIn').onchange = (e) => uploadFiles([...e.target.files].map((f) => ({ file: f, path: f.webkitRelativePath || f.name })));
  const t = $('#toggleSrc'); if (t) t.onclick = async () => { await api('/api/source', { method: 'POST', body: JSON.stringify({ active: D.isSample ? 'real' : 'sample' }) }); await load(); render(); };
  const cr = $('#clearReal'); if (cr) cr.onclick = async () => { if (!confirm('Delete all uploaded data from this app? Your Google data is not affected.')) return; await api('/api/clear-real', { method: 'POST' }); clearAllChats(); await load(); render(); };
  const setForm = $('#setForm');
  let profileLoaded = !D.isSample;
  const touchedFields = new Set();
  setForm.addEventListener('input', (e) => { if (e.target && e.target.name) touchedFields.add(e.target.name); });
  setForm.addEventListener('change', (e) => { if (e.target && e.target.name) touchedFields.add(e.target.name); });
  if (D.isSample) {
    api('/api/status').then((r) => (r.ok ? r.json() : null)).then((j) => {
      if (!j || !j.settings || !setForm.isConnected) return;
      const s = j.settings;
      if (!touchedFields.has('displayName') && setForm.elements.displayName) setForm.elements.displayName.value = s.displayName && s.displayName !== 'there' ? s.displayName : '';
      if (!touchedFields.has('stepGoal') && setForm.elements.stepGoal && Number.isFinite(s.stepGoal)) setForm.elements.stepGoal.value = s.stepGoal;
      if (!touchedFields.has('sleepH') && setForm.elements.sleepH && Number.isFinite(s.sleepGoalMinutes)) setForm.elements.sleepH.value = s.sleepGoalMinutes / 60;
      if (!touchedFields.has('age') && setForm.elements.age) setForm.elements.age.value = s.age || '';
      if (!touchedFields.has('sex') && setForm.elements.sex) setForm.elements.sex.value = s.sex || '';
      profileLoaded = true;
    }).catch(() => {});
  }
  setForm.onsubmit = async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    const status = $('#goalStatus');
    const body = {
      stepGoal: +f.get('stepGoal'),
      sleepGoalMinutes: Math.round(+f.get('sleepH') * 60),
    };
    if (profileLoaded || touchedFields.has('displayName')) body.displayName = String(f.get('displayName') || '').trim();
    if (profileLoaded || touchedFields.has('age')) body.age = f.get('age') ? +f.get('age') : null;
    if (profileLoaded || touchedFields.has('sex')) body.sex = String(f.get('sex') || '');
    try {
      const response = await api('/api/settings', { method: 'POST', body: JSON.stringify(body) });
      if (!response.ok) throw new Error();
      await load();
      if (!form.isConnected) return;
      render({ keepScroll: true });
      $('#goalStatus').textContent = 'Saved';
    } catch {
      status.textContent = 'Could not save goals. Try again.';
    }
  };
  if (window.hcCard) window.hcCard(view.querySelector('.grid.g2')); // Phone sync (Health Connect) card, public/hc.js
  initGoogleHealthCard();
}

function initGoogleHealthCard() {
  const card = $('#ghCard');
  if (!card) return;
  const qParam = new URLSearchParams(location.hash.split('?')[1]).get('google');
  const MSG = {
    connected: 'Google account connected. Initial sync started — data will appear shortly.',
    account_not_linked: 'This Google account has no Google Health profile yet. Set it up in Google Health / Fitbit first.',
    expired: 'Sign-in link expired. Please try Connect Google again.',
    access_denied: 'Google sign-in was cancelled.',
    auth_revoked: 'Google access expired or was revoked. Connect again to resume syncing.',
    no_id_token: 'Google did not return an account identity. Please try again.',
    email_unverified: 'Your Google account email is not verified.',
    account_mismatch: 'Stored data belongs to a different Google account. Remove your data below before switching accounts.',
    not_configured: 'Save your Google OAuth Client ID and Secret first.',
  };
  let pollTimer = null;
  const stopPoll = () => { if (pollTimer) clearInterval(pollTimer); pollTimer = null; };

  const renderCard = (s, notice = null) => {
    if (!card.isConnected) { stopPoll(); return; }
    const pill = s.connected
      ? '<span class="pill real"><i></i>Connected</span>'
      : s.revoked
        ? '<span class="pill sample"><i></i>Reconnect needed</span>'
        : s.clientConfigured
          ? '<span class="pill">Ready</span>'
          : '<span class="pill">Setup needed</span>';
    const noteText = notice || (qParam && MSG[qParam]) || null;
    const isErr = qParam && qParam !== 'connected' && !notice;
    const errHtml = noteText
      ? `<p class="note" style="margin:0 0 12px;color:${isErr ? 'var(--neg)' : 'var(--pos)'}">${esc(noteText)}${qParam === 'account_not_linked' && s.signupUrl ? ` <a href="${esc(s.signupUrl)}" target="_blank" rel="noopener">Open Google Health signup</a>` : ''}</p>`
      : '';
    const lastSync = s.lastSyncAt
      ? `${new Date(s.lastSyncAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })} IST`
      : null;
    const bgNote = s.hrBackfill ? ` Backfilling older heart rate (${s.hrBackfill.done}/${s.hrBackfill.total} days)…` : '';
    const acctLabel = D && D.isSample ? 'Google account (hidden in sample mode)' : (s.email || 'Google account');
    const summaryLine = s.connected
      ? `<p style="margin:0 0 10px"><b>${esc(acctLabel)}</b>${lastSync ? ` · synced ${esc(lastSync)}` : ''}.${s.syncing ? ' Syncing…' : bgNote}</p>`
      : `<p style="margin:0 0 12px;color:var(--text-2)">Direct 15-min cloud sync for sleep, steps, HRV, SpO₂ &amp; intraday HR.</p>`;
    const deviceWarn = s.connected && s.pairedDevices === 'none'
      ? `<p class="note" style="margin:0 0 10px;color:var(--neg)">Google Health reports no paired Fitbit device on this account yet.</p>`
      : '';
    const lastErrText = s.lastError && MSG[s.lastError] ? MSG[s.lastError] : s.lastError;
    const lastErr = s.lastError && !s.syncing
      ? `<p class="note" style="margin:0 0 10px;color:var(--neg)">Last sync note: ${MSG[s.lastError] ? esc(lastErrText) : `<code>${esc(lastErrText)}</code>`}</p>`
      : '';
    const actions = s.connected
      ? `<div class="row" style="margin-top:10px">
          <button type="button" class="btn" id="ghSyncNow" ${s.syncing ? 'disabled' : ''}>${s.syncing ? 'Syncing…' : 'Sync now'}</button>
          <button type="button" class="btn ghost" id="ghSync90" ${s.syncing ? 'disabled' : ''}>Sync 90 days</button>
          <a class="btn ghost" href="/oauth/start?switch=1">Switch account</a>
          <button type="button" class="btn danger" id="ghDisconnect" ${s.syncing ? 'disabled' : ''}>Disconnect</button>
        </div>`
      : s.clientConfigured
        ? `<div class="row" style="margin-top:10px">
            <a class="btn" href="/oauth/start">Connect Google</a>
            ${!s.fromEnv ? '<button type="button" class="btn ghost" id="ghEditCfg">OAuth client</button>' : ''}
          </div>`
        : '';
    const showForm = !s.clientConfigured;
    const cfgForm = `<form id="ghCfgForm" class="key-form" style="margin-top:12px" ${showForm ? '' : 'hidden'}>
        <label>Google OAuth Client ID<input name="clientId" type="text" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="123456789-abc.apps.googleusercontent.com" required></label>
        <label>Google OAuth Client Secret<input name="clientSecret" type="password" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="GOCSPX-…" required></label>
        <label>Redirect URI (optional — defaults to this host)<input name="redirectUri" type="url" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="${esc(s.redirectUri || '')}"></label>
        <div class="row"><button class="btn">Save OAuth client</button><output id="ghCfgOut" role="status"></output></div>
      </form>`;
    const redirHint = `<details class="mini-disc"${showForm ? ' open' : ''}><summary>OAuth redirect URI${MINI_CHEV}</summary><p class="note" style="margin:0"><code>${esc(s.redirectUri || (location.origin + '/oauth/callback'))}</code>${s.fromEnv ? ' · from <code>.env</code>' : s.clientIdMasked ? ` · <code>${esc(s.clientIdMasked)}</code>` : ''}</p></details>`;

    card.innerHTML = `<h2><span class="card-title-ico">${GH_ICO}Google Health API</span> ${pill}</h2>${errHtml}${summaryLine}${deviceWarn}${lastErr}${actions}${cfgForm}${redirHint}`;

    const editBtn = $('#ghEditCfg', card);
    if (editBtn) editBtn.onclick = () => { const f = $('#ghCfgForm', card); if (f) f.hidden = !f.hidden; };

    const cfgF = $('#ghCfgForm', card);
    if (cfgF) cfgF.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(cfgF);
      const out = $('#ghCfgOut', card);
      if (out) out.textContent = 'Saving…';
      try {
        const r = await api('/api/google-health/config', {
          method: 'POST',
          body: JSON.stringify({ clientId: fd.get('clientId'), clientSecret: fd.get('clientSecret'), redirectUri: fd.get('redirectUri') }),
        });
        const j = await r.json();
        if (!r.ok) { if (out) out.textContent = j.error || 'Failed to save'; return; }
        renderCard(j.status, 'OAuth client saved. Click Connect Google to authorize.');
      } catch (err) { if (out) out.textContent = err.message; }
    };

    const runSync = async (days) => {
      renderCard({ ...s, syncing: true });
      try {
        const payload = days > 14 ? { days, intradayDays: days } : { days };
        const r = await api('/api/google-health/sync', { method: 'POST', body: JSON.stringify(payload) });
        const j = await r.json();
        if (!r.ok) { renderCard(j.status || { ...s, syncing: false, lastError: j.error || 'sync_failed' }); return; }
        await load();
        if (!card.isConnected) return;
        render({ keepScroll: true });
      } catch (err) {
        renderCard({ ...s, syncing: false, lastError: err.message });
      }
    };
    const bNow = $('#ghSyncNow', card); if (bNow) bNow.onclick = () => runSync(7);
    const b90 = $('#ghSync90', card); if (b90) b90.onclick = () => runSync(90);
    const bDisc = $('#ghDisconnect', card); if (bDisc) bDisc.onclick = async () => {
      if (!confirm('Disconnect Google Health API? Synced data already on this dashboard stays.')) return;
      const r = await api('/api/google-health/disconnect', { method: 'POST' });
      const j = await r.json();
      if (r.ok && j.status) renderCard(j.status, 'Disconnected from Google Health API.');
    };

    if ((s.syncing || s.hrBackfill) && !pollTimer) {
      pollTimer = setInterval(async () => {
        if (!card.isConnected) return stopPoll();
        try {
          const cur = await (await api('/api/google-health/status')).json();
          if (!cur.syncing && !cur.hrBackfill) {
            stopPoll();
            await load();
            if (card.isConnected) render({ keepScroll: true });
          } else {
            renderCard(cur);
          }
        } catch { stopPoll(); }
      }, 2500);
    }
  };

  api('/api/google-health/status')
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status))))
    .then((s) => renderCard(s))
    .catch(() => { if (card.isConnected) card.innerHTML = `<h2><span class="card-title-ico">${GH_ICO}Google Health API</span></h2><p class="calm">Unavailable in offline preview.</p>`; });
}
async function filesFromDrop(dt) {
  const out = []; const items = [...(dt.items || [])].map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  if (!items.length) return [...dt.files].map((f) => ({ file: f, path: f.name }));
  const walk = (entry, p) => new Promise((res) => {
    if (entry.isFile) entry.file((f) => { out.push({ file: f, path: p + f.name }); res(); }, res);
    else { const rd = entry.createReader(); const all = []; const next = () => rd.readEntries(async (ents) => { if (!ents.length) { for (const e of all) await walk(e, p + entry.name + '/'); res(); } else { all.push(...ents); next(); } }, res); next(); }
  });
  for (const it of items) await walk(it, '');
  return out;
}
async function uploadFiles(list) {
  list = list.filter((x) => /\.(zip|json|csv)$/i.test(x.path));
  const s = $('#upStatus'); const rep = $('#upReport');
  if (!list.length) { s.textContent = 'No .zip, .json or .csv files found. Choose the Takeout zip or the files inside it.'; return; }
  const total = list.reduce((t, x) => t + x.file.size, 0);
  s.textContent = `Uploading ${list.length} file${list.length === 1 ? '' : 's'}, ${(total / 1048576).toFixed(1)} MB…`;
  const fd = new FormData(); for (const x of list) { fd.append('paths', x.path); fd.append('files', x.file, x.file.name); }
  const xhr = new XMLHttpRequest(); xhr.open('POST', '/api/upload');
  xhr.upload.onprogress = (e) => { if (e.lengthComputable) s.textContent = `Uploading… ${Math.round(e.loaded / e.total * 100)}%` + (e.loaded === e.total ? '. Parsing, large exports can take a minute…' : ''); };
  xhr.onload = async () => {
    let j = {}; try { j = JSON.parse(xhr.responseText); } catch {}
    if (xhr.status === 401) return (location.href = '/login');
    if (xhr.status !== 200) { s.innerHTML = `<span style="color:var(--neg)">Upload failed: ${esc(j.error || xhr.status)}</span>`; return; }
    const r = j.report;
    s.innerHTML = j.ok ? `<span style="color:var(--pos)">Imported ${r.daysWithData} days (${r.dateRange[0]} to ${r.dateRange[1]}) and ${r.sleepSessions} sleep ${r.sleepSessions === 1 ? 'session' : 'sessions'}.</span> The dashboards now show your data.` : '<span style="color:var(--neg)">No recognisable health data in those files.</span> Check that you exported Google Health or Fitbit data.';
    rep.style.display = 'block'; rep.textContent = JSON.stringify({ recognisedFiles: r.byType, filesSeen: r.filesSeen, filesParsed: r.filesParsed, skipped: r.skippedCount, sampleSkipped: r.skipped.slice(0, 8), warnings: r.warnings.slice(0, 8) }, null, 2);
    if (j.ok) {
      await load();
      srcPill();
      if (s.isConnected) {
        render({ keepScroll: true });
        $('#upStatus').replaceWith(s);
        $('#upReport').replaceWith(rep);
      }
    }
  };
  xhr.onerror = () => { s.innerHTML = '<span style="color:var(--neg)">Network error during upload. Check your connection and try again.</span>'; };
  xhr.send(fd);
}


// ---------------- theme (Light / Dark / System) ----------------
const THEME_KEY = 'air-theme';
function themePref() {
  const v = localStorage.getItem(THEME_KEY);
  return (v === 'light' || v === 'dark' || v === 'system') ? v : 'system';
}
function resolveTheme(pref = themePref()) {
  if (pref === 'light' || pref === 'dark') return pref;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
function applyTheme(pref = themePref()) {
  const resolved = resolveTheme(pref);
  document.documentElement.setAttribute('data-theme', resolved);
  document.documentElement.style.colorScheme = resolved;
  const metaColor = css('--theme-meta') || (resolved === 'light' ? '#f6f6f3' : '#141414');
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => { m.content = metaColor; });
  const ctl = document.getElementById('themeCtl');
  if (ctl) {
    ctl.querySelectorAll('[data-theme-pref]').forEach((b) => {
      const on = b.dataset.themePref === pref;
      b.setAttribute('aria-checked', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
    });
  }
  return resolved;
}
function setThemePref(pref) {
  if (pref !== 'light' && pref !== 'dark' && pref !== 'system') pref = 'system';
  if (pref === 'system') localStorage.removeItem(THEME_KEY);
  else localStorage.setItem(THEME_KEY, pref);
  applyTheme(pref);
  clearDitherCache();
  chartDefaultsSet = false;
  if (D) render({ keepScroll: true });
}
applyTheme();
const themeCtl = document.getElementById('themeCtl');
if (themeCtl) {
  themeCtl.addEventListener('click', (e) => {
    const b = e.target.closest('[data-theme-pref]');
    if (!b) return;
    setThemePref(b.dataset.themePref);
  });
  themeCtl.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
    const btns = [...themeCtl.querySelectorAll('[data-theme-pref]')];
    const cur = btns.findIndex((b) => b.getAttribute('aria-checked') === 'true');
    if (!btns.length) return;
    e.preventDefault();
    let idx = cur < 0 ? 0 : cur;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') idx = (idx + 1) % btns.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') idx = (idx - 1 + btns.length) % btns.length;
    else if (e.key === 'Home') idx = 0;
    else if (e.key === 'End') idx = btns.length - 1;
    setThemePref(btns[idx].dataset.themePref);
    btns[idx].focus();
  });
}

// ---------------- router ----------------
const PAGES = { today: pageToday, overview: pageOverview, sleep: pageSleep, activity: pageActivity, heart: pageHeart, coach: pageCoach, data: pageData };
let _seenDitherKeys = new Set();
// ---------------- bespoke popovers (Calendar + Wake Time picker) ----------------
let _activePopClose = null;
function closeActivePopover() {
  if (_activePopClose) { const fn = _activePopClose; _activePopClose = null; fn(); }
}
const CAL_ICO = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="12" height="11" rx="2"/><path d="M5 1.8V4M11 1.8V4M2 6.5h12"/></svg>';
const CHEV_DN = '<svg class="dp-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 6.2 8 9.8l3.5-3.6"/></svg>';

function clampPopover(pop) {
  pop.style.left = '';
  pop.style.right = '';
  const r = pop.getBoundingClientRect();
  const pad = 12;
  if (r.left < pad) {
    const curRight = parseFloat(getComputedStyle(pop).right) || 0;
    pop.style.right = `${Math.round(curRight - (pad - r.left))}px`;
  } else if (r.right > window.innerWidth - pad) {
    const curRight = parseFloat(getComputedStyle(pop).right) || 0;
    pop.style.right = `${Math.round(curRight + (r.right - (window.innerWidth - pad)))}px`;
  }
}

function mountCalendarPopover(hostEl, triggerBtn, { selectedDate, availableDates, latestDate, onSelect }) {
  if (!hostEl || !triggerBtn || !availableDates || !availableDates.length) return;
  const availSet = new Set(availableDates);
  const sorted = [...availSet].sort();
  const minYM = sorted[0].slice(0, 7);
  const maxYM = sorted[sorted.length - 1].slice(0, 7);
  let pop = hostEl.querySelector('.cal-pop');
  if (!pop) {
    pop = document.createElement('div');
    pop.className = 'ui-pop cal-pop';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', 'Choose a recorded date');
    pop.hidden = true;
    hostEl.appendChild(pop);
  }
  const init = dd(selectedDate || sorted[sorted.length - 1]);
  let viewY = init.getUTCFullYear();
  let viewM = init.getUTCMonth();

  const drawMonth = () => {
    const ym = `${viewY}-${String(viewM + 1).padStart(2, '0')}`;
    const firstDow = (new Date(Date.UTC(viewY, viewM, 1)).getUTCDay() + 6) % 7; // Mon=0..Sun=6
    const daysInMonth = new Date(Date.UTC(viewY, viewM + 1, 0)).getUTCDate();
    const cells = [];
    for (let i = 0; i < firstDow; i++) cells.push('<span aria-hidden="true"></span>');
    for (let day = 1; day <= daysInMonth; day++) {
      const iso = `${viewY}-${String(viewM + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const has = availSet.has(iso);
      const sel = iso === selectedDate;
      cells.push(`<button type="button" class="cal-day${has ? ' is-has' : ''}${sel ? ' is-sel' : ''}" data-day="${iso}"${has ? '' : ' disabled'} aria-label="${dFull(iso)}${has ? '' : ' (no data)'}"${sel ? ' aria-current="date"' : ''}>${day}</button>`);
    }
    const atLatest = !latestDate || selectedDate === latestDate;
    pop.innerHTML = `
      <div class="cal-head">
        <button type="button" class="dp-btn cal-prev" aria-label="Previous month"${ym <= minYM ? ' disabled' : ''}>${chev(-1)}</button>
        <strong>${MONL[viewM]} ${viewY}</strong>
        <button type="button" class="dp-btn cal-next" aria-label="Next month"${ym >= maxYM ? ' disabled' : ''}>${chev(1)}</button>
      </div>
      <div class="cal-wd" aria-hidden="true"><span>M</span><span>T</span><span>W</span><span>T</span><span>F</span><span>S</span><span>S</span></div>
      <div class="cal-grid">${cells.join('')}</div>
      <div class="cal-foot"><span>${dShort(sorted[0])} – ${dShort(sorted[sorted.length - 1])}</span><button type="button" class="cal-latest"${atLatest ? ' disabled' : ''}>Latest</button></div>`;
    const prev = pop.querySelector('.cal-prev');
    const next = pop.querySelector('.cal-next');
    if (prev) prev.onclick = (e) => { e.stopPropagation(); viewM--; if (viewM < 0) { viewM = 11; viewY--; } drawMonth(); };
    if (next) next.onclick = (e) => { e.stopPropagation(); viewM++; if (viewM > 11) { viewM = 0; viewY++; } drawMonth(); };
    const lat = pop.querySelector('.cal-latest');
    if (lat) lat.onclick = (e) => { e.stopPropagation(); closeActivePopover(); if (latestDate) onSelect(latestDate); };
    pop.querySelectorAll('.cal-day:not(:disabled)').forEach((b) => {
      b.onclick = (e) => { e.stopPropagation(); closeActivePopover(); onSelect(b.dataset.day); };
    });
  };

  const close = () => {
    pop.hidden = true;
    triggerBtn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onOutside, true);
    document.removeEventListener('keydown', onKey);
  };
  const onOutside = (e) => { if (!hostEl.contains(e.target)) closeActivePopover(); };
  const onKey = (e) => { if (e.key === 'Escape') { closeActivePopover(); triggerBtn.focus(); } };

  triggerBtn.onclick = (e) => {
    e.stopPropagation();
    const opening = pop.hidden;
    closeActivePopover();
    if (!opening) return;
    const cur = dd(selectedDate || sorted[sorted.length - 1]);
    viewY = cur.getUTCFullYear();
    viewM = cur.getUTCMonth();
    drawMonth();
    pop.hidden = false;
    clampPopover(pop);
    triggerBtn.setAttribute('aria-expanded', 'true');
    _activePopClose = close;
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('keydown', onKey);
  };
}

function mountTimePopover(hostEl, btnEl, inputEl, { onPick }) {
  if (!hostEl || !btnEl || !inputEl) return;
  let pop = hostEl.querySelector('.time-pop');
  if (!pop) {
    pop = document.createElement('div');
    pop.className = 'ui-pop time-pop';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', 'Choose target wake time');
    pop.hidden = true;
    hostEl.appendChild(pop);
  }
  const PRESETS = ['05:30', '06:00', '06:30', '07:00', '07:30', '08:00', '08:30', '09:00'];
  const draw = () => {
    const cur = inputEl.value || '07:00';
    pop.innerHTML = `
      <div class="time-pop-head"><strong>Target wake time</strong><span>24-hour</span></div>
      <div class="time-presets">${PRESETS.map((t) => `<button type="button" class="time-preset${t === cur ? ' is-sel' : ''}" data-t="${t}">${t}</button>`).join('')}</div>
      <div class="time-nudge">
        <button type="button" data-d="-15">−15m</button>
        <button type="button" data-d="-5">−5m</button>
        <output>${esc(cur)}</output>
        <button type="button" data-d="5">+5m</button>
        <button type="button" data-d="15">+15m</button>
      </div>`;
    pop.querySelectorAll('.time-preset').forEach((b) => {
      b.onclick = (e) => { e.stopPropagation(); onPick(b.dataset.t); draw(); closeActivePopover(); };
    });
    pop.querySelectorAll('.time-nudge button').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        const m = parseHHMM(inputEl.value);
        if (m == null) return;
        const next = fmtClock24(m + (+b.dataset.d));
        onPick(next);
        draw();
      };
    });
  };
  const close = () => {
    pop.hidden = true;
    btnEl.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onOutside, true);
    document.removeEventListener('keydown', onKey);
  };
  const onOutside = (e) => { if (!hostEl.contains(e.target)) closeActivePopover(); };
  const onKey = (e) => { if (e.key === 'Escape') { closeActivePopover(); btnEl.focus(); } };
  const open = () => {
    if (!pop.hidden) return;
    closeActivePopover();
    draw();
    pop.hidden = false;
    clampPopover(pop);
    btnEl.setAttribute('aria-expanded', 'true');
    _activePopClose = close;
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('keydown', onKey);
  };
  btnEl.onclick = (e) => { e.stopPropagation(); if (pop.hidden) open(); else closeActivePopover(); };
  inputEl.addEventListener('click', (e) => { e.stopPropagation(); open(); });
  inputEl.addEventListener('input', () => { if (!pop.hidden) draw(); });
}

function render(opts = {}) {
  closeActivePopover();
  if (!D) return;
  destroyCharts();
  const r = (location.hash.replace(/^#\//, '') || 'today').split('?')[0];
  document.querySelectorAll('nav a.tab').forEach((a) => { const on = a.dataset.r === r; a.classList.toggle('active', on); if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  if (D.empty && r !== 'data' && r !== 'coach') view.innerHTML = `<div class="card empty"><p>No data yet.</p><a class="btn" href="#/data">Upload your export</a></div>`;
  else (PAGES[r] || pageToday)();
  bindRange(); srcPill();
  const shouldSweep = !opts.keepScroll;
  requestAnimationFrame(() => drawDitherCanvases(view, { animate: shouldSweep }));
  if (!opts.keepScroll) window.scrollTo(0, 0);
  firstPaint = false;
  animMode = 'page';
}
window.addEventListener('hashchange', () => render());
// Delegated row-to-day drill-down for tables (Recent nights, Recent workouts)
view.addEventListener('click', (e) => {
  if (e.target.closest('a, button, input, select, textarea')) return;
  const sel = window.getSelection && String(window.getSelection());
  if (sel) return;
  const tr = e.target.closest('tr.is-link[data-href]');
  if (tr) location.hash = tr.dataset.href;
});
// Keyboard Left/Right day stepping on Today + Escape to dismiss open disclosure panels
window.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'Escape') {
    for (const [panelId, btnId] of [['whyPanel', 'whyBtn'], ['hmPanel', 'hmBtn'], ['ctx', 'ctxBtn']]) {
      const panel = document.getElementById(panelId);
      const btn = document.getElementById(btnId);
      if (panel && !panel.hidden) {
        panel.hidden = true;
        if (btn) { btn.setAttribute('aria-expanded', 'false'); btn.focus(); }
      }
    }
    return;
  }
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  const tag = (document.activeElement && document.activeElement.tagName) || '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (document.activeElement && document.activeElement.isContentEditable)) return;
  const r = (location.hash.replace(/^#\//, '') || 'today').split('?')[0];
  if (r !== 'today') return;
  const sel = e.key === 'ArrowLeft' ? 'a[aria-label="Previous recorded day"]' : 'a[aria-label="Next recorded day"]';
  const link = view.querySelector(sel);
  if (link) { e.preventDefault(); _skipNextDitherAnim = true; location.hash = link.getAttribute('href'); }
});
let _ditherResizeRaf = 0;
window.addEventListener('resize', () => {
  const seg = $('#rangeSeg'); if (seg) placeThumb(seg);
  if (!_ditherResizeRaf) _ditherResizeRaf = requestAnimationFrame(() => { _ditherResizeRaf = 0; drawDitherCanvases(view); });
});
// re-theme charts when OS scheme changes and preference is System
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (themePref() !== 'system') return;
  applyTheme('system');
  clearDitherCache();
  chartDefaultsSet = false;
  if (D) render({ keepScroll: true });
});
$('#logout').onclick = async (e) => { e.preventDefault(); clearAllChats(); await api('/api/logout', { method: 'POST' }); location.href = '/login'; };
load().then(() => render()).catch((e) => { if (e.message !== 'auth') view.innerHTML = `<div class="card empty">Unable to load the dashboard: ${esc(e.message)}. Reload to try again.</div>`; });
