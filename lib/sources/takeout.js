'use strict';
// File-upload source: Google Takeout (Fitbit / Google Health) zip(s), loose JSON/CSV files, or a whole folder.
const fs = require('fs');
const { performance } = require('perf_hooks');
const yauzl = require('yauzl');
const { Accumulator, handleFile: parseFile, RELEVANT, shouldRead } = require('../parser');

// Structure-only manifest of each import (file names, headers/keys, row counts, date span; no values),
// so a misread export can be diagnosed after the upload's temp files are gone.
// Computed without re-decoding or re-parsing entire files:
//   - JSON: captured directly from the already-parsed object via parseFile's onParsed hook
//   - CSV: scanned directly on raw Buffer bytes via native indexOf(0x0A) without allocating line arrays
function shapeOfJsonData(j) {
  if (Array.isArray(j)) {
    const o = j.find((x) => x && typeof x === 'object') || {};
    return {
      array: j.length,
      keys: Object.keys(o).slice(0, 30),
      valueKeys: o.value && typeof o.value === 'object' ? Object.keys(o.value).slice(0, 20) : undefined,
      first: String(j[0]?.dateTime || j[0]?.startTime || '').slice(0, 25),
      last: String(j[j.length - 1]?.dateTime || j[j.length - 1]?.startTime || '').slice(0, 25),
    };
  }
  return { keys: Object.keys(j || {}).slice(0, 30) };
}

function isBlankSlice(buf, start, end) {
  for (let i = start; i < end; i++) {
    const b = buf[i];
    if (b > 32) return false;
  }
  return true;
}

function firstColSlice(buf, start, end) {
  let comma = buf.indexOf(44, start);
  if (comma === -1 || comma > end) comma = end;
  if (comma <= start) return '';
  // Cap decode to 100 bytes (covers up to 25 UTF-8 chars easily)
  const cap = comma - start > 100 ? start + 100 : comma;
  return buf.toString('utf8', start, cap).slice(0, 25);
}

function shapeOfCsvBuf(buf) {
  const len = buf.length;
  let pos = 0;
  let headers = '';
  let hasHeader = false;
  let rows = 0;
  let first = '';
  let lastStart = -1, lastEnd = -1;

  while (pos < len) {
    let nl = buf.indexOf(10, pos);
    if (nl === -1) nl = len;
    const lineEnd = nl > pos && buf[nl - 1] === 13 ? nl - 1 : nl;
    if (!isBlankSlice(buf, pos, lineEnd)) {
      if (!hasHeader) {
        hasHeader = true;
        const cap = lineEnd - pos > 1600 ? pos + 1600 : lineEnd;
        headers = buf.toString('utf8', pos, cap).slice(0, 400);
      } else {
        rows++;
        if (!first) {
          const fc = firstColSlice(buf, pos, lineEnd);
          if (fc) first = fc;
        }
        // Track last non-empty line with a non-empty first column (fast check: first byte isn't ',')
        if (buf[pos] !== 44) { lastStart = pos; lastEnd = lineEnd; }
      }
    }
    pos = nl + 1;
  }
  const last = lastStart >= 0 ? firstColSlice(buf, lastStart, lastEnd) : '';
  return { headers, rows, first, last };
}

function shapeOfFallback(name, buf) {
  try {
    if (/\.csv$/i.test(name)) return shapeOfCsvBuf(buf);
    if (buf.length <= 262144) return shapeOfJsonData(JSON.parse(buf.toString('utf8')));
    // Large unparsed/skipped JSON: avoid full JSON.parse, inspect head bytes cheaply
    const head = buf.toString('utf8', 0, Math.min(buf.length, 4096)).trimStart();
    return head.startsWith('[') ? { array: -1 } : { keys: [] };
  } catch (e) { return { error: e.message.slice(0, 80) }; }
}

function handleFile(acc, name, buf, manifest) {
  if (!manifest) {
    parseFile(acc, name, buf);
    return;
  }
  const before = { ...acc.report.byType };
  const skippedBefore = acc.report.skipped.length;
  let parsedShape = null;
  const needShape = manifest.length < 5000;
  parseFile(acc, name, buf, needShape ? (data) => { parsedShape = shapeOfJsonData(data); } : null);
  const kind = Object.keys(acc.report.byType).find((k) => acc.report.byType[k] !== before[k]) || (acc.report.skipped.length > skippedBefore ? 'skipped' : 'unknown');
  if (needShape) {
    const shape = parsedShape || shapeOfFallback(name, buf);
    manifest.push({ file: name.replace(/^.*?Takeout\//, 'Takeout/'), bytes: buf.length, kind, ...shape });
  }
}

const MAX_ENTRY = 300 * 1024 * 1024; // skip absurdly large single entries
const YIELD_BUDGET_MS = 8;

function yieldLoop() { return new Promise((resolve) => setImmediate(resolve)); }

function readZip(acc, zipPath, prefix, manifest) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true }, (err, zip) => {
      if (err) return reject(err);
      zip.on('error', reject);
      zip.on('end', resolve);
      zip.on('entry', (entry) => {
        const name = prefix + entry.fileName;
        if (/\/$/.test(entry.fileName) || !shouldRead(name) || entry.uncompressedSize > MAX_ENTRY) {
          if (!/\/$/.test(entry.fileName)) { acc.report.filesSeen++; acc.report.skipped.push(name); }
          return zip.readEntry();
        }
        zip.openReadStream(entry, (e2, stream) => {
          if (e2) { acc.report.warnings.push(`${name}: ${e2.message}`); return zip.readEntry(); }
          const chunks = [];
          stream.on('data', (c) => chunks.push(c));
          stream.on('error', (e3) => { acc.report.warnings.push(`${name}: ${e3.message}`); zip.readEntry(); });
          stream.on('end', () => { handleFile(acc, name, Buffer.concat(chunks), manifest); setImmediate(() => zip.readEntry()); });
        });
      });
      zip.readEntry();
    });
  });
}

/** files: [{ relPath, path }] (multer temp files). */
async function importFiles(files, opts = {}) {
  const acc = new Accumulator(opts);
  const manifest = opts.manifest === false ? null : [];
  let lastYield = performance.now();
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const rel = (f.relPath || f.originalname || 'file').replace(/\\/g, '/');
    if (/\.zip$/i.test(rel)) {
      try { await readZip(acc, f.path, rel.replace(/\.zip$/i, '') + '/', manifest); } catch (e) { acc.report.warnings.push(`${rel}: not a readable zip (${e.message})`); }
      lastYield = performance.now();
    } else if (RELEVANT.test(rel)) {
      const buf = await fs.promises.readFile(f.path);
      handleFile(acc, rel, buf, manifest);
      if (performance.now() - lastYield >= YIELD_BUDGET_MS) {
        await yieldLoop();
        lastYield = performance.now();
      }
    } else {
      acc.report.filesSeen++;
      acc.report.skipped.push(rel);
      if ((i & 63) === 63 && performance.now() - lastYield >= YIELD_BUDGET_MS) {
        await yieldLoop();
        lastYield = performance.now();
      }
    }
  }
  const out = acc.finish();
  if (manifest) out.manifest = manifest;
  out.report.skippedCount = out.report.skipped.length;
  out.report.skipped = out.report.skipped.slice(0, 25);
  return out;
}

module.exports = {
  id: 'takeout-upload', label: 'Google Health / Fitbit export upload', kind: 'file',
  status: () => ({ available: true, configured: true, note: 'Upload the Takeout .zip (or the extracted folder / individual JSON+CSV files).' }),
  importFiles,
};
