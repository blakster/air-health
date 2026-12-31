/* Poise — Poolside Rich Live Application
   Wired to real Poise analytics (/api/dashboard), intraday HR (/api/intraday),
   serialized check-ins (/api/day-tag), AI Coach (/api/coach), Google Health API v4,
   and Fitbit Takeout uploads. */
'use strict';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const VALID_RANGES = [7, 14, 30, 90, 180, 0];
let D = null;
let RANGE = +(localStorage.getItem('air-range') || 30);
if (!VALID_RANGES.includes(RANGE)) RANGE = 30;

// UI state across views
const UI = {
  metric: 0,       // 0 Recovery, 1 Sleep, 2 Steps
  moveTab: 0,      // 0 Hourly steps, 1 Pulse, 2 Zones
  recMobTab: 0,    // 0 Factors, 1 Vitals (mobile)
  nightsSpan: 14,  // 7 | 14 | 30
  planIdx: 0,      // 0: 100%, 1: 85%, 2: 70%
  wakeOverride: null,
  compareMetric: 0,// 0 Sleep, 1 Strain, 2 Steps
  compareLag: 1,   // 0 Same day, 1 Next day, 2 2 days later
  patternIdx: 0,
  coachExpanded: true,
  coachEvidenceMetric: null, // 'hrv' | 'sleep' | 'steps' | 'recovery'
  sourceIdx: 0,
  heartDate: null,
};

// Per-dataset isolated Coach chat state (never crosses Sample/Real/Account/ClearGen)
let chat = [];
let chatStorageKey = null;
let chatEpoch = 0;
const tagQueues = new Map();

function currentChatKey() {
  if (!D) return 'air-chat:init';
  const ds = D.isSample ? 'sample' : 'real';
  const gen = D.status && Number.isFinite(D.status.clearGen) ? D.status.clearGen : 0;
  const acct = D.status && D.status.accountKey ? D.status.accountKey : 'local';
  return `air-chat:${ds}:${gen}:${acct}`;
}
function syncChatStore() {
  const key = currentChatKey();
  if (key === chatStorageKey) return;
  chatStorageKey = key;
  chatEpoch++;
  try {
    const raw = JSON.parse(sessionStorage.getItem(key) || '[]');
    chat = Array.isArray(raw) ? raw.filter((m) => m && (m.role === 'user' || m.role === 'assistant' || m.role === 'sys') && typeof m.content === 'string') : [];
  } catch { chat = []; }
}
function saveChatStore() {
  if (!chatStorageKey) return;
  try { sessionStorage.setItem(chatStorageKey, JSON.stringify(chat.slice(-24))); } catch {}
}
function clearAllChats() {
  chat.length = 0;
  chatEpoch++;
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith('air-chat:')) sessionStorage.removeItem(k);
    }
  } catch {}
}

// ---------------- Formatting helpers ----------------
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DOWL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const clamp = (x, l = 0, h = 1) => Math.max(l, Math.min(h, x));
const round = Math.round;
const mean = (arr) => {
  const xs = (arr || []).filter((v) => v != null && Number.isFinite(v));
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
};
const sum = (arr) => (arr || []).reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
const pctVal = (arr, f) => {
  const xs = (arr || []).filter((v) => v != null && Number.isFinite(v)).sort((a, b) => a - b);
  return xs.length ? xs[round((xs.length - 1) * f)] : null;
};
const fmt = (n, d = 0) => (n == null || Number.isNaN(n) ? '—' : Number(n).toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d > 0 ? Math.min(d, 1) : 0 }));
function hm(min) {
  if (min == null || Number.isNaN(min)) return '—';
  const t = round(min);
  const h = Math.floor(t / 60);
  const m = t % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}
window.hm = hm; // exposed for regression checks

