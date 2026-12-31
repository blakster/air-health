'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

// Load .env (simple KEY=VALUE) without printing anything.
(function loadEnv() {
  const f = path.join(__dirname, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/); if (!m || line.trim().startsWith('#')) continue;
    if (process.env[m[1]] == null) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
})();

const express = require('express');
const multer = require('multer');
const intraday = require('./lib/intraday');
const store = require('./lib/store');
const analytics = require('./lib/analytics');
const coach = require('./lib/coach');
const sources = require('./lib/sources');
const { todayLocal } = require('./lib/util');

const PORT = +process.env.PORT || 4870;
const HOST = process.env.HOST || '0.0.0.0';

// ---- passcode auth (single user) ----
const passFile = path.join(store.DATA_DIR, '.passcode');
const secretFile = path.join(store.DATA_DIR, '.session-secret');
fs.mkdirSync(store.DATA_DIR, { recursive: true });
let PASSCODE = process.env.APP_PASSCODE;
if (!PASSCODE) {
  if (!fs.existsSync(passFile)) fs.writeFileSync(passFile, String(crypto.randomInt(100000, 999999)) + crypto.randomBytes(2).toString('hex') + '\n', { mode: 0o600 });
  PASSCODE = fs.readFileSync(passFile, 'utf8').trim();
}
if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
const SECRET = fs.readFileSync(secretFile, 'utf8').trim();
const sign = (v) => crypto.createHmac('sha256', SECRET).update(v).digest('hex');
function makeToken() { const exp = Date.now() + 30 * 864e5; return `${exp}.${sign(String(exp))}`; }
function validToken(t) { if (!t) return false; const [exp, sig] = t.split('.'); if (!exp || !sig || +exp < Date.now()) return false; const good = sign(exp); return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good)); }
function cookies(req) { return Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=').map(decodeURIComponent)).filter((x) => x[0])); }
const attempts = new Map();
const ATTEMPT_WINDOW_MS = 15 * 60000;
const MAX_ATTEMPTS_ENTRIES = 1000;
function pruneAttempts(now) {
  for (const [k, v] of attempts) {
    if (now - v.t > ATTEMPT_WINDOW_MS) attempts.delete(k);
  }
  while (attempts.size >= MAX_ATTEMPTS_ENTRIES) {
    const oldest = attempts.keys().next().value;
    if (oldest === undefined) break;
    attempts.delete(oldest);
  }
}

// ---- HTTP compression, strong ETags & static asset pre-compression ----
function acceptsEncoding(header, enc) {
  if (!header) return false;
  const re = new RegExp(`(?:^|,\\s*)${enc}(?:\\s*;\\s*q=([0-9.]+))?(?:\\s*,|$)`, 'i');
  const m = re.exec(header);
  if (!m) return false;
  return m[1] === undefined || parseFloat(m[1]) > 0;
}
function pickEncoding(req) {
  const ae = String(req.headers['accept-encoding'] || '');
  if (acceptsEncoding(ae, 'br')) return 'br';
  if (acceptsEncoding(ae, 'gzip')) return 'gzip';
  return 'identity';
}
function matchesEtag(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  const raw = String(ifNoneMatch).trim();
  if (raw === '*' || raw === etag) return true;
  const stripWeak = (t) => t.replace(/^W\//i, '').trim();
  const target = stripWeak(etag);
  for (const part of raw.split(',')) {
    const tok = stripWeak(part);
    if (tok === '*' || tok === target) return true;
  }
  return false;
}
function strongEtag(buf) {
  return `"${crypto.createHash('sha256').update(buf).digest('base64url').slice(0, 24)}"`;
}
function compressBufferSync(buf, enc, { brQuality = 4, gzLevel = 6 } = {}) {
  if (enc === 'br') {
    return zlib.brotliCompressSync(buf, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: brQuality,
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
      },
    });
  }
  if (enc === 'gzip') return zlib.gzipSync(buf, { level: gzLevel });
  return buf;
}
function sendCompressedBuffer(req, res, rawBuf, { contentType, cacheControl, etag, asyncThreshold = 65536, brQuality = 4, gzLevel = 6 } = {}) {
  res.vary('Accept-Encoding');
  if (cacheControl) res.set('Cache-Control', cacheControl);
  if (etag) {
    res.set('ETag', etag);
    if (matchesEtag(req.headers['if-none-match'], etag)) return res.status(304).end();
  }
  const enc = rawBuf.length >= 256 ? pickEncoding(req) : 'identity';
  if (enc === 'identity') {
    if (contentType) res.set('Content-Type', contentType);
    res.set('Content-Length', String(rawBuf.length));
    return res.end(rawBuf);
  }
  if (rawBuf.length >= asyncThreshold) {
    const onDone = (err, out) => {
      if (res.destroyed || res.writableEnded) return;
      const body = err ? rawBuf : out;
      if (contentType) res.set('Content-Type', contentType);
      if (!err) res.set('Content-Encoding', enc);
      res.set('Content-Length', String(body.length));
      res.end(body);
    };
    if (enc === 'br') {
      zlib.brotliCompress(rawBuf, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: brQuality,
          [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
        },
      }, onDone);
    } else {
      zlib.gzip(rawBuf, { level: gzLevel }, onDone);
    }
    return undefined;
  }
  const body = compressBufferSync(rawBuf, enc, { brQuality, gzLevel });
  if (contentType) res.set('Content-Type', contentType);
  res.set('Content-Encoding', enc);
  res.set('Content-Length', String(body.length));
  return res.end(body);
}
function sendCompressedJson(req, res, obj, opts = {}) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  return sendCompressedBuffer(req, res, buf, { contentType: 'application/json; charset=utf-8', ...opts });
}

