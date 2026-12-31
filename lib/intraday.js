'use strict';
/**
 * Per-day intraday heart rate, kept out of store.json: data/intraday/<YYYY-MM-DD>.json (dir 0700, files 0600).
 * Shape: { date, tz, source, step: 60, samples, avg[1440], min[1440], max[1440], zones: [{type,min,max}]|null }
 * Index i = minute of the local (IST) day; null = no samples that minute (band not worn).
 */
const fs = require('fs'); const path = require('path');
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.json$/;
const INDEX_NAME = '.index.json';
const KNOWN_KEYS = new Set(['date', 'tz', 'source', 'step', 'samples', 'avg', 'min', 'max', 'zones']);

// Per-directory cache: resolvedPath -> { dirSig, dates, dateSet, index, indexSig }
const dirCache = new Map();
const _f64 = new Float64Array(1);
const _u32 = new Uint32Array(_f64.buffer);

function dir(dataDir) { return path.join(dataDir, 'intraday'); }
function cmpStr(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
function statSig(p) {
  try {
    const st = fs.statSync(p);
    return `${st.dev}:${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

function wornMinutes(day) {
  if (!day || !Array.isArray(day.avg)) return 0;
  let n = 0;
  const avg = day.avg;
  for (let i = 0; i < avg.length; i++) if (avg[i] != null && Number.isFinite(avg[i])) n++;
  return n;
}

function mixStr(h, s) {
  let h1 = h[0], h2 = h[1], h3 = h[2];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    h3 = Math.imul(h3 ^ (c ^ (i << 1)), 0xc2b2ae35);
  }
  h[0] = h1; h[1] = h2; h[2] = h3;
}

function mixArray(h, arr) {
  if (arr === undefined) { mixStr(h, '|U'); return; }
  if (!Array.isArray(arr)) { mixStr(h, `|J${JSON.stringify(arr)}`); return; }
  const len = arr.length;
  h[2] = Math.imul(h[2] ^ len, 0xc2b2ae35);
  for (let i = 0; i < len; i++) {
    const v = arr[i];
    if (v == null || !Number.isFinite(v)) {
      h[0] = Math.imul(h[0] ^ 0x55555555, 0x01000193);
    } else {
      const iv = v | 0;
      if (iv === v) {
        h[0] = Math.imul(h[0] ^ (iv + i), 0x01000193);
        h[2] = Math.imul(h[2] ^ (iv ^ (i << 1)), 0xc2b2ae35);
      } else {
        _f64[0] = v;
        h[0] = Math.imul(h[0] ^ (_u32[0] + i), 0x01000193);
        h[1] = Math.imul(h[1] ^ _u32[1], 0x85ebca6b);
      }
    }
  }
}

/** Single-pass 96-bit content fingerprint + worn-minute count without JSON.stringify overhead. */
function fingerprintDay(day) {
  const h = [0x811c9dc5 | 0, 0x9e3779b9 | 0, 0x85ebca6b | 0];
  const avg = day.avg;
  const mn = day.min;
  const mx = day.max;
  const len = Array.isArray(avg) ? avg.length : 0;
  const sameLen = Array.isArray(mn) && mn.length === len && Array.isArray(mx) && mx.length === len;

  mixStr(h, `${day.date === undefined ? '\x00' : day.date}|${day.tz === undefined ? '\x00' : day.tz}|${day.source === undefined ? '\x00' : day.source}|${day.step === undefined ? '\x00' : day.step}|${day.samples === undefined ? '\x00' : day.samples}|${day.zones === undefined ? '\x00' : JSON.stringify(day.zones)}`);

  let worn = 0;
  if (sameLen) {
    let h1 = h[0], h2 = h[1], h3 = h[2];
    h1 = Math.imul(h1 ^ len, 0x01000193);
    for (let i = 0; i < len; i++) {
      const a = avg[i];
      if (a != null && Number.isFinite(a)) {
        worn++;
        const a10 = a * 10;
        const a10i = a10 | 0;
        if (a10i === a10) {
          h1 = Math.imul(h1 ^ (a10i + i), 0x01000193);
        } else {
          _f64[0] = a;
          h1 = Math.imul(h1 ^ (_u32[0] + i), 0x01000193);
          h2 = Math.imul(h2 ^ _u32[1], 0x85ebca6b);
        }
      } else {
        h1 = Math.imul(h1 ^ 0x55555555, 0x01000193);
      }
      const b = mn[i];
      if (b != null && Number.isFinite(b)) {
        const bi = b | 0;
        if (bi === b) {
          h2 = Math.imul(h2 ^ (bi + i), 0x85ebca6b);
        } else {
          _f64[0] = b;
          h2 = Math.imul(h2 ^ (_u32[0] + i), 0x85ebca6b);
          h3 = Math.imul(h3 ^ _u32[1], 0xc2b2ae35);
        }
      } else {
        h2 = Math.imul(h2 ^ 0x33333333, 0x85ebca6b);
      }
      const c = mx[i];
      if (c != null && Number.isFinite(c)) {
        const ci = c | 0;
        if (ci === c) {
          h3 = Math.imul(h3 ^ (ci + i), 0xc2b2ae35);
        } else {
          _f64[0] = c;
          h3 = Math.imul(h3 ^ (_u32[0] + i), 0xc2b2ae35);
          h1 = Math.imul(h1 ^ _u32[1], 0x01000193);
        }
      } else {
        h3 = Math.imul(h3 ^ 0x66666666, 0xc2b2ae35);
      }
    }
    h[0] = h1; h[1] = h2; h[2] = h3;
  } else {
    worn = wornMinutes(day);
    mixArray(h, avg);
    mixArray(h, mn);
    mixArray(h, mx);
  }

  // Hash any extra non-standard keys to prevent false skips on custom shapes.
  let extra = null;
  for (const k in day) {
    if (Object.prototype.hasOwnProperty.call(day, k) && !KNOWN_KEYS.has(k) && day[k] !== undefined) {
      if (!extra) extra = [];
      extra.push(k);
    }
  }
  if (extra) {
    extra.sort(cmpStr);
    for (let i = 0; i < extra.length; i++) {
      const k = extra[i];
      mixStr(h, `|E${k}=${JSON.stringify(day[k])}`);
    }
  }

  return {
    worn,
    hash: `${(h[0] >>> 0).toString(36)}:${(h[1] >>> 0).toString(36)}:${(h[2] >>> 0).toString(36)}`,
  };
}

function loadIndex(d, entry) {
  const idxFile = path.join(d, INDEX_NAME);
  const sig = statSig(idxFile);
  if (!sig) {
    entry.index = {};
    entry.indexSig = null;
    return entry.index;
  }
  if (entry.index && entry.indexSig === sig) return entry.index;
  try {
    const parsed = JSON.parse(fs.readFileSync(idxFile, 'utf8'));
    if (parsed && parsed.v === 1 && parsed.entries && typeof parsed.entries === 'object') {
      entry.index = parsed.entries;
      entry.indexSig = sig;
      return entry.index;
    }
  } catch {}
  entry.index = {};
  entry.indexSig = sig;
  return entry.index;
}

function saveIndex(d, entry) {
  const idxFile = path.join(d, INDEX_NAME);
  const tmp = `${idxFile}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, entries: entry.index }), { mode: 0o600 });
    fs.renameSync(tmp, idxFile);
    entry.indexSig = statSig(idxFile);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

