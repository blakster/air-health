'use strict';
// Tiny JSON file store. Keeps the SAMPLE dataset and the user's REAL (uploaded/live) dataset separate.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { generateSample } = require('./sample');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'store.json');

function blank() {
  return {
    version: 1,
    active: 'sample',
    settings: {
      stepGoal: 10000,
      sleepGoalMinutes: 450,
      displayName: process.env.DISPLAY_NAME || 'there',
      age: null,
      sex: '',
    },
    tags: {}, // { 'YYYY-MM-DD': { sick: boolean, habits: { [id]: boolean } | string[] } }
    sampleTags: {}, // persisted separately from real tags so sample check-ins survive restarts cleanly
    account: null, // { provider: 'google', sub: string, email: string }
    clearGen: 0,
    real: { days: {}, sleep: [], exercises: [], imports: [], updatedAt: null },
  };
}
let state = null;
let sampleCache = null;
let corruptErrorCache = null;
let corruptStatSig = null;
let corruptSha256 = null;
let rev = 0;
let realDaysCount = 0;
let realMinDate = null;
let realMaxDate = null;

function rebuildRealDaysSummary(daysObj) {
  let count = 0;
  let minD = null;
  let maxD = null;
  if (daysObj && typeof daysObj === 'object') {
    for (const d of Object.keys(daysObj)) {
      count++;
      if (minD === null || d < minD) minD = d;
      if (maxD === null || d > maxD) maxD = d;
    }
  }
  realDaysCount = count;
  realMinDate = minD;
  realMaxDate = maxD;
}

function isPlainObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

function validateStoreShape(parsed) {
  if (!isPlainObj(parsed)) throw new Error('Store root must be a JSON object');
  if (parsed.settings !== undefined && !isPlainObj(parsed.settings)) throw new Error('settings must be an object');
  if (parsed.account !== undefined && parsed.account !== null && !isPlainObj(parsed.account)) throw new Error('account must be an object or null');
  if (parsed.clearGen !== undefined && (!Number.isInteger(parsed.clearGen) || parsed.clearGen < 0)) throw new Error('clearGen must be a non-negative integer');
  if (parsed.tags !== undefined) {
    if (!isPlainObj(parsed.tags)) throw new Error('tags must be an object');
    for (const [k, v] of Object.entries(parsed.tags)) {
      if (!isPlainObj(v)) throw new Error(`tags[${k}] must be an object`);
    }
  }
  if (parsed.sampleTags !== undefined) {
    if (!isPlainObj(parsed.sampleTags)) throw new Error('sampleTags must be an object');
    for (const [k, v] of Object.entries(parsed.sampleTags)) {
      if (!isPlainObj(v)) throw new Error(`sampleTags[${k}] must be an object`);
    }
  }
  if (parsed.real !== undefined) {
    if (!isPlainObj(parsed.real)) throw new Error('real must be an object');
    if (parsed.real.days !== undefined) {
      if (!isPlainObj(parsed.real.days)) throw new Error('real.days must be an object');
      for (const [k, v] of Object.entries(parsed.real.days)) {
        if (!isPlainObj(v)) throw new Error(`real.days[${k}] must be an object`);
      }
    }
    if (parsed.real.sleep !== undefined) {
      if (!Array.isArray(parsed.real.sleep)) throw new Error('real.sleep must be an array');
      if (parsed.real.sleep.some((x) => !isPlainObj(x))) throw new Error('real.sleep entries must be objects');
    }
    if (parsed.real.exercises !== undefined) {
      if (!Array.isArray(parsed.real.exercises)) throw new Error('real.exercises must be an array');
      if (parsed.real.exercises.some((x) => !isPlainObj(x))) throw new Error('real.exercises entries must be objects');
    }
    if (parsed.real.imports !== undefined) {
      if (!Array.isArray(parsed.real.imports)) throw new Error('real.imports must be an array');
      if (parsed.real.imports.some((x) => !isPlainObj(x))) throw new Error('real.imports entries must be objects');
    }
  }
}

