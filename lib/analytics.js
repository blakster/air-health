'use strict';
const { TWO_DIGITS, dateToEpochDay, epochDayToDate, todayLocal, mean, sd, round } = require('./util');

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
const METRIC_KEYS = Object.keys(METRICS);
const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const clamp = (x, lo, hi) => (x < lo ? lo : (x > hi ? hi : x));

function percentile(arr, p) {
  const s = arr.filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return null;
  const idx = clamp(p, 0, 1) * (s.length - 1);
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (idx - lo);
}
const median = (arr) => percentile(arr, 0.5);

// Minutes relative to 12:00 noon so 23:30 and 00:30 are close (690 / 750).
function clockFromNoon(iso) {
  if (!iso || typeof iso !== 'string') return null;
  const ti = iso.indexOf('T');
  if (ti >= 0 && ti + 5 < iso.length && iso.charCodeAt(ti + 3) === 58) {
    const h1 = iso.charCodeAt(ti + 1) - 48;
    const h2 = iso.charCodeAt(ti + 2) - 48;
    const m1 = iso.charCodeAt(ti + 4) - 48;
    const m2 = iso.charCodeAt(ti + 5) - 48;
    if (h1 >= 0 && h1 <= 9 && h2 >= 0 && h2 <= 9 && m1 >= 0 && m1 <= 9 && m2 >= 0 && m2 <= 9) {
      const t = (h1 * 10 + h2) * 60 + (m1 * 10 + m2);
      return (t - 720 + 1440) % 1440;
    }
  }
  const m = iso.match(/T(\d{2}):(\d{2})/);
  if (!m) return null;
  const t = +m[1] * 60 + +m[2];
  return (t - 720 + 1440) % 1440;
}

function noonToClock(v) {
  if (v == null) return null;
  const t = ((Math.round(v + 720) % 1440) + 1440) % 1440;
  return `${TWO_DIGITS[(t / 60) | 0]}:${TWO_DIGITS[t % 60]}`;
}

function fmtMin(m) {
  if (m == null) return '—';
  m = Math.round(m);
  const rem = m % 60;
  return `${Math.floor(m / 60)}h ${rem >= 0 ? TWO_DIGITS[rem] : String(rem).padStart(2, '0')}m`;
}

// Fast en-IN integer grouping (matches Math.round(n).toLocaleString('en-IN') without cold ICU init).
function fmtIntIN(n) {
  const neg = n < 0;
  const s = String(Math.abs(Math.round(n)));
  if (s.length <= 3) return neg ? '-' + s : s;
  const head = s.slice(0, s.length - 3);
  const tail = s.slice(s.length - 3);
  let out = '';
  for (let i = 0; i < head.length; i++) {
    if (i > 0 && ((head.length - i) & 1) === 0) out += ',';
    out += head[i];
  }
  return (neg ? '-' : '') + out + ',' + tail;
}

// Insertion-maintained sliding sorted window backed by Float64Arrays (zero per-day allocations/sorts).
function createSortedWindow(cap) {
  const ring = new Float64Array(cap);
  ring.fill(NaN);
  return { cap, ring, sorted: new Float64Array(cap), len: 0, head: 0, count: 0 };
}

function sortedWindowPush(w, val) {
  const { cap, ring, sorted } = w;
  let len = w.len;
  if (w.count === cap) {
    const old = ring[w.head];
    if (old === old) {
      let lo = 0, hi = len - 1;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (sorted[mid] < old) lo = mid + 1;
        else hi = mid;
      }
      len--;
      for (let j = lo; j < len; j++) sorted[j] = sorted[j + 1];
    }
  } else {
    w.count++;
  }
  ring[w.head] = val;
  w.head = w.head + 1 === cap ? 0 : w.head + 1;
  if (val === val) {
    let lo = 0, hi = len;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid] < val) lo = mid + 1;
      else hi = mid;
    }
    for (let j = len; j > lo; j--) sorted[j] = sorted[j - 1];
    sorted[lo] = val;
    len++;
  }
  w.len = len;
}

function sortedWindowPercentile(w, p) {
  const len = w.len;
  if (!len) return null;
  const idx = p * (len - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const s = w.sorted;
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (idx - lo);
}

// Winsorized EWMA baseline (Pulse-style): resistant to sick nights & outliers, with sick-day exclusion.
const ALPHA_CENTER_SLOW = 1 - Math.exp(-Math.LN2 / 14);
const ALPHA_CENTER_FAST = 1 - Math.exp(-Math.LN2 / 3);
const ALPHA_SPREAD = 1 - Math.exp(-Math.LN2 / 21);

function createEwma(floor, dec) {
  return { floor, dec, center: NaN, spread: floor, nValid: 0, base: null, sd: null, cal: true, n: 0 };
}

// Records prior-only baseline on `st.base`/`st.sd`/`st.cal`/`st.n`, then folds day's reading `v`.
function stepEwma(st, v, isSick) {
  const n = st.nValid;
  st.n = n;
  const center = st.center;
  if (center === center && n >= 4) {
    const effSpread = n < 8 ? Math.max(st.floor, st.spread * 1.8) : Math.max(st.floor, st.spread);
    st.base = st.dec === 0 ? Math.round(center) : Math.round(center * 10) / 10;
    st.sd = Math.round(1.253 * effSpread * 100) / 100;
    st.cal = false;
  } else {
    st.base = null;
    st.sd = null;
    st.cal = true;
  }
  if (v == null || !Number.isFinite(v) || isSick) return;
  if (center !== center) {
    st.center = v;
    st.spread = st.floor;
    st.nValid = 1;
    return;
  }
  const effSpread = st.spread > st.floor ? st.spread : st.floor;
  const diff = v - center;
  // Reject hard outliers (> 5 * spread) once established so one illness spike doesn't poison baseline
  if (n >= 8 && Math.abs(diff) > 5 * effSpread) return;
  const lim = 3 * effSpread;
  const clipped = diff < -lim ? -lim : (diff > lim ? lim : diff);
  const ac = n < 8 ? ALPHA_CENTER_FAST : ALPHA_CENTER_SLOW;
  st.center = center + ac * clipped;
  const nextSpread = st.spread + ALPHA_SPREAD * (Math.abs(clipped) - st.spread);
  st.spread = nextSpread > st.floor ? nextSpread : st.floor;
  st.nValid = n + 1;
}

// Deterministic seeded PRNG for reproducible bootstrap CIs (Mulberry32 + FNV-1a).
function hashSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h;
}

const BOOT_B = 400;
const BOOT_DIFFS = new Float64Array(BOOT_B);
const BOOT_YES = new Float64Array(96);
const BOOT_NO = new Float64Array(96);

function runBootstrapLoop(yesBuf, ny, noBuf, nn, seed, outDiffs) {
  let a = seed >>> 0;
  const invNy = 1 / ny;
  const invNn = 1 / nn;
  for (let b = 0; b < BOOT_B; b++) {
    let sy = 0, sn = 0;
    for (let i = 0; i < ny; i++) {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      sy += yesBuf[((((t ^ (t >>> 14)) >>> 0) / 4294967296) * ny) | 0];
    }
    for (let i = 0; i < nn; i++) {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      sn += noBuf[((((t ^ (t >>> 14)) >>> 0) / 4294967296) * nn) | 0];
    }
    outDiffs[b] = sy * invNy - sn * invNn;
  }
}

