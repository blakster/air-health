'use strict';
// Regression tests for P0/P1 integrity, privacy isolation, and scoring invariants.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const analytics = require('../lib/analytics');

function isoDate(startIso, offsetDays) {
  const t = Date.parse(`${startIso}T00:00:00Z`) + offsetDays * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

function makeDay(date, overrides = {}) {
  return {
    date,
    steps: 9000,
    resting_hr: 60,
    hrv: 46,
    sleep_minutes: 450,
    sleep_efficiency: 90,
    sleep_deep: 85,
    sleep_light: 265,
    sleep_rem: 100,
    sleep_wake: 40,
    bedtime: `${date}T23:00`,
    waketime: `${date}T07:00`,
    ...overrides,
  };
}

// 1) Historical recovery must NEVER change when future nights are appended (prior-only sleep need).
{
  const days = {};
  for (let i = 0; i < 20; i++) {
    const d = isoDate('2026-01-01', i);
    days[d] = makeDay(d, {
      sleep_minutes: i === 15 ? 430 : 440 + (i % 3) * 10,
      hrv: 44 + (i % 5),
      resting_hr: 59 + (i % 3),
    });
  }
  const before = analytics.build({ isSample: false, days, sleep: [], tags: {} }, { stepGoal: 10000, sleepGoalMinutes: 450 });
  const targetDate = isoDate('2026-01-01', 15);
  const beforeRow = before.rows.find((r) => r.date === targetDate);
  assert.ok(beforeRow.recovery != null, 'expected estimated recovery on day 15');

  const extendedDays = { ...days };
  for (let i = 20; i < 28; i++) {
    const d = isoDate('2026-01-01', i);
    extendedDays[d] = makeDay(d, { sleep_minutes: 565, hrv: 65, resting_hr: 52 });
  }
  const after = analytics.build({ isSample: false, days: extendedDays, sleep: [], tags: {} }, { stepGoal: 10000, sleepGoalMinutes: 450 });
  const afterRow = after.rows.find((r) => r.date === targetDate);

  assert.equal(afterRow.sleep_need, beforeRow.sleep_need, 'historical sleep_need leaked future nights');
  assert.equal(afterRow.sleep_perf, beforeRow.sleep_perf, 'historical sleep_perf leaked future nights');
  assert.equal(afterRow.recovery, beforeRow.recovery, 'historical recovery changed when future nights were added');
}

// 2) Sleep debt strictly enforces the 14-night rolling cutoff.
{
  const days = {};
  for (let i = 0; i < 25; i++) {
    const d = isoDate('2026-02-01', i);
    // Severe deprivation in days 0..9, full surplus sleep in days 10..24.
    days[d] = makeDay(d, { sleep_minutes: i < 10 ? 220 : 480 });
  }
  const res = analytics.build({ isSample: false, days, sleep: [], tags: {} }, { stepGoal: 10000, sleepGoalMinutes: 450 });
  const lastRow = res.rows[res.rows.length - 1];
  assert.equal(lastRow.sleep_debt, 0, 'sleep deficit older than 14 nights must not linger in 14-night sleep debt');
}

// 3) Missing habit logs are unknown (excluded), NOT negative ("no") observations.
{
  const days = {};
  const tagsYesOnly = {};
  for (let i = 0; i < 24; i++) {
    const d = isoDate('2026-03-01', i);
    days[d] = makeDay(d, { readiness: i >= 1 && i <= 5 ? 55 : 85 });
    if (i < 5) tagsYesOnly[d] = { sick: false, habits: { caffeine_late: true } };
  }
  const resYesOnly = analytics.build({ isSample: false, days, sleep: [], tags: tagsYesOnly }, { stepGoal: 10000, sleepGoalMinutes: 450 });
  assert.equal(resYesOnly.impacts.find((x) => x.id === 'caffeine_late'), undefined, 'unlogged days must not count as negative habit days');

  // Legacy array format must also treat absent days as unknown.
  const tagsLegacy = {};
  for (let i = 0; i < 5; i++) tagsLegacy[isoDate('2026-03-01', i)] = { sick: false, habits: ['caffeine_late'] };
  const resLegacy = analytics.build({ isSample: false, days, sleep: [], tags: tagsLegacy }, { stepGoal: 10000, sleepGoalMinutes: 450 });
  assert.equal(resLegacy.impacts.find((x) => x.id === 'caffeine_late'), undefined, 'legacy habit arrays must not treat unlogged days as no');

  // Explicit yes + explicit no produces a valid impact estimate.
  const tagsBoth = { ...tagsYesOnly };
  for (let i = 10; i < 15; i++) tagsBoth[isoDate('2026-03-01', i)] = { sick: false, habits: { caffeine_late: false } };
  const resBoth = analytics.build({ isSample: false, days, sleep: [], tags: tagsBoth }, { stepGoal: 10000, sleepGoalMinutes: 450 });
  const caff = resBoth.impacts.find((x) => x.id === 'caffeine_late');
  assert.ok(caff, 'explicit yes and no days should produce a habit impact');
  assert.equal(caff.yesN, 5);
  assert.equal(caff.noN, 5);
  assert.ok(caff.delta < -10, `expected strong negative delta, got ${caff.delta}`);
}

// 4) Corrupt store.json must NOT silently reset to blank or overwrite original on read failure.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'airhealth-corrupt-'));
  try {
    const storeFile = path.join(tmp, 'store.json');
    fs.writeFileSync(storeFile, '{"version":1,"real":BROKEN_JSON', { mode: 0o600 });
    const out = execFileSync(process.execPath, ['-e', `
      const store = require('./lib/store');
      try {
        store.load();
        process.exit(2);
      } catch (e) {
        if (e.code !== 'STORE_CORRUPT' || !e.backup) process.exit(3);
        console.log(e.backup);
      }
    `], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: tmp }, encoding: 'utf8' }).trim();
    assert.ok(fs.existsSync(out), 'corrupt backup file must exist');
    assert.equal(fs.readFileSync(storeFile, 'utf8'), '{"version":1,"real":BROKEN_JSON', 'original corrupt store.json must remain untouched');
    assert.equal(fs.statSync(out).mode & 0o777, 0o600, 'backup file must be mode 0600');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// 5) Sample mode isolation + complete clearReal() erasure of tags and account binding.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'airhealth-iso-'));
  try {
    execFileSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict');
      const store = require('./lib/store');
      store.mergeReal({ days: { '2026-04-01': { date: '2026-04-01', steps: 8000 } }, sleep: [] }, { source: 'test' });
      store.setAccount({ provider: 'google', sub: 'sub-real-1', email: 'real@example.com' });
      store.setDayTag('2026-04-01', { sick: true, habits: { alcohol: true } });
      assert.equal(store.active().isSample, false);
      assert.equal(store.active().tags['2026-04-01'].sick, true);

      // Switching to sample mode must never expose real tags.
      store.setActive('sample');
      assert.equal(store.active().isSample, true);
      assert.deepEqual(store.active().tags, {});

      // Clear real wipes real data, real tags, and account binding.
      store.clearReal();
      assert.equal(store.getAccount(), null);
      assert.deepEqual(store.load().tags, {});
      assert.deepEqual(store.load().real.days, {});
    `], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: tmp }, stdio: 'inherit' });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log('OK: prior-only recovery, 14-night debt cutoff, tri-state habits, corrupt-store preservation & sample isolation');