const staticAssetCache = new Map();
function staticFileSig(absPath) {
  try {
    const st = fs.statSync(absPath);
    return `${st.dev}:${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  } catch { return null; }
}
function serveStaticAsset(relPath, contentType, cacheControl) {
  const absPath = path.join(__dirname, relPath);
  return (req, res, next) => {
    const sig = staticFileSig(absPath);
    if (!sig) return next();
    let entry = staticAssetCache.get(absPath);
    if (!entry || entry.sig !== sig) {
      let rawBuf;
      try { rawBuf = fs.readFileSync(absPath); } catch { return next(); }
      entry = { sig, rawBuf, gzBuf: null, brBuf: null, etag: strongEtag(rawBuf) };
      staticAssetCache.set(absPath, entry);
    }
    res.vary('Accept-Encoding');
    if (cacheControl) res.set('Cache-Control', cacheControl);
    res.set('ETag', entry.etag);
    if (matchesEtag(req.headers['if-none-match'], entry.etag)) return res.status(304).end();
    const enc = entry.rawBuf.length >= 256 ? pickEncoding(req) : 'identity';
    let body = entry.rawBuf;
    if (enc === 'br') {
      if (!entry.brBuf) entry.brBuf = compressBufferSync(entry.rawBuf, 'br', { brQuality: 6 });
      body = entry.brBuf;
      res.set('Content-Encoding', 'br');
    } else if (enc === 'gzip') {
      if (!entry.gzBuf) entry.gzBuf = compressBufferSync(entry.rawBuf, 'gzip', { gzLevel: 6 });
      body = entry.gzBuf;
      res.set('Content-Encoding', 'gzip');
    }
    res.set('Content-Type', contentType);
    res.set('Content-Length', String(body.length));
    return res.end(body);
  };
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => { res.set('X-Frame-Options', 'SAMEORIGIN'); res.set('Referrer-Policy', 'no-referrer'); next(); });

app.get('/healthz', (req, res) => res.json({ ok: true }));
app.post('/api/login', (req, res) => {
  const now = Date.now();
  const ip = req.socket.remoteAddress || 'x';
  const a = attempts.get(ip) || { n: 0, t: now };
  if (now - a.t > ATTEMPT_WINDOW_MS) { a.n = 0; a.t = now; }
  if (a.n >= 10) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const given = String(req.body?.passcode || '').trim();
  const ok = given.length === PASSCODE.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(PASSCODE));
  if (!ok) {
    a.n++;
    if (!attempts.has(ip) && attempts.size >= MAX_ATTEMPTS_ENTRIES) pruneAttempts(now);
    attempts.set(ip, a);
    return res.status(401).json({ error: 'Wrong passcode' });
  }
  attempts.delete(ip);
  res.set('Set-Cookie', `fa_session=${makeToken()}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 86400}`);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => { res.set('Set-Cookie', 'fa_session=; HttpOnly; Path=/; Max-Age=0'); res.json({ ok: true }); });

app.get('/vendor/chart.umd.min.js', serveStaticAsset('node_modules/chart.js/dist/chart.umd.min.js', 'application/javascript; charset=utf-8', 'public, max-age=3600'));
app.get(['/login', '/login.html'], serveStaticAsset('public/login.html', 'text/html; charset=utf-8', 'no-cache'));
app.get('/styles.css', serveStaticAsset('public/styles.css', 'text/css; charset=utf-8', 'public, max-age=3600'));
app.get('/favicon.svg', serveStaticAsset('public/favicon.svg', 'image/svg+xml; charset=utf-8', 'public, max-age=3600'));
app.use('/fonts', express.static(path.join(__dirname, 'public', 'fonts'), { maxAge: '30d', immutable: true }));

// Everything below requires a session.
app.use((req, res, next) => {
  if (validToken(cookies(req).fa_session)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'auth' });
  return res.redirect('/login');
});
const serveIndexHtml = serveStaticAsset('public/index.html', 'text/html; charset=utf-8', 'no-cache');
app.get(['/', '/index.html'], serveIndexHtml);
app.get('/app.js', serveStaticAsset('public/app.js', 'application/javascript; charset=utf-8', 'public, max-age=3600'));
app.get('/poolside.js', serveStaticAsset('public/poolside.js', 'application/javascript; charset=utf-8', 'public, max-age=3600'));
app.get('/vendor/marked.min.js', serveStaticAsset('public/vendor/marked.min.js', 'application/javascript; charset=utf-8', 'public, max-age=3600'));
app.get('/vendor/purify.min.js', serveStaticAsset('public/vendor/purify.min.js', 'application/javascript; charset=utf-8', 'public, max-age=3600'));
app.get('/vendor/health-icons.svg', serveStaticAsset('public/vendor/health-icons.svg', 'image/svg+xml; charset=utf-8', 'public, max-age=3600'));
app.use(express.static(path.join(__dirname, 'public'), { index: false, maxAge: '1h' }));
const googleHealthApi = require('./lib/sources/googleHealthApi');
app.use(googleHealthApi.privateRouter()); // Google Health API v4 OAuth + live sync

function effectiveSettings(ds) {
  const st = store.settings();
  if (!ds.isSample) return st;
  return {
    stepGoal: st.stepGoal,
    sleepGoalMinutes: st.sleepGoalMinutes,
    displayName: 'there',
    age: null,
    sex: '',
  };
}
function effectiveSources(ds) {
  const list = sources.list();
  if (!ds.isSample) return list;
  return list.map((s) => (s.id === 'google-health-api'
    ? { ...s, note: s.configured ? 'Connected (hidden in sample mode).' : s.note }
    : s));
}

function effectiveStatus(ds) {
  const st = store.status();
  if (!ds.isSample) return st;
  return { ...st, accountKey: 'local' };
}

let analyticsCache = null;
let dashboardCache = null;

function getCachedAnalytics() {
  const rev = store.revision();
  const today = todayLocal();
  const key = `${rev}|${today}`;
  if (analyticsCache && analyticsCache.key === key) return analyticsCache;
  const ds = store.active();
  const a = analytics.build(ds, effectiveSettings(ds));
  analyticsCache = { key, rev, today, ds, analytics: a };
  return analyticsCache;
}

app.get('/api/dashboard', (req, res) => {
  const rev = store.revision();
  const today = todayLocal();
  const ds = store.active();
  const coachStatus = coach.status();
  const effSources = effectiveSources(ds);
  const key = `${rev}|${today}|${JSON.stringify(coachStatus)}|${JSON.stringify(effSources)}`;

  let entry = dashboardCache;
  if (!entry || entry.key !== key) {
    const { analytics: a } = getCachedAnalytics();
    const payload = { ...a, status: effectiveStatus(ds), coach: coachStatus, sources: effSources };
    const jsonBuf = Buffer.from(JSON.stringify(payload), 'utf8');
    entry = { key, analytics: a, jsonBuf, gzBuf: null, brBuf: null, etag: strongEtag(jsonBuf) };
    dashboardCache = entry;
  }

  res.vary('Accept-Encoding');
  res.set('Cache-Control', 'private, no-cache');
  res.set('ETag', entry.etag);
  if (matchesEtag(req.headers['if-none-match'], entry.etag)) {
    return res.status(304).end();
  }

  const enc = pickEncoding(req);
  let body = entry.jsonBuf;
  if (enc === 'br') {
    if (!entry.brBuf) entry.brBuf = compressBufferSync(entry.jsonBuf, 'br', { brQuality: 4 });
    body = entry.brBuf;
    res.set('Content-Encoding', 'br');
  } else if (enc === 'gzip') {
    if (!entry.gzBuf) entry.gzBuf = compressBufferSync(entry.jsonBuf, 'gzip', { gzLevel: 6 });
    body = entry.gzBuf;
    res.set('Content-Encoding', 'gzip');
  }
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.set('Content-Length', String(body.length));
  return res.end(body);
});
app.get('/api/status', (req, res) => sendCompressedJson(req, res, { status: store.status(), coach: coach.status(), sources: sources.list(), settings: store.settings() }));
app.post('/api/settings', (req, res) => {
  const ds = store.active();
  const prevEff = { ...effectiveSettings(ds) };
  const saved = store.updateSettings(req.body || {});
  const nextEff = { ...effectiveSettings(ds) };
  const delta = analytics.buildSettingsDelta(ds, prevEff, nextEff);
  sendCompressedJson(req, res, { ...saved, effectiveSettings: nextEff, delta });
});
function assertDatasetGuard(body) {
  const { expectedDataset, clearGen, accountKey } = body || {};
  const st = store.status();
  const curDs = st.active;
  const curGen = st.clearGen;
  const curAcct = st.accountKey;
  if (expectedDataset !== 'sample' && expectedDataset !== 'real') {
    return 'Missing dataset context. Reload before retrying.';
  }
  if (typeof clearGen !== 'number' || !Number.isInteger(clearGen) || clearGen !== curGen) {
    return 'Data was cleared or reset. Reload before retrying.';
  }
  if (expectedDataset !== curDs) {
    return 'Active dataset changed. Reload before retrying.';
  }
  if (curDs === 'real' && (typeof accountKey !== 'string' || accountKey !== curAcct)) {
    return 'Active account changed. Reload before retrying.';
  }
  return null;
}

app.post('/api/day-tag', (req, res) => {
  try {
    const conflict = assertDatasetGuard(req.body);
    if (conflict) return res.status(409).json({ error: conflict, code: 'DATASET_CONFLICT' });
    const { date, sick, habits } = req.body || {};
    const prevDs = store.active();
    const curDs = prevDs.isSample ? 'sample' : 'real';
    const prevTag = prevDs.tags && prevDs.tags[date];
    const prevSick = !!(prevTag && prevTag.sick);
    const tag = store.setDayTag(date, { sick, habits }, { isSample: curDs === 'sample' });
    const sickChanged = prevSick !== !!(tag && tag.sick);
    const resp = { ok: true, date, tag, dataset: curDs, clearGen: store.getClearGeneration() };
    if (sickChanged) {
      const ds = store.active();
      const a = analytics.build(ds, effectiveSettings(ds));
      if (!a.empty) {
        resp.impacts = a.impacts;
        resp.delta = {
          rows: a.rows.filter((r) => r.date >= date),
          flags: a.flags,
          recentFlags: a.recentFlags,
          sleepPlanner: a.sleepPlanner,
          sleepScore: a.sleepScore,
          fitnessAge: a.fitnessAge,
          weekly: a.weekly,
          summary: a.summary,
        };
      }
    }
    res.json(resp);
  } catch (e) {
    res.status(400).json({ error: e.message || 'bad_tag' });
  }
});
app.get('/api/export.json', (req, res) => {
  const ds = store.active();
  const payload = {
    exportedAt: new Date().toISOString(),
    isSample: ds.isSample,
    settings: effectiveSettings(ds),
    days: ds.days,
    sleep: ds.sleep,
    exercises: ds.exercises || [],
    tags: ds.tags || {},
  };
  res.set('Content-Disposition', `attachment; filename="poise-${ds.isSample ? 'sample' : 'data'}.json"`);
  return sendCompressedJson(req, res, payload);
});
app.get('/api/export.csv', (req, res) => {
  const { analytics: a } = getCachedAnalytics();
  const cols = ['date', 'recovery', 'recovery_src', 'readiness', 'readiness_state', 'strain', 'acwr', 'steps', 'distance_km', 'calories', 'active_minutes', 'azm', 'resting_hr', 'hrv', 'spo2_avg', 'breathing_rate', 'skin_temp_c', 'vo2_max', 'sleep_minutes', 'sleep_perf', 'sleep_debt', 'sleep_deep', 'sleep_light', 'sleep_rem', 'sleep_wake', 'sleep_score', 'bedtime', 'waketime'];
  const csvEsc = (v) => {
    if (v == null) return '';
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const fmtHabits = (tag) => {
    if (!tag || !tag.habits) return '';
    if (Array.isArray(tag.habits)) return tag.habits.join(';');
    return Object.entries(tag.habits)
      .filter(([, v]) => v === true || v === false)
      .map(([k, v]) => `${k}=${v ? 'yes' : 'no'}`)
      .join(';');
  };
  const lines = [cols.concat(['sick', 'habits']).join(',')];
  for (const r of (a.rows || [])) {
    const vals = cols.map((c) => csvEsc(r[c]));
    vals.push(r.tag && r.tag.sick ? 'true' : '', csvEsc(fmtHabits(r.tag)));
    lines.push(vals.join(','));
  }
  res.set('Content-Disposition', `attachment; filename="poise-${a.isSample ? 'sample' : 'data'}.csv"`);
  return sendCompressedBuffer(req, res, Buffer.from(lines.join('\n') + '\n', 'utf8'), { contentType: 'text/csv; charset=utf-8' });
});
app.post('/api/source', (req, res) => { store.setActive(req.body?.active); res.json(store.status()); });
app.post('/api/clear-real', (req, res) => {
  store.clearReal();
  intraday.clear(store.DATA_DIR);
  if (googleHealthApi.pauseAutoSync) googleHealthApi.pauseAutoSync();
  fs.rmSync(RAW_DIR, { recursive: true, force: true });
  fs.rmSync(path.join(store.DATA_DIR, 'last-import-manifest.json'), { force: true });
  res.json(store.status());
});

// Intraday heart rate, one file per day, loaded on demand (behind the session check above).
function intradayDays() {
  const st = store.status();
  if (st.active === 'real') return { sample: false, dates: intraday.list(store.DATA_DIR) };
  const rows = Object.values(store.active().days || {}).filter((r) => r.resting_hr != null).map((r) => r.date).sort();
  return { sample: true, dates: rows.slice(-7) };
}
app.get('/api/intraday', (req, res) => sendCompressedJson(req, res, intradayDays()));
app.get('/api/intraday/:date', (req, res) => {
  const d = req.params.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return res.status(404).json({ error: 'no intraday data for that day' });
  const ds = store.active();
  if (ds.isSample) {
    const { dates } = intradayDays();
    if (!dates.includes(d)) return res.status(404).json({ error: 'no intraday data for that day' });
    const row = ds.days[d] || {};
    return sendCompressedJson(req, res, intraday.sampleDay(d, row.resting_hr || 60));
  }
  const day = intraday.get(store.DATA_DIR, d);
  if (!day) return res.status(404).json({ error: 'no intraday data for that day' });
  return sendCompressedJson(req, res, day, { cacheControl: 'private, max-age=60', brQuality: 1, gzLevel: 1 });
});

/**
 * Keep the latest successfully imported raw export in data/takeout-raw/ (dir 0700, files 0600) so it can be
 * re-parsed later without asking for a new upload. The previous copy is replaced only after the new one is staged.
 * Uses async rename() on the same filesystem (falling back to async copyFile on EXDEV) and async cleanup of the
 * previous RAW_DIR so multi-hundred-MB uploads complete without stalling the event loop.
 */
const RAW_DIR = path.join(store.DATA_DIR, 'takeout-raw');
const upDir = path.join(store.DATA_DIR, '.tmp-uploads');
fs.mkdirSync(upDir, { recursive: true, mode: 0o700 });

const STALE_TMP_MS = 60 * 60 * 1000; // 1 hour
async function cleanupStaleUploads() {
  const cutoff = Date.now() - STALE_TMP_MS;
  try {
    const entries = await fs.promises.readdir(upDir, { withFileTypes: true });
    for (const e of entries) {
      const p = path.join(upDir, e.name);
      try {
        const st = await fs.promises.lstat(p);
        if (st.mtimeMs < cutoff) await fs.promises.rm(p, { recursive: true, force: true });
      } catch {}
    }
  } catch {}
  try {
    const entries = await fs.promises.readdir(store.DATA_DIR, { withFileTypes: true });
    for (const e of entries) {
      if (!/^takeout-raw\.(new|old)-/.test(e.name)) continue;
      const p = path.join(store.DATA_DIR, e.name);
      try {
        const st = await fs.promises.lstat(p);
        if (st.mtimeMs < cutoff) await fs.promises.rm(p, { recursive: true, force: true });
      } catch {}
    }
  } catch {}
}
cleanupStaleUploads().catch(() => {});
const staleCleanupTimer = setInterval(() => { cleanupStaleUploads().catch(() => {}); }, STALE_TMP_MS);
if (staleCleanupTimer.unref) staleCleanupTimer.unref();

async function moveOrCopyFile(src, dst) {
  try {
    await fs.promises.rename(src, dst);
  } catch (e) {
    if (e && e.code === 'EXDEV') {
      await fs.promises.copyFile(src, dst);
    } else {
      throw e;
    }
  }
}

let rawRetainQueue = Promise.resolve();
function retainRaw(list, expectedClearGen) {
  const run = () => retainRawUnlocked(list, expectedClearGen);
  const p = rawRetainQueue.then(run, run);
  rawRetainQueue = p.catch(() => {});
  return p;
}

async function retainRawUnlocked(list, expectedClearGen) {
  if (expectedClearGen !== undefined && expectedClearGen !== store.getClearGeneration()) return false;
  const tag = `${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const stage = `${RAW_DIR}.new-${tag}`;
  const oldDir = `${RAW_DIR}.old-${tag}`;
  await fs.promises.mkdir(stage, { recursive: true, mode: 0o700 });
  const madeDirs = new Set([stage]);
  try {
    for (const f of list) {
      const rel = String(f.relPath || path.basename(f.path)).replace(/\\/g, '/').split('/').filter((x) => x && x !== '.' && x !== '..').join('/') || path.basename(f.path);
      const dst = path.join(stage, rel);
      if (!dst.startsWith(stage + path.sep)) continue;
      const dir = path.dirname(dst);
      if (!madeDirs.has(dir)) {
        await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
        madeDirs.add(dir);
      }
      await moveOrCopyFile(f.path, dst);
      await fs.promises.chmod(dst, 0o600);
    }
    await fs.promises.writeFile(path.join(stage, '.retained.json'), JSON.stringify({ at: new Date().toISOString(), files: list.length }), { mode: 0o600 });
    let movedOld = false;
    try {
      await fs.promises.rename(RAW_DIR, oldDir);
      movedOld = true;
    } catch (e) {
      if (!e || e.code !== 'ENOENT') throw e;
    }
    try {
      await fs.promises.rename(stage, RAW_DIR);
      await fs.promises.chmod(RAW_DIR, 0o700);
    } catch (e) {
      if (movedOld) { try { await fs.promises.rename(oldDir, RAW_DIR); } catch {} }
      throw e;
    }
    if (movedOld) {
      fs.promises.rm(oldDir, { recursive: true, force: true }).catch(() => {});
    }
  } catch (e) {
    await fs.promises.rm(stage, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

const upload = multer({ dest: upDir, limits: { fileSize: 4 * 1024 ** 3, files: 20000 } });
const uploadFilesMiddleware = upload.array('files');
function handleUploadMiddleware(req, res, next) {
  uploadFilesMiddleware(req, res, (err) => {
    if (!err) return next();
    const partial = req.files || [];
    for (const f of partial) fs.promises.rm(f.path, { force: true }).catch(() => {});
    if (res.headersSent || res.writableEnded || req.aborted || res.destroyed) return;
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    res.status(status).json({ error: err.message || 'Upload failed' });
  });
}

app.post('/api/upload', (req, _res, next) => { req._uploadClearGen = store.getClearGeneration(); next(); }, handleUploadMiddleware, async (req, res) => {
  const files = req.files || [];
  let rel = req.body?.paths; if (typeof rel === 'string') rel = [rel];
  try {
    if (!files.length) return res.status(400).json({ error: 'No files received' });
    const list = files.map((f, i) => ({ path: f.path, relPath: (rel && rel[i]) || f.originalname }));
    const parsed = await sources.sources['takeout-upload'].importFiles(list, { intradayUtc: process.env.INTRADAY_UTC !== 'false' });
    if (req.aborted || res.destroyed) return;
    if (req._uploadClearGen !== store.getClearGeneration()) {
      return res.status(409).json({ error: 'Data was cleared while this upload was processing. Upload again to import.', code: 'UPLOAD_STALE' });
    }
    const n = Object.keys(parsed.days).length;
    if (n) {
      if (req._uploadClearGen !== store.getClearGeneration()) {
        return res.status(409).json({ error: 'Data was cleared while this upload was processing. Upload again to import.', code: 'UPLOAD_STALE' });
      }
      try { await retainRaw(list, req._uploadClearGen); } catch (e) { console.warn('could not keep raw export:', e.message); }
      if (req._uploadClearGen !== store.getClearGeneration()) {
        return res.status(409).json({ error: 'Data was cleared while this upload was processing. Upload again to import.', code: 'UPLOAD_STALE' });
      }
      if (parsed.manifest) {
        try {
          await fs.promises.writeFile(path.join(store.DATA_DIR, 'last-import-manifest.json'), JSON.stringify({ at: new Date().toISOString(), report: { ...parsed.report, skipped: undefined }, files: parsed.manifest }, null, 1), { mode: 0o600 });
        } catch {}
        delete parsed.manifest;
      }
      if (req._uploadClearGen !== store.getClearGeneration()) {
        return res.status(409).json({ error: 'Data was cleared while this upload was processing. Upload again to import.', code: 'UPLOAD_STALE' });
      }
      if (parsed.intraday) { try { parsed.report.intradaySaved = intraday.save(store.DATA_DIR, parsed.intraday); } catch (e) { console.warn('intraday save failed:', e.message); } }
      delete parsed.intraday;
      store.mergeReal(parsed, { source: 'takeout-upload', files: files.length, days: n, range: parsed.report.dateRange, byType: parsed.report.byType });
    } else {
      delete parsed.manifest;
      delete parsed.intraday;
    }
    if (!res.headersSent && !res.writableEnded) res.json({ ok: n > 0, report: parsed.report, status: store.status() });
  } catch (e) {
    if (!res.headersSent && !res.writableEnded) res.status(500).json({ error: e.message });
  } finally {
    // Clean any remaining multer temp copies (renamed files are already moved; force:true ignores ENOENT)
    await Promise.allSettled(files.map((f) => fs.promises.rm(f.path, { force: true })));
  }
});


const coachOAuth = require('./lib/coachOAuth');
const coachSecrets = require('./lib/coachSecrets');

app.get('/api/coach/auth', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ coach: coach.status() });
});
app.post('/api/coach/auth/start', async (req, res) => {
  try {
    const started = await coachOAuth.startDeviceFlow();
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, ...started, coach: coach.status() });
  } catch (e) {
    res.status(e.status && e.status >= 400 && e.status < 600 ? e.status : 502).json({ error: e.message, coach: coach.status() });
  }
});
app.get('/api/coach/auth/poll', async (req, res) => {
  try {
    const result = await coachOAuth.pollDeviceFlow();
    res.set('Cache-Control', 'no-store');
    res.json({ ...result, coach: coach.status() });
  } catch (e) {
    res.status(502).json({ status: 'error', error: e.message, coach: coach.status() });
  }
});
app.post('/api/coach/auth/disconnect', (req, res) => {
  coachOAuth.disconnect();
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, coach: coach.status() });
});
app.post('/api/coach/auth/cancel', (req, res) => {
  coachOAuth.cancelPending();
  res.json({ ok: true, coach: coach.status() });
});
app.post('/api/coach/secrets', (req, res) => {
  try {
    const st = coachSecrets.save(req.body || {});
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, apikey: st, coach: coach.status() });
  } catch (e) {
    res.status(e.code === 'BAD_PROVIDER' || e.code === 'BAD_KEY' ? 400 : 500).json({ error: e.message, coach: coach.status() });
  }
});
app.post('/api/coach/prefer', (req, res) => {
  const prefer = req.body?.prefer;
  if (prefer !== 'oauth' && prefer !== 'apikey') return res.status(400).json({ error: 'prefer must be oauth or apikey' });
  coachSecrets.setPrefer(prefer);
  res.json({ ok: true, coach: coach.status() });
});
app.post('/api/coach/secrets/clear', (req, res) => {
  coachSecrets.clearKeys();
  res.json({ ok: true, coach: coach.status() });
});

