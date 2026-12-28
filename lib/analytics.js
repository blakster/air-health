'use strict';
const { dateRange, addDays, todayLocal, mean, sd, round } = require('./util');

const METRICS = {
  resting_hr: { label: 'Resting heart rate', unit: 'bpm', dec: 1 },
  hrv: { label: 'HRV (RMSSD)', unit: 'ms', dec: 1 },
  steps: { label: 'Steps', unit: '', dec: 0 },
  sleep_minutes: { label: 'Sleep', unit: 'min', dec: 0 },
  sleep_score: { label: 'Sleep score', unit: '', dec: 0 },
  readiness: { label: 'Readiness', unit: '', dec: 0 },
  active_minutes: { label: 'Active minutes', unit: 'min', dec: 0 },
  calories: { label: 'Calories', unit: 'kcal', dec: 0 },
  spo2_avg: { label: 'SpO2', unit: '%', dec: 1 },
  breathing_rate: { label: 'Breathing rate', unit: 'br/min', dec: 1 },
  skin_temp_c: { label: 'Skin temperature', unit: '°C', dec: 1 },
};

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
function percentile(arr, p) {
  const s = arr.filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return null;
  const idx = clamp(p, 0, 1) * (s.length - 1);
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (idx - lo);
}
const median = (arr) => percentile(arr, 0.5);

// Minutes relative to 12:00 noon so 23:30 and 00:30 are close (690 / 750).
function clockFromNoon(iso) { if (!iso) return null; const m = iso.match(/T(\d{2}):(\d{2})/); if (!m) return null; const t = +m[1] * 60 + +m[2]; return (t - 720 + 1440) % 1440; }
function noonToClock(v) { if (v == null) return null; const t = ((Math.round(v + 720) % 1440) + 1440) % 1440; return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; }

// Winsorized EWMA baseline (Pulse-style): resistant to sick nights & outliers, with sick-day exclusion.
const EWMA_FLOORS = {
  resting_hr: 2.0, hrv: 5.0, breathing_rate: 0.5, spo2_avg: 0.5, skin_temp_c: 0.3,
  sleep_minutes: 30, steps: 1200, readiness: 6, active_minutes: 10, sleep_score: 5,
};
function foldEwma(rows, key, tags) {
  const floor = EWMA_FLOORS[key] ?? 1.0;
  const alphaCenterSlow = 1 - Math.exp(-Math.LN2 / 14);
  const alphaCenterFast = 1 - Math.exp(-Math.LN2 / 3);
  const alphaSpread = 1 - Math.exp(-Math.LN2 / 21);
  let center = null, spread = floor, nValid = 0, lastIdx = -1;
  const dec = (METRICS[key] && METRICS[key].dec) ?? 1;

  rows.forEach((r, i) => {
    const v = r[key];
    const isSick = !!(tags[r.date] && tags[r.date].sick);
    const stale = lastIdx >= 0 && (i - lastIdx) > 14;
    const status = nValid < 4 ? 'calibrating' : (stale ? 'stale' : (nValid < 14 ? 'provisional' : 'trusted'));
    if (center != null && nValid >= 4) {
      const effSpread = nValid < 8 ? Math.max(floor, spread * 1.8) : Math.max(floor, spread);
      r[`${key}_base`] = round(center, dec);
      r[`${key}_sd`] = round(1.253 * effSpread, 2);
      r[`${key}_status`] = status;
      r[`${key}_n`] = nValid;
    } else {
      r[`${key}_status`] = 'calibrating';
      r[`${key}_n`] = nValid;
    }
    if (v == null || !Number.isFinite(v) || isSick) return;
    if (center == null) {
      center = v;
      spread = floor;
      nValid = 1;
      lastIdx = i;
      return;
    }
    const effSpread = Math.max(floor, spread);
    const diff = v - center;
    // Reject hard outliers (> 5 * spread) once established so one illness spike doesn't poison baseline
    if (nValid >= 8 && Math.abs(diff) > 5 * effSpread) return;
    const clipped = clamp(diff, -3 * effSpread, 3 * effSpread);
    const ac = nValid < 8 ? alphaCenterFast : alphaCenterSlow;
    center += ac * clipped;
    spread = Math.max(floor, spread + alphaSpread * (Math.abs(clipped) - spread));
    nValid++;
    lastIdx = i;
  });
}

// Deterministic seeded PRNG for reproducible bootstrap CIs (Mulberry32 + FNV-1a).
function hashSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h;
}
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function bootstrapDiff(yesVals, noVals, seedKey) {
  if (yesVals.length < 4 || noVals.length < 4) return null;
  const obs = mean(yesVals) - mean(noVals);
  const rand = mulberry32(hashSeed(seedKey));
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
  const ciLow = round(diffs[Math.floor(B * 0.05)], 1);
  const ciHigh = round(diffs[Math.floor(B * 0.95)], 1);
  const delta = round(obs, 1);
  const tone = ciLow > 0 ? 'good' : (ciHigh < 0 ? 'bad' : 'neutral');
  return { delta, ciLow, ciHigh, tone, yesN: ny, noN: nn };
}

