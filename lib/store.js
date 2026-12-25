'use strict';
// Tiny JSON file store. Keeps the SAMPLE dataset and the user's REAL (uploaded/live) dataset separate.
const fs = require('fs');
const path = require('path');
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
    account: null, // { provider: 'google', sub: string, email: string }
    real: { days: {}, sleep: [], exercises: [], imports: [], updatedAt: null },
  };
}
let state = null;
let sampleCache = null;
let sampleTags = {};
let clearGeneration = 0;

function load() {
  if (state) return state;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  let raw;
  try {
    raw = fs.readFileSync(FILE, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      state = blank();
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
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Store root must be a JSON object');
  } catch (err) {
    const backup = `${FILE}.corrupt.${Date.now()}`;
    try { fs.copyFileSync(FILE, backup); fs.chmodSync(backup, 0o600); } catch {}
    const e = new Error(`store.json is corrupted (${err.message}). Original preserved and backed up to ${path.basename(backup)}.`);
    e.code = 'STORE_CORRUPT';
    e.backup = backup;
    e.cause = err;
    throw e;
  }
  state = { ...blank(), ...parsed };
  state.settings = { ...blank().settings, ...(state.settings || {}) };
  if (!state.settings.displayName) state.settings.displayName = process.env.DISPLAY_NAME || 'there';
  if (!state.tags || typeof state.tags !== 'object' || Array.isArray(state.tags)) state.tags = {};
  if (!state.real || typeof state.real !== 'object') state.real = blank().real;
  if (!Array.isArray(state.real.exercises)) state.real.exercises = [];
  if (!Array.isArray(state.real.sleep)) state.real.sleep = [];
  if (!Array.isArray(state.real.imports)) state.real.imports = [];
  if (!state.real.days || typeof state.real.days !== 'object') state.real.days = {};
  return state;
}
function save() {
  if (!state) throw new Error('Refusing to save uninitialized store');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}
function sample() { if (!sampleCache) sampleCache = generateSample(60); return sampleCache; }

/** Dataset currently shown in the UI, always tagged with whether it is sample data. */
function active() {
  const s = load();
  const hasReal = Object.keys(s.real.days).length > 0;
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
    tags: { ...sampleTags },
    meta: { generated: true },
  };
}

function sessionKey(x) { return String(x.logId || `${x.date}|${x.start}`); }
function exerciseKey(x) { return String(x.id || `${x.date}|${x.start}|${x.type}`); }

/** Merge a normalised import into the real dataset (later imports win per field). */
function mergeReal(parsed, info) {
  const s = load();
  for (const [date, row] of Object.entries(parsed.days || {})) s.real.days[date] = { ...(s.real.days[date] || {}), ...row };
  const map = new Map(s.real.sleep.map((x) => [sessionKey(x), x]));
  for (const x of (parsed.sleep || [])) map.set(sessionKey(x), { ...(map.get(sessionKey(x)) || {}), ...x });
  s.real.sleep = [...map.values()].sort((a, b) => (a.start || '').localeCompare(b.start || ''));
  if (Array.isArray(parsed.exercises) && parsed.exercises.length) {
    const em = new Map((s.real.exercises || []).map((x) => [exerciseKey(x), x]));
    for (const x of parsed.exercises) em.set(exerciseKey(x), { ...(em.get(exerciseKey(x)) || {}), ...x });
    s.real.exercises = [...em.values()].sort((a, b) => (a.start || '').localeCompare(b.start || ''));
  }
  s.real.imports.push({ ...info, at: new Date().toISOString() });
  s.real.updatedAt = new Date().toISOString();
  if (Object.keys(s.real.days).length) s.active = 'real';
  save();
}
function setActive(which) { const s = load(); s.active = which === 'real' ? 'real' : 'sample'; save(); }
function clearReal() {
  clearGeneration++;
  const s = load();
  s.real = blank().real;
  s.tags = {};
  s.account = null;
  s.active = 'sample';
  sampleTags = {};
  save();
}
function getClearGeneration() { return clearGeneration; }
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
function setDayTag(date, patch = {}, opts = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new Error('Invalid date');
  const s = load();
  const isSample = opts.isSample !== undefined ? !!opts.isSample : active().isSample;
  const bucket = isSample ? sampleTags : s.tags;
  const prev = bucket[date] || { sick: false, habits: {} };
  const prevMap = normalizeHabitMap(prev.habits);
  let nextMap = prevMap;
  if (patch.habits !== undefined) {
    nextMap = normalizeHabitMap(patch.habits);
  }
  const next = {
    sick: patch.sick !== undefined ? !!patch.sick : !!prev.sick,
    habits: nextMap,
  };
  if (!next.sick && !Object.keys(next.habits).length) delete bucket[date];
  else bucket[date] = next;
  if (!isSample) save();
  return next;
}
function getTags() { return active().tags || {}; }
function status() {
  const s = load();
  const dates = Object.keys(s.real.days).sort();
  return {
    active: active().isSample ? 'sample' : 'real',
    real: {
      days: dates.length,
      range: dates.length ? [dates[0], dates[dates.length - 1]] : null,
      sleepSessions: s.real.sleep.length,
      exercises: (s.real.exercises || []).length,
      imports: s.real.imports.slice(-10),
      updatedAt: s.real.updatedAt,
    },
  };
}
module.exports = { load, active, mergeReal, setActive, clearReal, getClearGeneration, getAccount, setAccount, settings, updateSettings, setDayTag, getTags, normalizeHabitMap, VALID_HABITS, status, DATA_DIR };