function scanDirDates(d) {
  const names = fs.readdirSync(d);
  const dates = [];
  for (let i = 0; i < names.length; i++) {
    const f = names[i];
    if (DAY_FILE.test(f)) dates.push(f.slice(0, 10));
  }
  dates.sort(cmpStr);
  return dates;
}

function getDirEntry(d) {
  const key = path.resolve(d);
  const sig = statSig(d);
  if (!sig) {
    dirCache.delete(key);
    return null;
  }
  let entry = dirCache.get(key);
  if (entry && entry.dirSig === sig && entry.dates) return entry;
  const dates = scanDirDates(d);
  const dateSet = new Set(dates);
  if (!entry) {
    entry = { dirSig: sig, dates, dateSet, index: null, indexSig: null };
    dirCache.set(key, entry);
  } else {
    entry.dirSig = sig;
    entry.dates = dates;
    entry.dateSet = dateSet;
  }
  return entry;
}

function writeAtomic(filePath, raw) {
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, raw, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function writeNew(filePath, raw) {
  try {
    fs.writeFileSync(filePath, raw, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err && err.code === 'EEXIST') writeAtomic(filePath, raw);
    else throw err;
  }
}

function save(dataDir, map, opts = {}) {
  const d = dir(dataDir);
  let st = null;
  try { st = fs.statSync(d); } catch {}
  if (!st) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    fs.chmodSync(d, 0o700);
  } else if ((st.mode & 0o777) !== 0o700) {
    fs.chmodSync(d, 0o700);
  }

  const entry = getDirEntry(d);
  const dateSet = entry.dateSet;
  const index = loadIndex(d, entry);
  let n = 0;
  let datesDirty = false;
  let indexDirty = false;

  for (const [date, incoming] of Object.entries(map || {})) {
    if (!DATE.test(date) || !incoming || !Array.isArray(incoming.avg)) continue;
    const f = path.join(d, `${date}.json`);
    const existsOnDisk = dateSet.has(date);

    // Fast path A: brand-new day (skip ENOENT readFileSync + JSON.parse + unnecessary tmp+rename)
    if (!existsOnDisk) {
      const fp = fingerprintDay(incoming);
      const nextRaw = JSON.stringify(incoming);
      writeNew(f, nextRaw);
      index[date] = { s: statSig(f), w: fp.worn, src: incoming.source || '', z: incoming.zones ? 1 : 0, h: fp.hash };
      dateSet.add(date);
      datesDirty = true;
      indexDirty = true;
      n++;
      continue;
    }

    // Fast path B: existing day with verified on-disk metadata index
    const idx = index[date];
    const curSig = idx ? statSig(f) : null;
    if (idx && curSig && curSig === idx.s) {
      if (!opts.force && idx.src && incoming.source && idx.src !== incoming.source) {
        const newWorn = wornMinutes(incoming);
        if (newWorn === 0 && idx.w > 0) continue;
        if (idx.w > newWorn && !(incoming.zones && !idx.z)) continue;
      }
      if (opts.force || incoming.zones || !idx.z) {
        const fp = fingerprintDay(incoming);
        if (!opts.force && fp.worn === 0 && idx.w > 0) continue;
        if (fp.hash === idx.h) continue;
      }
    }

    // Slow path: read & merge existing day from disk
    const day = { ...incoming };
    let prevRaw = null;
    let existing = null;
    try { prevRaw = fs.readFileSync(f, 'utf8'); existing = JSON.parse(prevRaw); } catch {}
    if (existing && Array.isArray(existing.avg) && !opts.force) {
      const oldWorn = wornMinutes(existing);
      const newWorn = wornMinutes(day);
      if (newWorn === 0 && oldWorn > 0) {
        const efp = fingerprintDay(existing);
        index[date] = { s: statSig(f), w: oldWorn, src: existing.source || '', z: existing.zones ? 1 : 0, h: efp.hash };
        indexDirty = true;
        continue;
      }
      if (existing.zones && !day.zones) day.zones = existing.zones;
      // Preserve richer coverage from another source (never replace a fuller day with fewer worn minutes)
      if (oldWorn > newWorn && existing.source && day.source && existing.source !== day.source) {
        if (day.zones && !existing.zones) {
          const mergedExisting = { ...existing, zones: day.zones };
          const mj = JSON.stringify(mergedExisting);
          if (mj !== prevRaw) {
            writeAtomic(f, mj);
            const mfp = fingerprintDay(mergedExisting);
            index[date] = { s: statSig(f), w: mfp.worn, src: mergedExisting.source || '', z: mergedExisting.zones ? 1 : 0, h: mfp.hash };
            indexDirty = true;
            n++;
            continue;
          }
        }
        const efp = fingerprintDay(existing);
        index[date] = { s: statSig(f), w: oldWorn, src: existing.source || '', z: existing.zones ? 1 : 0, h: efp.hash };
        indexDirty = true;
        continue;
      }
    }
    const nextRaw = JSON.stringify(day);
    if (prevRaw === nextRaw) {
      const fp = fingerprintDay(day);
      index[date] = { s: statSig(f), w: fp.worn, src: day.source || '', z: day.zones ? 1 : 0, h: fp.hash };
      indexDirty = true;
      continue;
    }
    writeAtomic(f, nextRaw);
    const fp = fingerprintDay(day);
    index[date] = { s: statSig(f), w: fp.worn, src: day.source || '', z: day.zones ? 1 : 0, h: fp.hash };
    indexDirty = true;
    n++;
  }

  if (indexDirty) saveIndex(d, entry);
  if (datesDirty) entry.dates = Array.from(dateSet).sort(cmpStr);
  entry.dirSig = statSig(d);
  return n;
}