// Kaminsky et al. (2015) FRIEND VO2max norms (mL/kg/min) at [5, 10, 25, 50, 75, 90, 95] percentiles.
const FRIEND_PCTS = [5, 10, 25, 50, 75, 90, 95];
const FRIEND_TABLE = {
  male: [
    [29, [29.0, 32.1, 40.1, 48.0, 55.2, 61.8, 66.3]],
    [39, [27.2, 30.2, 35.9, 42.4, 49.2, 56.5, 59.8]],
    [49, [24.2, 26.8, 31.9, 37.8, 45.0, 52.1, 55.6]],
    [59, [20.9, 22.8, 27.1, 32.6, 39.7, 45.6, 50.7]],
    [69, [17.4, 19.8, 23.7, 28.2, 34.5, 40.3, 43.0]],
    [120, [16.3, 17.1, 20.4, 24.4, 30.4, 36.6, 39.7]],
  ],
  female: [
    [29, [21.7, 23.9, 30.5, 37.6, 44.7, 51.3, 56.0]],
    [39, [19.0, 20.9, 25.3, 30.2, 36.1, 41.4, 45.8]],
    [49, [17.0, 18.8, 22.1, 26.7, 32.4, 38.4, 41.7]],
    [59, [16.0, 17.3, 19.9, 23.4, 27.6, 32.0, 35.9]],
    [69, [13.4, 14.6, 17.2, 20.0, 23.8, 27.0, 29.4]],
    [120, [13.1, 13.6, 15.6, 18.3, 20.8, 23.1, 24.1]],
  ],
};
function vo2Percentile(vo2, age, sex) {
  if (vo2 == null || !Number.isFinite(vo2)) return null;
  const effAge = age || 30;
  const effSex = sex === 'female' ? 'female' : 'male';
  const rows = FRIEND_TABLE[effSex];
  const band = (rows.find(([maxA]) => effAge <= maxA) || rows[rows.length - 1])[1];
  let pct = 5;
  if (vo2 <= band[0]) pct = 5;
  else if (vo2 >= band[band.length - 1]) pct = 95;
  else {
    for (let i = 0; i < band.length - 1; i++) {
      if (vo2 >= band[i] && vo2 <= band[i + 1]) {
        const f = (vo2 - band[i]) / Math.max(0.01, band[i + 1] - band[i]);
        pct = Math.round(FRIEND_PCTS[i] + f * (FRIEND_PCTS[i + 1] - FRIEND_PCTS[i]));
        break;
      }
    }
  }
  const category = pct >= 80 ? 'Superior' : pct >= 60 ? 'Excellent' : pct >= 40 ? 'Good' : pct >= 20 ? 'Fair' : 'Poor';
  return { vo2: round(vo2, 1), percentile: pct, category, assumedDefaults: !age || !sex };
}

const HABIT_DEFS = [
  { id: 'caffeine_late', label: 'Late caffeine' },
  { id: 'alcohol', label: 'Alcohol' },
  { id: 'late_meal', label: 'Late meal' },
  { id: 'hard_workout', label: 'Hard workout' },
  { id: 'high_stress', label: 'High stress' },
  { id: 'travel', label: 'Travel' },
  { id: 'sauna', label: 'Sauna' },
  { id: 'creatine', label: 'Creatine' },
];

function habitState(tag, id) {
  if (!tag || !tag.habits) return null;
  if (Array.isArray(tag.habits)) return tag.habits.includes(id) ? true : null;
  if (typeof tag.habits === 'object') {
    if (tag.habits[id] === true) return true;
    if (tag.habits[id] === false) return false;
  }
  return null;
}

const MIN_TRACKED_SLEEP_MIN = 60;
const MIN_NAP_MIN = 15;
const SLEEP_DAY_KEYS = ['sleep_minutes', 'time_in_bed', 'sleep_deep', 'sleep_light', 'sleep_rem', 'sleep_wake', 'sleep_efficiency', 'bedtime', 'waketime', 'sleep_stages', 'sleep_score'];

function computeImpacts(rows, settings = {}) {
  const impactWindow = rows.slice(-90);
  const behaviorDefs = [
    { id: 'sleep_85', label: '85%+ Sleep performance', auto: true, test: (r) => r.sleep_perf != null ? r.sleep_perf >= 85 : null },
    { id: 'consistent_bed', label: 'Consistent bedtime (±30m)', auto: true, test: (r, idx, arr) => {
      if (r.bed_clock == null) return null;
      const prior = arr.slice(Math.max(0, idx - 14), idx).map((x) => x.bed_clock).filter((x) => x != null);
      if (prior.length < 4) return null;
      return Math.abs(r.bed_clock - median(prior)) <= 30;
    } },
    { id: 'steps_goal', label: `${Math.round((settings.stepGoal || 10000) / 1000)}k+ step day`, auto: true, test: (r) => r.steps != null ? r.steps >= (settings.stepGoal || 10000) : null },
    { id: 'high_strain', label: 'High strain day (14+)', auto: true, test: (r) => r.strain != null ? r.strain >= 14 : null },
    ...HABIT_DEFS.map((h) => ({ id: h.id, label: h.label, auto: false, test: (r) => habitState(r.tag, h.id) })),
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
    const stat = bootstrapDiff(yes, no, b.id);
    if (stat) impacts.push({ id: b.id, label: b.label, auto: b.auto, ...stat });
  }
  impacts.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  return impacts;
}