function bootstrapDiffTyped(yesBuf, ny, noBuf, nn, seedKey) {
  if (ny < 4 || nn < 4) return null;
  let sumY = 0, sumN = 0;
  for (let i = 0; i < ny; i++) sumY += yesBuf[i];
  for (let i = 0; i < nn; i++) sumN += noBuf[i];
  const obs = sumY / ny - sumN / nn;
  runBootstrapLoop(yesBuf, ny, noBuf, nn, hashSeed(seedKey), BOOT_DIFFS);
  BOOT_DIFFS.sort();
  const ciLow = Math.round(BOOT_DIFFS[20] * 10) / 10;
  const ciHigh = Math.round(BOOT_DIFFS[380] * 10) / 10;
  const delta = Math.round(obs * 10) / 10;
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
  const h = tag.habits;
  if (Array.isArray(h)) return h.includes(id) ? true : null;
  if (typeof h === 'object') {
    const v = h[id];
    if (v === true) return true;
    if (v === false) return false;
  }
  return null;
}

const MIN_TRACKED_SLEEP_MIN = 60;
const MIN_NAP_MIN = 15;

// Monomorphic vital evaluators (avoid polymorphic optional-bound deopts in V8).
function evalVital(key, label, unit, val, base, sdVal, adverseHigh) {
  if (val == null) return { key, label, unit, value: null, status: 'no_data' };
  const rVal = Math.round(val * 10) / 10;
  if (base == null || !sdVal) return { key, label, unit, value: rVal, status: 'calibrating' };
  const lo = Math.round((base - 2 * sdVal) * 10) / 10;
  const hi = Math.round((base + 2 * sdVal) * 10) / 10;
  const status = val < lo ? 'low' : (val > hi ? 'high' : 'in_range');
  const adverseZ = adverseHigh ? (val - base) / sdVal : (base - val) / sdVal;
  const span = hi - lo;
  const pos = clamp((val - lo) / (span > 0.01 ? span : 0.01), -0.15, 1.15);
  return {
    key, label, unit, value: rVal,
    low: lo, high: hi, base: Math.round(base * 10) / 10,
    status, adverseZ: Math.round(adverseZ * 100) / 100, pos: Math.round(pos * 100) / 100,
  };
}

function evalVitalSpo2(val, base, sdVal) {
  if (val == null) return { key: 'spo2_avg', label: 'Blood oxygen', unit: '%', value: null, status: 'no_data' };
  const rVal = Math.round(val * 10) / 10;
  if (base == null || !sdVal) return { key: 'spo2_avg', label: 'Blood oxygen', unit: '%', value: rVal, status: 'calibrating' };
  const lo = Math.max(base - 2 * sdVal, 95);
  const hi = 100;
  const status = val < lo ? 'low' : (val > hi ? 'high' : 'in_range');
  const adverseZ = (base - val) / sdVal;
  const span = hi - lo;
  const pos = clamp((val - lo) / (span > 0.01 ? span : 0.01), -0.15, 1.15);
  return {
    key: 'spo2_avg', label: 'Blood oxygen', unit: '%', value: rVal,
    low: Math.round(lo * 10) / 10, high: hi, base: Math.round(base * 10) / 10,
    status, adverseZ: Math.round(adverseZ * 100) / 100, pos: Math.round(pos * 100) / 100,
  };
}

function makeFactor(key, label, value, unit, baseline, z, weight, used, note) {
  return { key, label, value, unit, baseline, z, weight, used, note };
}

function computeRecoveryAndMonitor(
  hrv, resting_hr, breathing_rate, spo2_avg, skin_temp_c, skin_temp_base, skin_temp_dev,
  readiness, readiness_state, sleep_minutes, sleep_need, sleep_need_str, sleep_perf,
  stHrv, stRhr, stBr, stSpo2, stTemp, tag, isSick
) {
  let zNum = 0, zDen = 0, usedCount = 0;

  const hrvBase = stHrv.base, hrvSd = stHrv.sd;
  const hrvZ = hrv != null && hrvBase !== null && hrvSd ? (hrv - hrvBase) / hrvSd : null;
  const hrvUsed = hrvZ !== null && Number.isFinite(hrvZ);
  if (hrvUsed) { zNum += 0.55 * hrvZ; zDen += 0.55; usedCount++; }
  const fHrv = makeFactor('hrv', 'HRV', hrv != null ? Math.round(hrv * 10) / 10 : null, 'ms', hrvBase, hrvUsed ? Math.round(hrvZ * 100) / 100 : null, 0.55, hrvUsed,
    hrv == null ? 'No reading' : hrvBase === null ? `Building baseline (${stHrv.n}/4 nights)` : null);

  const rhrBase = stRhr.base, rhrSd = stRhr.sd;
  const rhrZ = resting_hr != null && rhrBase !== null && rhrSd ? (rhrBase - resting_hr) / rhrSd : null;
  const rhrUsed = rhrZ !== null && Number.isFinite(rhrZ);
  if (rhrUsed) { zNum += 0.20 * rhrZ; zDen += 0.20; usedCount++; }
  const fRhr = makeFactor('resting_hr', 'Resting HR', resting_hr != null ? Math.round(resting_hr * 10) / 10 : null, 'bpm', rhrBase, rhrUsed ? Math.round(rhrZ * 100) / 100 : null, 0.20, rhrUsed,
    resting_hr == null ? 'No reading' : rhrBase === null ? `Building baseline (${stRhr.n}/4 nights)` : null);

  const sleepZ = sleep_perf !== undefined ? (sleep_perf / 100 - 0.85) / 0.12 : null;
  const sleepUsed = sleepZ !== null && Number.isFinite(sleepZ);
  if (sleepUsed) { zNum += 0.15 * sleepZ; zDen += 0.15; usedCount++; }
  const fSleep = makeFactor('sleep', 'Sleep performance', sleep_perf !== undefined ? sleep_perf : null, '%', 85, sleepUsed ? Math.round(sleepZ * 100) / 100 : null, 0.15, sleepUsed,
    sleep_perf === undefined ? 'No sleep logged' : `${fmtMin(sleep_minutes)} vs ${sleep_need_str} need`);

  const brBase = stBr.base, brSd = stBr.sd;
  const respZ = breathing_rate != null && brBase !== null && brSd ? (brBase - breathing_rate) / brSd : null;
  const respUsed = respZ !== null && Number.isFinite(respZ);
  if (respUsed) { zNum += 0.05 * respZ; zDen += 0.05; usedCount++; }
  const fResp = makeFactor('breathing_rate', 'Breathing rate', breathing_rate != null ? Math.round(breathing_rate * 10) / 10 : null, '/min', brBase, respUsed ? Math.round(respZ * 100) / 100 : null, 0.05, respUsed,
    breathing_rate == null ? 'No reading' : brBase === null ? 'Building baseline' : null);

  const tempBaseEff = skin_temp_base != null ? skin_temp_base : stTemp.base;
  const tempDev = skin_temp_dev != null ? skin_temp_dev : (skin_temp_c != null && tempBaseEff !== null ? skin_temp_c - tempBaseEff : null);
  const tempZ = tempDev !== null ? (-Math.abs(tempDev) / 1.0) : null;
  const tempUsed = tempZ !== null && Number.isFinite(tempZ);
  if (tempUsed) { zNum += 0.05 * tempZ; zDen += 0.05; usedCount++; }
  const tempStr = tempDev === null ? null : (tempDev === 0 ? '+0' : `${tempDev >= 0 ? '+' : ''}${Math.round(tempDev * 10) / 10}`);
  const fTemp = makeFactor('skin_temp_c', 'Skin temperature', tempStr, '°C', 0, tempUsed ? Math.round(tempZ * 100) / 100 : null, 0.05, tempUsed,
    tempDev === null ? 'No reading' : null);

  const parasympWatch = hrvZ !== null && rhrZ !== null && hrvZ <= -0.5 && rhrZ >= 0.5;
  let estScore = null;
  if (zDen > 0 && usedCount >= 2) {
    estScore = Math.round(100 / (1 + Math.exp(-1.6 * (zNum / zDen + 0.2))));
  }

  let recovery, recovery_src;
  if (readiness != null) {
    recovery = readiness;
    recovery_src = 'readiness';
  } else if (estScore !== null) {
    recovery = estScore;
    recovery_src = 'estimate';
    readiness_state = estScore >= 67 ? 'high' : estScore >= 34 ? 'moderate' : 'low';
  }
  const recovery_band = recovery == null ? null : (recovery >= 67 ? 'green' : recovery >= 34 ? 'yellow' : 'red');
  const recovery_why = {
    source: recovery_src || 'none',
    estimate: estScore,
    calibrating: stHrv.cal && stRhr.cal,
    excludedFromBaseline: isSick,
    parasympWatch,
    factors: [fHrv, fRhr, fSleep, fResp, fTemp],
  };

  // 5-vital Health Monitor
  const vHrv = evalVital('hrv', 'HRV', 'ms', hrv, hrvBase, hrvSd, false);
  const vRhr = evalVital('resting_hr', 'Resting HR', 'bpm', resting_hr, rhrBase, rhrSd, true);
  const vBr = evalVital('breathing_rate', 'Breathing rate', '/min', breathing_rate, brBase, brSd, true);
  const vSpo2 = evalVitalSpo2(spo2_avg, stSpo2.base, stSpo2.sd);
  const vTemp = evalVital('skin_temp_c', 'Skin temp', '°C', skin_temp_c, tempBaseEff, stTemp.sd || 0.35, true);
  const vitals = [vHrv, vRhr, vBr, vSpo2, vTemp];

  let checkedCnt = 0, inRangeCnt = 0, firedCnt = 0, alertScore = 0;
  const shiftedLabels = [];
  for (let k = 0; k < 5; k++) {
    const vt = vitals[k];
    const st = vt.status;
    if (st === 'in_range' || st === 'low' || st === 'high') {
      checkedCnt++;
      if (st === 'in_range') inRangeCnt++;
      else shiftedLabels.push(`${vt.label} ${st}`);
      if (vt.adverseZ != null && vt.adverseZ > 1.8) {
        firedCnt++;
        const contrib = 22 * (vt.adverseZ - 1.8);
        alertScore += contrib < 40 ? contrib : 40;
      }
    }
  }
  if (firedCnt >= 2 && tag !== null) {
    const hasConfounder = habitState(tag, 'alcohol') === true
      || habitState(tag, 'travel') === true
      || habitState(tag, 'sauna') === true
      || habitState(tag, 'hard_workout') === true;
    if (hasConfounder) alertScore *= 0.45;
  }
  alertScore = Math.min(100, Math.round(alertScore));
  const multiShift = firedCnt >= 2 && alertScore >= 25;
  const health_monitor = {
    inRange: inRangeCnt,
    checked: checkedCnt,
    total: 5,
    allGood: checkedCnt > 0 && shiftedLabels.length === 0,
    multiShift,
    alertLevel: !multiShift ? null : (alertScore >= 50 ? 'raised' : 'mild'),
    shiftedLabels,
    vitals,
  };

  return { recovery, recovery_src, recovery_band, readiness_state, recovery_why, health_monitor, multiShift };
}

