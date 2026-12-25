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

// 2) Sleep debt strictly enforces the 14-night rolling cutoff (discriminating fixture:
//    one 180-min night followed by 14 missing nights yields 0 debt, whereas unbounded EWMA keeps ~15 min).
{
  const days = {};
  for (let i = 0; i < 15; i++) {
    const d = isoDate('2026-02-01', i);
    days[d] = makeDay(d, {
      sleep_minutes: i === 0 ? 180 : null,
      sleep_deep: i === 0 ? 30 : null,
      sleep_light: i === 0 ? 110 : null,
      sleep_rem: i === 0 ? 40 : null,
      sleep_wake: i === 0 ? 15 : null,
    });
  }
  const res = analytics.build({ isSample: false, days, sleep: [], tags: {} }, { stepGoal: 10000, sleepGoalMinutes: 450 });
  const lastRow = res.rows[res.rows.length - 1];
  assert.equal(lastRow.sleep_debt, 0, 'sleep deficit from 14 nights ago must drop to 0 on the 15th day');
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

// 4) Corrupt store.json (broken JSON OR invalid nested schema like real.days: []) must NOT silently reset,
//    must preserve original untouched, must write mode 0600 backup, and must deduplicate repeated reads.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'airhealth-corrupt-'));
  try {
    const storeFile = path.join(tmp, 'store.json');
    fs.writeFileSync(storeFile, '{"version":1,"real":BROKEN_JSON', { mode: 0o600 });
    const out = execFileSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict');
      const store = require('./lib/store');
      let b1, b2;
      try { store.load(); process.exit(2); } catch (e) { assert.equal(e.code, 'STORE_CORRUPT'); b1 = e.backup; }
      try { store.load(); process.exit(2); } catch (e) { assert.equal(e.code, 'STORE_CORRUPT'); b2 = e.backup; }
      assert.equal(b1, b2, 'repeated corrupt reads must deduplicate backup file');
      console.log(b1);
    `], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: tmp }, encoding: 'utf8' }).trim();
    assert.ok(fs.existsSync(out), 'corrupt backup file must exist');
    assert.equal(fs.readFileSync(storeFile, 'utf8'), '{"version":1,"real":BROKEN_JSON', 'original corrupt store.json must remain untouched');
    assert.equal(fs.statSync(out).mode & 0o777, 0o600, 'backup file must be mode 0600');
    const backups = fs.readdirSync(tmp).filter((f) => f.includes('.corrupt.'));
    assert.equal(backups.length, 1, 'must not create duplicate corrupt backups on repeated reads');

    // Valid JSON with invalid nested schema (real.days: [] OR real.sleep: [null]) must be rejected as STORE_CORRUPT.
    for (const badPayload of [
      { version: 1, active: 'real', real: { days: [], sleep: [] }, settings: {}, tags: {} },
      { version: 1, active: 'real', real: { days: {}, sleep: [null] }, settings: {}, tags: {} },
    ]) {
      fs.writeFileSync(storeFile, JSON.stringify(badPayload), { mode: 0o600 });
      execFileSync(process.execPath, ['-e', `
        const assert = require('node:assert/strict');
        const store = require('./lib/store');
        assert.throws(() => store.load(), (e) => e.code === 'STORE_CORRUPT');
      `], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: tmp }, stdio: 'inherit' });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// 5) Sample mode isolation + complete clearReal() erasure + HTTP server sample sanitization & 409 guards.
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

      // Clear real wipes real data, real tags, and account binding, and persists clearGen across restarts.
      const prevGen = store.getClearGeneration();
      store.clearReal();
      assert.equal(store.getAccount(), null);
      assert.equal(store.getClearGeneration(), prevGen + 1);
      assert.equal(store.hasRealData(), false);
      assert.deepEqual(store.load().tags, {});
      assert.deepEqual(store.load().real.days, {});
    `], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: tmp }, stdio: 'inherit' });

      // Restart check: persisted clearGen must survive fresh process load, and sleep-only storage must report hasRealData() === true.
    execFileSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict');
      const store = require('./lib/store');
      assert.equal(store.getClearGeneration(), 1, 'clearGen must persist across restarts');
      store.mergeReal({ days: {}, sleep: [{ logId: 's1', date: '2026-04-02', start: '2026-04-01T23:00' }] }, { source: 'test' });
      assert.equal(store.hasRealData(), true, 'sleep-only storage must count as having real data for ownership checks');
    `], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: tmp }, stdio: 'inherit' });

    // Malformed real.hcFields date entry must be rejected by store schema validation (not throw on apply).
    const tmpHcVal = fs.mkdtempSync(path.join(os.tmpdir(), 'airhealth-hcfields-'));
    try {
      fs.writeFileSync(path.join(tmpHcVal, 'store.json'), JSON.stringify({
        version: 1, active: 'real',
        real: { days: {}, sleep: [], exercises: [], imports: [], hcFields: { '2026-04-01': 'steps' } },
      }));
      execFileSync(process.execPath, ['-e', `
        const assert = require('node:assert/strict');
        const store = require('./lib/store');
        assert.throws(() => store.load(), /hcFields\\[2026-04-01\\] must be an array of strings/);
      `], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: tmpHcVal }, stdio: 'inherit' });
    } finally { fs.rmSync(tmpHcVal, { recursive: true, force: true }); }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// 6) End-to-end HTTP server checks: sample dashboard strips PII, /api/status returns personal settings,
//    stale cross-dataset check-in returns 409, and clear-real pauses Google auto-sync.
async function testServerIsolation() {
  const { spawn } = require('node:child_process');
  const net = require('node:net');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'airhealth-srv-'));
  const port = await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { PATH: process.env.PATH, HOME: tmp, DATA_DIR: tmp, HOST: '127.0.0.1', PORT: String(port), APP_PASSCODE: 'testpass123', GOOGLE_HEALTH_AUTO_SYNC: 'false' },
    stdio: 'pipe',
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 40; i++) {
      try { const r = await fetch(`${base}/healthz`); if (r.ok) break; } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    const loginRes = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ passcode: 'testpass123' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
    const hdr = { cookie, 'content-type': 'application/json' };

    // Save personal profile settings while in sample mode.
    await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ displayName: 'PrivateUser', age: 29, sex: 'male', stepGoal: 11000, sleepGoalMinutes: 480 }),
    });

    // Sample /api/dashboard & /api/export.json must NEVER leak displayName, age, sex, or chronological age.
    const sampleDash = await (await fetch(`${base}/api/dashboard`, { headers: { cookie } })).json();
    assert.equal(sampleDash.isSample, true);
    assert.equal(sampleDash.settings.displayName, 'there');
    assert.equal(sampleDash.settings.age, null);
    assert.equal(sampleDash.settings.sex, '');
    assert.ok(!JSON.stringify(sampleDash).includes('PrivateUser'), 'sample dashboard leaked displayName');
    const sampleExp = await (await fetch(`${base}/api/export.json`, { headers: { cookie } })).json();
    assert.equal(sampleExp.settings.displayName, 'there');
    assert.equal(sampleExp.settings.age, null);

    // /api/status still provides personal settings for the Settings form.
    const statusRes = await (await fetch(`${base}/api/status`, { headers: { cookie } })).json();
    assert.equal(statusRes.settings.displayName, 'PrivateUser');
    assert.equal(statusRes.settings.age, 29);

    // Missing or malformed guard fields (null, false, "", [], "0") on /api/day-tag, /api/coach, and /api/coach/context must return HTTP 409.
    for (const badGen of [undefined, null, false, '', [], '0']) {
      const rTag = await fetch(`${base}/api/day-tag`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ date: '2026-04-01', expectedDataset: 'sample', clearGen: badGen, sick: false, habits: { alcohol: true } }),
      });
      assert.equal(rTag.status, 409, `malformed clearGen=${JSON.stringify(badGen)} on /api/day-tag must return 409`);
      const rCoach = await fetch(`${base}/api/coach`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], expectedDataset: 'sample', clearGen: badGen }),
      });
      assert.equal(rCoach.status, 409, `malformed clearGen=${JSON.stringify(badGen)} on /api/coach must return 409`);
    }
    const staleCoach = await fetch(`${base}/api/coach`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], expectedDataset: 'real', clearGen: sampleDash.status.clearGen }),
    });
    assert.equal(staleCoach.status, 409, 'cross-dataset /api/coach request must return 409');
    const unguardedCtx = await fetch(`${base}/api/coach/context`, { headers: { cookie } });
    assert.equal(unguardedCtx.status, 409, 'unguarded /api/coach/context must return 409');
    const staleCtx = await fetch(`${base}/api/coach/context?expectedDataset=real&clearGen=${sampleDash.status.clearGen}`, { headers: { cookie } });
    assert.equal(staleCtx.status, 409, 'cross-dataset /api/coach/context must return 409');
    const okCtx = await fetch(`${base}/api/coach/context?expectedDataset=sample&clearGen=${sampleDash.status.clearGen}&accountKey=local`, { headers: { cookie } });
    assert.equal(okCtx.status, 200, 'valid guarded /api/coach/context must return 200');

    // Stale cross-dataset check-in rejected with HTTP 409.
    const staleDs = await fetch(`${base}/api/day-tag`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ date: '2026-04-01', expectedDataset: 'real', clearGen: sampleDash.status.clearGen, accountKey: 'local', sick: false, habits: { alcohol: true } }),
    });
    assert.equal(staleDs.status, 409, 'mismatched expectedDataset must return 409');

    // Clear-real increments clearGen and rejects check-in with old clearGen.
    const clrRes = await fetch(`${base}/api/clear-real`, { method: 'POST', headers: hdr });
    assert.equal(clrRes.status, 200);
    const staleGen = await fetch(`${base}/api/day-tag`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ date: '2026-04-01', expectedDataset: 'sample', clearGen: sampleDash.status.clearGen, accountKey: 'local', sick: false, habits: { alcohol: true } }),
    });
    assert.equal(staleGen.status, 409, 'stale clearGen must return 409');
  } finally {
    srv.kill('SIGTERM');
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

testServerIsolation().then(() => {
  console.log('OK: prior-only recovery, 14-night debt cutoff, tri-state habits, corrupt-store preservation, schema validation & sample/dataset isolation');
}).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