function dd(iso) { return new Date(iso + 'T00:00:00Z'); }
function dShort(iso) { if (!iso) return '—'; const d = dd(iso); return `${MON[d.getUTCMonth()]} ${d.getUTCDate()}`; }
function dLong(iso) { if (!iso) return '—'; const d = dd(iso); return `${DOW[d.getUTCDay()]}, ${MON[d.getUTCMonth()]} ${d.getUTCDate()}`; }
function dFull(iso) { if (!iso) return '—'; const d = dd(iso); return `${DOWL[d.getUTCDay()]}, ${MONL[d.getUTCMonth()]} ${d.getUTCDate()}`; }
function clock12(min) {
  if (min == null || !Number.isFinite(min)) return '—';
  const m = ((round(min) % 1440) + 1440) % 1440;
  const h = Math.floor(m / 60);
  return `${h % 12 || 12}:${String(m % 60).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
}
function clockFromNoon(noonMin) {
  // analytics.js bed_clock / wake_clock are minutes since 12:00 noon (e.g., 720 = midnight, 1140 = 7:00 am)
  if (noonMin == null || !Number.isFinite(noonMin)) return '—';
  return clock12(noonMin + 720);
}
function parseHHMM(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
  if (!m) return null;
  const hh = +m[1]; const mm = +m[2];
  if (hh > 23 || mm > 59) return null;
  return hh * 60 + mm;
}
function fmtClock24(min) {
  const m = ((round(min) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}
function fmtIstShort(ts) {
  return ts ? `${new Date(ts).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })} IST` : '—';
}
function plural(n, one, many = one + 's') { return `${fmt(n)} ${n === 1 ? one : many}`; }
function todayIST() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
function mdHtml(text) {
  const s = String(text || '');
  if (window.marked && window.DOMPurify) {
    return window.DOMPurify.sanitize(window.marked.parse(s, { breaks: true, gfm: true }));
  }
  return esc(s).replace(/\n/g, '<br>');
}

let _coachMdPromise = null;
function loadVendorScript(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      if (existing.dataset.loaded === '1') return resolve();
      if (existing.dataset.failed === '1') {
        existing.remove();
      } else {
        existing.addEventListener('load', () => resolve(), { once: true });
        existing.addEventListener('error', () => reject(new Error('load failed: ' + src)), { once: true });
        return;
      }
    }
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => { s.dataset.loaded = '1'; resolve(); };
    s.onerror = () => { s.dataset.failed = '1'; s.remove(); reject(new Error('load failed: ' + src)); };
    document.head.appendChild(s);
  });
}

function ensureCoachMarkdown() {
  if (window.marked && window.DOMPurify) return Promise.resolve(true);
  if (!_coachMdPromise) {
    _coachMdPromise = Promise.all([
      loadVendorScript('/vendor/marked.min.js'),
      loadVendorScript('/vendor/purify.min.js'),
    ]).then(() => !!(window.marked && window.DOMPurify))
      .catch(() => { _coachMdPromise = null; return false; });
  }
  return _coachMdPromise;
}

// ---------------- SVG Icons (Poolside Rich crisp 1.75px strokes) ----------------
const ICONS = {
  go: 'M9 5l7 7-7 7',
  back: 'M15 5l-7 7 7 7',
  arrow: 'M5 12h14m-6-6 6 6-6 6',
  up: 'M12 19V5m-6 6 6-6 6 6',
  moon: 'M20 15A9 9 0 0 1 9 4a9 9 0 1 0 11 11Z',
  sun: 'M8 12a4 4 0 1 0 8 0 4 4 0 0 0-8 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
  info: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 11v5m0-9v.3',
  tick: 'M4 12l5 5L20 6',
  cal: 'M4 5h16a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1ZM8 3v3M16 3v3M3 9h18',
};
const ico = (k, d = 16) => `<svg width="${d}" height="${d}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ICONS[k]}"/></svg>`;
const dot = (c) => `<i class="key" style="--k:var(--${c})"></i>`;
const key = (c, t) => `<span class="join">${dot(c)}<small>${esc(t)}</small></span>`;
const ink = (c, t) => `<span style="color:var(--${c})">${t}</span>`;
const goLink = (href, text) => `<a class="txt" href="${href}">${esc(text)}${ico('go', 15)}</a>`;
const ctaLink = (href, text) => `<a class="btn" href="${href}"><span>${esc(text)}</span>${ico('arrow', 18)}</a>`;
const stat = (label, value, about = '') => `<div class="v stat"><small class="sub">${esc(label)}${about ? info(about) : ''}</small><div class="val">${value}</div></div>`;
const outEl = (id) => `<b class="readout-live" data-out="${esc(id)}"></b>`;

// ---------------- API & Data Loading ----------------
const IH_MAX_CACHE = 24;
const IH = { dates: null, cache: new Map(), inFlight: new Map(), last: null };
const viewCleanups = [];
function onViewCleanup(fn) { viewCleanups.push(fn); }
let sourcesSessionSettings = null;
let sourcesStatusInFlight = null;

const DEFAULT_API_TIMEOUT_MS = 15000;
const LONG_API_TIMEOUT_MS = 90000;

function createTimeoutSignal(timeoutMs, externalSignal) {
  const ctrl = new AbortController();
  let timedOut = false;
  let timer = null;
  const onExternalAbort = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    ctrl.abort(externalSignal.reason);
  };
  if (externalSignal) {
    if (externalSignal.aborted) ctrl.abort(externalSignal.reason);
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  if (timeoutMs > 0 && !ctrl.signal.aborted) {
    timer = setTimeout(() => {
      timer = null;
      timedOut = true;
      ctrl.abort(new Error('Request timed out'));
    }, timeoutMs);
  }
  const cleanup = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  };
  return { signal: ctrl.signal, cleanup, didTimeout: () => timedOut };
}

function ihCacheGet(date) {
  const v = IH.cache.get(date);
  IH.cache.delete(date);
  IH.cache.set(date, v);
  return v;
}

function ihCacheSet(date, val) {
  if (IH.cache.has(date)) IH.cache.delete(date);
  IH.cache.set(date, val);
  while (IH.cache.size > IH_MAX_CACHE) {
    const oldest = IH.cache.keys().next().value;
    IH.cache.delete(oldest);
  }
}

async function api(url, opts = {}) {
  const { timeoutMs: rawTimeout, signal: externalSignal, ...fetchOpts } = opts;
  const method = (fetchOpts.method || 'GET').toUpperCase();
  const isLong = ((url === '/api/coach' || url.startsWith('/api/coach?')) && method === 'POST')
    || url.startsWith('/api/google-health/sync');
  const timeoutMs = rawTimeout !== undefined ? rawTimeout : (isLong ? LONG_API_TIMEOUT_MS : DEFAULT_API_TIMEOUT_MS);
  const headers = fetchOpts.body && !(fetchOpts.body instanceof FormData)
    ? { 'content-type': 'application/json', ...(fetchOpts.headers || {}) }
    : (fetchOpts.headers || {});
  const { signal, cleanup, didTimeout } = createTimeoutSignal(timeoutMs, externalSignal);
  try {
    const r = await fetch(url, { ...fetchOpts, headers, signal });
    if (r.status === 401) { location.href = '/login'; throw new Error('auth'); }
    return r;
  } catch (err) {
    if (didTimeout()) {
      const te = new Error('Request timed out');
      te.code = 'TIMEOUT';
      te.isTimeout = true;
      throw te;
    }
    throw err;
  } finally {
    cleanup();
  }
}

function abortStaleIntraday(keepDates = []) {
  const keep = new Set(keepDates.filter(Boolean));
  for (const [d, entry] of IH.inFlight.entries()) {
    if (!keep.has(d)) {
      IH.inFlight.delete(d);
      try { entry.controller.abort(); } catch {}
    }
  }
}

async function load() {
  const r = await api('/api/dashboard');
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  D = await r.json();
  buildDataIndex(D);
  IH.dates = null;
  abortStaleIntraday([]);
  IH.cache.clear();
  sourcesSessionSettings = null;
  sourcesStatusInFlight = null;
  syncChatStore();
  updateStatusPill();
}

async function ensureIntradayDates() {
  if (IH.dates) return IH.dates;
  try {
    const r = await api('/api/intraday');
    if (!r.ok) return [];
    const j = await r.json();
    IH.dates = Array.isArray(j.dates) ? j.dates : [];
    return IH.dates;
  } catch {
    return [];
  }
}

async function loadIntradayDay(date) {
  if (!date) return null;
  if (IH.cache.has(date)) return ihCacheGet(date);
  const existing = IH.inFlight.get(date);
  if (existing) return existing.promise;
  const controller = new AbortController();
  const entry = { controller, promise: null };
  entry.promise = (async () => {
    try {
      const r = await api(`/api/intraday/${encodeURIComponent(date)}`, { signal: controller.signal });
      if (r.status === 404) {
        ihCacheSet(date, null);
        return null;
      }
      if (!r.ok) return null; // Transient 5xx/rate-limit: never poison cache
      const j = await r.json();
      ihCacheSet(date, j);
      return j;
    } catch {
      return null; // Transient drop, timeout, or navigation abort: never poison cache
    } finally {
      if (IH.inFlight.get(date) === entry) IH.inFlight.delete(date);
    }
  })();
  IH.inFlight.set(date, entry);
  return entry.promise;
}

// ---------------- Local Delta-Patching Helpers (100% parity with lib/analytics.js) ----------------
function roundDec(v, dec = 0) {
  if (v == null || !Number.isFinite(v)) return null;
  const f = 10 ** dec;
  return Math.round(v * f) / f;
}
function medianInterp(arr) {
  const s = (arr || []).filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return null;
  const idx = 0.5 * (s.length - 1);
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (idx - lo);
}
function hashSeedLocal(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h;
}
function mulberry32Local(seed) {
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function bootstrapDiffLocal(yesVals, noVals, seedKey) {
  if (yesVals.length < 4 || noVals.length < 4) return null;
  const obs = mean(yesVals) - mean(noVals);
  const rand = mulberry32Local(hashSeedLocal(seedKey));
  const B = 400;
  const diffs = new Array(B);
  const ny = yesVals.length, nn = noVals.length;
  for (let b = 0; b < B; b++) {
    let sy = 0, sn = 0;
    for (let i = 0; i < ny; i++) sy += yesVals[Math.floor(rand() * ny)];
    for (let i = 0; i < nn; i++) sn += noVals[Math.floor(rand() * nn)];
    diffs[b] = sy / ny - sn / nn;
  }
  diffs.sort((a, b) => a - b);
  const ciLow = roundDec(diffs[Math.floor(B * 0.05)], 1);
  const ciHigh = roundDec(diffs[Math.floor(B * 0.95)], 1);
  const delta = roundDec(obs, 1);
  const tone = ciLow > 0 ? 'good' : (ciHigh < 0 ? 'bad' : 'neutral');
  return { delta, ciLow, ciHigh, tone, yesN: ny, noN: nn };
}
function habitStateLocal(tag, id) {
  if (!tag || !tag.habits) return null;
  if (Array.isArray(tag.habits)) return tag.habits.includes(id) ? true : null;
  if (typeof tag.habits === 'object') {
    if (tag.habits[id] === true) return true;
    if (tag.habits[id] === false) return false;
  }
  return null;
}
function recomputeImpactsLocal(rows, settings = {}) {
  const impactWindow = (rows || []).slice(-90);
  const habits = (D && Array.isArray(D.habits)) ? D.habits : [];
  const stepGoal = (settings && settings.stepGoal) || 10000;
  const behaviorDefs = [
    { id: 'sleep_85', label: '85%+ Sleep performance', auto: true, test: (r) => (r.sleep_perf != null ? r.sleep_perf >= 85 : null) },
    { id: 'consistent_bed', label: 'Consistent bedtime (±30m)', auto: true, test: (r, idx, arr) => {
      if (r.bed_clock == null) return null;
      const prior = arr.slice(Math.max(0, idx - 14), idx).map((x) => x.bed_clock).filter((x) => x != null);
      if (prior.length < 4) return null;
      return Math.abs(r.bed_clock - medianInterp(prior)) <= 30;
    } },
    { id: 'steps_goal', label: `${Math.round(stepGoal / 1000)}k+ step day`, auto: true, test: (r) => (r.steps != null ? r.steps >= stepGoal : null) },
    { id: 'high_strain', label: 'High strain day (14+)', auto: true, test: (r) => (r.strain != null ? r.strain >= 14 : null) },
    ...habits.map((h) => ({ id: h.id, label: h.label, auto: false, test: (r) => habitStateLocal(r.tag, h.id) })),
  ];
  const impacts = [];
  for (const b of behaviorDefs) {
    const yes = [], no = [];
    for (let i = 0; i < impactWindow.length - 1; i++) {
      const nextRec = impactWindow[i + 1].recovery;
      if (nextRec == null) continue;
      const hit = b.test(impactWindow[i], i, impactWindow);
      if (hit === true) yes.push(nextRec);
      else if (hit === false) no.push(nextRec);
    }
    const stat = bootstrapDiffLocal(yes, no, b.id);
    if (stat) impacts.push({ id: b.id, label: b.label, auto: b.auto, ...stat });
  }
  impacts.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  return impacts;
}
function recomputeStreaksLocal(rows, stepGoal = 10000) {
  const goal = stepGoal || 10000;
  const list = rows || [];
  const last30 = list.slice(-30);
  const todayStr = todayIST();
  let cur = 0, best = 0, run = 0;
  for (const r of list) {
    if (r.steps != null && r.steps >= goal) { run++; best = Math.max(best, run); }
    else if (r.date === todayStr) continue;
    else run = 0;
  }
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].steps != null && list[i].steps >= goal) cur++;
    else if (i === list.length - 1 && (list[i].steps == null || list[i].date === todayStr)) continue;
    else break;
  }
  return { goal, current: cur, longest: best, hitLast30: last30.filter((r) => r.steps >= goal).length, daysLast30: last30.filter((r) => r.steps != null).length };
}
function patchRowConfounderLocal(rows, idx) {
  if (!rows || idx < 0 || idx >= rows.length) return;
  const r = rows[idx];
  if (!r || !r.health_monitor || !Array.isArray(r.health_monitor.vitals)) return;
  const checked = r.health_monitor.vitals.filter((v) => v.status === 'in_range' || v.status === 'low' || v.status === 'high');
  const fired = checked.filter((v) => v.adverseZ != null && v.adverseZ > 1.8);
  let alertScore = fired.reduce((acc, v) => acc + Math.min(40, 22 * (v.adverseZ - 1.8)), 0);
  const hasConfounder = ['alcohol', 'travel', 'sauna', 'hard_workout'].some((h) => habitStateLocal(r.tag, h) === true);
  if (hasConfounder) alertScore *= 0.45;
  alertScore = Math.min(100, Math.round(alertScore));
  const prevShift = !!r.health_monitor.multiShift;
  const multiShift = fired.length >= 2 && alertScore >= 25;
  r.health_monitor.multiShift = multiShift;
  r.health_monitor.alertLevel = !multiShift ? null : (alertScore >= 50 ? 'raised' : 'mild');
  if (prevShift !== multiShift) {
    const prev2 = rows.slice(Math.max(0, idx - 2), idx);
    const twoHardDays = prev2.length === 2 && prev2.every((x) => x.strain != null && x.strain >= 14.5);
    const base28StrainVals = rows.slice(Math.max(0, idx - 28), idx).map((x) => x.strain).filter((x) => x != null);
    const baseStrain = base28StrainVals.length >= 10 ? mean(base28StrainVals) : null;
    const band = r.recovery_band || 'yellow';
    let targetLo, targetHi, targetReason;
    if (baseStrain != null) {
      const mult = band === 'green' ? [1.0, 1.25] : band === 'yellow' ? [0.8, 1.0] : [0.5, 0.75];
      targetLo = baseStrain * mult[0];
      targetHi = baseStrain * mult[1];
      if (r.acwr != null && r.acwr > 1.3) { targetHi = Math.min(targetHi, baseStrain); targetReason = 'Capped — 7d load is building fast'; }
      else if (r.acwr != null && r.acwr < 0.8) { targetLo *= 1.08; targetHi *= 1.08; }
    } else {
      [targetLo, targetHi] = band === 'green' ? [13.5, 17.5] : band === 'yellow' ? [9.5, 13.5] : [6.0, 9.5];
    }
    if (twoHardDays || multiShift || (r.tag && r.tag.sick)) {
      targetLo = Math.min(targetLo, 6.0);
      targetHi = Math.min(targetHi, 10.5);
      targetReason = (r.tag && r.tag.sick) ? 'Rest day — marked unwell' : multiShift ? 'Easy day — multiple vitals shifted' : 'Easy day after 2 hard days';
    }
    targetLo = roundDec(clamp(targetLo, 4, 17), 1);
    targetHi = roundDec(clamp(Math.max(targetHi, targetLo + 2), 6, 19.5), 1);
    r.strain_target = { low: targetLo, high: targetHi, easyDay: !!(twoHardDays || multiShift || (r.tag && r.tag.sick)), reason: targetReason || null };
  }
}
function patchDayTagLocal(date, resp, fallbackTag) {
  if (!D || !Array.isArray(D.rows)) return false;
  if (D.status && resp && Number.isFinite(resp.clearGen)) D.status.clearGen = resp.clearGen;
  const rawTag = (resp && resp.tag) || fallbackTag || null;
  const habitsMap = normalizeHabits(rawTag && rawTag.habits);
  const sick = !!(rawTag && rawTag.sick);
  const cleanTag = (!sick && !Object.keys(habitsMap).length) ? null : { sick, habits: habitsMap };
  const idx = D.rows.findIndex((r) => r.date === date);
  if (idx >= 0) D.rows[idx].tag = cleanTag;

  if (resp && resp.delta) {
    const dl = resp.delta;
    if (Array.isArray(dl.rows) && dl.rows.length) {
      const idxByDate = new Map(D.rows.map((r, i) => [r.date, i]));
      for (const updated of dl.rows) {
        const j = idxByDate.get(updated.date);
        if (j != null) D.rows[j] = updated;
      }
      buildDataIndex(D);
    }
    if (Array.isArray(dl.flags)) D.flags = dl.flags;
    if (Array.isArray(dl.recentFlags)) D.recentFlags = dl.recentFlags;
    if (dl.sleepPlanner !== undefined) D.sleepPlanner = dl.sleepPlanner;
    if (dl.sleepScore !== undefined) D.sleepScore = dl.sleepScore;
    if (dl.fitnessAge !== undefined) D.fitnessAge = dl.fitnessAge;
    if (Array.isArray(dl.weekly)) D.weekly = dl.weekly;
    if (dl.summary !== undefined) D.summary = dl.summary;
  } else if (idx >= 0) {
    patchRowConfounderLocal(D.rows, idx);
  }

  if (resp && Array.isArray(resp.impacts)) D.impacts = resp.impacts;
  else D.impacts = recomputeImpactsLocal(D.rows, D.settings);
  return true;
}
function patchSettingsLocal(saved) {
  if (!D || !D.settings) return false;
  const prevStep = D.settings.stepGoal;
  if (saved && saved.effectiveSettings) {
    D.settings = { ...D.settings, ...saved.effectiveSettings };
  } else if (saved) {
    if (Number.isFinite(saved.stepGoal)) D.settings.stepGoal = saved.stepGoal;
    if (Number.isFinite(saved.sleepGoalMinutes)) D.settings.sleepGoalMinutes = saved.sleepGoalMinutes;
    if (!D.isSample) {
      if (saved.displayName != null) D.settings.displayName = saved.displayName;
      if (saved.age !== undefined) D.settings.age = saved.age;
      if (saved.sex !== undefined) D.settings.sex = saved.sex;
    }
  }
  const dl = saved && saved.delta;
  if (dl && typeof dl === 'object') {
    if (Array.isArray(dl.rowPatches) && Array.isArray(D.rows)) {
      const rowByDate = new Map(D.rows.map((r) => [r.date, r]));
      for (const p of dl.rowPatches) {
        const r = rowByDate.get(p.d);
        if (!r) continue;
        r.sleep_need = p.sn;
        r.sleep_debt = p.sd;
        if ('sp' in p) r.sleep_perf = p.sp; else delete r.sleep_perf;
        if ('ssv' in p) r.sleep_score_val = p.ssv; else r.sleep_score_val = null;
        if ('sss' in p) r.sleep_score_src = p.sss; else r.sleep_score_src = null;
        if ('ssa' in p) r.sleep_score_val_avg7 = p.ssa; else r.sleep_score_val_avg7 = null;
        if (r.readiness == null) {
          if ('rec' in p) r.recovery = p.rec;
          if ('rsrc' in p) r.recovery_src = p.rsrc;
          if ('rs' in p) r.readiness_state = p.rs;
          if ('rb' in p) r.recovery_band = p.rb;
          if ('st' in p) r.strain_target = p.st;
          if (r.recovery_why) {
            if ('est' in p) r.recovery_why.estimate = p.est;
            const sf = Array.isArray(r.recovery_why.factors) && r.recovery_why.factors.find((f) => f.key === 'sleep');
            if (sf) {
              const sleepZ = r.sleep_perf != null ? (r.sleep_perf / 100 - 0.85) / 0.12 : null;
              sf.value = r.sleep_perf != null ? r.sleep_perf : null;
              sf.z = sleepZ != null ? roundDec(sleepZ, 2) : null;
              sf.used = sleepZ != null;
              sf.note = r.sleep_perf == null ? 'No sleep logged' : `${hm(r.sleep_minutes)} vs ${hm(r.sleep_need)} need`;
            }
          }
        }
      }
    }
    if (dl.sleepPlanner !== undefined) D.sleepPlanner = dl.sleepPlanner;
    if (dl.sleepScore !== undefined) D.sleepScore = dl.sleepScore;
    if (dl.fitnessLevel !== undefined) D.fitnessLevel = dl.fitnessLevel;
    if (dl.fitnessAge !== undefined) D.fitnessAge = dl.fitnessAge;
    if (dl.weekly !== undefined) D.weekly = dl.weekly;
    if (dl.streaks !== undefined) D.streaks = dl.streaks;
    if (Array.isArray(dl.impacts)) D.impacts = dl.impacts;
    else if (dl.recomputeImpacts) D.impacts = recomputeImpactsLocal(D.rows, D.settings);
  } else if (Array.isArray(D.rows) && prevStep !== D.settings.stepGoal) {
    D.streaks = recomputeStreaksLocal(D.rows, D.settings.stepGoal);
    D.impacts = recomputeImpactsLocal(D.rows, D.settings);
  }
  return true;
}

// ---------------- Data Selectors & Real Computations ----------------
const OBSERVED_KEYS = ['sleep_minutes', 'steps', 'recovery', 'resting_hr', 'hrv', 'calories', 'active_minutes', 'strain', 'spo2_avg', 'breathing_rate', 'hr_avg'];
function rowHasData(r) { return !!(r && OBSERVED_KEYS.some((k) => r[k] != null)); }

let IDX = null;
let _idxSource = null;

function quartilesTyped(vals) {
  const n = vals.length;
  if (!n) return [null, null];
  const f = Float64Array.from(vals);
  f.sort();
  return [f[round((n - 1) * 0.25)], f[round((n - 1) * 0.75)]];
}

function buildDataIndex(data) {
  const rows = (data && Array.isArray(data.rows)) ? data.rows : [];
  const sleep = (data && Array.isArray(data.sleep)) ? data.sleep : [];
  const exercises = (data && Array.isArray(data.exercises)) ? data.exercises : [];

  const rowByDate = new Map();
  const rowIdxByDate = new Map();
  const obs = [];
  const obsDates = [];
  const obsIdxByDate = new Map();
  const obsDateSet = new Set();
  const bedVals = [];
  const wakeVals = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r) continue;
    if (!rowByDate.has(r.date)) {
      rowByDate.set(r.date, r);
      rowIdxByDate.set(r.date, i);
    }
    if (rowHasData(r)) {
      const oi = obs.length;
      obs.push(r);
      obsDates.push(r.date);
      obsIdxByDate.set(r.date, oi);
      obsDateSet.add(r.date);
    }
    if (r.bed_clock != null && Number.isFinite(r.bed_clock)) bedVals.push(r.bed_clock);
    if (r.wake_clock != null && Number.isFinite(r.wake_clock)) wakeVals.push(r.wake_clock);
  }

  const sleepByDate = new Map();
  for (let i = 0; i < sleep.length; i++) {
    const s = sleep[i];
    if (s && s.main !== false && !sleepByDate.has(s.date)) {
      sleepByDate.set(s.date, s);
    }
  }

  const exByDate = new Map();
  for (let i = 0; i < exercises.length; i++) {
    const ex = exercises[i];
    if (!ex) continue;
    let arr = exByDate.get(ex.date);
    if (!arr) { arr = []; exByDate.set(ex.date, arr); }
    arr.push(ex);
  }

  // Last 30 non-sick staged nights (scan backwards, O(30) instead of O(N))
  const staged = [];
  for (let i = rows.length - 1; i >= 0 && staged.length < 30; i--) {
    const r = rows[i];
    if (r && r.sleep_deep != null && r.sleep_rem != null && r.sleep_light != null && !(r.tag && r.tag.sick)) {
      staged.push(r);
    }
  }
  let stageBrackets = null;
  if (staged.length >= 4) {
    stageBrackets = {
      wake: quartilesTyped(staged.map((r) => r.sleep_wake || 0)),
      rem: quartilesTyped(staged.map((r) => r.sleep_rem)),
      light: quartilesTyped(staged.map((r) => r.sleep_light)),
      deep: quartilesTyped(staged.map((r) => r.sleep_deep)),
      n: staged.length,
    };
  }

  _idxSource = data;
  IDX = {
    rowByDate,
    rowIdxByDate,
    sleepByDate,
    exByDate,
    observedRows: obs,
    observedDates: obsDates,
    observedIdxByDate: obsIdxByDate,
    observedDateSet: obsDateSet,
    bedQ: quartilesTyped(bedVals),
    wakeQ: quartilesTyped(wakeVals),
    stageBrackets,
  };
  return IDX;
}

function ensureIndex() {
  if (!IDX || _idxSource !== D) return buildDataIndex(D);
  return IDX;
}

function observedRows() { return ensureIndex().observedRows; }
function rowOn(date) { return ensureIndex().rowByDate.get(date) || null; }

function rowsUpTo(date, count) {
  const rows = (D && D.rows) || [];
  if (!rows.length) return [];
  const idx = ensureIndex().rowIdxByDate.get(date);
  if (idx != null) return rows.slice(Math.max(0, idx - count + 1), idx + 1);
  // Fallback if date not in rows: binary search for last row with r.date <= date
  let lo = 0; let hi = rows.length - 1; let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].date <= date) { best = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return best < 0 ? [] : rows.slice(Math.max(0, best - count + 1), best + 1);
}

function resolveDateParam() {
  const qs = new URLSearchParams(location.hash.split('?')[1] || '');
  const requested = qs.get('day') || qs.get('date');
  const obs = observedRows();
  const latestRow = obs.at(-1) || (D && D.rows && D.rows.at(-1)) || null;
  const latestDate = latestRow ? latestRow.date : todayIST();
  const chosen = requested && rowOn(requested) ? requested : latestDate;
  return { date: chosen, latestDate, isLatest: chosen === latestDate, row: rowOn(chosen) || {}, obs };
}

function latestWith(field, upToDate) {
  const rows = (D && D.rows) || [];
  let start = rows.length - 1;
  if (upToDate) {
    const idx = ensureIndex().rowIdxByDate.get(upToDate);
    if (idx != null) start = idx;
  }
  for (let i = start; i >= 0; i--) {
    const r = rows[i];
    if (upToDate && r.date > upToDate) continue;
    if (r[field] != null) return r;
  }
  return null;
}

function sleepSessionFor(date) {
  const idx = ensureIndex();
  const r = idx.rowByDate.get(date) || null;
  if (r && r.sleep_minutes == null) return null;
  const main = idx.sleepByDate.get(date);
  if (main) {
    return {
      ...main,
      date,
      minutesAsleep: main.minutes_asleep ?? main.minutesAsleep ?? (r ? r.sleep_minutes : null),
      timeInBed: main.time_in_bed ?? main.timeInBed ?? (r ? r.time_in_bed : null),
      efficiency: main.efficiency ?? (r ? r.sleep_efficiency : null),
      bedClock: main.bed_clock ?? main.bedClock ?? (r ? r.bed_clock : null),
      wakeClock: main.wake_clock ?? main.wakeClock ?? (r ? r.wake_clock : null),
      deep: main.deep ?? (r ? r.sleep_deep : null),
      light: main.light ?? (r ? r.sleep_light : null),
      rem: main.rem ?? (r ? r.sleep_rem : null),
      wake: main.wake ?? main.minutes_awake ?? (r ? r.sleep_wake : null),
      stages: Array.isArray(main.stages) ? main.stages : (Array.isArray(main.epochs) ? main.epochs : null),
    };
  }
  if (r && r.sleep_minutes != null) {
    return {
      date,
      minutesAsleep: r.sleep_minutes,
      timeInBed: r.time_in_bed || r.sleep_minutes,
      efficiency: r.sleep_efficiency,
      bedClock: r.bed_clock,
      wakeClock: r.wake_clock,
      deep: r.sleep_deep,
      light: r.sleep_light,
      rem: r.sleep_rem,
      wake: r.sleep_wake,
      stages: null,
    };
  }
  return null;
}

function recoveryBandLabel(band, val) {
  if (val == null) return 'No reading';
  if (band === 'green') return 'High';
  if (band === 'yellow') return 'Steady';
  if (band === 'red') return 'Low';
  return val >= 67 ? 'High' : val >= 34 ? 'Steady' : 'Low';
}

function seriesFor(metricIdx, count, endDate = null, offset = 0) {
  const rows = (D && D.rows) || [];
  const endIdx = endDate ? (ensureIndex().rowIdxByDate.get(endDate) ?? -1) : rows.length - 1;
  const stop = (endIdx >= 0 ? endIdx : rows.length - 1) - offset;
  const slice = count > 0 ? rows.slice(Math.max(0, stop - count + 1), Math.max(0, stop + 1)) : rows.slice(0, stop + 1);
  const keyMap = ['recovery', 'sleep_minutes', 'steps', 'strain', 'hrv'];
  const field = keyMap[metricIdx] || 'recovery';
  return slice.map((r) => ({ date: r.date, v: r[field] != null ? r[field] : null, row: r }));
}

function windowRows(rangeDays) {
  const rows = (D && D.rows) || [];
  if (!rangeDays || rangeDays <= 0) return rows;
  return rows.slice(-rangeDays);
}

function prevWindowRows(rangeDays) {
  const rows = (D && D.rows) || [];
  if (!rangeDays || rangeDays <= 0 || rows.length <= rangeDays) return [];
  return rows.slice(Math.max(0, rows.length - rangeDays * 2), rows.length - rangeDays);
}

function displayMetric(v, k) {
  if (v == null || !Number.isFinite(v)) return '—';
  if (k === 0) return `${round(v)} pts`;
  if (k === 1) return hm(v);
  if (k === 2) return `${fmt(round(v))} steps`;
  if (k === 3) return v.toFixed(1);
  if (k === 4) return `${round(v)} ms`;
  return fmt(v);
}

function computeBedTargets(wakeHHMM, needMin, effPct) {
  const wake = parseHHMM(wakeHHMM);
  const w = wake != null ? wake : 420;
  const eff = clamp((effPct || 90) / 100, 0.72, 0.98);
  return [1, 0.85, 0.7].map((f) => {
    const asleepMin = round(needMin * f);
    const inBedMin = round(asleepMin / eff);
    const bedMin = ((w - inBedMin) % 1440 + 1440) % 1440;
    return { pct: round(f * 100), asleepMin, inBedMin, bedMin, bedtime: fmtClock24(bedMin), bedtime12: clock12(bedMin) };
  });
}

// ---------------- Theme (Light / Deep Navy Dark / System) ----------------
const THEME_KEY = 'air-theme';
function themePref() {
  const v = localStorage.getItem(THEME_KEY);
  return (v === 'light' || v === 'dark' || v === 'system') ? v : 'system';
}
function resolveTheme(pref = themePref()) {
  if (pref === 'light' || pref === 'dark') return pref;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
function syncThemeControls(pref = themePref()) {
  $$('[data-theme-pref]').forEach((b) => {
    const on = b.dataset.themePref === pref;
    b.setAttribute('aria-checked', String(on));
    b.tabIndex = on ? 0 : -1;
  });
}
function applyTheme(pref = themePref()) {
  const resolved = resolveTheme(pref);
  document.documentElement.setAttribute('data-theme', resolved);
  document.documentElement.style.colorScheme = resolved;
  const meta = resolved === 'light' ? '#ffffff' : '#101b2b';
  $$('meta[name="theme-color"]').forEach((m) => { m.content = meta; });
  syncThemeControls(pref);
  const quick = $('#themeQuick');
  if (quick) quick.innerHTML = ico(resolved === 'dark' ? 'sun' : 'moon', 18);
  return resolved;
}
function setThemePref(pref) {
  if (!['light', 'dark', 'system'].includes(pref)) pref = 'system';
  if (pref === 'system') localStorage.removeItem(THEME_KEY);
  else localStorage.setItem(THEME_KEY, pref);
  applyTheme(pref);
  PS.paintAll(document);
}
function bindThemeControl(ctl) {
  ctl.addEventListener('click', (e) => {
    const b = e.target.closest('[data-theme-pref]');
    if (b) setThemePref(b.dataset.themePref);
  });
  ctl.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
    const btns = $$('[data-theme-pref]', ctl);
    const cur = btns.findIndex((b) => b.getAttribute('aria-checked') === 'true');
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
applyTheme();
(() => {
  bindThemeControl($('#themeCtl'));
  const quick = $('#themeQuick');
  if (quick) quick.onclick = () => setThemePref(resolveTheme() === 'dark' ? 'light' : 'dark');
  const logout = $('#logout');
  if (logout) logout.onclick = async () => { clearAllChats(); await fetch('/api/logout', { method: 'POST' }); location.href = '/login'; };
  const syncSystemTheme = () => {
    if (themePref() === 'system') { applyTheme('system'); PS.paintAll(document); }
  };
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncSystemTheme);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') syncSystemTheme();
  });
  window.addEventListener('pageshow', syncSystemTheme);
})();

function updateStatusPill() {
  const pill = $('#srcpill');
  if (!pill || !D) return;
  const label = D.isSample ? 'Sample data' : 'Your data';
  const updated = D.meta && D.meta.updatedAt ? new Date(D.meta.updatedAt).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }) : '';
  const color = D.isSample ? 'b' : 'a';
  pill.innerHTML = `${dot(color)}<span>${esc(label)}${updated && !D.isSample ? `<span class="status-time"> · ${esc(updated)}</span>` : ''}</span>`;
}

// ---------------- Bespoke Poolside Popovers (Calendar & Wake Time) ----------------
let _activePopClose = null;
function closeActivePopover() {
  if (_activePopClose) { const fn = _activePopClose; _activePopClose = null; fn(); }
}
function clampPopover(pop) {
  pop.style.left = '';
  pop.style.right = '0';
  const r = pop.getBoundingClientRect();
  const pad = 12;
  if (r.left < pad) pop.style.right = `${Math.round(-(pad - r.left))}px`;
  else if (r.right > window.innerWidth - pad) pop.style.right = `${Math.round(r.right - (window.innerWidth - pad))}px`;
}

const sectionNotes = {
  Recovery: 'Recovery uses Fitbit Readiness when available. Otherwise Poise estimates a score out of 100 from sleep and overnight readings relative to your baseline.',
  Sleep: 'The ring shows your Fitbit sleep score when available. The local estimate weighs time asleep against your need, plus efficiency, sleep stages and bedtime consistency when recorded.',
  Strain: 'Strain estimates daily effort on a scale from 0 to 21. Poise weights active minutes by intensity and uses steps alone when activity minutes are missing.',
  'Through the day': 'The line follows recorded heart rate by minute. The blue band marks sleep and coral bars mark workouts. The footer counts all workouts for the day.',
  'Overnight vitals': 'The lines show recent readings over seven days. Each dot compares the selected reading with your personal range. A blank track means there is no reading or baseline yet.',
  Steps: 'The bar compares recorded steps with your daily goal in Sources. Hourly counts come from separate records and may be unavailable even when a daily total exists.',
  'Asleep vs need': 'Time asleep excludes awake periods. After seven eligible nights, Poise compares your goal with the 75th percentile of sleep over the previous 60 days to estimate need.',
  'Overnight timeline': 'The timeline aligns your sleep session with available heart rate readings. Each stage block spans the time reported by your tracker.',
  'Stage breakdown': 'Bars show recorded minutes awake and in each sleep stage. Brackets mark the middle half of up to 30 staged nights, excluding nights marked unwell.',
  Workouts: 'This list groups recorded workouts by start date. Each entry uses the duration, distance and calories reported by the source.',
  'Model weights': 'Each percentage is the share of the total weight for signals used in the local estimate. Missing signals get zero weight. Fitbit Readiness uses its own model.',
  "Tonight's plan": 'Choose a share of your estimated need and a wake time. Poise uses recent sleep efficiency to estimate time in bed, then counts back to bedtime.',
  'Estimated need': 'Tonight’s estimate adds 20% of outstanding sleep debt and extra time for above-average strain to your base need. The result stays between 7 and 10 hours.',
  '14-night debt': 'Each bar shows the remaining shortfall over the previous 14 nights, including that day. Naps and extra sleep reduce the balance, and older shortfalls carry less weight.',
  'Period trend': 'Each point represents a recorded day in the selected range. For 90 days or more, the heavier line shows calendar month averages.',
  'Period averages': 'Each average uses only days with that reading in the selected period. The small lines trace up to 14 recent days in that period.',
  'Recent days': 'This list shows up to 30 days from the selected range, newest first. Open a date to inspect its recovery, sleep and movement.',
  'Sleep schedule': 'Each column spans a recorded bedtime and wake time. The colored sections show the share of time in each stage and the lower row marks naps.',
  'Usual window': 'The shaded bands show the middle 50% of your bedtimes and wake times. Poise calculates each range separately from all available nights.',
  'Training load': 'The acute to chronic workload ratio divides your average effort over 7 days by your average over 28 days. A value of 1 means the two averages match.',
  'Recovery and strain': 'The lines pair daily recovery with estimated strain on separate scales. Recovery is scored out of 100 and strain out of 21.',
  'Lag correlation': 'Each dot pairs a reading with recovery on the same day or after the selected delay. With at least 14 pairs, Pearson’s r measures linear association from −1 to +1. Association alone cannot establish cause.',
  Timeline: 'The lines follow the same pairs as the scatter plot, in date order. The selected delay shifts the metric relative to recovery.',
  'Fitness age': 'This estimate applies 75% of the combined driver values to your profile age, capped at 10 years in either direction. It needs at least three drivers and is a fitness comparison, not a biological age measurement.',
  'Model drivers': 'Each bar shows how many years one factor adds or subtracts before scaling. The model uses recent activity, sleep and heart readings where available.',
  'VO₂ max': 'The marker ranks your latest recorded VO₂ max against a reference group by age and sex. Missing profile values use defaults, so the percentile is approximate.',
  'Daily check-in': 'Choose Yes or No for habits you remember. Poise pairs each answer with the following day’s recovery and leaves unknown answers out.',
  'Mark unwell': 'Mark this day to exclude it from personal baselines. Your readings stay in the daily record.',
  'Next-day recovery': 'Each dot shows average next-day recovery after Yes minus the average after No. Poise resamples both groups to estimate a 90% confidence interval. If the line crosses zero, the direction is unclear.',
  'Coach grounding and privacy': 'When you send a message, Coach shares your conversation and a summary from the active dataset with your configured AI provider. Sample and personal chats stay separate. Open What Coach sees to review the summary.',
  '30-day coverage': 'Each mark represents a day in the last 30 days. Color indicates a recorded reading for that category, while gray marks a gap.',
  'Google Health API': 'Sync now refreshes recent records from the connected Google account. Sync 90 days also pulls up to 90 days of deduplicated hourly steps. Routine sync refreshes hourly steps for yesterday and today.',
  'Takeout upload': 'Choose a Google Takeout archive, folder or supported export files. Poise groups imported readings by date and merges them with your saved records.',
};

function info(title) {
  return `<button type="button" class="info-btn" aria-expanded="false" aria-haspopup="dialog" aria-label="About ${esc(title)}" data-info="${esc(title)}">${ico('info', 16)}</button>`;
}

document.addEventListener('click', (event) => {
  const btn = event.target.closest('.info-btn');
  if (!btn) return;
  const opening = btn.getAttribute('aria-expanded') !== 'true';
  closeActivePopover();
  if (!opening) return;
  const title = btn.dataset.info;
  const pop = document.createElement('div');
  pop.className = 'ui-pop info-pop';
  pop.id = 'sectionInfo';
  pop.tabIndex = -1;
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', title);
  pop.innerHTML = `<strong>${esc(title)}</strong><p>${esc(sectionNotes[title])}</p>`;
  document.body.appendChild(pop);
  btn.setAttribute('aria-expanded', 'true');
  btn.setAttribute('aria-controls', pop.id);
  const position = () => {
    if (!btn.isConnected) return closeActivePopover();
    const r = btn.getBoundingClientRect();
    const { clientWidth: width, clientHeight: height } = document.documentElement;
    if (r.bottom < 0 || r.top > height) return closeActivePopover();
    const below = r.bottom + 6;
    const top = below + pop.offsetHeight <= height - 12 ? below : r.top - pop.offsetHeight - 6;
    pop.style.top = clamp(top, 12, height - pop.offsetHeight - 12) + 'px';
    pop.style.left = clamp(r.left - 12, 12, width - pop.offsetWidth - 12) + 'px';
  };
  const outside = (e) => {
    if (!btn.contains(e.target) && !pop.contains(e.target)) closeActivePopover();
  };
  const onKey = (e) => {
    if (e.key === 'Escape' || e.key === 'Tab') { closeActivePopover(); btn.focus({ preventScroll: true }); }
  };
  _activePopClose = () => {
    pop.remove();
    btn.setAttribute('aria-expanded', 'false');
    btn.removeAttribute('aria-controls');
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('focusin', outside);
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('resize', position);
    window.removeEventListener('scroll', position, true);
  };
  position();
  pop.focus({ preventScroll: true });
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('focusin', outside);
  document.addEventListener('keydown', onKey);
  window.addEventListener('resize', position);
  window.addEventListener('scroll', position, true);
});

function mountCalendarPopover(hostEl, triggerBtn, { selectedDate, availableDates, availableSet = null, sortedDates = null, latestDate, onSelect }) {
  const hasAny = (sortedDates && sortedDates.length) || (availableDates && availableDates.length);
  if (!hostEl || !triggerBtn || !hasAny) return;
  const pop = document.createElement('div');
  pop.className = 'ui-pop cal-pop';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', 'Choose a recorded date');
  pop.hidden = true;
  hostEl.appendChild(pop);

  // Lazy initialization on first popover open (avoids sorting 3,650 dates on every page mount)
  let availSet = null;
  let sorted = null;
  let minYM = '';
  let maxYM = '';
  const ensureCalendarData = () => {
    if (sorted) return;
    if (availableSet && sortedDates) {
      availSet = availableSet;
      sorted = sortedDates;
    } else {
      availSet = new Set(availableDates);
      sorted = [...availSet].sort();
    }
    minYM = sorted[0].slice(0, 7);
    maxYM = sorted[sorted.length - 1].slice(0, 7);
  };

  let viewY = dd(selectedDate).getUTCFullYear();
  let viewM = dd(selectedDate).getUTCMonth();

  const draw = () => {
    ensureCalendarData();
    const ym = `${viewY}-${String(viewM + 1).padStart(2, '0')}`;
    const firstDow = (new Date(Date.UTC(viewY, viewM, 1)).getUTCDay() + 6) % 7;
    const daysInMonth = new Date(Date.UTC(viewY, viewM + 1, 0)).getUTCDate();
    const cells = [];
    for (let i = 0; i < firstDow; i++) cells.push('<span aria-hidden="true"></span>');
    for (let day = 1; day <= daysInMonth; day++) {
      const iso = `${viewY}-${String(viewM + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const has = availSet.has(iso);
      const sel = iso === selectedDate;
      cells.push(`<button type="button" class="cal-day${has ? ' is-has' : ''}${sel ? ' is-sel' : ''}" data-day="${iso}"${has ? '' : ' disabled'} aria-label="${esc(dFull(iso))}">${day}</button>`);
    }
    pop.innerHTML = `
      <div class="cal-head">
        <button type="button" class="dp-btn cal-prev" aria-label="Previous month"${ym <= minYM ? ' disabled' : ''}>${ico('back', 15)}</button>
        <strong>${MONL[viewM]} ${viewY}</strong>
        <button type="button" class="dp-btn cal-next" aria-label="Next month"${ym >= maxYM ? ' disabled' : ''}>${ico('go', 15)}</button>
      </div>
      <div class="cal-wd" aria-hidden="true"><span>M</span><span>T</span><span>W</span><span>T</span><span>F</span><span>S</span><span>S</span></div>
      <div class="cal-grid">${cells.join('')}</div>
      <div class="cal-foot"><span>${dShort(sorted[0])} – ${dShort(sorted[sorted.length - 1])}</span><button type="button" class="cal-latest"${selectedDate === latestDate ? ' disabled' : ''}>Latest</button></div>`;
    const prev = $('.cal-prev', pop);
    const next = $('.cal-next', pop);
    if (prev) prev.onclick = (e) => { e.stopPropagation(); viewM--; if (viewM < 0) { viewM = 11; viewY--; } draw(); };
    if (next) next.onclick = (e) => { e.stopPropagation(); viewM++; if (viewM > 11) { viewM = 0; viewY++; } draw(); };
    const lat = $('.cal-latest', pop);
    if (lat) lat.onclick = (e) => { e.stopPropagation(); closeActivePopover(); onSelect(latestDate); };
    $$('.cal-day:not(:disabled)', pop).forEach((b) => {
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
    viewY = dd(selectedDate).getUTCFullYear();
    viewM = dd(selectedDate).getUTCMonth();
    draw();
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
  const pop = document.createElement('div');
  pop.className = 'ui-pop time-pop';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', 'Choose wake time');
  pop.hidden = true;
  hostEl.appendChild(pop);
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
    $$('.time-preset', pop).forEach((b) => { b.onclick = (e) => { e.stopPropagation(); onPick(b.dataset.t); closeActivePopover(); }; });
    $$('.time-nudge button', pop).forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        const m = parseHHMM(inputEl.value);
        if (m == null) return;
        onPick(fmtClock24(m + (+b.dataset.d)));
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
}

function datePickerHtml(baseRoute, date, latestDate, obs) {
  const index = ensureIndex();
  const useIndex = obs === index.observedRows;
  const dates = useIndex ? index.observedDates : obs.map((r) => r.date);
  const idx = useIndex ? (index.observedIdxByDate.get(date) ?? -1) : dates.indexOf(date);
  const prev = idx > 0 ? dates[idx - 1] : null;
  const next = idx >= 0 && idx < dates.length - 1 ? dates[idx + 1] : null;
  const hrefFor = (d) => (d === latestDate ? `#/${baseRoute}` : `#/${baseRoute}?day=${d}`);
  return `<div class="date-tools">
    ${date !== latestDate ? `<a class="latest-link" href="#/${baseRoute}">Latest</a>` : ''}
    <div class="daypick" id="daypick">
      <a class="dp-btn" href="${prev ? hrefFor(prev) : '#'}" aria-label="Previous recorded day"${prev ? '' : ' aria-disabled="true" tabindex="-1"'}>${ico('back', 15)}</a>
      <button type="button" class="dp-jump" id="dayJumpBtn" aria-expanded="false" aria-haspopup="dialog" aria-label="Choose date">${ico('cal', 14)}<span>${esc(dLong(date))}</span></button>
      <a class="dp-btn" href="${next ? hrefFor(next) : '#'}" aria-label="Next recorded day"${next ? '' : ' aria-disabled="true" tabindex="-1"'}>${ico('go', 15)}</a>
    </div>
  </div>`;
}

function bindDatePicker(baseRoute, date, latestDate, obs) {
  const host = $('#daypick');
  const btn = $('#dayJumpBtn');
  if (host && btn && obs.length) {
    const index = ensureIndex();
    const useIndex = obs === index.observedRows;
    mountCalendarPopover(host, btn, {
      selectedDate: date,
      availableDates: useIndex ? index.observedDates : obs.map((r) => r.date),
      availableSet: useIndex ? index.observedDateSet : null,
      sortedDates: useIndex ? index.observedDates : null,
      latestDate,
      onSelect: (picked) => { location.hash = picked === latestDate ? `#/${baseRoute}` : `#/${baseRoute}?day=${picked}`; },
    });
  }
}

function rangeSegHtml() {
  const opts = [[7, '7d'], [30, '30d'], [180, '6m'], [0, 'All']];
  return `<div class="seg" id="rangeSeg" role="group" aria-label="Date range">${opts.map(([v, lbl]) =>
    `<button type="button" data-range="${v}" aria-pressed="${RANGE === v}" class="${RANGE === v ? 'sel' : ''}">${lbl}</button>`
  ).join('')}</div>`;
}

function bindRangeSeg() {
  const seg = $('#rangeSeg');
  if (!seg) return;
  seg.onclick = (e) => {
    const b = e.target.closest('[data-range]');
    if (!b) return;
    RANGE = +b.dataset.range;
    localStorage.setItem('air-range', String(RANGE));
    PS.resetCursors();
    render({ keepScroll: true, motion: false });
  };
}

// ---------------- Shared Poolside Rich Components ----------------
function vitalsCardHtml(row, date) {
  const hmData = row.health_monitor;
  const rows7 = rowsUpTo(date, 7);
  const vitalsList = (hmData && Array.isArray(hmData.vitals) && hmData.vitals.length) ? hmData.vitals : [
    { key: 'hrv', label: 'HRV', unit: 'ms', value: row.hrv, low: null, high: null, status: row.hrv != null ? 'in_range' : 'missing', pos: 0.5 },
    { key: 'resting_hr', label: 'Resting HR', unit: 'bpm', value: row.resting_hr, low: null, high: null, status: row.resting_hr != null ? 'in_range' : 'missing', pos: 0.5 },
    { key: 'breathing_rate', label: 'Breathing', unit: '/min', value: row.breathing_rate, low: null, high: null, status: row.breathing_rate != null ? 'in_range' : 'missing', pos: 0.5 },
    { key: 'spo2_avg', label: 'Blood oxygen', unit: '%', value: row.spo2_avg, low: null, high: null, status: row.spo2_avg != null ? 'in_range' : 'missing', pos: 0.5 },
    { key: 'skin_temp_c', label: 'Skin temp', unit: '°C', value: row.skin_temp_c, low: null, high: null, status: row.skin_temp_c != null ? 'in_range' : 'missing', pos: 0.5 },
  ];
  const checked = hmData ? hmData.checked : vitalsList.filter((v) => v.value != null).length;
  const inRange = hmData ? hmData.inRange : checked;
  const statusStr = checked > 0
    ? (inRange === checked ? ink('a', `${inRange} in range`) : ink('c', `${inRange} of ${checked} in range`))
    : '<small>No readings</small>';
  const rowsHtml = vitalsList.map((v) => {
    const arr = rows7.map((r) => r[v.key]);
    const color = v.status === 'high' || v.status === 'low' ? 'c' : 'a';
    const dec = v.key === 'resting_hr' ? 0 : 1;
    const rngDec = v.key === 'skin_temp_c' ? 1 : 0;
    const valStr = v.value != null ? `${fmt(v.value, dec)} ${v.unit}` : '—';
    const rngStr = v.low != null && v.high != null ? `${fmt(v.low, rngDec)} to ${fmt(v.high, rngDec)}` : (v.value != null ? 'Building baseline' : 'No reading');
    const pos = v.value != null && v.pos != null ? clamp(0.1 + clamp(v.pos, -0.1, 1.1) * 0.8, 0.04, 0.96) : null;
    return `<div class="vital-row">
      <span>${esc(v.label)}</span>
      <span class="vital-spark">${PS.spark(arr, color, '100%', 26)}</span>
      <span class="vital-val">${esc(valStr)}</span>
      <div class="vital-range">${PS.gauge(pos, pos == null ? 'hair' : color, 0.1, 0.9, true)}<small>${esc(rngStr)}</small></div>
    </div>`;
  }).join('');
  return `<section class="card" id="vitalsCard">
    <div class="spread"><h2>Overnight vitals${info('Overnight vitals')}</h2><span>${statusStr}</span></div>
    <div class="spread"><small>Last 7 days</small><small>Personal range</small></div>
    <div class="items">${rowsHtml}</div>
  </section>`;
}

function throughDayPlotHtml(id, height, date, intradayDay, sleepObj, workouts) {
  const samples = intradayDay && (Array.isArray(intradayDay.avg) ? intradayDay.avg : Array.isArray(intradayDay.hr) ? intradayDay.hr : null);
  const pts = [];
  let minV = Infinity;
  let maxV = -Infinity;
  if (samples) {
    for (let m = 0; m < samples.length; m++) {
      const s = samples[m];
      const v = s == null ? null : (typeof s === 'number' ? s : s.avg);
      if (v != null && Number.isFinite(v)) {
        pts.push({ m, v });
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
    }
  }
  if (pts.length < 4) {
    const r = rowOn(date) || {};
    return `<div class="empty-state" style="padding:28px 0">
      ${r.hr_avg != null ? `Daily heart rate avg <b>${round(r.hr_avg)} bpm</b> (${r.hr_min ?? '—'}–${r.hr_max ?? '—'}). Minute trace unavailable.` : 'No intraday heart rate recorded for this day.'}
    </div>`;
  }
  let maxMin = Math.max(pts[pts.length - 1].m, 60);
  const loV = Math.max(35, Math.floor((minV - 6) / 10) * 10);
  const hiV = Math.min(210, Math.ceil((maxV + 8) / 10) * 10);
  const spanV = Math.max(40, hiV - loV);

  // Sleep window on this calendar date (minutes 0..1440)
  let sleepStartMin = 0;
  let sleepEndMin = null;
  if (sleepObj && sleepObj.wakeClock != null) {
    const wakeMin = ((sleepObj.wakeClock + 720) % 1440 + 1440) % 1440;
    if (wakeMin > 60 && wakeMin < 900) sleepEndMin = Math.min(wakeMin, maxMin);
    if (sleepObj.bedClock != null && sleepObj.bedClock > 720) {
      sleepStartMin = clamp(sleepObj.bedClock - 720, 0, Math.max(0, (sleepEndMin || maxMin) - 15));
    }
  }
  const dayWks = (workouts || []).map((ex) => {
    const st = ex.start ? parseHHMM(ex.start.slice(11, 16)) : null;
    if (st == null) return null;
    return { start: st, end: Math.min(1439, st + (+ex.duration_min || 30)), name: ex.name || ex.type || 'Workout' };
  }).filter(Boolean).sort((a, b) => a.start - b.start);

  for (const wk of dayWks) maxMin = Math.max(maxMin, wk.end);

  // O(1) nearest-sample index lookup table by minute (replaces O(1440) scan on every pointermove)
  const tableLen = Math.ceil(maxMin) + 1;
  const nearestIdxByMin = new Int16Array(tableLen);
  let pIdx = 0;
  for (let m = 0; m < tableLen; m++) {
    while (pIdx + 1 < pts.length && Math.abs(pts[pIdx + 1].m - m) <= Math.abs(pts[pIdx].m - m)) pIdx++;
    nearestIdxByMin[m] = pIdx;
  }

  return PS.plot(id, height, {
    base({ c, w, h, ln, rect, tx, area, bounds, isMob }) {
      const b = h - 24;
      const l = 6;
      const r = w - 34;
      const X = (m) => l + (r - l) * (m / maxMin);
      const Y = (v) => b - clamp((v - loV) / spanV, 0, 1) * (b - 30);
      bounds(l, r, (px) => {
        const targetMin = clamp((px - l) / Math.max(1, r - l), 0, 1) * maxMin;
        return nearestIdxByMin[clamp(round(targetMin), 0, tableLen - 1)];
      });

      let lastLabelRightX = l;
      if (sleepEndMin != null && sleepEndMin > sleepStartMin) {
        const sx0 = X(sleepStartMin);
        const sxW = Math.max(20, X(sleepEndMin) - sx0);
        rect(sx0, 2, sxW, 15, 'sleep', 4);
        lastLabelRightX = sx0 + sxW;
        if (sxW >= 42 && !dayWks.some((wk) => X(wk.start) < sx0 + 42 && X(wk.end) >= sx0)) tx('Sleep', sx0 + 7, 10, 'left', 'b', 11);
        rect(sx0, 24, Math.max(10, X(sleepEndMin) - sx0), b - 24, 'light');
      }
      c.font = '500 11px "Avenir Next","Instrument Sans",system-ui,sans-serif';
      dayWks.forEach((wk, j) => {
        const x0 = X(wk.start);
        const edge = Math.max(x0 + 4, X(wk.end));
        rect(x0, 2, edge - x0, 15, 'c', 4);
        const start = edge + 6;
        const next = dayWks[j + 1];
        const limit = next ? X(next.start) - 6 : r - 4;
        const label = wk.name.length > 12 ? wk.name.slice(0, 11) + '…' : wk.name;
        const end = start + c.measureText(label).width;
        if (start >= lastLabelRightX + 6 && end <= limit) {
          tx(label, start, 10, 'left', 'c', 11);
          lastLabelRightX = Math.max(end, start + 40);
        }
      });
      for (const v of [loV, round((loV + hiV) / 2), hiV]) {
        ln([[l, Y(v)], [r, Y(v)]], 'hair', 1, [3, 4]);
        tx(v, w, Y(v), 'right');
      }
      // Preserve real gaps (> 12 min missing)
      const segPts = [];
      let prevM = null;
      for (let k = 0; k < pts.length; k++) {
        const p = pts[k];
        if (prevM != null && p.m - prevM > 12) segPts.push(null);
        segPts.push([X(p.m), Y(p.v)]);
        prevM = p.m;
      }
      area(segPts, b, 'd');
      ln(segPts, 'd', isMob ? 1.45 : 1.75);
      const stdTicks = [0, 360, 720, 1080, 1380].filter((m) => m <= maxMin && X(maxMin) - X(m) >= 68);
      const ticks = [...stdTicks, maxMin];
      ticks.forEach((m, idx) => {
        const lbl = m === maxMin && maxMin < 1380 && (maxMin % 60 !== 0)
          ? clock12(m)
          : (m === 1439 ? '11:59 pm' : clock12(m).replace(':00 ', ' '));
        tx(lbl, X(m), h - 7, idx === 0 ? 'left' : idx === ticks.length - 1 ? 'right' : 'center');
      });
      return { X, Y, b };
    },
    overlay({ pin, read }, i, st) {
      const cur = pts[clamp(i, 0, pts.length - 1)];
      read(`${clock12(cur.m)} · ${round(cur.v)} bpm`);
      pin(st.X(cur.m), st.Y(cur.v), 'd', 21, st.b);
    },
  }, { max: pts.length - 1, initial: pts.length - 1, label: 'Heart rate through the day' });
}

function trendPlotHtml(k, rows, height, id = 'Trend', { dual = false, lagged = null, onClickDate = null, linkIds = null } = {}) {
  const fields = ['recovery', 'sleep_minutes', 'steps', 'strain', 'hrv'];
  const cols = ['a', 'b', 'c', 'c', 'a'];
  const field = fields[k];
  const m = lagged ? lagged.length : rows.length;
  const aArr = new Array(m);
  const bArr = (lagged || dual) ? new Array(m) : null;
  let validCount = 0;
  let maxA = -Infinity;
  let hasUnder240 = false;
  for (let j = 0; j < m; j++) {
    if (lagged) {
      const d = lagged[j];
      const v = d.x;
      aArr[j] = { xDate: d.xDate, date: d.date, v };
      bArr[j] = { date: d.date, v: d.y };
      if (v != null) {
        validCount++;
        if (v > maxA) maxA = v;
        if (v < 240) hasUnder240 = true;
      }
    } else {
      const r = rows[j];
      const v = r[field];
      aArr[j] = { date: r.date, v };
      if (bArr) bArr[j] = { date: r.date, v: r.strain };
      if (v != null) {
        validCount++;
        if (v > maxA) maxA = v;
        if (v < 240) hasUnder240 = true;
      }
    }
  }
  const K = lagged ? 0 : 3;
  if (!m || !validCount) return `<div class="empty-state" style="padding:32px 0">No readings in this window.</div>`;

  const hiMap = [100, Math.max(720, Math.ceil(maxA / 240) * 240), Math.max(12000, Math.ceil(maxA / 2000) * 2000), 21, Math.max(90, Math.ceil(maxA / 10) * 10)];
  const loMap = [0, hasUnder240 ? 0 : 240, 0, 0, 20];
  const isLong = m >= 90 && !dual;

  // Hoist 120-month calendar aggregates once outside draw()
  let monthlySegs = null;
  if (isLong) {
    monthlySegs = [];
    for (let j = 0; j < m;) {
      const ym = aArr[j].date.slice(0, 7);
      let end = j + 1;
      let total = 0;
      let cnt = 0;
      if (aArr[j].v != null && Number.isFinite(aArr[j].v)) { total += aArr[j].v; cnt++; }
      while (end < m && aArr[end].date.slice(0, 7) === ym) {
        const v = aArr[end].v;
        if (v != null && Number.isFinite(v)) { total += v; cnt++; }
        end++;
      }
      if (cnt > 0) monthlySegs.push([j, end - 1, total / cnt]);
      j = end;
    }
  }

  const color = cols[k];
  const tickFmt = (v, s) => (s === 3 ? v : s === 1 ? `${round(v / 60)}h` : s === 2 && v ? `${(v / 1000).toFixed(v % 1000 ? 1 : 0)}k` : round(v));

  return PS.plot(id, height, {
    base({ w, h, ln, bar, area, tx, bounds }) {
      const left = dual ? 34 : 6;
      const right = w - (k === 1 ? 44 : 38);
      const bottom = h - 25;
      const top = 13;
      const spanX = right - left;
      const spanY = bottom - top;
      const isBarMode = k === 2 && !dual && !isLong;
      const X = (j) => (m === 1 ? (left + right) / 2 : (isBarMode ? left + spanX * (j + 0.5) / m : left + spanX * j / (m - 1)));
      const Y = (v, s = k) => {
        if (v == null) return NaN;
        return bottom - clamp((v - loMap[s]) / Math.max(1, hiMap[s] - loMap[s]), 0, 1) * spanY;
      };
      bounds(X(0), X(m - 1));

      for (let j = 0; j <= 2; j++) {
        const y = bottom - spanY * j / 2;
        ln([[left, y], [right, y]], 'hair', 1, [3, 4]);
        tx(tickFmt(loMap[k] + j * (hiMap[k] - loMap[k]) / 2, k), w, y, 'right', cols[k]);
        if (dual) tx(tickFmt(loMap[K] + j * (hiMap[K] - loMap[K]) / 2, K), 0, y, 'left', cols[K]);
      }

      const pts = new Array(m);
      for (let j = 0; j < m; j++) {
        const v = aArr[j].v;
        pts[j] = v != null ? [X(j), Y(v)] : null;
      }

      if (isLong) {
        ln(pts, 'faint', 1.25);
        const stepPts = new Array(monthlySegs.length * 2);
        for (let s = 0; s < monthlySegs.length; s++) {
          const seg = monthlySegs[s];
          const y = Y(seg[2]);
          stepPts[s * 2] = [X(seg[0]), y];
          stepPts[s * 2 + 1] = [X(seg[1]), y];
        }
        area(stepPts, bottom, color);
        ln(stepPts, color, 2.6);
      } else if (k === 2 && !dual) {
        const bw = Math.max(2, spanX * 0.66 / Math.max(1, m));
        for (let j = 0; j < m; j++) {
          const p = pts[j];
          if (p) bar(p[0] - bw / 2, p[1], bw, bottom - p[1], color);
        }
      } else {
        area(pts, bottom, color);
        ln(pts, color, 2.1);
      }

      if (dual && bArr) {
        const bPts = new Array(m);
        for (let j = 0; j < m; j++) {
          const v = bArr[j].v;
          bPts[j] = v != null ? [X(j), Y(v, K)] : null;
        }
        ln(bPts, cols[K], m > 60 ? 1.3 : 2);
      }

      const xIdxs = m === 1 ? [0] : [0, Math.floor(m / 2), m - 1];
      xIdxs.forEach((j, s) => tx(dShort(aArr[j].date), s === 0 ? left : s === xIdxs.length - 1 ? right : (left + right) / 2, h - 8, s === 0 ? 'left' : s === xIdxs.length - 1 ? 'right' : 'center'));
      return { X, Y, bottom };
    },
    overlay({ read, pin, circle }, i, st) {
      const idx = clamp(i, 0, m - 1);
      const curA = aArr[idx];
      const curB = bArr ? bArr[idx] : null;
      read(lagged
        ? `${curA.xDate && curA.xDate !== curA.date ? `${dShort(curA.xDate)} → ${dShort(curA.date)}` : dShort(curA.date)} · ${displayMetric(curA.v, k)} → ${displayMetric(curB.v, K)}`
        : `${dShort(curA.date)} · ${displayMetric(curA.v, k)}${dual && curB ? ` / ${displayMetric(curB.v, K)}` : ''}`);
      if (dual && curB && curB.v != null) circle(st.X(idx), st.Y(curB.v, K), 4, cols[K]);
      pin(st.X(idx), curA.v != null ? st.Y(curA.v) : NaN, color, 5, st.bottom);
    },
  }, {
    max: Math.max(0, m - 1),
    initial: Math.max(0, m - 1),
    label: id,
    linkIds,
    onClick: onClickDate ? (i) => { const target = aArr[clamp(i, 0, m - 1)]; if (target && target.date) onClickDate(target.date); } : null,
  });
}

// ---------------- VIEW 1: TODAY (#/today) ----------------
function pageToday() {
  const { date, latestDate, isLatest, row, obs } = resolveDateParam();
  const recRow = row.recovery != null ? row : (isLatest ? latestWith('recovery', date) : null);
  const sleepObj = sleepSessionFor(date);
  const fallbackSleepRow = !sleepObj && isLatest ? latestWith('sleep_minutes', date) : null;
  const sleepDisplayObj = sleepObj || (fallbackSleepRow ? sleepSessionFor(fallbackSleepRow.date) : null);
  const sleepGoal = D.settings.sleepGoalMinutes || 450;
  const stepGoal = D.settings.stepGoal || 10000;
  const steps = row.steps;
  const strain = row.strain;
  const strainTarget = row.strain_target || { low: 10, high: 14 };
  const isMob = window.innerWidth <= 760;

  // Dynamic editorial Poolside headline
  let headline = dLong(date);
  if (isLatest) {
    if (recRow && recRow.recovery_band === 'green') headline = 'A strong start.';
    else if (recRow && recRow.recovery_band === 'red') headline = 'Take it easy today.';
    else if (row.tag && row.tag.sick) headline = 'Rest and recover.';
    else headline = 'Steady footing.';
  }

  const recScore = recRow ? recRow.recovery : null;
  const recSub = recRow ? (recRow.recovery_src === 'readiness' ? 'Fitbit' : 'est.') : 'No data';
  const recDesc = recRow && recRow.date !== date ? `Logged ${dShort(recRow.date)}` : recoveryBandLabel(recRow?.recovery_band, recScore);

  const slMin = sleepDisplayObj ? sleepDisplayObj.minutesAsleep : null;
  const slScore = sleepDisplayObj ? ((rowOn(sleepDisplayObj.date) || {}).sleep_score_val) : null;
  const slPct = slScore != null ? slScore / 100 : (slMin != null ? clamp(slMin / (row.sleep_need || sleepGoal), 0, 1) : null);
  const slCenter = slScore != null ? String(round(slScore)) : (slMin != null ? `${(slMin / 60).toFixed(1)}h` : '—');
  const slUnit = slScore != null ? '/ 100' : (slMin != null ? 'asleep' : 'No sleep');
  const slDesc = sleepDisplayObj
    ? (sleepDisplayObj.date !== date ? `${slScore == null ? hm(slMin) + ' · ' : ''}Logged ${dShort(sleepDisplayObj.date)}` : `${hm(slMin)}${row.nap_minutes ? ` · +${row.nap_minutes}m nap` : ''}`)
    : 'Not tracked';

  const stPct = strain != null ? clamp(strain / 21, 0, 1) : null;
  const stDesc = strainTarget ? `Goal ${strainTarget.low}–${strainTarget.high}` : '0 to 21 scale';

  const dayHref = (r) => (isLatest ? `#/${r}` : `#/${r}?day=${date}`);

  // Steps pace calculation (only on calendar today with observed hours)
  const hourly = Array.isArray(row.steps_hourly) ? row.steps_hourly : [];
  let paceText = steps == null ? 'No steps yet' : steps === stepGoal ? 'Goal reached'
    : steps > stepGoal ? `+${fmt(steps - stepGoal)} over goal` : `${fmt(stepGoal - steps)} left`;
  let paceRatio = null;
  if (isLatest && steps != null && steps < stepGoal && hourly.length === 24) {
    const activeHrs = hourly.filter((x) => x > 0).length;
    const nowHr = +new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone: 'Asia/Kolkata' }).format(new Date());
    const wakingFrac = clamp((nowHr - 7) / 15, 0.12, 1);
    if (activeHrs >= 2 && nowHr >= 9 && nowHr <= 21) {
      paceRatio = wakingFrac;
      const proj = round(steps / wakingFrac);
      paceText = `On pace for ${fmt(proj)}`;
    }
  }

  const dayWks = ensureIndex().exByDate.get(date) || [];
  const wkName = dayWks.length === 1 ? dayWks[0].name || dayWks[0].type || 'Workout' : plural(dayWks.length, 'workout');
  const wkMinutes = dayWks.reduce((total, wk) => total + (+wk.duration_min || 0), 0);
  const wkFoot = dayWks.length
    ? goLink(dayHref('movement'), wkMinutes ? `${wkName} · ${round(wkMinutes)}m` : wkName)
    : goLink(dayHref('movement'), 'Movement & zones');
  const sleepFoot = sleepObj && sleepObj.bedClock != null && sleepObj.wakeClock != null
    ? key('b', `${clockFromNoon(sleepObj.bedClock)} to ${clockFromNoon(sleepObj.wakeClock)}`)
    : key('b', slDesc);

  const ringSize = window.innerWidth <= 360 ? 84 : isMob ? 96 : 130;
  const recSeries = seriesFor(0, 7, date).map((d) => d.v);
  const slSeries = seriesFor(1, 7, date).map((d) => d.v);
  const stSeries = seriesFor(3, 7, date).map((d) => d.v);

  $('#view').innerHTML = `
    <div class="page-title">
      <div class="page-title-left"><h1>${esc(headline)}</h1></div>
      ${datePickerHtml('today', date, latestDate, obs)}
    </div>
    <div class="page-body">
      <div class="rings">
        <section class="card link">
          ${PS.ring(recScore != null ? recScore / 100 : null, recScore != null ? String(round(recScore)) : '—', recSub, 'a', ringSize)}
          <div class="ring-meta">
            <h2><a class="stretch-link" href="${dayHref('recovery')}">Recovery${ico('go', 14)}</a>${info('Recovery')}</h2>
            <small>${esc(recDesc)}</small>
            ${PS.spark(recSeries, 'a', '100%', 34)}
          </div>
        </section>
        <section class="card link">
          ${PS.ring(slPct, slCenter, slUnit, 'b', ringSize)}
          <div class="ring-meta">
            <h2><a class="stretch-link" href="${dayHref('sleep')}">Sleep${ico('go', 14)}</a>${info('Sleep')}</h2>
            <small>${esc(slDesc)}</small>
            ${PS.spark(slSeries, 'b', '100%', 34)}
          </div>
        </section>
        <section class="card link">
          ${PS.ring(stPct, strain != null ? strain.toFixed(1) : '—', strain != null ? 'est.' : 'No strain', 'c', ringSize, strainTarget)}
          <div class="ring-meta">
            <h2><a class="stretch-link" href="${dayHref('movement')}">Strain${ico('go', 14)}</a>${info('Strain')}</h2>
            <small>${esc(stDesc)}</small>
            ${PS.spark(stSeries, 'c', '100%', 34)}
          </div>
        </section>
      </div>
      <div class="split">
        <div class="stack">
          <section class="card" id="throughCard">
            <div class="spread"><h2>Through the day${info('Through the day')}</h2>${outEl('Day')}</div>
            <div id="throughMount"><div class="empty-state" style="padding:28px 0">Loading heart rate…</div></div>
            <div class="spread wrap">${sleepFoot}${wkFoot}</div>
          </section>
          <section class="card tight">
            <div class="spread wrap">
              <h2 class="step-heading">${steps != null ? `${fmt(steps)} steps` : 'No steps'} <span><small>of ${fmt(stepGoal)}</small>${info('Steps')}</span></h2>
              ${goLink(dayHref('movement'), paceText)}
            </div>
            ${PS.led(steps != null ? steps / stepGoal : 0, paceRatio, 'c')}
          </section>
        </div>
        <div class="stack">
          ${vitalsCardHtml(row, date)}
          ${fitnessJump(true)}
          ${ctaLink(dayHref('journal'), 'Check in for today')}
        </div>
      </div>
    </div>`;

  bindDatePicker('today', date, latestDate, obs);
  PS.paintAll($('#view'));
  const mount = $('#throughMount');
  abortStaleIntraday([date]);
  loadIntradayDay(date).then((iday) => {
    if (!mount || !mount.isConnected) return;
    mount.innerHTML = throughDayPlotHtml('Day', isMob ? 190 : 246, date, iday, sleepObj, dayWks);
    PS.paintAll(mount);
  });
}

// ---------------- VIEW 2 & 3: SLEEP & SLEEP STAGES (#/sleep, #/sleep-stages) ----------------
function personalStageBrackets() {
  return ensureIndex().stageBrackets;
}

function stageBreakdownCardHtml(sleepObj, wide = false) {
  const brackets = personalStageBrackets();
  const defs = [
    ['Awake', 'wake', 'c', sleepObj ? sleepObj.wake : null],
    ['REM', 'rem', 'a', sleepObj ? sleepObj.rem : null],
    ['Light', 'light', 'sky', sleepObj ? sleepObj.light : null],
    ['Deep', 'deep', 'b', sleepObj ? sleepObj.deep : null],
  ];
  const maxRef = Math.max(300, ...defs.map((d) => d[3] || 0));
  const rowsHtml = defs.map(([name, keyName, col, mins]) => {
    const br = brackets ? brackets[keyName] : null;
    const plotHtml = PS.plot(`stage-${keyName}`, 32, ({ w, rect, ln }) => {
      const X = (m) => clamp((m || 0) / maxRef, 0, 1) * w;
      rect(0, 13, w, 6, 'hair', 3);
      if (mins != null) rect(0, 13, X(mins), 6, col, 3);
      if (br && br[0] != null && br[1] != null) {
        ln([[X(br[0]), 22], [X(br[0]), 7], [X(br[1]), 7], [X(br[1]), 22]], 'ink', 1.3);
      }
    }, { width: '100%', label: `${name} stage` });
    return `<div class="item">
      <span class="join" style="width:68px;flex-shrink:0">${dot(col)}<span>${name}</span></span>
      <div class="grow">${plotHtml}</div>
      <div class="v" style="text-align:right;min-width:74px;flex-shrink:0">
        <b>${mins != null ? `${round(mins)} min` : '—'}</b>
        <small>${br ? `${round(br[0])} to ${round(br[1])}` : 'No baseline'}</small>
      </div>
    </div>`;
  }).join('');
  return `<section class="card">
    <div class="spread"><h2>Stage breakdown${info('Stage breakdown')}</h2><small>${brackets ? `Personal 25–75% (${brackets.n}n)` : 'Minutes'}</small></div>
    <div class="items">${rowsHtml}</div>
  </section>`;
}

function sleepMeterHtml(sleepObj, needMin) {
  const denom = Math.max(needMin || 480, (sleepObj && sleepObj.minutesAsleep) || 480);
  const deep = (sleepObj && sleepObj.deep) || 0;
  const light = (sleepObj && sleepObj.light) || 0;
  const rem = (sleepObj && sleepObj.rem) || 0;
  const asleep = (sleepObj && sleepObj.minutesAsleep) || 0;
  const unstaged = deep + light + rem === 0 && asleep > 0;
  const short = Math.max(0, (needMin || 480) - asleep);
  return PS.plot('sleep-meter', 19, ({ w, rect }) => {
    let x = 0;
    const parts = unstaged ? [[asleep, 'b'], [short, 'hair']] : [[deep, 'b'], [light, 'sky'], [rem, 'a'], [short, 'hair']];
    parts.forEach(([m, col]) => {
      if (m <= 0) return;
      const bw = Math.max(2, w * m / denom - 2);
      rect(x, 2, bw, 15, col, 3);
      x += w * m / denom;
    });
  }, { label: 'Asleep versus need' });
}

function pageSleep(stagesOnly = false) {
  const { date, latestDate, isLatest, row, obs } = resolveDateParam();
  const sleepObj = sleepSessionFor(date);
  const needMin = row.sleep_need || D.settings.sleepGoalMinutes || 450;
  const asleep = sleepObj ? sleepObj.minutesAsleep : null;
  const diff = asleep != null ? asleep - needMin : null;
  const diffHtml = diff == null ? '<small>Not tracked</small>' : (diff < 0 ? ink('b', `${round(-diff)} min short`) : ink('a', `+${round(diff)} min surplus`));
  const bedWakeStr = sleepObj && sleepObj.bedClock != null && sleepObj.wakeClock != null ? `${clockFromNoon(sleepObj.bedClock)} to ${clockFromNoon(sleepObj.wakeClock)}` : 'Timing unavailable';
  const dayHref = (r) => (isLatest ? `#/${r}` : `#/${r}?day=${date}`);

  if (stagesOnly) {
    const last7 = rowsUpTo(date, 7);
    $('#view').innerHTML = `
      <div class="page-title">
        <div class="page-title-left"><h1>Sleep stages</h1></div>
        ${datePickerHtml('sleep-stages', date, latestDate, obs)}
      </div>
      <div class="page-body">
        <div class="split">
          <div class="stack">
            ${stageBreakdownCardHtml(sleepObj, true)}
            ${ctaLink(dayHref('sleep'), 'View sleep timeline')}
          </div>
          <div class="stack">
            <section class="card">
              <div class="spread"><h2>Time in bed${info("Asleep vs need")}</h2><div class="val">${sleepObj && sleepObj.timeInBed ? hm(sleepObj.timeInBed) : '—'}</div></div>
              ${sleepMeterHtml(sleepObj, needMin)}
              <div class="legend">${key('b', 'Deep')}${key('sky', 'Light')}${key('a', 'REM')}${key('faint', 'Shortfall')}</div>
              <div class="spread"><small>Asleep · ${hm(asleep)}</small><small>Awake · ${sleepObj && sleepObj.wake != null ? `${round(sleepObj.wake)}m` : '—'}</small></div>
            </section>
            <section class="card">
              <div class="spread"><h2>Last 7 nights</h2>${goLink('#/your-nights', 'Your nights')}</div>
              ${outEl('Nightly')}
              ${trendPlotHtml(1, last7, 200, 'Nightly', { onClickDate: (d) => { location.hash = `#/sleep?day=${d}`; } })}
            </section>
          </div>
        </div>
      </div>`;
    bindDatePicker('sleep-stages', date, latestDate, obs);
    PS.paintAll($('#view'));
    return;
  }

  const hasSleep = !!sleepObj;
  const prevDateIso = (() => { const d = dd(date); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); })();
  const needsPrevHr = !!(sleepObj && sleepObj.bedClock != null && sleepObj.bedClock < 720);

  $('#view').innerHTML = `
    <div class="page-title">
      <div class="page-title-left"><h1>Sleep</h1></div>
      ${datePickerHtml('sleep', date, latestDate, obs)}
    </div>
    <div class="page-body">
      <div class="split">
        <div class="stack">
          <section class="card tight">
            <div class="spread">${stat('Asleep', hm(asleep), 'Asleep vs need')}${stat('Need', hm(needMin))}${row.nap_minutes ? stat('Daytime nap', `+${row.nap_minutes}m`) : ''}</div>
            ${sleepMeterHtml(sleepObj, needMin)}
            <div class="spread"><small>${esc(bedWakeStr)}</small><span>${diffHtml}</span></div>
          </section>
          <section class="card">
            <div class="spread"><h2>Overnight${info("Overnight timeline")}</h2>${goLink(dayHref('sleep-stages'), 'Stages')}</div>
            ${outEl('Overnight')}
            <div id="sleepTimelineMount"><div class="empty-state" style="padding:36px 0">${hasSleep ? 'Loading overnight timeline…' : `No sleep recorded for ${esc(dLong(date))}.`}</div></div>
          </section>
        </div>
        <div class="stack">
          ${stageBreakdownCardHtml(sleepObj, false)}
          <section class="card tight">
            <div class="spread">
              ${stat('Sleep score', row.sleep_score_val != null ? `${round(row.sleep_score_val)} / 100` : '—')}
              ${stat('Efficiency', sleepObj && sleepObj.efficiency != null ? `${round(sleepObj.efficiency)}%` : '—')}
            </div>
            <div class="spread">${goLink('#/your-nights', 'Your nights')}${goLink('#/planner', 'Plan tonight')}</div>
          </section>
        </div>
      </div>
    </div>`;
  bindDatePicker('sleep', date, latestDate, obs);
  PS.paintAll($('#view'));

  if (hasSleep) {
    const mount = $('#sleepTimelineMount');
    abortStaleIntraday(needsPrevHr ? [date, prevDateIso] : [date]);
    Promise.all([
      loadIntradayDay(date),
      needsPrevHr ? loadIntradayDay(prevDateIso) : Promise.resolve(null),
    ]).then(([iday, prevDay]) => {
      if (!mount || !mount.isConnected) return;
      mount.innerHTML = buildSleepCompositeHtml(sleepObj, iday, prevDay);
      PS.paintAll(mount);
    });
  } else {
    abortStaleIntraday([]);
  }
}

function buildSleepCompositeHtml(sleepObj, intradayDay, prevIntradayDay = null) {
  const stageMap = { wake: 0, awake: 0, restless: 0, rem: 1, light: 2, asleep: 2, deep: 3 };
  const stageNames = ['Awake', 'REM', 'Light', 'Deep'];
  const stc = ['c', 'a', 'sky', 'b'];

  const rawList = Array.isArray(sleepObj.stages) ? sleepObj.stages : [];
  let blocks = [];
  let totalMin = 0;

  // Format A (real Poise / Google / Takeout compact): { t: 'deep'|'light'|'rem'|'wake', s: offsetMin, d: durMin }
  const compact = rawList
    .filter((x) => x && typeof x.s === 'number' && typeof x.d === 'number' && x.d > 0)
    .map((x) => ({
      st: stageMap[String(x.t || x.stage || x.level || '').toLowerCase()] ?? 2,
      m0: x.s,
      m1: x.s + x.d,
    }))
    .sort((a, b) => a.m0 - b.m0);

  if (compact.length) {
    blocks = compact;
    totalMin = Math.max(30, round(Math.max(...blocks.map((b) => b.m1), sleepObj.timeInBed || sleepObj.minutesAsleep || 60)));
  } else {
    // Format B (ISO timestamps): { stage|level, start|startTime, end|endTime, seconds }
    const tsSegs = rawList.map((s) => ({
      st: stageMap[String(s.stage || s.level || s.t || '').toLowerCase()] ?? 2,
      start: Date.parse(s.start || s.startTime),
      end: Date.parse(s.end || s.endTime),
      sec: s.seconds || 0,
    })).filter((s) => Number.isFinite(s.start) && (Number.isFinite(s.end) || s.sec > 0));
    if (tsSegs.length) {
      tsSegs.forEach((s) => { if (!Number.isFinite(s.end)) s.end = s.start + s.sec * 1000; });
      const t0 = tsSegs[0].start;
      const t1 = Math.max(...tsSegs.map((s) => s.end));
      totalMin = Math.max(30, round((t1 - t0) / 60000));
      blocks = tsSegs.map((s) => ({ st: s.st, m0: (s.start - t0) / 60000, m1: (s.end - t0) / 60000 }));
    }
  }

  // Fallback span when stages are absent so overnight HR can still render honestly
  if (!totalMin) {
    totalMin = Math.max(30, round(sleepObj.timeInBed || sleepObj.minutesAsleep || 0));
  }

  // bedClock is minutes since noon (720 = midnight); convert to minutes since prev-day 00:00 if < 720, else today 00:00
  // Using absolute offset relative to sleep date 00:00: < 0 means previous calendar day, >= 0 means sleep date
  const bedRelMin = sleepObj.bedClock != null ? sleepObj.bedClock - 720 : 0;
  const curHrArr = intradayDay && (Array.isArray(intradayDay.avg) ? intradayDay.avg : Array.isArray(intradayDay.hr) ? intradayDay.hr : null);
  const prevHrArr = prevIntradayDay && (Array.isArray(prevIntradayDay.avg) ? prevIntradayDay.avg : Array.isArray(prevIntradayDay.hr) ? prevIntradayDay.hr : null);
  const hrAt = (m) => {
    const rel = round(bedRelMin + m);
    let s = null;
    if (rel < 0 && prevHrArr) s = prevHrArr[1440 + rel];
    else if (rel >= 0 && rel < 1440 && curHrArr) s = curHrArr[rel];
    return s == null ? null : (typeof s === 'number' ? s : s.avg);
  };

  const hrVals = [];
  let hrMin = Infinity;
  let hrMax = -Infinity;
  for (let m = 0; m < totalMin; m++) {
    const v = hrAt(m);
    if (v != null && Number.isFinite(v)) {
      hrVals.push(v);
      if (v < hrMin) hrMin = v;
      if (v > hrMax) hrMax = v;
    }
  }
  const hrLo = hrVals.length ? Math.floor((hrMin - 4) / 5) * 5 : 48;
  const hrHi = hrVals.length ? Math.ceil((hrMax + 4) / 5) * 5 : 80;

  if (!blocks.length && hrVals.length < 4) {
    return '<div class="empty-state" style="padding:32px 0">Stage timing and overnight heart rate unavailable for this night.</div>';
  }

  // Pre-sample 2-min HR trace once outside draw
  const hrTrace = [];
  if (hrVals.length >= 4) {
    for (let m = 0; m <= totalMin; m += 2) {
      hrTrace.push([m, hrAt(m)]);
    }
  }

  // HR-only honest overnight view when stage epochs are absent
  if (!blocks.length) {
    return PS.plot('Overnight', 190, {
      base({ w, h, ln, tx, area, bounds }) {
        const l = 36;
        const r = w - 8;
        const b = h - 24;
        const t = 14;
        const X = (m) => l + (r - l) * clamp(m / totalMin, 0, 1);
        const P = (v) => t + (hrHi - v) * (b - t) / Math.max(10, hrHi - hrLo);
        bounds(l, r);
        for (const v of [hrLo, round((hrLo + hrHi) / 2), hrHi]) {
          ln([[l, P(v)], [r, P(v)]], 'hair', 1, [3, 4]);
          tx(v, 0, P(v));
        }
        const pts = hrTrace.map(([m, v]) => (v != null ? [X(m), P(v)] : null));
        area(pts, b, 'd');
        ln(pts, 'd', 1.6);
        [0, round(totalMin / 3), round(totalMin * 2 / 3), totalMin].forEach((m, k) => {
          tx(clock12(bedRelMin + m), X(m), h - 8, k === 0 ? 'left' : k === 3 ? 'right' : 'center');
        });
        return { X, P, t, b };
      },
      overlay({ pin, read }, i, st) {
        const mCur = clamp(i, 0, totalMin);
        const bpmCur = hrAt(mCur);
        read(`${clock12(bedRelMin + mCur)} · ${bpmCur != null ? `${round(bpmCur)} bpm` : '—'}`);
        pin(st.X(mCur), bpmCur != null ? st.P(bpmCur) : NaN, 'd', st.t, st.b);
      },
    }, { max: totalMin, initial: round(totalMin * 0.5), label: 'Overnight heart rate' }) + '<small>Overnight heart rate · stage timestamps unavailable for this night.</small>';
  }

  // Binary search over sorted blocks (O(log B) instead of linear scan)
  const epochStage = (m) => {
    let lo = 0;
    let hi = blocks.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const bl = blocks[mid];
      if (m < bl.m0) hi = mid - 1;
      else if (m > bl.m1) lo = mid + 1;
      else return bl.st;
    }
    return blocks[blocks.length - 1].st;
  };

  return PS.plot('Overnight', 274, {
    base({ w, h, ln, tx, rect, area, bounds }) {
      const l = 50;
      const r = w - 8;
      const X = (m) => l + (r - l) * clamp(m / totalMin, 0, 1);
      const b = h - 24;
      const T = hrVals.length >= 4 ? h * 0.38 : 16;
      const H = (b - T) / 4;
      const Y = (s) => T + H * (s + 0.5);
      const P = (v) => 10 + (hrHi - v) * (T - 20) / Math.max(10, hrHi - hrLo);
      bounds(l, r);

      if (hrVals.length >= 4) {
        tx('HR', 0, T / 2, 'left', 'd');
        const pts = hrTrace.map(([m, v]) => (v != null ? [X(m), P(v)] : null));
        area(pts, T - 6, 'd');
        ln(pts, 'd', 1.45);
      }
      stageNames.forEach((name, s) => { tx(name, 0, Y(s)); ln([[l, Y(s)], [r, Y(s)]], 'hair', 1, [3, 4]); });
      let lastSt = blocks[0].st;
      for (let idx = 0; idx < blocks.length; idx++) {
        const bl = blocks[idx];
        if (idx > 0) ln([[X(bl.m0), Y(lastSt)], [X(bl.m0), Y(bl.st)]], 'faint', 1.6);
        rect(X(bl.m0), Y(bl.st) - H * 0.28, Math.max(2, X(bl.m1) - X(bl.m0)), H * 0.56, stc[bl.st], 3);
        lastSt = bl.st;
      }
      [0, round(totalMin / 3), round(totalMin * 2 / 3), totalMin].forEach((m, k) => {
        tx(clock12(bedRelMin + m), X(m), h - 8, k === 0 ? 'left' : k === 3 ? 'right' : 'center');
      });
      return { X, Y, P, b };
    },
    overlay({ circle, pin, read }, i, st) {
      const mCur = clamp(i, 0, totalMin);
      const stCur = epochStage(mCur);
      const bpmCur = hrAt(mCur);
      read(`${clock12(bedRelMin + mCur)} · ${stageNames[stCur]}${bpmCur != null ? ` · ${round(bpmCur)} bpm` : ''}`);
      pin(st.X(mCur), st.Y(stCur), 'ink', 2, st.b);
      if (bpmCur != null && hrVals.length >= 4) circle(st.X(mCur), st.P(bpmCur), 4, 'd');
    },
  }, { max: totalMin, initial: round(totalMin * 0.65), label: 'Overnight sleep stages and heart rate' });
}

// ---------------- VIEW 4: MOVEMENT (#/movement, aliases #/activity, #/heart) ----------------
function pageMovement(defaultTab = null) {
  if (defaultTab != null) UI.moveTab = defaultTab;
  const { date, latestDate, isLatest, row, obs } = resolveDateParam();
  const stepGoal = D.settings.stepGoal || 10000;
  const steps = row.steps;
  const hourly = Array.isArray(row.steps_hourly) && row.steps_hourly.length === 24 ? row.steps_hourly : [];
  const hasHourly = hourly.some((v) => v > 0) || (steps === 0 && hourly.some((v) => v === 0));
  const maxHrStep = Math.max(1000, Math.ceil(Math.max(...hourly) / 500) * 500);
  const strain = row.strain;
  const strainTarget = row.strain_target || { low: 10, high: 14 };
  const dayWks = ensureIndex().exByDate.get(date) || [];
  let latestOtherWk = null;
  if (!dayWks.length && D.exercises && D.exercises.length) {
    for (let i = D.exercises.length - 1; i >= 0; i--) {
      if (D.exercises[i].date <= date) { latestOtherWk = D.exercises[i]; break; }
    }
    if (!latestOtherWk) latestOtherWk = D.exercises[D.exercises.length - 1];
  }
  const lastActiveHr = hourly.reduce((acc, v, idx) => (v > 0 ? idx : acc), -1);
  const initStepHr = lastActiveHr >= 0 ? lastActiveHr : 12;
  const isMob = window.innerWidth <= 760;

  const tabsHtml = `<div class="seg" id="moveSeg">${['Hourly steps', 'Pulse', 'Zones'].map((l, i) =>
    `<button type="button" data-mt="${i}" aria-pressed="${UI.moveTab === i}" class="${UI.moveTab === i ? 'sel' : ''}">${l}</button>`
  ).join('')}</div>`;

  let bodyPane = '';
  if (UI.moveTab === 0) {
    bodyPane = !hasHourly ? `<div class="empty-state hourly-empty">
      ${steps != null ? `<b>${fmt(steps)} steps</b>` : ''}
      <p>No hourly breakdown stored for this day. Try Pulse or Zones.</p>
      ${D.isSample ? '' : goLink('#/sources', 'Sync recent days in Sources')}
    </div>` : `${outEl('Steps')}${PS.bars(hourly, 'Steps', 'c', 230, maxHrStep, (i) => `${clock12(i * 60)} · ${fmt(hourly[i])} steps`, ['12 am', '6 am', '12 pm', '6 pm', '11 pm'], { initial: initStepHr })}`;
  } else if (UI.moveTab === 1) {
    bodyPane = `${outEl('MovePulse')}<div id="movePulseMount"><div class="empty-state" style="padding:36px 0">Loading intraday pulse…</div></div>`;
  } else {
    bodyPane = `<div id="moveZonesMount"><div class="empty-state" style="padding:32px 0">Loading heart rate zones…</div></div>`;
  }

  const workoutsCardHtml = dayWks.length
    ? `<section class="card workouts">
        <div class="spread"><h2>${dayWks.length === 1 ? esc(dayWks[0].name || dayWks[0].type || 'Workout') : `Workouts (${dayWks.length})`}${info("Workouts")}</h2><small>${dShort(date)}</small></div>
        ${dayWks.length === 1 ? `<div class="items">
          <div class="item"><b>Start</b><b>${dayWks[0].start ? clock12(parseHHMM(dayWks[0].start.slice(11, 16))) : dShort(dayWks[0].date)}</b></div>
          <div class="item"><b>Duration</b><b>${fmt(dayWks[0].duration_min)} min</b></div>
          <div class="item"><b>Distance</b><b>${dayWks[0].distance_km != null ? `${fmt(dayWks[0].distance_km, 2)} km` : '—'}</b></div>
          <div class="item"><b>Calories</b><b>${dayWks[0].calories != null ? `${fmt(dayWks[0].calories)} kcal` : '—'}</b></div>
        </div>` : `<div class="items">${dayWks.map((wk) => `<div class="item workout-row">
          <div class="v"><b>${esc(wk.name || wk.type || 'Workout')}</b><small>${wk.start ? clock12(parseHHMM(wk.start.slice(11, 16))) : ''}${wk.distance_km != null ? ` · ${fmt(wk.distance_km, 2)} km` : ''}</small></div>
          <div class="v" style="text-align:right"><b>${fmt(wk.duration_min)} min</b><small>${wk.calories != null ? `${fmt(wk.calories)} kcal` : '—'}</small></div>
        </div>`).join('')}</div>`}
        ${ctaLink('#/trends', 'Explore trends')}
      </section>`
    : `<section class="card">
        <div class="spread"><h2>Workouts${info('Workouts')}</h2><small>${dShort(date)}</small></div>
        <p class="calm">No workouts recorded on ${esc(dLong(date))}.</p>
        ${latestOtherWk ? `<div class="items"><a class="item" href="#/movement?day=${esc(latestOtherWk.date)}">
          <div class="v"><small>Latest recorded</small><b>${esc(latestOtherWk.name || latestOtherWk.type || 'Workout')} · ${fmt(latestOtherWk.duration_min)} min</b></div>
          <span class="row"><small>${dShort(latestOtherWk.date)}</small>${ico('go', 14)}</span>
        </a></div>` : ''}
        ${ctaLink('#/trends', 'Explore trends')}
      </section>`;

  $('#view').innerHTML = `
    <div class="page-title">
      <div class="page-title-left"><h1>Movement</h1></div>
      ${datePickerHtml('movement', date, latestDate, obs)}
    </div>
    <div class="page-body">
      <div class="split">
        <div class="stack">
          <section class="card tight">
            <h2 class="step-heading num">${steps != null ? `${fmt(steps)} steps` : '—'} <span><small>${fmt(stepGoal)} goal</small>${info('Steps')}</span></h2>
            ${PS.led(steps != null ? steps / stepGoal : 0, null, 'c')}
            <div class="spread"><small>${row.distance_km != null ? `${fmt(row.distance_km, 1)} km` : 'Distance —'}</small>${ink('c', row.active_minutes != null ? `${fmt(row.active_minutes)} active min` : 'No active minutes')}</div>
          </section>
          <section class="card">
            ${tabsHtml}
            ${bodyPane}
          </section>
        </div>
        <div class="stack">
          <section class="card">
            <div class="spread">
              <div class="row">
                ${PS.ring(strain != null ? clamp(strain / 21, 0, 1) : null, strain != null ? strain.toFixed(1) : '—', 'est.', 'c', isMob ? 94 : 128, strainTarget)}
                <div class="v"><h2>Strain${info('Strain')}</h2><small>Target ${strainTarget.low} to ${strainTarget.high}</small></div>
              </div>
              ${goLink('#/training-load', 'Load')}
            </div>
            <div class="line"></div>
            <div class="spread wrap">
              ${stat('Active', row.active_minutes != null ? `${fmt(row.active_minutes)} min` : '—')}
              ${stat('Distance', row.distance_km != null ? `${fmt(row.distance_km, 1)} km` : '—')}
              ${stat('Zone min', row.azm != null ? fmt(row.azm) : '—')}
            </div>
          </section>
          ${workoutsCardHtml}
        </div>
      </div>
    </div>`;

  bindDatePicker('movement', date, latestDate, obs);
  $('#moveSeg').onclick = (e) => {
    const b = e.target.closest('[data-mt]');
    if (!b) return;
    UI.moveTab = +b.dataset.mt;
    render({ keepScroll: true, motion: false });
  };
  PS.paintAll($('#view'));

  if (UI.moveTab === 1 || UI.moveTab === 2) {
    const m = $(UI.moveTab === 1 ? '#movePulseMount' : '#moveZonesMount');
    abortStaleIntraday([date]);
    loadIntradayDay(date).then((iday) => {
      if (!m || !m.isConnected) return;
      if (UI.moveTab === 1) {
        m.innerHTML = throughDayPlotHtml('MovePulse', 240, date, iday, sleepSessionFor(date), dayWks);
        PS.paintAll(m);
      } else if (UI.moveTab === 2) {
        const arr = iday && (Array.isArray(iday.avg) ? iday.avg : Array.isArray(iday.hr) ? iday.hr : null);
        if (arr && iday.zones) {
          const zList = Array.isArray(iday.zones) ? iday.zones : [];
          const zMap = zList.length ? Object.fromEntries(zList.map((z) => [z.type, z])) : iday.zones;
          const th = (k) => (zMap[k] && typeof zMap[k] === 'object' ? zMap[k].min : zMap[k]);
          let below = 0, fat = 0, cardio = 0, peak = 0;
          for (const s of arr) {
            const v = s == null ? null : (typeof s === 'number' ? s : s.avg);
            if (v == null) continue;
            if (th('PEAK') && v >= th('PEAK')) peak++;
            else if (th('VIGOROUS') && v >= th('VIGOROUS')) cardio++;
            else if (th('MODERATE') && v >= th('MODERATE')) fat++;
            else below++;
          }
          const total = Math.max(1, below + fat + cardio + peak);
          const zRows = [
            ['Peak', th('PEAK') ? `${th('PEAK')}+ bpm` : '', peak, 'c'],
            ['Cardio', th('VIGOROUS') && th('PEAK') ? `${th('VIGOROUS')}–${th('PEAK') - 1} bpm` : '', cardio, 'c'],
            ['Fat burn', th('MODERATE') && th('VIGOROUS') ? `${th('MODERATE')}–${th('VIGOROUS') - 1} bpm` : '', fat, 'a'],
            ['Below zone', th('MODERATE') ? `<${th('MODERATE')} bpm` : '', below, 'b'],
          ];
          m.innerHTML = `<div class="items">${zRows.map(([lbl, rng, mins, col]) => `<div class="zone-row">
            <div class="v"><b>${lbl}</b><small>${esc(rng)}</small></div>
            ${PS.gauge(mins / total, col, 0, mins / total, false)}
            <b style="text-align:right">${fmt(mins)} min</b>
          </div>`).join('')}</div><small>Computed from ${fmt(total)} minute-average HR samples.</small>`;
        } else {
          const actRows = [
            ['Very active', row.very_active_minutes ?? 0, 'c'],
            ['Fairly active', row.fairly_active_minutes ?? 0, 'a'],
            ['Light activity', row.light_minutes ?? 0, 'b'],
            ['Sedentary', row.sedentary_minutes ?? 0, 'mut'],
          ];
          const actTotal = Math.max(1, sum(actRows.map((x) => x[1])));
          m.innerHTML = `<div class="items">${actRows.map(([lbl, mins, col]) => `<div class="zone-row">
            <b>${lbl}</b>
            ${PS.gauge(mins / actTotal, col, 0, mins / actTotal, false)}
            <b style="text-align:right">${fmt(mins)} min</b>
          </div>`).join('')}</div><small>Activity intensity breakdown (intraday HR zones unavailable).</small>`;
        }
      }
    });
  }
}

// ---------------- VIEW 5: RECOVERY (#/recovery) ----------------
function pageRecovery() {
  const { date, latestDate, isLatest, row, obs } = resolveDateParam();
  const recRow = row.recovery != null ? row : (isLatest ? latestWith('recovery', date) : null);
  const val = recRow ? recRow.recovery : null;
  const band = recRow ? recRow.recovery_band : null;
  const why = recRow ? recRow.recovery_why : null;
  const isMob = window.innerWidth <= 760;
  const factors = (why && Array.isArray(why.factors)) ? why.factors : [];
  const totalUsedW = sum(factors.filter((f) => f.used).map((f) => f.weight || 0)) || 1;
  const recSeries = seriesFor(0, 7, date).map((d) => d.v);

  const heroHtml = `<section class="card tight">
    <div class="row" style="gap:20px">
      ${PS.ring(val != null ? val / 100 : null, val != null ? String(round(val)) : '—', recRow && recRow.recovery_src === 'readiness' ? 'Fitbit' : 'est.', 'a', isMob ? 110 : 148)}
      <div class="v grow">
        <h2>${esc(recoveryBandLabel(band, val))} recovery${info("Recovery")}</h2>
        <small>${recRow ? (recRow.recovery_src === 'readiness' ? 'Native Readiness · supporting signals' : `Local estimate · ${factors.filter((f) => f.used).length} factors`) : 'No reading on this date'}</small>
        ${PS.spark(recSeries, 'a', '100%', 40)}
      </div>
    </div>
  </section>`;

  const factorsHtml = `<section class="card">
    <div class="spread"><h2>${recRow && recRow.recovery_src === 'readiness' ? 'Supporting signals' : 'Model weights'}${info("Model weights")}</h2><small>${dShort(recRow ? recRow.date : date)}</small></div>
    <div class="items">${factors.length ? factors.map((f) => {
      const share = f.used ? round((f.weight / totalUsedW) * 100) : 0;
      const lbl = f.key === 'skin_temp_c' ? 'Skin temp (vs base)' : f.label;
      const valTxt = f.value != null
        ? (f.key === 'skin_temp_c' && recRow && recRow.skin_temp_c != null ? `${fmt(recRow.skin_temp_c, 1)} °C (${f.value}°)` : `${f.value}${f.unit === '%' ? '%' : f.unit ? ' ' + f.unit : ''}`)
        : 'No reading';
      return `<div class="factor-row">
        <span>${esc(lbl)}</span>
        ${PS.gauge(share / 100, f.z != null && f.z < -0.5 ? 'c' : 'a', 0, share / 100, false)}
        <span style="text-align:right;color:var(--mut)">${share}%</span>
        <b>${esc(valTxt)}</b>
      </div>`;
    }).join('') : '<p class="calm">No factor breakdown available for this day.</p>'}</div>
  </section>`;

  const askHref = `#/coach?q=${encodeURIComponent(`Explain my recovery of ${val ?? 'today'} on ${dShort(date)} and what I should focus on.`)}`;

  $('#view').innerHTML = `
    <div class="page-title">
      <div class="page-title-left"><h1>Recovery</h1></div>
      ${datePickerHtml('recovery', date, latestDate, obs)}
    </div>
    <div class="page-body">
      <div class="split">
        <div class="stack">${heroHtml}${factorsHtml}</div>
        <div class="stack">${vitalsCardHtml(row, date)}${ctaLink(askHref, 'Ask about recovery')}</div>
      </div>
    </div>`;
  bindDatePicker('recovery', date, latestDate, obs);
  PS.paintAll($('#view'));
}

// ---------------- VIEW 6 & 7: TRENDS & HISTORY (#/trends, #/history) ----------------
function pageTrends(isHistory = false) {
  const rows = windowRows(RANGE);
  const prev = prevWindowRows(RANGE);
  const k = UI.metric;
  const metrics = ['Recovery', 'Sleep', 'Steps'];
  const fields = ['recovery', 'sleep_minutes', 'steps'];
  const cols = ['a', 'b', 'c'];

  const curVals = rows.map((r) => r[fields[k]]).filter((v) => v != null);
  const prevVals = prev.map((r) => r[fields[k]]).filter((v) => v != null);
  const curAvg = mean(curVals);
  const hasGoodPrev = RANGE > 0 && prev.length >= RANGE * 0.7 && prevVals.length >= Math.max(3, RANGE * 0.5);
  const prevAvg = hasGoodPrev ? mean(prevVals) : null;

  const lastRow = rows.at(-1) || {};
  const exploreLinks = [
    ['#/your-nights', 'Your nights', hm(mean(rows.map((r) => r.sleep_minutes)))],
    ['#/training-load', 'Training load', lastRow.acwr != null ? lastRow.acwr.toFixed(2) : '—'],
    ['#/compare', 'Compare metrics', 'By lag'],
  ];

  const avgsHtml = metrics.map((name, j) => {
    const arr = rows.map((r) => r[fields[j]]);
    return `<div class="item">
      <span class="row">${dot(cols[j])}<span>${name}</span></span>
      ${PS.spark(arr.slice(-14), cols[j], '100%', 26)}
      <div class="val">${esc(displayMetric(mean(arr), j))}</div>
    </div>`;
  }).join('');

  const spanText = rows.length ? `${dShort(rows[0].date)} to ${dShort(rows.at(-1).date)}` : 'No data';

  const historyLogHtml = isHistory ? `<section class="card">
    <div class="spread"><h2>Recent days${info('Recent days')}</h2><small>Tap for detail</small></div>
    <div class="history-list" role="region" aria-label="Recent days" tabindex="0">
      <div class="history-columns"><span>Date</span><span>Recovery</span><span>Sleep</span><span>Steps</span></div>
      ${rows.slice(-30).reverse().map((r) => `<a class="history-columns" href="#/today?day=${esc(r.date)}">
        <b>${dShort(r.date)}</b>
        <span>${r.recovery != null ? `${round(r.recovery)} pts` : '—'}</span>
        <span>${hm(r.sleep_minutes)}</span>
        <span>${r.steps != null ? fmt(r.steps) : '—'}</span>
        ${ico('go', 14)}
      </a>`).join('')}
    </div>
  </section>` : '';

  $('#view').innerHTML = `
    <div class="page-title">
      <div class="page-title-left"><h1>${isHistory ? 'History' : 'Trends'}</h1></div>
      ${rangeSegHtml()}
    </div>
    <div class="page-body">
      ${isHistory ? '' : fitnessJump()}
      <div class="split">
        <section class="card">
          <div class="spread">
            <div class="v"><small>${metrics[k]} · Daily average${info('Period trend')}</small><div class="num">${esc(displayMetric(curAvg, k))}</div></div>
            ${prevAvg != null ? stat('Previous', esc(displayMetric(prevAvg, k))) : stat('Coverage', `${curVals.length} of ${rows.length}d`)}
          </div>
          <div class="seg" id="metricSeg">${metrics.map((m, i) => `<button type="button" data-m="${i}" aria-pressed="${k === i}" class="${k === i ? 'sel' : ''}">${m}</button>`).join('')}</div>
          <div class="spread">${outEl('Trend')}<small>${rows.length >= 90 ? 'Monthly mean · tap point for day' : 'Daily · tap point for day'}</small></div>
          ${trendPlotHtml(k, rows, 280, 'Trend', { onClickDate: (d) => { location.hash = `#/today?day=${d}`; } })}
          ${rows.length >= 90 ? `<div class="legend">${key('faint', 'Daily readings')}${key(cols[k], 'Calendar months')}</div>` : ''}
        </section>
        <div class="stack">
          ${isHistory ? historyLogHtml : `<section class="card">
            <div class="spread"><h2>Explore</h2><small>${esc(spanText)}</small></div>
            <div class="items">${exploreLinks.map(([href, label, q]) => `<a class="item" href="${href}"><b>${esc(label)}</b><span class="row"><b>${esc(q)}</b>${ico('go', 14)}</span></a>`).join('')}</div>
          </section>`}
          <section class="card">
            <h2>Period averages${info('Period averages')}</h2>
            <div class="items period-averages">${avgsHtml}</div>
          </section>
          ${ctaLink(isHistory ? '#/trends' : '#/history', isHistory ? 'Back to trends' : 'Open history')}
        </div>
      </div>
    </div>`;

  bindRangeSeg();
  $('#metricSeg').onclick = (e) => {
    const b = e.target.closest('[data-m]');
    if (!b) return;
    UI.metric = +b.dataset.m;
    PS.resetCursors();
    render({ keepScroll: true, motion: false });
  };
  PS.paintAll($('#view'));
}

// ---------------- VIEW 8: YOUR NIGHTS (#/your-nights) ----------------
function pageYourNights() {
  const n = UI.nightsSpan;
  const rows = (D.rows || []).slice(-n);
  const index = ensureIndex();
  const [u, v] = index.bedQ;
  const [l, r] = index.wakeQ;

  // Convert bed_clock/wake_clock (minutes from noon, midnight = 720) to offset from midnight
  const toMid = (c) => (c == null ? null : c - 720);
  const nightsData = rows.map((row) => {
    const sObj = sleepSessionFor(row.date);
    const start = toMid(row.bed_clock);
    const end = toMid(row.wake_clock);
    const blocks = [];
    if (sObj && sObj.deep != null && sObj.light != null && sObj.rem != null && row.sleep_minutes > 0) {
      const total = (sObj.deep || 0) + (sObj.light || 0) + (sObj.rem || 0) + (sObj.wake || 0);
      if (total > 0) {
        blocks.push([3, sObj.deep / total], [2, sObj.light / total], [1, sObj.rem / total], [0, (sObj.wake || 0) / total]);
      }
    }
    return { date: row.date, start, end, asleep: row.sleep_minutes, nap: row.nap_minutes || 0, blocks };
  });

  let minStart = -180;
  let maxEnd = 720;
  for (let i = 0; i < nightsData.length; i++) {
    const x = nightsData[i];
    if (x.start != null && x.end != null) {
      if (x.start < minStart) minStart = x.start;
      if (x.end > maxEnd) maxEnd = x.end;
    }
  }
  const minT = Math.floor(minStart / 60) * 60;
  const maxT = Math.ceil(maxEnd / 60) * 60;
  const spanT = Math.max(480, maxT - minT);
  const stc = ['c', 'a', 'sky', 'b'];

  const drawCapsule = (c, rect, x, y0, ch, d, blocks) => {
    rect(x - d / 2, y0, d, ch, 'sky', d / 2);
    if (blocks.length) {
      c.save();
      c.beginPath();
      if (c.roundRect) c.roundRect(x - d / 2, y0, d, ch, d / 2);
      else c.rect(x - d / 2, y0, d, ch);
      c.clip();
      let offsetY = 0;
      for (const [st, frac] of blocks) {
        const bh = ch * frac;
        rect(x - d / 2, y0 + offsetY, d, bh + 0.5, stc[st]);
        offsetY += bh;
      }
      c.restore();
    }
  };

  const capsuleChart = nightsData.length ? PS.plot('Nights', 332, {
    base({ c, w, h, ln, rect, tx, bounds }) {
      const top = 16;
      const b = h - 72;
      const X = (j) => 44 + (w - 48) * (j + 0.5) / Math.max(1, nightsData.length);
      const Y = (t) => top + (b - top) * clamp((t - minT) / spanT, 0, 1);
      const d = Math.min(28, Math.max(8, (w - 48) / Math.max(1, nightsData.length) * 0.6));
      bounds(X(0), X(Math.max(0, nightsData.length - 1)));

      const tickLabels = { [-180]: '9pm', 0: '12am', 180: '3am', 360: '6am', 540: '9am', 720: '12pm' };
      for (const t of [-180, 0, 180, 360, 540, 720]) {
        if (t < minT || t > maxT) continue;
        tx(tickLabels[t], 0, Y(t));
        ln([[42, Y(t)], [w, Y(t)]], 'hair', 1, [3, 4]);
      }
      if (u != null && v != null) rect(42, Y(toMid(u)), w - 42, Math.max(4, Y(toMid(v)) - Y(toMid(u))), 'sleep', 3);
      if (l != null && r != null) rect(42, Y(toMid(l)), w - 42, Math.max(4, Y(toMid(r)) - Y(toMid(l))), 'sleep', 3);
      tx('Naps', 0, b + 32);
      ln([[42, b + 32], [w, b + 32]], 'hair');

      ln(nightsData.map((a, j) => (a.start != null ? [X(j), Y(a.start)] : null)), 'mut', 1.3);
      ln(nightsData.map((a, j) => (a.end != null ? [X(j), Y(a.end)] : null)), 'mut', 1.3);

      nightsData.forEach((a, j) => {
        const x = X(j);
        if (a.start != null && a.end != null) {
          const y0 = Y(a.start);
          const ch = Math.max(12, Y(a.end) - y0);
          drawCapsule(c, rect, x, y0, ch, d, a.blocks);
        }
        if (a.nap > 0) rect(x - d / 2, b + 32 - clamp(a.nap * 0.22, 4, 14), d, clamp(a.nap * 0.44, 8, 26), 'a', 5);
        if (nightsData.length <= 16 || j % 3 === 0 || j === nightsData.length - 1) {
          tx(String(dd(a.date).getUTCDate()), x, h - 8, 'center', 'mut');
        }
      });
      return { X, Y, d, h };
    },
    overlay({ c, rect, tx, read }, i, st) {
      const idx = clamp(i, 0, nightsData.length - 1);
      const cur = nightsData[idx];
      read(cur.start != null
        ? `${dShort(cur.date)} · ${clock12(cur.start)} to ${clock12(cur.end)} · ${hm(cur.asleep)}${cur.nap ? ` · +${cur.nap}m nap` : ''}`
        : `${dShort(cur.date)} · No sleep tracked${cur.nap ? ` · +${cur.nap}m nap` : ''}`);
      const x = st.X(idx);
      if (cur.start != null && cur.end != null) {
        const y0 = st.Y(cur.start);
        const ch = Math.max(12, st.Y(cur.end) - y0);
        rect(x - st.d / 2 - 3, y0 - 3, st.d + 6, ch + 6, 'ink', st.d / 2 + 3);
        drawCapsule(c, rect, x, y0, ch, st.d, cur.blocks);
      }
      if (nightsData.length <= 16 || idx % 3 === 0 || idx === nightsData.length - 1) {
        tx(String(dd(cur.date).getUTCDate()), x, st.h - 8, 'center', 'ink');
      }
    },
  }, {
    max: Math.max(0, nightsData.length - 1),
    initial: Math.max(0, nightsData.length - 1),
    label: 'Your nights sleep capsules',
    onClick: (i) => { const target = nightsData[clamp(i, 0, nightsData.length - 1)]; if (target) location.hash = `#/sleep?day=${target.date}`; },
  }) : '<div class="empty-state">No sleep nights recorded yet.</div>';

  const avgAsleep = mean(nightsData.map((x) => x.asleep));
  const napSum = sum(nightsData.map((x) => x.nap));
  const napDays = nightsData.filter((x) => x.nap > 0).length;

  $('#view').innerHTML = `
    <div class="page-title">
      <div class="page-title-left"><h1>Your nights</h1></div>
      <div class="seg" id="nightSeg">${[7, 14, 30].map((s) => `<button type="button" data-ns="${s}" aria-pressed="${n === s}" class="${n === s ? 'sel' : ''}">${s} nights</button>`).join('')}</div>
    </div>
    <div class="page-body">
      <div class="split">
        <section class="card">
          <div class="spread wrap"><h2>Sleep schedule${info('Sleep schedule')}</h2><small>Bedtime, wake time & naps · tap capsule for detail</small></div>
          ${outEl('Nights')}
          ${capsuleChart}
          <div class="legend">${key('b', 'Deep')}${key('sky', 'Light')}${key('a', 'REM')}${key('c', 'Awake')}</div>
        </section>
        <div class="stack">
          <section class="card tight">
            <div class="spread"><h2>Usual window${info('Usual window')}</h2><small>Middle 50%</small></div>
            <div class="spread wrap">
              ${stat('Bedtime', u != null && v != null ? `${clockFromNoon(u)} to ${clockFromNoon(v)}` : '—')}
              ${stat('Wake', l != null && r != null ? `${clockFromNoon(l)} to ${clockFromNoon(r)}` : '—')}
            </div>
          </section>
          <section class="card">
            <h2>This period</h2>
            <div class="items">
              <div class="item"><b>Average asleep</b><b>${hm(avgAsleep)}</b></div>
              <div class="item"><b>Nap credits</b><b>${fmt(napSum)} min</b></div>
              <div class="item"><b>Days with naps</b><b>${napDays} of ${nightsData.length}</b></div>
            </div>
            ${ctaLink('#/planner', 'Plan tonight')}
          </section>
        </div>
      </div>
    </div>`;

  $('#nightSeg').onclick = (e) => {
    const b = e.target.closest('[data-ns]');
    if (!b) return;
    UI.nightsSpan = +b.dataset.ns;
    PS.resetCursors();
    render({ keepScroll: true, motion: false });
  };
  PS.paintAll($('#view'));
}

