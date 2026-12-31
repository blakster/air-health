'use strict';
// Shared date helpers. All dates are local calendar dates "YYYY-MM-DD".
const USER_TZ = process.env.APP_TZ || 'Asia/Calcutta';

function pad(n) { return String(n).padStart(2, '0'); }

const TWO_DIGITS = Array.from({ length: 100 }, (_, i) => (i < 10 ? '0' + i : String(i)));

// Cached Intl.DateTimeFormat and DST-verified hour-bucket offset maps per timezone.
// If an hour bucket's start and end have different offsets (e.g. half-hour/45-min DST transition
// mid-UTC-hour like Australia/Lord_Howe or America/St_Johns), we mark that hour MIXED_HOUR and
// compute the exact offset for that instant using the cached DTF.
const TZ_CACHE = new Map();
const MIXED_HOUR = 1e9;
const MAX_HOUR_CACHE = 16384;

function computeOffsetMinutes(dtf, ms) {
  const parts = dtf.formatToParts(ms);
  let y = 0, mo = 0, d = 0, h = 0, mi = 0, s = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    switch (p.type) {
      case 'year': y = +p.value; break;
      case 'month': mo = +p.value; break;
      case 'day': d = +p.value; break;
      case 'hour': h = +p.value; break;
      case 'minute': mi = +p.value; break;
      case 'second': s = +p.value; break;
    }
  }
  const asUTC = Date.UTC(y, mo - 1, d, h, mi, s);
  return Math.round((asUTC - ms) / 60000);
}

// Offset in minutes of a timezone at a given instant (e.g. +330 for IST).
// Accepts a Date instance, epoch milliseconds, or omitted (now).
function tzOffsetMinutes(tz, date) {
  const ms = date === undefined ? Date.now() : (typeof date === 'number' ? date : date.getTime());
  if (!Number.isFinite(ms)) return NaN;
  if (tz === 'UTC' || tz === 'Etc/UTC' || tz === 'GMT') return 0;
  if ((tz === 'Asia/Calcutta' || tz === 'Asia/Kolkata') && ms >= 0) return 330;
  let entry = TZ_CACHE.get(tz);
  if (!entry) {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    entry = { dtf, hours: new Map() };
    TZ_CACHE.set(tz, entry);
  }
  const hour = Math.floor(ms / 3600000);
  const cached = entry.hours.get(hour);
  if (cached !== undefined) {
    return cached === MIXED_HOUR ? computeOffsetMinutes(entry.dtf, ms) : cached;
  }
  const hourStart = hour * 3600000;
  const offStart = computeOffsetMinutes(entry.dtf, hourStart);
  const offEnd = computeOffsetMinutes(entry.dtf, hourStart + 3599000);
  if (entry.hours.size >= MAX_HOUR_CACHE) entry.hours.clear();
  if (offStart === offEnd) {
    entry.hours.set(hour, offStart);
    return offStart;
  }
  entry.hours.set(hour, MIXED_HOUR);
  return computeOffsetMinutes(entry.dtf, ms);
}

// Small bounded caches for YYYY-MM-DD <-> UTC day number / midnight ms.
const DATE_MS_CACHE = new Map();
const DAY_ISO_CACHE = new Map();
const MAX_DATE_CACHE = 4096;

function dateToUtcMs(dateStr) {
  let ms = DATE_MS_CACHE.get(dateStr);
  if (ms !== undefined) return ms;
  ms = isIsoDate(dateStr) ? dateToEpochDay(dateStr) * 86400000 : Date.parse(dateStr + 'T00:00:00Z');
  if (DATE_MS_CACHE.size >= MAX_DATE_CACHE) DATE_MS_CACHE.clear();
  DATE_MS_CACHE.set(dateStr, ms);
  return ms;
}

function utcDayToIso(dayNum) {
  let iso = DAY_ISO_CACHE.get(dayNum);
  if (iso !== undefined) return iso;
  iso = epochDayToDate(dayNum);
  if (DAY_ISO_CACHE.size >= MAX_DATE_CACHE) DAY_ISO_CACHE.clear();
  DAY_ISO_CACHE.set(dayNum, iso);
  return iso;
}

