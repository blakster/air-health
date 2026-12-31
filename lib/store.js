'use strict';
// Split JSON file store: hot metadata in meta.json (~1-5 KB) and bulk historical data in store.json.
// Keeps the SAMPLE dataset and the user's REAL (uploaded/live) dataset separate.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { generateSample } = require('./sample');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'store.json');
const META_FILE = path.join(DATA_DIR, 'meta.json');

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
let metaOnDisk = false;
let dayStats = { count: 0, min: null, max: null };
let sampleCache = null;
const corruptCache = {
  store: { err: null, statSig: null, sha256: null },
  meta: { err: null, statSig: null, sha256: null },
};

function isPlainObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function hasOwnKeys(obj) {
  if (!obj) return false;
  for (const k in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, k)) return true;
  }
  return false;
}

function validateMetaShape(parsed) {
  if (!isPlainObj(parsed)) throw new Error('Store root must be a JSON object');
  if (parsed.settings !== undefined && !isPlainObj(parsed.settings)) throw new Error('settings must be an object');
  if (parsed.account !== undefined && parsed.account !== null && !isPlainObj(parsed.account)) throw new Error('account must be an object or null');
  if (parsed.clearGen !== undefined && (!Number.isInteger(parsed.clearGen) || parsed.clearGen < 0)) throw new Error('clearGen must be a non-negative integer');
  if (parsed.tags !== undefined) {
    if (!isPlainObj(parsed.tags)) throw new Error('tags must be an object');
    for (const k in parsed.tags) {
      if (Object.prototype.hasOwnProperty.call(parsed.tags, k) && !isPlainObj(parsed.tags[k])) {
        throw new Error(`tags[${k}] must be an object`);
      }
    }
  }
  if (parsed.sampleTags !== undefined) {
    if (!isPlainObj(parsed.sampleTags)) throw new Error('sampleTags must be an object');
    for (const k in parsed.sampleTags) {
      if (Object.prototype.hasOwnProperty.call(parsed.sampleTags, k) && !isPlainObj(parsed.sampleTags[k])) {
        throw new Error(`sampleTags[${k}] must be an object`);
      }
    }
  }
}

function validateRealShape(real) {
  if (!isPlainObj(real)) throw new Error('real must be an object');
  if (real.days !== undefined) {
    if (!isPlainObj(real.days)) throw new Error('real.days must be an object');
    for (const k in real.days) {
      if (Object.prototype.hasOwnProperty.call(real.days, k) && !isPlainObj(real.days[k])) {
        throw new Error(`real.days[${k}] must be an object`);
      }
    }
  }
  if (real.sleep !== undefined) {
    if (!Array.isArray(real.sleep)) throw new Error('real.sleep must be an array');
    for (let i = 0; i < real.sleep.length; i++) {
      if (!isPlainObj(real.sleep[i])) throw new Error('real.sleep entries must be objects');
    }
  }
  if (real.exercises !== undefined) {
    if (!Array.isArray(real.exercises)) throw new Error('real.exercises must be an array');
    for (let i = 0; i < real.exercises.length; i++) {
      if (!isPlainObj(real.exercises[i])) throw new Error('real.exercises entries must be objects');
    }
  }
  if (real.imports !== undefined) {
    if (!Array.isArray(real.imports)) throw new Error('real.imports must be an array');
    for (let i = 0; i < real.imports.length; i++) {
      if (!isPlainObj(real.imports[i])) throw new Error('real.imports entries must be objects');
    }
  }
}

function validateStoreShape(parsed) {
  validateMetaShape(parsed);
  if (parsed.real !== undefined) validateRealShape(parsed.real);
}

function statSig(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.dev}:${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  } catch (err) {
    return err && err.code === 'ENOENT' ? 'ENOENT' : null;
  }
}