// ---------------- VIEW 9: PLANNER (#/planner) ----------------
function pagePlanner() {
  const sp = D.sleepPlanner || { baseNeedMin: D.settings.sleepGoalMinutes || 450, debtMin: 0, strainExtraMin: 0, tonightNeedMin: D.settings.sleepGoalMinutes || 450, expectedWake: '07:00', efficiencyPct: 90 };
  const wakeVal = UI.wakeOverride || sp.expectedWake || '07:00';
  const targets = computeBedTargets(wakeVal, sp.tonightNeedMin, sp.efficiencyPct);
  const chosen = targets[UI.planIdx] || targets[0];
  const wakeMin = parseHHMM(wakeVal) ?? 420;
  const last14 = (D.rows || []).slice(-14);
  const debtArr = last14.map((r) => r.sleep_debt || 0);
  const debtMax = Math.max(80, Math.ceil(Math.max(10, ...debtArr) / 20) * 20);
  const yestNap = (D.rows && D.rows.at(-1) && D.rows.at(-1).nap_minutes) || 0;

  // Extend the ruler for unusually long plans.
  const windowRuler = PS.plot('Sleep window', 100, ({ w, h, rect, tx, hatch, c, ln }) => {
    const span = Math.max(660, Math.ceil((chosen.inBedMin + 60) / 60) * 60);
    const X = (m) => clamp(m / span, 0, 1) * w;
    rect(0, 0, w, h - 26, 'tone', 8);
    const x0 = X(Math.max(0, span - chosen.inBedMin));
    c.save();
    c.beginPath();
    if (c.roundRect) c.roundRect(x0, 0, w - x0, h - 26, 8);
    else c.rect(x0, 0, w - x0, h - 26);
    c.clip();
    hatch(x0, 0, w - x0, h - 26, 'b', 8);
    for (let t = 0; t <= span; t += 30) ln([[X(t), 0], [X(t), t % 60 ? 6 : 13]], 'b', 2);
    c.restore();
    [0, Math.round(span / 180) * 60, span - Math.round(span / 180) * 60, span].forEach((m, i) => {
      tx(clock12(wakeMin - span + m), X(m), h - 9, i === 0 ? 'left' : i === 3 ? 'right' : 'center');
    });
  }, { label: 'Planned sleep window' });

  $('#view').innerHTML = `
    <div class="page-title">
      <div class="page-title-left"><h1>Planner</h1></div>
      <div class="wake-ctl" id="wakeHost">
        <small>Wake</small>
        <input id="plannerWake" type="text" value="${esc(wakeVal)}" aria-label="Target wake time" readonly>
        <button type="button" class="dp-btn" id="plannerWakeBtn" aria-expanded="false" aria-haspopup="dialog" aria-label="Choose wake time">${ico('go', 14)}</button>
        ${UI.wakeOverride ? '<button type="button" class="txt" id="plannerReset">Reset</button>' : ''}
      </div>
    </div>
    <div class="page-body">
      <div class="split">
        <div class="stack">
          <section class="card">
            <div class="spread"><h2>Tonight${info("Tonight's plan")}</h2><small>${clock12(wakeMin)} wake time</small></div>
            <div class="seg" id="planSeg">${['100%', '85%', '70%'].map((l, i) => `<button type="button" data-pi="${i}" aria-pressed="${UI.planIdx === i}" class="${UI.planIdx === i ? 'sel' : ''}">${l}</button>`).join('')}</div>
            <div class="spread">
              <div class="v"><small>Bedtime</small><div class="num">${esc(chosen.bedtime12)}</div></div>
              ${stat('In bed', hm(chosen.inBedMin))}
            </div>
            ${windowRuler}
            <div class="spread"><small>${round(sp.efficiencyPct || 90)}% efficiency</small><div class="val">${hm(chosen.asleepMin)} asleep</div></div>
          </section>
          <section class="card">
            <h2>Estimated need${info('Estimated need')}</h2>
            <div class="items">
              <div class="item"><b>Base need</b><b>${hm(sp.baseNeedMin)}</b></div>
              <div class="item"><b>Sleep debt contribution</b><b>+${round(sp.tonightNeedMin - sp.baseNeedMin - (sp.strainExtraMin || 0))} min</b></div>
              <div class="item"><b>Strain</b><b>+${round(sp.strainExtraMin || 0)} min</b></div>
            </div>
          </section>
        </div>
        <div class="stack">
          <section class="card">
            <div class="spread"><h2>14-night debt${info('14-night debt')}</h2>${outEl('Debt')}</div>
            ${PS.bars(debtArr, 'Debt', 'b', 200, debtMax, (i) => `${dShort(last14[i].date)} · ${round(debtArr[i])}m`, [dShort(last14[0]?.date), dShort(last14[Math.floor(last14.length / 2)]?.date), dShort(last14.at(-1)?.date)])}
            ${yestNap ? `<div class="spread"><small>Latest nap</small>${ink('a', `${yestNap} min credited`)}</div>` : ''}
            <div class="line"></div>
            <div class="spread"><h2>Tonight’s need</h2><div class="val">${hm(sp.tonightNeedMin)}</div></div>
            <small>${hm(sp.baseNeedMin)} base · ${hm(sp.debtMin)} debt balance</small>
          </section>
          ${ctaLink('#/sleep', 'View last night')}
        </div>
      </div>
    </div>`;

  $('#planSeg').onclick = (e) => {
    const b = e.target.closest('[data-pi]');
    if (!b) return;
    UI.planIdx = +b.dataset.pi;
    render({ keepScroll: true, motion: false });
  };
  const rst = $('#plannerReset');
  if (rst) rst.onclick = () => { UI.wakeOverride = null; render({ keepScroll: true, motion: false }); };
  mountTimePopover($('#wakeHost'), $('#plannerWakeBtn'), $('#plannerWake'), {
    onPick: (t) => { UI.wakeOverride = t; render({ keepScroll: true, motion: false }); },
  });
  PS.paintAll($('#view'));
}

