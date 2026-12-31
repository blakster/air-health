'use strict';
/**
 * Live Google Health API v4 connector (OAuth 2.0 + daily metrics, rollups, sleep & intraday HR).
 * Modeled on Pulse's Google Health v4 integration (https://health.googleapis.com/v4/users/me).
 *
 * Security & privacy:
 *  - Tokens and optional OAuth client credentials live in data/google-health-auth.json (mode 0600),
 *    never exposed to the browser or git.
 *  - Errors and logs carry HTTP status and enum-shaped error codes only, never tokens or raw bodies.
 *  - Read-only Google Health scopes only (Air Health is a read-only local-first dashboard).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const store = require('../store');
const intraday = require('../intraday');
const { USER_TZ: UTIL_TZ } = require('../util');

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const API_BASE = 'https://health.googleapis.com/v4/users/me';
const DATA_TYPES_API = `${API_BASE}/dataTypes`;
const IDENTITY_URL = `${API_BASE}/identity`;
const DEVICES_API = `${API_BASE}/pairedDevices`;
const HEALTH_SIGNUP_URL = 'https://fitbit.google.com/auth/signup';

const USER_TZ = process.env.USER_TZ || UTIL_TZ;
const STATE_TTL_MS = 10 * 60_000;
const EXPIRY_MARGIN_S = 60;
const FETCH_TIMEOUT_MS = 15_000;
const NETWORK_MAX_TRIES = 2;
const CIRCUIT_BREAKER_THRESHOLD = 3;
const SYNC_DEADLINE_MS = 90_000;
const FULL_SYNC_DEADLINE_MS = 180_000;
const MIN_GAP_MS = 210; // ~4.76 req/s shared across workers (under Google's 300 req/min = 5 QPS per user)
const SYNC_CONCURRENCY = 4;
const HR_FOREGROUND_CAP = 14; // Phase 1 returns fast (~7-10s); older HR days 15..90 backfill progressively in background
const HR_BG_FLUSH_DAYS = 7; // Flush background HR to intraday/store progressively every ~7–14 days (never buffer 56d in RAM)
const HR_INCREMENTAL_OVERLAP_S = 120; // 2-minute overlap for incremental intraday HR cursor
const MAX_TRIES = 4;
const BACKOFF_MS = 1000;
const MAX_WAIT_MS = 30_000;
const MAX_PAGES = 500;
const ROLLUP_MAX_DAYS = 14;
const AUTO_SYNC_MS = 15 * 60_000;
const OVERNIGHT_SKIP_MS = 60 * 60_000; // skip overnight-only metrics on 15m auto-sync if already synced today <60m ago
const AUDIT_INTERVAL_MS = 6 * 60 * 60_000; // full 7d audit & pairedDevices refresh every 6h
const HR_EMPTY_MAX_ATTEMPTS = 3; // bounded retries on genuinely empty/non-wear historical HR days
const HR_ROUTINE_AUDIT_DAYS = 14;
const HR_ROUTINE_BACKFILL_CAP = 7;

const LOGIN_SCOPES = ['openid', 'email', 'profile'];
const HEALTH_SCOPES = [
  'activity_and_fitness.readonly',
  'health_metrics_and_measurements.readonly',
  'sleep.readonly',
  'profile.readonly',
  'settings.readonly',
].map((s) => `https://www.googleapis.com/auth/googlehealth.${s}`);
const ALL_SCOPES = [...LOGIN_SCOPES, ...HEALTH_SCOPES];

const DATA_TYPES = {
  'daily-resting-heart-rate': { member: 'date', maxDays: 90, pageSize: 10000, dailyRollUp: false },
  'daily-heart-rate-variability': { member: 'date', maxDays: 90, pageSize: 10000, dailyRollUp: false },
  'daily-oxygen-saturation': { member: 'date', maxDays: 90, pageSize: 10000, dailyRollUp: false },
  'daily-respiratory-rate': { member: 'date', maxDays: 90, pageSize: 10000, dailyRollUp: false },
  'daily-sleep-temperature-derivations': { member: 'date', maxDays: 90, pageSize: 10000, dailyRollUp: false },
  'daily-vo2-max': { member: 'date', maxDays: 90, pageSize: 10000, dailyRollUp: false },
  'run-vo2-max': { member: 'sample_time.physical_time', maxDays: 90, pageSize: 10000, dailyRollUp: false },
  'daily-heart-rate-zones': { member: 'date', maxDays: 90, pageSize: 10000, dailyRollUp: false },
  sleep: { member: 'interval.end_time', maxDays: 90, pageSize: 25, dailyRollUp: false },
  exercise: { member: 'interval.civil_start_time', maxDays: 90, pageSize: 25, dailyRollUp: false },
  'heart-rate': { member: 'sample_time.physical_time', maxDays: 14, pageSize: 10000, dailyRollUp: false },
  steps: { member: 'interval.start_time', maxDays: 7, rollupMaxDays: 90, pageSize: 10000, dailyRollUp: true },
  'total-calories': { member: null, maxDays: 14, rollupMaxDays: 14, pageSize: 10000, dailyRollUp: true },
  distance: { member: null, maxDays: 14, rollupMaxDays: 90, pageSize: 10000, dailyRollUp: true },
  'active-zone-minutes': { member: null, maxDays: 14, rollupMaxDays: 90, pageSize: 10000, dailyRollUp: true },
  'active-minutes': { member: null, maxDays: 14, rollupMaxDays: 14, pageSize: 10000, dailyRollUp: true },
  'sedentary-period': { member: null, maxDays: 14, rollupMaxDays: 90, pageSize: 10000, dailyRollUp: true },
};

class GoogleError extends Error {
  constructor(code, status, where) {
    super(`[google-health] ${where ? `${where}: ` : ''}${code}${status ? ` (HTTP ${status})` : ''}`);
    this.name = 'GoogleError';
    this.code = code;
    this.status = status;
  }
}

// ---------------- safe parsing & time helpers ----------------
function parseJson(text) { try { return JSON.parse(text); } catch { return undefined; } }
function errorCode(body) {
  const e = body && typeof body === 'object' ? body.error : undefined;
  const details = e && typeof e === 'object' ? e.details : undefined;
  const status = e && typeof e === 'object' ? e.status : undefined;
  const reason = Array.isArray(details) ? details.find((d) => d && d.reason)?.reason : undefined;
  const code = typeof e === 'string' ? e : (reason || status);
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : undefined;
}
function isObj(v) { return typeof v === 'object' && v !== null && !Array.isArray(v); }
function at(v, pathStr) {
  let cur = v;
  for (const k of pathStr.split('.')) {
    if (!isObj(cur) || !Object.prototype.hasOwnProperty.call(cur, k)) return undefined;
    cur = cur[k];
  }
  return cur;
}
function num(v) {
  const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
  return Number.isFinite(n) ? n : null;
}
const int = (v) => (num(v) === null ? null : Math.round(num(v)));
const str = (v) => (typeof v === 'string' && v !== '' ? v : null);
const per = (v, d) => (v === null ? null : v / d);
const list = (v) => (Array.isArray(v) ? v : []);
const secs = (v) => { const ms = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(ms) ? Math.floor(ms / 1000) : null; };
const durationS = (v) => (typeof v === 'string' && /^-?\d+(\.\d+)?s$/.test(v) ? Number(v.slice(0, -1)) : null);
const sumNullable = (...xs) => (xs.every((x) => x === null) ? null : xs.reduce((a, x) => a + (x ?? 0), 0));
const bodyKey = (type) => type.replace(/-(\w)/g, (_, c) => c.toUpperCase());

function civil(v) {
  const y = num(at(v, 'year')), m = num(at(v, 'month')), d = num(at(v, 'day'));
  if (y === null || m === null || d === null) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
function civilDateObj(day) {
  const [year, month, d] = day.split('-').map(Number);
  return { date: { year, month, day: d } };
}
function addDays(day, n) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const _fmtCache = new Map();
function partsInTz(sec, tz) {
  let fmt = _fmtCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    _fmtCache.set(tz, fmt);
  }
  const map = {};
  for (const p of fmt.formatToParts(new Date(sec * 1000))) map[p.type] = p.value;
  return map;
}
function localDay(sec, tz = USER_TZ) {
  const p = partsInTz(sec, tz);
  return `${p.year}-${p.month}-${p.day}`;
}
function localWall(sec, tz = USER_TZ) {
  const p = partsInTz(sec, tz);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}
function localMinute(sec, tz = USER_TZ) {
  const p = partsInTz(sec, tz);
  return ((+p.hour % 24) * 60) + (+p.minute);
}
function localMidnight(day, tz = USER_TZ) {
  // Exact local midnight in `tz` via iterative offset convergence (handles IST +05:30 and DST).
  const [y, m, d] = day.split('-').map(Number);
  let guess = Math.floor(Date.UTC(y, m - 1, d, 0, 0, 0) / 1000);
  for (let i = 0; i < 3; i++) {
    const p = partsInTz(guess, tz);
    const asUtc = Math.floor(Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) / 1000);
    const targetUtc = Math.floor(Date.UTC(y, m - 1, d, 0, 0, 0) / 1000);
    const diff = targetUtc - asUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}
function ceilMidnight(s, tz = USER_TZ) {
  const day = localDay(s, tz);
  const m = localMidnight(day, tz);
  return m >= s ? m : localMidnight(addDays(day, 1), tz);
}
function localWindows(from, to, maxDays, tz = USER_TZ) {
  const out = [];
  let day = localDay(from, tz);
  for (let start = from; start < to;) {
    day = addDays(day, maxDays);
    const end = Math.min(to, localMidnight(day, tz));
    if (end <= start) continue;
    out.push({ start, end });
    start = end;
  }
  return out;
}
function buildFilter(type, member, w, tz = USER_TZ) {
  const field = `${type.replaceAll('-', '_')}.${member}`;
  const [lo, hi] = member === 'date'
    ? [localDay(w.start, tz), localDay(ceilMidnight(w.end, tz), tz)]
    : member === 'interval.civil_start_time'
      ? [w.start, w.end].map((s) => `${localWall(s, tz)}:00`)
      : [new Date(w.start * 1000).toISOString(), new Date(w.end * 1000).toISOString()];
  return `${field} >= "${lo}" AND ${field} < "${hi}"`;
}
function maskClientId(id) {
  if (!id) return null;
  if (id.length <= 14) return `${id.slice(0, 4)}…`;
  return `${id.slice(0, 10)}…${id.slice(-14)}`;
}

// ---------------- mappers (Google Health v4 -> Air Health normalised shape) ----------------
const ZONE_ORDER = ['LIGHT', 'MODERATE', 'VIGOROUS', 'PEAK'];
function parseHrZones(v) {
  const arr = list(v);
  const out = [];
  for (const type of ZONE_ORDER) {
    const z = arr.find((x) => at(x, 'heartRateZoneType') === type);
    const mn = int(at(z, 'minBeatsPerMinute'));
    const mx = int(at(z, 'maxBeatsPerMinute'));
    if (mn !== null && mx !== null && mn > 0 && mx >= mn) out.push({ type, min: mn, max: mx });
  }
  return out.length >= 3 ? out : null;
}

const DAILY_MAPPERS = {
  'daily-resting-heart-rate': (o) => {
    const v = num(o.beatsPerMinute);
    return v !== null ? { resting_hr: Math.round(v * 10) / 10 } : {};
  },
  'daily-heart-rate-variability': (o) => {
    const v = num(o.averageHeartRateVariabilityMilliseconds);
    return v !== null ? { hrv: Math.round(v * 10) / 10 } : {};
  },
  'daily-oxygen-saturation': (o) => {
    const v = num(o.averagePercentage);
    return v !== null ? { spo2_avg: Math.round(v * 10) / 10 } : {};
  },
  'daily-respiratory-rate': (o) => {
    const v = num(o.breathsPerMinute);
    return v !== null ? { breathing_rate: Math.round(v * 10) / 10 } : {};
  },
  'daily-sleep-temperature-derivations': (o) => {
    const out = {};
    const v = num(o.nightlyTemperatureCelsius);
    const b = num(o.baselineTemperatureCelsius);
    if (v !== null) out.skin_temp_c = Math.round(v * 10) / 10;
    if (b !== null) out.skin_temp_base = Math.round(b * 10) / 10;
    if (v !== null && b !== null) out.skin_temp_dev = Math.round((v - b) * 100) / 100;
    return out;
  },
  'daily-vo2-max': (o) => {
    const v = num(o.vo2Max);
    return v !== null ? { vo2_max: Math.round(v * 10) / 10 } : {};
  },
  'run-vo2-max': (o) => {
    const v = num(o.runVo2Max);
    return v !== null ? { vo2_max_run: Math.round(v * 10) / 10, vo2_max: Math.round(v * 10) / 10 } : {};
  },
  'daily-heart-rate-zones': (o) => {
    const z = parseHrZones(o.heartRateZones);
    return z ? { _zones: z } : {};
  },
};

function mapDaily(type, points, tz = USER_TZ) {
  const key = bodyKey(type);
  const mapper = DAILY_MAPPERS[type];
  const byDay = new Map();
  if (!mapper) return byDay;
  for (const p of points) {
    const o = at(p, key);
    if (!isObj(o)) continue;
    const t = secs(at(o, 'sampleTime.physicalTime'));
    const day = civil(o.date) ?? (t === null ? null : localDay(t, tz));
    if (!day) continue;
    const vals = mapper(o);
    if (!Object.keys(vals).length) continue;
    const prev = byDay.get(day);
    if (!prev || (t ?? 0) >= prev.t) byDay.set(day, { t: t ?? 0, row: vals });
  }
  const out = new Map();
  for (const [day, v] of byDay) out.set(day, v.row);
  return out;
}

const ROLLUP_MAPPERS = {
  steps: (o) => { const v = int(o.countSum); return v !== null ? { steps: v } : {}; },
  'total-calories': (o) => { const v = int(o.kcalSum); return v !== null ? { calories: v } : {}; },
  distance: (o) => { const v = per(num(o.millimetersSum), 1e6); return v !== null ? { distance_km: Math.round(v * 100) / 100 } : {}; },
  'active-zone-minutes': (o) => {
    const v = sumNullable(int(o.sumInFatBurnHeartZone), int(o.sumInCardioHeartZone), int(o.sumInPeakHeartZone));
    return v !== null ? { azm: v } : {};
  },
  'active-minutes': (o) => {
    const by = (lvl) => sumNullable(...list(o.activeMinutesRollupByActivityLevel)
      .filter((r) => at(r, 'activityLevel') === lvl)
      .map((r) => int(at(r, 'activeMinutesSum'))));
    const light = by('LIGHT'), mod = by('MODERATE'), vig = by('VIGOROUS');
    const act = sumNullable(mod, vig);
    const out = {};
    if (act !== null) out.active_minutes = act;
    if (light !== null) out.light_minutes = light;
    if (mod !== null) out.fairly_active_minutes = mod;
    if (vig !== null) out.very_active_minutes = vig;
    return out;
  },
  'sedentary-period': (o) => {
    const v = per(durationS(o.durationSum), 60);
    return v !== null ? { sedentary_minutes: Math.round(v) } : {};
  },
};

function mapRollup(type, points) {
  const key = bodyKey(type);
  const mapper = ROLLUP_MAPPERS[type];
  const out = new Map();
  if (!mapper) return out;
  for (const p of points) {
    const day = civil(at(p, 'civilStartTime.date'));
    const o = at(p, key);
    if (!day || !isObj(o)) continue;
    const vals = mapper(o);
    if (Object.keys(vals).length) out.set(day, vals);
  }
  return out;
}

const STAGE_MAP = { AWAKE: 'wake', LIGHT: 'light', DEEP: 'deep', REM: 'rem' };
const MIN_MAIN_SLEEP_MIN = 60; // Fitbit/wearable minimum for a tracked night (excludes dead-band/off-wrist stubs & short naps)
const MIN_NAP_MIN = 15; // minimum asleep duration for a secondary session / explicit nap

function mapSleep(points, tz = USER_TZ) {
  const byId = new Map();
  for (const p of points) {
    if (str(at(p, 'dataSource.platform')) === 'HEALTH_CONNECT') continue; // pure band sleep, exclude phone/HC mirrors
    const o = at(p, 'sleep');
    const start = secs(at(o, 'interval.startTime'));
    const end = secs(at(o, 'interval.endTime'));
    if (!isObj(o) || start === null || end === null || end <= start) continue;
    const id = str(at(p, 'name')) || `gh-sleep-${start}`;
    const summary = at(o, 'summary.stagesSummary');
    const stageMin = (type) => {
      const s = Array.isArray(summary) ? summary.find((x) => at(x, 'type') === type) : undefined;
      return s === undefined ? null : int(at(s, 'minutes'));
    };
    const deep = stageMin('DEEP'), light = stageMin('LIGHT'), rem = stageMin('REM');
    const awake = int(at(o, 'summary.minutesAwake')) ?? stageMin('AWAKE');
    const tib = Math.max(1, Math.round((end - start) / 60));
    const asleep = int(at(o, 'summary.minutesAsleep'))
      ?? (deep != null || light != null || rem != null ? (deep || 0) + (light || 0) + (rem || 0) : Math.max(0, tib - (awake || 0)));
    if (!(asleep > 0)) continue; // ignore 0-asleep / awake-only / failed off-wrist sessions
    const stagesStatus = str(at(o, 'metadata.stagesStatus'));
    let epochs = null;
    if (stagesStatus === 'SUCCEEDED' && Array.isArray(at(o, 'stages'))) {
      const rawSegs = [];
      let valid = true;
      for (const s of o.stages) {
        const sStart = secs(at(s, 'startTime'));
        const sEnd = secs(at(s, 'endTime'));
        const t = STAGE_MAP[String(at(s, 'type'))];
        if (!t || sStart === null || sEnd === null) { valid = false; break; }
        if (sEnd > sStart) {
          rawSegs.push({ t, s: Math.max(0, Math.round((sStart - start) / 60)), d: Math.max(1, Math.round((sEnd - sStart) / 60)) });
        }
      }
      if (valid && rawSegs.length) {
        rawSegs.sort((a, b) => a.s - b.s);
        epochs = rawSegs;
      }
    }
    const day = localDay(end, tz);
    const eff = tib > 0 && asleep > 0 ? Math.min(100, Math.round((asleep / tib) * 100)) : null;
    byId.set(id, {
      flag: at(o, 'metadata.mainSleep'),
      dur: end - start,
      startTs: start,
      session: {
        logId: id,
        date: day,
        start: localWall(start, tz),
        end: localWall(end, tz),
        minutes_asleep: asleep,
        time_in_bed: tib,
        deep, light, rem, wake: awake,
        efficiency: eff,
        main: false,
        source: 'google-health-api',
        ...(epochs ? { stages: epochs } : {}),
      },
    });
  }

  const byDay = new Map();
  for (const item of byId.values()) {
    const d = item.session.date;
    byDay.set(d, [...(byDay.get(d) || []), item]);
  }
  const daySleep = {};
  for (const [day, items] of byDay) {
    const pick = (arr) => [...arr].sort((a, b) => b.dur - a.dur || a.startTs - b.startTs || a.session.logId.localeCompare(b.session.logId))[0];
    const eligible = items.filter((x) => (x.session.minutes_asleep || 0) >= MIN_MAIN_SLEEP_MIN);
    const flagged = eligible.filter((x) => x.flag === true);
    const unflagged = eligible.length && eligible.every((x) => typeof x.flag !== 'boolean');
    const winner = flagged.length ? pick(flagged) : (unflagged ? pick(eligible) : null);
    const napItems = items
      .filter((x) => x !== winner && (x.session.minutes_asleep || 0) >= MIN_NAP_MIN && (x.flag === false || winner != null))
      .sort((a, b) => a.startTs - b.startTs);
    if (!winner && !napItems.length) continue;
    const row = {};
    if (winner) {
      winner.session.main = true;
      const s = winner.session;
      row.sleep_minutes = s.minutes_asleep;
      row.time_in_bed = s.time_in_bed;
      row.bedtime = s.start;
      row.waketime = s.end;
      row.sleep_source = 'google-health-api';
      if (s.deep != null) row.sleep_deep = s.deep;
      if (s.light != null) row.sleep_light = s.light;
      if (s.rem != null) row.sleep_rem = s.rem;
      if (s.wake != null) row.sleep_wake = s.wake;
      if (s.efficiency != null) row.sleep_efficiency = s.efficiency;
      if (s.stages && s.stages.length) row.sleep_stages = s.stages;
    }
    if (napItems.length) {
      row.naps = napItems.map((x) => ({
        start: x.session.start,
        end: x.session.end,
        minutes: x.session.minutes_asleep,
      }));
      row.nap_minutes = row.naps.reduce((t, n) => t + n.minutes, 0);
    }
    daySleep[day] = row;
  }
  const sessions = [...byId.values()].map((x) => x.session).sort((a, b) => (a.start || '').localeCompare(b.start || ''));
  return { sessions, daySleep };
}

function mapExercises(points, tz = USER_TZ) {
  const out = [];
  for (const p of points) {
    const o = at(p, 'exercise');
    const start = secs(at(o, 'interval.startTime'));
    const end = secs(at(o, 'interval.endTime'));
    if (!isObj(o) || start === null || end === null || end <= start) continue;
    const id = str(at(p, 'name')) || `gh-ex-${start}`;
    const type = str(o.exerciseType) || 'WORKOUT';
    const name = str(o.displayName) || type.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
    const cal = int(at(o, 'metricsSummary.caloriesKcal'));
    const distKm = per(num(at(o, 'metricsSummary.distanceMillimeters')), 1e6);
    out.push({
      id,
      date: localDay(start, tz),
      start: localWall(start, tz),
      end: localWall(end, tz),
      duration_min: Math.max(1, Math.round((end - start) / 60)),
      type,
      name,
      calories: cal,
      distance_km: distKm !== null ? Math.round(distKm * 100) / 100 : null,
      source: 'google-health-api',
    });
  }
  return out.sort((a, b) => (a.start || '').localeCompare(b.start || ''));
}

function combineSignals(timeoutMs, signal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([timeoutSignal, signal]);
  return signal.aborted ? signal : timeoutSignal;
}

function mapHeartRateDayDetailed(date, points, zones, tz = USER_TZ) {
  const sums = new Float64Array(1440);
  const cnts = new Uint32Array(1440);
  const mins = new Array(1440).fill(null);
  const maxs = new Array(1440).fill(null);
  const dayStart = localMidnight(date, tz);
  const dayEnd = localMidnight(addDays(date, 1), tz);
  const fixedDay = (dayEnd - dayStart) === 86400;
  let totalSamples = 0, daySum = 0, dayMin = Infinity, dayMax = -Infinity, maxTs = null;
  const rawCount = Array.isArray(points) ? points.length : 0;
  for (const p of (points || [])) {
    if (str(at(p, 'dataSource.platform')) === 'HEALTH_CONNECT') continue; // pure band HR
    const ts = secs(at(p, 'heartRate.sampleTime.physicalTime'));
    const bpm = int(at(p, 'heartRate.beatsPerMinute'));
    if (ts === null || bpm === null || bpm < 25 || bpm > 240) continue;
    let m;
    if (fixedDay) {
      if (ts < dayStart || ts >= dayEnd) continue;
      m = Math.floor((ts - dayStart) / 60);
    } else {
      if (localDay(ts, tz) !== date) continue;
      m = localMinute(ts, tz);
    }
    sums[m] += bpm; cnts[m]++;
    if (mins[m] === null || bpm < mins[m]) mins[m] = bpm;
    if (maxs[m] === null || bpm > maxs[m]) maxs[m] = bpm;
    totalSamples++; daySum += bpm;
    if (bpm < dayMin) dayMin = bpm;
    if (bpm > dayMax) dayMax = bpm;
    if (maxTs === null || ts > maxTs) maxTs = ts;
  }
  if (!totalSamples) {
    return { status: rawCount > 0 ? 'filtered' : 'empty', rawCount, samples: 0, wornMin: 0, lastTs: null, mapped: null };
  }
  const avg = new Array(1440).fill(null);
  let wornMin = 0;
  for (let i = 0; i < 1440; i++) {
    if (cnts[i]) {
      avg[i] = Math.round((sums[i] / cnts[i]) * 10) / 10;
      wornMin++;
    }
  }
  return {
    status: 'ok',
    rawCount,
    samples: totalSamples,
    wornMin,
    lastTs: maxTs,
    mapped: {
      intraday: { date, tz, source: 'google-health-api', step: 60, samples: totalSamples, avg, min: mins, max: maxs, zones: zones || null },
      summary: { hr_avg: Math.round((daySum / totalSamples) * 10) / 10, hr_min: dayMin, hr_max: dayMax },
    },
  };
}

// Adapt HR fetch window span to observed wearable sampling density:
// - Cold initial sync (no prior ok days) or dense wearables (>= 4,500 samples/day, e.g. 2s–15s Fitbit HR):
//   use 1-day windows for full 4-way parallelism, per-day 429 fault isolation, and smooth backfill progress.
// - Sparse / 1-min wearables (< 4,500 samples/day): pack up to 14 days so ~9,000 samples fit in 1 page (6x–10x fewer reqs).
function pickHrWindowDays(covMap) {
  if (!isObj(covMap)) return 1;
  const okSamples = [];
  const keys = Object.keys(covMap).sort();
  for (let i = keys.length - 1; i >= 0 && okSamples.length < 14; i--) {
    const v = covMap[keys[i]];
    if (v && v.state === 'ok' && Number.isFinite(v.samples) && v.samples > 0) okSamples.push(v.samples);
  }
  if (!okSamples.length) return 1;
  const avgSamples = okSamples.reduce((a, b) => a + b, 0) / okSamples.length;
  if (avgSamples >= 4500) return 1;
  return Math.min(DATA_TYPES['heart-rate'].maxDays, Math.max(1, Math.floor(9000 / Math.max(1, avgSamples))));
}

function packDateWindows(dates, maxSpanDays = DATA_TYPES['heart-rate'].maxDays) {
  const sorted = [...new Set(dates)].sort();
  const windows = [];
  let cur = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const d = sorted[i];
    if (!cur.length) {
      cur = [d];
    } else if (addDays(d, 1) === cur[0] && cur.length < maxSpanDays) {
      cur.unshift(d);
    } else {
      windows.push(cur);
      cur = [d];
    }
  }
  if (cur.length) windows.push(cur);
  return windows;
}

function mapHeartRateWindowDetailed(dates, points, zonesByDay, tz = USER_TZ) {
  const sorted = [...new Set(dates)].sort();
  const buckets = sorted.map((d) => ({
    date: d,
    start: localMidnight(d, tz),
    end: localMidnight(addDays(d, 1), tz),
    pts: [],
  }));
  const len = buckets.length;
  if (len && Array.isArray(points) && points.length) {
    const minStart = buckets[0].start;
    const maxEnd = buckets[len - 1].end;
    let lastIdx = 0;
    for (const p of points) {
      const ts = secs(at(p, 'heartRate.sampleTime.physicalTime'));
      if (ts === null || ts < minStart || ts >= maxEnd) continue;
      if (ts >= buckets[lastIdx].start && ts < buckets[lastIdx].end) {
        buckets[lastIdx].pts.push(p);
        continue;
      }
      // Binary search over small sorted window (<= 14 days)
      let lo = 0, hi = len - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (ts < buckets[mid].start) hi = mid - 1;
        else if (ts >= buckets[mid].end) lo = mid + 1;
        else { lastIdx = mid; buckets[mid].pts.push(p); break; }
      }
    }
  }
  const out = {};
  for (const b of buckets) {
    out[b.date] = mapHeartRateDayDetailed(b.date, b.pts, (zonesByDay && zonesByDay[b.date]) || null, tz);
  }
  return out;
}

function mergeHeartRateDayIncremental(date, existingDay, points, zones, tz = USER_TZ, overlapStartSec = 0) {
  const mergedZones = zones || existingDay.zones || null;
  const delta = mapHeartRateDayDetailed(date, points, mergedZones, tz);
  if (delta.status !== 'ok' || !delta.mapped) {
    return { status: 'unchanged', rawCount: delta.rawCount, samples: 0, wornMin: 0, lastTs: null, mapped: null };
  }
  const dayStart = localMidnight(date, tz);
  const dayEnd = localMidnight(addDays(date, 1), tz);
  const fixedDay = (dayEnd - dayStart) === 86400;
  const overlapMin = fixedDay
    ? Math.max(0, Math.min(1439, Math.floor((overlapStartSec - dayStart) / 60)))
    : localMinute(Math.max(dayStart, overlapStartSec), tz);

  const avg = existingDay.avg.slice(0, 1440);
  const min = Array.isArray(existingDay.min) ? existingDay.min.slice(0, 1440) : new Array(1440).fill(null);
  const max = Array.isArray(existingDay.max) ? existingDay.max.slice(0, 1440) : new Array(1440).fill(null);
  while (avg.length < 1440) avg.push(null);
  while (min.length < 1440) min.push(null);
  while (max.length < 1440) max.push(null);

  let prevWorn = 0;
  for (let m = 0; m < 1440; m++) if (avg[m] != null && Number.isFinite(avg[m])) prevWorn++;

  const dInt = delta.mapped.intraday;
  let replacedPrevMinCount = 0;
  for (let m = overlapMin; m < 1440; m++) {
    if (dInt.avg[m] != null) {
      if (avg[m] != null) replacedPrevMinCount++;
      avg[m] = dInt.avg[m];
      min[m] = dInt.min[m];
      max[m] = dInt.max[m];
    }
  }
  let wornMin = 0, sumAvg = 0, dayMin = Infinity, dayMax = -Infinity;
  for (let m = 0; m < 1440; m++) {
    if (avg[m] != null && Number.isFinite(avg[m])) {
      wornMin++;
      sumAvg += avg[m];
      const lo = min[m] != null ? min[m] : avg[m];
      const hi = max[m] != null ? max[m] : avg[m];
      if (lo < dayMin) dayMin = lo;
      if (hi > dayMax) dayMax = hi;
    }
  }
  const prevSamples = Number.isFinite(existingDay.samples) ? existingDay.samples : prevWorn;
  const avgSamplesPerMin = prevWorn > 0 ? prevSamples / prevWorn : 1;
  const totalSamples = Math.max(wornMin, Math.round(prevSamples - replacedPrevMinCount * avgSamplesPerMin) + delta.samples);
  return {
    status: 'ok',
    rawCount: delta.rawCount,
    samples: totalSamples,
    wornMin,
    lastTs: delta.lastTs,
    mapped: {
      intraday: {
        date,
        tz,
        source: 'google-health-api',
        step: 60,
        samples: totalSamples,
        avg,
        min,
        max,
        zones: mergedZones,
      },
      summary: {
        hr_avg: Math.round((sumAvg / wornMin) * 10) / 10,
        hr_min: dayMin,
        hr_max: dayMax,
      },
    },
  };
}

function mapHeartRateDay(date, points, zones, tz = USER_TZ) {
  return mapHeartRateDayDetailed(date, points, zones, tz).mapped;
}

function mapStepsHourlyRollup(points, tz = USER_TZ) {
  const byDay = {};
  for (const p of points) {
    const start = secs(p.startTime ?? at(p, 'interval.startTime'));
    const n = int(at(p, 'steps.countSum'));
    if (start === null || n === null || n < 0) continue;
    const day = localDay(start, tz);
    const h = Math.floor(localMinute(start, tz) / 60);
    if (!byDay[day]) byDay[day] = new Array(24).fill(0);
    byDay[day][h] += n;
  }
  return byDay;
}

function mapStepsHourly(points, tz = USER_TZ) {
  // Deduplicate across sources via per-minute max (same as Pulse), then bucket into 24 local hours.
  const bySource = new Map();
  for (const p of points) {
    const start = secs(at(p, 'steps.interval.startTime'));
    const end = secs(at(p, 'steps.interval.endTime'));
    const n = int(at(p, 'steps.count'));
    if (start === null || end === null || n === null || n <= 0 || end < start) continue;
    const src = [str(at(p, 'dataSource.platform')), str(at(p, 'dataSource.device.displayName')), str(at(p, 'dataSource.application.packageName'))].join('|');
    let mine = bySource.get(src);
    if (!mine) { mine = new Map(); bySource.set(src, mine); }
    const first = Math.floor(start / 60);
    const minutes = Math.max(1, Math.ceil(end / 60) - first);
    for (let i = 0; i < minutes; i++) {
      const share = Math.floor((n * (i + 1)) / minutes) - Math.floor((n * i) / minutes);
      const ts = (first + i) * 60;
      mine.set(ts, (mine.get(ts) || 0) + share);
    }
  }
  const maxPerMin = new Map();
  for (const mine of bySource.values()) {
    for (const [ts, n] of mine) maxPerMin.set(ts, Math.max(maxPerMin.get(ts) || 0, n));
  }
  const byDay = {};
  for (const [ts, n] of maxPerMin) {
    const day = localDay(ts, tz);
    const h = Math.floor(localMinute(ts, tz) / 60);
    if (!byDay[day]) byDay[day] = new Array(24).fill(0);
    byDay[day][h] += n;
  }
  return byDay;
}

function parsePairedDevices(body) {
  const j = parseJson(body);
  if (!isObj(j)) return 'unknown';
  const { pairedDevices: arr = [], ...rest } = j;
  if (!Array.isArray(arr)) return 'unknown';
  if (arr.length) return 'some';
  return Object.keys(rest).length ? 'unknown' : 'none';
}

function decodeJwtPayload(jwt) {
  if (typeof jwt !== 'string') return null;
  const parts = jwt.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    return parseJson(json);
  } catch { return null; }
}

function verifiedAccount(idToken, clientId) {
  const claims = decodeJwtPayload(idToken);
  if (!isObj(claims)) throw new GoogleError('no_id_token');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(clientId) || typeof claims.email !== 'string') throw new GoogleError('no_id_token');
  const sub = typeof claims.sub === 'string' && claims.sub.trim() ? claims.sub.trim() : null;
  if (!sub) throw new GoogleError('no_id_token');
  if (claims.email_verified !== true) throw new GoogleError('email_unverified');
  const name = typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim().slice(0, 100) : null;
  return { sub, email: claims.email.toLowerCase(), name };
}

// ---------------- connector instance (testable with injected deps) ----------------
function createConnector(deps = {}) {
  const dataDir = deps.dataDir || store.DATA_DIR;
  const authFile = path.join(dataDir, 'google-health-auth.json');
  const fetchFn = deps.fetch || fetch;
  const nowFn = deps.now || Date.now;
  const customSleep = deps.sleep || null;
  const env = deps.env || process.env;
  const tz = deps.tz || USER_TZ;
  const mergeRealFn = deps.mergeReal || ((...args) => store.mergeReal(...args));
  const saveIntradayFn = deps.saveIntraday || intraday.save;
  const getIntradayFn = deps.getIntraday || ((date) => intraday.get(dataDir, date));
  const listIntradayFn = deps.listIntraday || (() => intraday.list(dataDir));
  const getAccountFn = deps.getAccount || store.getAccount;
  const setAccountFn = deps.setAccount || store.setAccount;
  const hasRealDataFn = deps.hasRealData || store.hasRealData;
  const getClearGenerationFn = deps.getClearGeneration || store.getClearGeneration;
  const fetchTimeoutMs = deps.fetchTimeoutMs ?? FETCH_TIMEOUT_MS;
  const networkMaxTries = deps.networkMaxTries ?? NETWORK_MAX_TRIES;
  const circuitBreakerThreshold = deps.circuitBreakerThreshold ?? CIRCUIT_BREAKER_THRESHOLD;
  const syncDeadlineMs = deps.syncDeadlineMs ?? null;

  const states = new Map(); // csrf state -> { expires, redirectUri }
  let syncing = false;
  let syncPromise = null;
  let activeSyncMeta = null;
  let queuedSync = null;
  let hrBackfill = null; // { done, total } while progressive background HR backfill runs
  let hrBackfillGen = 0;
  let activeBgAbort = null;
  let refreshPromise = null;
  let refreshKey = null;
  let authGeneration = 0;
  let autoSyncPaused = false;
  let nextSlot = 0;
  let blockedUntil = 0;
  let slotQueue = Promise.resolve();
  let authCache = null;
  let authWriteSeq = 0;

  function abortableSleep(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    if (signal && signal.aborted) return Promise.resolve();
    if (customSleep) {
      if (!signal) return Promise.resolve(customSleep(ms));
      return new Promise((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve(customSleep(ms)).then(
          () => {
            signal.removeEventListener('abort', onAbort);
            if (!settled) { settled = true; resolve(); }
          },
          (err) => {
            signal.removeEventListener('abort', onAbort);
            if (!settled) { settled = true; reject(err); }
          },
        );
      });
    }
    return new Promise((resolve) => {
      let timer = null;
      const onAbort = () => {
        if (timer) clearTimeout(timer);
        resolve();
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
    });
  }

  function cancelBgHr() {
    hrBackfillGen++;
    hrBackfill = null;
    if (activeBgAbort) {
      const ctrl = activeBgAbort;
      activeBgAbort = null;
      if (!ctrl.signal.aborted) ctrl.abort(new GoogleError('aborted', 409, 'bg_hr_canceled'));
    }
  }

  function pauseAutoSync() {
    autoSyncPaused = true;
    cancelBgHr();
    const saved = readAuth();
    if (saved && Object.keys(saved).length) {
      const next = { ...saved, autoSyncPaused: true, legacyOwnershipCleared: true };
      delete next.hrCoverage;
      delete next.pendingHrDates;
      delete next.metricWatermarks;
      delete next.pairedDevicesCheckedAt;
      writeAuth(next);
    }
  }
  function resumeAutoSync() {
    autoSyncPaused = false;
    const saved = readAuth();
    if (saved && saved.autoSyncPaused) {
      const next = { ...saved };
      delete next.autoSyncPaused;
      writeAuth(next);
    }
  }

  function ensureAccountOwnership(accountSub, accountEmail, { allowBindEmpty = false } = {}) {
    if (!accountSub) throw new GoogleError('no_id_token', 401, 'ownership');
    const bound = getAccountFn();
    const hasData = hasRealDataFn();
    if (bound) {
      if (bound.sub && bound.sub !== accountSub) throw new GoogleError('account_mismatch', 409, 'account_switch');
      if (!bound.sub && hasData) throw new GoogleError('account_mismatch', 409, 'account_switch');
      if (!bound.sub && allowBindEmpty) setAccountFn({ provider: 'google', sub: accountSub, email: accountEmail || null });
      return;
    }
    if (hasData) throw new GoogleError('account_mismatch', 409, 'unresolved_owner');
    if (allowBindEmpty) setAccountFn({ provider: 'google', sub: accountSub, email: accountEmail || null });
  }

  function readAuth() {
    try {
      const st = fs.statSync(authFile, { bigint: true });
      if (
        authCache
        && authCache.mtimeNs === st.mtimeNs
        && authCache.ctimeNs === st.ctimeNs
        && authCache.size === st.size
        && authCache.ino === st.ino
      ) {
        return authCache.parsed;
      }
      const raw = fs.readFileSync(authFile, 'utf8');
      const parsed = JSON.parse(raw);
      authCache = { parsed, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, size: st.size, ino: st.ino };
      return parsed;
    } catch {
      authCache = null;
      return {};
    }
  }
  function writeAuth(obj) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${authFile}.tmp-${process.pid}-${Date.now()}-${++authWriteSeq}`;
    const serialized = JSON.stringify(obj);
    fs.writeFileSync(tmp, serialized, { mode: 0o600 });
    fs.renameSync(tmp, authFile);
    try {
      const st = fs.statSync(authFile, { bigint: true });
      authCache = { parsed: JSON.parse(serialized), mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, size: st.size, ino: st.ino };
    } catch {
      authCache = null;
    }
  }

  function clientCreds() {
    const saved = readAuth();
    const envId = (env.GOOGLE_HEALTH_CLIENT_ID || env.GOOGLE_CLIENT_ID || '').trim();
    const envSecret = (env.GOOGLE_HEALTH_CLIENT_SECRET || env.GOOGLE_CLIENT_SECRET || '').trim();
    const envRedir = (env.GOOGLE_HEALTH_REDIRECT_URI || '').trim();
    const envAppUrl = (env.APP_URL || '').trim().replace(/\/+$/, '');
    const clientId = envId || (saved.clientId || '').trim();
    const clientSecret = envSecret || (saved.clientSecret || '').trim();
    const redirectUri = envRedir || (saved.redirectUri || '').trim() || (envAppUrl ? `${envAppUrl}/oauth/callback` : '');
    const fromEnv = !!(envId && envSecret);
    return { clientId, clientSecret, redirectUri, fromEnv };
  }

  function saveConfig({ clientId, clientSecret, redirectUri }) {
    const saved = readAuth();
    const nextId = typeof clientId === 'string' ? clientId.trim() : saved.clientId || '';
    const nextSecret = typeof clientSecret === 'string' && clientSecret.trim() ? clientSecret.trim() : (saved.clientSecret || '');
    const nextRedir = typeof redirectUri === 'string' ? redirectUri.trim() : (saved.redirectUri || '');
    if (!nextId) throw new GoogleError('missing_client_id', 400, 'config');
    if (!nextSecret) throw new GoogleError('missing_client_secret', 400, 'config');
    writeAuth({ ...saved, clientId: nextId, clientSecret: nextSecret, redirectUri: nextRedir, updatedAt: new Date(nowFn()).toISOString() });
    return info();
  }

  function clearConfig() {
    const saved = { ...readAuth() };
    delete saved.clientId; delete saved.clientSecret; delete saved.redirectUri;
    writeAuth({ ...saved, updatedAt: new Date(nowFn()).toISOString() });
    return info();
  }

  function resolveRedirectUri(reqOrigin) {
    const c = clientCreds();
    if (c.redirectUri) return c.redirectUri;
    if (reqOrigin) return `${String(reqOrigin).replace(/\/+$/, '')}/oauth/callback`;
    return 'http://127.0.0.1:4870/oauth/callback';
  }

  function createState(redirectUri) {
    const t = nowFn();
    for (const [k, v] of states) if (v.expires <= t) states.delete(k);
    const state = crypto.randomBytes(32).toString('base64url');
    states.set(state, { expires: t + STATE_TTL_MS, redirectUri });
    return state;
  }

  function consumeState(state) {
    if (!state) return null;
    const entry = states.get(state);
    states.delete(state);
    return entry && entry.expires > nowFn() ? entry : null;
  }

  function authUrl({ reqOrigin, forceConsent = false } = {}) {
    const { clientId, clientSecret } = clientCreds();
    if (!clientId || !clientSecret) throw new GoogleError('not_configured', 400, 'oauth');
    const saved = readAuth();
    const hasGrant = !!(saved.refreshToken && !saved.revokedAt);
    const granted = new Set(String(saved.scope || '').split(/\s+/));
    const missingScope = HEALTH_SCOPES.some((s) => !granted.has(s));
    const redir = resolveRedirectUri(reqOrigin);
    const state = createState(redir);
    const prompt = !forceConsent && hasGrant && !missingScope ? 'select_account' : 'consent';
    const url = new URL(AUTH_URL);
    url.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redir,
      response_type: 'code',
      scope: ALL_SCOPES.join(' '),
      access_type: 'offline',
      prompt,
      state,
    }).toString();
    return { url: url.toString(), state, redirectUri: redir };
  }

  async function tokenRequest(params, where) {
    let res;
    try {
      res = await fetchFn(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params),
        signal: AbortSignal.timeout(fetchTimeoutMs),
      });
    } catch {
      throw new GoogleError('network', undefined, where);
    }
    const body = parseJson(await res.text());
    if (!res.ok) return { ok: false, status: res.status, code: errorCode(body) || `http_${res.status}` };
    if (typeof body?.access_token !== 'string' || typeof body?.expires_in !== 'number') {
      throw new GoogleError('bad_token_response', res.status, where);
    }
    return {
      ok: true,
      status: res.status,
      accessToken: body.access_token,
      expiresIn: body.expires_in,
      refreshToken: typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : undefined,
      scope: typeof body.scope === 'string' ? body.scope : undefined,
      idToken: typeof body.id_token === 'string' ? body.id_token : undefined,
    };
  }

  async function requireHealthProfile(accessToken) {
    let res;
    try {
      res = await fetchFn(IDENTITY_URL, {
        headers: { authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(fetchTimeoutMs),
      });
    } catch { return; } // transient network failure must not block sign-in
    if (res.ok) { try { await res.body?.cancel(); } catch {} return; }
    if (errorCode(parseJson(await res.text())) === 'ACCOUNT_NOT_LINKED') {
      throw new GoogleError('account_not_linked', res.status, 'identity');
    }
  }

  async function handleCallback({ code, state, error }) {
    const entry = consumeState(state);
    if (!entry) throw new GoogleError('expired', 400, 'callback');
    if (error || !code) throw new GoogleError(error && /^[A-Za-z0-9_]{1,64}$/.test(error) ? error : 'access_denied', 400, 'callback');
    const { clientId, clientSecret } = clientCreds();
    if (!clientId || !clientSecret) throw new GoogleError('not_configured', 400, 'callback');

    const r = await tokenRequest({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: entry.redirectUri,
      grant_type: 'authorization_code',
    }, 'token exchange');
    if (!r.ok) throw new GoogleError(r.code, r.status, 'token exchange');

    const account = verifiedAccount(r.idToken, clientId);
    await requireHealthProfile(r.accessToken);

    const saved = readAuth();
    ensureAccountOwnership(account.sub, account.email, { allowBindEmpty: false });

    const sameAccount = !!(saved.sub && saved.sub === account.sub);
    const t = Math.floor(nowFn() / 1000);
    const canReuseRefresh = sameAccount && !!(saved.refreshToken && !saved.revokedAt);
    if (!r.refreshToken && !canReuseRefresh) {
      throw new GoogleError('auth_revoked', r.status, 'no_refresh_token');
    }
    authGeneration++;
    cancelBgHr();
    if (!sameAccount) { blockedUntil = 0; nextSlot = 0; }
    autoSyncPaused = false;
    const next = {
      ...(sameAccount ? saved : {
        clientId: saved.clientId,
        clientSecret: saved.clientSecret,
        redirectUri: saved.redirectUri,
      }),
      accessToken: r.accessToken,
      refreshToken: r.refreshToken || (canReuseRefresh ? saved.refreshToken : undefined),
      expiresAt: t + r.expiresIn,
      scope: r.scope || (sameAccount ? saved.scope : null) || ALL_SCOPES.join(' '),
      sub: account.sub,
      email: account.email,
      name: account.name,
      grantId: crypto.randomUUID(),
      revokedAt: null,
      autoSyncPaused: false,
      lastError: null,
      connectedAt: sameAccount && saved.connectedAt ? saved.connectedAt : new Date(nowFn()).toISOString(),
      updatedAt: new Date(nowFn()).toISOString(),
    };
    delete next.legacyMigratedFrom;
    writeAuth(next);
    setAccountFn({ provider: 'google', sub: account.sub, email: account.email });
    return account;
  }

  function grantSnapshot(saved) {
    const grantId = saved.grantId || saved.connectedAt || null;
    return {
      gen: authGeneration,
      sub: saved.sub || null,
      grantId,
      legacyRefresh: grantId ? null : (saved.refreshToken || null),
    };
  }

  function isGrantUnchanged(expected, latest = readAuth()) {
    if (!expected) return true;
    if (authGeneration !== expected.gen) return false;
    if (!latest.refreshToken || latest.revokedAt) return false;
    if ((latest.sub || null) !== expected.sub) return false;
    const latestGrantId = latest.grantId || latest.connectedAt || null;
    if (expected.grantId) {
      if (latestGrantId !== expected.grantId) return false;
    } else {
      if (latestGrantId !== null || latest.refreshToken !== expected.legacyRefresh) return false;
    }
    return true;
  }

  function grantAbortError(expected, where, latest = readAuth()) {
    if (expected && latest.revokedAt && (latest.sub || null) === expected.sub) {
      const latestGrantId = latest.grantId || latest.connectedAt || null;
      if (!expected.grantId || latestGrantId === expected.grantId) {
        return new GoogleError('auth_revoked', 401, where);
      }
    }
    return new GoogleError('auth_changed', 409, where);
  }

  function markRevoked(expected) {
    const saved = readAuth();
    if (expected && !isGrantUnchanged(expected, saved)) return;
    const next = { ...saved, revokedAt: new Date(nowFn()).toISOString(), lastError: 'auth_revoked' };
    if (saved.lastReport && typeof saved.lastReport === 'object') {
      next.lastReport = {
        ...saved.lastReport,
        partial: true,
        errors: { ...(saved.lastReport.errors || {}), auth: 'auth_revoked' },
      };
    }
    writeAuth(next);
  }

  async function getAccessToken({ force = false, rejectedToken = null, expectedGrant = null, isCanceled = null } = {}) {
    if (isCanceled && isCanceled()) throw new GoogleError('aborted', 409, 'token refresh');
    const saved = readAuth();
    if (expectedGrant && !isGrantUnchanged(expectedGrant, saved)) {
      throw grantAbortError(expectedGrant, 'token refresh', saved);
    }
    if (!saved.refreshToken) throw new GoogleError('not_connected');
    if (saved.revokedAt) throw new GoogleError('auth_revoked');
    const t = Math.floor(nowFn() / 1000);
    if (!force && saved.accessToken && saved.expiresAt > t + EXPIRY_MARGIN_S) return saved.accessToken;
    // If another concurrent worker already refreshed past the rejected token, reuse the fresh token instead of refreshing again.
    if (force && rejectedToken && saved.accessToken && saved.accessToken !== rejectedToken && saved.expiresAt > t + EXPIRY_MARGIN_S) {
      return saved.accessToken;
    }

    const { clientId, clientSecret } = clientCreds();
    if (!clientId || !clientSecret) throw new GoogleError('not_configured');
    const expected = expectedGrant || grantSnapshot(saved);
    const rKey = `${expected.gen}:${expected.sub || ''}:${expected.grantId || expected.legacyRefresh || ''}`;
    let rp;
    if (refreshPromise && refreshKey === rKey) {
      rp = refreshPromise;
    } else {
      // Shared refresh promise must never abort on one caller's local isCanceled (a replacement sync may join it).
      rp = (async () => {
        await Promise.resolve();
        const cur = readAuth();
        if (!isGrantUnchanged(expected, cur)) throw grantAbortError(expected, 'token refresh', cur);
        if (force && rejectedToken && cur.accessToken && cur.accessToken !== rejectedToken && cur.expiresAt > Math.floor(nowFn() / 1000) + EXPIRY_MARGIN_S) {
          return cur.accessToken;
        }
        const r = await tokenRequest({
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: cur.refreshToken,
          grant_type: 'refresh_token',
        }, 'token refresh');
        const latest = readAuth();
        if (!isGrantUnchanged(expected, latest)) {
          throw grantAbortError(expected, 'token refresh', latest);
        }
        if (!r.ok) {
          if (r.code === 'invalid_grant') { markRevoked(expected); throw new GoogleError('auth_revoked', r.status, 'token refresh'); }
          throw new GoogleError(r.code, r.status, 'token refresh');
        }
        writeAuth({
          ...latest,
          accessToken: r.accessToken,
          refreshToken: r.refreshToken || latest.refreshToken,
          expiresAt: t + r.expiresIn,
          scope: r.scope || latest.scope,
          updatedAt: new Date(nowFn()).toISOString(),
        });
        return r.accessToken;
      })().finally(() => {
        if (refreshPromise === rp) { refreshPromise = null; refreshKey = null; }
      });
      refreshPromise = rp;
      refreshKey = rKey;
    }
    const token = await rp;
    if (isCanceled && isCanceled()) throw new GoogleError('aborted', 409, 'token refresh');
    return token;
  }

  async function disconnect() {
    const saved = readAuth();
    const discGrant = grantSnapshot(saved);
    // Cancel in-flight background work immediately so delayed revoke cannot race with saves.
    authGeneration++;
    cancelBgHr();
    blockedUntil = 0;
    nextSlot = 0;
    const revokeToken = async (tok) => {
      try {
        const res = await fetchFn(REVOKE_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: tok }),
          signal: AbortSignal.timeout(fetchTimeoutMs),
        });
        try { await res.body?.cancel(); } catch {}
        if (!res.ok && res.status !== 400) throw new GoogleError(`http_${res.status}`, res.status, 'revoke');
      } catch (e) {
        if (e instanceof GoogleError) throw e;
        throw new GoogleError('network', undefined, 'revoke');
      }
    };
    const isSameDisconnectGrant = (cur) => {
      const curGrantId = cur.grantId || cur.connectedAt || null;
      if (discGrant.grantId) {
        if (curGrantId === discGrant.grantId) return true;
        return !saved.grantId && cur.legacyMigratedFrom === discGrant.grantId;
      }
      const sameSub = !discGrant.sub || !cur.sub || cur.sub === discGrant.sub;
      if (!sameSub) return false;
      if (curGrantId === null) return cur.refreshToken === saved.refreshToken;
      return !!(saved.refreshToken && cur.legacyMigratedFrom === saved.refreshToken);
    };
    if (saved.refreshToken) await revokeToken(saved.refreshToken);
    // Clear stored credentials unless a brand-new OAuth grant replaced this one while revoke was in flight.
    // Match by grantId when present so same-grant refresh-token rotation or legacy sub backfill cannot prevent disconnect,
    // and revoke any rotated refresh token on the same grant before wiping local credentials.
    let latest = readAuth();
    if (isSameDisconnectGrant(latest) && latest.refreshToken && latest.refreshToken !== saved.refreshToken) {
      await revokeToken(latest.refreshToken);
      latest = readAuth();
    }
    if (isSameDisconnectGrant(latest)) {
      const kept = {};
      if (latest.clientId) kept.clientId = latest.clientId;
      if (latest.clientSecret) kept.clientSecret = latest.clientSecret;
      if (latest.redirectUri) kept.redirectUri = latest.redirectUri;
      writeAuth(kept);
    }
    return info();
  }

  function createCircuitBreaker(abortCtrl) {
    return {
      consecutiveNetworkFailures: 0,
      successCount: 0,
      tripped: false,
      tripReason: null,
      deadlineExceeded: false,
      recordResponse(ok) {
        this.consecutiveNetworkFailures = 0;
        if (ok) this.successCount++;
      },
      recordNetworkFailure() {
        this.consecutiveNetworkFailures++;
        const limit = this.successCount === 0
          ? circuitBreakerThreshold
          : Math.max(circuitBreakerThreshold * 2, 6);
        if (!this.tripped && this.consecutiveNetworkFailures >= limit) {
          this.tripped = true;
          this.tripReason = 'network';
          if (abortCtrl && !abortCtrl.signal.aborted) {
            abortCtrl.abort(new GoogleError('network', undefined, 'circuit_breaker'));
          }
        }
      },
      tripDeadline() {
        this.deadlineExceeded = true;
        this.tripped = true;
        this.tripReason = 'timeout';
        if (abortCtrl && !abortCtrl.signal.aborted) {
          abortCtrl.abort(new GoogleError('network', undefined, 'sync_deadline'));
        }
      },
    };
  }

  function createApiClient(expectedGrant = null, { isCanceled = null, signal = null, breaker = null } = {}) {
    function throttle(cancelFn = isCanceled, sig = signal) {
      const p = slotQueue.then(async () => {
        for (;;) {
          if (cancelFn && cancelFn()) return;
          if (breaker && breaker.tripped) return;
          if (sig && sig.aborted) return;
          const t = nowFn();
          const target = Math.max(t, nextSlot, blockedUntil);
          const wait = target - t;
          if (wait > 0) {
            await abortableSleep(wait, sig);
            if (cancelFn && cancelFn()) return;
            if (breaker && breaker.tripped) return;
            if (sig && sig.aborted) return;
            // Re-check blockedUntil after waking in case another worker received a 429 Retry-After while we slept.
            if (nowFn() < blockedUntil) continue;
          }
          nextSlot = Math.max(nowFn(), nextSlot, blockedUntil) + MIN_GAP_MS;
          return;
        }
      });
      slotQueue = p.catch(() => {});
      return p;
    }
    function applyRetryAfter(ms) {
      if (ms > 0) {
        const jitter = Math.min(150, Math.floor(Math.random() * 150));
        blockedUntil = Math.max(blockedUntil, nowFn() + ms + jitter);
      }
    }
    function retryAfterMs(header) {
      if (!header) return undefined;
      const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - nowFn();
      return Number.isNaN(ms) ? undefined : ms;
    }
    async function request(url, where, body, cancelFn = isCanceled, sig = signal) {
      let httpTries = 0, netTries = 0, refreshed = false, force = false, rejectedToken = null;
      for (;;) {
        if (cancelFn && cancelFn()) throw new GoogleError('aborted', 409, where);
        if (breaker && breaker.tripped) throw new GoogleError('network', undefined, where);
        if (sig && sig.aborted) throw new GoogleError('aborted', 409, where);
        if (expectedGrant && !isGrantUnchanged(expectedGrant)) {
          throw grantAbortError(expectedGrant, where);
        }
        const snap = readAuth();
        const reqExpected = expectedGrant || grantSnapshot(snap);
        let token;
        try {
          token = await getAccessToken({ force, rejectedToken, expectedGrant: reqExpected, isCanceled: cancelFn });
        } catch (err) {
          if (breaker && err instanceof GoogleError && err.code === 'network') {
            breaker.recordNetworkFailure();
          }
          throw err;
        }
        force = false;
        rejectedToken = null;
        await throttle(cancelFn, sig);
        if (cancelFn && cancelFn()) throw new GoogleError('aborted', 409, where);
        if (breaker && breaker.tripped) throw new GoogleError('network', undefined, where);
        if (sig && sig.aborted) throw new GoogleError('aborted', 409, where);
        if (!isGrantUnchanged(reqExpected)) {
          throw grantAbortError(reqExpected, where);
        }
        let res;
        try {
          res = await fetchFn(url, {
            method: body ? 'POST' : 'GET',
            headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
            body,
            signal: combineSignals(fetchTimeoutMs, sig),
          });
          // Apply per-user 429 Retry-After to connector-wide backoff even if this worker was canceled (e.g. replaced by a foreground sync).
          if (res.status === 429 && isGrantUnchanged(reqExpected)) {
            const after = retryAfterMs(res.headers?.get?.('retry-after'));
            if (after !== undefined) applyRetryAfter(after);
            else applyRetryAfter(BACKOFF_MS);
          }
          if (cancelFn && cancelFn()) {
            try { await res.body?.cancel(); } catch {}
            throw new GoogleError('aborted', 409, where);
          }
          if (!isGrantUnchanged(reqExpected)) {
            try { await res.body?.cancel(); } catch {}
            throw grantAbortError(reqExpected, where);
          }
          if (res.ok) {
            const text = await res.text();
            if (breaker) breaker.recordResponse(true);
            return text;
          }
          if (breaker) breaker.recordResponse(false);
        } catch (err) {
          if (err instanceof GoogleError && (err.code === 'auth_changed' || err.code === 'auth_revoked' || err.code === 'aborted')) throw err;
          if (cancelFn && cancelFn()) throw new GoogleError('aborted', 409, where);
          if (!isGrantUnchanged(reqExpected)) throw grantAbortError(reqExpected, where);
          if (breaker) {
            if (breaker.tripped) throw new GoogleError('network', undefined, where);
            breaker.recordNetworkFailure();
            if (breaker.tripped) throw new GoogleError('network', undefined, where);
          }
          if (sig && sig.aborted) throw new GoogleError('network', undefined, where);
          if (++netTries >= networkMaxTries) throw new GoogleError('network', undefined, where);
          await abortableSleep(BACKOFF_MS * (2 ** (netTries - 1)), sig);
          continue;
        }
        const { status } = res;
        if (status === 401) {
          try { await res.body?.cancel(); } catch {}
          if (cancelFn && cancelFn()) throw new GoogleError('aborted', 409, where);
          const after401 = readAuth();
          if (!isGrantUnchanged(reqExpected, after401)) throw grantAbortError(reqExpected, where, after401);
          // If another worker already rotated the access token while this request was in flight, adopt it without counting as revoked.
          if (after401.accessToken && after401.accessToken !== token) {
            rejectedToken = token;
            force = false;
            continue;
          }
          if (refreshed) { markRevoked(reqExpected); throw new GoogleError('auth_revoked', status, where); }
          refreshed = force = true;
          rejectedToken = token;
          continue;
        }
        if ((status === 429 || status >= 500) && ++httpTries < MAX_TRIES) {
          const after = status === 429 ? retryAfterMs(res.headers?.get?.('retry-after')) : undefined;
          if (after !== undefined && after > MAX_WAIT_MS) {
            throw new GoogleError(errorCode(parseJson(await res.text())) || 'http_429', status, where);
          }
          try { await res.body?.cancel(); } catch {}
          if (cancelFn && cancelFn()) throw new GoogleError('aborted', 409, where);
          if (breaker && breaker.tripped) throw new GoogleError('network', undefined, where);
          const delay = Math.min(MAX_WAIT_MS, Math.max(0, after ?? BACKOFF_MS * (2 ** (httpTries - 1))));
          if (status === 429) applyRetryAfter(delay);
          await abortableSleep(delay, sig);
          continue;
        }
        throw new GoogleError(errorCode(parseJson(await res.text())) || `http_${status}`, status, where);
      }
    }
    function readPage(body, key, where) {
      const j = parseJson(body);
      if (!isObj(j)) throw new GoogleError('bad_response', 200, where);
      const pts = j[key] ?? [];
      if (!Array.isArray(pts)) throw new GoogleError('bad_response', 200, where);
      return { points: pts, next: typeof j.nextPageToken === 'string' && j.nextPageToken ? j.nextPageToken : undefined };
    }
    return {
      async pairedDevices(cancelFn) {
        return parsePairedDevices(await request(`${DEVICES_API}?pageSize=1`, 'pairedDevices', undefined, cancelFn));
      },
      async list(type, from, to, cancelFn) {
        const t = DATA_TYPES[type];
        const out = [];
        for (const w of localWindows(from, to, t.maxDays, tz)) {
          if (cancelFn && cancelFn()) throw new GoogleError('aborted', 409, type);
          const filter = buildFilter(type, t.member, w, tz);
          let pageToken, pages = 0;
          do {
            if (cancelFn && cancelFn()) throw new GoogleError('aborted', 409, type);
            if (++pages > MAX_PAGES) throw new GoogleError('too_many_pages', undefined, type);
            const q = new URLSearchParams({ filter, pageSize: String(t.pageSize), ...(pageToken ? { pageToken } : {}) });
            const body = await request(`${DATA_TYPES_API}/${type}/dataPoints?${q}`, type, undefined, cancelFn);
            const page = readPage(body, 'dataPoints', type);
            out.push(...page.points);
            pageToken = page.next;
          } while (pageToken);
        }
        return out;
      },
      async rollUp(type, from, to, windowSize, cancelFn) {
        const t = DATA_TYPES[type];
        const maxDays = t.rollupMaxDays || ROLLUP_MAX_DAYS;
        const out = [];
        for (const w of localWindows(from, to, maxDays, tz)) {
          if (cancelFn && cancelFn()) throw new GoogleError('aborted', 409, `${type} rollUp`);
          let pageToken, pages = 0;
          do {
            if (cancelFn && cancelFn()) throw new GoogleError('aborted', 409, `${type} rollUp`);
            if (++pages > MAX_PAGES) throw new GoogleError('too_many_pages', undefined, `${type} rollUp`);
            const reqBody = JSON.stringify({
              range: {
                startTime: new Date(w.start * 1000).toISOString(),
                endTime: new Date(w.end * 1000).toISOString(),
              },
              windowSize,
              pageSize: t.pageSize || 10000,
              ...(pageToken ? { pageToken } : {}),
            });
            const body = await request(`${DATA_TYPES_API}/${type}/dataPoints:rollUp`, `${type} rollUp`, reqBody, cancelFn);
            const page = readPage(body, 'rollupDataPoints', `${type} rollUp`);
            out.push(...page.points);
            pageToken = page.next;
          } while (pageToken);
        }
        return out;
      },
      async dailyRollUp(type, fromDay, toDay, cancelFn) {
        const t = DATA_TYPES[type];
        const step = t.rollupMaxDays || ROLLUP_MAX_DAYS;
        const out = [];
        for (let day = fromDay; day < toDay;) {
          if (cancelFn && cancelFn()) throw new GoogleError('aborted', 409, `${type} dailyRollUp`);
          const next = addDays(day, step);
          const end = next < toDay ? next : toDay;
          let pageToken, pages = 0;
          do {
            if (cancelFn && cancelFn()) throw new GoogleError('aborted', 409, `${type} dailyRollUp`);
            if (++pages > MAX_PAGES) throw new GoogleError('too_many_pages', undefined, `${type} dailyRollUp`);
            const reqBody = JSON.stringify({ range: { start: civilDateObj(day), end: civilDateObj(end) }, ...(pageToken ? { pageToken } : {}) });
            const body = await request(`${DATA_TYPES_API}/${type}/dataPoints:dailyRollUp`, `${type} dailyRollUp`, reqBody, cancelFn);
            const page = readPage(body, 'rollupDataPoints', `${type} dailyRollUp`);
            out.push(...page.points);
            pageToken = page.next;
          } while (pageToken);
          day = end;
        }
        return out;
      },
    };
  }

  async function runPool(tasks, limit = SYNC_CONCURRENCY) {
    if (!tasks.length) return [];
    const results = new Array(tasks.length);
    let idx = 0;
    let fatal = null;
    const worker = async () => {
      while (!fatal) {
        const i = idx++;
        if (i >= tasks.length) break;
        try {
          results[i] = await tasks[i]();
        } catch (err) {
          if (err instanceof GoogleError && (err.code === 'auth_revoked' || err.code === 'auth_changed' || err.code === 'aborted')) {
            if (!fatal) fatal = err;
            return;
          }
          throw err;
        }
      }
    };
    const n = Math.min(Math.max(1, limit), tasks.length);
    await Promise.all(Array.from({ length: n }, () => worker()));
    if (fatal) throw fatal;
    return results;
  }

  async function backfillLegacyIdentity(saved, startClearGen, setSyncGrant, initialGrant = null) {
    let cur = saved;
    if (initialGrant && !isGrantUnchanged(initialGrant)) throw new GoogleError('auth_changed', 409, 'userinfo');
    if (startClearGen !== getClearGenerationFn()) return null;
    if (!cur.grantId) {
      cur = {
        ...cur,
        grantId: crypto.randomUUID(),
        legacyMigratedFrom: cur.connectedAt || cur.refreshToken || null,
        updatedAt: new Date(nowFn()).toISOString(),
      };
      writeAuth(cur);
    }
    const preGrant = grantSnapshot(cur);
    if (setSyncGrant) setSyncGrant(preGrant);
    let res;
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await getAccessToken({ force: attempt === 1, expectedGrant: preGrant });
      try {
        res = await fetchFn(USERINFO_URL, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(fetchTimeoutMs),
        });
      } catch {
        throw new GoogleError('network', undefined, 'userinfo');
      }
      if (!isGrantUnchanged(preGrant)) {
        try { await res.body?.cancel(); } catch {}
        throw new GoogleError('auth_changed', 409, 'userinfo');
      }
      if (startClearGen !== getClearGenerationFn()) {
        try { await res.body?.cancel(); } catch {}
        return null;
      }
      if (res.status !== 401) break;
      try { await res.body?.cancel(); } catch {}
      if (!isGrantUnchanged(preGrant)) {
        try { await res.body?.cancel(); } catch {}
        throw new GoogleError('auth_changed', 409, 'userinfo');
      }
      if (startClearGen !== getClearGenerationFn()) {
        try { await res.body?.cancel(); } catch {}
        return null;
      }
      if (attempt === 1) { markRevoked(preGrant); throw new GoogleError('auth_revoked', 401, 'userinfo'); }
    }
    const body = parseJson(await res.text());
    if (startClearGen !== getClearGenerationFn()) return null;
    if (!res.ok || !isObj(body) || typeof body.sub !== 'string' || !body.sub) {
      throw new GoogleError('no_id_token', res.status, 'userinfo');
    }
    if (body.email_verified !== true) throw new GoogleError('email_unverified', 401, 'userinfo');
    const savedEmail = typeof cur.email === 'string' ? cur.email.trim().toLowerCase() : '';
    const bodyEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!savedEmail || !bodyEmail || bodyEmail !== savedEmail) {
      throw new GoogleError('account_mismatch', 409, 'userinfo');
    }
    const latest = readAuth();
    if (!isGrantUnchanged(preGrant, latest)) throw new GoogleError('auth_changed', 409, 'userinfo');
    if (startClearGen !== getClearGenerationFn()) return null;
    const migrated = {
      ...latest,
      sub: body.sub,
      email: body.email.trim(),
      name: body.name || latest.name || null,
      grantId: latest.grantId || cur.grantId,
      updatedAt: new Date(nowFn()).toISOString(),
    };
    writeAuth(migrated);
    if (setSyncGrant) setSyncGrant(grantSnapshot(migrated));
    // One-time upgrade for never-cleared, unpaused pre-OIDC grants with matching verified email.
    if (startClearGen === 0 && !autoSyncPaused && !latest.autoSyncPaused && !latest.legacyOwnershipCleared && latest.lastSyncAt && !getAccountFn()) {
      setAccountFn({ provider: 'google', sub: migrated.sub, email: migrated.email });
    }
    return migrated;
  }

  function runBackgroundHrBackfill(bgDates, ctx) {
    if (!bgDates.length) return;
    cancelBgHr();
    const myGen = hrBackfillGen;
    const bgAbort = new AbortController();
    activeBgAbort = bgAbort;
    const bgBreaker = createCircuitBreaker(bgAbort);
    hrBackfill = { done: 0, total: bgDates.length };
    const { syncGrant, startClearGen, zonesByDay, today, yesterday, minAllowedFrom } = ctx;
    const isCanceled = () => myGen !== hrBackfillGen || startClearGen !== getClearGenerationFn() || !isGrantUnchanged(syncGrant);
    const persistBgFailure = (failedDates, errCode, covPatch = null) => {
      if (isCanceled()) return;
      const latest = readAuth();
      if (!isGrantUnchanged(syncGrant, latest)) return;
      const tsIso = new Date(nowFn()).toISOString();
      const curF = isObj(latest.failedSync) ? latest.failedSync : { metrics: [], windows: {} };
      const curW = isObj(curF.windows) ? { ...curF.windows } : {};
      const prevDates = curW['heart-rate'] && Array.isArray(curW['heart-rate'].dates) ? curW['heart-rate'].dates : [];
      const mergedDates = [...new Set([...prevDates, ...failedDates])].sort();
      curW['heart-rate'] = { fromDay: mergedDates[0], toDay: today, dates: mergedDates };
      const metrics = [...new Set([...(Array.isArray(curF.metrics) ? curF.metrics : []), 'heart-rate'])];
      const earliest = metrics.map((m) => (curW[m] && curW[m].fromDay) || mergedDates[0]).sort()[0];
      const failedSet = new Set(failedDates);
      const prevPending = Array.isArray(latest.pendingHrDates) ? latest.pendingHrDates : [];
      const nextPending = prevPending.filter((d) => !failedSet.has(d));
      const patch = {
        ...latest,
        ...(covPatch ? { hrCoverage: covPatch } : {}),
        pendingHrDates: nextPending.length ? nextPending : null,
        failedSync: { fromDay: earliest, toDay: today, metrics, windows: curW, at: tsIso },
        lastError: `heart-rate: ${errCode}`,
        ...(latest.lastReport ? { lastReport: { ...latest.lastReport, partial: true, errors: { ...(latest.lastReport.errors || {}), 'heart-rate': errCode } } } : {}),
      };
      writeAuth(patch);
    };
    (async () => {
      const apiClient = createApiClient(syncGrant, { isCanceled, signal: bgAbort.signal, breaker: bgBreaker });
      const bgWindowSpan = pickHrWindowDays(ctx.hrCoverage || readAuth().hrCoverage);
      const windows = packDateWindows(bgDates, bgWindowSpan);
      const waves = [];
      let curWave = [], curDays = 0;
      for (const win of windows) {
        curWave.push(win);
        curDays += win.length;
        if (curDays >= HR_BG_FLUSH_DAYS) {
          waves.push(curWave);
          curWave = [];
          curDays = 0;
        }
      }
      if (curWave.length) waves.push(curWave);
      let doneDates = 0;
      try {
        for (let wIdx = 0; wIdx < waves.length; wIdx++) {
          if (isCanceled()) return;
          const waveWindows = waves[wIdx];
          const waveDates = waveWindows.flat();
          const batchNowS = Math.floor(nowFn() / 1000);
          const today0100Sec = localMidnight(today, tz) + 3600;
          const hrResults = {};
          const failedBatch = [];
          let firstErr = null;

          await runPool(waveWindows.map((winDates) => async () => {
            if (isCanceled()) return;
            const winStart = localMidnight(winDates[0], tz);
            const winEnd = Math.min(batchNowS, localMidnight(addDays(winDates[winDates.length - 1], 1), tz));
            if (winEnd <= winStart) return;
            try {
              const pts = await apiClient.list('heart-rate', winStart, winEnd, isCanceled);
              const mappedWin = mapHeartRateWindowDetailed(winDates, pts, zonesByDay, tz);
              for (const d of winDates) hrResults[d] = mappedWin[d];
            } catch (e) {
              if (e instanceof GoogleError && (e.code === 'auth_revoked' || e.code === 'auth_changed' || e.code === 'aborted')) throw e;
              for (const d of winDates) failedBatch.push(d);
              if (!firstErr) firstErr = e instanceof GoogleError ? e.code : 'error';
            } finally {
              doneDates += winDates.length;
              if (myGen === hrBackfillGen) hrBackfill = { done: Math.min(bgDates.length, doneDates), total: bgDates.length };
            }
          }), SYNC_CONCURRENCY);
          if (isCanceled()) return;

          const intradayBatch = {};
          const dayBatch = {};
          const latestSaved = readAuth();
          if (!isGrantUnchanged(syncGrant, latestSaved)) return;
          const covMap = {};
          for (const [k, v] of Object.entries(isObj(latestSaved.hrCoverage) ? latestSaved.hrCoverage : {})) {
            if (k >= minAllowedFrom && v && typeof v === 'object') covMap[k] = { ...v };
          }
          const tsIso = new Date(nowFn()).toISOString();
          const failedSet = new Set(failedBatch);
          const succeededBatch = [];
          for (const d of waveDates) {
            const prev = covMap[d] || {};
            if (failedSet.has(d)) {
              covMap[d] = { state: 'failed', samples: prev.samples || 0, wornMin: prev.wornMin || 0, attempts: (prev.attempts || 0) + 1, lastAttemptAt: tsIso };
              continue;
            }
            const detail = hrResults[d];
            if (!detail) continue;
            succeededBatch.push(d);
            if (detail.status === 'ok' && detail.mapped) {
              intradayBatch[d] = detail.mapped.intraday;
              dayBatch[d] = { date: d, ...detail.mapped.summary };
              covMap[d] = {
                state: 'ok',
                complete: d < yesterday || (d === yesterday && batchNowS >= today0100Sec),
                samples: detail.samples,
                wornMin: detail.wornMin,
                ...(detail.lastTs != null ? { lastTs: detail.lastTs } : {}),
                attempts: 0,
                lastAttemptAt: tsIso,
              };
            } else {
              const isRecent = d >= yesterday;
              covMap[d] = { state: detail.status, samples: 0, wornMin: 0, attempts: isRecent ? 0 : (prev.attempts || 0) + 1, lastAttemptAt: tsIso };
            }
          }
          try {
            ensureAccountOwnership(syncGrant.sub, latestSaved.email, { allowBindEmpty: true });
            if (Object.keys(intradayBatch).length) saveIntradayFn(dataDir, intradayBatch);
            if (Object.keys(dayBatch).length) {
              const ds = Object.keys(dayBatch).sort();
              mergeRealFn({ days: dayBatch, sleep: [], exercises: [] }, {
                source: 'google-health-api',
                days: ds.length,
                files: 0,
                range: [ds[0], ds[ds.length - 1]],
                silentImport: true,
              });
            }
          } catch (storageErr) {
            // Preserve remaining unpersisted dates in failedSync + surface error instead of silently dropping backfill.
            const remaining = waves.slice(wIdx).flat(2);
            for (const d of remaining) {
              const prev = covMap[d] || {};
              covMap[d] = { state: 'failed', samples: prev.samples || 0, wornMin: prev.wornMin || 0, attempts: (prev.attempts || 0) + 1, lastAttemptAt: tsIso };
            }
            persistBgFailure(remaining, 'storage_failed', covMap);
            console.warn('[google-health] bg hr storage failed:', storageErr.message);
            return;
          }
          const latestAfter = readAuth();
          if (isGrantUnchanged(syncGrant, latestAfter)) {
            const waveSet = new Set(waveDates);
            const prevPending = Array.isArray(latestAfter.pendingHrDates) ? latestAfter.pendingHrDates : [];
            const nextPending = prevPending.filter((d) => !waveSet.has(d));
            const patch = { ...latestAfter, hrCoverage: covMap, pendingHrDates: nextPending.length ? nextPending : null };
            const curF = isObj(latestAfter.failedSync) ? latestAfter.failedSync : null;
            const curW = curF && isObj(curF.windows) ? { ...curF.windows } : {};
            const prevDates = curW['heart-rate'] && Array.isArray(curW['heart-rate'].dates) ? curW['heart-rate'].dates : [];
            const okSet = new Set(succeededBatch);
            const nextDates = [...new Set([...prevDates.filter((d) => !okSet.has(d)), ...failedBatch])].sort();
            if (nextDates.length) {
              curW['heart-rate'] = { fromDay: nextDates[0], toDay: today, dates: nextDates };
              const metrics = [...new Set([...(curF && Array.isArray(curF.metrics) ? curF.metrics : []), 'heart-rate'])];
              const earliest = metrics.map((m) => (curW[m] && curW[m].fromDay) || nextDates[0]).sort()[0];
              patch.failedSync = { fromDay: earliest, toDay: today, metrics, windows: curW, at: tsIso };
              if (failedBatch.length) {
                patch.lastError = `heart-rate: ${firstErr || 'error'}`;
                if (patch.lastReport) patch.lastReport = { ...patch.lastReport, partial: true, errors: { ...(patch.lastReport.errors || {}), 'heart-rate': firstErr || 'error' } };
              }
            } else if (curF) {
              delete curW['heart-rate'];
              const remMetrics = Object.keys(curW);
              if (remMetrics.length) {
                const earliest = remMetrics.map((m) => curW[m].fromDay).sort()[0];
                patch.failedSync = { fromDay: earliest, toDay: today, metrics: remMetrics, windows: curW, at: tsIso };
              } else {
                patch.failedSync = null;
                patch.lastError = null;
              }
            }
            writeAuth(patch);
          }
          if (bgBreaker.tripped) {
            const unattempted = waves.slice(wIdx + 1).flat(2);
            if (unattempted.length) persistBgFailure(unattempted, 'network', covMap);
            return;
          }
        }
      } catch (e) {
        if (!(e instanceof GoogleError && (e.code === 'auth_changed' || e.code === 'auth_revoked' || e.code === 'aborted'))) {
          console.warn('[google-health] bg hr backfill:', e.message);
        }
      } finally {
        if (activeBgAbort === bgAbort) activeBgAbort = null;
        if (myGen === hrBackfillGen) hrBackfill = null;
      }
    })();
  }

  function needsFollowUpSync(active, incoming) {
    if (!active || incoming.auto) return false;
    if (active.isAuto) return true;
    const reqDays = Math.max(1, Math.min(180, Math.round(+incoming.days || 7)));
    const reqIntraday = incoming.intradayDays != null ? Math.max(0, Math.min(180, Math.round(+incoming.intradayDays))) : reqDays;
    if (reqDays > active.days) return true;
    if (reqIntraday > active.intradayDays) return true;
    if (incoming.forceHr && !active.forceHr) return true;
    if (incoming.blockingHr && !active.blockingHr) return true;
    return false;
  }

  function mergeQueuedOpts(a, b) {
    const aDays = a.days != null ? Math.round(+a.days) : null;
    const bDays = b.days != null ? Math.round(+b.days) : null;
    const days = aDays != null && bDays != null ? Math.max(aDays, bDays) : (aDays ?? bDays);
    const aInt = a.intradayDays != null ? Math.round(+a.intradayDays) : null;
    const bInt = b.intradayDays != null ? Math.round(+b.intradayDays) : null;
    const intradayDays = aInt != null && bInt != null ? Math.max(aInt, bInt) : (aInt ?? bInt);
    return {
      ...(days != null ? { days } : {}),
      ...(intradayDays != null ? { intradayDays } : {}),
      auto: false,
      forceHr: !!(a.forceHr || b.forceHr),
      blockingHr: !!(a.blockingHr || b.blockingHr),
    };
  }

  async function sync(opts = {}) {
    // Do not let routine 15-min auto-sync kill an actively running progressive HR backfill.
    if (opts.auto && !opts.forceHr && hrBackfill && !syncPromise) {
      return {
        ok: true,
        skipped: true,
        reason: 'hr_backfill_active',
        backgroundHrPending: Math.max(0, hrBackfill.total - hrBackfill.done),
        status: info(),
      };
    }
    if (syncPromise) {
      if (!needsFollowUpSync(activeSyncMeta, opts)) return syncPromise;
      if (queuedSync) {
        queuedSync.opts = mergeQueuedOpts(queuedSync.opts, opts);
        return queuedSync.promise;
      }
      const inFlight = syncPromise;
      const queuedClearGen = getClearGenerationFn();
      const queuedAuthGen = authGeneration;
      const entry = { opts: { ...opts, auto: false }, promise: null };
      entry.promise = inFlight.catch(() => {}).then(() => {
        if (queuedSync === entry) queuedSync = null;
        if (queuedClearGen !== getClearGenerationFn() || queuedAuthGen !== authGeneration) {
          return { ok: false, aborted: true, status: info() };
        }
        return sync(entry.opts);
      });
      queuedSync = entry;
      return entry.promise;
    }
    cancelBgHr();
    syncing = true;
    const initialSaved = readAuth();
    const estDays = Math.max(1, Math.min(180, Math.round(+opts.days || (!initialSaved.lastSyncAt ? 60 : 7))));
    const estIntraday = opts.intradayDays != null
      ? Math.max(0, Math.min(180, Math.round(+opts.intradayDays)))
      : (!initialSaved.lastSyncAt || estDays > 14 ? estDays : Math.max(estDays, HR_ROUTINE_AUDIT_DAYS));
    activeSyncMeta = {
      isAuto: !!opts.auto,
      days: estDays,
      intradayDays: estIntraday,
      forceHr: !!opts.forceHr,
      blockingHr: !!opts.blockingHr,
    };
    let p;
    p = (async () => {
      await Promise.resolve();
      let syncGrant = null;
      let deadlineTimer = null;
      try {
        let saved = readAuth();
        if (!saved.refreshToken) throw new GoogleError('not_connected');
        if (saved.revokedAt) throw new GoogleError('auth_revoked');
        if (opts.auto && (autoSyncPaused || saved.autoSyncPaused)) return { ok: false, paused: true };
        const startClearGen = getClearGenerationFn();
        syncGrant = grantSnapshot(saved);
        if (!saved.sub) {
          saved = await backfillLegacyIdentity(saved, startClearGen, (g) => { syncGrant = g; }, syncGrant);
          if (!saved || startClearGen !== getClearGenerationFn()) {
            return { ok: false, aborted: true, status: info() };
          }
        }
        ensureAccountOwnership(saved.sub, saved.email, { allowBindEmpty: false });
        if (startClearGen !== getClearGenerationFn()) {
          return { ok: false, aborted: true, status: info() };
        }
        if (!opts.auto) resumeAutoSync();
        syncGrant = grantSnapshot(saved);

        const isFirst = !saved.lastSyncAt;
        const isAuto = !!opts.auto;
        const daysCount = Math.max(1, Math.min(180, Math.round(+opts.days || (isFirst ? 60 : 7))));
        const explicitIntraday = opts.intradayDays != null ? Math.max(0, Math.min(180, Math.round(+opts.intradayDays))) : null;
        const sleepDaysCount = Math.max(daysCount, isFirst ? 60 : 14);
        const nowMs = nowFn();
        const nowS = Math.floor(nowMs / 1000);
        const today = localDay(nowS, tz);
        const yesterday = addDays(today, -1);
        const tomorrow = addDays(today, 1);
        const today0100Sec = localMidnight(today, tz) + 3600;
        const minAllowedFrom = addDays(today, -179);
        const clampFrom = (d) => (d < minAllowedFrom ? minAllowedFrom : d);
        const prevFailed = saved.failedSync || null;
        const prevWin = {};
        if (prevFailed && prevFailed.windows && typeof prevFailed.windows === 'object') {
          for (const [m, w] of Object.entries(prevFailed.windows)) {
            if (w && typeof w.fromDay === 'string') prevWin[m] = w;
          }
        } else if (prevFailed && Array.isArray(prevFailed.metrics)) {
          const legacyFrom = typeof prevFailed.fromDay === 'string'
            ? prevFailed.fromDay
            : (Number.isFinite(+prevFailed.days) && +prevFailed.days > 0
              ? addDays(today, 1 - Math.round(+prevFailed.days))
              : addDays(today, -89));
          const legacyTo = typeof prevFailed.toDay === 'string' ? prevFailed.toDay : today;
          for (const m of prevFailed.metrics) prevWin[m] = { fromDay: legacyFrom, toDay: legacyTo };
        }
        const expandFrom = (baseFrom, metricKey) => {
          const prev = prevWin[metricKey] && prevWin[metricKey].fromDay;
          return prev && prev < baseFrom ? clampFrom(prev) : baseFrom;
        };

        const prevWatermarks = isObj(saved.metricWatermarks) ? saved.metricWatermarks : {};
        const nextWatermarks = { ...prevWatermarks };
        const canSkipOvernight = (metricKey) => {
          if (!isAuto || prevWin[metricKey]) return false;
          const wm = prevWatermarks[metricKey];
          if (!wm || wm.upToDay !== today || !wm.lastSuccessAt) return false;
          // Do not skip if the 6-hour full audit is due.
          const auditAt = wm.lastAuditAt || wm.lastSuccessAt;
          if ((nowMs - Date.parse(auditAt)) >= AUDIT_INTERVAL_MS) return false;
          return (nowMs - Date.parse(wm.lastSuccessAt)) < OVERNIGHT_SKIP_MS;
        };
        const metricOverlapFrom = (baseFrom, metricKey) => {
          if (isAuto && !prevWin[metricKey]) {
            const wm = prevWatermarks[metricKey];
            const auditAt = wm && (wm.lastAuditAt || wm.lastSuccessAt);
            if (auditAt && (nowMs - Date.parse(auditAt)) < AUDIT_INTERVAL_MS) {
              return expandFrom(yesterday, metricKey);
            }
          }
          return expandFrom(baseFrom, metricKey);
        };
        const recordWatermark = (metricKey, fetchedFrom, baseFrom) => {
          const ts = new Date(nowFn()).toISOString();
          const prev = prevWatermarks[metricKey] || {};
          const fullAudit = fetchedFrom <= baseFrom;
          nextWatermarks[metricKey] = {
            lastSuccessAt: ts,
            lastAuditAt: fullAudit ? ts : (prev.lastAuditAt || prev.lastSuccessAt || ts),
            upToDay: today,
          };
        };

        const baseDailyFrom = addDays(today, 1 - daysCount);
        const baseSleepFrom = addDays(today, 1 - sleepDaysCount);
        const attemptedRanges = {};

        const syncAbort = new AbortController();
        const breaker = createCircuitBreaker(syncAbort);
        const deadlineMs = syncDeadlineMs != null
          ? syncDeadlineMs
          : (isAuto ? SYNC_DEADLINE_MS : FULL_SYNC_DEADLINE_MS);
        if (deadlineMs > 0 && Number.isFinite(deadlineMs)) {
          deadlineTimer = setTimeout(() => breaker.tripDeadline(), deadlineMs);
          if (deadlineTimer.unref) deadlineTimer.unref();
        }
        const isSyncCanceled = () => startClearGen !== getClearGenerationFn();
        const client = createApiClient(syncGrant, { isCanceled: isSyncCanceled, signal: syncAbort.signal, breaker });
        const days = {};
        const zonesByDay = {};
        const errors = {};
        const mergeDay = (d, patch) => {
          if (!d || !patch || !Object.keys(patch).length) return;
          days[d] = { ...(days[d] || {}), date: d, ...patch };
        };

        // Plan independent fetch tasks; run via shared 4-worker paced pool, then merge deterministically.
        let pairedDevices = saved.pairedDevices || 'unknown';
        let pairedDevicesCheckedAt = saved.pairedDevicesCheckedAt || null;
        const skipPaired = isAuto && pairedDevices !== 'unknown' && pairedDevicesCheckedAt
          && (nowMs - Date.parse(pairedDevicesCheckedAt)) < AUDIT_INTERVAL_MS;

        const batchTasks = [];
        const dailyResults = {};
        let sleepResult = null;
        let exerciseResult = null;
        const rollupResults = {};
        let hourlyResult = null;

        if (!skipPaired) {
          batchTasks.push(async () => {
            try {
              const pd = await client.pairedDevices();
              if (pd !== 'unknown') pairedDevices = pd;
              pairedDevicesCheckedAt = new Date(nowFn()).toISOString();
            } catch (e) {
              if (e instanceof GoogleError && (e.code === 'auth_revoked' || e.code === 'auth_changed' || e.code === 'aborted')) throw e;
            }
          });
        }

        // 1) Daily metrics (list) — overnight-only metrics can be skipped on fresh 15m auto ticks
        for (const type of Object.keys(DAILY_MAPPERS)) {
          if (canSkipOvernight(type)) continue;
          const mFrom = metricOverlapFrom(baseDailyFrom, type);
          attemptedRanges[type] = { fromDay: mFrom, toDay: today };
          batchTasks.push(async () => {
            try {
              const pts = await client.list(type, localMidnight(mFrom, tz), nowS);
              dailyResults[type] = mapDaily(type, pts, tz);
              recordWatermark(type, mFrom, baseDailyFrom);
            } catch (e) {
              if (e instanceof GoogleError && (e.code === 'auth_revoked' || e.code === 'auth_changed' || e.code === 'aborted')) throw e;
              errors[type] = e instanceof GoogleError ? e.code : 'error';
            }
          });
        }

        // 2) Sleep sessions + hypnogram stages
        if (!canSkipOvernight('sleep')) {
          const sleepFromDay = metricOverlapFrom(baseSleepFrom, 'sleep');
          attemptedRanges.sleep = { fromDay: sleepFromDay, toDay: today };
          batchTasks.push(async () => {
            try {
              const pts = await client.list('sleep', localMidnight(sleepFromDay, tz), nowS);
              sleepResult = mapSleep(pts, tz);
              recordWatermark('sleep', sleepFromDay, baseSleepFrom);
            } catch (e) {
              if (e instanceof GoogleError && (e.code === 'auth_revoked' || e.code === 'auth_changed' || e.code === 'aborted')) throw e;
              errors.sleep = e instanceof GoogleError ? e.code : 'error';
            }
          });
        }

        // 2b) Workouts / exercises (always refresh on 15m auto-sync over [yesterday..today] so newly logged or deleted workouts reconcile promptly)
        {
          const exFromDay = metricOverlapFrom(baseSleepFrom, 'exercise');
          attemptedRanges.exercise = { fromDay: exFromDay, toDay: today };
          batchTasks.push(async () => {
            try {
              const pts = await client.list('exercise', localMidnight(exFromDay, tz), nowS);
              exerciseResult = mapExercises(pts, tz);
              recordWatermark('exercise', exFromDay, baseSleepFrom);
            } catch (e) {
              if (e instanceof GoogleError && (e.code === 'auth_revoked' || e.code === 'auth_changed' || e.code === 'aborted')) throw e;
              errors.exercise = e instanceof GoogleError ? e.code : 'error';
            }
          });
        }

        // 3) Daily rollups (90d chunks for steps/distance/AZM/sedentary, 14d for active-minutes/calories)
        for (const type of Object.keys(ROLLUP_MAPPERS)) {
          const rFrom = metricOverlapFrom(baseDailyFrom, type);
          attemptedRanges[type] = { fromDay: rFrom, toDay: today };
          batchTasks.push(async () => {
            try {
              const pts = await client.dailyRollUp(type, rFrom, tomorrow);
              rollupResults[type] = mapRollup(type, pts);
              recordWatermark(type, rFrom, baseDailyFrom);
            } catch (e) {
              if (e instanceof GoogleError && (e.code === 'auth_revoked' || e.code === 'auth_changed' || e.code === 'aborted')) throw e;
              errors[type] = e instanceof GoogleError ? e.code : 'error';
            }
          });
        }

        // 4) Hourly steps via server-side :rollUp (3600s) so hourly buckets use Google's exact cross-device deduplication & match dailyRollUp totals
        const hrStepsBase = isAuto ? yesterday : addDays(today, 1 - Math.min(daysCount, 90));
        const hrStepsFrom = expandFrom(hrStepsBase, 'steps-hourly');
        attemptedRanges['steps-hourly'] = { fromDay: hrStepsFrom, toDay: today };
        batchTasks.push(async () => {
          try {
            const pts = await client.rollUp('steps', localMidnight(hrStepsFrom, tz), nowS, '3600s', isSyncCanceled);
            hourlyResult = mapStepsHourlyRollup(pts, tz);
            recordWatermark('steps-hourly', hrStepsFrom, hrStepsBase);
          } catch (e) {
            if (e instanceof GoogleError && (e.code === 'auth_revoked' || e.code === 'auth_changed' || e.code === 'aborted')) throw e;
            errors['steps-hourly'] = e instanceof GoogleError ? e.code : 'error';
          }
        });

        try {
          await runPool(batchTasks, SYNC_CONCURRENCY);
        } catch (e) {
          if (e instanceof GoogleError && e.code === 'aborted' && startClearGen !== getClearGenerationFn()) {
            return { ok: false, aborted: true, status: info() };
          }
          throw e;
        }

        // Deterministic merge order for daily, sleep, rollups, hourly steps
        for (const type of Object.keys(DAILY_MAPPERS)) {
          if (!dailyResults[type]) continue;
          for (const [d, row] of dailyResults[type]) {
            if (row._zones) zonesByDay[d] = row._zones;
            else mergeDay(d, row);
          }
        }
        let sleepSessions = [];
        if (sleepResult) {
          sleepSessions = sleepResult.sessions;
          for (const [d, row] of Object.entries(sleepResult.daySleep)) mergeDay(d, row);
        }
        const exerciseRows = exerciseResult || [];
        for (const type of Object.keys(ROLLUP_MAPPERS)) {
          if (!rollupResults[type]) continue;
          for (const [d, row] of rollupResults[type]) mergeDay(d, row);
        }
        if (hourlyResult) {
          for (const [d, arr] of Object.entries(hourlyResult)) mergeDay(d, { steps_hourly: arr });
        }

        // 5) Intraday heart rate — coverage-aware, incremental cursor for today, yesterday skip once finalized past 01:00, and 14d window packing for backfill
        const prevCoverage = isObj(saved.hrCoverage) ? saved.hrCoverage : {};
        const nextCoverage = {};
        for (const [d, entry] of Object.entries(prevCoverage)) {
          if (d >= minAllowedFrom && entry && typeof entry === 'object') nextCoverage[d] = { ...entry };
        }
        const existingHrDisk = new Set(listIntradayFn());
        const hrTargetDates = [];
        const addTarget = (d) => { if (d >= minAllowedFrom && d <= today && !hrTargetDates.includes(d)) hrTargetDates.push(d); };
        const isYesterdayFinalized = () => {
          if (opts.forceHr) return false;
          const cov = nextCoverage[yesterday];
          if (!cov || cov.state !== 'ok' || cov.complete !== true) return false;
          if (!existingHrDisk.has(yesterday)) return false;
          const syncedSec = cov.lastAttemptAt ? Math.floor(Date.parse(cov.lastAttemptAt) / 1000) : 0;
          return syncedSec >= today0100Sec;
        };
        const shouldSkipHistoricalHr = (d) => {
          if (opts.forceHr) return false;
          const cov = nextCoverage[d];
          if (cov && cov.state === 'failed') return false;
          if (cov && cov.state === 'ok' && cov.complete !== false && existingHrDisk.has(d)) return true;
          if (cov && (cov.state === 'empty' || cov.state === 'filtered') && (cov.attempts || 0) >= HR_EMPTY_MAX_ATTEMPTS) return true;
          return false;
        };

        // Collect all explicitly pending failed HR dates (from prevWin['heart-rate'].dates and hrCoverage state==='failed')
        const pendingFailedHr = new Set();
        if (prevWin['heart-rate']) {
          if (Array.isArray(prevWin['heart-rate'].dates) && prevWin['heart-rate'].dates.length) {
            for (const d of prevWin['heart-rate'].dates) if (d >= minAllowedFrom && d <= today) pendingFailedHr.add(d);
          } else if (typeof prevWin['heart-rate'].fromDay === 'string') {
            for (let d = today; d >= clampFrom(prevWin['heart-rate'].fromDay); d = addDays(d, -1)) {
              if (!shouldSkipHistoricalHr(d)) pendingFailedHr.add(d);
            }
          }
        }
        for (const [d, cov] of Object.entries(nextCoverage)) {
          if (cov && cov.state === 'failed' && d >= minAllowedFrom && d <= today) pendingFailedHr.add(d);
        }
        const sortedPendingFailedHr = [...pendingFailedHr].sort().reverse(); // newest first
        // Carry over any unattempted background HR backfill dates persisted before a restart/cancellation.
        const prevPendingHr = new Set();
        if (Array.isArray(saved.pendingHrDates)) {
          for (const d of saved.pendingHrDates) {
            if (typeof d === 'string' && d >= minAllowedFrom && d <= today && !pendingFailedHr.has(d) && !shouldSkipHistoricalHr(d)) {
              prevPendingHr.add(d);
            }
          }
        }
        const sortedPendingHr = [...prevPendingHr].sort().reverse(); // newest first

        if (explicitIntraday === 0) {
          // Caller explicitly requested no new intraday HR; only retry genuinely failed/pending HR dates (respecting retry caps).
          for (const d of sortedPendingFailedHr) {
            if (!shouldSkipHistoricalHr(d)) addTarget(d);
          }
        } else {
          // Refresh today + yesterday (skip yesterday on routine 15m auto-sync once cleanly finalized after 01:00 local)
          const recentCount = explicitIntraday != null ? Math.min(2, explicitIntraday) : 2;
          const skipYesterdayAuto = isAuto && !opts.forceHr && nowS >= today0100Sec && isYesterdayFinalized();
          for (let i = 0; i < recentCount; i++) {
            const d = addDays(today, -i);
            if (d === yesterday && skipYesterdayAuto) continue;
            addTarget(d);
          }

          const spanDays = explicitIntraday != null
            ? explicitIntraday
            : (isFirst || daysCount > 14 ? daysCount : Math.max(daysCount, HR_ROUTINE_AUDIT_DAYS));
          const requestedEarliest = clampFrom(addDays(today, 1 - spanDays));
          const isCappedAuto = explicitIntraday == null && isAuto && daysCount <= 14 && !isFirst;

          if (isCappedAuto) {
            const cap = recentCount + HR_ROUTINE_BACKFILL_CAP;
            // On routine capped auto-syncs, prioritize failed HR dates, then interrupted background backfill dates.
            for (const d of sortedPendingFailedHr) {
              if (hrTargetDates.length >= cap) break;
              addTarget(d);
            }
            for (const d of sortedPendingHr) {
              if (hrTargetDates.length >= cap) break;
              addTarget(d);
            }
            for (let d = today; d >= requestedEarliest && hrTargetDates.length < cap; d = addDays(d, -1)) {
              if (hrTargetDates.includes(d) || shouldSkipHistoricalHr(d)) continue;
              addTarget(d);
            }
          } else {
            // On explicit/full syncs, fill the requested window FIRST (newest->oldest so day 14 & day 90 are never displaced),
            // then append any older failed HR retries and interrupted background backfill dates beyond the requested window.
            for (let d = today; d >= requestedEarliest; d = addDays(d, -1)) {
              if (hrTargetDates.includes(d) || shouldSkipHistoricalHr(d)) continue;
              addTarget(d);
            }
            for (const d of sortedPendingFailedHr) {
              if (hrTargetDates.includes(d) || shouldSkipHistoricalHr(d)) continue;
              addTarget(d);
            }
            for (const d of sortedPendingHr) {
              if (hrTargetDates.includes(d) || shouldSkipHistoricalHr(d)) continue;
              addTarget(d);
            }
          }
        }

        const intradayMap = {};
        const hrResults = {};
        const failedHrDates = new Set();
        const bgHrDates = !opts.blockingHr && hrTargetDates.length > HR_FOREGROUND_CAP
          ? hrTargetDates.slice(HR_FOREGROUND_CAP)
          : [];
        const fgHrDates = bgHrDates.length ? hrTargetDates.slice(0, HR_FOREGROUND_CAP) : hrTargetDates;
        const attemptedHrSet = new Set(fgHrDates);
        let intradaySaved = 0;

        const incrementalHrWindow = (d) => {
          if (opts.forceHr || !isAuto || d !== today) return null;
          const prevCov = nextCoverage[d];
          if (!prevCov || prevCov.state !== 'ok' || !Number.isFinite(prevCov.lastTs)) return null;
          const dayStart = localMidnight(d, tz);
          const dayEnd = Math.min(nowS, localMidnight(addDays(d, 1), tz));
          if (dayEnd <= dayStart || prevCov.lastTs < dayStart || prevCov.lastTs > dayEnd) return null;
          const existingDay = getIntradayFn(d);
          if (!existingDay || !Array.isArray(existingDay.avg) || existingDay.avg.length < 1440) return null;
          const start = Math.max(dayStart, Math.floor((prevCov.lastTs - HR_INCREMENTAL_OVERLAP_S) / 60) * 60);
          if (start <= dayStart) return null;
          return { date: d, start, end: dayEnd, existingDay };
        };

        if (fgHrDates.length) {
          const earliestTarget = fgHrDates.slice().sort()[0];
          attemptedRanges['heart-rate'] = { fromDay: earliestTarget, toDay: today };
          if (breaker.tripped) {
            // Circuit breaker tripped during Phases 1-4: skip Phase 5 HR immediately and queue for retry.
            const failIso = new Date(nowFn()).toISOString();
            for (const d of fgHrDates) {
              failedHrDates.add(d);
              const prev = nextCoverage[d] || {};
              nextCoverage[d] = {
                state: 'failed',
                samples: prev.samples || 0,
                wornMin: prev.wornMin || 0,
                attempts: (prev.attempts || 0) + 1,
                lastAttemptAt: failIso,
              };
            }
            errors['heart-rate'] = 'network';
          } else {
            const incrementalJobs = [];
            const fullDayDates = [];
            for (const d of fgHrDates) {
              const inc = incrementalHrWindow(d);
              if (inc) incrementalJobs.push(inc);
              else fullDayDates.push(d);
            }
            const fgWindowSpan = pickHrWindowDays(nextCoverage);
            const fullWindows = packDateWindows(fullDayDates, fgWindowSpan);
            const hrTasks = [];
            for (const job of incrementalJobs) {
              hrTasks.push(async () => {
                if (job.end <= job.start) return;
                try {
                  const pts = await client.list('heart-rate', job.start, job.end);
                  hrResults[job.date] = mergeHeartRateDayIncremental(
                    job.date, job.existingDay, pts, zonesByDay[job.date] || null, tz, job.start,
                  );
                } catch (e) {
                  if (e instanceof GoogleError && (e.code === 'auth_revoked' || e.code === 'auth_changed' || e.code === 'aborted')) throw e;
                  failedHrDates.add(job.date);
                  errors['heart-rate'] = e instanceof GoogleError ? e.code : 'error';
                  const prev = nextCoverage[job.date] || {};
                  nextCoverage[job.date] = {
                    state: 'failed',
                    samples: prev.samples || 0,
                    wornMin: prev.wornMin || 0,
                    ...(prev.lastTs != null ? { lastTs: prev.lastTs } : {}),
                    attempts: (prev.attempts || 0) + 1,
                    lastAttemptAt: new Date(nowFn()).toISOString(),
                  };
                }
              });
            }
            for (const winDates of fullWindows) {
              hrTasks.push(async () => {
                const winStart = localMidnight(winDates[0], tz);
                const winEnd = Math.min(nowS, localMidnight(addDays(winDates[winDates.length - 1], 1), tz));
                if (winEnd <= winStart) return;
                try {
                  const pts = await client.list('heart-rate', winStart, winEnd);
                  const mappedWin = mapHeartRateWindowDetailed(winDates, pts, zonesByDay, tz);
                  for (const d of winDates) hrResults[d] = mappedWin[d];
                } catch (e) {
                  if (e instanceof GoogleError && (e.code === 'auth_revoked' || e.code === 'auth_changed' || e.code === 'aborted')) throw e;
                  errors['heart-rate'] = e instanceof GoogleError ? e.code : 'error';
                  const failIso = new Date(nowFn()).toISOString();
                  for (const d of winDates) {
                    failedHrDates.add(d);
                    const prev = nextCoverage[d] || {};
                    nextCoverage[d] = {
                      state: 'failed',
                      samples: prev.samples || 0,
                      wornMin: prev.wornMin || 0,
                      ...(prev.lastTs != null ? { lastTs: prev.lastTs } : {}),
                      attempts: (prev.attempts || 0) + 1,
                      lastAttemptAt: failIso,
                    };
                  }
                }
              });
            }
            try {
              await runPool(hrTasks, SYNC_CONCURRENCY);
            } catch (e) {
              if (e instanceof GoogleError && e.code === 'aborted' && startClearGen !== getClearGenerationFn()) {
                return { ok: false, aborted: true, status: info() };
              }
              throw e;
            }
            const doneIso = new Date(nowFn()).toISOString();
            for (const d of fgHrDates.slice().sort()) {
              const detail = hrResults[d];
              if (!detail) continue;
              const prev = nextCoverage[d] || {};
              if (detail.status === 'unchanged') {
                nextCoverage[d] = {
                  ...prev,
                  state: 'ok',
                  complete: prev.complete === true || d < yesterday || (d === yesterday && nowS >= today0100Sec),
                  attempts: 0,
                  lastAttemptAt: doneIso,
                };
              } else if (detail.status === 'ok' && detail.mapped) {
                intradayMap[d] = detail.mapped.intraday;
                mergeDay(d, detail.mapped.summary);
                const nextLastTs = detail.lastTs != null
                  ? Math.max(prev.lastTs || 0, detail.lastTs)
                  : (prev.lastTs ?? null);
                nextCoverage[d] = {
                  state: 'ok',
                  complete: d < yesterday || (d === yesterday && nowS >= today0100Sec),
                  samples: detail.samples,
                  wornMin: detail.wornMin,
                  ...(nextLastTs != null ? { lastTs: nextLastTs } : {}),
                  attempts: 0,
                  lastAttemptAt: doneIso,
                };
              } else {
                // Distinguish empty vs filtered and bound retries for historical days (>2d old)
                const isRecent = d >= yesterday;
                nextCoverage[d] = {
                  state: detail.status,
                  samples: 0,
                  wornMin: 0,
                  attempts: isRecent ? 0 : (prev.attempts || 0) + 1,
                  lastAttemptAt: doneIso,
                };
              }
            }
          }
        }
        // Carry forward any pending failed HR dates that were NOT attempted this run (e.g. capped auto-sync)
        // along with any dates that failed during this run.
        const remainingFailedHr = [...new Set([
          ...[...pendingFailedHr].filter((d) => !attemptedHrSet.has(d)),
          ...failedHrDates,
        ])].sort();
        if (remainingFailedHr.length) {
          attemptedRanges['heart-rate'] = { fromDay: remainingFailedHr[0], toDay: today, dates: remainingFailedHr };
          if (!errors['heart-rate']) errors['heart-rate'] = 'pending_retry';
        } else if (fgHrDates.length) {
          nextWatermarks['heart-rate'] = { lastSuccessAt: new Date(nowFn()).toISOString(), upToDay: today };
        }

        if (startClearGen !== getClearGenerationFn() || !isGrantUnchanged(syncGrant)) {
          return { ok: false, aborted: true, status: info() };
        }
        ensureAccountOwnership(saved.sub, saved.email, { allowBindEmpty: true });

        const dateList = Object.keys(days).sort();
        const nextWindows = {};
        for (const [m, w] of Object.entries(prevWin)) {
          if (!attemptedRanges[m]) nextWindows[m] = w;
        }
        for (const m of Object.keys(errors)) {
          nextWindows[m] = attemptedRanges[m] || { fromDay: baseDailyFrom, toDay: today };
        }
        const failedMetrics = Object.keys(nextWindows);
        const hadErrors = failedMetrics.length > 0;
        const earliestFailed = failedMetrics.length ? failedMetrics.map((m) => nextWindows[m].fromDay).sort()[0] : null;
        const report = {
          daysSynced: dateList.length,
          dateRange: dateList.length ? [dateList[0], dateList[dateList.length - 1]] : null,
          sleepSessions: sleepSessions.length,
          intradayDays: Object.keys(intradayMap).length,
          pairedDevices,
          errors: Object.keys(errors).length ? errors : null,
          partial: hadErrors,
          ...(breaker.tripped ? { circuitBroken: true } : {}),
        };

        if (Object.keys(intradayMap).length) {
          intradaySaved = saveIntradayFn(dataDir, intradayMap);
          report.intradaySaved = intradaySaved;
        }
        const clearSleepDates = [];
        let reconcileSleep = null;
        if (sleepResult && !errors.sleep && attemptedRanges.sleep && attemptedRanges.sleep.fromDay) {
          reconcileSleep = { source: 'google-health-api', fromDay: attemptedRanges.sleep.fromDay, toDay: today };
          for (let d = attemptedRanges.sleep.fromDay; d <= today; d = addDays(d, 1)) {
            if (!sleepResult.daySleep[d]) clearSleepDates.push(d);
          }
        }
        const reconcileExercises = exerciseResult !== null && !errors.exercise && attemptedRanges.exercise && attemptedRanges.exercise.fromDay
          ? { source: 'google-health-api', fromDay: attemptedRanges.exercise.fromDay, toDay: today }
          : null;
        if (dateList.length || sleepSessions.length || exerciseRows.length || clearSleepDates.length || reconcileSleep || reconcileExercises) {
          mergeRealFn({
            days,
            sleep: sleepSessions,
            exercises: exerciseRows,
            ...(clearSleepDates.length ? { clearSleepDates } : {}),
            ...(reconcileSleep ? { reconcileSleep } : {}),
            ...(reconcileExercises ? { reconcileExercises } : {}),
          }, {
            source: 'google-health-api',
            days: dateList.length,
            files: 0,
            range: report.dateRange,
          });
        }

        const remainingPendingHr = [...new Set([
          ...[...prevPendingHr].filter((d) => !attemptedHrSet.has(d) && !failedHrDates.has(d)),
          ...bgHrDates,
        ])].filter((d) => d >= minAllowedFrom && d <= today && !shouldSkipHistoricalHr(d)).sort();

        const latestSaved = readAuth();
        const nowIso = new Date(nowFn()).toISOString();
        if (isGrantUnchanged(syncGrant, latestSaved)) {
          writeAuth({
            ...latestSaved,
            pairedDevices,
            pairedDevicesCheckedAt,
            metricWatermarks: nextWatermarks,
            hrCoverage: nextCoverage,
            pendingHrDates: remainingPendingHr.length ? remainingPendingHr : null,
            lastAttemptAt: nowIso,
            lastSyncAt: hadErrors ? (latestSaved.lastSyncAt || null) : nowIso,
            failedSync: hadErrors ? { fromDay: earliestFailed, toDay: today, metrics: failedMetrics, windows: nextWindows, at: nowIso } : null,
            lastError: hadErrors ? `${failedMetrics.join(', ')}: ${Object.values(errors)[0] || 'pending_retry'}` : null,
            lastReport: report,
          });
        }
        const launchBg = bgHrDates.length > 0 && !breaker.tripped && !queuedSync && isGrantUnchanged(syncGrant);
        if (launchBg) {
          runBackgroundHrBackfill(bgHrDates, { syncGrant, startClearGen, zonesByDay, today, yesterday, minAllowedFrom, hrCoverage: nextCoverage });
        }
        return { ok: !hadErrors, partial: hadErrors, report, backgroundHrPending: launchBg ? bgHrDates.length : 0, status: info() };
      } catch (e) {
        const code = e instanceof GoogleError ? e.code : 'sync_failed';
        const latestSaved = readAuth();
        const stillSameAuth = syncGrant ? isGrantUnchanged(syncGrant, latestSaved) : false;
        if (stillSameAuth && (latestSaved.refreshToken || latestSaved.clientId)) {
          writeAuth({ ...latestSaved, lastError: code });
        }
        throw e;
      } finally {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        syncing = false;
        if (syncPromise === p) {
          syncPromise = null;
          activeSyncMeta = null;
        }
      }
    })();
    syncPromise = p;
    return p;
  }

  function info(reqOrigin) {
    const creds = clientCreds();
    const saved = readAuth();
    const connected = !!(saved.refreshToken && !saved.revokedAt);
    const revoked = !!saved.revokedAt;
    const clientConfigured = !!(creds.clientId && creds.clientSecret);
    return {
      available: true,
      clientConfigured,
      fromEnv: creds.fromEnv,
      clientIdMasked: maskClientId(creds.clientId),
      hasClientSecret: !!creds.clientSecret,
      redirectUri: resolveRedirectUri(reqOrigin),
      configured: connected,
      connected,
      revoked,
      email: saved.email || null,
      name: saved.name || null,
      pairedDevices: saved.pairedDevices || 'unknown',
      syncing,
      hrBackfill,
      autoSyncPaused: !!(autoSyncPaused || saved.autoSyncPaused),
      lastSyncAt: saved.lastSyncAt || null,
      lastAttemptAt: saved.lastAttemptAt || null,
      failedSync: saved.failedSync || null,
      lastError: saved.lastError || null,
      lastReport: saved.lastReport || null,
      signupUrl: HEALTH_SIGNUP_URL,
    };
  }

  function status() {
    const i = info();
    let note;
    if (i.connected) {
      const when = i.lastSyncAt
        ? `, last sync ${new Date(i.lastSyncAt).toLocaleString('en-IN', { timeZone: tz, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })} IST`
        : ', connected — ready to sync';
      note = `Connected as ${i.email || 'Google account'}${when}`;
    } else if (i.revoked) {
      note = 'Google access expired or was revoked. Reconnect in Settings.';
    } else if (i.clientConfigured) {
      note = 'OAuth client configured. Connect your Google account in Settings for live sync.';
    } else {
      note = 'Add your Google OAuth Client ID and Secret in Settings (or .env) to sync live from Google Health API v4.';
    }
    return { available: true, configured: i.connected, note };
  }

  function reqOriginOf(req) {
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    return host ? `${proto}://${host}` : '';
  }

  let autoTimer = null;
  function startAutoSync() {
    if (autoTimer || env.GOOGLE_HEALTH_AUTO_SYNC === 'false') return;
    autoTimer = setInterval(() => {
      const i = info();
      if (i.autoSyncPaused || !i.connected || !i.clientConfigured || i.syncing || i.hrBackfill) return;
      sync({ days: 7, auto: true }).catch((e) => {
        console.warn('[google-health] auto-sync:', e instanceof GoogleError ? e.code : e.message);
      });
    }, AUTO_SYNC_MS);
    if (autoTimer.unref) autoTimer.unref();
  }

  function privateRouter() {
    startAutoSync();
    const router = express.Router();

    router.get('/api/google-health/status', (req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json(info(reqOriginOf(req)));
    });

    router.post('/api/google-health/config', (req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        res.json({ ok: true, status: saveConfig(req.body || {}) });
      } catch (e) {
        res.status(e.status || 400).json({ error: e.code || 'bad_config' });
      }
    });

    router.post('/api/google-health/config/clear', (req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json({ ok: true, status: clearConfig() });
    });

    router.get(['/oauth/start', '/api/google-health/auth/start'], (req, res) => {
      try {
        const { url } = authUrl({ reqOrigin: reqOriginOf(req), forceConsent: req.query.switch === '1' || req.query.consent === '1' });
        res.redirect(302, url);
      } catch (e) {
        res.redirect(302, `/#/data?google=${encodeURIComponent(e.code || 'not_configured')}`);
      }
    });

    router.get('/oauth/callback', async (req, res) => {
      const back = (code) => res.redirect(302, `/#/data?google=${encodeURIComponent(code)}`);
      try {
        await handleCallback({ code: req.query.code, state: req.query.state, error: req.query.error });
        // Fire-and-forget initial sync so redirect returns immediately
        sync().catch((e) => console.warn('[google-health] initial sync:', e instanceof GoogleError ? e.code : e.message));
        return back('connected');
      } catch (e) {
        console.warn('[google-health] oauth callback:', e instanceof GoogleError ? e.code : e.name);
        return back(e instanceof GoogleError ? e.code : 'error');
      }
    });

    router.post('/api/google-health/sync', async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        const { days, intradayDays, forceHr } = req.body || {};
        const result = await sync({ days, intradayDays, forceHr });
        res.json(result);
      } catch (e) {
        const code = e instanceof GoogleError ? e.code : 'sync_failed';
        const http = code === 'not_connected' || code === 'auth_revoked' ? 401 : (code === 'account_mismatch' || code === 'auth_changed' ? 409 : (code === 'not_configured' ? 400 : 502));
        res.status(http).json({ error: code, status: info(reqOriginOf(req)) });
      }
    });

    router.post('/api/google-health/disconnect', async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        res.json({ ok: true, status: await disconnect() });
      } catch (e) {
        res.status(502).json({ error: e instanceof GoogleError ? e.code : 'disconnect_failed' });
      }
    });

    return router;
  }

  return {
    id: 'google-health-api',
    label: 'Google Health API (live sync)',
    kind: 'live',
    status,
    info,
    saveConfig,
    clearConfig,
    authUrl,
    handleCallback,
    getAccessToken,
    disconnect,
    sync,
    pauseAutoSync,
    resumeAutoSync,
    privateRouter,
  };
}

const defaultConnector = createConnector();

module.exports = {
  ...defaultConnector,
  createConnector,
  GoogleError,
  ALL_SCOPES,
  HEALTH_SCOPES,
  buildFilter,
  localWindows,
  localDay,
  localMidnight,
  mapDaily,
  mapRollup,
  mapSleep,
  mapHeartRateDay,
  mapHeartRateWindowDetailed,
  mergeHeartRateDayIncremental,
  packDateWindows,
  pickHrWindowDays,
  mapStepsHourly,
  mapStepsHourlyRollup,
  parsePairedDevices,
  errorCode,
};