function computeFitness(rows, consistency, baseSleepNeed, settings = {}) {
  const latestVo2Row = [...rows].reverse().find((r) => r.vo2_max != null);
  const fitnessLevel = latestVo2Row ? vo2Percentile(latestVo2Row.vo2_max, settings.age, settings.sex) : null;

  const last30 = rows.slice(-30);
  const avg30 = (k) => mean(last30.map((r) => r[k]).filter((x) => x != null));
  const faFactors = [];
  const pushFa = (key, label, years, detail, leverText) => faFactors.push({ key, label, years: round(years, 1), detail, leverText });
  const rhr30 = avg30('resting_hr');
  if (rhr30 != null) {
    const y = clamp((rhr30 - 62) * 0.25, -3.5, 4.5);
    pushFa('resting_hr', 'Resting HR', y, `${round(rhr30, 1)} bpm (30d avg)`, 'Aerobic Zone 2 cardio tends to lower resting HR over 4–8 weeks');
  }
  const slp30 = avg30('sleep_minutes');
  if (slp30 != null) {
    const y = slp30 >= 420 && slp30 <= 540 ? -1.2 : clamp(Math.abs(slp30 - 450) / 40, 0, 3.5);
    pushFa('sleep', 'Sleep duration', y, `${fmtMin(slp30)} (30d avg)`, `Getting closer to ${fmtMin(baseSleepNeed)} a night`);
  }
  if (consistency) {
    const y = clamp((75 - consistency.score) * 0.06, -1.8, 2.5);
    pushFa('regularity', 'Sleep regularity', y, `${consistency.score}/100 (±${consistency.sdBedMin}m bedtime)`, 'Keeping bedtime within ±30 minutes night to night');
  }
  const steps30 = avg30('steps');
  if (steps30 != null) {
    const y = clamp((8000 - steps30) / 2200, -2.5, 3.0);
    pushFa('steps', 'Daily steps', y, `${Math.round(steps30).toLocaleString('en-IN')}/day (30d avg)`, 'Adding ~2,000 daily walking steps');
  }
  const act30 = avg30('active_minutes');
  if (act30 != null) {
    const y = clamp((30 - act30) / 14, -2.5, 2.5);
    pushFa('active', 'Active minutes', y, `${Math.round(act30)} min/day (30d avg)`, 'Reaching 30+ moderate-to-vigorous minutes per day');
  }
  if (fitnessLevel) {
    const y = clamp((50 - fitnessLevel.percentile) * 0.09, -4.0, 4.0);
    pushFa('vo2_max', 'VO₂ max', y, `${fitnessLevel.vo2} (${fitnessLevel.percentile}th pct${fitnessLevel.assumedDefaults ? ' est.' : ''} · ${fitnessLevel.category})`, 'Weekly interval or tempo sessions to lift VO₂ max');
  }
  const deltaYears = faFactors.length >= 3 ? round(clamp(faFactors.reduce((s, f) => s + f.years, 0) * 0.75, -10, 10), 1) : null;
  const biggestLever = faFactors.length ? [...faFactors].sort((a, b) => b.years - a.years)[0] : null;
  const fitnessAge = deltaYears != null ? {
    chronologicalAge: settings.age || null,
    estimatedAge: settings.age ? round(settings.age + deltaYears, 1) : null,
    deltaYears,
    factors: faFactors,
    biggestLever: biggestLever && biggestLever.years > -0.2 ? biggestLever : null,
  } : null;
  return { fitnessLevel, fitnessAge };
}

function computeStreaks(rows, stepGoal = 10000) {
  const goal = stepGoal || 10000;
  const last30 = rows.slice(-30);
  const todayStr = todayLocal();
  let cur = 0, best = 0, run = 0;
  for (const r of rows) { if (r.steps != null && r.steps >= goal) { run++; best = Math.max(best, run); } else if (r.date === todayStr) continue; else run = 0; }
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].steps != null && rows[i].steps >= goal) cur++;
    else if (i === rows.length - 1 && (rows[i].steps == null || rows[i].date === todayStr)) continue;
    else break;
  }
  return { goal, current: cur, longest: best, hitLast30: last30.filter((r) => r.steps >= goal).length, daysLast30: last30.filter((r) => r.steps != null).length };
}

function buildSettingsDelta(dataset, prevSettings = {}, nextSettings = {}) {
  const stepChanged = (prevSettings.stepGoal || 10000) !== (nextSettings.stepGoal || 10000);
  const sleepChanged = (prevSettings.sleepGoalMinutes || 450) !== (nextSettings.sleepGoalMinutes || 450);
  const ageSexChanged = (prevSettings.age || null) !== (nextSettings.age || null) || (prevSettings.sex || '') !== (nextSettings.sex || '');
  if (!stepChanged && !sleepChanged && !ageSexChanged) return {};

  const dates = Object.keys(dataset.days || {}).sort();
  if (!dates.length) return {};

  if (!sleepChanged) {
    const all = dateRange(dates[0], dates[dates.length - 1]);
    const tags = dataset.tags || {};
    const delta = {};
    if (stepChanged) {
      const stepRows = all.map((d) => ({ date: d, steps: dataset.days[d] ? dataset.days[d].steps : undefined }));
      delta.streaks = computeStreaks(stepRows, nextSettings.stepGoal);
      delta.recomputeImpacts = true;
    }
    if (ageSexChanged) {
      const lightRows = all.map((d) => {
        const raw = dataset.days[d] || {};
        const slp = raw.sleep_minutes != null && raw.sleep_minutes >= MIN_TRACKED_SLEEP_MIN ? raw.sleep_minutes : undefined;
        return {
          date: d,
          resting_hr: raw.resting_hr,
          sleep_minutes: slp,
          steps: raw.steps,
          active_minutes: raw.active_minutes,
          vo2_max: raw.vo2_max,
          bed_clock: slp != null ? clockFromNoon(raw.bedtime) : null,
          wake_clock: slp != null ? clockFromNoon(raw.waketime) : null,
          tag: tags[d] || null,
        };
      });
      const last14 = lightRows.slice(-14);
      const bed14 = last14.map((r) => r.bed_clock).filter((x) => x != null);
      const wake14 = last14.map((r) => r.wake_clock).filter((x) => x != null);
      const sdBed = sd(bed14), sdWake = sd(wake14);
      const consistency = bed14.length >= 5 ? {
        avgBedtime: noonToClock(mean(bed14)), avgWaketime: noonToClock(mean(wake14)),
        sdBedMin: round(sdBed), sdWakeMin: round(sdWake),
        score: Math.max(0, Math.min(100, Math.round(100 - ((sdBed || 0) + (sdWake || 0)) / 2 * 0.9))),
      } : null;
      const goalSleep = nextSettings.sleepGoalMinutes || 450;
      const priorSleeps = lightRows.slice(Math.max(0, lightRows.length - 61), Math.max(0, lightRows.length - 1))
        .filter((x) => x.sleep_minutes != null && x.sleep_minutes >= 180 && !(x.tag && x.tag.sick))
        .map((x) => x.sleep_minutes);
      const p75Prior = priorSleeps.length >= 7 ? percentile(priorSleeps, 0.75) : null;
      const baseSleepNeed = p75Prior != null ? Math.round(clamp(Math.max(p75Prior, goalSleep), 420, 570)) : goalSleep;
      const { fitnessLevel, fitnessAge } = computeFitness(lightRows, consistency, baseSleepNeed, nextSettings);
      delta.fitnessLevel = fitnessLevel;
      delta.fitnessAge = fitnessAge;
    }
    return delta;
  }

  const a = build(dataset, nextSettings);
  if (a.empty) return {};
  const rowPatches = a.rows.map((r) => {
    const p = {
      d: r.date,
      sn: r.sleep_need,
      sd: r.sleep_debt ?? 0,
    };
    if (r.sleep_perf != null) p.sp = r.sleep_perf;
    if (r.sleep_score_val != null) p.ssv = r.sleep_score_val;
    if (r.sleep_score_src != null) p.sss = r.sleep_score_src;
    if (r.sleep_score_val_avg7 != null) p.ssa = r.sleep_score_val_avg7;
    if (r.readiness == null) {
      if (r.recovery != null) p.rec = r.recovery;
      if (r.recovery_src != null) p.rsrc = r.recovery_src;
      if (r.readiness_state != null) p.rs = r.readiness_state;
      if (r.recovery_band != null) p.rb = r.recovery_band;
      if (r.recovery_why && r.recovery_why.estimate != null) p.est = r.recovery_why.estimate;
      if (r.strain_target) p.st = r.strain_target;
    }
    return p;
  });
  return {
    rowPatches,
    sleepPlanner: a.sleepPlanner,
    sleepScore: a.sleepScore,
    impacts: a.impacts,
    fitnessLevel: a.fitnessLevel,
    fitnessAge: a.fitnessAge,
    weekly: a.weekly,
    ...(stepChanged ? { streaks: a.streaks } : {}),
  };
}

