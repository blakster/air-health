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
  assert.equal(afterRow.sleep_score ?? null, null, 'raw sleep_score stays unset when Fitbit did not provide one');
  assert.equal(afterRow.sleep_score_val, afterRow.sleep_perf, 'sleep_score_val falls back to sleep_perf estimate');
  assert.equal(afterRow.sleep_score_src, 'estimate');
  assert.equal(after.sleepScore.isEstimate, true);
  assert.ok(after.sleepScore.avg7 > 0 && afterRow.sleep_score_val_avg7 > 0, 'sleepScore 7-day averages compute from estimate');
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

// 2b) Unfinished calendar Today below step goal must NOT break an active step streak.
{
  const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: process.env.USER_TZ || 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const days = {};
  for (let i = 4; i >= 1; i--) {
    const d = isoDate(todayStr, -i);
    days[d] = makeDay(d, { steps: 10500 });
  }
  days[todayStr] = makeDay(todayStr, { steps: 2200 }); // mid-day partial steps on calendar Today
  const res = analytics.build({ isSample: false, days, sleep: [], tags: {} }, { stepGoal: 10000, sleepGoalMinutes: 450 });
  assert.equal(res.streaks.current, 4, 'unfinished calendar Today below goal must preserve active step streak');
  assert.equal(res.streaks.longest, 4, 'unfinished calendar Today must preserve longest step streak');
}

// 2c) Untracked / dead-band stub sleep (<60m, 0-min, or stray sleep_wake without real sleep) is stripped in analytics.
{
  const days = {
    '2026-12-06': makeDay('2026-12-06', { sleep_minutes: 440 }),
    '2026-12-07': { date: '2026-12-07', steps: 5000, sleep_minutes: 24, sleep_light: 24, sleep_wake: 12, time_in_bed: 36, bedtime: '2026-12-06T23:40', waketime: '2026-12-07T00:16' },
    '2026-12-08': { date: '2026-12-08', steps: 6000, sleep_wake: 18, time_in_bed: 18 },
    '2026-12-09': makeDay('2026-12-09', { sleep_minutes: 460 }),
  };
  const res = analytics.build({ isSample: false, days, sleep: [], tags: {} }, { stepGoal: 10000, sleepGoalMinutes: 450 });
  const dec7 = res.rows.find((r) => r.date === '2026-12-07');
  const dec8 = res.rows.find((r) => r.date === '2026-12-08');
  assert.equal(dec7.sleep_minutes, undefined, '<60m stub sleep must be stripped');
  assert.equal(dec7.sleep_wake, undefined, 'stray sleep_wake on stub night must be stripped');
  assert.equal(dec7.sleep_score_val, null, 'stub night must not compute a sleep score');
  assert.equal(dec8.sleep_minutes, undefined, 'awake-only record must not create sleep');
  assert.equal(dec8.sleep_wake, undefined, 'stray sleep_wake without sleep_minutes must be stripped');
  assert.equal(res.summary.sleep_minutes.avg7, 450, 'stub nights must not drag down sleep averages');
}

