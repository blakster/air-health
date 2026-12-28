'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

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

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => { res.set('X-Frame-Options', 'SAMEORIGIN'); res.set('Referrer-Policy', 'no-referrer'); next(); });

app.get('/healthz', (req, res) => res.json({ ok: true }));
app.post('/api/login', (req, res) => {
  const ip = req.socket.remoteAddress || 'x';
  const a = attempts.get(ip) || { n: 0, t: Date.now() };
  if (Date.now() - a.t > 15 * 60000) { a.n = 0; a.t = Date.now(); }
  if (a.n >= 10) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const given = String(req.body?.passcode || '').trim();
  const ok = given.length === PASSCODE.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(PASSCODE));
  if (!ok) { a.n++; attempts.set(ip, a); return res.status(401).json({ error: 'Wrong passcode' }); }
  attempts.delete(ip);
  res.set('Set-Cookie', `fa_session=${makeToken()}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 86400}`);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => { res.set('Set-Cookie', 'fa_session=; HttpOnly; Path=/; Max-Age=0'); res.json({ ok: true }); });

app.get('/vendor/chart.umd.min.js', (req, res) => res.sendFile('node_modules/chart.js/dist/chart.umd.min.js', { root: __dirname }));
app.get(['/login', '/login.html'], (req, res) => res.sendFile('public/login.html', { root: __dirname }));
app.get('/styles.css', (req, res) => res.sendFile('public/styles.css', { root: __dirname }));
app.get('/favicon.svg', (req, res) => res.sendFile('public/favicon.svg', { root: __dirname }));
app.use('/fonts', express.static(path.join(__dirname, 'public', 'fonts'), { maxAge: '30d', immutable: true }));

// Everything below requires a session.
app.use((req, res, next) => {
  if (validToken(cookies(req).fa_session)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'auth' });
  return res.redirect('/login');
});
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));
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

app.get('/api/dashboard', (req, res) => {
  const ds = store.active();
  const a = analytics.build(ds, effectiveSettings(ds));
  res.json({ ...a, status: effectiveStatus(ds), coach: coach.status(), sources: effectiveSources(ds) });
});
app.get('/api/status', (req, res) => res.json({ status: store.status(), coach: coach.status(), sources: sources.list(), settings: store.settings() }));
app.post('/api/settings', (req, res) => res.json(store.updateSettings(req.body || {})));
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
    const curDs = store.active().isSample ? 'sample' : 'real';
    const tag = store.setDayTag(date, { sick, habits }, { isSample: curDs === 'sample' });
    res.json({ ok: true, date, tag, dataset: curDs, clearGen: store.getClearGeneration() });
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
  res.json(payload);
});
app.get('/api/export.csv', (req, res) => {
  const ds = store.active();
  const a = analytics.build(ds, effectiveSettings(ds));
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
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="poise-${a.isSample ? 'sample' : 'data'}.csv"`);
  res.send(lines.join('\n') + '\n');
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
app.get('/api/intraday', (req, res) => res.json(intradayDays()));
app.get('/api/intraday/:date', (req, res) => {
  const { sample, dates } = intradayDays(); const d = req.params.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !dates.includes(d)) return res.status(404).json({ error: 'no intraday data for that day' });
  if (sample) { const row = store.active().days[d] || {}; return res.json(intraday.sampleDay(d, row.resting_hr || 60)); }
  res.set('Cache-Control', 'private, max-age=60'); res.json(intraday.get(store.DATA_DIR, d));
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

async function retainRaw(list) {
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
    if (parsed.manifest) {
      try {
        await fs.promises.writeFile(path.join(store.DATA_DIR, 'last-import-manifest.json'), JSON.stringify({ at: new Date().toISOString(), report: { ...parsed.report, skipped: undefined }, files: parsed.manifest }, null, 1), { mode: 0o600 });
      } catch {}
      delete parsed.manifest;
    }
    if (n && parsed.intraday) { try { parsed.report.intradaySaved = intraday.save(store.DATA_DIR, parsed.intraday); } catch (e) { console.warn('intraday save failed:', e.message); } }
    delete parsed.intraday;
    if (n) { try { await retainRaw(list); } catch (e) { console.warn('could not keep raw export:', e.message); } }
    if (n) store.mergeReal(parsed, { source: 'takeout-upload', files: files.length, days: n, range: parsed.report.dateRange, byType: parsed.report.byType });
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
  const ds = store.active();
  const a = analytics.build(ds, effectiveSettings(ds));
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
  const ds = store.active();
  const a = analytics.build(ds, effectiveSettings(ds));
  res.type('text/plain').send(coach.buildContext(a, req.query.q || ''));
});

app.use((err, req, res, next) => {
  if (err && err.code === 'STORE_CORRUPT') {
    return res.status(500).json({ error: err.message, code: 'STORE_CORRUPT', backup: err.backup ? path.basename(err.backup) : null });
  }
  return next(err);
});

app.get(/^\/(?!api\/).*/, (req, res) => res.sendFile('public/index.html', { root: __dirname }));

app.listen(PORT, HOST, () => console.log(`Poise dashboard on http://${HOST}:${PORT} (coach: ${coach.status().configured ? 'configured' : 'not configured'})`));