function build(dataset, settings = {}) {
  const dates = Object.keys(dataset.days || {}).sort();
  if (!dates.length) return { empty: true, isSample: dataset.isSample };
  const all = dateRange(dates[0], dates[dates.length - 1]);
  const tags = dataset.tags || {};
  const exercises = Array.isArray(dataset.exercises) ? dataset.exercises : [];
  // Reconcile naps from stored session list (so already-synced main:false naps surface immediately).
  const napsByDate = new Map();
  for (const s of (dataset.sleep || [])) {
    if (!s || !s.date || s.main !== false || (s.minutes_asleep || 0) < MIN_NAP_MIN) continue;
    const list = napsByDate.get(s.date) || [];
    list.push({ start: s.start || null, end: s.end || null, minutes: Math.round(s.minutes_asleep) });
    napsByDate.set(s.date, list);
  }
  const rows = all.map((d) => {
    const r = {
      date: d,
      ...(dataset.days[d] || {}),
      tag: tags[d] || null,
    };
    // Guard against already-stored 0-min, awake-only, or <60m dead-band/off-wrist stub sleep records.
    if (r.sleep_minutes == null || r.sleep_minutes < MIN_TRACKED_SLEEP_MIN) {
      for (const k of SLEEP_DAY_KEYS) delete r[k];
    }
    const dayNaps = Array.isArray(r.naps) && r.naps.length
      ? r.naps.filter((n) => n && (n.minutes || 0) >= MIN_NAP_MIN)
      : (napsByDate.get(d) || []);
    if (dayNaps.length) {
      r.naps = dayNaps.sort((a, b) => (a.start || '').localeCompare(b.start || ''));
      r.nap_minutes = r.naps.reduce((t, n) => t + Math.round(n.minutes), 0);
    } else {
      delete r.naps;
      delete r.nap_minutes;
    }
    if (r.sleep_minutes != null || r.nap_minutes != null) {
      r.total_sleep_minutes = (r.sleep_minutes || 0) + (r.nap_minutes || 0);
    }
    return r;
  });
  const series = (k) => rows.map((r) => (r[k] == null ? null : r[k]));

  // Rolling 7-day averages + Winsorized EWMA baselines (sick days excluded from baselines).
  for (const k of ['resting_hr', 'hrv', 'steps', 'sleep_minutes', 'readiness', 'active_minutes', 'sleep_score', 'breathing_rate', 'spo2_avg', 'skin_temp_c']) {
    const s = series(k);
    rows.forEach((r, i) => {
      const w = s.slice(Math.max(0, i - 6), i + 1).filter((x) => x != null);
      r[`${k}_avg7`] = w.length >= 3 ? round(mean(w), METRICS[k].dec) : null;
    });
    foldEwma(rows, k, tags);
  }

  // Sleep clocks & consistency over last 14 nights.
  rows.forEach((r) => { r.bed_clock = clockFromNoon(r.bedtime); r.wake_clock = clockFromNoon(r.waketime); });
  const last14 = rows.slice(-14);
  const bed14 = last14.map((r) => r.bed_clock).filter((x) => x != null);
  const wake14 = last14.map((r) => r.wake_clock).filter((x) => x != null);
  const sdBed = sd(bed14), sdWake = sd(wake14);
  const consistency = bed14.length >= 5 ? {
    avgBedtime: noonToClock(mean(bed14)), avgWaketime: noonToClock(mean(wake14)),
    sdBedMin: round(sdBed), sdWakeMin: round(sdWake),
    score: Math.max(0, Math.min(100, Math.round(100 - ((sdBed || 0) + (sdWake || 0)) / 2 * 0.9))),
  } : null;

  // Prior-only Personalized Sleep Need + Sleep Performance (0-100) + strict 14-night Rolling Sleep Debt Ledger.
  const goalSleep = settings.sleepGoalMinutes || 450;
  rows.forEach((r, i) => {
    const priorSleeps = rows.slice(Math.max(0, i - 60), i)
      .filter((x) => x.sleep_minutes != null && x.sleep_minutes >= 180 && !(x.tag && x.tag.sick))
      .map((x) => x.sleep_minutes);
    const p75Prior = priorSleeps.length >= 7 ? percentile(priorSleeps, 0.75) : null;
    const dayNeed = p75Prior != null ? Math.round(clamp(Math.max(p75Prior, goalSleep), 420, 570)) : goalSleep;
    r.sleep_need = dayNeed;

    const priorBeds = rows.slice(Math.max(0, i - 14), i).map((x) => x.bed_clock).filter((x) => x != null);
    const medBed = priorBeds.length >= 4 ? median(priorBeds) : null;
    if (r.sleep_minutes != null) {
      const durScore = clamp((r.sleep_minutes / dayNeed) * 100, 0, 100);
      const eff = r.sleep_efficiency != null ? r.sleep_efficiency : (r.time_in_bed > 0 ? (r.sleep_minutes / r.time_in_bed) * 100 : null);
      const effScore = eff != null ? clamp(eff, 0, 100) : null;
      let restScore = null;
      if (r.sleep_deep != null && r.sleep_rem != null && r.sleep_minutes > 0) {
        const restShare = (r.sleep_deep + r.sleep_rem) / r.sleep_minutes;
        const deepShare = r.sleep_deep / r.sleep_minutes;
        restScore = clamp((restShare / 0.5) * 100, 0, 100) * (0.5 + 0.5 * clamp(deepShare / 0.13, 0, 1));
      }
      const consScore = medBed != null && r.bed_clock != null ? clamp(100 - Math.abs(r.bed_clock - medBed) * 1.1, 0, 100) : null;
      const comps = [
        [durScore, 0.5],
        ...(effScore != null ? [[effScore, 0.2]] : []),
        ...(restScore != null ? [[restScore, 0.2]] : []),
        ...(consScore != null ? [[consScore, 0.1]] : []),
      ];
      const wSum = comps.reduce((s, [, w]) => s + w, 0) || 1;
      r.sleep_perf = Math.round(comps.reduce((s, [v, w]) => s + v * w, 0) / wSum);
    }
    r.sleep_score_val = r.sleep_score != null ? r.sleep_score : (r.sleep_perf ?? null);
    r.sleep_score_src = r.sleep_score != null ? 'fitbit' : (r.sleep_perf != null ? 'estimate' : null);

    // Strict 14-night rolling cutoff so nights older than 14 days never linger in sleep debt.
    // Daytime naps credit toward sleep debt without faking overnight sleep duration.
    let windowDebt = 0;
    const winStart = Math.max(0, i - 13);
    for (let j = winStart; j <= i; j++) {
      const w = rows[j];
      const wNeed = w.sleep_need || goalSleep;
      const napCredit = w.nap_minutes || 0;
      if (w.sleep_minutes != null) {
        windowDebt = 0.55 * Math.max(0, wNeed + windowDebt - (w.sleep_minutes + napCredit));
      } else if (napCredit > 0) {
        windowDebt = Math.max(0, windowDebt * 0.85 - napCredit * 0.55);
      } else {
        windowDebt *= 0.85;
      }
      if (windowDebt < 10) windowDebt = 0;
    }
    r.sleep_debt = Math.round(windowDebt);
  });
  const baseSleepNeed = rows[rows.length - 1].sleep_need || goalSleep;
  // Rolling 7-day average for effective sleep score (raw Fitbit sleep_score with sleep_perf fallback).
  const ssSeries = rows.map((r) => (r.sleep_score_val == null ? null : r.sleep_score_val));
  rows.forEach((r, i) => {
    const w = ssSeries.slice(Math.max(0, i - 6), i + 1).filter((x) => x != null);
    r.sleep_score_val_avg7 = w.length >= 3 ? round(mean(w), 0) : null;
  });

  // Day Effort (0-100) & Day Strain (0-21) + ACWR Training Load.
  rows.forEach((r, i) => {
    const azm = r.azm;
    const very = r.very_active_minutes;
    const fairly = r.fairly_active_minutes;
    const aggAct = r.active_minutes;
    const light = r.light_minutes;
    const steps = r.steps;
    let trimp = null;
    let src = null;
    if (azm != null || very != null || fairly != null || aggAct != null) {
      // Weighted cardio-load proxy (Edwards-aligned: vigorous ~4x, moderate ~2.5x, light ~0.35x)
      const vigMin = very != null ? very : (azm != null ? Math.round(azm * 0.35) : 0);
      const modMin = fairly != null ? fairly : (azm != null ? Math.max(0, azm - vigMin * 2) : Math.max(0, (aggAct || 0) - vigMin));
      const litMin = light != null ? light : Math.round((steps || 0) / 85);
      const bonusAzm = azm != null ? Math.max(0, azm - (vigMin * 2 + modMin)) * 1.6 : 0;
      trimp = Math.max(0, vigMin * 4.2 + modMin * 2.5 + litMin * 0.28 + bonusAzm);
      src = azm != null ? 'zone_minutes' : 'active_minutes';
    } else if (steps != null) {
      trimp = Math.max(0, (steps / 100) * 1.4);
      src = 'steps_only';
    }
    if (trimp != null) {
      const effort = clamp((100 * Math.log(trimp * 2.4 + 1)) / Math.log(2401), 0, 100);
      r.effort = round(effort, 1);
      r.strain = round((effort * 21) / 100, 1);
      r.strain_src = src;
    }
    const w7 = rows.slice(Math.max(0, i - 6), i + 1).map((x) => x.effort).filter((x) => x != null);
    const w28 = rows.slice(Math.max(0, i - 27), i + 1).map((x) => x.effort).filter((x) => x != null);
    if (w7.length >= 4 && w28.length >= 14) {
      const m28 = mean(w28);
      if (m28 > 1) {
        const acwr = round(mean(w7) / m28, 2);
        r.acwr = acwr;
        r.acwr_band = acwr < 0.8 ? 'ramping down' : acwr <= 1.3 ? 'sweet spot' : acwr <= 1.5 ? 'building fast' : 'spiking';
      }
    }
  });

  // Recovery + Transparent "Why this number" Breakdown + 5-Vital Health Monitor per day.
  rows.forEach((r, i) => {
    const factors = [];
    let zNum = 0, zDen = 0;
    const addZ = (key, label, value, unit, base, sdVal, weight, z, note) => {
      const used = z != null && Number.isFinite(z);
      if (used) { zNum += weight * z; zDen += weight; }
      factors.push({ key, label, value, unit, baseline: base ?? null, z: used ? round(z, 2) : null, weight, used, note: note || null });
    };

    const hrvZ = r.hrv != null && r.hrv_base != null && r.hrv_sd ? (r.hrv - r.hrv_base) / r.hrv_sd : null;
    addZ('hrv', 'HRV', r.hrv != null ? round(r.hrv, 1) : null, 'ms', r.hrv_base, r.hrv_sd, 0.55, hrvZ,
      r.hrv == null ? 'No reading' : r.hrv_base == null ? `Building baseline (${r.hrv_n || 0}/4 nights)` : null);

    const rhrZ = r.resting_hr != null && r.resting_hr_base != null && r.resting_hr_sd ? (r.resting_hr_base - r.resting_hr) / r.resting_hr_sd : null;
    addZ('resting_hr', 'Resting HR', r.resting_hr != null ? round(r.resting_hr, 1) : null, 'bpm', r.resting_hr_base, r.resting_hr_sd, 0.20, rhrZ,
      r.resting_hr == null ? 'No reading' : r.resting_hr_base == null ? `Building baseline (${r.resting_hr_n || 0}/4 nights)` : null);

    const sleepZ = r.sleep_perf != null ? (r.sleep_perf / 100 - 0.85) / 0.12 : null;
    addZ('sleep', 'Sleep performance', r.sleep_perf != null ? r.sleep_perf : null, '%', 85, 12, 0.15, sleepZ,
      r.sleep_perf == null ? 'No sleep logged' : `${fmtMin(r.sleep_minutes)} vs ${fmtMin(r.sleep_need)} need`);

    const respZ = r.breathing_rate != null && r.breathing_rate_base != null && r.breathing_rate_sd ? (r.breathing_rate_base - r.breathing_rate) / r.breathing_rate_sd : null;
    addZ('breathing_rate', 'Breathing rate', r.breathing_rate != null ? round(r.breathing_rate, 1) : null, '/min', r.breathing_rate_base, r.breathing_rate_sd, 0.05, respZ,
      r.breathing_rate == null ? 'No reading' : r.breathing_rate_base == null ? 'Building baseline' : null);

    const tempDev = r.skin_temp_dev != null ? r.skin_temp_dev : (r.skin_temp_c != null && r.skin_temp_base != null ? r.skin_temp_c - r.skin_temp_base : (r.skin_temp_c != null && r.skin_temp_c_base != null ? r.skin_temp_c - r.skin_temp_c_base : null));
    const tempZ = tempDev != null ? (-Math.abs(tempDev) / 1.0) : null;
    addZ('skin_temp_c', 'Skin temperature', tempDev != null ? `${tempDev >= 0 ? '+' : ''}${round(tempDev, 1)}` : null, '°C', 0, 0.5, 0.05, tempZ,
      tempDev == null ? 'No reading' : null);

    const usedCount = factors.filter((f) => f.used).length;
    const parasympWatch = hrvZ != null && rhrZ != null && hrvZ <= -0.5 && rhrZ >= 0.5;
    let estScore = null;
    if (zDen > 0 && usedCount >= 2) {
      const compositeZ = zNum / zDen;
      estScore = Math.round(100 / (1 + Math.exp(-1.6 * (compositeZ + 0.2))));
    }

    if (r.readiness != null) {
      r.recovery = r.readiness;
      r.recovery_src = 'readiness';
    } else if (estScore != null) {
      r.recovery = estScore;
      r.recovery_src = 'estimate';
      r.readiness_state = estScore >= 67 ? 'high' : estScore >= 34 ? 'moderate' : 'low';
    }
    r.recovery_band = r.recovery == null ? null : (r.recovery >= 67 ? 'green' : r.recovery >= 34 ? 'yellow' : 'red');
    r.recovery_why = {
      source: r.recovery_src || 'none',
      estimate: estScore,
      calibrating: (r.hrv_status === 'calibrating' && r.resting_hr_status === 'calibrating'),
      excludedFromBaseline: !!(r.tag && r.tag.sick),
      parasympWatch,
      factors,
    };

    // 5-vital Health Monitor (HRV, RHR, Breathing rate, SpO2 one-sided >= 95%, Skin temp)
    const vitals = [];
    const checkVital = (key, label, unit, val, base, sdVal, opts = {}) => {
      if (val == null) return vitals.push({ key, label, unit, value: null, status: 'no_data' });
      if (base == null || !sdVal) return vitals.push({ key, label, unit, value: round(val, 1), status: 'calibrating' });
      const lo = opts.oneSidedMin != null ? Math.max(base - 2 * sdVal, opts.oneSidedMin) : round(base - 2 * sdVal, 1);
      const hi = opts.oneSidedMax != null ? opts.oneSidedMax : round(base + 2 * sdVal, 1);
      const state = val < lo ? 'low' : val > hi ? 'high' : 'in_range';
      const adverseZ = opts.adverse === 'high' ? (val - base) / sdVal
        : opts.adverse === 'low' ? (base - val) / sdVal
        : Math.abs(val - base) / sdVal;
      const pos = clamp((val - lo) / Math.max(0.01, hi - lo), -0.15, 1.15);
      vitals.push({ key, label, unit, value: round(val, 1), low: round(lo, 1), high: round(hi, 1), base: round(base, 1), status: state, adverseZ: round(adverseZ, 2), pos: round(pos, 2) });
    };
    checkVital('hrv', 'HRV', 'ms', r.hrv, r.hrv_base, r.hrv_sd, { adverse: 'low' });
    checkVital('resting_hr', 'Resting HR', 'bpm', r.resting_hr, r.resting_hr_base, r.resting_hr_sd, { adverse: 'high' });
    checkVital('breathing_rate', 'Breathing rate', '/min', r.breathing_rate, r.breathing_rate_base, r.breathing_rate_sd, { adverse: 'high' });
    checkVital('spo2_avg', 'Blood oxygen', '%', r.spo2_avg, r.spo2_avg_base, r.spo2_avg_sd, { oneSidedMin: 95, oneSidedMax: 100, adverse: 'low' });
    checkVital('skin_temp_c', 'Skin temp', '°C', r.skin_temp_c, r.skin_temp_base ?? r.skin_temp_c_base, r.skin_temp_c_sd || 0.35, { adverse: 'high' });

    const checked = vitals.filter((v) => v.status === 'in_range' || v.status === 'low' || v.status === 'high');
    const inRange = checked.filter((v) => v.status === 'in_range').length;
    const outOfRange = checked.filter((v) => v.status !== 'in_range');
    // Multi-signal illness / physiological-strain heads-up: requires >=2 adverse signals z > 1.8
    const fired = checked.filter((v) => v.adverseZ != null && v.adverseZ > 1.8);
    let alertScore = fired.reduce((acc, v) => acc + Math.min(40, 22 * (v.adverseZ - 1.8)), 0);
    const hasConfounder = ['alcohol', 'travel', 'sauna', 'hard_workout'].some((h) => habitState(r.tag, h) === true);
    if (hasConfounder) alertScore *= 0.45;
    alertScore = Math.min(100, Math.round(alertScore));
    const multiShift = fired.length >= 2 && alertScore >= 25;
    r.health_monitor = {
      inRange,
      checked: checked.length,
      total: 5,
      allGood: checked.length > 0 && outOfRange.length === 0,
      multiShift,
      alertLevel: !multiShift ? null : (alertScore >= 50 ? 'raised' : 'mild'),
      shiftedLabels: outOfRange.map((v) => `${v.label} ${v.status}`),
      vitals,
    };

    // Strain Target (0-21) + MRH1 unified easy-day rule (after 2 consecutive hard days >= 14.5)
    const prev2 = rows.slice(Math.max(0, i - 2), i);
    const twoHardDays = prev2.length === 2 && prev2.every((x) => x.strain != null && x.strain >= 14.5);
    const base28StrainVals = rows.slice(Math.max(0, i - 28), i).map((x) => x.strain).filter((x) => x != null);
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
    targetLo = round(clamp(targetLo, 4, 17), 1);
    targetHi = round(clamp(Math.max(targetHi, targetLo + 2), 6, 19.5), 1);
    r.strain_target = { low: targetLo, high: targetHi, easyDay: !!(twoHardDays || multiShift || (r.tag && r.tag.sick)), reason: targetReason || null };
  });

  // Neutral deviation flags vs personal EWMA baseline.
  const flags = [];
  const rules = [
    { k: 'resting_hr', test: (v, b, s) => v - b >= 3 && (v - b) / (s || 1) >= 1.5, text: (v, b) => `Resting HR ${round(v, 1)} bpm — ${round(v - b, 1)} above your baseline (${round(b, 1)}).`, dir: 'up' },
    { k: 'resting_hr', test: (v, b, s) => b - v >= 3 && (b - v) / (s || 1) >= 1.5, text: (v, b) => `Resting HR ${round(v, 1)} bpm — ${round(b - v, 1)} below your baseline (${round(b, 1)}).`, dir: 'down' },
    { k: 'hrv', test: (v, b, s) => (b - v) / b >= 0.2 && (b - v) / (s || 1) >= 1.5, text: (v, b) => `HRV ${round(v, 1)} ms — ${Math.round((b - v) / b * 100)}% below your baseline (${round(b, 1)} ms).`, dir: 'down' },
    { k: 'hrv', test: (v, b, s) => (v - b) / b >= 0.25 && (v - b) / (s || 1) >= 1.5, text: (v, b) => `HRV ${round(v, 1)} ms — ${Math.round((v - b) / b * 100)}% above your baseline.`, dir: 'up' },
    { k: 'sleep_minutes', test: (v, b) => v <= b - 75, text: (v, b) => `Slept ${fmtMin(v)} — about ${fmtMin(b - v)} less than your usual ${fmtMin(b)}.`, dir: 'down' },
  ];
  rows.forEach((r) => {
    for (const rule of rules) {
      const v = r[rule.k], b = r[`${rule.k}_base`], s = r[`${rule.k}_sd`];
      if (v == null || b == null) continue;
      if (rule.test(v, b, s)) flags.push({ date: r.date, metric: rule.k, label: METRICS[rule.k].label, dir: rule.dir, text: rule.text(v, b) });
    }
  });

  // Tonight's Sleep Planner (Pulse + FitAir 90-min cycle estimate).
  const latestRow = rows[rows.length - 1];
  const calToday = todayLocal();
  const wakeDate = latestRow.date >= addDays(calToday, -1) ? addDays(calToday, 1) : addDays(latestRow.date, 1);
  const tomorrowDow = (new Date(`${wakeDate}T00:00:00Z`).getUTCDay());
  const tomorrowWeekend = tomorrowDow === 0 || tomorrowDow === 6;
  const sameTypeSleeps = rows.slice(-28).filter((r) => {
    if (r.wake_clock == null) return false;
    const dow = new Date(`${r.date}T00:00:00Z`).getUTCDay();
    return (dow === 0 || dow === 6) === tomorrowWeekend;
  });
  const wakePool = sameTypeSleeps.length >= 3 ? sameTypeSleeps : rows.slice(-14).filter((r) => r.wake_clock != null);
  const medWake = median(wakePool.map((r) => r.wake_clock)) ?? (7 * 60 + 30 + 720);
  const medEff = clamp((median(wakePool.map((r) => r.sleep_efficiency).filter((x) => x != null)) ?? 88) / 100, 0.72, 0.98);
  const avg28Strain = mean(rows.slice(-28).map((r) => r.strain).filter((x) => x != null)) ?? 10;
  const strainExtra = latestRow.strain != null ? Math.round(3 * Math.max(0, latestRow.strain - avg28Strain)) : 0;
  const debtExtra = Math.round(0.2 * (latestRow.sleep_debt || 0));
  const tonightNeed = Math.round(clamp(baseSleepNeed + strainExtra + debtExtra, 420, 600));
  const bedForShare = (share) => {
    const inBedMin = Math.round((tonightNeed * share) / medEff);
    return {
      pct: Math.round(share * 100),
      asleepMin: Math.round(tonightNeed * share),
      inBedMin,
      bedtime: noonToClock(medWake - inBedMin),
      cycles: round((tonightNeed * share) / 90, 1),
    };
  };
  const sleepPlanner = {
    basedOnDate: latestRow.date,
    wakeDate,
    baseNeedMin: baseSleepNeed,
    debtMin: latestRow.sleep_debt || 0,
    strainExtraMin: strainExtra,
    tonightNeedMin: tonightNeed,
    expectedWake: noonToClock(medWake),
    dayType: tomorrowWeekend ? 'weekend' : 'weekday',
    efficiencyPct: Math.round(medEff * 100),
    targets: [bedForShare(1.0), bedForShare(0.85), bedForShare(0.70)],
  };

  // Zero-input + Logged Habit Behavior Impact Correlations (day D -> day D+1 Recovery).
  const impacts = computeImpacts(rows, settings);

  // Fitness Level (VO2max percentile) & Transparent Fitness Age + Biggest Lever (Pulse + Alder + Lumen).
  const { fitnessLevel, fitnessAge } = computeFitness(rows, consistency, baseSleepNeed, settings);

  // Activity: weekly averages (Mon–Sun) and step-goal streaks.
  const weeks = {};
  for (const r of rows) {
    const d = new Date(r.date + 'T00:00:00Z'); const dow = (d.getUTCDay() + 6) % 7; const wk = addDays(r.date, -dow);
    (weeks[wk] ||= []).push(r);
  }
  const weekly = Object.entries(weeks).map(([wk, rs]) => ({
    week: wk, days: rs.filter((r) => r.steps != null).length,
    steps: round(mean(rs.map((r) => r.steps))), active_minutes: round(mean(rs.map((r) => r.active_minutes))),
    sleep_minutes: round(mean(rs.map((r) => r.sleep_minutes))), resting_hr: round(mean(rs.map((r) => r.resting_hr)), 1),
    hrv: round(mean(rs.map((r) => r.hrv)), 1), strain: round(mean(rs.map((r) => r.strain)), 1),
    recovery: round(mean(rs.map((r) => r.recovery))),
  }));
  const streaks = computeStreaks(rows, settings.stepGoal);

  // Window summaries (including 28-day medians for Fathom-style outlier-resistant comparison).
  const win = (n, offset = 0) => rows.slice(Math.max(0, rows.length - n - offset), rows.length - offset);
  const summary = {};
  for (const k of Object.keys(METRICS)) {
    const l7 = mean(win(7).map((r) => r[k])), p7 = mean(win(7, 7).map((r) => r[k])), l30 = mean(win(30).map((r) => r[k]));
    const med28 = median(win(28).map((r) => r[k]));
    const latest = [...rows].reverse().find((r) => r[k] != null);
    summary[k] = {
      ...METRICS[k],
      latest: latest ? latest[k] : null,
      latestDate: latest ? latest.date : null,
      avg7: round(l7, METRICS[k].dec),
      prev7: round(p7, METRICS[k].dec),
      avg30: round(l30, METRICS[k].dec),
      med28: round(med28, METRICS[k].dec),
      count: rows.filter((r) => r[k] != null).length,
    };
  }
  const stages = ['sleep_deep', 'sleep_light', 'sleep_rem', 'sleep_wake'].reduce((o, k) => { o[k] = round(mean(win(14).map((r) => r[k]))); return o; }, {});
  const available = Object.fromEntries(['steps', 'calories', 'active_minutes', 'resting_hr', 'hrv', 'hr_avg', 'spo2_avg', 'breathing_rate', 'skin_temp_c', 'vo2_max', 'sleep_minutes', 'sleep_deep', 'sleep_score', 'sleep_perf', 'readiness', 'bedtime', 'azm', 'distance_km'].map((k) => [k, rows.some((r) => r[k] != null)]));
  const latestSleepScore = [...rows].reverse().find((r) => r.sleep_score_val != null);
  const sleepScore = {
    latest: latestSleepScore ? latestSleepScore.sleep_score_val : null,
    latestDate: latestSleepScore ? latestSleepScore.date : null,
    avg7: round(mean(win(7).map((r) => r.sleep_score_val)), 0),
    prev7: round(mean(win(7, 7).map((r) => r.sleep_score_val)), 0),
    avg30: round(mean(win(30).map((r) => r.sleep_score_val)), 0),
    count: rows.filter((r) => r.sleep_score_val != null).length,
    hasNative: available.sleep_score,
    hasEstimate: rows.some((r) => r.sleep_score_src === 'estimate'),
    isEstimate: !available.sleep_score && available.sleep_perf,
  };

  const recentCutoff = addDays(latestRow.date, -13);
  return {
    isSample: dataset.isSample, meta: dataset.meta, settings, range: [rows[0].date, rows[rows.length - 1].date],
    rows, sleep: (dataset.sleep || []).slice(-180), exercises: exercises.slice(-200),
    habits: HABIT_DEFS,
    flags, recentFlags: flags.filter((f) => f.date >= recentCutoff),
    consistency, sleepPlanner, sleepScore, impacts, fitnessLevel, fitnessAge,
    weekly, streaks, summary, stages, available,
  };
}

function fmtMin(m) { if (m == null) return '—'; m = Math.round(m); return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`; }
module.exports = { build, computeImpacts, computeFitness, computeStreaks, buildSettingsDelta, METRICS, HABIT_DEFS, fmtMin, noonToClock, vo2Percentile };
