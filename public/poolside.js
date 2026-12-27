/* Air Health · Poolside Rich Canvas Instrument Engine
   Zero-dependency HiDPI Canvas primitives + pointer & keyboard [role="slider"] scrubbing. */
(function () {
  const clamp = (x, l = 0, h = 1) => Math.max(l, Math.min(h, x));
  const round = Math.round;

  let _plots = [];
  let _cursor = {};
  let _drag = null;
  let _ro = null;

  function readPalette() {
    const cs = getComputedStyle(document.documentElement);
    const g = (k) => cs.getPropertyValue('--' + k).trim();
    const dark = document.documentElement.getAttribute('data-theme') === 'dark';
    return {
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
    };
  }

  function resetPlots() {
    _plots = [];
    _drag = null;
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

  function plot(id, height, draw, { max = 0, initial = 0, width = '100%', label = id, onPick = null, onClick = null, linkIds = null } = {}) {
    const idx = _plots.push({ id, draw, max, initial, onPick, onClick, linkIds }) - 1;
    const style = `width:${width};${height ? `height:${height}px;flex:none` : ''}`;
    const sliderAttrs = max > 0
      ? ` role="slider" tabindex="0" aria-label="${String(label).replace(/"/g, '&quot;')}" aria-valuemin="0" aria-valuemax="${max}"`
      : ` role="img" aria-label="${String(label).replace(/"/g, '&quot;')}"`;
    return `<div class="plot${height ? '' : ' grow'}" style="${style}"><canvas data-pj="${idx}"${sliderAttrs}></canvas></div>`;
  }

  function paintCanvas(el) {
    if (!el || !el.isConnected) return;
    const obj = _plots[+el.dataset.pj];
    if (!obj) return;
    const w = el.clientWidth;
    const h = el.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(window.devicePixelRatio || 2, 2);
    el.width = Math.round(w * dpr);
    el.height = Math.round(h * dpr);
    const c = el.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);
    c.lineJoin = 'round';
    c.lineCap = 'round';

    const pal = readPalette();
    const isMob = window.innerWidth <= 760;
    const pick = clamp(_cursor[obj.id] ?? obj.initial, 0, Math.max(0, obj.max));
    const C = (k) => pal[k] || k;

    function ln(pts, k = 'hair', width = 1, dash = []) {
      if (!pts || pts.length < 2) return;
      c.beginPath();
      let started = false;
      for (const p of pts) {
        if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) { started = false; continue; }
        if (!started) { c.moveTo(p[0], p[1]); started = true; }
        else c.lineTo(p[0], p[1]);
      }
      c.strokeStyle = C(k);
      c.lineWidth = width;
      c.setLineDash(dash);
      c.stroke();
      c.setLineDash([]);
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
    function tx(s, x, y, align = 'left', k = 'mut', size = isMob ? 11.5 : 12.5) {
      c.font = `500 ${size}px "Avenir Next","Instrument Sans",system-ui,sans-serif`;
      c.textAlign = align;
      c.textBaseline = 'middle';
      c.fillStyle = k === 'c' ? pal.cText : C(k);
      c.fillText(String(s), x, y);
    }
    function hatch(x, y, a, b, k, pitch = 7) {
      if (a <= 0 || b <= 0) return;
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
      const valid = pts.filter((p) => p && Number.isFinite(p[0]) && Number.isFinite(p[1]));
      if (valid.length < 2) return;
      c.save();
      c.beginPath();
      c.moveTo(valid[0][0], base);
      valid.forEach(([x, y]) => c.lineTo(x, y));
      c.lineTo(valid[valid.length - 1][0], base);
      c.closePath();
      c.clip();
      const top = Math.min(...valid.map((p) => p[1]));
      c.globalAlpha = 0.08;
      rect(0, top, w, base - top, k);
      c.globalAlpha = 0.16;
      for (let x = 0; x < w; x += 8) ln([[x, top], [x, base]], k, 0.85);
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
      const out = document.querySelector(`[data-out="${CSS.escape(obj.id)}"]`);
      if (out) out.innerHTML = html;
      el.setAttribute('aria-valuetext', String(html).replace(/<[^>]+>/g, ''));
    }

    if (obj.max > 0) el.setAttribute('aria-valuenow', String(pick));
    obj.draw({ c, w, h, pal, isMob, ln, rect, circle, tx, hatch, area, bar, pin, bounds, C, read }, pick);
  }

  function paintAll(container = document) {
    const list = container.querySelectorAll('canvas[data-pj]');
    list.forEach(paintCanvas);
    if (document.fonts?.status === 'loading') {
      document.fonts.ready.then(() => list.forEach(paintCanvas));
    }
    if (!_ro && typeof ResizeObserver !== 'undefined') {
      let raf = 0;
      _ro = new ResizeObserver(() => {
        if (raf) return;
        raf = requestAnimationFrame(() => {
          raf = 0;
          document.querySelectorAll('canvas[data-pj]').forEach(paintCanvas);
        });
      });
    }
    if (_ro) {
      _ro.disconnect();
      document.querySelectorAll('canvas[data-pj]').forEach((cv) => _ro.observe(cv));
    }
  }

  function updatePlotNode(node, val) {
    const obj = _plots[+node.dataset.pj];
    if (!obj) return;
    const clamped = clamp(val, 0, Math.max(0, obj.max));
    _cursor[obj.id] = clamped;
    if (obj.linkIds && obj.linkIds.length) {
      obj.linkIds.forEach((lid) => { _cursor[lid] = clamped; });
      document.querySelectorAll('canvas[data-pj]').forEach((cv) => {
        const o = _plots[+cv.dataset.pj];
        if (o && (o.id === obj.id || obj.linkIds.includes(o.id))) paintCanvas(cv);
      });
    } else {
      paintCanvas(node);
    }
    if (obj.onPick) obj.onPick(clamped);
  }

  function attachGlobalInteraction(rootEl) {
    if (!rootEl || rootEl._psBound) return;
    rootEl._psBound = true;

    function scrubAt(e) {
      if (!_drag || _drag.pointerId !== e.pointerId) return;
      const node = _drag.node;
      const obj = _plots[+node.dataset.pj];
      if (!obj || obj.max <= 0) return;
      const b = node.getBoundingClientRect();
      if (!b.width) return;
      const x = (e.clientX - b.left) * node.clientWidth / b.width;
      const y = (e.clientY - b.top) * node.clientHeight / b.height;
      if (Math.hypot(e.clientX - _drag.sx, e.clientY - _drag.sy) > 6) _drag.moved = true;
      const l = obj.l ?? 0;
      const r = obj.r ?? node.clientWidth;
      const next = obj.custom ? obj.custom(x, y) : round(clamp((x - l) / Math.max(1, r - l)) * obj.max);
      updatePlotNode(node, next);
    }

    rootEl.addEventListener('pointerdown', (e) => {
      if (!e.isPrimary) return;
      const t = e.target;
      if (!t || t.tagName !== 'CANVAS' || t.getAttribute('role') !== 'slider') return;
      _drag = { node: t, pointerId: e.pointerId, sx: e.clientX, sy: e.clientY, moved: false };
      if (t.setPointerCapture) { try { t.setPointerCapture(e.pointerId); } catch {} }
      scrubAt(e);
    });
    rootEl.addEventListener('pointermove', scrubAt);
    const finishDrag = (e) => {
      if (!_drag || _drag.pointerId !== e.pointerId) return;
      const { node, moved } = _drag;
      _drag = null;
      const obj = _plots[+node.dataset.pj];
      if (!moved && obj && obj.onClick) obj.onClick(_cursor[obj.id] ?? obj.initial);
    };
    rootEl.addEventListener('pointerup', finishDrag);
    rootEl.addEventListener('pointercancel', () => { _drag = null; });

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
  function centerNumeral(c) {
    const digits = c.canvas.closest('.ring').querySelector('.num span');
    const style = getComputedStyle(digits);
    c.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const m = c.measureText(digits.textContent);
    const dx = (m.width + m.actualBoundingBoxLeft - m.actualBoundingBoxRight) / 2;
    if (Number.isFinite(dx)) digits.style.transform = `translateX(${dx}px)`;
  }

  function ring(score, txt, label, k, size, target = null) {
    const valid = score != null && Number.isFinite(score);
    const frac = valid ? clamp(score, 0, 1) : 0;
    const html = plot(`ring-${k}-${_plots.length}`, size, ({ w, c, C, hatch, circle, ln }) => {
      centerNumeral(c);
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
    }, { width: size + 'px', label: `${label} ${txt}` });
    return `<div class="ring" style="--ring-sz:${size}px">${html}<div class="v"><div class="num" data-len="${String(txt).length}"><span>${txt}</span></div><small>${label}</small></div></div>`;
  }

  function spark(arr, k = 'a', width = 78, height = 30) {
    const cssWidth = typeof width === 'number' ? width + 'px' : width;
    const clean = (arr || []).filter((v) => v != null && Number.isFinite(v));
    if (clean.length < 2) return `<div class="plot" style="width:${cssWidth};height:${height}px;flex:none"></div>`;
    return plot('spark', height, ({ w, h, ln, circle }) => {
      const mi = Math.min(...clean);
      const ma = Math.max(...clean);
      const span = ma - mi || 1;
      const xy = clean.map((v, i) => [3 + i * (w - 7) / (clean.length - 1), ma === mi ? h / 2 : h - 5 - (v - mi) * (h - 10) / span]);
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
    return plot(id, height, ({ w, h, rect, tx, bar, ln, bounds, read }, i) => {
      const b = h - 25;
      const rightPad = 38;
      const d = (w - rightPad) / Math.max(1, data.length);
      const X = (j) => d * (j + 0.5);
      const Y = (v) => b - clamp(v / safeHi, 0, 1) * (b - 10);
      bounds(X(0), X(Math.max(0, data.length - 1)));
      read(tipFn(i));
      for (const v of [0, safeHi / 2, safeHi]) {
        ln([[0, Y(v)], [w - rightPad, Y(v)]], 'hair', 1, [3, 4]);
        tx(v >= 1000 ? `${(v / 1000).toFixed(v % 1000 ? 1 : 0)}k` : round(v), w, Y(v), 'right');
      }
      data.forEach((v, j) => {
        if (v == null || v <= 0) return;
        const bw = Math.max(2, d * 0.68);
        const x = X(j) - bw / 2;
        bar(x, Y(v), bw, b - Y(v), k);
        rect(x, Y(v), bw, Math.min(3, b - Y(v)), k, 1);
      });
      if (data.length) ln([[X(i), 2], [X(i), b]], 'mut', 1);
      (xLabels || []).forEach((lbl, j) => {
        const lx = xLabels.length === 1 ? 0 : (w - rightPad) * j / (xLabels.length - 1);
        tx(lbl, lx, h - 8, j === 0 ? 'left' : j === xLabels.length - 1 ? 'right' : 'center');
      });
    }, { max: Math.max(0, data.length - 1), initial: Math.max(0, data.length - 1), ...opts });
  }

  window.PS = {
    clamp, round, readPalette,
    resetPlots, resetCursors, setCursor, getCursor,
    plot, paintCanvas, paintAll, attachGlobalInteraction,
    ring, spark, led, gauge, bars,
  };
})();