// ---------------- VIEW 10: TRAINING LOAD (#/training-load) ----------------
function pageTrainingLoad() {
  const rows = windowRows(RANGE);
  const last = rows.at(-1) || {};
  const acwr = last.acwr;
  const stTarget = last.strain_target || { low: 10, high: 14 };
  const scaleHtml = PS.plot('Load ratio', 54, ({ w, rect, tx, ln }) => {
    rect(0, 9, w, 12, 'tone', 6);
    rect(w * 0.4, 9, w * 0.25, 12, 'a', 5);
    if (acwr != null) {
      const px = clamp(acwr / 2, 0.02, 0.98) * w;
      ln([[px, 3], [px, 27]], 'ink', 3);
    }
    [0, 0.8, 1.3, 2].forEach((n) => tx(n, w * n / 2, 41, n === 0 ? 'left' : n === 2 ? 'right' : 'center'));
  }, { label: 'Acute to chronic workload ratio' });

  $('#view').innerHTML = `
    <div class="page-title">
      <div class="page-title-left"><h1>Training load</h1></div>
      ${rangeSegHtml()}
    </div>
    <div class="page-body">
      <div class="split">
        <section class="card">
          <div class="spread wrap"><h2>Recovery and strain${info('Recovery and strain')}</h2>${outEl('Load')}</div>
          <div class="legend">${key('c', 'Strain · 0 to 21')}${key('a', 'Recovery · Points')}</div>
          ${trendPlotHtml(0, rows, 280, 'Load', { dual: true, onClickDate: (d) => { location.hash = `#/today?day=${d}`; } })}
        </section>
        <div class="stack">
          <section class="card">
            <div class="spread"><h2>Training load${info('Training load')}</h2><small>7 vs 28 days</small></div>
            <div class="spread">
              <div class="num">${acwr != null ? acwr.toFixed(2) : '—'}</div>
              ${stat('Strain goal', `${stTarget.low} to ${stTarget.high}`)}
            </div>
            ${scaleHtml}
            <div class="spread">
              ${stat('Avg recovery', esc(displayMetric(mean(rows.map((r) => r.recovery)), 0)))}
              ${stat('Avg strain', esc(displayMetric(mean(rows.map((r) => r.strain)), 3)))}
            </div>
          </section>
          ${ctaLink('#/compare', 'Compare metrics')}
        </div>
      </div>
    </div>`;
  bindRangeSeg();
  PS.paintAll($('#view'));
}

// ---------------- VIEW 11: COMPARE METRICS (#/compare) ----------------
function pageCompare() {
  const rows = windowRows(RANGE);
  const metricIdx = [1, 3, 2][UI.compareMetric]; // 1 Sleep, 3 Strain, 2 Steps
  const field = ['sleep_minutes', 'strain', 'steps'][UI.compareMetric];
  const label = ['Sleep', 'Strain', 'Steps'][UI.compareMetric];
  const col = ['b', 'c', 'c'][UI.compareMetric];
  const lag = UI.compareLag;

  const pairs = [];
  for (let i = lag; i < rows.length; i++) {
    const x = rows[i - lag][field];
    const y = rows[i].recovery;
    if (x != null && y != null) pairs.push({ xDate: rows[i - lag].date, date: rows[i].date, x, y });
  }
  const m = pairs.length;
  let rVal = null;
  let slope = 0;
  let mx = 0;
  let my = 0;
  if (m >= 4) {
    mx = mean(pairs.map((p) => p.x));
    my = mean(pairs.map((p) => p.y));
    const xx = sum(pairs.map((p) => (p.x - mx) ** 2));
    const yy = sum(pairs.map((p) => (p.y - my) ** 2));
    const cov = sum(pairs.map((p) => (p.x - mx) * (p.y - my)));
    if (xx > 0 && yy > 0) { rVal = cov / Math.sqrt(xx * yy); slope = cov / xx; }
  }

  let lo = Infinity;
  let hi = -Infinity;
  for (let j = 0; j < m; j++) {
    const xv = pairs[j].x;
    if (xv < lo) lo = xv;
    if (xv > hi) hi = xv;
  }
  const span = (hi - lo) || 1;
  const dotR = m > 60 ? 2.8 : 4.2;

  const scatterHtml = m >= 3 ? PS.plot('Pairs', 250, {
    base({ w, h, ln, circles, tx, bounds }) {
      const l = 34;
      const b = h - 26;
      const xScale = (w - l - 20) / span;
      const yScale = (b - 10) / 100;
      const X = (x) => l + 8 + (x - lo) * xScale;
      const Y = (y) => b - clamp(y, 0, 100) * yScale;
      const xsArr = new Float32Array(m);
      const ysArr = new Float32Array(m);
      for (let j = 0; j < m; j++) {
        xsArr[j] = X(pairs[j].x);
        ysArr[j] = Y(pairs[j].y);
      }

      // Build lightweight 16x12 spatial grid once for O(1) nearest-dot hit-testing on scrub
      const GX = 16;
      const GY = 12;
      const cells = Array.from({ length: GX * GY }, () => []);
      const invW = GX / Math.max(1, w);
      const invH = GY / Math.max(1, h);
      for (let j = 0; j < m; j++) {
        const cx = clamp(Math.floor(xsArr[j] * invW), 0, GX - 1);
        const cy = clamp(Math.floor(ysArr[j] * invH), 0, GY - 1);
        cells[cy * GX + cx].push(j);
      }

      const cellW = Math.max(1, w) / GX;
      const cellH = Math.max(1, h) / GY;
      const minCell = Math.min(cellW, cellH);

      bounds(l, w, (px, py) => {
        const cx0 = clamp(Math.floor(px * invW), 0, GX - 1);
        const cy0 = clamp(Math.floor(py * invH), 0, GY - 1);
        let best = 0;
        let bestD = Infinity;
        for (let rad = 0; rad <= 3; rad++) {
          const xMin = Math.max(0, cx0 - rad);
          const xMax = Math.min(GX - 1, cx0 + rad);
          const yMin = Math.max(0, cy0 - rad);
          const yMax = Math.min(GY - 1, cy0 + rad);
          for (let cy = yMin; cy <= yMax; cy++) {
            for (let cx = xMin; cx <= xMax; cx++) {
              if (rad > 0 && cx > xMin && cx < xMax && cy > yMin && cy < yMax) continue;
              const bucket = cells[cy * GX + cx];
              for (let k = 0; k < bucket.length; k++) {
                const j = bucket[k];
                const dx = xsArr[j] - px;
                const dy = ysArr[j] - py;
                const d = dx * dx + dy * dy;
                if (d < bestD) { bestD = d; best = j; }
              }
            }
          }
          // Guaranteed exact once closest point is strictly within the searched ring radius
          if (bestD <= (rad * minCell) * (rad * minCell)) return best;
        }
        for (let j = 0; j < m; j++) {
          const dx = xsArr[j] - px;
          const dy = ysArr[j] - py;
          const d = dx * dx + dy * dy;
          if (d < bestD) { bestD = d; best = j; }
        }
        return best;
      });

      for (const v of [0, 50, 100]) { ln([[l, Y(v)], [w, Y(v)]], 'hair', 1, [2, 4]); tx(v, 0, Y(v)); }
      tx(displayMetric(lo, metricIdx), l, h - 9, 'left');
      tx(displayMetric(hi, metricIdx), w, h - 9, 'right');
      if (m >= 14 && rVal != null) {
        ln([[X(lo), Y(clamp(my + (lo - mx) * slope, 0, 100))], [X(hi), Y(clamp(my + (hi - mx) * slope, 0, 100))]], 'a', 2);
      }
      circles(xsArr, ysArr, dotR, col);
      return { xsArr, ysArr };
    },
    overlay({ circle, read }, i, st) {
      const idx = clamp(i, 0, m - 1);
      read(`${dShort(pairs[idx].xDate)} · ${displayMetric(pairs[idx].x, metricIdx)} → ${dShort(pairs[idx].date)} · ${round(pairs[idx].y)} pts`);
      circle(st.xsArr[idx], st.ysArr[idx], 7, 'ink');
      circle(st.xsArr[idx], st.ysArr[idx], 4, 'card');
    },
  }, { max: m - 1, initial: m - 1, label: 'Metric comparison scatter', linkIds: ['Paired'], onClick: (i) => { const p = pairs[clamp(i, 0, m - 1)]; if (p) location.hash = `#/today?day=${p.date}`; } })
    : `<div class="empty-state" style="padding:36px 0">${m} paired days — need at least 3 to plot.</div>`;

  $('#view').innerHTML = `
    <div class="page-title">
      <div class="page-title-left"><h1>Compare</h1></div>
      ${rangeSegHtml()}
    </div>
    <div class="page-body">
      <div class="split">
        <section class="card">
          <div class="spread wrap"><h2>Recovery vs ${label.toLowerCase()}${info("Lag correlation")}</h2><div class="val">${m >= 14 && rVal != null ? `r ${rVal.toFixed(2).replace('-', '−')}` : `${m}/14 pairs`}</div></div>
          <div class="row wrap">
            <div class="seg" id="cmpMetric">${['Sleep', 'Strain', 'Steps'].map((l, i) => `<button type="button" data-cm="${i}" class="${UI.compareMetric === i ? 'sel' : ''}">${l}</button>`).join('')}</div>
            <div class="seg" id="cmpLag">${['Same day', 'Next day', '2 days later'].map((l, i) => `<button type="button" data-cl="${i}" class="${UI.compareLag === i ? 'sel' : ''}">${l}</button>`).join('')}</div>
          </div>
          ${outEl('Pairs')}
          ${scatterHtml}
          <small>${m} paired days · Association only, not proof of cause</small>
        </section>
        <div class="stack">
          <section class="card">
            <div class="spread wrap"><h2>Timeline${info('Timeline')}</h2>${outEl('Paired')}</div>
            <div class="legend">${key(col, label)}${key('a', 'Recovery')}</div>
            ${trendPlotHtml(metricIdx, rows, 230, 'Paired', { dual: true, lagged: pairs, linkIds: ['Pairs'] })}
          </section>
          ${ctaLink('#/trends', 'Back to trends')}
        </div>
      </div>
    </div>`;

  bindRangeSeg();
  $('#cmpMetric').onclick = (e) => { const b = e.target.closest('[data-cm]'); if (b) { UI.compareMetric = +b.dataset.cm; PS.resetCursors(); render({ keepScroll: true, motion: false }); } };
  $('#cmpLag').onclick = (e) => { const b = e.target.closest('[data-cl]'); if (b) { UI.compareLag = +b.dataset.cl; PS.resetCursors(); render({ keepScroll: true, motion: false }); } };
  PS.paintAll($('#view'));
}