function computeStrainTarget(i, strainArr, recovery_band, acwr, multiShift, isSick) {
  const twoHardDays = i >= 2 && strainArr[i - 1] >= 14.5 && strainArr[i - 2] >= 14.5;
  let s28Sum = 0, s28Cnt = 0;
  const s28Start = i > 28 ? i - 28 : 0;
  for (let j = s28Start; j < i; j++) {
    const sv = strainArr[j];
    if (sv === sv) { s28Sum += sv; s28Cnt++; }
  }
  const baseStrain = s28Cnt >= 10 ? s28Sum / s28Cnt : null;
  const band = recovery_band || 'yellow';
  let targetLo, targetHi, targetReason = null;
  if (baseStrain !== null) {
    if (band === 'green') { targetLo = baseStrain; targetHi = baseStrain * 1.25; }
    else if (band === 'yellow') { targetLo = baseStrain * 0.8; targetHi = baseStrain; }
    else { targetLo = baseStrain * 0.5; targetHi = baseStrain * 0.75; }
    if (acwr !== undefined && acwr > 1.3) { targetHi = Math.min(targetHi, baseStrain); targetReason = 'Capped — 7d load is building fast'; }
    else if (acwr !== undefined && acwr < 0.8) { targetLo *= 1.08; targetHi *= 1.08; }
  } else if (band === 'green') {
    targetLo = 13.5; targetHi = 17.5;
  } else if (band === 'yellow') {
    targetLo = 9.5; targetHi = 13.5;
  } else {
    targetLo = 6.0; targetHi = 9.5;
  }
  const easyDay = twoHardDays || multiShift || isSick;
  if (easyDay) {
    if (targetLo > 6.0) targetLo = 6.0;
    if (targetHi > 10.5) targetHi = 10.5;
    targetReason = isSick ? 'Rest day — marked unwell' : multiShift ? 'Easy day — multiple vitals shifted' : 'Easy day after 2 hard days';
  }
  targetLo = Math.round(clamp(targetLo, 4, 17) * 10) / 10;
  targetHi = Math.round(clamp(targetHi > targetLo + 2 ? targetHi : targetLo + 2, 6, 19.5) * 10) / 10;
  return { low: targetLo, high: targetHi, easyDay, reason: targetReason };
}