function statSig() {
  try {
    const st = fs.statSync(FILE);
    return `${st.dev}:${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  } catch (err) {
    return err && err.code === 'ENOENT' ? 'ENOENT' : null;
  }
}

function load() {
  if (state) return state;
  let prevCorruptErr = null;
  let prevCorruptSha = null;
  if (corruptErrorCache) {
    // Fast metadata check (dev/ino/mtime/ctime/size catches atomic replacements immediately without rereading the file).
    const sig = statSig();
    if (sig !== null && sig === corruptStatSig) throw corruptErrorCache;
    prevCorruptErr = corruptErrorCache;
    prevCorruptSha = corruptSha256;
    corruptErrorCache = null;
    corruptStatSig = null;
    corruptSha256 = null;
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const preSig = statSig();
  let raw;
  try {
    raw = fs.readFileSync(FILE, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      state = blank();
      rebuildRealDaysSummary(state.real.days);
      rev++;
      return state;
    }
    const e = new Error(`Unable to read store.json: ${err.message}`);
    e.code = 'STORE_CORRUPT';
    e.cause = err;
    throw e;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
    validateStoreShape(parsed);
  } catch (err) {
    const sha = crypto.createHash('sha256').update(raw).digest('hex');
    if (prevCorruptErr && prevCorruptSha === sha) {
      corruptErrorCache = prevCorruptErr;
      corruptStatSig = preSig;
      corruptSha256 = sha;
      throw prevCorruptErr;
    }
    let backup = null;
    let backupNote = 'Backup could not be written.';
    const candidate = `${FILE}.corrupt.${Date.now()}.${process.pid}`;
    try {
      fs.writeFileSync(candidate, raw, { flag: 'wx', mode: 0o600 });
      backup = candidate;
      backupNote = `Original preserved and backed up to ${path.basename(backup)}.`;
    } catch (bErr) {
      backupNote = `Original preserved; backup write failed (${bErr.message}).`;
    }
    const e = new Error(`store.json is corrupted (${err.message}). ${backupNote}`);
    e.code = 'STORE_CORRUPT';
    e.backup = backup;
    e.cause = err;
    corruptErrorCache = e;
    corruptStatSig = preSig;
    corruptSha256 = sha;
    throw e;
  }
  state = { ...blank(), ...parsed };
  state.settings = { ...blank().settings, ...(state.settings || {}) };
  if (!state.settings.displayName) state.settings.displayName = process.env.DISPLAY_NAME || 'there';
  if (!state.tags) state.tags = {};
  if (!state.sampleTags) state.sampleTags = {};
  if (!state.real) state.real = blank().real;
  if (!state.real.days) state.real.days = {};
  if (!state.real.sleep) state.real.sleep = [];
  if (!state.real.exercises) state.real.exercises = [];
  if (!state.real.imports) state.real.imports = [];
  if (!Number.isInteger(state.clearGen) || state.clearGen < 0) state.clearGen = 0;
  rebuildRealDaysSummary(state.real.days);
  rev++;
  return state;
}
function save() {
  if (!state) throw new Error('Refusing to save uninitialized store');
  validateStoreShape(state);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
  rev++;
}
function revision() { load(); return rev; }
function sample() { if (!sampleCache) sampleCache = generateSample(60); return sampleCache; }

/** Dataset currently shown in the UI, always tagged with whether it is sample data. */
function active() {
  const s = load();
  const hasReal = realDaysCount > 0;
  if (s.active === 'real' && hasReal) {
    return {
      isSample: false,
      days: s.real.days,
      sleep: s.real.sleep,
      exercises: s.real.exercises || [],
      tags: s.tags || {},
      meta: { imports: s.real.imports, updatedAt: s.real.updatedAt },
    };
  }
  const smp = sample();
  return {
    isSample: true,
    days: smp.days,
    sleep: smp.sleep,
    exercises: smp.exercises || [],
    tags: { ...(s.sampleTags || {}) },
    meta: { generated: true },
  };
}

function sessionKey(x) { return String(x.logId || `${x.date}|${x.start}`); }
function exerciseKey(x) { return String(x.id || `${x.date}|${x.start}|${x.type}`); }

/** Merge a normalised import into the real dataset (later imports win per field). */
function mergeReal(parsed, info) {
  const s = load();
  if (Array.isArray(parsed.clearSleepDates) && parsed.clearSleepDates.length) {
    const SLEEP_CLEAR_KEYS = ['sleep_minutes', 'time_in_bed', 'sleep_deep', 'sleep_light', 'sleep_rem', 'sleep_wake', 'sleep_efficiency', 'bedtime', 'waketime', 'sleep_stages', 'sleep_source'];
    for (const d of parsed.clearSleepDates) {
      const row = s.real.days[d];
      if (!row || (parsed.days && parsed.days[d] && parsed.days[d].sleep_minutes != null)) continue;
      if (row.sleep_source === 'google-health-api' || (row.sleep_minutes != null && row.sleep_minutes < 60)) {
        for (const k of SLEEP_CLEAR_KEYS) delete row[k];
      }
    }
  }
  for (const [date, row] of Object.entries(parsed.days || {})) {
    if (!Object.prototype.hasOwnProperty.call(s.real.days, date)) {
      realDaysCount++;
      if (realMinDate === null || date < realMinDate) realMinDate = date;
      if (realMaxDate === null || date > realMaxDate) realMaxDate = date;
    }
    s.real.days[date] = { ...(s.real.days[date] || {}), ...row };
  }
  const map = new Map(s.real.sleep.map((x) => [sessionKey(x), x]));
  for (const x of (parsed.sleep || [])) map.set(sessionKey(x), { ...(map.get(sessionKey(x)) || {}), ...x });
  s.real.sleep = [...map.values()].sort((a, b) => (a.start || '').localeCompare(b.start || ''));
  if (Array.isArray(parsed.exercises) && parsed.exercises.length) {
    const em = new Map((s.real.exercises || []).map((x) => [exerciseKey(x), x]));
    for (const x of parsed.exercises) em.set(exerciseKey(x), { ...(em.get(exerciseKey(x)) || {}), ...x });
    s.real.exercises = [...em.values()].sort((a, b) => (a.start || '').localeCompare(b.start || ''));
  }
  if (!(info && info.silentImport)) {
    const cleanInfo = info ? { ...info } : {};
    delete cleanInfo.silentImport;
    s.real.imports.push({ ...cleanInfo, at: new Date().toISOString() });
  }
  if (s.real.imports.length > 50) s.real.imports = s.real.imports.slice(-50);
  s.real.updatedAt = new Date().toISOString();
  if (realDaysCount > 0) s.active = 'real';
  save();
}
function setActive(which) { const s = load(); s.active = which === 'real' ? 'real' : 'sample'; save(); }
function clearReal() {
  const s = load();
  s.clearGen = (Number.isInteger(s.clearGen) ? s.clearGen : 0) + 1;
  s.real = blank().real;
  realDaysCount = 0;
  realMinDate = null;
  realMaxDate = null;
  s.tags = {};
  s.account = null;
  s.active = 'sample';
  s.sampleTags = {};
  save();
}
function getClearGeneration() { return load().clearGen || 0; }
function hasRealData() {
  const s = load();
  return realDaysCount > 0
    || s.real.sleep.length > 0
    || (s.real.exercises || []).length > 0
    || s.real.imports.length > 0
    || Object.keys(s.tags || {}).length > 0;
}
function getAccount() { return load().account || null; }
function setAccount(account) {
  const s = load();
  s.account = account ? { provider: account.provider || 'google', sub: String(account.sub), email: account.email || null } : null;
  save();
  return s.account;
}
function settings() { return load().settings; }
function updateSettings(patch) {
  const s = load();
  if (patch.stepGoal != null) s.settings.stepGoal = Math.max(1000, Math.min(50000, Math.round(+patch.stepGoal) || 10000));
  if (patch.sleepGoalMinutes != null) s.settings.sleepGoalMinutes = Math.max(240, Math.min(720, Math.round(+patch.sleepGoalMinutes) || 450));
  if (patch.displayName != null) {
    const n = String(patch.displayName).trim().slice(0, 40);
    s.settings.displayName = n || (process.env.DISPLAY_NAME || 'there');
  }
  if (patch.age !== undefined) {
    const a = patch.age === '' || patch.age === null ? null : Math.round(+patch.age);
    s.settings.age = a != null && Number.isFinite(a) && a >= 13 && a <= 100 ? a : null;
  }
  if (patch.sex !== undefined) {
    const sx = String(patch.sex || '').toLowerCase();
    s.settings.sex = sx === 'male' || sx === 'female' ? sx : '';
  }
  save(); return s.settings;
}
const VALID_HABITS = new Set(['caffeine_late', 'alcohol', 'late_meal', 'hard_workout', 'high_stress', 'travel', 'sauna', 'creatine']);
function normalizeHabitMap(raw) {
  const out = {};
  if (Array.isArray(raw)) {
    for (const h of raw) {
      const k = String(h);
      if (VALID_HABITS.has(k)) out[k] = true;
    }
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (!VALID_HABITS.has(k)) continue;
      if (v === true || v === false) out[k] = v;
    }
  }
  return out;
}
function isValidCalendarDate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr));
  if (!m) return false;
  const y = +m[1], mo = +m[2], d = +m[3];
  const parsed = new Date(0);
  parsed.setUTCFullYear(y, mo - 1, d);
  return parsed.getUTCFullYear() === y && parsed.getUTCMonth() === mo - 1 && parsed.getUTCDate() === d;
}
function setDayTag(date, patch = {}, opts = {}) {
  if (!isValidCalendarDate(date)) throw new Error('Invalid date');
  if (patch.sick !== undefined && typeof patch.sick !== 'boolean') throw new Error('Invalid sick flag');
  const s = load();
  const isSample = opts.isSample !== undefined ? !!opts.isSample : active().isSample;
  if (!s.sampleTags) s.sampleTags = {};
  const bucket = isSample ? s.sampleTags : s.tags;
  const prev = bucket[date] || { sick: false, habits: {} };
  const prevMap = normalizeHabitMap(prev.habits);
  let nextMap = prevMap;
  if (patch.habits !== undefined) {
    nextMap = normalizeHabitMap(patch.habits);
  }
  const next = {
    sick: patch.sick !== undefined ? patch.sick : !!prev.sick,
    habits: nextMap,
  };
  if (!next.sick && !Object.keys(next.habits).length) delete bucket[date];
  else bucket[date] = next;
  save();
  return next;
}
function getTags() { return active().tags || {}; }
function status() {
  const s = load();
  const isReal = s.active === 'real' && realDaysCount > 0;
  return {
    active: isReal ? 'real' : 'sample',
    clearGen: s.clearGen || 0,
    accountKey: s.account && s.account.sub ? String(s.account.sub) : 'local',
    real: {
      days: realDaysCount,
      range: realDaysCount ? [realMinDate, realMaxDate] : null,
      sleepSessions: s.real.sleep.length,
      exercises: (s.real.exercises || []).length,
      imports: s.real.imports.slice(-10),
      updatedAt: s.real.updatedAt,
    },
  };
}
module.exports = { load, active, revision, mergeReal, setActive, clearReal, getClearGeneration, hasRealData, getAccount, setAccount, settings, updateSettings, setDayTag, getTags, normalizeHabitMap, VALID_HABITS, status, DATA_DIR };