function readJsonChecked(filePath, label, validator, slot) {
  let prevCorruptErr = null;
  let prevCorruptSha = null;
  if (slot.err) {
    // Fast metadata check (dev/ino/mtime/ctime/size catches atomic replacements immediately without rereading).
    const sig = statSig(filePath);
    if (sig !== null && sig === slot.statSig) throw slot.err;
    prevCorruptErr = slot.err;
    prevCorruptSha = slot.sha256;
    slot.err = null;
    slot.statSig = null;
    slot.sha256 = null;
  }
  const preSig = statSig(filePath);
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    const e = new Error(`Unable to read ${label}: ${err.message}`);
    e.code = 'STORE_CORRUPT';
    e.cause = err;
    throw e;
  }
  try {
    const parsed = JSON.parse(raw);
    validator(parsed);
    return parsed;
  } catch (err) {
    const sha = crypto.createHash('sha256').update(raw).digest('hex');
    if (prevCorruptErr && prevCorruptSha === sha) {
      slot.err = prevCorruptErr;
      slot.statSig = preSig;
      slot.sha256 = sha;
      throw prevCorruptErr;
    }
    let backup = null;
    let backupNote = 'Backup could not be written.';
    const candidate = `${filePath}.corrupt.${Date.now()}.${process.pid}`;
    try {
      fs.writeFileSync(candidate, raw, { flag: 'wx', mode: 0o600 });
      backup = candidate;
      backupNote = `Original preserved and backed up to ${path.basename(backup)}.`;
    } catch (bErr) {
      backupNote = `Original preserved; backup write failed (${bErr.message}).`;
    }
    const e = new Error(`${label} is corrupted (${err.message}). ${backupNote}`);
    e.code = 'STORE_CORRUPT';
    e.backup = backup;
    e.cause = err;
    slot.err = e;
    slot.statSig = preSig;
    slot.sha256 = sha;
    throw e;
  }
}

function rebuildDayStats(days) {
  let count = 0;
  let min = null;
  let max = null;
  for (const d in days) {
    if (!Object.prototype.hasOwnProperty.call(days, d)) continue;
    count++;
    if (min === null || d < min) min = d;
    if (max === null || d > max) max = d;
  }
  dayStats = { count, min, max };
}

function load() {
  if (state) return state;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const parsedStore = readJsonChecked(FILE, 'store.json', validateStoreShape, corruptCache.store);
  const parsedMeta = readJsonChecked(META_FILE, 'meta.json', validateMetaShape, corruptCache.meta);

  const next = blank();
  if (parsedStore) {
    Object.assign(next, parsedStore);
  }
  if (parsedMeta) {
    if (parsedMeta.version !== undefined) next.version = parsedMeta.version;
    if (parsedMeta.active !== undefined) next.active = parsedMeta.active;
    if (parsedMeta.settings !== undefined) next.settings = parsedMeta.settings;
    if (parsedMeta.tags !== undefined) next.tags = parsedMeta.tags;
    if (parsedMeta.sampleTags !== undefined) next.sampleTags = parsedMeta.sampleTags;
    if (parsedMeta.account !== undefined) next.account = parsedMeta.account;
    if (parsedMeta.clearGen !== undefined) next.clearGen = parsedMeta.clearGen;
  }
  next.settings = { ...blank().settings, ...(next.settings || {}) };
  if (!next.settings.displayName) next.settings.displayName = process.env.DISPLAY_NAME || 'there';
  if (!next.tags) next.tags = {};
  if (!next.sampleTags) next.sampleTags = {};
  if (!next.real) next.real = blank().real;
  if (!next.real.days) next.real.days = {};
  if (!next.real.sleep) next.real.sleep = [];
  if (!next.real.exercises) next.real.exercises = [];
  if (!next.real.imports) next.real.imports = [];
  if (!Number.isInteger(next.clearGen) || next.clearGen < 0) next.clearGen = 0;

  rebuildDayStats(next.real.days);
  metaOnDisk = parsedMeta !== null;
  state = next;
  rev++;
  return state;
}

let rev = 0;
function revision() { load(); return rev; }

function writeAtomic(filePath, payload) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function saveMeta() {
  if (!state) throw new Error('Refusing to save uninitialized store');
  const meta = {
    version: state.version || 1,
    active: state.active,
    settings: state.settings,
    tags: state.tags,
    sampleTags: state.sampleTags,
    account: state.account,
    clearGen: state.clearGen,
  };
  validateMetaShape(meta);
  writeAtomic(META_FILE, meta);
  metaOnDisk = true;
  rev++;
}

function saveData(writeMeta = false) {
  if (!state) throw new Error('Refusing to save uninitialized store');
  if (writeMeta || !metaOnDisk) saveMeta();
  validateRealShape(state.real);
  writeAtomic(FILE, { version: state.version || 1, real: state.real });
  rev++;
}

function sample() { if (!sampleCache) sampleCache = generateSample(60); return sampleCache; }