function runStreamingDayPass(daysMap, tags, napsByDate, minDate, startEpoch, N, goalSleep, goalSteps, todayStr) {
  const sleepMinArr = new Float64Array(N);
  const sleepNeedArr = new Float64Array(N);
  const napMinArr = new Float64Array(N);
  const ssValArr = new Float64Array(N);
  const effortArr = new Float64Array(N);
  const strainArr = new Float64Array(N);

  const sleepWin60 = createSortedWindow(60);
  const bedWin14 = createSortedWindow(14);

  const stRhr = createEwma(2.0, 1);
  const stHrv = createEwma(5.0, 1);
  const stBr = createEwma(0.5, 1);
  const stSpo2 = createEwma(0.5, 1);
  const stTemp = createEwma(0.3, 1);
  const stSleep = createEwma(30, 0);

  let ss7Sum = 0, ss7Cnt = 0;

  // Incremental calendar date stepper (avoids per-day Hinnant division).
  let cy = (minDate.charCodeAt(0) - 48) * 1000 + (minDate.charCodeAt(1) - 48) * 100 + (minDate.charCodeAt(2) - 48) * 10 + (minDate.charCodeAt(3) - 48);
  let cm = (minDate.charCodeAt(5) - 48) * 10 + (minDate.charCodeAt(6) - 48);
  let cd = (minDate.charCodeAt(8) - 48) * 10 + (minDate.charCodeAt(9) - 48);
  let ymPrefix = `${cy}-${TWO_DIGITS[cm]}-`;
  let dim = cm === 2 && ((cy & 3) === 0 && (cy % 100 !== 0 || cy % 400 === 0)) ? 29 : DAYS_IN_MONTH[cm];

  let cachedNeedMin = -1, cachedNeedStr = '';

  const weekly = [];
  let curWkEpoch = -1, curWkStr = '';
  let wkDays = 0;
  let wkStepsS = 0, wkStepsC = 0;
  let wkActS = 0, wkActC = 0;
  let wkSlpS = 0, wkSlpC = 0;
  let wkRhrS = 0, wkRhrC = 0;
  let wkHrvS = 0, wkHrvC = 0;
  let wkStrS = 0, wkStrC = 0;
  let wkRecS = 0, wkRecC = 0;

  const mCount = new Int32Array(METRIC_KEYS.length);
  const mLatest = new Array(METRIC_KEYS.length).fill(null);
  const mLatestDate = new Array(METRIC_KEYS.length).fill(null);

  let availHrAvg = false, availVo2 = false, availSleepDeep = false;
  let availSleepPerf = false, availBedtime = false, availAzm = false, availDist = false;
  let latestVo2 = null;
  let ssCount = 0, latestSleepScoreVal = null, latestSleepScoreDate = null, hasSleepEstimate = false;
  let streakRun = 0, streakBest = 0;

  const flags = [];
  const rows = new Array(N);

  for (let i = 0; i < N; i++) {
    const epoch = startEpoch + i;
    const d = ymPrefix + TWO_DIGITS[cd];
    if (++cd > dim) {
      cd = 1;
      if (++cm > 12) { cm = 1; cy++; }
      ymPrefix = `${cy}-${TWO_DIGITS[cm]}-`;
      dim = cm === 2 && ((cy & 3) === 0 && (cy % 100 !== 0 || cy % 400 === 0)) ? 29 : DAYS_IN_MONTH[cm];
    }

    const src = daysMap[d];
    const tag = tags[d] || null;
    const isSick = tag !== null && !!tag.sick;

    let steps, steps_hourly, distance_km, calories;
    let very_active_minutes, fairly_active_minutes, active_minutes, light_minutes, sedentary_minutes, azm;
    let resting_hr, hr_avg, hr_min, hr_max, hr_samples;
    let hrv, spo2_avg, spo2_min, breathing_rate;
    let skin_temp_c, skin_temp_base, skin_temp_dev, vo2_max, stress_score;
    let readiness, readiness_state;
    let sleep_minutes, time_in_bed, sleep_deep, sleep_light, sleep_rem, sleep_wake;
    let sleep_efficiency, sleep_score, bedtime, waketime, sleep_source;
    let naps, nap_minutes;

    if (src !== undefined) {
      steps = src.steps;
      steps_hourly = src.steps_hourly;
      distance_km = src.distance_km;
      calories = src.calories;
      very_active_minutes = src.very_active_minutes;
      fairly_active_minutes = src.fairly_active_minutes;
      active_minutes = src.active_minutes;
      light_minutes = src.light_minutes;
      sedentary_minutes = src.sedentary_minutes;
      azm = src.azm;
      resting_hr = src.resting_hr;
      hr_avg = src.hr_avg;
      hr_min = src.hr_min;
      hr_max = src.hr_max;
      hr_samples = src.hr_samples;
      hrv = src.hrv;
      spo2_avg = src.spo2_avg;
      spo2_min = src.spo2_min;
      breathing_rate = src.breathing_rate;
      skin_temp_c = src.skin_temp_c;
      skin_temp_base = src.skin_temp_base;
      skin_temp_dev = src.skin_temp_dev;
      vo2_max = src.vo2_max;
      stress_score = src.stress_score;
      readiness = src.readiness;
      readiness_state = src.readiness_state;
      sleep_source = src.sleep_source;

      if (src.sleep_minutes != null && src.sleep_minutes >= MIN_TRACKED_SLEEP_MIN) {
        sleep_minutes = src.sleep_minutes;
        time_in_bed = src.time_in_bed;
        sleep_deep = src.sleep_deep;
        sleep_light = src.sleep_light;
        sleep_rem = src.sleep_rem;
        sleep_wake = src.sleep_wake;
        sleep_efficiency = src.sleep_efficiency;
        sleep_score = src.sleep_score;
        bedtime = src.bedtime;
        waketime = src.waketime;
      }

      if (Array.isArray(src.naps) && src.naps.length) {
        const filtered = [];
        for (let k = 0; k < src.naps.length; k++) {
          const np = src.naps[k];
          if (np && (np.minutes || 0) >= MIN_NAP_MIN) filtered.push(np);
        }
        if (filtered.length) naps = filtered;
      }
    }

    if (naps === undefined && napsByDate.size > 0) {
      const fromSessions = napsByDate.get(d);
      if (fromSessions !== undefined && fromSessions.length) naps = fromSessions;
    }
    if (naps !== undefined) {
      if (naps.length > 1) naps.sort((a, b) => {
        const sa = a.start || '', sb = b.start || '';
        return sa < sb ? -1 : sa > sb ? 1 : 0;
      });
      let nm = 0;
      for (let k = 0; k < naps.length; k++) nm += Math.round(naps[k].minutes);
      nap_minutes = nm;
    }
    const total_sleep_minutes = (sleep_minutes != null || nap_minutes != null)
      ? (sleep_minutes || 0) + (nap_minutes || 0)
      : undefined;

    const bed_clock = clockFromNoon(bedtime);
    const wake_clock = clockFromNoon(waketime);

    stepEwma(stRhr, resting_hr, isSick);
    stepEwma(stHrv, hrv, isSick);
    stepEwma(stBr, breathing_rate, isSick);
    stepEwma(stSpo2, spo2_avg, isSick);
    stepEwma(stTemp, skin_temp_c, isSick);
    stepEwma(stSleep, sleep_minutes, isSick);

    const p75Prior = sleepWin60.len >= 7 ? sortedWindowPercentile(sleepWin60, 0.75) : null;
    const sleep_need = p75Prior !== null
      ? Math.round(clamp(p75Prior > goalSleep ? p75Prior : goalSleep, 420, 570))
      : goalSleep;
    if (sleep_need !== cachedNeedMin) {
      cachedNeedMin = sleep_need;
      cachedNeedStr = fmtMin(sleep_need);
    }

    const medBed = bedWin14.len >= 4 ? sortedWindowPercentile(bedWin14, 0.5) : null;
    let sleep_perf;
    if (sleep_minutes != null) {
      const durScore = clamp((sleep_minutes / sleep_need) * 100, 0, 100);
      let numSum = durScore * 0.5;
      let wSum = 0.5;
      const eff = sleep_efficiency != null ? sleep_efficiency : (time_in_bed > 0 ? (sleep_minutes / time_in_bed) * 100 : null);
      if (eff != null) {
        numSum += clamp(eff, 0, 100) * 0.2;
        wSum += 0.2;
      }
      if (sleep_deep != null && sleep_rem != null && sleep_minutes > 0) {
        const restShare = (sleep_deep + sleep_rem) / sleep_minutes;
        const deepShare = sleep_deep / sleep_minutes;
        const restScore = clamp((restShare / 0.5) * 100, 0, 100) * (0.5 + 0.5 * clamp(deepShare / 0.13, 0, 1));
        numSum += restScore * 0.2;
        wSum += 0.2;
      }
      if (medBed !== null && bed_clock !== null) {
        const consScore = clamp(100 - Math.abs(bed_clock - medBed) * 1.1, 0, 100);
        numSum += consScore * 0.1;
        wSum += 0.1;
      }
      sleep_perf = Math.round(numSum / (wSum || 1));
    }

    sortedWindowPush(sleepWin60, (sleep_minutes != null && sleep_minutes >= 180 && !isSick) ? sleep_minutes : NaN);
    sortedWindowPush(bedWin14, bed_clock !== null ? bed_clock : NaN);

    const sleep_score_val = sleep_score != null ? sleep_score : (sleep_perf !== undefined ? sleep_perf : null);
    const sleep_score_src = sleep_score != null ? 'fitbit' : (sleep_perf !== undefined ? 'estimate' : null);

    sleepMinArr[i] = sleep_minutes != null ? sleep_minutes : NaN;
    sleepNeedArr[i] = sleep_need || goalSleep;
    napMinArr[i] = nap_minutes || 0;

    let windowDebt = 0;
    const debtStart = i > 13 ? i - 13 : 0;
    for (let j = debtStart; j <= i; j++) {
      const wSleep = sleepMinArr[j];
      const wNeed = sleepNeedArr[j];
      const napCredit = napMinArr[j];
      if (wSleep === wSleep) {
        const deficit = wNeed + windowDebt - (wSleep + napCredit);
        windowDebt = deficit > 0 ? 0.55 * deficit : 0;
      } else if (napCredit > 0) {
        const nextDebt = windowDebt * 0.85 - napCredit * 0.55;
        windowDebt = nextDebt > 0 ? nextDebt : 0;
      } else {
        windowDebt *= 0.85;
      }
      if (windowDebt < 10) windowDebt = 0;
    }
    const sleep_debt = Math.round(windowDebt);

    if (i >= 7) {
      const oldSs = ssValArr[i - 7];
      if (oldSs === oldSs) { ss7Sum -= oldSs; ss7Cnt--; }
    }
    if (sleep_score_val !== null && Number.isFinite(sleep_score_val)) {
      ssValArr[i] = sleep_score_val;
      ss7Sum += sleep_score_val;
      ss7Cnt++;
    } else {
      ssValArr[i] = NaN;
    }
    const sleep_score_val_avg7 = ss7Cnt >= 3 ? Math.round(ss7Sum / ss7Cnt) : null;

    let effort, strain, strain_src;
    let trimp = null;
    if (azm != null || very_active_minutes != null || fairly_active_minutes != null || active_minutes != null) {
      const vigMin = very_active_minutes != null ? very_active_minutes : (azm != null ? Math.round(azm * 0.35) : 0);
      const modMin = fairly_active_minutes != null ? fairly_active_minutes : (azm != null ? Math.max(0, azm - vigMin * 2) : Math.max(0, (active_minutes || 0) - vigMin));
      const litMin = light_minutes != null ? light_minutes : Math.round((steps || 0) / 85);
      const bonusAzm = azm != null ? Math.max(0, azm - (vigMin * 2 + modMin)) * 1.6 : 0;
      trimp = Math.max(0, vigMin * 4.2 + modMin * 2.5 + litMin * 0.28 + bonusAzm);
      strain_src = azm != null ? 'zone_minutes' : 'active_minutes';
    } else if (steps != null) {
      trimp = Math.max(0, (steps / 100) * 1.4);
      strain_src = 'steps_only';
    }

    if (trimp !== null) {
      const rawEff = clamp((100 * Math.log(trimp * 2.4 + 1)) / Math.log(2401), 0, 100);
      effort = Math.round(rawEff * 10) / 10;
      strain = Math.round(((rawEff * 21) / 100) * 10) / 10;
      effortArr[i] = effort;
      strainArr[i] = strain;
    } else {
      effortArr[i] = NaN;
      strainArr[i] = NaN;
    }

    let acwr, acwr_band;
    let e7Sum = 0, e7Cnt = 0, e28Sum = 0, e28Cnt = 0;
    const e28Start = i > 27 ? i - 27 : 0;
    const e7Start = i > 6 ? i - 6 : 0;
    for (let j = e28Start; j <= i; j++) {
      const ev = effortArr[j];
      if (ev === ev) {
        e28Sum += ev;
        e28Cnt++;
        if (j >= e7Start) { e7Sum += ev; e7Cnt++; }
      }
    }
    if (e7Cnt >= 4 && e28Cnt >= 14) {
      const m28 = e28Sum / e28Cnt;
      if (m28 > 1) {
        acwr = Math.round(((e7Sum / e7Cnt) / m28) * 100) / 100;
        acwr_band = acwr < 0.8 ? 'ramping down' : acwr <= 1.3 ? 'sweet spot' : acwr <= 1.5 ? 'building fast' : 'spiking';
      }
    }

    const rm = computeRecoveryAndMonitor(
      hrv, resting_hr, breathing_rate, spo2_avg, skin_temp_c, skin_temp_base, skin_temp_dev,
      readiness, readiness_state, sleep_minutes, sleep_need, cachedNeedStr, sleep_perf,
      stHrv, stRhr, stBr, stSpo2, stTemp, tag, isSick
    );
    const recovery = rm.recovery;
    const strain_target = computeStrainTarget(i, strainArr, rm.recovery_band, acwr, rm.multiShift, isSick);

    // Neutral deviation flags vs personal EWMA baseline.
    if (resting_hr != null && stRhr.base !== null) {
      const b = stRhr.base, s = stRhr.sd || 1;
      if (resting_hr - b >= 3 && (resting_hr - b) / s >= 1.5) {
        flags.push({ date: d, metric: 'resting_hr', label: 'Resting heart rate', dir: 'up', text: `Resting HR ${round(resting_hr, 1)} bpm — ${round(resting_hr - b, 1)} above your baseline (${round(b, 1)}).` });
      }
      if (b - resting_hr >= 3 && (b - resting_hr) / s >= 1.5) {
        flags.push({ date: d, metric: 'resting_hr', label: 'Resting heart rate', dir: 'down', text: `Resting HR ${round(resting_hr, 1)} bpm — ${round(b - resting_hr, 1)} below your baseline (${round(b, 1)}).` });
      }
    }
    if (hrv != null && stHrv.base !== null) {
      const b = stHrv.base, s = stHrv.sd || 1;
      if ((b - hrv) / b >= 0.2 && (b - hrv) / s >= 1.5) {
        flags.push({ date: d, metric: 'hrv', label: 'HRV (RMSSD)', dir: 'down', text: `HRV ${round(hrv, 1)} ms — ${Math.round((b - hrv) / b * 100)}% below your baseline (${round(b, 1)} ms).` });
      }
      if ((hrv - b) / b >= 0.25 && (hrv - b) / s >= 1.5) {
        flags.push({ date: d, metric: 'hrv', label: 'HRV (RMSSD)', dir: 'up', text: `HRV ${round(hrv, 1)} ms — ${Math.round((hrv - b) / b * 100)}% above your baseline.` });
      }
    }
    if (sleep_minutes != null && stSleep.base !== null && sleep_minutes <= stSleep.base - 75) {
      flags.push({ date: d, metric: 'sleep_minutes', label: 'Sleep', dir: 'down', text: `Slept ${fmtMin(sleep_minutes)} — about ${fmtMin(stSleep.base - sleep_minutes)} less than your usual ${fmtMin(stSleep.base)}.` });
    }

    // Monomorphic V8 fast-property row object (zero `delete`, zero post-hoc mutations).
    rows[i] = {
      date: d,
      steps,
      steps_hourly,
      distance_km,
      calories,
      very_active_minutes,
      fairly_active_minutes,
      active_minutes,
      light_minutes,
      sedentary_minutes,
      azm,
      resting_hr,
      hr_avg,
      hr_min,
      hr_max,
      hr_samples,
      hrv,
      spo2_avg,
      spo2_min,
      breathing_rate,
      skin_temp_c,
      skin_temp_base,
      skin_temp_dev,
      vo2_max,
      stress_score,
      readiness,
      readiness_state: rm.readiness_state,
      sleep_minutes,
      time_in_bed,
      sleep_deep,
      sleep_light,
      sleep_rem,
      sleep_wake,
      sleep_efficiency,
      sleep_score,
      bedtime,
      waketime,
      sleep_source,
      tag,
      naps,
      nap_minutes,
      total_sleep_minutes,
      bed_clock,
      wake_clock,
      sleep_need,
      sleep_perf,
      sleep_score_val,
      sleep_score_src,
      sleep_debt,
      sleep_score_val_avg7,
      effort,
      strain,
      strain_src,
      acwr,
      acwr_band,
      recovery,
      recovery_src: rm.recovery_src,
      recovery_band: rm.recovery_band,
      recovery_why: rm.recovery_why,
      health_monitor: rm.health_monitor,
      strain_target,
    };

    // Weekly streaming aggregation (Mon=0..Sun=6).
    const dowMon = ((epoch + 3) % 7 + 7) % 7;
    const wkEpoch = epoch - dowMon;
    if (wkEpoch !== curWkEpoch) {
      if (curWkEpoch !== -1) {
        weekly.push({
          week: curWkStr,
          days: wkDays,
          steps: wkStepsC ? Math.round(wkStepsS / wkStepsC) : null,
          active_minutes: wkActC ? Math.round(wkActS / wkActC) : null,
          sleep_minutes: wkSlpC ? Math.round(wkSlpS / wkSlpC) : null,
          resting_hr: wkRhrC ? Math.round((wkRhrS / wkRhrC) * 10) / 10 : null,
          hrv: wkHrvC ? Math.round((wkHrvS / wkHrvC) * 10) / 10 : null,
          strain: wkStrC ? Math.round((wkStrS / wkStrC) * 10) / 10 : null,
          recovery: wkRecC ? Math.round(wkRecS / wkRecC) : null,
        });
      }
      curWkEpoch = wkEpoch;
      curWkStr = dowMon === 0 ? d : epochDayToDate(wkEpoch);
      wkDays = 0;
      wkStepsS = 0; wkStepsC = 0;
      wkActS = 0; wkActC = 0;
      wkSlpS = 0; wkSlpC = 0;
      wkRhrS = 0; wkRhrC = 0;
      wkHrvS = 0; wkHrvC = 0;
      wkStrS = 0; wkStrC = 0;
      wkRecS = 0; wkRecC = 0;
    }
    if (steps != null) { wkDays++; if (Number.isFinite(steps)) { wkStepsS += steps; wkStepsC++; } }
    if (active_minutes != null && Number.isFinite(active_minutes)) { wkActS += active_minutes; wkActC++; }
    if (sleep_minutes != null && Number.isFinite(sleep_minutes)) { wkSlpS += sleep_minutes; wkSlpC++; }
    if (resting_hr != null && Number.isFinite(resting_hr)) { wkRhrS += resting_hr; wkRhrC++; }
    if (hrv != null && Number.isFinite(hrv)) { wkHrvS += hrv; wkHrvC++; }
    if (strain != null && Number.isFinite(strain)) { wkStrS += strain; wkStrC++; }
    if (recovery != null && Number.isFinite(recovery)) { wkRecS += recovery; wkRecC++; }

    if (steps != null && steps >= goalSteps) {
      streakRun++;
      if (streakRun > streakBest) streakBest = streakRun;
    } else if (d !== todayStr) {
      streakRun = 0;
    }

    if (resting_hr != null) { mCount[0]++; mLatest[0] = resting_hr; mLatestDate[0] = d; }
    if (hrv != null) { mCount[1]++; mLatest[1] = hrv; mLatestDate[1] = d; }
    if (steps != null) { mCount[2]++; mLatest[2] = steps; mLatestDate[2] = d; }
    if (sleep_minutes != null) { mCount[3]++; mLatest[3] = sleep_minutes; mLatestDate[3] = d; }
    if (sleep_score != null) { mCount[4]++; mLatest[4] = sleep_score; mLatestDate[4] = d; }
    if (readiness != null) { mCount[5]++; mLatest[5] = readiness; mLatestDate[5] = d; }
    if (active_minutes != null) { mCount[6]++; mLatest[6] = active_minutes; mLatestDate[6] = d; }
    if (calories != null) { mCount[7]++; mLatest[7] = calories; mLatestDate[7] = d; }
    if (spo2_avg != null) { mCount[8]++; mLatest[8] = spo2_avg; mLatestDate[8] = d; }
    if (breathing_rate != null) { mCount[9]++; mLatest[9] = breathing_rate; mLatestDate[9] = d; }
    if (skin_temp_c != null) { mCount[10]++; mLatest[10] = skin_temp_c; mLatestDate[10] = d; }

    if (hr_avg != null) availHrAvg = true;
    if (vo2_max != null) { availVo2 = true; latestVo2 = vo2_max; }
    if (sleep_deep != null) availSleepDeep = true;
    if (sleep_perf !== undefined) availSleepPerf = true;
    if (bedtime != null) availBedtime = true;
    if (azm != null) availAzm = true;
    if (distance_km != null) availDist = true;

    if (sleep_score_val !== null) {
      ssCount++;
      latestSleepScoreVal = sleep_score_val;
      latestSleepScoreDate = d;
      if (sleep_score_src === 'estimate') hasSleepEstimate = true;
    }
  }

  if (curWkEpoch !== -1) {
    weekly.push({
      week: curWkStr,
      days: wkDays,
      steps: wkStepsC ? Math.round(wkStepsS / wkStepsC) : null,
      active_minutes: wkActC ? Math.round(wkActS / wkActC) : null,
      sleep_minutes: wkSlpC ? Math.round(wkSlpS / wkSlpC) : null,
      resting_hr: wkRhrC ? Math.round((wkRhrS / wkRhrC) * 10) / 10 : null,
      hrv: wkHrvC ? Math.round((wkHrvS / wkHrvC) * 10) / 10 : null,
      strain: wkStrC ? Math.round((wkStrS / wkStrC) * 10) / 10 : null,
      recovery: wkRecC ? Math.round(wkRecS / wkRecC) : null,
    });
  }

  return {
    rows, weekly, flags, mCount, mLatest, mLatestDate,
    availHrAvg, availVo2, availSleepDeep, availSleepPerf, availBedtime, availAzm, availDist,
    latestVo2, ssCount, latestSleepScoreVal, latestSleepScoreDate, hasSleepEstimate, streakBest,
  };
}