// ---------------- VIEW 12: FITNESS AGE (#/fitness-age) ----------------
function ageDelta(fa) {
  if (fa?.deltaYears == null) return '';
  const d = fa.deltaYears;
  return `<span class="age-delta" style="--accent:var(--${d > 0 ? 'c' : d < 0 ? 'a' : 'b'})">${d > 0 ? '+' : d < 0 ? '−' : ''}${Math.abs(d).toFixed(1)}y</span>`;
}

function ageSpectrum(fa, mini = false) {
  const d = fa?.deltaYears;
  const span = Math.max(6, Math.ceil(Math.abs(d || 0)));
  const color = d > 0 ? 'c' : d < 0 ? 'a' : 'b';
  return PS.plot('age-spectrum', mini ? 40 : 110, ({ w, h, ln, circle, tx, rect, hatch }) => {
    const mid = w / 2;
    const left = 8;
    const y = mini ? 15 : 46;
    const depth = mini ? 9 : 20;
    const x = mid + (d || 0) / span * (mid - left);
    rect(left, y, w - 2 * left, depth, 'tone', 3);
    if (d != null) hatch(Math.min(mid, x), y, Math.abs(x - mid), depth, color, mini ? 4 : 6);
    const divisions = span * (mini || w < 480 ? 2 : 4);
    for (let i = 0; i <= divisions; i++) {
      const xx = left + (w - left * 2) * i / divisions;
      ln([[xx, y - 3], [xx, y - (i % 2 ? 7 : 11)]], 'faint');
    }
    ln([[mid, y - 12], [mid, y + depth + 7]], 'ink', 2);
    if (!mini) {
      tx(`−${span}y younger`, 0, h - 12, 'left', 'a');
      tx('Actual age', mid, h - 12, 'center', 'ink');
      tx(`+${span}y older`, w, h - 12, 'right', 'c');
    }
    if (d == null) return;
    ln([[x, y - 11], [x, y + depth + 5]], color, 2);
    circle(x, y + depth / 2, mini ? 6 : 8, 'card');
    circle(x, y + depth / 2, mini ? 4 : 6, color);
    if (!mini) {
      const text = fa.estimatedAge == null ? 'Estimated difference' : `Estimated age · ${fa.estimatedAge.toFixed(1)}`;
      tx(text, clamp(x, 76, w - 76), 13, 'center', color, 13);
    }
  }, { label: d == null ? 'Age spectrum unavailable' : `Age spectrum, estimated difference ${d} years from actual age` });
}