app.post('/api/coach', async (req, res) => {
  const conflict = assertDatasetGuard(req.body);
  if (conflict) return res.status(409).json({ error: conflict, code: 'DATASET_CONFLICT' });
  const { analytics: a } = getCachedAnalytics();
  try { res.json(await coach.ask(a, req.body?.messages || [])); }
  catch (e) {
    const code = e.code === 'NOT_CONFIGURED' ? 503 : (e.code === 'TIER_GATE' ? 403 : 502);
    res.status(code).json({ error: e.message, coach: coach.status() });
  }
});
app.get('/api/coach/context', (req, res) => {
  const rawGen = req.query.clearGen;
  const parsedGen = typeof rawGen === 'string' && /^\d+$/.test(rawGen) ? Number(rawGen) : null;
  const conflict = assertDatasetGuard({
    expectedDataset: req.query.expectedDataset,
    clearGen: parsedGen,
    accountKey: req.query.accountKey,
  });
  if (conflict) return res.status(409).json({ error: conflict, code: 'DATASET_CONFLICT' });
  const { analytics: a } = getCachedAnalytics();
  res.type('text/plain').send(coach.buildContext(a, req.query.q || ''));
});

app.use((err, req, res, next) => {
  if (err && err.code === 'STORE_CORRUPT') {
    return res.status(500).json({ error: err.message, code: 'STORE_CORRUPT', backup: err.backup ? path.basename(err.backup) : null });
  }
  return next(err);
});

app.get(/^\/(?!api\/).*/, serveIndexHtml);

app.listen(PORT, HOST, () => console.log(`Poise dashboard on http://${HOST}:${PORT} (coach: ${coach.status().configured ? 'configured' : 'not configured'})`));