function computeImpacts(rows, N, goalSteps) {
  if (typeof N === 'object' || N === undefined) {
    goalSteps = (N && N.stepGoal) || 10000;
    N = rows.length;
  }
  const impStart = N > 90 ? N - 90 : 0;
  const impLen = N - impStart;
  const impacts = [];
  if (impLen < 9) return impacts;

  let ny = 0, nn = 0;
  for (let i = 0; i < impLen - 1; i++) {
    const nextRec = rows[impStart + i + 1].recovery;
    if (nextRec == null) continue;
    const sp = rows[impStart + i].sleep_perf;
    if (sp !== undefined) {
      if (sp >= 85) BOOT_YES[ny++] = nextRec;
      else BOOT_NO[nn++] = nextRec;
    }
  }
  let stat = bootstrapDiffTyped(BOOT_YES, ny, BOOT_NO, nn, 'sleep_85');
  if (stat) impacts.push({ id: 'sleep_85', label: '85%+ Sleep performance', auto: true, ...stat });

  ny = 0; nn = 0;
  const impBedWin = createSortedWindow(14);
  for (let i = 0; i < impLen - 1; i++) {
    const bc = rows[impStart + i].bed_clock;
    const nextRec = rows[impStart + i + 1].recovery;
    if (bc !== null && nextRec != null && impBedWin.len >= 4) {
      const med = sortedWindowPercentile(impBedWin, 0.5);
      if (Math.abs(bc - med) <= 30) BOOT_YES[ny++] = nextRec;
      else BOOT_NO[nn++] = nextRec;
    }
    sortedWindowPush(impBedWin, bc !== null ? bc : NaN);
  }
  stat = bootstrapDiffTyped(BOOT_YES, ny, BOOT_NO, nn, 'consistent_bed');
  if (stat) impacts.push({ id: 'consistent_bed', label: 'Consistent bedtime (±30m)', auto: true, ...stat });

  ny = 0; nn = 0;
  for (let i = 0; i < impLen - 1; i++) {
    const nextRec = rows[impStart + i + 1].recovery;
    if (nextRec == null) continue;
    const st = rows[impStart + i].steps;
    if (st != null) {
      if (st >= goalSteps) BOOT_YES[ny++] = nextRec;
      else BOOT_NO[nn++] = nextRec;
    }
  }
  stat = bootstrapDiffTyped(BOOT_YES, ny, BOOT_NO, nn, 'steps_goal');
  if (stat) impacts.push({ id: 'steps_goal', label: `${Math.round(goalSteps / 1000)}k+ step day`, auto: true, ...stat });

  ny = 0; nn = 0;
  for (let i = 0; i < impLen - 1; i++) {
    const nextRec = rows[impStart + i + 1].recovery;
    if (nextRec == null) continue;
    const st = rows[impStart + i].strain;
    if (st != null) {
      if (st >= 14) BOOT_YES[ny++] = nextRec;
      else BOOT_NO[nn++] = nextRec;
    }
  }
  stat = bootstrapDiffTyped(BOOT_YES, ny, BOOT_NO, nn, 'high_strain');
  if (stat) impacts.push({ id: 'high_strain', label: 'High strain day (14+)', auto: true, ...stat });

  for (let h = 0; h < HABIT_DEFS.length; h++) {
    const hd = HABIT_DEFS[h];
    ny = 0; nn = 0;
    for (let i = 0; i < impLen - 1; i++) {
      const nextRec = rows[impStart + i + 1].recovery;
      if (nextRec == null) continue;
      const hit = habitState(rows[impStart + i].tag, hd.id);
      if (hit === true) BOOT_YES[ny++] = nextRec;
      else if (hit === false) BOOT_NO[nn++] = nextRec;
    }
    stat = bootstrapDiffTyped(BOOT_YES, ny, BOOT_NO, nn, hd.id);
    if (stat) impacts.push({ id: hd.id, label: hd.label, auto: false, ...stat });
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
  const daysMap = dataset.days || {};
  let minDate = null, maxDate = null;
  for (const d in daysMap) {
    if (minDate === null || d < minDate) minDate = d;
    if (maxDate === null || d > maxDate) maxDate = d;
  }
  if (minDate === null) return { empty: true, isSample: dataset.isSample };

  const startEpoch = dateToEpochDay(minDate);
  const endEpoch = dateToEpochDay(maxDate);
  const N = endEpoch - startEpoch + 1;
  const tags = dataset.tags || {};
  const exercises = Array.isArray(dataset.exercises) ? dataset.exercises : [];
  const sleepSessions = Array.isArray(dataset.sleep) ? dataset.sleep : [];

  const napsByDate = new Map();
  for (let i = 0; i < sleepSessions.length; i++) {
    const s = sleepSessions[i];
    if (!s || !s.date || s.main !== false || (s.minutes_asleep || 0) < MIN_NAP_MIN) continue;
    let list = napsByDate.get(s.date);
    if (!list) { list = []; napsByDate.set(s.date, list); }
    list.push({ start: s.start || null, end: s.end || null, minutes: Math.round(s.minutes_asleep) });
  }

  const goalSleep = settings.sleepGoalMinutes || 450;
  const goalSteps = settings.stepGoal || 10000;
  const todayStr = todayLocal();

  const st = runStreamingDayPass(daysMap, tags, napsByDate, minDate, startEpoch, N, goalSleep, goalSteps, todayStr);
  const { rows, weekly, flags, mCount, mLatest, mLatestDate } = st;
  const latestRow = rows[N - 1];
  const baseSleepNeed = latestRow.sleep_need || goalSleep;

  // Sleep clocks & consistency over last 14 nights.
  const start14 = N > 14 ? N - 14 : 0;
  const bed14 = [], wake14 = [];
  for (let i = start14; i < N; i++) {
    const r = rows[i];
    if (r.bed_clock !== null) bed14.push(r.bed_clock);
    if (r.wake_clock !== null) wake14.push(r.wake_clock);
  }
  const sdBed = sd(bed14), sdWake = sd(wake14);
  const consistency = bed14.length >= 5 ? {
    avgBedtime: noonToClock(mean(bed14)), avgWaketime: noonToClock(mean(wake14)),
    sdBedMin: round(sdBed), sdWakeMin: round(sdWake),
    score: Math.max(0, Math.min(100, Math.round(100 - ((sdBed || 0) + (sdWake || 0)) / 2 * 0.9))),
  } : null;

  // Tonight's Sleep Planner (Pulse + FitAir 90-min cycle estimate).
  const calTodayEpoch = dateToEpochDay(todayStr);
  const wakeEpoch = endEpoch >= calTodayEpoch - 1 ? calTodayEpoch + 1 : endEpoch + 1;
  const wakeDate = epochDayToDate(wakeEpoch);
  const tomorrowDow = ((wakeEpoch + 4) % 7 + 7) % 7;
  const tomorrowWeekend = tomorrowDow === 0 || tomorrowDow === 6;

  const start28 = N > 28 ? N - 28 : 0;
  const sameTypeWakes = [], sameTypeEffs = [];
  const last14Wakes = [], last14Effs = [];
  let sum28Str = 0, cnt28Str = 0;
  for (let i = start28; i < N; i++) {
    const r = rows[i];
    if (r.strain != null && Number.isFinite(r.strain)) { sum28Str += r.strain; cnt28Str++; }
    if (r.wake_clock !== null) {
      const dow = ((startEpoch + i + 4) % 7 + 7) % 7;
      if ((dow === 0 || dow === 6) === tomorrowWeekend) {
        sameTypeWakes.push(r.wake_clock);
        if (r.sleep_efficiency != null) sameTypeEffs.push(r.sleep_efficiency);
      }
      if (i >= start14) {
        last14Wakes.push(r.wake_clock);
        if (r.sleep_efficiency != null) last14Effs.push(r.sleep_efficiency);
      }
    }
  }
  const useSameType = sameTypeWakes.length >= 3;
  const medWake = median(useSameType ? sameTypeWakes : last14Wakes) ?? (7 * 60 + 30 + 720);
  const medEff = clamp((median(useSameType ? sameTypeEffs : last14Effs) ?? 88) / 100, 0.72, 0.98);
  const avg28Strain = cnt28Str ? sum28Str / cnt28Str : 10;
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

  // Behavior impacts (day D -> day D+1 Recovery).
  const impacts = computeImpacts(rows, N, goalSteps);

  // Fitness Level & Fitness Age.
  const fitnessLevel = st.latestVo2 !== null ? vo2Percentile(st.latestVo2, settings.age, settings.sex) : null;

  const start30 = N > 30 ? N - 30 : 0;
  let s30Rhr = 0, c30Rhr = 0, s30Slp = 0, c30Slp = 0, s30Steps = 0, c30Steps = 0, s30Act = 0, c30Act = 0;
  let hitLast30 = 0, daysLast30 = 0;
  for (let i = start30; i < N; i++) {
    const r = rows[i];
    if (r.resting_hr != null && Number.isFinite(r.resting_hr)) { s30Rhr += r.resting_hr; c30Rhr++; }
    if (r.sleep_minutes != null && Number.isFinite(r.sleep_minutes)) { s30Slp += r.sleep_minutes; c30Slp++; }
    if (r.steps != null) {
      daysLast30++;
      if (r.steps >= goalSteps) hitLast30++;
      if (Number.isFinite(r.steps)) { s30Steps += r.steps; c30Steps++; }
    }
    if (r.active_minutes != null && Number.isFinite(r.active_minutes)) { s30Act += r.active_minutes; c30Act++; }
  }

  const faFactors = [];
  const pushFa = (key, label, years, detail, leverText) => faFactors.push({ key, label, years: round(years, 1), detail, leverText });
  if (c30Rhr) {
    const rhr30 = s30Rhr / c30Rhr;
    pushFa('resting_hr', 'Resting HR', clamp((rhr30 - 62) * 0.25, -3.5, 4.5), `${round(rhr30, 1)} bpm (30d avg)`, 'Aerobic Zone 2 cardio tends to lower resting HR over 4–8 weeks');
  }
  if (c30Slp) {
    const slp30 = s30Slp / c30Slp;
    pushFa('sleep', 'Sleep duration', slp30 >= 420 && slp30 <= 540 ? -1.2 : clamp(Math.abs(slp30 - 450) / 40, 0, 3.5), `${fmtMin(slp30)} (30d avg)`, `Getting closer to ${fmtMin(baseSleepNeed)} a night`);
  }
  if (consistency) {
    pushFa('regularity', 'Sleep regularity', clamp((75 - consistency.score) * 0.06, -1.8, 2.5), `${consistency.score}/100 (±${consistency.sdBedMin}m bedtime)`, 'Keeping bedtime within ±30 minutes night to night');
  }
  if (c30Steps) {
    const steps30 = s30Steps / c30Steps;
    pushFa('steps', 'Daily steps', clamp((8000 - steps30) / 2200, -2.5, 3.0), `${fmtIntIN(steps30)}/day (30d avg)`, 'Adding ~2,000 daily walking steps');
  }
  if (c30Act) {
    const act30 = s30Act / c30Act;
    pushFa('active', 'Active minutes', clamp((30 - act30) / 14, -2.5, 2.5), `${Math.round(act30)} min/day (30d avg)`, 'Reaching 30+ moderate-to-vigorous minutes per day');
  }
  if (fitnessLevel) {
    pushFa('vo2_max', 'VO₂ max', clamp((50 - fitnessLevel.percentile) * 0.09, -4.0, 4.0), `${fitnessLevel.vo2} (${fitnessLevel.percentile}th pct${fitnessLevel.assumedDefaults ? ' est.' : ''} · ${fitnessLevel.category})`, 'Weekly interval or tempo sessions to lift VO₂ max');
  }
  const deltaYears = faFactors.length >= 3 ? round(clamp(faFactors.reduce((s, f) => s + f.years, 0) * 0.75, -10, 10), 1) : null;
  let biggestLever = null;
  for (let i = 0; i < faFactors.length; i++) {
    if (biggestLever === null || faFactors[i].years > biggestLever.years) biggestLever = faFactors[i];
  }
  const fitnessAge = deltaYears != null ? {
    chronologicalAge: settings.age || null,
    estimatedAge: settings.age ? round(settings.age + deltaYears, 1) : null,
    deltaYears,
    factors: faFactors,
    biggestLever: biggestLever && biggestLever.years > -0.2 ? biggestLever : null,
  } : null;

  // Active step streak.
  let streakCur = 0;
  for (let i = N - 1; i >= 0; i--) {
    const r = rows[i];
    if (r.steps != null && r.steps >= goalSteps) streakCur++;
    else if (i === N - 1 && (r.steps == null || r.date === todayStr)) continue;
    else break;
  }
  const streaks = { goal: goalSteps, current: streakCur, longest: st.streakBest, hitLast30, daysLast30 };

  // Window summaries (scan only last 30 rows once).
  const l7Start = N > 7 ? N - 7 : 0;
  const p7Start = N > 14 ? N - 14 : 0;
  const p7End = l7Start;
  const summary = {};
  for (let m = 0; m < METRIC_KEYS.length; m++) {
    const k = METRIC_KEYS[m];
    const meta = METRICS[k];
    let s7 = 0, c7 = 0, sp7 = 0, cp7 = 0, s30 = 0, c30 = 0;
    const vals28 = [];
    for (let i = start30; i < N; i++) {
      const v = rows[i][k];
      if (v == null || !Number.isFinite(v)) continue;
      s30 += v; c30++;
      if (i >= start28) vals28.push(v);
      if (i >= l7Start) { s7 += v; c7++; }
      else if (i >= p7Start && i < p7End) { sp7 += v; cp7++; }
    }
    const med28 = vals28.length ? percentile(vals28, 0.5) : null;
    summary[k] = {
      label: meta.label,
      unit: meta.unit,
      dec: meta.dec,
      latest: mLatest[m],
      latestDate: mLatestDate[m],
      avg7: c7 ? round(s7 / c7, meta.dec) : null,
      prev7: cp7 ? round(sp7 / cp7, meta.dec) : null,
      avg30: c30 ? round(s30 / c30, meta.dec) : null,
      med28: round(med28, meta.dec),
      count: mCount[m],
    };
  }

  let sdDeep = 0, cDeep = 0, sdLight = 0, cLight = 0, sdRem = 0, cRem = 0, sdWakeSum = 0, cWake = 0;
  for (let i = start14; i < N; i++) {
    const r = rows[i];
    if (r.sleep_deep != null && Number.isFinite(r.sleep_deep)) { sdDeep += r.sleep_deep; cDeep++; }
    if (r.sleep_light != null && Number.isFinite(r.sleep_light)) { sdLight += r.sleep_light; cLight++; }
    if (r.sleep_rem != null && Number.isFinite(r.sleep_rem)) { sdRem += r.sleep_rem; cRem++; }
    if (r.sleep_wake != null && Number.isFinite(r.sleep_wake)) { sdWakeSum += r.sleep_wake; cWake++; }
  }
  const stages = {
    sleep_deep: cDeep ? Math.round(sdDeep / cDeep) : null,
    sleep_light: cLight ? Math.round(sdLight / cLight) : null,
    sleep_rem: cRem ? Math.round(sdRem / cRem) : null,
    sleep_wake: cWake ? Math.round(sdWakeSum / cWake) : null,
  };

  const available = {
    steps: mCount[2] > 0,
    calories: mCount[7] > 0,
    active_minutes: mCount[6] > 0,
    resting_hr: mCount[0] > 0,
    hrv: mCount[1] > 0,
    hr_avg: st.availHrAvg,
    spo2_avg: mCount[8] > 0,
    breathing_rate: mCount[9] > 0,
    skin_temp_c: mCount[10] > 0,
    vo2_max: st.availVo2,
    sleep_minutes: mCount[3] > 0,
    sleep_deep: st.availSleepDeep,
    sleep_score: mCount[4] > 0,
    sleep_perf: st.availSleepPerf,
    readiness: mCount[5] > 0,
    bedtime: st.availBedtime,
    azm: st.availAzm,
    distance_km: st.availDist,
  };

  let ssS7 = 0, ssC7 = 0, ssSp7 = 0, ssCp7 = 0, ssS30 = 0, ssC30 = 0;
  for (let i = start30; i < N; i++) {
    const v = rows[i].sleep_score_val;
    if (v == null || !Number.isFinite(v)) continue;
    ssS30 += v; ssC30++;
    if (i >= l7Start) { ssS7 += v; ssC7++; }
    else if (i >= p7Start && i < p7End) { ssSp7 += v; ssCp7++; }
  }
  const sleepScore = {
    latest: st.latestSleepScoreVal,
    latestDate: st.latestSleepScoreDate,
    avg7: ssC7 ? Math.round(ssS7 / ssC7) : null,
    prev7: ssCp7 ? Math.round(ssSp7 / ssCp7) : null,
    avg30: ssC30 ? Math.round(ssS30 / ssC30) : null,
    count: st.ssCount,
    hasNative: available.sleep_score,
    hasEstimate: st.hasSleepEstimate,
    isEstimate: !available.sleep_score && available.sleep_perf,
  };

  const recentCutoff = epochDayToDate(endEpoch - 13);
  let rfIdx = flags.length;
  while (rfIdx > 0 && flags[rfIdx - 1].date >= recentCutoff) rfIdx--;
  const recentFlags = flags.slice(rfIdx);

  return {
    isSample: dataset.isSample, meta: dataset.meta, settings, range: [rows[0].date, latestRow.date],
    rows, sleep: sleepSessions.slice(-180), exercises: exercises.slice(-200),
    habits: HABIT_DEFS,
    flags, recentFlags,
    consistency, sleepPlanner, sleepScore, impacts, fitnessLevel, fitnessAge,
    weekly, streaks, summary, stages, available,
  };
}

module.exports = { build, computeImpacts, computeFitness, computeStreaks, buildSettingsDelta, METRICS, HABIT_DEFS, fmtMin, noonToClock, vo2Percentile };