// 2d) Naps reconcile from dataset.sleep (main:false), credit sleep debt without inflating main sleep_minutes, and appear in Coach context.
{
  const coach = require('../lib/coach');
  const days = {
    '2026-12-10': makeDay('2026-12-10', { sleep_minutes: 360 }), // 90m under 450m goal
  };
  const noNap = analytics.build({ isSample: false, days, sleep: [], tags: {} }, { stepGoal: 10000, sleepGoalMinutes: 450 });
  const withNap = analytics.build({
    isSample: false,
    days,
    sleep: [{ logId: 'nap-1', date: '2026-12-10', start: '2026-12-10T14:10', end: '2026-12-10T14:50', minutes_asleep: 40, main: false }],
    tags: {},
  }, { stepGoal: 10000, sleepGoalMinutes: 450 });
  const rNo = noNap.rows[0], rYes = withNap.rows[0];
  assert.equal(rYes.sleep_minutes, 360, 'nap must not inflate overnight sleep_minutes');
  assert.equal(rYes.nap_minutes, 40, 'nap_minutes reconciled from dataset.sleep');
  assert.equal(rYes.total_sleep_minutes, 400);
  assert.ok(rYes.sleep_debt < rNo.sleep_debt, 'daytime nap must reduce rolling sleep debt');
  const ctx = coach.buildContext(withNap, '');
  assert.match(ctx, /Daytime naps last 14d.*2026-12-10 0h 40m \(14:10–14:50\)/);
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

    // Valid JSON with invalid nested schema (real.days: [] OR real.sleep: [null]) must be rejected as STORE_CORRUPT,
    // writing a 0600 backup and leaving original store.json untouched.
    for (const badPayload of [
      { version: 1, active: 'real', real: { days: [], sleep: [] }, settings: {}, tags: {} },
      { version: 1, active: 'real', real: { days: {}, sleep: [null] }, settings: {}, tags: {} },
    ]) {
      const tmpBad = fs.mkdtempSync(path.join(os.tmpdir(), 'airhealth-badshape-'));
      try {
        const badFile = path.join(tmpBad, 'store.json');
        const rawBad = JSON.stringify(badPayload);
        fs.writeFileSync(badFile, rawBad, { mode: 0o600 });
        const bPath = execFileSync(process.execPath, ['-e', `
          const assert = require('node:assert/strict');
          const store = require('./lib/store');
          let bak;
          assert.throws(() => store.load(), (e) => { bak = e.backup; return e.code === 'STORE_CORRUPT'; });
          console.log(bak || '');
        `], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: tmpBad }, encoding: 'utf8' }).trim();
        assert.ok(bPath && fs.existsSync(bPath), 'schema-corrupt store must create backup');
        assert.equal(fs.statSync(bPath).mode & 0o777, 0o600, 'schema-corrupt backup must be mode 0600');
        assert.equal(fs.readFileSync(badFile, 'utf8'), rawBad, 'original schema-corrupt store.json must remain untouched');
      } finally { fs.rmSync(tmpBad, { recursive: true, force: true }); }
    }

    // Recovery after disk repair in same process (even atomic replacement preserving exact byte size & mtime!).
    execFileSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const store = require('./lib/store');
      const sf = path.join(process.env.DATA_DIR, 'store.json');
      const goodJson = JSON.stringify({ version: 1, active: 'sample', real: { days: {}, sleep: [], exercises: [], imports: [] }, settings: {}, tags: {} });
      const badSameLen = '{' + 'X'.repeat(goodJson.length - 1);
      fs.writeFileSync(sf, badSameLen, { mode: 0o600 });
      const origStat = fs.statSync(sf);
      assert.throws(() => store.load(), (e) => e.code === 'STORE_CORRUPT');
      const tmpRepair = sf + '.repair';
      fs.writeFileSync(tmpRepair, goodJson, { mode: 0o600 });
      fs.utimesSync(tmpRepair, origStat.atime, origStat.mtime);
      fs.renameSync(tmpRepair, sf);
      const loaded = store.load();
      assert.equal(loaded.active, 'sample', 'store.load() must recover even when atomic repair preserves size and mtime');
    `], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: tmp }, stdio: 'inherit' });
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

      // Switching to sample mode must never expose real tags, and sampleTags persist separately.
      store.setActive('sample');
      assert.equal(store.active().isSample, true);
      assert.deepEqual(store.active().tags, {});
      store.setDayTag('2026-04-02', { sick: true, habits: { caffeine_late: true } });
      assert.equal(store.active().tags['2026-04-02'].sick, true);
      assert.equal(store.load().tags['2026-04-02'], undefined, 'sampleTags must not leak into real tags');

      // setDayTag rejects invalid calendar dates and non-boolean sick values.
      assert.throws(() => store.setDayTag('2024-02-31', { sick: false }), /Invalid date/);
      assert.throws(() => store.setDayTag('2026-04-02', { sick: 'false' }), /Invalid sick/);

      // Legacy 75-entry import history is trimmed to <=50 even on silentImport merges.
      const fs = require('node:fs');
      const path = require('node:path');
      const sf = path.join(process.env.DATA_DIR, 'store.json');
      const sBig = store.load();
      sBig.real.imports = Array.from({ length: 75 }, (_, i) => ({ at: '2026-04-01T00:00:00Z', source: 'old-' + i }));
      fs.writeFileSync(sf, JSON.stringify(sBig), { mode: 0o600 });
      store.mergeReal({ days: { '2026-04-01': { date: '2026-04-01', steps: 8100 } }, sleep: [] }, { source: 'google-health-api', silentImport: true });
      assert.ok(store.load().real.imports.length <= 50, 'silentImport must still enforce 50-entry imports cap');

      // Clear real wipes real data, real tags, sampleTags, and account binding, and persists clearGen across restarts.
      const prevGen = store.getClearGeneration();
      store.clearReal();
      assert.equal(store.getAccount(), null);
      assert.equal(store.getClearGeneration(), prevGen + 1);
      assert.equal(store.hasRealData(), false);
      assert.deepEqual(store.load().tags, {});
      assert.deepEqual(store.active().tags, {});
      assert.deepEqual(store.load().real.days, {});
      // Set a post-clear sampleTag to verify sampleTags persist across restarts.
      store.setDayTag('2026-04-03', { sick: true, habits: { sauna: true } });
    `], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: tmp }, stdio: 'inherit' });

      // Restart check: persisted clearGen & sampleTags survive restart.
    execFileSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict');
      const store = require('./lib/store');
      assert.equal(store.getClearGeneration(), 1, 'clearGen must persist across restarts');
      assert.equal(store.active().tags['2026-04-03'].sick, true, 'sampleTags must persist across restarts');
    `], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: tmp }, stdio: 'inherit' });

    // Sleep-only storage with empty imports (loaded fresh from disk) must report hasRealData() === true.
    {
      const sf = path.join(tmp, 'store.json');
      const raw = JSON.parse(fs.readFileSync(sf, 'utf8'));
      raw.real = { days: {}, sleep: [{ logId: 's1', date: '2026-04-02', start: '2026-04-01T23:00' }], exercises: [], imports: [] };
      fs.writeFileSync(sf, JSON.stringify(raw), { mode: 0o600 });
      execFileSync(process.execPath, ['-e', `
        const assert = require('node:assert/strict');
        const store = require('./lib/store');
        assert.equal(store.hasRealData(), true, 'sleep-only storage with empty imports must count as having real data');
      `], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: tmp }, stdio: 'inherit' });
    }

    // Coach context must distinguish Google Health Daily Readiness from local EWMA estimate factors.
    {
      const coach = require('../lib/coach');
      const days = {};
      for (let i = 0; i < 16; i++) {
        const d = isoDate('2026-05-01', i);
        days[d] = makeDay(d, {
          hrv: i === 15 ? 32 : 52,
          resting_hr: i === 15 ? 69 : 58,
          sleep_minutes: i === 15 ? 340 : 460,
          readiness: i === 15 ? 82 : 76,
        });
      }
      const dash = analytics.build({ isSample: false, days, sleep: [], tags: {} }, { stepGoal: 10000, sleepGoalMinutes: 450 });
      const ctx = coach.buildContext(dash, { active: 'real', real: { days: 16, range: ['2026-05-01', '2026-05-16'] } });
      assert.match(ctx, /82\/100 \(Google Health Daily Readiness\)/);
      assert.match(ctx, /local EWMA supporting signals, separate from Google's score/i);

      // Steps-only latest day after a full day must NOT contradict present readiness/HRV by claiming they are absent.
      days['2026-05-17'] = { date: '2026-05-17', steps: 4100 };
      const dashStepsOnly = analytics.build({ isSample: false, days, sleep: [], tags: {} }, { stepGoal: 10000, sleepGoalMinutes: 450 });
      const ctxStepsOnly = coach.buildContext(dashStepsOnly, { active: 'real', real: { days: 17, range: ['2026-05-01', '2026-05-17'] } });
      assert.match(ctxStepsOnly, /82\/100 \(Google Health Daily Readiness\)/);
      assert.ok(!/HRV.*not in the data yet/i.test(ctxStepsOnly), 'Coach must not claim HRV is absent when HRV is present');
      assert.ok(!/readiness.*not in the data yet/i.test(ctxStepsOnly), 'Coach must not claim readiness is absent when readiness is present');
    }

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
  // Seed a Google Health auth file AND a store with real data (active: sample) so Sample masking,
  // real-mode accountKey guards, and clear-real auto-sync pause are all genuinely exercised end-to-end.
  fs.writeFileSync(path.join(tmp, 'google-health-auth.json'), JSON.stringify({
    clientId: 'cid', clientSecret: 'csec', sub: 'sub-srv-1', email: 'srv@example.com',
    grantId: 'gid-srv-1', accessToken: 'at-srv', refreshToken: 'rt-srv', expiresAt: Math.floor(Date.now() / 1000) + 3600,
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(tmp, 'store.json'), JSON.stringify({
    version: 1, active: 'sample', clearGen: 0,
    account: { provider: 'google', sub: 'sub-srv-1', email: 'srv@example.com' },
    real: { days: { '2026-04-01': { date: '2026-04-01', steps: 8000 } }, sleep: [], exercises: [], imports: [] },
    settings: { stepGoal: 10000, sleepGoalMinutes: 450, displayName: 'there', age: null, sex: '' },
    tags: {}, sampleTags: {},
  }), { mode: 0o600 });
  async function startServerWithRetry() {
    for (let attempt = 0; attempt < 5; attempt++) {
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
      let stderr = '';
      srv.stderr.on('data', (c) => { stderr += String(c); });
      const base = `http://127.0.0.1:${port}`;
      let ready = false;
      for (let i = 0; i < 40; i++) {
        if (srv.exitCode !== null) break;
        try { const r = await fetch(`${base}/healthz`); if (r.ok) { ready = true; break; } } catch {}
        await new Promise((r) => setTimeout(r, 100));
      }
      if (ready) return { srv, base };
      srv.kill('SIGTERM');
      if (!/EADDRINUSE/.test(stderr)) throw new Error(`Server failed to start: ${stderr}`);
    }
    throw new Error('Could not bind test server after 5 attempts');
  }
  let srv = null;
  try {
    const started = await startServerWithRetry();
    srv = started.srv;
    const base = started.base;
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

    // Sample /api/dashboard & /api/export.json must NEVER leak displayName, age, sex, or real accountKey.
    const sampleDash = await (await fetch(`${base}/api/dashboard`, { headers: { cookie } })).json();
    assert.equal(sampleDash.isSample, true);
    assert.equal(sampleDash.status.accountKey, 'local', 'sample dashboard must mask bound accountKey as local');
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
    for (const badCtxGen of ['', 'abc', 'null', '1.5']) {
      const badCtx = await fetch(`${base}/api/coach/context?expectedDataset=sample&clearGen=${encodeURIComponent(badCtxGen)}&accountKey=local`, { headers: { cookie } });
      assert.equal(badCtx.status, 409, `malformed clearGen=${JSON.stringify(badCtxGen)} on /api/coach/context must return 409`);
    }

    // Stale cross-dataset check-in rejected with HTTP 409.
    const staleDs = await fetch(`${base}/api/day-tag`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ date: '2026-04-01', expectedDataset: 'real', clearGen: sampleDash.status.clearGen, accountKey: 'local', sick: false, habits: { alcohol: true } }),
    });
    assert.equal(staleDs.status, 409, 'mismatched expectedDataset must return 409');

    // Switch to real mode: Coach request with matching dataset & clearGen but missing accountKey must return 409.
    const swRes = await fetch(`${base}/api/source`, { method: 'POST', headers: hdr, body: JSON.stringify({ active: 'real' }) });
    assert.equal(swRes.status, 200);
    const missingAcctCoach = await fetch(`${base}/api/coach`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], expectedDataset: 'real', clearGen: sampleDash.status.clearGen }),
    });
    assert.equal(missingAcctCoach.status, 409, 'real /api/coach request missing accountKey must return 409');

    // Clear-real increments clearGen, pauses Google auto-sync, and rejects check-in with old clearGen.
    const clrRes = await fetch(`${base}/api/clear-real`, { method: 'POST', headers: hdr });
    assert.equal(clrRes.status, 200);
    const ghStatusAfterClear = await (await fetch(`${base}/api/google-health/status`, { headers: { cookie } })).json();
    assert.equal(ghStatusAfterClear.autoSyncPaused, true, '/api/clear-real must pause Google auto-sync');
    const staleGen = await fetch(`${base}/api/day-tag`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ date: '2026-04-01', expectedDataset: 'sample', clearGen: sampleDash.status.clearGen, accountKey: 'local', sick: false, habits: { alcohol: true } }),
    });
    assert.equal(staleGen.status, 409, 'stale clearGen must return 409');
  } finally {
    if (srv) srv.kill('SIGTERM');
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

testServerIsolation().then(() => {
  console.log('OK: prior-only recovery, 14-night debt cutoff, tri-state habits, corrupt-store preservation, schema validation & sample/dataset isolation');
}).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