/** Dataset currently shown in the UI, always tagged with whether it is sample data. */
function active() {
  const s = load();
  const hasReal = dayStats.count > 0;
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
function cmpStart(a, b) {
  const as = a.start || '';
  const bs = b.start || '';
  return as < bs ? -1 : as > bs ? 1 : 0;
}

function isGoogleHealthExercise(x) {
  if (!x) return false;
  if (x.source === 'google-health-api') return true;
  const id = String(x.id || '');
  return id.startsWith('users/') || id.startsWith('gh-ex-');
}
function isGoogleHealthSleep(x) {
  if (!x) return false;
  if (x.source === 'google-health-api') return true;
  const id = String(x.logId || '');
  return id.startsWith('users/') || id.startsWith('gh-sleep-');
}

/** Merge a normalised import into the real dataset (later imports win per field). */
function mergeReal(parsed, info) {
  const s = load();
  const prevActive = s.active;
  if (Array.isArray(parsed.clearSleepDates) && parsed.clearSleepDates.length) {
    const SLEEP_CLEAR_KEYS = ['sleep_minutes', 'time_in_bed', 'sleep_deep', 'sleep_light', 'sleep_rem', 'sleep_wake', 'sleep_efficiency', 'bedtime', 'waketime', 'sleep_stages', 'sleep_source', 'naps', 'nap_minutes'];
    for (const d of parsed.clearSleepDates) {
      const row = s.real.days[d];
      if (!row || (parsed.days && parsed.days[d] && parsed.days[d].sleep_minutes != null)) continue;
      if (row.sleep_source === 'google-health-api' || (row.sleep_minutes != null && row.sleep_minutes < 60)) {
        for (const k of SLEEP_CLEAR_KEYS) delete row[k];
      }
    }
  }
  const recSleep = parsed.reconcileSleep && parsed.reconcileSleep.fromDay && parsed.reconcileSleep.toDay
    ? parsed.reconcileSleep
    : null;
  if (recSleep) {
    // Clear stale naps on reconciled Google Health days when the fresh sync has no naps for that date.
    for (const [d, row] of Object.entries(s.real.days)) {
      if (d < recSleep.fromDay || d > recSleep.toDay || !row) continue;
      const incomingDay = parsed.days && parsed.days[d];
      const isGh = row.sleep_source === 'google-health-api' || (incomingDay && incomingDay.sleep_source === 'google-health-api');
      if (isGh && !(incomingDay && Array.isArray(incomingDay.naps) && incomingDay.naps.length)) {
        delete row.naps;
        delete row.nap_minutes;
      }
    }
  }
  const sleepMap = new Map();
  for (let i = 0; i < s.real.sleep.length; i++) {
    const x = s.real.sleep[i];
    if (recSleep && x && x.date >= recSleep.fromDay && x.date <= recSleep.toDay) {
      const matchSource = !recSleep.source
        || (recSleep.source === 'google-health-api' ? isGoogleHealthSleep(x) : x.source === recSleep.source);
      if (matchSource) continue;
    }
    sleepMap.set(sessionKey(x), x);
  }
  const incomingSleep = parsed.sleep || [];
  for (let i = 0; i < incomingSleep.length; i++) {
    const x = incomingSleep[i];
    const k = sessionKey(x);
    const prev = sleepMap.get(k);
    sleepMap.set(k, prev ? { ...prev, ...x } : x);
  }
  const nextSleep = Array.from(sleepMap.values());
  nextSleep.sort(cmpStart);
  s.real.sleep = nextSleep;

  // Deduplicate redundant days[date].sleep_stages whenever a main session in s.real.sleep already carries stages.
  const stagedDates = new Set();
  for (let i = 0; i < nextSleep.length; i++) {
    const x = nextSleep[i];
    if (x && x.date && x.main !== false && Array.isArray(x.stages) && x.stages.length > 0) {
      stagedDates.add(x.date);
    }
  }

  for (const [date, row] of Object.entries(parsed.days || {})) {
    const prev = s.real.days[date];
    const isNew = prev === undefined;
    const merged = prev ? { ...prev, ...row } : { ...row };
    if (merged.sleep_stages !== undefined && stagedDates.has(date)) {
      delete merged.sleep_stages;
    }
    s.real.days[date] = merged;
    if (isNew) {
      dayStats.count++;
      if (dayStats.min === null || date < dayStats.min) dayStats.min = date;
      if (dayStats.max === null || date > dayStats.max) dayStats.max = date;
    }
  }
  // Also strip legacy duplicate sleep_stages on untouched dates backed by s.real.sleep.
  if (stagedDates.size > 0) {
    for (const d of stagedDates) {
      const r = s.real.days[d];
      if (r && r.sleep_stages !== undefined) delete r.sleep_stages;
    }
  }

  const recEx = parsed.reconcileExercises && parsed.reconcileExercises.fromDay && parsed.reconcileExercises.toDay
    ? parsed.reconcileExercises
    : null;
  if ((Array.isArray(parsed.exercises) && parsed.exercises.length) || recEx) {
    const em = new Map();
    const curEx = s.real.exercises || [];
    for (let i = 0; i < curEx.length; i++) {
      const x = curEx[i];
      if (recEx && x && x.date >= recEx.fromDay && x.date <= recEx.toDay) {
        const matchSource = !recEx.source
          || (recEx.source === 'google-health-api' ? isGoogleHealthExercise(x) : x.source === recEx.source);
        if (matchSource) continue;
      }
      em.set(exerciseKey(x), x);
    }
    const incomingEx = Array.isArray(parsed.exercises) ? parsed.exercises : [];
    for (let i = 0; i < incomingEx.length; i++) {
      const x = incomingEx[i];
      const k = exerciseKey(x);
      const prev = em.get(k);
      em.set(k, prev ? { ...prev, ...x } : x);
    }
    const nextEx = Array.from(em.values());
    nextEx.sort(cmpStart);
    s.real.exercises = nextEx;
  }
  if (!(info && info.silentImport)) {
    const cleanInfo = info ? { ...info } : {};
    delete cleanInfo.silentImport;
    s.real.imports.push({ ...cleanInfo, at: new Date().toISOString() });
  }
  if (s.real.imports.length > 50) s.real.imports = s.real.imports.slice(-50);
  s.real.updatedAt = new Date().toISOString();
  if (dayStats.count > 0) s.active = 'real';
  saveData(s.active !== prevActive);
}
function setActive(which) {
  const s = load();
  s.active = which === 'real' ? 'real' : 'sample';
  saveMeta();
}
function clearReal() {
  const s = load();
  s.clearGen = (Number.isInteger(s.clearGen) ? s.clearGen : 0) + 1;
  s.real = blank().real;
  s.tags = {};
  s.account = null;
  s.active = 'sample';
  s.sampleTags = {};
  dayStats = { count: 0, min: null, max: null };
  // Write emptied store.json before meta.json so an interrupted clear can never pair cleared metadata with old history.
  validateRealShape(s.real);
  writeAtomic(FILE, { version: s.version || 1, real: s.real });
  saveMeta();
}
function getClearGeneration() { return load().clearGen || 0; }
function hasRealData() {
  const s = load();
  return dayStats.count > 0
    || s.real.sleep.length > 0
    || (s.real.exercises || []).length > 0
    || s.real.imports.length > 0
    || hasOwnKeys(s.tags);
}
function getAccount() { return load().account || null; }
function setAccount(account) {
  const s = load();
  s.account = account ? { provider: account.provider || 'google', sub: String(account.sub), email: account.email || null } : null;
  saveMeta();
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
  saveMeta(); return s.settings;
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
  if (!next.sick && !hasOwnKeys(next.habits)) delete bucket[date];
  else bucket[date] = next;
  saveMeta();
  return next;
}
function getTags() { return active().tags || {}; }
function status() {
  const s = load();
  const isReal = s.active === 'real' && dayStats.count > 0;
  return {
    active: isReal ? 'real' : 'sample',
    clearGen: s.clearGen || 0,
    accountKey: s.account && s.account.sub ? String(s.account.sub) : 'local',
    real: {
      days: dayStats.count,
      range: dayStats.count ? [dayStats.min, dayStats.max] : null,
      sleepSessions: s.real.sleep.length,
      exercises: (s.real.exercises || []).length,
      imports: s.real.imports.slice(-10),
      updatedAt: s.real.updatedAt,
    },
  };
}
module.exports = { load, active, revision, mergeReal, setActive, clearReal, getClearGeneration, hasRealData, getAccount, setAccount, settings, updateSettings, setDayTag, getTags, normalizeHabitMap, VALID_HABITS, status, DATA_DIR };