function list(dataDir) {
  try {
    const entry = getDirEntry(dir(dataDir));
    return entry ? entry.dates.slice() : [];
  } catch {
    return [];
  }
}
function get(dataDir, date) {
  if (!DATE.test(String(date))) return null;
  try { return JSON.parse(fs.readFileSync(path.join(dir(dataDir), `${date}.json`), 'utf8')); } catch { return null; }
}
function clear(dataDir) {
  const d = dir(dataDir);
  fs.rmSync(d, { recursive: true, force: true });
  dirCache.delete(path.resolve(d));
}

/** Deterministic synthetic day for the sample dataset (never written to disk). */
function sampleDay(date, rhr = 60) {
  let seed = [...date].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7); const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const avg = new Array(1440).fill(null), min = new Array(1440).fill(null), max = new Array(1440).fill(null);
  const walk = 7 * 60 + Math.floor(rnd() * 90), run = 18 * 60 + Math.floor(rnd() * 60);
  for (let i = 0; i < 1440; i++) {
    if (i > 13 * 60 + 10 && i < 13 * 60 + 55) continue; // band off (shower) -> gap
    const asleep = i < 6 * 60 + 30 || i > 23 * 60; let v = asleep ? rhr - 4 + Math.sin(i / 40) * 2 : rhr + 18 + Math.sin(i / 25) * 6;
    if (i >= walk && i < walk + 30) v = rhr + 45; if (i >= run && i < run + 35) v = rhr + 85 + Math.sin((i - run) / 5) * 10;
    v += (rnd() - 0.5) * 6; const sp = 2 + rnd() * (asleep ? 3 : 9);
    avg[i] = Math.round(v * 10) / 10; min[i] = Math.round(v - sp); max[i] = Math.round(v + sp);
  }
  const zones = [{ type: 'LIGHT', min: 30, max: 129 }, { type: 'MODERATE', min: 130, max: 151 }, { type: 'VIGOROUS', min: 152, max: 180 }, { type: 'PEAK', min: 181, max: 220 }];
  return { date, tz: 'Asia/Calcutta', source: 'sample', step: 60, samples: avg.filter((x) => x != null).length * 12, avg, min, max, zones, sample: true };
}
function hhmm(m) {
  const x = Math.max(0, Math.min(1439, Math.round(m) | 0));
  return `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`;
}