function fitnessJump(compact = false) {
  const fa = D.fitnessAge;
  const estimate = fa?.estimatedAge;
  const caption = estimate != null ? `${estimate.toFixed(1)} yr` : fa ? 'View estimate' : 'View readings';
  if (compact) return `<a class="item fitness-jump" href="#/fitness-age">
    <b>Fitness age</b><span class="row">${caption}${ageDelta(fa)}${ico('go', 15)}</span>
  </a>`;
  return `<a class="card link fitness-banner" href="#/fitness-age">
    <div class="v">
      <div class="row"><h2>Fitness age</h2>${ageDelta(fa)}</div>
      ${estimate != null ? `<div class="row"><b class="val">${estimate.toFixed(1)} yr</b><small>Actual age ${fa.chronologicalAge}</small></div>`
        : `<small>${fa ? 'Add your age in Sources for an estimate.' : 'More readings needed for an estimate.'}</small>`}
    </div>
    ${ageSpectrum(fa, true)}
    ${fa?.biggestLever ? `<div class="age-focus"><small>Top lever</small> <b>${esc(fa.biggestLever.label)}</b></div>` : ''}
    ${ico('go', 18)}
  </a>`;
}

function impactAxis(max) {
  return `<div class="impact-axis" aria-hidden="true"><div class="spread"><span>−${max}</span><span>0</span><span>+${max}</span></div></div>`;
}

function pageFitnessAge() {
  const fa = D.fitnessAge;
  const actualAge = fa?.chronologicalAge ?? D.settings.age;
  const fl = D.fitnessLevel;
  const isMob = window.innerWidth <= 760;
  const rows30 = (D.rows || []).slice(-30);
  const factors = (fa && Array.isArray(fa.factors)) ? fa.factors : [];

  const maxYears = Math.max(3, ...factors.map((f) => Math.ceil(Math.abs(f.years))));
  const lever = fa?.biggestLever;
  const askHref = '#/coach?q=' + encodeURIComponent('What affects my fitness age estimate and which habit could I focus on?');
  const driverRows = factors.map((f) => {
    const yrs = Number(f.years) || 0;
    const good = yrs <= 0;
    const g = PS.plot(`fa-${f.key}`, 34, ({ w, rect, ln }) => {
      const mid = w * 0.5;
      for (let i = 0; i <= 20; i++) ln([[w * i / 20, 8], [w * i / 20, i % 5 ? 18 : 25]], 'faint');
      const mag = Math.abs(yrs) / maxYears * mid;
      if (yrs < 0) rect(mid - mag, 11, mag, 10, 'a', 3);
      else if (yrs > 0) rect(mid, 11, mag, 10, 'c', 3);
      ln([[mid, 4], [mid, 30]], 'ink', 2);
    }, { width: '100%', label: `${f.label} age impact` });
    const signed = `${yrs > 0 ? '+' : yrs < 0 ? '−' : ''}${Math.abs(yrs).toFixed(1)}`;
    return `<div class="item">
      <div class="v"><b>${esc(f.label)}</b><small>${esc(f.detail || '')}</small></div>
      <div class="grow">${g}</div>
      <b style="color:var(--${good ? 'a' : 'c'})">${signed} yr</b>
    </div>`;
  }).join('');

  const pctNum = fl && fl.percentile != null ? clamp(fl.percentile, 0, 100) : null;
  const ordinal = new Intl.PluralRules('en', { type: 'ordinal' });
  const suffix = { one: 'st', two: 'nd', few: 'rd', other: 'th' }[ordinal.select(round(pctNum))];
  const ruler = PS.plot('VO2 Percentile', isMob ? 64 : 104, ({ w, h, rect, tx, hatch, ln }) => {
    rect(0, 19, w, h - 44, 'tone', 3);
    if (pctNum != null) {
      hatch(0, 19, w * pctNum / 100, h - 44, 'a');
      ln([[w * pctNum / 100, 0], [w * pctNum / 100, h - 24]], 'ink', 2);
    }
    for (let t = 0; t <= 100; t += 2) ln([[w * t / 100, 4], [w * t / 100, t % 10 ? 9 : 16]], 'ink', 1);
    [0, 25, 50, 75, 100].forEach((j) => tx(j, w * j / 100, h - 9, j === 0 ? 'left' : j === 100 ? 'right' : 'center'));
  }, { label: 'VO2 max percentile ruler' });

  $('#view').innerHTML = `
    <div class="page-title">
      <div class="page-title-left"><h1>Fitness age</h1></div>
      <small>30-day heuristic snapshot</small>
    </div>
    <div class="page-body">
      <section class="card" id="ageSpectrum">
        <div class="spread wrap">
          <div class="v">
            <h2>Estimated age${info('Fitness age')}</h2>
            <div class="row">${fa?.estimatedAge != null ? `<span class="num">${fa.estimatedAge.toFixed(1)} yr</span>` : '<small>Unavailable</small>'}${ageDelta(fa)}</div>
          </div>
          ${actualAge ? stat('Actual age', `${fmt(actualAge)} yr`) : goLink('#/sources', 'Add age in Sources')}
        </div>
        ${ageSpectrum(fa)}
        <div class="spread wrap age-lever">
          <div class="v"><b>${lever ? `Top lever · ${esc(lever.label)}` : 'Top lever'}</b>
            <small>${lever ? esc(lever.leverText) : fa ? 'No single driver stands out.' : 'At least three drivers are needed.'}</small>
          </div>
          ${goLink(askHref, 'Ask Coach')}
        </div>
      </section>
      <div class="split">
        <section class="card">
          <div class="spread"><h2>Model drivers${info('Model drivers')}</h2><small>Year impact</small></div>
          <div class="items impact-list">${driverRows ? impactAxis(maxYears) : ''}${driverRows || '<p class="calm">Add more 30-day readings to compute Fitness Age drivers.</p>'}</div>
          <small>75% of the combined change applies to age.</small>
        </section>
        <div class="stack">
          <section class="card">
            <div class="spread"><h2>VO₂ max${info('VO₂ max')}</h2><span>${pctNum != null ? ink('a', `${round(pctNum)}${suffix} percentile · ${esc(fl.category || '')}`) : '<small>No reading</small>'}</span></div>
            ${ruler}
          </section>
          <section class="card">
            <h2>30-day readings</h2>
            <div class="items">
              <div class="item"><b>Resting HR</b><b>${mean(rows30.map((r) => r.resting_hr)) != null ? `${round(mean(rows30.map((r) => r.resting_hr)))} bpm` : '—'}</b></div>
              <div class="item"><b>Sleep</b><b>${hm(mean(rows30.map((r) => r.sleep_minutes)))}</b></div>
              <div class="item"><b>Steps</b><b>${mean(rows30.map((r) => r.steps)) != null ? `${fmt(round(mean(rows30.map((r) => r.steps))))} / day` : '—'}</b></div>
            </div>
          </section>
          ${ctaLink('#/trends', 'Back to trends')}
        </div>
      </div>
    </div>`;
  PS.paintAll($('#view'));
}

// ---------------- VIEW 13 & 14: JOURNAL & PATTERNS (#/journal, #/patterns) ----------------
function normalizeHabits(raw) {
  const out = {};
  if (Array.isArray(raw)) raw.forEach((h) => { out[h] = true; });
  else if (raw && typeof raw === 'object') Object.entries(raw).forEach(([k, v]) => { if (v === true || v === false) out[k] = v; });
  return out;
}

function pageJournal() {
  const { date, latestDate, row, obs } = resolveDateParam();
  const habits = D.habits || [];
  const dayTag = row.tag || {};
  const expectedDataset = D.isSample ? 'sample' : 'real';
  const expectedClearGen = D.status && Number.isFinite(D.status.clearGen) ? D.status.clearGen : 0;
  const expectedAccountKey = D.status && D.status.accountKey ? D.status.accountKey : 'local';
  const tagQueueKey = `${expectedDataset}:${expectedClearGen}:${expectedAccountKey}:${date}`;
  const existingQueue = tagQueues.get(tagQueueKey);
  const localTag = existingQueue && existingQueue.latestTag
    ? { sick: !!existingQueue.latestTag.sick, habits: { ...existingQueue.latestTag.habits } }
    : { sick: !!dayTag.sick, habits: normalizeHabits(dayTag.habits) };

  const count = Object.keys(localTag.habits).length;
  const rows30 = (D.rows || []).slice(-30);
  const progressBar = PS.plot('Habits logged', 13, ({ w, rect }) => {
    const n = Math.max(1, habits.length);
    habits.forEach((h, i) => {
      const v = localTag.habits[h.id];
      const col = v === true ? 'a' : v === false ? 'ink' : 'hair';
      rect(i * w / n, 1, Math.max(4, w / n - 4), 10, col, 3);
    });
  }, { label: 'Habits logged progress' });

  const habitRows = habits.map((h) => {
    const cur = localTag.habits[h.id];
    const idx = cur === true ? 0 : cur === false ? 1 : 2;
    return `<div class="habit-row" data-habit="${esc(h.id)}">
      <b>${esc(h.label)}</b>
      <div class="seg" role="group" aria-label="${esc(h.label)}">
        <button type="button" data-hval="yes" aria-pressed="${idx === 0}" class="${idx === 0 ? 'sel' : ''}">Yes</button>
        <button type="button" data-hval="no" aria-pressed="${idx === 1}" class="${idx === 1 ? 'sel' : ''}">No</button>
        <button type="button" data-hval="unk" aria-pressed="${idx === 2}" class="${idx === 2 ? 'sel' : ''}">Unknown</button>
      </div>
    </div>`;
  }).join('');

  const recentCounts = habits.map((h) => {
    const logged = rows30.filter((r) => {
      const hb = normalizeHabits(r.tag && r.tag.habits);
      return hb[h.id] === true || hb[h.id] === false;
    }).length;
    return { h, logged };
  }).sort((a, b) => b.logged - a.logged).slice(0, 5).map(({ h, logged }) => `<div class="item">
      <span class="habit-label">${esc(h.label)}</span>
      ${PS.gauge(logged / Math.max(1, rows30.length), 'a', 0, logged / Math.max(1, rows30.length), false)}
      <small style="width:74px;text-align:right">${logged} logged</small>
    </div>`).join('');

  $('#view').innerHTML = `
    <div class="page-title">
      <div class="page-title-left"><h1>Journal</h1></div>
      ${datePickerHtml('journal', date, latestDate, obs)}
    </div>
    <div class="page-body">
      <div class="split">
        <section class="card" id="checkinCard" data-checkin-key="${esc(tagQueueKey)}">
          <div class="spread"><h2>Daily check-in${info('Daily check-in')}</h2>${goLink('#/patterns', 'Patterns')}</div>
          <div class="spread"><div class="grow">${progressBar}</div><small id="habitCountTxt">${count} of ${habits.length}</small></div>
          <div class="items" id="habitList">${habitRows}</div>
          <output class="tag-status" id="tagStatus" role="status" aria-live="polite"></output>
        </section>
        <div class="stack">
          <section class="card spread-card">
            <div class="v"><h2>Mark unwell${info('Mark unwell')}</h2><small>Exclude today from baselines</small></div>
            <button type="button" class="stretch-link" id="sickToggle" aria-label="Mark unwell" aria-pressed="${localTag.sick}">
              <span class="toggle-track${localTag.sick ? ' on' : ''}" aria-hidden="true"><span class="toggle-knob"></span></span>
            </button>
          </section>
          <section class="card">
            <h2>Last 30 days</h2>
            <div class="items">${recentCounts}</div>
            <small>Unknown days stay out of comparisons.</small>
          </section>
          ${ctaLink('#/patterns', 'View habit patterns')}
        </div>
      </div>
    </div>`;

  bindDatePicker('journal', date, latestDate, obs);
  PS.paintAll($('#view'));

  // Serialized, dataset-guarded /api/day-tag queue (preserves 100% of Astra's verified isolation)
  const getTagQueue = () => {
    let q = tagQueues.get(tagQueueKey);
    if (!q) {
      q = { timer: null, inFlight: false, dirty: false, cancelled: false, latestTag: null, initialSick: !!dayTag.sick, lastStatus: null };
      tagQueues.set(tagQueueKey, q);
    }
    return q;
  };
  const setTagStatus = (cls, text, canRetry = false) => {
    const st = $('#tagStatus');
    if (st && st.closest('[data-checkin-key]')?.dataset.checkinKey === tagQueueKey) {
      st.className = cls ? `tag-status ${cls}` : 'tag-status';
      if (canRetry) {
        st.innerHTML = `<span>${esc(text)}</span><button type="button" class="tag-retry" id="tagRetryBtn">Retry</button>`;
        const rb = $('#tagRetryBtn', st);
        if (rb) rb.onclick = () => { const q = tagQueues.get(tagQueueKey); if (q) { q.dirty = true; flushTagQueue(q); } };
      } else {
        st.textContent = text;
      }
    }
  };
  if (existingQueue && existingQueue.lastStatus) setTagStatus(existingQueue.lastStatus.cls, existingQueue.lastStatus.text, !!existingQueue.lastStatus.canRetry);

  const flushTagQueue = async (q) => {
    if (q.inFlight || q.cancelled || !q.dirty) return;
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
          const payload = { date, expectedDataset, clearGen: expectedClearGen, accountKey: expectedAccountKey, sick: !!snap.sick, habits: { ...snap.habits } };
          q.lastStatus = { cls: '', text: 'Saving…' };
          setTagStatus('', 'Saving…');
          const r = await api('/api/day-tag', { method: 'POST', body: JSON.stringify(payload) });
          if (r.status === 409) {
            const j = await r.json().catch(() => ({}));
            q.lastStatus = { cls: 'err', text: j.error || 'Dataset changed — reloading…' };
            setTagStatus('err', q.lastStatus.text);
            tagQueues.delete(tagQueueKey);
            await load();
            render({ keepScroll: true, motion: false });
            return;
          }
          if (!r.ok) {
            const j = await r.json().catch(() => ({}));
            throw new Error(j.error || `HTTP ${r.status}`);
          }
          const j = await r.json().catch(() => ({}));
          if (!D || !Array.isArray(D.rows)) {
            await load();
          } else if ((D.isSample ? 'sample' : 'real') === expectedDataset
              && (D.status && D.status.accountKey ? D.status.accountKey : 'local') === expectedAccountKey) {
            patchDayTagLocal(date, j, payload);
          }
          lastSickChanged = payload.sick !== q.initialSick;
          q.initialSick = payload.sick;
        }
        if (q.cancelled) return;
        if (!q.dirty && !q.cancelled) {
          tagQueues.delete(tagQueueKey);
          if (lastSickChanged) render({ keepScroll: true, motion: false });
          else setTagStatus('ok', 'Saved');
        }
      }
    } catch (err) {
      q.dirty = true;
      q.lastStatus = { cls: 'err', text: `Save failed (${err.message || 'network'})`, canRetry: true };
      setTagStatus('err', q.lastStatus.text, true);
    } finally {
      q.inFlight = false;
    }
  };

  const scheduleTagSave = () => {
    const q = getTagQueue();
    q.latestTag = { sick: !!localTag.sick, habits: { ...localTag.habits } };
    q.dirty = true;
    q.lastStatus = { cls: '', text: 'Saving…' };
    setTagStatus('', 'Saving…');
    const cEl = $('#habitCountTxt');
    if (cEl) cEl.textContent = `${Object.keys(localTag.habits).length} of ${habits.length}`;
    if (q.timer) clearTimeout(q.timer);
    q.timer = setTimeout(() => { q.timer = null; flushTagQueue(q); }, 220);
  };

  $('#habitList').onclick = (e) => {
    const b = e.target.closest('[data-hval]');
    if (!b) return;
    const rowEl = b.closest('[data-habit]');
    const id = rowEl.dataset.habit;
    const val = b.dataset.hval;
    if (val === 'yes') localTag.habits[id] = true;
    else if (val === 'no') localTag.habits[id] = false;
    else delete localTag.habits[id];
    $$('[data-hval]', rowEl).forEach((btn) => {
      const on = btn.dataset.hval === val;
      btn.classList.toggle('sel', on);
      btn.setAttribute('aria-pressed', String(on));
    });
    PS.paintAll($('#checkinCard'));
    scheduleTagSave();
  };

  $('#sickToggle').onclick = () => {
    localTag.sick = !localTag.sick;
    const btn = $('#sickToggle');
    btn.setAttribute('aria-pressed', String(localTag.sick));
    $('.toggle-track', btn).classList.toggle('on', localTag.sick);
    scheduleTagSave();
  };
}

