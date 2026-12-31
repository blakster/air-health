/* Poise · Poolside Rich Canvas Instrument Engine
   Zero-dependency HiDPI Canvas primitives + pointer & keyboard [role="slider"] scrubbing. */
(function () {
  const clamp = (x, l = 0, h = 1) => Math.max(l, Math.min(h, x));
  const round = Math.round;

  let _plots = [];
  let _cursor = {};
  let _drag = null;
  let _ro = null;
  let _roRaf = 0;
  let _roDirty = new Set();
  let _observed = new WeakSet();
  let _canvasById = new Map();
  let _scrubRaf = 0;
  let _pendingMove = null;

  let _palTheme = null;
  let _palCache = null;
  const _patternCache = new Map();

  function currentTheme() {
    return document.documentElement.getAttribute('data-theme') || 'light';
  }

  function readPalette() {
    const theme = currentTheme();
    if (_palCache && _palTheme === theme) return _palCache;
    const cs = getComputedStyle(document.documentElement);
    const g = (k) => cs.getPropertyValue('--' + k).trim();
    const dark = theme === 'dark';
    _palTheme = theme;
    _palCache = {
      bg: g('bg') || '#ffffff',
      card: g('card') || '#ffffff',
      ink: g('ink') || '#111f31',
      mut: g('mut') || '#536375',
      hair: g('hair') || '#dbe4ed',
      tone: g('tone') || '#f0f5fa',
      a: g('a') || '#0d7563',
      b: g('b') || '#1959e6',
      c: g('c-canvas') || g('c') || '#e05b43',
      cText: g('c') || '#ba3f2a',
      d: g('d') || '#1959e6',
      gold: g('gold') || '#9b5e10',
      faint: g('faint') || '#b9cadd',
      sky: g('sky') || '#79aeed',
      sleep: g('sleep-wash') || '#e0edff',
      light: g('light-wash') || '#f2f7ff',
      deep: g('deep-wash') || '#c6ddff',
      rem: g('rem-wash') || '#d6f4ef',
      dark,
      theme,
    };
    return _palCache;
  }

  function getAreaPattern(c, col, dpr) {
    const key = `a:${col}:${dpr}`;
    let pat = _patternCache.get(key);
    if (pat) return pat;
    if (_patternCache.size > 128) _patternCache.clear();
    const pitch = 8;
    const tile = document.createElement('canvas');
    const s = Math.max(1, Math.round(pitch * dpr));
    tile.width = s;
    tile.height = s;
    const tc = tile.getContext('2d');
    tc.setTransform(dpr, 0, 0, dpr, 0, 0);
    tc.fillStyle = col;
    tc.globalAlpha = 0.08;
    tc.fillRect(0, 0, pitch, pitch);
    tc.globalAlpha = 0.16;
    tc.strokeStyle = col;
    tc.lineWidth = 0.85;
    tc.beginPath();
    tc.moveTo(0, 0);
    tc.lineTo(0, pitch);
    tc.moveTo(pitch, 0);
    tc.lineTo(pitch, pitch);
    tc.stroke();
    pat = c.createPattern(tile, 'repeat');
    if (pat && pat.setTransform && typeof DOMMatrix !== 'undefined') {
      pat.setTransform(new DOMMatrix().scale(1 / dpr));
    }
    if (pat) _patternCache.set(key, pat);
    return pat;
  }

  function getHatchPattern(c, col, pitch, dpr) {
    const key = `h:${col}:${pitch}:${dpr}`;
    let pat = _patternCache.get(key);
    if (pat) return pat;
    if (_patternCache.size > 128) _patternCache.clear();
    const P = Math.max(2, pitch);
    const tile = document.createElement('canvas');
    const s = Math.max(1, Math.round(P * dpr));
    tile.width = s;
    tile.height = s;
    const tc = tile.getContext('2d');
    tc.setTransform(dpr, 0, 0, dpr, 0, 0);
    tc.fillStyle = col;
    tc.globalAlpha = 0.14;
    tc.fillRect(0, 0, P, P);
    tc.globalAlpha = 0.85;
    tc.strokeStyle = col;
    tc.lineWidth = 1.2;
    tc.lineCap = 'square';
    tc.beginPath();
    tc.moveTo(-P, P);
    tc.lineTo(P, -P);
    tc.moveTo(0, P);
    tc.lineTo(P, 0);
    tc.moveTo(0, 2 * P);
    tc.lineTo(2 * P, 0);
    tc.stroke();
    pat = c.createPattern(tile, 'repeat');
    if (pat && pat.setTransform && typeof DOMMatrix !== 'undefined') {
      pat.setTransform(new DOMMatrix().scale(1 / dpr));
    }
    if (pat) _patternCache.set(key, pat);
    return pat;
  }

  // Pixel-bucket min/max decimation for dense polylines (preserves peaks, valleys, endpoints & null gaps)
  function decimateLine(pts, bucketPx = 5) {
    const n = pts ? pts.length : 0;
    if (n <= 360) return pts;
    const out = [];
    let hasBucket = false;
    let curB = 0;
    let prevX = -Infinity;
    let segFirst = true;
    let bCount = 0;
    let bFirst = null;
    let bMin = null;
    let bMinIdx = 0;
    let bMax = null;
    let bMaxIdx = 0;
    let bLast = null;

    const flushBucket = (isEnd) => {
      if (!hasBucket) return;
      if (bCount === 1) {
        out.push(bFirst);
      } else {
        if (segFirst) {
          out.push(bFirst);
          if (bMin !== bFirst && bMin !== bLast) {
            if (bMax !== bFirst && bMax !== bLast && bMax !== bMin) {
              if (bMinIdx < bMaxIdx) { out.push(bMin, bMax); } else { out.push(bMax, bMin); }
            } else {
              out.push(bMin);
            }
          } else if (bMax !== bFirst && bMax !== bLast) {
            out.push(bMax);
          }
          if (isEnd && bLast !== bFirst) out.push(bLast);
        } else if (bMin === bMax) {
          out.push(bMin);
        } else {
          if (bMinIdx < bMaxIdx) out.push(bMin, bMax);
          else out.push(bMax, bMin);
          if (isEnd && bLast !== bMin && bLast !== bMax) out.push(bLast);
        }
      }
      segFirst = false;
      hasBucket = false;
    };

    for (let i = 0; i < n; i++) {
      const p = pts[i];
      if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) {
        flushBucket(true);
        out.push(null);
        prevX = -Infinity;
        segFirst = true;
        continue;
      }
      const x = p[0];
      const y = p[1];
      const b = Math.floor(x / bucketPx);
      if (!hasBucket) {
        hasBucket = true;
        curB = b;
        bCount = 1;
        bFirst = bMin = bMax = bLast = p;
        bMinIdx = bMaxIdx = i;
      } else if (b === curB && x >= prevX) {
        bCount++;
        bLast = p;
        if (y < bMin[1]) { bMin = p; bMinIdx = i; }
        if (y > bMax[1]) { bMax = p; bMaxIdx = i; }
      } else {
        flushBucket(false);
        hasBucket = true;
        curB = b;
        bCount = 1;
        bFirst = bMin = bMax = bLast = p;
        bMinIdx = bMaxIdx = i;
      }
      prevX = x;
    }
    flushBucket(true);
    return out;
  }

  // Pixel-bucket average decimation for dense shaded area polygons (1 vertex per ~4px bucket)
  function decimateArea(pts, bucketPx = 4) {
    const n = pts ? pts.length : 0;
    if (n <= 360) return pts;
    const out = [];
    let hasBucket = false;
    let curB = 0;
    let prevX = -Infinity;
    let sumX = 0;
    let sumY = 0;
    let count = 0;
    let firstValid = null;
    let lastValid = null;

    const flush = () => {
      if (!hasBucket) return;
      out.push([sumX / count, sumY / count]);
      hasBucket = false;
    };

    for (let i = 0; i < n; i++) {
      const p = pts[i];
      if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
      if (!firstValid) firstValid = p;
      lastValid = p;
      const x = p[0];
      const y = p[1];
      const b = Math.floor(x / bucketPx);
      if (!hasBucket) {
        hasBucket = true;
        curB = b;
        sumX = x;
        sumY = y;
        count = 1;
      } else if (b === curB && x >= prevX) {
        sumX += x;
        sumY += y;
        count++;
      } else {
        flush();
        hasBucket = true;
        curB = b;
        sumX = x;
        sumY = y;
        count = 1;
      }
      prevX = x;
    }
    flush();
    if (out.length && firstValid) out[0] = firstValid;
    if (out.length > 1 && lastValid) out[out.length - 1] = lastValid;
    return out;
  }

  function resetPlots() {
    _plots = [];
    _drag = null;
    _canvasById.clear();
    _roDirty.clear();
    if (_roRaf) { cancelAnimationFrame(_roRaf); _roRaf = 0; }
    if (_scrubRaf) { cancelAnimationFrame(_scrubRaf); _scrubRaf = 0; }
    _pendingMove = null;
    if (_ro) {
      _ro.disconnect();
      _observed = new WeakSet();
    }
  }

  function resetCursors() {
    _cursor = {};
  }

  function setCursor(id, val) {
    _cursor[id] = val;
  }

  function getCursor(id, fallback = 0) {
    return _cursor[id] ?? fallback;
  }

  function plot(id, height, draw, { max = 0, initial = 0, width = '100%', label = id, onPick = null, onClick = null, linkIds = null, ring = false } = {}) {
    const idx = _plots.push({
      id, draw, max, initial, onPick, onClick, linkIds, ring,
      _baseCanvas: null, _baseCtx: null, _baseKey: null, _baseState: null,
      _outEl: null, _lastRead: null, _lastAriaVal: null,
    }) - 1;
    const style = `width:${width};${height ? `height:${height}px;flex:none` : ''}`;
    const sliderAttrs = max > 0
      ? ` role="slider" tabindex="0" aria-label="${String(label).replace(/"/g, '&quot;')}" aria-valuemin="0" aria-valuemax="${max}"`
      : ` role="img" aria-label="${String(label).replace(/"/g, '&quot;')}"`;
    return `<div class="plot${height ? '' : ' grow'}" style="${style}"><canvas data-pj="${idx}"${sliderAttrs}></canvas></div>`;
  }

  function makeCtx(c, w, h, dpr, pal, isMob, obj, el, deferredWrites, fontInfo) {
    const C = (k) => pal[k] || k;

    function ln(pts, k = 'hair', width = 1, dash = []) {
      if (!pts || pts.length < 2) return;
      const dense = pts.length > 360;
      const src = dense ? decimateLine(pts, 5) : pts;
      c.beginPath();
      let started = false;
      for (let i = 0; i < src.length; i++) {
        const p = src[i];
        if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) { started = false; continue; }
        if (!started) { c.moveTo(p[0], p[1]); started = true; }
        else c.lineTo(p[0], p[1]);
      }
      c.strokeStyle = C(k);
      c.lineWidth = width;
      if (dense) { c.lineJoin = 'bevel'; c.lineCap = 'butt'; }
      c.setLineDash(dash);
      c.stroke();
      if (dense) { c.lineJoin = 'round'; c.lineCap = 'round'; }
      if (dash.length) c.setLineDash([]);
    }

    function rect(x, y, a, b, k, r = 0) {
      if (a <= 0 || b <= 0) return;
      c.beginPath();
      if (r > 0 && c.roundRect) c.roundRect(x, y, a, b, Math.min(r, a / 2, b / 2));
      else c.rect(x, y, a, b);
      c.fillStyle = C(k);
      c.fill();
    }

    function circle(x, y, r, k) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      c.fillStyle = C(k);
      c.beginPath();
      c.arc(x, y, r, 0, Math.PI * 2);
      c.fill();
    }

    function circles(xs, ys, r, k) {
      const n = xs ? xs.length : 0;
      if (!n) return;
      c.fillStyle = C(k);
      const tau = Math.PI * 2;
      if (n > 400) {
        // Deduplicate obscured overlapping opaque dots on a sub-radius 1.5px grid + use Skia's fast single-circle path
        const step = Math.max(1, r * 0.55);
        const gw = Math.ceil(w / step) + 2;
        const gh = Math.ceil(h / step) + 2;
        const seen = new Uint8Array(gw * gh);
        for (let i = 0; i < n; i++) {
          const x = xs[i];
          const y = ys[i];
          if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
          const gx = clamp(Math.floor(x / step), 0, gw - 1);
          const gy = clamp(Math.floor(y / step), 0, gh - 1);
          const idx = gy * gw + gx;
          if (seen[idx]) continue;
          seen[idx] = 1;
          c.beginPath();
          c.arc(x, y, r, 0, tau);
          c.fill();
        }
        return;
      }
      for (let i = 0; i < n; i++) {
        const x = xs[i];
        const y = ys[i];
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        c.beginPath();
        c.arc(x, y, r, 0, tau);
        c.fill();
      }
    }

    function tx(s, x, y, align = 'left', k = 'mut', size = isMob ? 11.5 : 12.5) {
      c.font = `500 ${size}px "Avenir Next","Instrument Sans",system-ui,sans-serif`;
      c.textAlign = align;
      c.textBaseline = 'middle';
      c.fillStyle = k === 'c' ? pal.cText : C(k);
      c.fillText(String(s), x, y);
    }

    function hatch(x, y, a, b, k, pitch = 7) {
      if (a <= 0 || b <= 0) return;
      const pat = getHatchPattern(c, C(k), pitch, dpr);
      if (pat) {
        c.fillStyle = pat;
        c.fillRect(x, y, a, b);
        return;
      }
      c.save();
      c.beginPath();
      c.rect(x, y, a, b);
      c.clip();
      c.globalAlpha = 0.14;
      rect(x, y, a, b, k);
      c.globalAlpha = 0.85;
      for (let i = x - b; i < x + a; i += pitch) ln([[i, y + b], [i + b, y]], k, 1.2);
      c.restore();
    }

    function area(pts, base, k) {
      if (!pts || pts.length < 2) return;
      const src = pts.length > 360 ? decimateArea(pts, 4) : pts;
      let firstX = NaN;
      let lastX = NaN;
      let count = 0;
      c.beginPath();
      for (let i = 0; i < src.length; i++) {
        const p = src[i];
        if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
        if (count === 0) {
          firstX = p[0];
          c.moveTo(firstX, base);
        }
        c.lineTo(p[0], p[1]);
        lastX = p[0];
        count++;
      }
      if (count < 2) return;
      c.lineTo(lastX, base);
      c.closePath();
      const pat = getAreaPattern(c, C(k), dpr);
      if (pat) {
        c.fillStyle = pat;
        c.fill();
        return;
      }
      c.save();
      c.globalAlpha = 0.1;
      c.fillStyle = C(k);
      c.fill();
      c.restore();
    }

    function bar(x, y, a, b, k) {
      if (b <= 0 || a <= 0) return;
      c.save();
      c.globalAlpha = 0.72;
      rect(x, y, a, b, k, Math.min(a / 2, 3, b / 2));
      c.globalAlpha = 1;
      rect(x, y, a, Math.min(b, 4), k, 1);
      c.restore();
    }

    function pin(x, y, k, top = 0, bottom = h - 22) {
      if (!Number.isFinite(x)) return;
      ln([[x, top], [x, bottom]], 'ink', 1);
      if (Number.isFinite(y)) {
        circle(x, y, 6.5, 'card');
        circle(x, y, 5, k);
        circle(x, y, 2, 'card');
      }
    }

    function bounds(l, r, custom) {
      obj.l = l;
      obj.r = r;
      obj.custom = custom || null;
    }

    function read(html) {
      const str = String(html);
      if (obj._lastRead === str) return;
      obj._lastRead = str;
      const apply = () => {
        if (!obj._outEl || !obj._outEl.isConnected) {
          obj._outEl = document.querySelector(`[data-out="${CSS.escape(obj.id)}"]`);
        }
        if (obj._outEl) obj._outEl.innerHTML = str;
        el.setAttribute('aria-valuetext', str.replace(/<[^>]+>/g, ''));
      };
      if (deferredWrites) deferredWrites.push(apply);
      else apply();
    }

    return {
      c, w, h, pal, isMob, ln, rect, circle, circles, tx, hatch, area, bar, pin, bounds, C, read,
      _fontInfo: fontInfo || null,
      _deferredWrites: deferredWrites || null,
    };
  }

  function paintCanvas(el, pre = null) {
    if (!el || !el.isConnected) return;
    const obj = _plots[+el.dataset.pj];
    if (!obj) return;
    const w = pre ? pre.w : el.clientWidth;
    const h = pre ? pre.h : el.clientHeight;
    if (!w || !h) return;
    const dpr = pre ? pre.dpr : Math.min(window.devicePixelRatio || 2, 2);
    const pal = pre ? pre.pal : readPalette();
    const isMob = pre ? pre.isMob : window.innerWidth <= 760;
    const deferredWrites = pre ? pre.deferredWrites : null;
    const fontInfo = pre ? pre.fontInfo : null;
    const forceBase = !!(pre && pre.forceBase);

    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    const c = el._psCtx || (el._psCtx = el.getContext('2d'));
    if (el.width !== pw || el.height !== ph) {
      el.width = pw;
      el.height = ph;
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
    } else {
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.clearRect(0, 0, w, h);
    }
    c.lineJoin = 'round';
    c.lineCap = 'round';

    el._psW = w;
    el._psH = h;
    el._psDpr = dpr;
    el._psTheme = pal.theme;
    _canvasById.set(obj.id, el);

    const pick = clamp(_cursor[obj.id] ?? obj.initial, 0, Math.max(0, obj.max));
    if (obj.max > 0) {
      const sPick = String(pick);
      if (obj._lastAriaVal !== sPick) {
        obj._lastAriaVal = sPick;
        const setAria = () => el.setAttribute('aria-valuenow', sPick);
        if (deferredWrites) deferredWrites.push(setAria);
        else setAria();
      }
    }

    if (obj.draw && typeof obj.draw === 'object' && typeof obj.draw.base === 'function') {
      const baseKey = `${pw}x${ph}:${pal.theme}:${isMob ? 1 : 0}`;
      if (forceBase || !obj._baseCanvas || obj._baseKey !== baseKey) {
        const bcEl = obj._baseCanvas || (obj._baseCanvas = document.createElement('canvas'));
        const bc = obj._baseCtx || (obj._baseCtx = bcEl.getContext('2d'));
        if (bcEl.width !== pw || bcEl.height !== ph) {
          bcEl.width = pw;
          bcEl.height = ph;
          bc.setTransform(dpr, 0, 0, dpr, 0, 0);
        } else {
          bc.setTransform(dpr, 0, 0, dpr, 0, 0);
          bc.clearRect(0, 0, w, h);
        }
        bc.lineJoin = 'round';
        bc.lineCap = 'round';
        const baseCtx = makeCtx(bc, w, h, dpr, pal, isMob, obj, el, deferredWrites, fontInfo);
        obj._baseState = obj.draw.base(baseCtx);
        obj._baseKey = baseKey;
      }
      c.drawImage(obj._baseCanvas, 0, 0, w, h);
      if (typeof obj.draw.overlay === 'function') {
        const overCtx = makeCtx(c, w, h, dpr, pal, isMob, obj, el, deferredWrites, fontInfo);
        obj.draw.overlay(overCtx, pick, obj._baseState);
      }
    } else {
      const ctx = makeCtx(c, w, h, dpr, pal, isMob, obj, el, deferredWrites, fontInfo);
      obj.draw(ctx, pick);
    }
  }

  function paintBatch(list, forceBase = false) {
    if (!list || !list.length) return;
    // Phase 1: Batch ALL DOM/layout reads BEFORE any DOM writes (eliminates forced synchronous layouts)
    const pal = readPalette();
    const isMob = window.innerWidth <= 760;
    const dpr = Math.min(window.devicePixelRatio || 2, 2);
    const items = [];
    for (let i = 0; i < list.length; i++) {
      const el = list[i];
      if (!el || !el.isConnected) continue;
      const obj = _plots[+el.dataset.pj];
      if (!obj) continue;
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (!w || !h) continue;
      let fontInfo = null;
      if (obj.ring) {
        const ringEl = el.closest('.ring');
        const digits = ringEl ? ringEl.querySelector('.num span') : null;
        if (digits) {
          const style = getComputedStyle(digits);
          fontInfo = {
            digits,
            font: `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`,
            text: digits.textContent,
          };
        }
      }
      items.push({ el, w, h, fontInfo });
    }
    if (!items.length) return;

    // Phase 2: Paint all canvases & collect deferred DOM writes
    const deferredWrites = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      paintCanvas(it.el, {
        w: it.w, h: it.h, dpr, pal, isMob,
        fontInfo: it.fontInfo,
        forceBase,
        deferredWrites,
      });
    }

    // Phase 3: Apply all DOM writes together after all reads & canvas draws
    for (let i = 0; i < deferredWrites.length; i++) {
      deferredWrites[i]();
    }
  }

  function ensureResizeObserver() {
    if (_ro || typeof ResizeObserver === 'undefined') return;
    _ro = new ResizeObserver((entries) => {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const cv = entry.target;
        if (!cv || !cv.isConnected) continue;
        const cr = entry.contentRect;
        const rw = Math.round(cr.width);
        const rh = Math.round(cr.height);
        if (rw > 0 && rh > 0 && (rw !== cv._psW || rh !== cv._psH)) {
          _roDirty.add(cv);
        }
      }
      if (!_roDirty.size || _roRaf) return;
      _roRaf = requestAnimationFrame(() => {
        _roRaf = 0;
        const batch = [..._roDirty];
        _roDirty.clear();
        paintBatch(batch, false);
      });
    });
  }

  function paintAll(container = document) {
    const list = [...container.querySelectorAll('canvas[data-pj]')];
    if (!list.length) return;
    paintBatch(list, false);
    if (document.fonts?.status === 'loading') {
      document.fonts.ready.then(() => {
        const alive = list.filter((cv) => cv.isConnected);
        if (alive.length) paintBatch(alive, true);
      });
    }
    ensureResizeObserver();
    if (_ro) {
      for (let i = 0; i < list.length; i++) {
        const cv = list[i];
        if (!_observed.has(cv)) {
          _observed.add(cv);
          _ro.observe(cv);
        }
      }
    }
  }

  function updatePlotNode(node, val) {
    const obj = _plots[+node.dataset.pj];
    if (!obj) return;
    const clamped = clamp(val, 0, Math.max(0, obj.max));
    const prev = _cursor[obj.id] !== undefined
      ? _cursor[obj.id]
      : clamp(obj.initial, 0, Math.max(0, obj.max));
    if (clamped === prev) {
      _cursor[obj.id] = clamped;
      return;
    }
    _cursor[obj.id] = clamped;
    paintCanvas(node);
    if (obj.linkIds && obj.linkIds.length) {
      for (let i = 0; i < obj.linkIds.length; i++) {
        const lid = obj.linkIds[i];
        _cursor[lid] = clamped;
        const linked = _canvasById.get(lid);
        if (linked && linked.isConnected) {
          paintCanvas(linked);
        } else {
          document.querySelectorAll('canvas[data-pj]').forEach((cv) => {
            const o = _plots[+cv.dataset.pj];
            if (o && o.id === lid) paintCanvas(cv);
          });
        }
      }
    }
    if (obj.onPick) obj.onPick(clamped);
  }

  function attachGlobalInteraction(rootEl) {
    if (!rootEl || rootEl._psBound) return;
    rootEl._psBound = true;

    function applyScrub(clientX, clientY, drag) {
      const node = drag.node;
      const obj = _plots[+node.dataset.pj];
      if (!obj || obj.max <= 0) return;
      let b = drag.rect;
      if (!b || !b.width) {
        b = drag.rect = node.getBoundingClientRect();
        drag.cw = node.clientWidth;
        drag.ch = node.clientHeight;
      }
      if (!b.width) return;
      const x = (clientX - b.left) * drag.cw / b.width;
      const y = (clientY - b.top) * drag.ch / b.height;
      const l = obj.l ?? 0;
      const r = obj.r ?? drag.cw;
      const next = obj.custom ? obj.custom(x, y) : round(clamp((x - l) / Math.max(1, r - l)) * obj.max);
      updatePlotNode(node, next);
    }

    function flushScrub() {
      _scrubRaf = 0;
      const pm = _pendingMove;
      _pendingMove = null;
      if (!pm || !_drag || _drag.pointerId !== pm.pointerId) return;
      applyScrub(pm.clientX, pm.clientY, _drag);
    }

    rootEl.addEventListener('pointerdown', (e) => {
      if (!e.isPrimary) return;
      const t = e.target;
      if (!t || t.tagName !== 'CANVAS' || t.getAttribute('role') !== 'slider') return;
      const rect = t.getBoundingClientRect();
      _drag = {
        node: t, pointerId: e.pointerId, sx: e.clientX, sy: e.clientY, moved: false,
        rect, cw: t.clientWidth, ch: t.clientHeight,
      };
      if (t.setPointerCapture) { try { t.setPointerCapture(e.pointerId); } catch {} }
      applyScrub(e.clientX, e.clientY, _drag);
    });

    rootEl.addEventListener('pointermove', (e) => {
      if (!_drag || _drag.pointerId !== e.pointerId) return;
      if (Math.hypot(e.clientX - _drag.sx, e.clientY - _drag.sy) > 6) _drag.moved = true;
      _pendingMove = { pointerId: e.pointerId, clientX: e.clientX, clientY: e.clientY };
      if (!_scrubRaf) _scrubRaf = requestAnimationFrame(flushScrub);
    });

    const finishDrag = (e) => {
      if (!_drag || _drag.pointerId !== e.pointerId) return;
      if (_scrubRaf) {
        cancelAnimationFrame(_scrubRaf);
        _scrubRaf = 0;
      }
      if (_pendingMove && _pendingMove.pointerId === e.pointerId) {
        const pm = _pendingMove;
        _pendingMove = null;
        applyScrub(pm.clientX, pm.clientY, _drag);
      } else {
        _pendingMove = null;
      }
      const { node, moved } = _drag;
      _drag = null;
      const obj = _plots[+node.dataset.pj];
      if (!moved && obj && obj.onClick) obj.onClick(_cursor[obj.id] ?? obj.initial);
    };
    rootEl.addEventListener('pointerup', finishDrag);
    rootEl.addEventListener('pointercancel', (e) => {
      if (!_drag || _drag.pointerId !== e.pointerId) return;
      if (_scrubRaf) { cancelAnimationFrame(_scrubRaf); _scrubRaf = 0; }
      _pendingMove = null;
      _drag = null;
    });

    rootEl.addEventListener('keydown', (e) => {
      const t = e.target;
      if (!t || t.tagName !== 'CANVAS' || t.getAttribute('role') !== 'slider') return;
      const obj = _plots[+t.dataset.pj];
      if (!obj || obj.max <= 0) return;
      if (e.key === 'Enter' && obj.onClick) { e.preventDefault(); obj.onClick(_cursor[obj.id] ?? obj.initial); return; }
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      const cur = _cursor[obj.id] ?? obj.initial;
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? obj.max : cur + (e.key === 'ArrowLeft' ? -1 : 1);
      updatePlotNode(t, next);
    });
  }

  // ---------- Signature Poolside Rich Primitives ----------
  // Center visible glyphs as well as their line box. Side bearings vary with font and digits.
  function centerNumeral(c, fontInfo, deferredWrites) {
    let digits = fontInfo ? fontInfo.digits : null;
    let font = fontInfo ? fontInfo.font : null;
    let text = fontInfo ? fontInfo.text : null;
    if (!digits) {
      const ringEl = c.canvas.closest('.ring');
      digits = ringEl ? ringEl.querySelector('.num span') : null;
      if (!digits) return;
      const style = getComputedStyle(digits);
      font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      text = digits.textContent;
    }
    c.font = font;
    const m = c.measureText(text);
    const dx = (m.width + m.actualBoundingBoxLeft - m.actualBoundingBoxRight) / 2;
    if (Number.isFinite(dx) && digits._psDx !== dx) {
      digits._psDx = dx;
      const apply = () => { digits.style.transform = `translateX(${dx}px)`; };
      if (deferredWrites) deferredWrites.push(apply);
      else apply();
    }
  }

  function ring(score, txt, label, k, size, target = null) {
    const valid = score != null && Number.isFinite(score);
    const frac = valid ? clamp(score, 0, 1) : 0;
    const html = plot(`ring-${k}-${_plots.length}`, size, ({ w, c, C, hatch, circle, ln, _fontInfo, _deferredWrites }) => {
      centerNumeral(c, _fontInfo, _deferredWrites);
      const r = w / 2;
      const z = r * 0.755;
      const s = r * 0.205;
      const a0 = -Math.PI / 2;
      const tau = Math.PI * 2;
      const pt = (rr, f) => [r + rr * Math.sin(f * tau), r - rr * Math.cos(f * tau)];
      const arc = (from, to, col) => {
        c.beginPath();
        c.arc(r, r, z, a0 + tau * from, a0 + tau * to);
        c.lineWidth = s;
        c.strokeStyle = C(col);
        c.stroke();
      };
      const tLo = target ? clamp(target.low / 21, 0, 1) : null;
      const tHi = target ? clamp(target.high / 21, 0, 1) : null;
      for (let i = 0; i < 60; i++) {
        const f = i / 60;
        if (target && f >= tLo && f <= tHi) continue;
        ln([pt(r * 0.913, f), pt(r * (i % 5 ? 0.948 : 0.99), f)], i % 5 ? 'faint' : 'mut', i % 5 ? 1 : 1.4);
      }
      arc(0, 1, 'tone');
      if (valid && frac > 0) {
        arc(0, frac, k);
        const ep = pt(z, frac);
        circle(ep[0], ep[1], s * 0.3, 'card');
      }
      if (target && tHi > tLo) {
        c.save();
        c.beginPath();
        c.arc(r, r, r * 0.99, a0 + tau * tLo, a0 + tau * tHi);
        c.arc(r, r, r * 0.88, a0 + tau * tHi, a0 + tau * tLo, true);
        c.closePath();
        c.clip();
        hatch(0, 0, w, w, 'ink', 4);
        c.restore();
        for (const f of [tLo, tHi]) ln([pt(r * 0.84, f), pt(r * 0.99, f)], 'ink', 2);
      }
    }, { width: size + 'px', label: `${label} ${txt}`, ring: true });
    return `<div class="ring" style="--ring-sz:${size}px">${html}<div class="v"><div class="num" data-len="${String(txt).length}"><span>${txt}</span></div><small>${label}</small></div></div>`;
  }

  function spark(arr, k = 'a', width = 78, height = 30) {
    const cssWidth = typeof width === 'number' ? width + 'px' : width;
    const clean = (arr || []).filter((v) => v != null && Number.isFinite(v));
    if (clean.length < 2) return `<div class="plot" style="width:${cssWidth};height:${height}px;flex:none"></div>`;
    let mi = Infinity;
    let ma = -Infinity;
    for (let i = 0; i < clean.length; i++) {
      if (clean[i] < mi) mi = clean[i];
      if (clean[i] > ma) ma = clean[i];
    }
    const span = ma - mi || 1;
    return plot('spark', height, ({ w, h, ln, circle }) => {
      const xy = new Array(clean.length);
      for (let i = 0; i < clean.length; i++) {
        xy[i] = [3 + i * (w - 7) / (clean.length - 1), ma === mi ? h / 2 : h - 5 - (clean[i] - mi) * (h - 10) / span];
      }
      ln(xy, k, 1.65);
      const last = xy[xy.length - 1];
      circle(last[0], last[1], 3, k);
    }, { width: cssWidth, label: 'Recent trend' });
  }

  function led(ratio, paceRatio = null, k = 'c') {
    const r = clamp(ratio || 0, 0, 1);
    const pr = paceRatio != null ? clamp(paceRatio, 0, 1) : null;
    return plot('step-led', 30, ({ w, rect, ln, circle, isMob }) => {
      const count = isMob ? 48 : 96;
      const cellW = w / count;
      for (let i = 0; i < count; i++) {
        const x = i * cellW;
        rect(x, 6, Math.max(1.2, cellW - 2), 16, i / count < r ? k : 'hair', 1.25);
        if (i % 5 === 0) ln([[x + 1.5, 25], [x + 1.5, 28]], 'mut', 1);
      }
      if (pr != null && pr > 0.02 && pr < 0.99) {
        const px = w * pr;
        ln([[px, 3], [px, 27]], 'ink', 2);
        circle(px, 3, 3, 'ink');
      }
    }, { label: 'Step goal progress' });
  }

  function gauge(pos, c = 'a', l = 0, r = pos, mark = false) {
    const left = clamp(l, 0, 1) * 100;
    const width = Math.max(0, clamp(r, 0, 1) - clamp(l, 0, 1)) * 100;
    const dotPos = pos != null ? clamp(pos, 0.03, 0.97) * 100 : null;
    return `<div class="gauge" style="--k:var(--${c})"><i style="left:${left.toFixed(1)}%;width:${width.toFixed(1)}%;opacity:${mark ? 0.35 : 1}"></i>${mark && dotPos != null ? `<em style="left:${dotPos.toFixed(1)}%"></em>` : ''}</div>`;
  }

  function bars(data, id, k, height, hi, tipFn, xLabels, opts = {}) {
    const safeHi = Math.max(hi || 1, 1);
    return plot(id, height, {
      base({ w, h, rect, tx, bar, ln, bounds }) {
        const b = h - 25;
        const rightPad = 38;
        const d = (w - rightPad) / Math.max(1, data.length);
        const X = (j) => d * (j + 0.5);
        const Y = (v) => b - clamp(v / safeHi, 0, 1) * (b - 10);
        bounds(X(0), X(Math.max(0, data.length - 1)));
        for (const v of [0, safeHi / 2, safeHi]) {
          ln([[0, Y(v)], [w - rightPad, Y(v)]], 'hair', 1, [3, 4]);
          tx(v >= 1000 ? `${(v / 1000).toFixed(v % 1000 ? 1 : 0)}k` : round(v), w, Y(v), 'right');
        }
        for (let j = 0; j < data.length; j++) {
          const v = data[j];
          if (v == null || v <= 0) continue;
          const bw = Math.max(2, d * 0.68);
          const x = X(j) - bw / 2;
          bar(x, Y(v), bw, b - Y(v), k);
          rect(x, Y(v), bw, Math.min(3, b - Y(v)), k, 1);
        }
        (xLabels || []).forEach((lbl, j) => {
          const lx = xLabels.length === 1 ? 0 : (w - rightPad) * j / (xLabels.length - 1);
          tx(lbl, lx, h - 8, j === 0 ? 'left' : j === xLabels.length - 1 ? 'right' : 'center');
        });
        return { b, X };
      },
      overlay({ ln, read }, i, st) {
        read(tipFn(i));
        if (data.length) ln([[st.X(i), 2], [st.X(i), st.b]], 'mut', 1);
      },
    }, { max: Math.max(0, data.length - 1), initial: Math.max(0, data.length - 1), ...opts });
  }

  window.PS = {
    clamp, round, readPalette,
    resetPlots, resetCursors, setCursor, getCursor,
    plot, paintCanvas, paintAll, attachGlobalInteraction,
    ring, spark, led, gauge, bars,
  };
})();