/** Choose 5–10 min buckets aiming for ~48–96 series points across the worn span. */
function pickSeriesBucket(spanMin) {
  const span = Math.max(1, spanMin | 0);
  for (const b of [5, 10]) if (Math.ceil(span / b) <= 96) return b;
  return Math.max(10, Math.ceil(span / 72));
}

/** Runs of consecutive minutes where avg bpm >= threshold. Caps to keep prompt size down. */
function peakWindows(avg, len, threshold, { maxWindows = 8, minLen = 2 } = {}) {
  const wins = [];
  let start = null, peak = 0;
  const flush = (end) => {
    if (start == null) return;
    const dur = end - start + 1;
    if (dur >= minLen) wins.push({ from: hhmm(start), to: hhmm(end), minutes: dur, peakBpm: Math.round(peak) });
    start = null; peak = 0;
  };
  for (let i = 0; i < len; i++) {
    const v = avg[i];
    if (v != null && Number.isFinite(v) && v >= threshold) {
      if (start == null) { start = i; peak = v; }
      else if (v > peak) peak = v;
    } else flush(i - 1);
  }
  flush(len - 1);
  // Prefer longer / higher-peak windows if we must trim
  if (wins.length > maxWindows) {
    wins.sort((a, b) => (b.minutes - a.minutes) || (b.peakBpm - a.peakBpm));
    const top = wins.slice(0, maxWindows);
    top.sort((a, b) => a.from.localeCompare(b.from));
    return top;
  }
  return wins;
}

/**
 * Compact through-the-day HR summary for the coach prompt (not the raw 1440-minute dump).
 * Dense sparse series (5–10 min buckets, ~48–96 pts) + peak windows for activity-timing guesses.
 * Zone minutes mirror the Today-tab: non-LIGHT zones by 1-minute average; fallback above-100.
 */