function pagePatterns() {
  const impacts = (D && Array.isArray(D.impacts)) ? D.impacts : [];
  const isMob = window.innerWidth <= 760;
  const signed = (x) => (x > 0 ? `+${x.toFixed(1)}` : x < 0 ? `−${Math.abs(x).toFixed(1)}` : '0.0');
  if (UI.patternIdx >= impacts.length) UI.patternIdx = 0;

  // Still-collecting habit counts (last 90d)
  const rows90 = (D.rows || []).slice(-90);
  const shownIds = new Set(impacts.map((x) => x.id));
  const collecting = (D.habits || []).filter((h) => !shownIds.has(h.id)).map((h) => {
    let y = 0; let n = 0;
    rows90.forEach((r) => {
      const hb = normalizeHabits(r.tag && r.tag.habits);
      if (hb[h.id] === true) y++;
      else if (hb[h.id] === false) n++;
    });
    return { label: h.label, y, n };
  });

  const maxSpan = Math.ceil(Math.max(15, ...impacts.flatMap((x) => [Math.abs(x.ciLow || 0), Math.abs(x.ciHigh || 0), Math.abs(x.delta || 0)])));
  const forestRows = impacts.map((imp, i) => {
    const crosses = (imp.ciLow || 0) * (imp.ciHigh || 0) <= 0;
    const col = crosses ? 'mut' : (imp.delta < 0 ? 'c' : 'a');
    const g = PS.plot(`ci-${i}`, isMob ? 42 : 52, ({ w, h, ln, circle }) => {
      const X = (v) => w / 2 + (v / maxSpan) * (w / 2 - 7);
      ln([[w / 2, 0], [w / 2, h]], 'faint');
      ln([[X(imp.ciLow), h / 2], [X(imp.ciHigh), h / 2]], col, 3);
      for (const end of [imp.ciLow, imp.ciHigh]) ln([[X(end), h / 2 - 4], [X(end), h / 2 + 4]], col, 1.5);
      circle(X(imp.delta), h / 2, 7, 'card');
      circle(X(imp.delta), h / 2, 5, col);
    }, { width: '100%', label: `${imp.label} confidence interval` });
    return `<button type="button" class="item" data-pi="${i}">
      <div class="v"><b>${UI.patternIdx === i ? ink('b', esc(imp.label)) : esc(imp.label)}</b><small>${imp.yesN} yes · ${imp.noN} no</small></div>
      <div class="grow">${g}</div>
      <b style="color:var(--${col})">${signed(imp.delta)}</b>
    </button>`;
  }).join('');

  const sel = impacts[UI.patternIdx] || null;
  const detailHtml = sel ? `<section class="card">
    <div class="spread"><h2 class="habit-label">${esc(sel.label)}</h2><div class="val">${signed(sel.delta)} pts</div></div>
    <div class="spread"><small>Bootstrap · 90% CI</small><b>${signed(sel.ciLow)} to ${signed(sel.ciHigh)}</b></div>
    <div class="row">${PS.gauge((sel.yesN + sel.noN) / 90, 'a', 0, (sel.yesN + sel.noN) / 90, false)}<small>${sel.yesN + sel.noN} paired days</small></div>
    <small>${(sel.ciLow || 0) * (sel.ciHigh || 0) <= 0 ? 'Interval crosses zero. Direction unclear.' : 'Association only. Other factors may contribute.'}</small>
  </section>` : '<section class="card"><h2>Not enough data yet</h2><p class="calm">Log at least 4 Yes and 4 No days for a habit to compute next-day recovery associations.</p></section>';

  $('#view').innerHTML = `
    <div class="page-title">
      <div class="page-title-left"><h1>Patterns</h1></div>
      <small>Trailing 90 days</small>
    </div>
    <div class="page-body">
      <div class="split">
        <section class="card">
          <div class="spread"><h2>Next-day recovery${info('Next-day recovery')}</h2><small>90% interval · Points</small></div>
          <div class="items impact-list" id="forestList">${forestRows ? impactAxis(maxSpan) : ''}${forestRows || '<p class="calm">No behaviors have reached 4 Yes and 4 No days yet.</p>'}</div>
        </section>
        <div class="stack">
          ${detailHtml}
          <section class="card">
            <h2>Still collecting</h2>
            <div class="items collecting">${collecting.map((c) => `<div class="item"><b>${esc(c.label)}</b><small>${c.y}/4 Yes · ${c.n}/4 No</small></div>`).join('') || '<p class="calm">All tracked habits have enough samples.</p>'}</div>
            <small>At least 4 Yes and 4 No entries required.</small>
          </section>
          ${ctaLink('#/journal', 'Daily check-in')}
        </div>
      </div>
    </div>`;

  const fl = $('#forestList');
  if (fl) fl.onclick = (e) => {
    const b = e.target.closest('[data-pi]');
    if (!b) return;
    UI.patternIdx = +b.dataset.pi;
    render({ keepScroll: true, motion: false });
  };
  PS.paintAll($('#view'));
}

// ---------------- VIEW 15: COACH (#/coach) ----------------
function inferEvidenceMetric(text) {
  const s = String(text || '');
  if (/sleep|bed|nap|rested|debt/i.test(s)) return 1;
  if (/step|walk|strain|workout|active|move/i.test(s)) return 2;
  if (/hrv|heart/i.test(s)) return 4;
  return 0;
}

function pageCoach() {
  const cs = D.coach || {};
  const prefillQ = new URLSearchParams(location.hash.split('?')[1] || '').get('q');
  const pathLabel = cs.path === 'oauth' ? 'SuperGrok' : (cs.path === 'apikey' ? (cs.provider || 'API key') : null);
  const lastRow = observedRows().at(-1) || {};
  const sugg = [
    'Why did my recovery change recently?',
    'When should I go to bed tonight?',
    'How active was my week compared to before?',
  ];
  const lastUserMsg = [...chat].reverse().find((m) => m.role === 'user');
  const evIdx = UI.coachEvidenceMetric != null ? UI.coachEvidenceMetric : inferEvidenceMetric(lastUserMsg ? lastUserMsg.content : '');
  const evTitles = ['Recovery over 7 days', 'Sleep over 7 nights', 'Steps over 7 days', 'Strain over 7 days', 'HRV over 7 days'];
  const evDest = ['#/recovery', '#/sleep', '#/movement', '#/training-load', '#/recovery'][evIdx];
  const rows7 = (D.rows || []).slice(-7);

  $('#view').innerHTML = `
    <div class="page-title">
      <div class="page-title-left"><h1>Coach${info('Coach grounding and privacy')}</h1><small>Wellness guidance only · not medical advice</small></div>
      <div class="row wrap">
        ${cs.configured && pathLabel ? `<span class="pill real"><i></i>${esc(pathLabel)}</span>` : ''}
        <button type="button" class="btn ghost compact" id="ctxBtn" aria-expanded="false" aria-controls="ctx">What Coach sees</button>
        ${cs.configured ? '<button type="button" class="btn ghost compact" id="coachConnBtn">Connection</button>' : ''}
        ${cs.configured ? '<button type="button" class="btn ghost compact" id="clearChat">New chat</button>' : ''}
      </div>
    </div>
    <pre class="report" id="ctx" hidden style="margin:0 0 16px"></pre>
    <div id="coachSetup" ${cs.configured ? 'hidden' : ''}></div>
    <div class="page-body" id="coachChat"${cs.configured ? '' : ' hidden'}>
      <div class="split">
        <div class="stack">
          <section class="card">
            <div class="msgs" id="msgs" aria-live="polite"></div>
            <div class="line"></div>
            <button type="button" class="spread" id="evToggle" aria-expanded="${UI.coachExpanded}">
              <b>${evTitles[evIdx]}</b>
              <small>${UI.coachExpanded ? 'Hide' : 'Show'}</small>
            </button>
            <div id="evPane"${UI.coachExpanded ? '' : ' hidden'}>
              ${trendPlotHtml(evIdx, rows7, 175, 'Evidence')}
              <div class="spread" style="margin-top:8px">${outEl('Evidence')}${goLink(evDest, 'View source')}</div>
            </div>
          </section>
          <form class="composer" id="composer">
            <label for="q" style="position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)">Ask Coach</label>
            <textarea id="q" rows="1" enterkeyhint="send" placeholder="Ask about your day, sleep, or trends…"></textarea>
            <button type="submit" class="disc" id="sendBtn" aria-label="Send">${ico('up', 19)}</button>
          </form>
        </div>
        <div class="stack">
          <section class="card">
            <h2>Ask about today</h2>
            <div class="items" id="chips">${sugg.map((q) => `<button type="button" class="item chip"><b>${esc(q)}</b>${ico('go', 14)}</button>`).join('')}</div>
          </section>
          <section class="card">
            <h2>Available readings</h2>
            <div class="items">
              <a class="item" href="#/recovery"><b>Recovery</b><span class="row"><b>${lastRow.recovery != null ? `${round(lastRow.recovery)} ${lastRow.recovery_src === 'readiness' ? '' : 'est.'}` : '—'}</b>${ico('go', 14)}</span></a>
              <a class="item" href="#/sleep"><b>Sleep</b><span class="row"><b>${hm(lastRow.sleep_minutes)}</b>${ico('go', 14)}</span></a>
              <a class="item" href="#/movement"><b>Strain</b><span class="row"><b>${lastRow.strain != null ? `${lastRow.strain.toFixed(1)} est.` : '—'}</b>${ico('go', 14)}</span></a>
            </div>
            <small>${D.isSample ? 'Sample dataset · isolated from your real chat history' : 'Grounded in your local health records'}</small>
          </section>
        </div>
      </div>
    </div>`;

  const box = $('#msgs');
  const setupEl = $('#coachSetup');
  let pollTimer = null;
  let pollInFlight = false;
  let pollStopped = true;
  let pollAbort = null;
  let onVisChange = null;
  const stopPoll = () => {
    pollStopped = true;
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    if (pollAbort) { try { pollAbort.abort(); } catch {} pollAbort = null; }
    if (onVisChange) { document.removeEventListener('visibilitychange', onVisChange); onVisChange = null; }
  };
  onViewCleanup(stopPoll);

  const paintChat = () => {
    if (!box) return;
    if (!cs.configured && !chat.length) { box.innerHTML = ''; return; }
    const welcome = chat.length ? '' : `<div class="msg assistant md">${mdHtml(`Hi${D.settings.displayName && D.settings.displayName !== 'there' ? ' ' + D.settings.displayName : ''}. I can see ${D.isSample ? '**sample** data' : 'your data'} from ${dShort(D.range[0])} to ${dShort(D.range[1])}. Ask about sleep, recovery, or habits.`)}</div>`;
    box.innerHTML = welcome + chat.map((m) => (m.role === 'assistant' ? `<div class="msg assistant md">${mdHtml(m.content)}</div>` : `<div class="msg ${m.role}">${esc(m.content)}</div>`)).join('');
    saveChatStore();
  };

  async function refreshCoach() {
    const j = await (await api('/api/coach/auth')).json();
    D.coach = j.coach; Object.assign(cs, j.coach);
    return j.coach;
  }

  function renderSetup() {
    const oa = cs.oauth || {};
    const ak = cs.apikey || {};
    const oauthCard = oa.connected
      ? `<div class="conn-card is-on"><div class="conn-head"><h3>SuperGrok</h3><span class="pill real"><i></i>Connected</span></div><p class="note">Tokens stay on this server.</p><div class="row">${cs.path === 'oauth' ? '<small>Active path</small>' : '<button type="button" class="btn ghost compact" id="preferOAuth">Use SuperGrok</button>'}<button type="button" class="btn danger compact" id="oauthDisconnect">Disconnect</button></div></div>`
      : `<div class="conn-card"><div class="conn-head"><h3>Connect SuperGrok</h3><span class="pill">Subscription</span></div><p class="note">Sign in with your SuperGrok or X Premium+ account.</p><div class="row"><button type="button" class="btn compact" id="oauthStart">Connect SuperGrok</button></div><div id="oauthFlow"></div></div>`;
    const keyCard = ak.configured
      ? `<div class="conn-card ${cs.path === 'apikey' ? 'is-on' : ''}"><div class="conn-head"><h3>API key</h3><span class="pill real"><i></i>Saved</span></div><p class="note">${esc((ak.provider || 'key').toUpperCase())}: <code>${esc(ak.masked || '••••')}</code></p><div class="row">${cs.path === 'apikey' ? '<small>Active path</small>' : '<button type="button" class="btn ghost compact" id="preferKey">Use API key</button>'}<button type="button" class="btn ghost compact" id="keyChange">Change</button><button type="button" class="btn danger compact" id="keyClear">Remove</button></div><form id="keyForm" class="key-form" hidden><label>Provider<select name="provider"><option value="xai">xAI (Grok)</option><option value="openai">OpenAI</option><option value="anthropic">Anthropic</option><option value="gemini">Gemini</option></select></label><label>API key<input name="key" type="password" autocomplete="off" required minlength="8"></label><div class="row"><button class="btn compact" type="submit">Save key</button><button class="btn ghost compact" type="button" id="keyCancel">Cancel</button></div></form></div>`
      : `<div class="conn-card"><div class="conn-head"><h3>Use an API key</h3><span class="pill">Pay per token</span></div><form id="keyForm" class="key-form"><label>Provider<select name="provider"><option value="xai" selected>xAI (Grok)</option><option value="openai">OpenAI</option><option value="anthropic">Anthropic</option><option value="gemini">Gemini</option></select></label><label>API key<input name="key" type="password" autocomplete="off" placeholder="Paste API key" required minlength="8"></label><div class="row"><button class="btn compact" type="submit">Save key</button></div></form></div>`;
    setupEl.innerHTML = `<section class="card" style="margin-bottom:18px">
      <div class="spread"><h2>${cs.configured ? 'Coach connection' : 'Connect the coach'}</h2>${cs.configured ? '<button type="button" class="btn ghost compact" id="setupDone">Back to chat</button>' : ''}</div>
      <div class="conn-grid">${oauthCard}${keyCard}</div>
      <p id="setupMsg" class="note" role="status"></p>
    </section>`;
    const showMsg = (t, bad) => { const el = $('#setupMsg'); if (el) { el.textContent = t || ''; el.style.color = bad ? 'var(--c)' : 'var(--mut)'; } };
    const afterCfg = async () => { stopPoll(); await refreshCoach(); render({ keepScroll: true, motion: false }); };
    const st = $('#oauthStart');
    if (st) st.onclick = async () => {
      st.disabled = true; showMsg('Starting SuperGrok login…');
      try {
        const r = await api('/api/coach/auth/start', { method: 'POST', body: '{}' });
        const j = await r.json();
        if (!r.ok) { showMsg(j.error || 'Could not start login.', true); st.disabled = false; return; }
        const link = j.verification_uri_complete || j.verification_uri;
        $('#oauthFlow').innerHTML = `<div class="tile"><div class="val">${esc(j.user_code)}</div><p class="note"><a href="${esc(link)}" target="_blank" rel="noopener">${esc(j.verification_uri || link)}</a></p><div id="oauthLeft" class="note"></div></div>`;
        stopPoll();
        pollStopped = false;
        const baseDelayMs = Math.max(2000, (j.interval || 5) * 1000);
        let backoffMs = baseDelayMs;
        const scheduleNext = (ms) => {
          if (pollStopped || !setupEl.isConnected) { stopPoll(); return; }
          if (document.hidden) return;
          if (pollTimer) clearTimeout(pollTimer);
          pollTimer = setTimeout(pollOnce, ms);
        };
        const pollOnce = async () => {
          pollTimer = null;
          if (pollStopped || !setupEl.isConnected) { stopPoll(); return; }
          if (document.hidden || pollInFlight) return;
          pollInFlight = true;
          pollAbort = new AbortController();
          try {
            const pr = await api('/api/coach/auth/poll', { signal: pollAbort.signal });
            if (pollStopped || !setupEl.isConnected) { stopPoll(); return; }
            if (!pr.ok) {
              if (pr.status >= 400 && pr.status < 500) {
                stopPoll();
                showMsg(`Sign-in error (HTTP ${pr.status}).`, true);
                if (st && st.isConnected) st.disabled = false;
                return;
              }
              throw new Error(`HTTP ${pr.status}`);
            }
            const p = await pr.json();
            backoffMs = baseDelayMs;
            if (p.status === 'connected') { stopPoll(); await afterCfg(); return; }
            if (p.status === 'idle' || p.status === 'expired' || p.status === 'error') {
              stopPoll();
              if (p.status !== 'idle') showMsg(p.error || 'Expired', true);
              if (st && st.isConnected) st.disabled = false;
              return;
            }
            const nextDelay = p.interval ? Math.max(baseDelayMs, p.interval * 1000) : baseDelayMs;
            scheduleNext(nextDelay);
          } catch (err) {
            if (pollStopped || !setupEl.isConnected || (err && err.name === 'AbortError')) { stopPoll(); return; }
            backoffMs = Math.min(30000, Math.max(baseDelayMs, backoffMs * 2));
            scheduleNext(backoffMs);
          } finally {
            pollInFlight = false;
            pollAbort = null;
          }
        };
        onVisChange = () => {
          if (pollStopped || !setupEl.isConnected) { stopPoll(); return; }
          if (document.hidden) {
            if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
          } else if (!pollInFlight && !pollTimer) {
            scheduleNext(200);
          }
        };
        document.addEventListener('visibilitychange', onVisChange);
        scheduleNext(baseDelayMs);
      } catch { showMsg('Unable to reach server.', true); st.disabled = false; }
    };
    const disc = $('#oauthDisconnect'); if (disc) disc.onclick = async () => { if (!confirm('Disconnect SuperGrok?')) return; await api('/api/coach/auth/disconnect', { method: 'POST', body: '{}' }); await afterCfg(); };
    const po = $('#preferOAuth'); if (po) po.onclick = async () => { await api('/api/coach/prefer', { method: 'POST', body: JSON.stringify({ prefer: 'oauth' }) }); await afterCfg(); };
    const pk = $('#preferKey'); if (pk) pk.onclick = async () => { await api('/api/coach/prefer', { method: 'POST', body: JSON.stringify({ prefer: 'apikey' }) }); await afterCfg(); };
    const kc = $('#keyChange'); if (kc) kc.onclick = () => { const f = $('#keyForm'); if (f) f.hidden = false; };
    const kcan = $('#keyCancel'); if (kcan) kcan.onclick = () => { const f = $('#keyForm'); if (f) f.hidden = true; };
    const kclear = $('#keyClear'); if (kclear) kclear.onclick = async () => { if (!confirm('Remove API key?')) return; await api('/api/coach/secrets/clear', { method: 'POST', body: '{}' }); await afterCfg(); };
    const kf = $('#keyForm'); if (kf) kf.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(kf);
      const r = await api('/api/coach/secrets', { method: 'POST', body: JSON.stringify({ provider: fd.get('provider'), key: fd.get('key'), prefer: 'apikey' }) });
      if (r.ok) { kf.reset(); await afterCfg(); } else showMsg('Could not save key.', true);
    };
    const done = $('#setupDone'); if (done) done.onclick = () => { setupEl.hidden = true; $('#coachChat').hidden = false; };
  }

  renderSetup();
  paintChat();
  ensureCoachMarkdown().then((ok) => {
    if (ok && box && box.isConnected) paintChat();
  });
  PS.paintAll($('#view'));

  const evBtn = $('#evToggle');
  if (evBtn) evBtn.onclick = () => {
    UI.coachExpanded = !UI.coachExpanded;
    $('#evPane').hidden = !UI.coachExpanded;
    evBtn.setAttribute('aria-expanded', String(UI.coachExpanded));
    $('small', evBtn).textContent = UI.coachExpanded ? 'Hide' : 'Show';
    if (UI.coachExpanded) PS.paintAll($('#evPane'));
  };

  const connBtn = $('#coachConnBtn');
  if (connBtn) connBtn.onclick = () => {
    setupEl.hidden = !setupEl.hidden;
    if (!setupEl.hidden) renderSetup();
  };

  const q = $('#q');
  const pageChatKey = currentChatKey();
  const pageDataset = D.isSample ? 'sample' : 'real';
  const pageClearGen = D.status && Number.isFinite(D.status.clearGen) ? D.status.clearGen : 0;
  const pageAccountKey = D.status && D.status.accountKey ? D.status.accountKey : 'local';

  if (q) {
    const grow = () => { q.style.height = 'auto'; q.style.height = Math.min(q.scrollHeight + 2, 140) + 'px'; };
    q.addEventListener('input', grow);
    const send = async (text) => {
      if (!text.trim() || !cs.configured) return;
      if (currentChatKey() !== pageChatKey) { render(); return; }
      syncChatStore();
      const sendKey = chatStorageKey;
      const sendEpoch = chatEpoch;
      const mdReady = ensureCoachMarkdown();
      UI.coachEvidenceMetric = inferEvidenceMetric(text);
      chat.push({ role: 'user', content: text.trim() });
      paintChat();
      q.value = '';
      grow();
      const thinking = document.createElement('div');
      thinking.className = 'msg assistant thinking';
      thinking.innerHTML = 'Thinking<span>.</span><span>.</span><span>.</span>';
      box.appendChild(thinking);
      try {
        const r = await api('/api/coach', {
          method: 'POST',
          body: JSON.stringify({ messages: chat.filter((m) => m.role !== 'sys'), expectedDataset: pageDataset, clearGen: pageClearGen, accountKey: pageAccountKey }),
        });
        const j = await r.json().catch(() => ({}));
        if (chatStorageKey !== sendKey || chatEpoch !== sendEpoch) return;
        if (r.status === 409) { chat.pop(); saveChatStore(); await load(); render(); return; }
        chat.push(r.ok ? { role: 'assistant', content: j.answer || '(empty reply)' } : { role: 'sys', content: j.error || 'The coach returned an error.' });
      } catch {
        if (chatStorageKey !== sendKey || chatEpoch !== sendEpoch) return;
        chat.push({ role: 'sys', content: 'Unable to reach the server.' });
      }
      paintChat();
      mdReady.then((ok) => {
        if (ok && box && box.isConnected && chatStorageKey === sendKey && chatEpoch === sendEpoch) paintChat();
      });
    };
    $('#composer').onsubmit = (e) => { e.preventDefault(); send(q.value); };
    q.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(q.value); } };
    $('#chips').onclick = (e) => { const b = e.target.closest('.chip'); if (b) send(b.innerText.trim()); };
    if (prefillQ && cs.configured) { q.value = prefillQ; grow(); requestAnimationFrame(() => q.focus()); }
  }

  const cc = $('#clearChat');
  if (cc) cc.onclick = () => { chat.length = 0; chatEpoch++; paintChat(); };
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

// ---------------- VIEW 16: DATA SOURCES & SETTINGS (#/sources, #/data, #/settings) ----------------
function groupImports(list) {
  const out = [];
  const srcName = (s) => (s === 'google-health-api' ? 'Google Health API' : s === 'health-connect' ? 'Legacy phone sync' : 'Upload');
  for (const item of (list || []).slice().reverse()) {
    const t = Date.parse(item.at) || 0;
    const src = item.source || 'upload';
    const prev = out[out.length - 1];
    if (prev && prev.src === src && src !== 'upload' && prev.t && t && Math.abs(prev.t - t) <= 600000) {
      prev.count++; prev.maxDays = Math.max(prev.maxDays, item.days || 0); continue;
    }
    out.push({ at: item.at, t, src, label: srcName(src), days: item.days || 0, maxDays: item.days || 0, files: item.files || 0, count: 1 });
  }
  return out;
}