// Integer UTC epoch-day conversion (Howard Hinnant's civil-date algorithm).
// 1970-01-01 -> 0; valid across proleptic Gregorian calendar without Date allocations.
function dateToEpochDay(s) {
  let y = (s.charCodeAt(0) - 48) * 1000 + (s.charCodeAt(1) - 48) * 100 + (s.charCodeAt(2) - 48) * 10 + (s.charCodeAt(3) - 48);
  const m = (s.charCodeAt(5) - 48) * 10 + (s.charCodeAt(6) - 48);
  const d = (s.charCodeAt(8) - 48) * 10 + (s.charCodeAt(9) - 48);
  if (m <= 2) y -= 1;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function epochDayToDate(z) {
  const zz = z + 719468;
  const era = Math.floor(zz / 146097);
  const doe = zz - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  let y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  if (m <= 2) y += 1;
  const ys = y >= 1000 ? String(y) : String(y).padStart(4, '0');
  return `${ys}-${TWO_DIGITS[m]}-${TWO_DIGITS[d]}`;
}

function isIsoDate(s) {
  if (typeof s !== 'string' || s.length !== 10 || s.charCodeAt(4) !== 45 || s.charCodeAt(7) !== 45) return false;
  for (let i = 0; i < 10; i++) {
    if (i === 4 || i === 7) continue;
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  const y = (s.charCodeAt(0) - 48) * 1000 + (s.charCodeAt(1) - 48) * 100 + (s.charCodeAt(2) - 48) * 10 + (s.charCodeAt(3) - 48);
  const m = (s.charCodeAt(5) - 48) * 10 + (s.charCodeAt(6) - 48);
  const d = (s.charCodeAt(8) - 48) * 10 + (s.charCodeAt(9) - 48);
  if (m < 1 || m > 12 || d < 1) return false;
  const maxD = m === 2 ? ((y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)) ? 29 : 28)
    : (m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31);
  return d <= maxD;
}

function todayLocal(tz = USER_TZ) {
  const now = Date.now();
  return utcDayToIso(Math.floor((now + tzOffsetMinutes(tz, now) * 60000) / 86400000));
}

function addDays(dateStr, n) {
  if (isIsoDate(dateStr)) return epochDayToDate(dateToEpochDay(dateStr) + n);
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function dateRange(start, end) {
  if (isIsoDate(start) && isIsoDate(end)) {
    const a = dateToEpochDay(start);
    const b = dateToEpochDay(end);
    if (b < a) return [];
    const len = b - a + 1;
    const out = new Array(len);
    for (let i = 0; i < len; i++) out[i] = epochDayToDate(a + i);
    return out;
  }
  const out = [];
  for (let d = start; d <= end; d = addDays(d, 1)) out.push(d);
  return out;
}

const RE_ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(AM|PM)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/i;
const RE_US = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i;
const RE_EPOCH = /^\d{10,13}$/;
const RE_TZ_OFF = /([+-])(\d{2}):?(\d{2})/;

function isDig(c) { return c >= 48 && c <= 57; }
function dig2(s, i) {
  const a = s.charCodeAt(i) - 48, b = s.charCodeAt(i + 1) - 48;
  return (a >= 0 && a <= 9 && b >= 0 && b <= 9) ? a * 10 + b : -1;
}

/**
 * Parse the many timestamp shapes found in Fitbit / Google Health exports.
 * Returns { date: 'YYYY-MM-DD', minutes: minutes-after-midnight|null, utc: boolean } in
 * the timestamp's own wall clock, or null.
 *   "10/01/23 00:00:05"        (Takeout Global Export Data, MM/DD/YY)
 *   "10/01/2023"               (selection export)
 *   "2023-10-01T23:10:30.000"  (sleep logs, local wall clock)
 *   "2023-10-01T07:12:30Z"     (sleep score csv, UTC)
 *   "2023-10-01 23:10:30"      (newer CSVs)
 *   "2023-10-01 11:10 PM"      (selection export sleep)
 */
function parseStamp(raw) {
  if (raw == null) return null;
  let s = typeof raw === 'string' ? raw : String(raw);
  let len = s.length;
  if (!len) return null;
  const c0 = s.charCodeAt(0);
  const cl = s.charCodeAt(len - 1);
  if (c0 <= 32 || cl <= 32 || c0 === 34 || cl === 34) {
    s = s.trim();
    len = s.length;
    if (!len) return null;
    if (s.charCodeAt(0) === 34 || s.charCodeAt(len - 1) === 34) {
      s = s.replace(/^"|"$/g, '');
      len = s.length;
      if (!len) return null;
    }
  }

  // Fast path 1: ISO "YYYY-MM-DD[T ]HH:MM:SS(.frac)?(Z)?" (Google Health CSVs & sleep logs)
  if (len >= 19 && s.charCodeAt(4) === 45 && s.charCodeAt(7) === 45 &&
      (s.charCodeAt(10) === 84 || s.charCodeAt(10) === 32) &&
      s.charCodeAt(13) === 58 && s.charCodeAt(16) === 58) {
    if (isDig(s.charCodeAt(0)) && isDig(s.charCodeAt(1)) && isDig(s.charCodeAt(2)) && isDig(s.charCodeAt(3)) &&
        isDig(s.charCodeAt(5)) && isDig(s.charCodeAt(6)) && isDig(s.charCodeAt(8)) && isDig(s.charCodeAt(9))) {
      const h = dig2(s, 11), mi = dig2(s, 14), sec = dig2(s, 17);
      if (h >= 0 && mi >= 0 && sec >= 0) {
        if (len === 19) {
          return { date: s.slice(0, 10), minutes: h * 60 + mi + sec / 60, utc: false };
        }
        const c19 = s.charCodeAt(19);
        if (len === 20 && (c19 === 90 || c19 === 122) && h < 24 && mi < 60 && sec < 60) {
          return { date: s.slice(0, 10), minutes: h * 60 + mi + sec / 60, utc: true };
        }
        if (c19 === 46 && len > 20) { // fractional seconds .000 / .000000Z
          let i = 20;
          while (i < len && isDig(s.charCodeAt(i))) i++;
          if (i > 20) {
            if (i === len) {
              return { date: s.slice(0, 10), minutes: h * 60 + mi + sec / 60, utc: false };
            }
            if (i === len - 1 && (s.charCodeAt(i) === 90 || s.charCodeAt(i) === 122) && h < 24 && mi < 60 && sec < 60) {
              return { date: s.slice(0, 10), minutes: h * 60 + mi + sec / 60, utc: true };
            }
          }
        }
      }
    }
  } else if (len === 17 && s.charCodeAt(2) === 47 && s.charCodeAt(5) === 47 &&
      (s.charCodeAt(8) === 32 || s.charCodeAt(8) === 84) &&
      s.charCodeAt(11) === 58 && s.charCodeAt(14) === 58) {
    // Fast path 2: Classic Fitbit Takeout "MM/DD/YY HH:MM:SS"
    if (isDig(s.charCodeAt(0)) && isDig(s.charCodeAt(1)) && isDig(s.charCodeAt(3)) && isDig(s.charCodeAt(4)) &&
        isDig(s.charCodeAt(6)) && isDig(s.charCodeAt(7))) {
      const h = dig2(s, 9), mi = dig2(s, 12), sec = dig2(s, 15);
      if (h >= 0 && mi >= 0 && sec >= 0) {
        return {
          date: '20' + s.slice(6, 8) + '-' + s.slice(0, 2) + '-' + s.slice(3, 5),
          minutes: h * 60 + mi + sec / 60,
          utc: false,
        };
      }
    }
  } else if (len === 10 && s.charCodeAt(4) === 45 && s.charCodeAt(7) === 45) {
    // Fast path 3: ISO date-only "YYYY-MM-DD"
    if (isDig(s.charCodeAt(0)) && isDig(s.charCodeAt(1)) && isDig(s.charCodeAt(2)) && isDig(s.charCodeAt(3)) &&
        isDig(s.charCodeAt(5)) && isDig(s.charCodeAt(6)) && isDig(s.charCodeAt(8)) && isDig(s.charCodeAt(9))) {
      return { date: s, minutes: null, utc: false };
    }
  }

  let m;
  if ((m = s.match(RE_ISO))) {
    let h = m[4] != null ? +m[4] : null;
    if (h != null && m[7]) { const pm = m[7].toUpperCase() === 'PM'; if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12; }
    const tzs = m[8] || null;
    const mi = m[5] != null ? +m[5] : 0;
    const sec = m[6] != null ? +m[6] : 0;
    const res = { date: `${m[1]}-${m[2]}-${m[3]}`, minutes: h == null ? null : h * 60 + mi + sec / 60, utc: false };
    if (tzs) {
      // Normalise to UTC, mark utc=true so caller can shift to the user's zone.
      let off = 0;
      if (tzs !== 'Z' && tzs !== 'z') { const mm = tzs.match(RE_TZ_OFF); off = (mm[1] === '-' ? -1 : 1) * (+mm[2] * 60 + +mm[3]); }
      if (off === 0 && res.minutes != null && h < 24 && mi < 60 && sec < 60) {
        res.utc = true;
        return res;
      }
      return shiftStamp({ date: res.date, minutes: res.minutes ?? 0, utc: false }, -off, true);
    }
    return res;
  }
  if ((m = s.match(RE_US))) {
    let y = +m[3]; if (y < 100) y += 2000;
    let h = m[4] != null ? +m[4] : null;
    if (h != null && m[7]) { const pm = m[7].toUpperCase() === 'PM'; if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12; }
    return { date: `${y}-${pad(m[1])}-${pad(m[2])}`, minutes: h == null ? null : h * 60 + +m[5] + (+(m[6] || 0)) / 60, utc: false };
  }
  // Epoch millis / seconds
  if (RE_EPOCH.test(s)) {
    const ms = len === 13 ? +s : +s * 1000;
    const d = new Date(ms);
    return { date: d.toISOString().slice(0, 10), minutes: d.getUTCHours() * 60 + d.getUTCMinutes(), utc: true };
  }
  return null;
}

function shiftStamp(st, offsetMin, utcFlag = false) {
  if (!st) return st;
  const mins = st.minutes || 0;
  if (offsetMin === 0 && mins >= 0 && mins < 1440) {
    return { date: st.date, minutes: mins, utc: utcFlag };
  }
  const base = dateToUtcMs(st.date) + mins * 60000 + offsetMin * 60000;
  const t = Math.trunc(base);
  const dayNum = Math.floor(t / 86400000);
  const remSec = Math.floor((t - dayNum * 86400000) / 1000);
  const h = Math.floor(remSec / 3600);
  const rem = remSec - h * 3600;
  const mi = Math.floor(rem / 60);
  const sec = rem - mi * 60;
  return { date: utcDayToIso(dayNum), minutes: h * 60 + mi + sec / 60, utc: utcFlag };
}

// Convert a UTC stamp to user's local wall clock.
function toLocal(st, tz = USER_TZ, forceUtc = false) {
  if (!st || (!st.utc && !forceUtc)) return st;
  const ms = dateToUtcMs(st.date) + (st.minutes || 0) * 60000;
  const off = tzOffsetMinutes(tz, ms);
  return shiftStamp(st, off, false);
}

// Fast helper returning only the local YYYY-MM-DD date string for a stamp (zero result object allocations).
function toLocalDate(st, tz = USER_TZ, forceUtc = false) {
  if (!st) return null;
  if (!st.utc && !forceUtc) return st.date;
  const ms = dateToUtcMs(st.date) + (st.minutes || 0) * 60000;
  const off = tzOffsetMinutes(tz, ms);
  const t = Math.trunc(ms + off * 60000);
  return utcDayToIso(Math.floor(t / 86400000));
}

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = typeof v === 'string' ? v : String(v);
  const n = s.indexOf(',') === -1 ? parseFloat(s) : parseFloat(s.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

function mean(arr) { const a = arr.filter((x) => x != null && Number.isFinite(x)); return a.length ? a.reduce((s, x) => s + x, 0) / a.length : null; }
function sd(arr) { const a = arr.filter((x) => x != null && Number.isFinite(x)); if (a.length < 2) return null; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); }
function round(v, d = 0) {
  if (v == null) return null;
  if (d === 0) return Math.round(v);
  if (d === 1) return Math.round(v * 10) / 10;
  if (d === 2) return Math.round(v * 100) / 100;
  const f = 10 ** d;
  return Math.round(v * f) / f;
}

module.exports = { USER_TZ, TWO_DIGITS, pad, tzOffsetMinutes, dateToEpochDay, epochDayToDate, dateToUtcMs, utcDayToIso, todayLocal, addDays, dateRange, parseStamp, shiftStamp, toLocal, toLocalDate, num, mean, sd, round };