function summarizeForCoach(day) {
  if (!day || !Array.isArray(day.avg) || day.avg.length < 1) return null;
  let lo = null, hi = null, loAt = 0, hiAt = 0, sum = 0, n = 0, first = null, last = null, above = 0;
  const zones = (day.zones || []).filter((z) => z && z.type && z.type !== 'LIGHT');
  const inZone = Object.fromEntries(zones.map((z) => [z.type, 0]));
  const len = Math.min(1440, day.avg.length);
  for (let i = 0; i < len; i++) {
    const v = day.avg[i]; if (v == null || !Number.isFinite(v)) continue;
    if (first == null) first = i; last = i;
    sum += v; n++;
    const mn = (day.min && day.min[i] != null) ? day.min[i] : v;
    const mx = (day.max && day.max[i] != null) ? day.max[i] : v;
    if (lo == null || mn < lo) { lo = mn; loAt = i; }
    if (hi == null || mx > hi) { hi = mx; hiAt = i; }
    if (v >= 100) above++;
    for (const z of zones) if (v >= z.min && v <= z.max) inZone[z.type]++;
  }
  if (!n || first == null) return null;

  const span = last - first + 1;
  const bucket = pickSeriesBucket(span);
  const series = [];
  for (let t = first - (first % bucket); t <= last; t += bucket) {
    let s = 0, c = 0;
    const end = Math.min(t + bucket, len);
    for (let i = Math.max(t, 0); i < end; i++) {
      const v = day.avg[i]; if (v == null || !Number.isFinite(v)) continue;
      s += v; c++;
    }
    if (c) series.push({ t: hhmm(t), bpm: Math.round(s / c) });
  }

  const modZ = zones.find((z) => z.type === 'MODERATE');
  const vigZ = zones.find((z) => z.type === 'VIGOROUS');
  const modTh = modZ ? modZ.min : 130;
  const vigTh = vigZ ? vigZ.min : 152;
  const peaksModerate = peakWindows(day.avg, len, modTh, { maxWindows: 8, minLen: 2 });
  const peaksVigorous = peakWindows(day.avg, len, vigTh, { maxWindows: 6, minLen: 2 });

  return {
    date: day.date || null,
    source: day.source || null,
    samples: day.samples != null ? day.samples : n,
    wornMin: n,
    avg: Math.round((sum / n) * 10) / 10,
    min: lo, minAt: hhmm(loAt),
    max: hi, maxAt: hhmm(hiAt),
    wornFrom: hhmm(first),
    wornTo: hhmm(last),
    zones: zones.map((z) => ({ type: z.type, threshold: z.min, minutes: inZone[z.type] || 0 })),
    above100: above,
    bucketMin: bucket,
    series,
    peaksModerate: { threshold: modTh, windows: peaksModerate },
    peaksVigorous: { threshold: vigTh, windows: peaksVigorous },
  };
}

function fmtWindows(list) {
  if (!list || !list.length) return '(none ≥2 min)';
  return list.map((w) => `${w.from}–${w.to} (${w.minutes} min, peak ${w.peakBpm})`).join('; ');
}

/** One short text block for the coach context. */
function formatCoachBlock(s, { label } = {}) {
  if (!s) return '';
  const title = label || `INTRADAY HR (${s.date})`;
  const lines = [];
  lines.push(`\n${title}:`);
  lines.push(`date ${s.date}, source ${s.source || '?'}, raw samples ${s.samples}, worn ${s.wornMin} of 1440 min (${s.wornFrom || '?'}–${s.wornTo || '?'} IST).`);
  lines.push(`avg ${s.avg} bpm; min ${s.min} at ${s.minAt} IST; max ${s.max} at ${s.maxAt} IST.`);
  if (s.zones && s.zones.length) {
    lines.push(`zone minutes (by 1-min avg, excl. Light): ${s.zones.map((z) => `${z.type}≥${z.threshold} → ${z.minutes} min`).join('; ')}.`);
  } else {
    lines.push(`elevated (≥100 bpm): ${s.above100} min.`);
  }
  const seriesStr = (s.series || []).map((p) => `${p.t}=${p.bpm}`).join(', ');
  lines.push(`${s.bucketMin || 10}-min avg bpm series across worn window (IST, ${(s.series || []).length} pts): ${seriesStr || '(none)'}.`);
  if (s.peaksModerate) {
    lines.push(`elevated windows MODERATE≥${s.peaksModerate.threshold}: ${fmtWindows(s.peaksModerate.windows)}.`);
  }
  if (s.peaksVigorous) {
    lines.push(`elevated windows VIGOROUS≥${s.peaksVigorous.threshold}: ${fmtWindows(s.peaksVigorous.windows)}.`);
  }
  lines.push('(Use the series + elevated windows for activity-timing guesses. Sparse only — do not invent finer minute-level detail.)');
  return lines.join('\n');
}

module.exports = { save, list, get, clear, sampleDay, summarizeForCoach, formatCoachBlock, hhmm, pickSeriesBucket, peakWindows };