function pageSources() {
  const st = D.status || {};
  const realDays = st.real && st.real.days ? st.real.days : 0;
  const realSleep = st.real && Number.isFinite(st.real.sleepSessions) ? st.real.sleepSessions : 0;
  const realRangeTxt = st.real && Array.isArray(st.real.range) && st.real.range.length === 2 ? `${dShort(st.real.range[0])} – ${dShort(st.real.range[1])}` : 'No real data';
  const grouped = groupImports(st.real && st.real.imports);
  const rows30 = (D.rows || []).slice(-30);

  const covHtml = (label, subTxt, pred, col, idx) => `
    <button type="button" class="col" style="padding:10px 0;text-align:left;width:100%" data-srcidx="${idx}">
      <div class="spread"><span class="row">${dot(UI.sourceIdx === idx ? 'a' : 'faint')}<h3>${esc(label)}</h3></span><small>${esc(subTxt)}</small></div>
      ${PS.plot(`cov-${idx}`, 44, ({ w, h, rect }) => {
        const n = Math.max(1, rows30.length);
        rows30.forEach((r, i) => rect(i * w / n, 4, Math.max(2, w / n - 3), h - 8, pred(r) ? col : 'hair', 3));
      }, { label: `${label} 30-day coverage` })}
    </button>`;

  const activeSrcNames = (D.sources || []).filter((s) => s.configured && s.kind === 'live').map((s) => s.label.replace(/\s*\(.*\)/, ''));
  const liveLabel = activeSrcNames.length ? activeSrcNames.join(' · ') : 'Local uploads & sample';
  const covCounts = [
    rows30.filter((r) => r.sleep_minutes != null || r.hrv != null).length,
    rows30.filter((r) => r.steps != null).length,
    rows30.filter((r) => r.hr_avg != null).length,
  ];
  const srcDetails = [
    ['Sleep & vitals', `${covCounts[0]}/30 days · ${liveLabel}`],
    ['Steps & movement', `${covCounts[1]}/30 days · ${liveLabel}`],
    ['Intraday heart rate', `${covCounts[2]}/30 days · ${liveLabel}`],
  ][UI.sourceIdx] || ['Data source', liveLabel];

  const importsHtml = grouped.length
    ? `<div class="items sync-hist-list">${grouped.slice(0, 12).map((g) => `<div class="item"><span>${esc(fmtIstShort(g.at))}</span><small>${esc(g.label)} · ${plural(g.maxDays, 'day')}</small></div>`).join('')}</div>`
    : '<p class="calm">No imports yet.</p>';

  $('#view').innerHTML = `
    <div class="page-title">
      <div class="page-title-left"><h1>Data sources</h1></div>
      <div class="row">
        ${D.isSample ? '<span class="pill sample"><i></i>Sample data</span>' : '<span class="pill real"><i></i>Your data</span>'}
        <button type="button" class="btn ghost compact" id="mobileLockBtn">Lock</button>
      </div>
    </div>
    <div class="page-body">
      <section class="card tight" id="appearance">
        <h2 id="appearanceTitle">Appearance</h2>
        <div class="seg" role="radiogroup" aria-labelledby="appearanceTitle">
          <button type="button" role="radio" data-theme-pref="light">Light</button>
          <button type="button" role="radio" data-theme-pref="dark">Dark</button>
          <button type="button" role="radio" data-theme-pref="system">Device</button>
        </div>
      </section>
      <div class="split">
        <section class="card" id="covCard">
          <div class="spread"><h2>30-day coverage${info('30-day coverage')}</h2><small>${D.isSample ? 'Sample dataset' : `${realDays} recorded days`}</small></div>
          ${covHtml('Sleep & vitals', `${rows30.filter((r) => r.sleep_minutes != null || r.hrv != null).length}/30 days`, (r) => r.sleep_minutes != null || r.hrv != null, 'a', 0)}
          <div class="line"></div>
          ${covHtml('Steps & movement', `${rows30.filter((r) => r.steps != null).length}/30 days`, (r) => r.steps != null, 'b', 1)}
          <div class="line"></div>
          ${covHtml('Intraday heart rate', `${rows30.filter((r) => r.hr_avg != null).length}/30 days`, (r) => r.hr_avg != null, 'c', 2)}
        </section>
        <div class="stack">
          <section class="card">
            <h2>${esc(srcDetails[0])}</h2>
            <small>${esc(srcDetails[1])}</small>
            <div class="line"></div>
            <div class="spread"><small>Stored days</small><b>${realDays ? fmt(realDays) : 'Sample only'}</b></div>
            <div class="spread"><small>Sleep sessions</small><b>${realDays ? fmt(realSleep) : '—'}</b></div>
            <div class="spread"><small>Range</small><b>${esc(realRangeTxt)}</b></div>
            <div class="row wrap" style="margin-top:6px">
              ${realDays ? `<button type="button" class="btn compact${D.isSample ? '' : ' ghost'}" id="toggleSrc">${D.isSample ? 'Show my data' : 'Show sample data'}</button>` : ''}
              <a class="btn ghost compact" href="/api/export.csv" download>CSV</a>
              <a class="btn ghost compact" href="/api/export.json" download>JSON</a>
              ${realDays ? '<button type="button" class="btn danger compact" id="clearReal">Delete data</button>' : ''}
            </div>
            ${grouped.length ? `<details class="mini-disc"><summary>Sync history (${grouped.length})<svg class="disc-chev" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg></summary>${importsHtml}</details>` : ''}
          </section>
        </div>
      </div>

      <section class="card">
        <div class="spread"><h2>Goals &amp; profile</h2><small>Age &amp; sex power Fitness Age and VO₂ max</small></div>
        <form id="setForm" class="stack">
          <div class="form-grid">
            <label class="field">Display name<input name="displayName" type="text" maxlength="40" value="${D.settings.displayName === 'there' ? '' : esc(D.settings.displayName || '')}" placeholder="Optional"></label>
            <label class="field">Daily step goal<input name="stepGoal" type="number" inputmode="numeric" min="1000" step="500" value="${D.settings.stepGoal}"></label>
            <label class="field">Sleep goal (hrs)<input name="sleepH" type="number" inputmode="decimal" min="4" max="12" step="0.25" value="${D.settings.sleepGoalMinutes / 60}"></label>
            <label class="field">Age<input name="age" type="number" inputmode="numeric" min="13" max="100" value="${D.settings.age || ''}" placeholder="Optional"></label>
            <label class="field">Sex<select name="sex"><option value="">Optional</option><option value="male"${D.settings.sex === 'male' ? ' selected' : ''}>Male</option><option value="female"${D.settings.sex === 'female' ? ' selected' : ''}>Female</option></select></label>
          </div>
          <div class="row"><button class="btn compact" type="submit">Save goals</button><output id="goalStatus" class="note" role="status"></output></div>
        </form>
      </section>

      <div class="split even2" id="syncCardsGrid">
        <section class="card" id="ghCard"><h2>Google Health API${info('Google Health API')}</h2><p class="calm">Loading…</p></section>
        <section class="card">
          <h2>Upload Takeout export${info("Takeout upload")}</h2>
          <div class="drop" id="drop">
            <p><b>Drop Takeout .zip or folder</b><br>JSON &amp; CSV exports also supported</p>
            <div class="row" style="justify-content:center">
              <label class="btn compact">Choose files<input type="file" id="fileIn" multiple accept=".zip,.json,.csv" hidden></label>
              <label class="btn ghost compact">Choose folder<input type="file" id="dirIn" webkitdirectory multiple hidden></label>
            </div>
          </div>
          <div id="upStatus" class="note" role="status"></div>
          <pre class="report" id="upReport" hidden></pre>
        </section>
      </div>
    </div>`;

  PS.paintAll($('#view'));

  bindThemeControl($('#appearance .seg'));
  syncThemeControls();
  $('#covCard').onclick = (e) => {
    const b = e.target.closest('[data-srcidx]');
    if (!b) return;
    UI.sourceIdx = +b.dataset.srcidx;
    render({ keepScroll: true, motion: false });
  };
  $('#mobileLockBtn').onclick = async () => { clearAllChats(); await fetch('/api/logout', { method: 'POST' }); location.href = '/login'; };

  const tBtn = $('#toggleSrc');
  if (tBtn) tBtn.onclick = async () => { await api('/api/source', { method: 'POST', body: JSON.stringify({ active: D.isSample ? 'real' : 'sample' }) }); await load(); render(); };
  const crBtn = $('#clearReal');
  if (crBtn) crBtn.onclick = async () => { if (!confirm('Delete all uploaded data from this app?')) return; await api('/api/clear-real', { method: 'POST' }); clearAllChats(); await load(); render(); };

  const setForm = $('#setForm');
  let profileLoaded = !D.isSample;
  const touched = new Set();
  setForm.addEventListener('input', (e) => { if (e.target && e.target.name) touched.add(e.target.name); });
  setForm.addEventListener('change', (e) => { if (e.target && e.target.name) touched.add(e.target.name); });
  const applyPersonalSettingsToForm = (s) => {
    if (!s || !setForm.isConnected) return;
    if (!touched.has('displayName') && setForm.elements.displayName) setForm.elements.displayName.value = s.displayName && s.displayName !== 'there' ? s.displayName : '';
    if (!touched.has('stepGoal') && setForm.elements.stepGoal && Number.isFinite(s.stepGoal)) setForm.elements.stepGoal.value = s.stepGoal;
    if (!touched.has('sleepH') && setForm.elements.sleepH && Number.isFinite(s.sleepGoalMinutes)) setForm.elements.sleepH.value = s.sleepGoalMinutes / 60;
    if (!touched.has('age') && setForm.elements.age) setForm.elements.age.value = s.age || '';
    if (!touched.has('sex') && setForm.elements.sex) setForm.elements.sex.value = s.sex || '';
    profileLoaded = true;
  };
  if (D.isSample) {
    if (sourcesSessionSettings) {
      applyPersonalSettingsToForm(sourcesSessionSettings);
    } else {
      const p = sourcesStatusInFlight || (sourcesStatusInFlight = api('/api/status')
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => (j && j.settings ? j.settings : null))
        .catch(() => null)
        .finally(() => { sourcesStatusInFlight = null; }));
      p.then((s) => {
        if (!s || !setForm.isConnected) return;
        sourcesSessionSettings = s;
        applyPersonalSettingsToForm(s);
      });
    }
  }
  setForm.onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(setForm);
    const prevSleepGoal = D && D.settings ? D.settings.sleepGoalMinutes : null;
    const body = { stepGoal: +f.get('stepGoal'), sleepGoalMinutes: round(+f.get('sleepH') * 60) };
    if (profileLoaded || touched.has('displayName')) body.displayName = String(f.get('displayName') || '').trim();
    if (profileLoaded || touched.has('age')) body.age = f.get('age') ? +f.get('age') : null;
    if (profileLoaded || touched.has('sex')) body.sex = String(f.get('sex') || '');
    const gs0 = $('#goalStatus'); if (gs0) gs0.textContent = 'Saving…';
    try {
      const r = await api('/api/settings', { method: 'POST', body: JSON.stringify(body) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const saved = await r.json().catch(() => ({}));
      const hasServerDelta = !!(saved && typeof saved === 'object' && ('delta' in saved || 'effectiveSettings' in saved));
      if (!D || !hasServerDelta) {
        await load();
        if (!setForm.isConnected) return;
        render({ keepScroll: true, motion: false });
      } else {
        patchSettingsLocal(saved);
        if (D.isSample && sourcesSessionSettings) {
          sourcesSessionSettings = { ...sourcesSessionSettings, ...saved };
        }
        if (!setForm.isConnected) return;
        if (setForm.elements.stepGoal && Number.isFinite(saved.stepGoal)) setForm.elements.stepGoal.value = saved.stepGoal;
        if (setForm.elements.sleepH && Number.isFinite(saved.sleepGoalMinutes)) setForm.elements.sleepH.value = saved.sleepGoalMinutes / 60;
        if (setForm.elements.displayName && saved.displayName !== undefined && !D.isSample) {
          setForm.elements.displayName.value = saved.displayName === 'there' ? '' : (saved.displayName || '');
        }
        if (setForm.elements.age && saved.age !== undefined && !D.isSample) setForm.elements.age.value = saved.age || '';
        if (setForm.elements.sex && saved.sex !== undefined && !D.isSample) setForm.elements.sex.value = saved.sex || '';
        touched.clear();
      }
      const gs = $('#goalStatus'); if (gs) gs.textContent = 'Saved';
    } catch {
      const gs = $('#goalStatus'); if (gs) gs.textContent = 'Could not save goals.';
    }
  };

  const drop = $('#drop');
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', async (e) => uploadFiles(await filesFromDrop(e.dataTransfer)));
  $('#fileIn').onchange = (e) => uploadFiles([...e.target.files].map((f) => ({ file: f, path: f.name })));
  $('#dirIn').onchange = (e) => uploadFiles([...e.target.files].map((f) => ({ file: f, path: f.webkitRelativePath || f.name })));

  initGoogleHealthCard();
}

function initGoogleHealthCard() {
  const card = $('#ghCard');
  if (!card) return;
  const qParam = new URLSearchParams(location.hash.split('?')[1] || '').get('google');
  const MSG = {
    connected: 'Google account connected. Initial sync started.',
    account_not_linked: 'This Google account has no Google Health profile yet.',
    expired: 'Sign-in link expired. Try Connect Google again.',
    access_denied: 'Google sign-in was cancelled.',
    auth_revoked: 'Google access expired. Connect again to resume syncing.',
    no_id_token: 'Google did not return an account identity.',
    email_unverified: 'Your Google account email is not verified.',
    account_mismatch: 'Stored data belongs to a different Google account. Remove data before switching.',
    not_configured: 'Save your Google OAuth Client ID and Secret first.',
  };
  let pollTimer = null;
  let pollActive = false;
  let pollInFlight = false;
  let pollAbort = null;
  let pollBackoffMs = 2500;
  let onVisChange = null;
  let syncInFlight = false;
  let reloadPromise = null;
  let disposed = false;
  let lastKnownStatus = null;

  const stopPoll = () => {
    pollActive = false;
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    if (pollAbort) { try { pollAbort.abort(); } catch {} pollAbort = null; }
    if (onVisChange) { document.removeEventListener('visibilitychange', onVisChange); onVisChange = null; }
  };
  onViewCleanup(() => { disposed = true; stopPoll(); });

  const reloadAfterSync = async () => {
    if (reloadPromise) return reloadPromise;
    reloadPromise = (async () => {
      try {
        await load();
        if (!disposed && card.isConnected) render({ keepScroll: true, motion: false });
      } catch (err) {
        if (!disposed && card.isConnected && lastKnownStatus) {
          renderCard({ ...lastKnownStatus, syncing: false, lastError: (err && err.message) || 'Refresh failed' }, null, { skipAutoPoll: true });
        }
      } finally {
        reloadPromise = null;
      }
    })();
    return reloadPromise;
  };

  const schedulePoll = (delayMs) => {
    if (disposed || !pollActive || !card.isConnected) { stopPoll(); return; }
    if (document.hidden) return;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(pollOnce, delayMs);
  };

  const pollOnce = async () => {
    pollTimer = null;
    if (disposed || !pollActive || !card.isConnected) { stopPoll(); return; }
    if (document.hidden || pollInFlight) return;
    pollInFlight = true;
    pollAbort = new AbortController();
    try {
      const r = await api('/api/google-health/status', { signal: pollAbort.signal });
      if (disposed || !pollActive || !card.isConnected) { stopPoll(); return; }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const cur = await r.json();
      pollBackoffMs = 2500;
      if (!cur.syncing && !cur.hrBackfill) {
        stopPoll();
        lastKnownStatus = cur;
        renderCard(cur, null, { skipAutoPoll: true });
        await reloadAfterSync();
      } else {
        renderCard(cur, null, { skipAutoPoll: true });
        schedulePoll(2500);
      }
    } catch (err) {
      if (disposed || !pollActive || !card.isConnected || (err && err.name === 'AbortError')) {
        stopPoll();
        return;
      }
      // Transient drop or timeout: keep polling with capped exponential backoff so #ghSyncNow never locks permanently
      pollBackoffMs = Math.min(30000, pollBackoffMs * 2);
      schedulePoll(pollBackoffMs);
    } finally {
      pollInFlight = false;
      pollAbort = null;
    }
  };

  const startPoll = () => {
    if (disposed || !card.isConnected || pollActive) return;
    pollActive = true;
    pollBackoffMs = 2500;
    onVisChange = () => {
      if (disposed || !pollActive || !card.isConnected) { stopPoll(); return; }
      if (document.hidden) {
        if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
      } else if (!pollInFlight && !pollTimer) {
        schedulePoll(200);
      }
    };
    document.addEventListener('visibilitychange', onVisChange);
    schedulePoll(2500);
  };

  const renderCard = (s, notice = null, opts = {}) => {
    if (disposed || !card.isConnected) { stopPoll(); return; }
    lastKnownStatus = s;
    const pill = s.connected ? '<span class="pill real"><i></i>Connected</span>' : s.revoked ? '<span class="pill sample"><i></i>Reconnect</span>' : '<span class="pill">Setup</span>';
    const noteText = notice || (qParam && MSG[qParam]) || null;
    const isErr = qParam && qParam !== 'connected' && !notice;
    const acctLabel = D && D.isSample ? 'Google account (hidden in sample mode)' : (s.email || 'Google account');
    const lastSync = s.lastSyncAt ? fmtIstShort(s.lastSyncAt) : null;
    const bgNote = s.hrBackfill ? ` Backfilling HR (${s.hrBackfill.done}/${s.hrBackfill.total}d)…` : '';
    const actions = s.connected
      ? `<div class="row wrap"><button type="button" class="btn compact" id="ghSyncNow"${s.syncing ? ' disabled' : ''}>${s.syncing ? 'Syncing…' : 'Sync now'}</button><button type="button" class="btn ghost compact" id="ghSync90"${s.syncing ? ' disabled' : ''}>Sync 90 days</button><a class="btn ghost compact" href="/oauth/start?switch=1">Switch account</a><button type="button" class="btn danger compact" id="ghDisconnect"${s.syncing ? ' disabled' : ''}>Disconnect</button></div>`
      : s.clientConfigured ? `<div class="row wrap"><a class="btn compact" href="/oauth/start">Connect Google</a>${!s.fromEnv ? '<button type="button" class="btn ghost compact" id="ghEditCfg">OAuth client</button>' : ''}</div>` : '';
    const showForm = !s.clientConfigured;
    card.innerHTML = `<div class="spread"><h2>Google Health API${info('Google Health API')}</h2>${pill}</div>
      ${noteText ? `<p class="note" style="color:var(--${isErr ? 'c' : 'a'})">${esc(noteText)}</p>` : ''}
      <p class="note">${s.connected ? `<b>${esc(acctLabel)}</b>${lastSync ? ` · synced ${esc(lastSync)}` : ''}.${s.syncing ? ' Syncing…' : bgNote}` : 'Direct 15-min cloud sync for sleep, steps, HRV, SpO₂ & intraday HR.'}</p>
      ${s.lastError && !s.syncing ? `<p class="note" style="color:var(--c)">Last sync note: ${esc(MSG[s.lastError] || s.lastError)}</p>` : ''}
      ${actions}
      <form id="ghCfgForm" class="key-form"${showForm ? '' : ' hidden'}>
        <label>Google OAuth Client ID<input name="clientId" type="text" autocomplete="off" required></label>
        <label>Google OAuth Client Secret<input name="clientSecret" type="password" autocomplete="off" required></label>
        <label>Redirect URI (optional)<input name="redirectUri" type="url" autocomplete="off" placeholder="${esc(s.redirectUri || '')}"></label>
        <div class="row"><button class="btn compact" type="submit">Save OAuth client</button><output id="ghCfgOut" class="note"></output></div>
      </form>`;
    const eb = $('#ghEditCfg', card); if (eb) eb.onclick = () => { const f = $('#ghCfgForm', card); if (f) f.hidden = !f.hidden; };
    const cf = $('#ghCfgForm', card); if (cf) cf.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(cf);
      try {
        const r = await api('/api/google-health/config', { method: 'POST', body: JSON.stringify({ clientId: fd.get('clientId'), clientSecret: fd.get('clientSecret'), redirectUri: fd.get('redirectUri') }) });
        const j = await r.json().catch(() => ({}));
        if (r.ok && j.status) renderCard(j.status, 'OAuth client saved.');
        else { const out = $('#ghCfgOut', card); if (out) out.textContent = j.error || 'Could not save OAuth client.'; }
      } catch {
        const out = $('#ghCfgOut', card); if (out) out.textContent = 'Network error saving OAuth client.';
      }
    };
    const runSync = async (days) => {
      if (syncInFlight) return;
      syncInFlight = true;
      stopPoll(); // Avoid racing status poller + duplicate /api/dashboard reload while POST /sync is active
      renderCard({ ...s, syncing: true }, null, { skipAutoPoll: true });
      try {
        const r = await api('/api/google-health/sync', { method: 'POST', body: JSON.stringify(days > 14 ? { days, intradayDays: days } : { days }) });
        const j = await r.json().catch(() => ({}));
        if (disposed || !card.isConnected) return;
        if (!r.ok) {
          renderCard(j.status || { ...s, syncing: false, lastError: j.error || 'sync_failed' });
          return;
        }
        await reloadAfterSync();
      } catch (err) {
        if (disposed || !card.isConnected) return;
        renderCard({ ...s, syncing: false, lastError: (err && err.message) || 'Network error during sync' }, null, { skipAutoPoll: true });
      } finally {
        syncInFlight = false;
      }
    };
    const bn = $('#ghSyncNow', card); if (bn) bn.onclick = () => runSync(7);
    const b90 = $('#ghSync90', card); if (b90) b90.onclick = () => runSync(90);
    const bd = $('#ghDisconnect', card); if (bd) bd.onclick = async () => {
      if (!confirm('Disconnect Google Health API?')) return;
      try {
        stopPoll();
        const j = await (await api('/api/google-health/disconnect', { method: 'POST' })).json();
        if (j.status) renderCard(j.status, 'Disconnected.');
      } catch {
        renderCard({ ...s, lastError: 'Network error disconnecting' }, null, { skipAutoPoll: true });
      }
    };
    if (!opts.skipAutoPoll && !syncInFlight && (s.syncing || s.hrBackfill)) startPoll();
  };

  api('/api/google-health/status').then((r) => (r.ok ? r.json() : Promise.reject())).then((s) => renderCard(s))
    .catch(() => { if (!disposed && card.isConnected) card.innerHTML = `<h2>Google Health API${info('Google Health API')}</h2><p class="calm">Unavailable in offline preview.</p>`; });
}

async function filesFromDrop(dt) {
  const out = [];
  const list = [...(dt.items || [])].map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  if (!list.length) return [...dt.files].map((f) => ({ file: f, path: f.name }));
  const walk = (entry, p) => new Promise((res) => {
    if (entry.isFile) entry.file((f) => { out.push({ file: f, path: p + f.name }); res(); }, res);
    else { const rd = entry.createReader(); const all = []; const next = () => rd.readEntries(async (ents) => { if (!ents.length) { for (const e of all) await walk(e, p + entry.name + '/'); res(); } else { all.push(...ents); next(); } }, res); next(); }
  });
  for (const it of list) await walk(it, '');
  return out;
}

async function uploadFiles(list) {
  list = list.filter((x) => /\.(zip|json|csv)$/i.test(x.path));
  const s = $('#upStatus'); const rep = $('#upReport');
  if (!s) return;
  const resetInputs = () => {
    const fi = $('#fileIn'); if (fi) fi.value = '';
    const di = $('#dirIn'); if (di) di.value = '';
  };
  if (!list.length) { s.textContent = 'No .zip, .json or .csv files found.'; resetInputs(); return; }
  s.textContent = `Uploading ${list.length} file${list.length === 1 ? '' : 's'}…`;
  const fd = new FormData(); list.forEach((x) => { fd.append('paths', x.path); fd.append('files', x.file, x.file.name); });
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/upload');
  xhr.timeout = 10 * 60 * 1000;
  xhr.onload = async () => {
    resetInputs();
    if (!s.isConnected) return;
    let j = {}; try { j = JSON.parse(xhr.responseText); } catch {}
    if (xhr.status === 401) return (location.href = '/login');
    if (xhr.status !== 200) { s.innerHTML = `<span style="color:var(--c)">Upload failed: ${esc(j.error || xhr.status)}</span>`; return; }
    const r = j.report;
    s.innerHTML = j.ok ? `<span style="color:var(--a)">Imported ${r.daysWithData} days and ${r.sleepSessions} sleep sessions.</span>` : '<span style="color:var(--c)">No recognisable health data found.</span>';
    if (rep && rep.isConnected) {
      rep.hidden = false;
      rep.textContent = JSON.stringify({ filesSeen: r.filesSeen, filesParsed: r.filesParsed, skipped: r.skippedCount }, null, 2);
    }
    if (j.ok) {
      try {
        await load();
        if (s.isConnected) render({ keepScroll: true, motion: false });
      } catch (err) {
        if (s.isConnected) s.innerHTML = `<span style="color:var(--c)">Imported, but refresh failed (${esc(err.message || 'network')}). Reload to view.</span>`;
      }
    }
  };
  xhr.onerror = () => { resetInputs(); if (s.isConnected) s.innerHTML = '<span style="color:var(--c)">Network error during upload. Check your connection and retry.</span>'; };
  xhr.onabort = () => { resetInputs(); if (s.isConnected) s.innerHTML = '<span style="color:var(--c)">Upload cancelled.</span>'; };
  xhr.ontimeout = () => { resetInputs(); if (s.isConnected) s.innerHTML = '<span style="color:var(--c)">Upload timed out. Try again on a faster connection.</span>'; };
  xhr.send(fd);
}

// ---------------- Router & Brand/Back Slot ----------------
const ROUTES = {
  today: { tab: 'today', top: true, fn: () => pageToday() },
  sleep: { tab: 'today', top: false, fn: () => pageSleep(false) },
  'sleep-stages': { tab: 'today', top: false, fn: () => pageSleep(true) },
  movement: { tab: 'today', top: false, fn: () => pageMovement(null) },
  activity: { tab: 'today', top: false, fn: () => pageMovement(0) },
  heart: { tab: 'today', top: false, fn: () => pageMovement(1) },
  recovery: { tab: 'today', top: false, fn: () => pageRecovery() },
  planner: { tab: 'today', top: false, fn: () => pagePlanner() },
  trends: { tab: 'trends', top: true, fn: () => pageTrends(false) },
  overview: { tab: 'trends', top: true, fn: () => pageTrends(false) },
  history: { tab: 'trends', top: false, fn: () => pageTrends(true) },
  'your-nights': { tab: 'trends', top: false, fn: () => pageYourNights() },
  'training-load': { tab: 'trends', top: false, fn: () => pageTrainingLoad() },
  compare: { tab: 'trends', top: false, fn: () => pageCompare() },
  'fitness-age': { tab: 'trends', top: false, fn: () => pageFitnessAge() },
  journal: { tab: 'journal', top: true, fn: () => pageJournal() },
  patterns: { tab: 'journal', top: false, fn: () => pagePatterns() },
  coach: { tab: 'coach', top: true, fn: () => pageCoach() },
  sources: { tab: 'sources', top: false, fn: () => pageSources() },
  data: { tab: 'sources', top: false, fn: () => pageSources() },
  settings: { tab: 'sources', top: false, fn: () => pageSources() },
};

const TAB_LABEL = { today: 'Today', trends: 'Trends', journal: 'Journal', coach: 'Coach', sources: 'Today' };
const BRAND_SVG = `<svg viewBox="0 0 32 32" width="26" height="26" fill="currentColor" aria-hidden="true"><path d="M2 4Q16 12 30 4C27 20 5 20 2 4Z"/><circle cx="16" cy="24" r="4"/></svg><span>Poise</span>`;

let _wasKeyboard = false;
document.addEventListener('keydown', () => { _wasKeyboard = true; }, true);
document.addEventListener('pointerdown', () => { _wasKeyboard = false; }, true);

const INTRADAY_ROUTES = new Set(['today', 'sleep', 'sleep-stages', 'movement', 'activity', 'heart']);

function render({ keepScroll = false, motion = true } = {}) {
  while (viewCleanups.length) { try { viewCleanups.pop()(); } catch {} }
  closeActivePopover();
  if (!D) return;
  PS.resetPlots();

  const rawRoute = (location.hash.replace(/^#\//, '') || 'today').split('?')[0];
  const cfg = ROUTES[rawRoute] || ROUTES.today;
  if (!INTRADAY_ROUTES.has(rawRoute)) abortStaleIntraday([]);
  if (cfg.tab !== 'sources') { sourcesSessionSettings = null; sourcesStatusInFlight = null; }

  // Update brand vs back button (EXACT Poolside Rich chrome!)
  const brand = $('#brandSlot');
  if (brand) {
    if (cfg.top) {
      brand.className = 'brand';
      brand.href = '#/today';
      brand.setAttribute('aria-label', 'Poise, Today');
      brand.innerHTML = BRAND_SVG;
    } else {
      const parentTab = cfg.tab === 'sources' ? 'today' : cfg.tab;
      brand.className = 'brand is-back';
      brand.href = `#/${parentTab}`;
      brand.setAttribute('aria-label', `Back to ${TAB_LABEL[parentTab]}`);
      brand.innerHTML = `${ico('back', 18)}<span>${TAB_LABEL[parentTab]}</span>`;
    }
  }

  $$('.primary-nav .navlink').forEach((a) => {
    const on = a.dataset.tab === cfg.tab;
    a.classList.toggle('sel', on);
    if (on) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  const sp = $('#srcpill');
  if (sp) {
    const onSrc = cfg.tab === 'sources';
    sp.classList.toggle('sel', onSrc);
    if (onSrc) sp.setAttribute('aria-current', 'page');
    else sp.removeAttribute('aria-current');
  }

  if (D.empty && cfg.tab !== 'sources' && cfg.tab !== 'coach') {
    $('#view').innerHTML = `<div class="empty-state"><p>No health data yet.</p><div style="margin-top:14px">${ctaLink('#/sources', 'Connect a data source')}</div></div>`;
  } else {
    cfg.fn();
  }

  PS.attachGlobalInteraction($('#view'));
  updateStatusPill();

  if (motion && !_wasKeyboard && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const body = $('.page-body', $('#view'));
    if (body && body.animate) {
      body.animate([{ transform: 'translateY(5px)', opacity: 0.55 }, { transform: 'none', opacity: 1 }], { duration: 170, easing: 'cubic-bezier(.23,1,.32,1)' });
    }
  }
  if (!keepScroll) window.scrollTo(0, 0);
}

window.addEventListener('hashchange', () => { PS.resetCursors(); render(); });

// Keep form drafts intact. Only views with breakpoint-dependent plot markup need a rebuild.
let resizeFrame;
for (const breakpoint of [360, 760]) {
  matchMedia(`(max-width: ${breakpoint}px)`).addEventListener('change', () => {
    cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => {
      if (document.querySelector('.ring, #forestList, #sleepTimelineMount, #ageSpectrum')) {
        render({ keepScroll: true, motion: false });
      }
    });
  });
}

// Boot
(async function boot() {
  try {
    await load();
    render({ motion: false });
  } catch (err) {
    if (err.message !== 'auth') {
      $('#view').innerHTML = `<div class="empty-state"><p>Could not load Poise (${esc(err.message)}).</p><button type="button" class="btn compact" style="margin-top:12px" onclick="location.reload()">Retry</button></div>`;
    }
  }
})();
