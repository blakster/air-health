'use strict';
// Offline tests for Google Health API v4 OAuth, mappers, sync, and token hygiene.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const gh = require('../lib/sources/googleHealthApi');

function makeJwt(payload) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(payload)}.sig`;
}
function jsonRes(body, status = 200, headers = {}) {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => map.get(String(k).toLowerCase()) || null },
    text: async () => JSON.stringify(body),
    body: { cancel: async () => {} },
  };
}

async function run() {
  // 1) Pure mappers
  const dailyHr = gh.mapDaily('daily-resting-heart-rate', [
    { dailyRestingHeartRate: { date: { year: 2026, month: 9, day: 12 }, beatsPerMinute: 61.44 } },
  ]);
  assert.deepEqual(dailyHr.get('2026-09-12'), { resting_hr: 61.4 });

  const dailyHrv = gh.mapDaily('daily-heart-rate-variability', [
    { dailyHeartRateVariability: { date: { year: 2026, month: 9, day: 12 }, averageHeartRateVariabilityMilliseconds: 48.26 } },
  ]);
  assert.deepEqual(dailyHrv.get('2026-09-12'), { hrv: 48.3 });

  const rollSteps = gh.mapRollup('steps', [
    { civilStartTime: { date: { year: 2026, month: 9, day: 12 } }, steps: { countSum: '11234' } },
  ]);
  assert.deepEqual(rollSteps.get('2026-09-12'), { steps: 11234 });

  const rollActive = gh.mapRollup('active-minutes', [
    {
      civilStartTime: { date: { year: 2026, month: 9, day: 12 } },
      activeMinutes: {
        activeMinutesRollupByActivityLevel: [
          { activityLevel: 'LIGHT', activeMinutesSum: '180' },
          { activityLevel: 'MODERATE', activeMinutesSum: '25' },
          { activityLevel: 'VIGOROUS', activeMinutesSum: '15' },
        ],
      },
    },
  ]);
  assert.deepEqual(rollActive.get('2026-09-12'), {
    active_minutes: 40,
    light_minutes: 180,
    fairly_active_minutes: 25,
    very_active_minutes: 15,
  });

  // Sleep: mainSleep wins over nap, hypnogram stages convert to offset minutes
  const { sessions, daySleep } = gh.mapSleep([
    {
      name: 'users/me/dataTypes/sleep/dataPoints/main-1',
      sleep: {
        interval: { startTime: '2026-09-11T17:30:00Z', endTime: '2026-09-12T01:30:00Z' }, // 23:00 -> 07:00 IST
        metadata: { mainSleep: true, stagesStatus: 'SUCCEEDED' },
        summary: {
          minutesAsleep: 420,
          minutesAwake: 60,
          stagesSummary: [
            { type: 'DEEP', minutes: 90 },
            { type: 'LIGHT', minutes: 230 },
            { type: 'REM', minutes: 100 },
          ],
        },
        stages: [
          { type: 'LIGHT', startTime: '2026-09-11T17:30:00Z', endTime: '2026-09-11T18:30:00Z' },
          { type: 'DEEP', startTime: '2026-09-11T18:30:00Z', endTime: '2026-09-11T20:00:00Z' },
          { type: 'REM', startTime: '2026-09-11T20:00:00Z', endTime: '2026-09-11T21:40:00Z' },
        ],
      },
    },
    {
      name: 'users/me/dataTypes/sleep/dataPoints/nap-1',
      sleep: {
        interval: { startTime: '2026-09-12T08:00:00Z', endTime: '2026-09-12T08:45:00Z' },
        metadata: { mainSleep: false },
        summary: { minutesAsleep: 40, minutesAwake: 5 },
      },
    },
  ], 'Asia/Kolkata');
  assert.equal(sessions.length, 2);
  assert.equal(daySleep['2026-09-12'].sleep_minutes, 420);
  assert.equal(daySleep['2026-09-12'].nap_minutes, 40, 'secondary nap must be tracked separately from main sleep_minutes');
  assert.equal(daySleep['2026-09-12'].naps.length, 1);
  assert.equal(daySleep['2026-09-12'].bedtime, '2026-09-11T23:00');
  assert.equal(daySleep['2026-09-12'].waketime, '2026-09-12T07:00');
  assert.deepEqual(daySleep['2026-09-12'].sleep_stages, [
    { t: 'light', s: 0, d: 60 },
    { t: 'deep', s: 60, d: 90 },
    { t: 'rem', s: 150, d: 100 },
  ]);

  // Sleep: excludes HEALTH_CONNECT phone mirrors, 0-asleep awake-only records, and <60m dead-band stubs from daySleep
  const filteredSleep = gh.mapSleep([
    {
      name: 'users/me/dataTypes/sleep/dataPoints/hc-mirror',
      dataSource: { platform: 'HEALTH_CONNECT' },
      sleep: {
        interval: { startTime: '2026-12-06T18:00:00Z', endTime: '2026-12-07T01:00:00Z' },
        metadata: { mainSleep: true },
        summary: { minutesAsleep: 390, minutesAwake: 30 },
      },
    },
    {
      name: 'users/me/dataTypes/sleep/dataPoints/dead-band-stub',
      dataSource: { platform: 'FITBIT' },
      sleep: {
        interval: { startTime: '2026-12-06T18:30:00Z', endTime: '2026-12-06T19:00:00Z' },
        metadata: { mainSleep: true },
        summary: { minutesAsleep: 22, minutesAwake: 8 },
      },
    },
    {
      name: 'users/me/dataTypes/sleep/dataPoints/awake-only',
      dataSource: { platform: 'FITBIT' },
      sleep: {
        interval: { startTime: '2026-12-06T19:00:00Z', endTime: '2026-12-06T19:45:00Z' },
        summary: { minutesAsleep: 0, minutesAwake: 45 },
      },
    },
  ], 'Asia/Kolkata');
  assert.equal(filteredSleep.daySleep['2026-12-07'], undefined, 'HEALTH_CONNECT mirror, <60m stub and 0-asleep records must not create tracked sleep');

  // Intraday HR: skips HEALTH_CONNECT, keeps band samples
  const hrDay = gh.mapHeartRateDay('2026-09-12', [
    { dataSource: { platform: 'FITBIT' }, heartRate: { sampleTime: { physicalTime: '2026-09-12T03:00:10Z' }, beatsPerMinute: 70 } }, // 08:30 IST
    { dataSource: { platform: 'FITBIT' }, heartRate: { sampleTime: { physicalTime: '2026-09-12T03:00:40Z' }, beatsPerMinute: 74 } },
    { dataSource: { platform: 'HEALTH_CONNECT' }, heartRate: { sampleTime: { physicalTime: '2026-09-12T03:00:50Z' }, beatsPerMinute: 199 } },
  ], [{ type: 'MODERATE', min: 130, max: 150 }], 'Asia/Kolkata');
  assert.equal(hrDay.intraday.samples, 2);
  assert.equal(hrDay.intraday.avg[8 * 60 + 30], 72);
  assert.equal(hrDay.summary.hr_max, 74);

  // Hourly steps rollup: buckets server-deduplicated 3600s countSum windows into local hours
  const hourlyRollup = gh.mapStepsHourlyRollup([
    { startTime: '2026-09-12T02:30:00Z', endTime: '2026-09-12T03:30:00Z', steps: { countSum: '420' } }, // 08:00 IST
    { startTime: '2026-09-12T03:30:00Z', endTime: '2026-09-12T04:30:00Z', steps: { countSum: '185' } }, // 09:00 IST
  ], 'Asia/Kolkata');
  assert.equal(hourlyRollup['2026-09-12'][8], 420);
  assert.equal(hourlyRollup['2026-09-12'][9], 185);
  assert.equal(hourlyRollup['2026-09-12'].reduce((a, b) => a + b, 0), 605);

  // Legacy raw hourly steps helper: max across sources (never double-counted)
  const hourly = gh.mapStepsHourly([
    { dataSource: { platform: 'FITBIT' }, steps: { interval: { startTime: '2026-09-12T03:00:00Z', endTime: '2026-09-12T03:01:00Z' }, count: '110' } },
    { dataSource: { platform: 'HEALTH_CONNECT' }, steps: { interval: { startTime: '2026-09-12T03:00:00Z', endTime: '2026-09-12T03:01:00Z' }, count: '95' } },
  ], 'Asia/Kolkata');
  assert.equal(hourly['2026-09-12'][8], 110);

  // 2) Full OAuth + refresh + sync + disconnect flow with mocked fetch
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'airhealth-gh-test-'));
  try {
    let nowMs = Date.parse('2026-09-12T10:00:00Z');
    let merged = null;
    let savedIntraday = null;
    let force401Once = true;
    let revokeCalled = false;
    let pairedRetryAuth = null;
    const calls = [];
    const callBodies = [];
    const KNOWN_LIST_TYPES = new Set([
      'daily-resting-heart-rate', 'daily-heart-rate-variability', 'daily-oxygen-saturation',
      'daily-respiratory-rate', 'daily-sleep-temperature-derivations', 'daily-vo2-max',
      'run-vo2-max', 'daily-heart-rate-zones', 'sleep', 'exercise', 'heart-rate', 'steps',
    ]);
    const KNOWN_ROLLUP_TYPES = new Set([
      'steps', 'total-calories', 'distance', 'active-zone-minutes', 'active-minutes', 'sedentary-period',
    ]);

    const mockFetch = async (url, opts = {}) => {
      const u = String(url);
      calls.push(u);
      callBodies.push(opts.body || null);
      if (u === 'https://oauth2.googleapis.com/token') {
        const body = opts.body.toString();
        if (body.includes('grant_type=authorization_code')) {
          return jsonRes({
            access_token: 'tok-initial',
            refresh_token: 'ref-1',
            expires_in: 3600,
            scope: gh.ALL_SCOPES.join(' '),
            id_token: makeJwt({ sub: 'sub-user-1', aud: 'cid-1234567890.apps.googleusercontent.com', email: 'TestUser@Example.com', email_verified: true, name: 'Test User' }),
          });
        }
        if (body.includes('grant_type=refresh_token')) {
          return jsonRes({ access_token: 'tok-refreshed', expires_in: 3600 });
        }
      }
      if (u === 'https://oauth2.googleapis.com/revoke') {
        revokeCalled = true;
        return jsonRes({}, 200);
      }
      if (u === 'https://health.googleapis.com/v4/users/me/identity') {
        return jsonRes({ name: 'users/me/identity' });
      }
      if (u.startsWith('https://health.googleapis.com/v4/users/me/pairedDevices')) {
        if (force401Once) { force401Once = false; return jsonRes({ error: { status: 'UNAUTHENTICATED' } }, 401); }
        pairedRetryAuth = opts?.headers?.authorization || null;
        return jsonRes({ pairedDevices: [{ displayName: 'Fitbit Air' }] });
      }
      if (u.includes('/daily-resting-heart-rate/dataPoints?')) {
        return jsonRes({ dataPoints: [{ dailyRestingHeartRate: { date: { year: 2026, month: 9, day: 12 }, beatsPerMinute: 59.5 } }] });
      }
      if (u.includes('/steps/dataPoints:dailyRollUp')) {
        return jsonRes({ rollupDataPoints: [{ civilStartTime: { date: { year: 2026, month: 9, day: 12 } }, steps: { countSum: '9876' } }] });
      }
      if (u.includes('/sleep/dataPoints?')) {
        return jsonRes({
          dataPoints: [{
            name: 'users/me/dataTypes/sleep/dataPoints/s1',
            sleep: {
              interval: { startTime: '2026-09-11T17:30:00Z', endTime: '2026-09-12T01:30:00Z' },
              metadata: { mainSleep: true, stagesStatus: 'SUCCEEDED' },
              summary: { minutesAsleep: 440, minutesAwake: 40, stagesSummary: [{ type: 'DEEP', minutes: 95 }, { type: 'LIGHT', minutes: 245 }, { type: 'REM', minutes: 100 }] },
            },
          }],
        });
      }
      if (u.includes('/heart-rate/dataPoints?')) {
        return jsonRes({
          dataPoints: [{ dataSource: { platform: 'FITBIT' }, heartRate: { sampleTime: { physicalTime: '2026-09-12T03:00:00Z' }, beatsPerMinute: 68 } }],
        });
      }
      const mRollup = u.match(/\/dataTypes\/([^/]+)\/dataPoints:(?:dailyRollUp|rollUp)$/);
      if (mRollup && KNOWN_ROLLUP_TYPES.has(mRollup[1])) return jsonRes({ rollupDataPoints: [] });
      const mList = u.match(/\/dataTypes\/([^/]+)\/dataPoints\?/);
      if (mList && KNOWN_LIST_TYPES.has(mList[1])) return jsonRes({ dataPoints: [] });
      throw new Error(`Unexpected mockFetch URL: ${u}`);
    };

    let boundAccount = null;
    let hasReal = false;
    let clearGen = 0;
    const conn = gh.createConnector({
      dataDir: tmp,
      fetch: mockFetch,
      now: () => nowMs,
      sleep: async () => {},
      env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
      mergeReal: (parsed, meta) => { merged = { parsed, meta }; hasReal = true; },
      saveIntraday: (_dir, map) => { savedIntraday = map; return Object.keys(map).length; },
      getAccount: () => boundAccount,
      setAccount: (a) => { boundAccount = a; },
      hasRealData: () => hasReal,
      getClearGeneration: () => clearGen,
    });

    conn.saveConfig({ clientId: 'cid-1234567890.apps.googleusercontent.com', clientSecret: 'sec-super-secret' });
    const preInfo = conn.info('https://example.ts.net');
    assert.equal(preInfo.clientConfigured, true);
    assert.equal(preInfo.redirectUri, 'https://example.ts.net/oauth/callback');
    assert.ok(!JSON.stringify(preInfo).includes('sec-super-secret'), 'clientSecret must never leak in info()');

    const { url, state } = conn.authUrl({ reqOrigin: 'https://example.ts.net' });
    assert.match(url, /prompt=consent/);
    assert.match(url, /access_type=offline/);
    assert.match(url, /googlehealth\.sleep\.readonly/);

    // Invalid state rejected
    await assert.rejects(() => conn.handleCallback({ code: 'abc', state: 'bad-state' }), (e) => e.code === 'expired');

    // Valid callback connects and saves 0600 auth file
    const acct = await conn.handleCallback({ code: 'valid-code', state });
    assert.equal(acct.email, 'testuser@example.com');
    const stat = fs.statSync(path.join(tmp, 'google-health-auth.json'));
    assert.equal(stat.mode & 0o777, 0o600);

    // State cannot be replayed
    await assert.rejects(() => conn.handleCallback({ code: 'valid-code', state }), (e) => e.code === 'expired');

    // Sync triggers 401 refresh retry, merges daily/sleep/rollup/intraday
    const res = await conn.sync({ days: 2, intradayDays: 1 });
    assert.equal(res.ok, true);
    assert.equal(pairedRetryAuth, 'Bearer tok-refreshed', '401 retry must carry refreshed Bearer token');
    assert.equal(res.report.pairedDevices, 'some');
    assert.equal(merged.meta.source, 'google-health-api');
    assert.equal(merged.parsed.days['2026-09-12'].resting_hr, 59.5);
    assert.equal(merged.parsed.days['2026-09-12'].steps, 9876);
    assert.equal(merged.parsed.days['2026-09-12'].sleep_minutes, 440);
    assert.equal(savedIntraday['2026-09-12'].avg[8 * 60 + 30], 68);
    assert.ok(!JSON.stringify(conn.info()).includes('tok-refreshed'), 'tokens must never leak in info()');
    assert.equal(boundAccount.sub, 'sub-user-1');

    const recentStart = calls.length;
    assert.equal((await conn.sync({ days: 7, intradayDays: 0 })).ok, true);
    const recentStepIdxs = calls.slice(recentStart).map((u, idx) => (u.includes('/dataTypes/steps/dataPoints:rollUp') ? recentStart + idx : -1)).filter((i) => i >= 0);
    assert.equal(recentStepIdxs.length, 1);
    const recentStepBody = JSON.parse(callBodies[recentStepIdxs[0]]);
    assert.equal(recentStepBody.windowSize, '3600s');
    assert.equal(recentStepBody.range.startTime, '2026-09-05T18:30:00.000Z');

    // Account switch while another user's real data exists must be rejected (no silent merge)
    const { state: st2 } = conn.authUrl({ reqOrigin: 'https://example.ts.net', forceConsent: true });
    const conn2 = gh.createConnector({
      dataDir: tmp,
      fetch: async (url) => {
        const u = String(url);
        if (u === 'https://oauth2.googleapis.com/token') {
          return jsonRes({
            access_token: 'tok-user-2',
            refresh_token: 'ref-2',
            expires_in: 3600,
            id_token: makeJwt({ sub: 'sub-user-2', aud: 'cid-1234567890.apps.googleusercontent.com', email: 'other@example.com', email_verified: true }),
          });
        }
        if (u === 'https://health.googleapis.com/v4/users/me/identity') return jsonRes({ name: 'users/me/identity' });
        return jsonRes({ dataPoints: [] });
      },
      now: () => nowMs,
      sleep: async () => {},
      env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
      getAccount: () => boundAccount,
      setAccount: (a) => { boundAccount = a; },
      hasRealData: () => hasReal,
      getClearGeneration: () => clearGen,
    });
    const { state: stOther } = conn2.authUrl({ reqOrigin: 'https://example.ts.net', forceConsent: true });
    await assert.rejects(() => conn2.handleCallback({ code: 'other-code', state: stOther }), (e) => e.code === 'account_mismatch');
    assert.equal(conn.info().email, 'testuser@example.com', 'rejected account switch must not overwrite saved grant');

    // Account switch after clear + Account A resync must STILL rebind Account A and block Account B!
    hasReal = false;
    boundAccount = null;
    clearGen++;
    conn.pauseAutoSync();
    assert.equal(conn.info().autoSyncPaused, true, 'pauseAutoSync must pause background sync');
    // Auto sync while paused returns paused: true AND must NOT leave syncPromise stuck!
    const pausedAuto = await conn.sync({ days: 2, intradayDays: 0, auto: true });
    assert.equal(pausedAuto.paused, true);
    // Account A manual resync into empty storage immediately after paused auto-sync must run cleanly, rebind, and resume.
    const resyncA = await conn.sync({ days: 2, intradayDays: 0 });
    assert.equal(resyncA.ok, true, 'sync must not stay stuck after paused auto-sync');
    assert.equal(boundAccount && boundAccount.sub, 'sub-user-1', 'resync after clear must rebind account ownership');
    assert.equal(conn.info().autoSyncPaused, false, 'explicit sync resumes autoSyncPaused');
    hasReal = true;
    // Now Account B tries to authorize -> MUST be rejected with account_mismatch!
    const { state: stBAfterResync } = conn2.authUrl({ reqOrigin: 'https://example.ts.net', forceConsent: true });
    await assert.rejects(() => conn2.handleCallback({ code: 'other-code-2', state: stBAfterResync }), (e) => e.code === 'account_mismatch');

    // Delayed token refresh must preserve autoSyncPaused written during refresh, AND must abort if account changed!
    {
      let releaseRefresh;
      const refreshGate = new Promise((r) => { releaseRefresh = r; });
      const connRefresh = gh.createConnector({
        dataDir: tmp,
        fetch: async (url) => {
          if (String(url) === 'https://oauth2.googleapis.com/token') {
            await refreshGate;
            return jsonRes({ access_token: 'tok-delayed-a', expires_in: 3600 });
          }
          return jsonRes({ dataPoints: [] });
        },
        now: () => nowMs,
        sleep: async () => {},
        env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
      });
      const pendingRefresh = connRefresh.getAccessToken({ force: true });
      await new Promise((r) => setTimeout(r, 10));
      connRefresh.pauseAutoSync();
      releaseRefresh();
      await pendingRefresh;
      assert.equal(connRefresh.info().autoSyncPaused, true, 'delayed token refresh must preserve autoSyncPaused');
      connRefresh.resumeAutoSync();

      // Delayed refresh from account A after account B replaced grant must NOT overwrite account B.
      let releaseSwap;
      const swapGate = new Promise((r) => { releaseSwap = r; });
      const connSwap = gh.createConnector({
        dataDir: tmp,
        fetch: async (url) => {
          if (String(url) === 'https://oauth2.googleapis.com/token') {
            await swapGate;
            return jsonRes({ access_token: 'tok-stale-a', refresh_token: 'ref-stale-a', expires_in: 3600 });
          }
          return jsonRes({});
        },
        now: () => nowMs,
        sleep: async () => {},
        env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
      });
      const staleRefreshP = connSwap.getAccessToken({ force: true });
      await new Promise((r) => setTimeout(r, 10));
      const authPath = path.join(tmp, 'google-health-auth.json');
      const beforeSwap = JSON.parse(fs.readFileSync(authPath, 'utf8'));
      fs.writeFileSync(authPath, JSON.stringify({ ...beforeSwap, sub: 'sub-user-2', email: 'other@example.com', refreshToken: 'ref-user-2' }), { mode: 0o600 });
      releaseSwap();
      await assert.rejects(() => staleRefreshP, (e) => e.code === 'auth_changed');
      const afterSwap = JSON.parse(fs.readFileSync(authPath, 'utf8'));
      assert.equal(afterSwap.sub, 'sub-user-2', 'delayed refresh must not overwrite newer account grant');
      // Restore account A auth for subsequent tests
      fs.writeFileSync(authPath, JSON.stringify(beforeSwap), { mode: 0o600 });

      // 1) Delayed Account A refresh returning 503 after Account B connects must abort immediately (0 requests with B's grant).
      let release503;
      const gate503 = new Promise((r) => { release503 = r; });
      let bGrantCalls = 0;
      const conn503 = gh.createConnector({
        dataDir: tmp,
        fetch: async (url, opts) => {
          const u = String(url);
          if (u === 'https://oauth2.googleapis.com/token') {
            await gate503;
            return jsonRes({ error: 'temporarily_unavailable' }, 503);
          }
          if (opts?.headers?.authorization === 'Bearer tok-user-2-b') bGrantCalls++;
          return jsonRes({ dataPoints: [] });
        },
        now: () => nowMs + 7200 * 1000, // force expired access token
        sleep: async () => {},
        env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
        mergeReal: () => {},
        saveIntraday: () => 0,
        getAccount: () => boundAccount,
        setAccount: (a) => { boundAccount = a; },
        hasRealData: () => hasReal,
        getClearGeneration: () => clearGen,
      });
      const p503 = conn503.sync({ days: 2, intradayDays: 0 });
      await new Promise((r) => setTimeout(r, 15));
      fs.writeFileSync(authPath, JSON.stringify({ ...beforeSwap, sub: 'sub-user-2', grantId: 'grant-b-503', accessToken: 'tok-user-2-b', refreshToken: 'ref-b-503', expiresAt: Math.floor((nowMs + 7200 * 1000) / 1000) + 3600 }), { mode: 0o600 });
      release503();
      await assert.rejects(() => p503, (e) => e.code === 'auth_changed');
      assert.equal(bGrantCalls, 0, 'old sync after 503 refresh must make zero requests with newer account grant');
      fs.writeFileSync(authPath, JSON.stringify(beforeSwap), { mode: 0o600 });

      // 2) Delayed Account A API 401 after Account B connects must abort immediately without refreshing B.
      let release401;
      const gate401 = new Promise((r) => { release401 = r; });
      let bSwapped = false;
      let bRefreshes = 0;
      const conn401 = gh.createConnector({
        dataDir: tmp,
        fetch: async (url) => {
          const u = String(url);
          if (u === 'https://oauth2.googleapis.com/token') { if (bSwapped) bRefreshes++; return jsonRes({ access_token: 'tok-b-ref', expires_in: 3600 }); }
          if (u.includes('/pairedDevices')) { await gate401; return jsonRes({ error: { message: 'unauth' } }, 401); }
          if (bSwapped) bRefreshes++;
          return jsonRes({ dataPoints: [] });
        },
        now: () => nowMs,
        sleep: async () => {},
        env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
        mergeReal: () => {},
        saveIntraday: () => 0,
        getAccount: () => boundAccount,
        setAccount: (a) => { boundAccount = a; },
        hasRealData: () => hasReal,
        getClearGeneration: () => clearGen,
      });
      const p401 = conn401.sync({ days: 2, intradayDays: 0 });
      await new Promise((r) => setTimeout(r, 15));
      bSwapped = true;
      fs.writeFileSync(authPath, JSON.stringify({ ...beforeSwap, sub: 'sub-user-2', grantId: 'grant-b-401', accessToken: 'tok-user-2-b', refreshToken: 'ref-b-401' }), { mode: 0o600 });
      release401();
      await assert.rejects(() => p401, (e) => e.code === 'auth_changed');
      assert.equal(bRefreshes, 0, 'delayed 401 from old account must not refresh or call API with newer account grant');
      fs.writeFileSync(authPath, JSON.stringify(beforeSwap), { mode: 0o600 });

      // 3) Same-account refresh token rotation must PRESERVE failedSync (90d retry metadata) and lastReport/lastSyncAt,
      //    and double-401 after rotation must still mark the account revoked.
      let rotCount = 0;
      const connRot = gh.createConnector({
        dataDir: tmp,
        fetch: async (url, opts) => {
          const u = String(url);
          if (u === 'https://oauth2.googleapis.com/token') {
            rotCount++;
            return jsonRes({ access_token: `tok-rot-${rotCount}`, refresh_token: `ref-rot-${rotCount}`, expires_in: 3600 });
          }
          if (u.includes('/sleep/dataPoints?')) return jsonRes({ error: { message: 'sleep err' } }, 500);
          return mockFetch(url, opts);
        },
        now: () => nowMs + 7200 * 1000, // forces refresh with rotation during sync
        sleep: async () => {},
        env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
        mergeReal: () => {},
        saveIntraday: () => 0,
        getAccount: () => boundAccount,
        setAccount: (a) => { boundAccount = a; },
        hasRealData: () => hasReal,
        getClearGeneration: () => clearGen,
      });
      const rotRes = await connRot.sync({ days: 90, intradayDays: 0 });
      assert.equal(rotRes.partial, true);
      assert.ok(connRot.info().failedSync && connRot.info().failedSync.windows && connRot.info().failedSync.windows.sleep,
        'same-account refresh token rotation must NOT drop failedSync retry metadata');

      // Double 401 after refresh token rotation must still revoke Account A!
      const connDbl401 = gh.createConnector({
        dataDir: tmp,
        fetch: async (url) => {
          if (String(url) === 'https://oauth2.googleapis.com/token') {
            return jsonRes({ access_token: 'tok-rot-dbl', refresh_token: 'ref-rot-dbl', expires_in: 3600 });
          }
          return jsonRes({ error: { message: 'still unauth' } }, 401);
        },
        now: () => nowMs,
        sleep: async () => {},
        env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
        mergeReal: () => {},
        saveIntraday: () => 0,
        getAccount: () => boundAccount,
        setAccount: (a) => { boundAccount = a; },
        hasRealData: () => hasReal,
        getClearGeneration: () => clearGen,
      });
      await assert.rejects(() => connDbl401.sync({ days: 2, intradayDays: 0 }), (e) => e.code === 'auth_revoked');
      assert.equal(connDbl401.info().revoked, true, 'double 401 after refresh rotation must revoke account');
      // 4) Legacy pre-OIDC auth file (missing `sub`, never cleared clearGen=0, matching verified email) backfills `sub` via userinfo,
      //    while missing email, clear during userinfo, post-clear Takeout, and swapped legacy grants are all safely rejected.
      {
        const makeLegacy = (extra = {}) => {
          const obj = { ...beforeSwap, lastSyncAt: new Date(nowMs - 3600 * 1000).toISOString(), ...extra };
          delete obj.sub;
          delete obj.grantId;
          delete obj.connectedAt;
          delete obj.legacyOwnershipCleared;
          return obj;
        };

        // 4a) Happy path: never-cleared (clearGen=0) legacy grant with matching verified email migrates cleanly.
        fs.writeFileSync(authPath, JSON.stringify(makeLegacy()), { mode: 0o600 });
        let legacyBound = null;
        const connLegacySub = gh.createConnector({
          dataDir: tmp,
          fetch: async (url, opts) => {
            if (String(url) === 'https://openidconnect.googleapis.com/v1/userinfo') {
              return jsonRes({ sub: 'sub-user-1', email: 'testuser@example.com', email_verified: true, name: 'Test User' });
            }
            return mockFetch(url, opts);
          },
          now: () => nowMs,
          sleep: async () => {},
          env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
          mergeReal: () => {},
          saveIntraday: () => 0,
          getAccount: () => legacyBound,
          setAccount: (a) => { legacyBound = a; },
          hasRealData: () => true,
          getClearGeneration: () => 0,
        });
        const migRes = await connLegacySub.sync({ days: 2, intradayDays: 0 });
        assert.equal(migRes.ok, true, 'legacy pre-OIDC grant must backfill sub via userinfo instead of failing with no_id_token');
        assert.equal(legacyBound && legacyBound.sub, 'sub-user-1');
        const migratedAuth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
        assert.equal(migratedAuth.sub, 'sub-user-1');
        assert.ok(migratedAuth.grantId, 'legacy migration must assign grantId');

        // 4b) Missing email in userinfo must be rejected AND persist account_mismatch in lastError (not stale no_id_token).
        fs.writeFileSync(authPath, JSON.stringify(makeLegacy({ lastError: 'no_id_token' })), { mode: 0o600 });
        let boundMissing = null;
        const connMissingEmail = gh.createConnector({
          dataDir: tmp,
          fetch: async (url) => {
            if (String(url) === 'https://openidconnect.googleapis.com/v1/userinfo') {
              return jsonRes({ sub: 'sub-user-2', email_verified: true });
            }
            return jsonRes({ dataPoints: [] });
          },
          now: () => nowMs,
          sleep: async () => {},
          env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
          getAccount: () => boundMissing,
          setAccount: (a) => { boundMissing = a; },
          hasRealData: () => true,
          getClearGeneration: () => 0,
        });
        await assert.rejects(() => connMissingEmail.sync({ days: 2, intradayDays: 0 }), (e) => e.code === 'account_mismatch');
        assert.equal(boundMissing, null, 'missing email must never bind ownership');
        assert.equal(connMissingEmail.info().lastError, 'account_mismatch', 'backfill failure must update lastError');

        // 4c) Clear during userinfo lookup must abort cleanly without binding ownership or clearing autoSyncPaused.
        fs.writeFileSync(authPath, JSON.stringify(makeLegacy()), { mode: 0o600 });
        let clearDuringGen = 0;
        let boundDuringClear = null;
        let releaseUi;
        const uiGate = new Promise((r) => { releaseUi = r; });
        const connClearUi = gh.createConnector({
          dataDir: tmp,
          fetch: async (url, opts) => {
            if (String(url) === 'https://openidconnect.googleapis.com/v1/userinfo') {
              await uiGate;
              return jsonRes({ sub: 'sub-user-1', email: 'testuser@example.com', email_verified: true });
            }
            return mockFetch(url, opts);
          },
          now: () => nowMs,
          sleep: async () => {},
          env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
          mergeReal: () => { throw new Error('must not merge after clear during userinfo'); },
          getAccount: () => boundDuringClear,
          setAccount: (a) => { boundDuringClear = a; },
          hasRealData: () => false,
          getClearGeneration: () => clearDuringGen,
        });
        const pUiClear = connClearUi.sync({ days: 2, intradayDays: 0 });
        await new Promise((r) => setTimeout(r, 15));
        clearDuringGen = 1;
        connClearUi.pauseAutoSync();
        releaseUi();
        const uiClearRes = await pUiClear;
        assert.equal(uiClearRes.aborted, true, 'clear during userinfo must abort sync');
        assert.equal(boundDuringClear, null, 'clear during userinfo must not bind ownership');
        assert.equal(connClearUi.info().autoSyncPaused, true, 'clear during userinfo must keep autoSyncPaused');

        // 4d) Post-clear unrelated Takeout data (clearGen > 0) must reject legacy sync ownership claim!
        fs.writeFileSync(authPath, JSON.stringify(makeLegacy()), { mode: 0o600 });
        let boundPostClear = null;
        const connPostClear = gh.createConnector({
          dataDir: tmp,
          fetch: async (url, opts) => {
            if (String(url) === 'https://openidconnect.googleapis.com/v1/userinfo') {
              return jsonRes({ sub: 'sub-user-1', email: 'testuser@example.com', email_verified: true });
            }
            return mockFetch(url, opts);
          },
          now: () => nowMs,
          sleep: async () => {},
          env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
          getAccount: () => boundPostClear,
          setAccount: (a) => { boundPostClear = a; },
          hasRealData: () => true,
          getClearGeneration: () => 1,
        });
        await assert.rejects(() => connPostClear.sync({ days: 2, intradayDays: 0 }), (e) => e.code === 'account_mismatch');
        assert.equal(boundPostClear, null, 'post-clear legacy sync must not claim unrelated imported data');

        // 4e) Replacing legacy grant A (no sub/grantId/connectedAt) with legacy grant B during delayed userinfo 401 must NOT refresh or revoke B.
        fs.writeFileSync(authPath, JSON.stringify(makeLegacy({ refreshToken: 'ref-leg-a' })), { mode: 0o600 });
        let releaseLeg401;
        const leg401Gate = new Promise((r) => { releaseLeg401 = r; });
        let legBRefresh = 0;
        const connLeg401 = gh.createConnector({
          dataDir: tmp,
          fetch: async (url) => {
            const u = String(url);
            if (u === 'https://oauth2.googleapis.com/token') { legBRefresh++; return jsonRes({ error: 'invalid_grant' }, 400); }
            if (u === 'https://openidconnect.googleapis.com/v1/userinfo') { await leg401Gate; return jsonRes({}, 401); }
            return jsonRes({});
          },
          now: () => nowMs,
          sleep: async () => {},
          env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
          getAccount: () => null,
          setAccount: () => {},
          hasRealData: () => false,
          getClearGeneration: () => 0,
        });
        const pLeg401 = connLeg401.sync({ days: 2, intradayDays: 0 });
        await new Promise((r) => setTimeout(r, 15));
        fs.writeFileSync(authPath, JSON.stringify(makeLegacy({ email: 'other@example.com', refreshToken: 'ref-leg-b' })), { mode: 0o600 });
        releaseLeg401();
        await assert.rejects(() => pLeg401, (e) => e.code === 'auth_changed');
        assert.equal(legBRefresh, 0, 'legacy grant swap during userinfo 401 must not refresh or revoke grant B');
        // 4f) Persisted autoSyncPaused (upgraded from pre-clearGen clear) must NOT claim ownership of unrelated data even if clearGen === 0.
        fs.writeFileSync(authPath, JSON.stringify(makeLegacy({ autoSyncPaused: true })), { mode: 0o600 });
        let boundPaused = null;
        const connPausedLegacy = gh.createConnector({
          dataDir: tmp,
          fetch: async (url, opts) => {
            if (String(url) === 'https://openidconnect.googleapis.com/v1/userinfo') {
              return jsonRes({ sub: 'sub-user-1', email: 'testuser@example.com', email_verified: true });
            }
            return mockFetch(url, opts);
          },
          now: () => nowMs,
          sleep: async () => {},
          env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
          getAccount: () => boundPaused,
          setAccount: (a) => { boundPaused = a; },
          hasRealData: () => true,
          getClearGeneration: () => 0,
        });
        await assert.rejects(() => connPausedLegacy.sync({ days: 2, intradayDays: 0 }), (e) => e.code === 'account_mismatch');
        assert.equal(boundPaused, null, 'legacy grant with persisted autoSyncPaused must not claim unowned data');

        // 4g) Missing/whitespace saved.email must reject migration (never persist sub or bind ownership).
        for (const badSavedEmail of [undefined, null, '', '   ']) {
          const leg = makeLegacy();
          if (badSavedEmail === undefined) delete leg.email;
          else leg.email = badSavedEmail;
          fs.writeFileSync(authPath, JSON.stringify(leg), { mode: 0o600 });
          const connNoSaved = gh.createConnector({
            dataDir: tmp,
            fetch: async (url) => {
              if (String(url) === 'https://openidconnect.googleapis.com/v1/userinfo') {
                return jsonRes({ sub: 'sub-user-x', email: 'someone@example.com', email_verified: true });
              }
              return jsonRes({});
            },
            now: () => nowMs,
            sleep: async () => {},
            env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
            getAccount: () => null,
            setAccount: () => { throw new Error('must not bind without saved email'); },
            hasRealData: () => false,
            getClearGeneration: () => 0,
          });
          await assert.rejects(() => connNoSaved.sync({ days: 2, intradayDays: 0 }), (e) => e.code === 'account_mismatch');
          assert.equal(JSON.parse(fs.readFileSync(authPath, 'utf8')).sub, undefined, 'missing saved email must not persist sub');
        }
      }
      fs.writeFileSync(authPath, JSON.stringify(beforeSwap), { mode: 0o600 });
    }

    // Legacy failedSync without windows object must still expand retry back to the full 90-day range.
    {
      const authPath = path.join(tmp, 'google-health-auth.json');
      const curAuth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
      curAuth.failedSync = { metrics: ['sleep'], days: 90, at: new Date(nowMs).toISOString() };
      fs.writeFileSync(authPath, JSON.stringify(curAuth), { mode: 0o600 });
      let legacySleepUrl = '';
      const connLegacy = gh.createConnector({
        dataDir: tmp,
        fetch: async (url, opts) => {
          if (String(url).includes('/sleep/dataPoints?')) legacySleepUrl = String(url);
          return mockFetch(url, opts);
        },
        now: () => nowMs + 120000,
        sleep: async () => {},
        env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
        mergeReal: () => {},
        saveIntraday: () => 0,
        getAccount: () => boundAccount,
        setAccount: (a) => { boundAccount = a; },
        hasRealData: () => hasReal,
        getClearGeneration: () => clearGen,
      });
      const legRes = await connLegacy.sync({ days: 14, intradayDays: 0 });
      assert.equal(legRes.ok, true);
      const legFilter = new URL(legacySleepUrl).searchParams.get('filter') || '';
      const lm = legFilter.match(/>=\s*"([^"]+)"/);
      assert.ok(lm && Date.parse(lm[1]) <= Date.parse('2026-06-20T00:00:00Z'), `expected legacy 90d sleep retry, got ${legFilter}`);
    }

    // Account switch after data cleared must NOT retain previous user's refresh token
    hasReal = false;
    boundAccount = null;
    const connNoRefresh = gh.createConnector({
      dataDir: tmp,
      fetch: async (url) => {
        const u = String(url);
        if (u === 'https://oauth2.googleapis.com/token') {
          return jsonRes({
            access_token: 'tok-user-2-no-ref',
            expires_in: 3600,
            id_token: makeJwt({ sub: 'sub-user-2', aud: 'cid-1234567890.apps.googleusercontent.com', email: 'other@example.com', email_verified: true }),
          });
        }
        if (u === 'https://health.googleapis.com/v4/users/me/identity') return jsonRes({ name: 'users/me/identity' });
        return jsonRes({ dataPoints: [] });
      },
      now: () => nowMs,
      sleep: async () => {},
      env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
      getAccount: () => boundAccount,
      setAccount: (a) => { boundAccount = a; },
      hasRealData: () => hasReal,
      getClearGeneration: () => clearGen,
    });
    const { state: stNoRef } = connNoRefresh.authUrl({ reqOrigin: 'https://example.ts.net', forceConsent: true });
    await assert.rejects(() => connNoRefresh.handleCallback({ code: 'no-ref', state: stNoRef }), (e) => e.code === 'auth_revoked');
    void st2;

    // Partial metric failure on a 90-day sleep sync must preserve the full 90-day failed window,
    // NOT advance lastSyncAt, and retry the full 90-day sleep window even on a 14-day follow-up sync.
    const prevSyncAt = conn.info().lastSyncAt;
    nowMs += 3600 * 1000;
    const connPartial = gh.createConnector({
      dataDir: tmp,
      fetch: async (url, opts) => {
        if (String(url).includes('/sleep/dataPoints?')) return jsonRes({ error: { message: 'backend error' } }, 500);
        return mockFetch(url, opts);
      },
      now: () => nowMs,
      sleep: async () => {},
      env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
      mergeReal: () => {},
      saveIntraday: () => 0,
      getAccount: () => boundAccount,
      setAccount: (a) => { boundAccount = a; },
      hasRealData: () => hasReal,
      getClearGeneration: () => clearGen,
    });
    const partialRes = await connPartial.sync({ days: 90, intradayDays: 0 });
    assert.equal(partialRes.ok, false);
    assert.equal(partialRes.partial, true);
    assert.equal(connPartial.info().lastSyncAt, prevSyncAt, 'partial failure must not advance lastSyncAt');
    assert.ok(connPartial.info().failedSync && connPartial.info().failedSync.metrics.includes('sleep'));
    const failedWin = connPartial.info().failedSync.windows && connPartial.info().failedSync.windows.sleep;
    assert.ok(failedWin && failedWin.fromDay <= '2026-06-20', `expected ~90-day failed sleep window, got ${JSON.stringify(failedWin)}`);

    // Follow-up 14-day sync must expand sleep query back to the failed 90-day start date, then clear failedSync.
    let retrySleepUrl = '';
    const connRetry = gh.createConnector({
      dataDir: tmp,
      tz: 'Asia/Kolkata',
      fetch: async (url, opts) => {
        if (String(url).includes('/sleep/dataPoints?')) retrySleepUrl = String(url);
        return mockFetch(url, opts);
      },
      now: () => nowMs + 60000,
      sleep: async () => {},
      env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
      mergeReal: () => {},
      saveIntraday: () => 0,
      getAccount: () => boundAccount,
      setAccount: (a) => { boundAccount = a; },
      hasRealData: () => hasReal,
      getClearGeneration: () => clearGen,
    });
    const retryRes = await connRetry.sync({ days: 14, intradayDays: 0 });
    assert.equal(retryRes.ok, true);
    const filterParam = new URL(retrySleepUrl).searchParams.get('filter') || '';
    const mStart = filterParam.match(/>=\s*"([^"]+)"/);
    assert.ok(mStart, `expected sleep start timestamp in ${filterParam}`);
    assert.ok(Date.parse(mStart[1]) <= Date.parse(`${failedWin.fromDay}T00:00:00+05:30`), `expected retry sleep query to start at/before ${failedWin.fromDay} IST, got ${mStart[1]}`);
    assert.equal(connRetry.info().failedSync, null, 'successful retry must clear failedSync');

    // Mid-sync clear-data aborts merge cleanly
    let mergedAfterClear = false;
    const connClear = gh.createConnector({
      dataDir: tmp,
      fetch: async (url, opts) => {
        if (String(url).includes('/sleep/dataPoints?')) clearGen++;
        return mockFetch(url, opts);
      },
      now: () => nowMs,
      sleep: async () => {},
      env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
      mergeReal: () => { mergedAfterClear = true; },
      saveIntraday: () => 0,
      getAccount: () => boundAccount,
      setAccount: (a) => { boundAccount = a; },
      hasRealData: () => hasReal,
      getClearGeneration: () => clearGen,
    });
    const aborted = await connClear.sync({ days: 2, intradayDays: 0 });
    assert.equal(aborted.aborted, true);
    assert.equal(mergedAfterClear, false, 'mid-sync clear must prevent stale merge');

    // 5) P0 + P1 sync performance & HR reliability guarantees:
    //    - 90d sync recovers HR from 7+ days ago (including exact 7d boundary), uses 90d rollups for steps/distance/AZM/sedentary + rollup pagination
    //    - Second sync skips already-covered historical HR days & bounds retries on empty HR days
    //    - Routine auto sync skips fresh overnight-only metrics via watermarks (drastically fewer requests)
    //    - 3 concurrent 401s share a single deduplicated token refresh
    {
      const savedDays = new Set();
      const fetchedHrDays = [];
      let mergedDays = {};
      const hourlyWindows = [];
      let stepsRollupCalls = 0;
      let stepsRollupPaged = false;
      const rollupCounts = { distance: 0, 'active-zone-minutes': 0, 'sedentary-period': 0 };
      const connPerf = gh.createConnector({
        dataDir: tmp,
        tz: 'Asia/Kolkata',
        fetch: async (url, opts) => {
          const u = String(url);
          for (const rk of Object.keys(rollupCounts)) {
            if (u.includes(`/dataTypes/${rk}/dataPoints:dailyRollUp`)) rollupCounts[rk]++;
          }
          if (u.includes('/dataTypes/steps/dataPoints:rollUp')) {
            const body = JSON.parse(opts.body);
            assert.equal(body.windowSize, '3600s');
            hourlyWindows.push([body.range.startTime, body.range.endTime]);
            return jsonRes({
              rollupDataPoints: [{ startTime: body.range.startTime, endTime: new Date(Date.parse(body.range.startTime) + 3600000).toISOString(), steps: { countSum: '42' } }],
            });
          }
          if (u.includes('/dataTypes/steps/dataPoints:dailyRollUp')) {
            stepsRollupCalls++;
            const body = JSON.parse(opts.body);
            if (!body.pageToken) {
              return jsonRes({
                rollupDataPoints: [{ civilStartTime: { date: { year: 2026, month: 9, day: 12 } }, steps: { countSum: '9100' } }],
                nextPageToken: 'rollup-page-2',
              });
            }
            stepsRollupPaged = true;
            return jsonRes({
              rollupDataPoints: [{ civilStartTime: { date: { year: 2026, month: 9, day: 11 } }, steps: { countSum: '8200' } }],
            });
          }
          if (u.includes('/dataTypes/heart-rate/dataPoints?')) {
            const filter = new URL(u).searchParams.get('filter') || '';
            const mLo = filter.match(/>=\s*"([^"]+)"/);
            const mHi = filter.match(/<\s*"([^"]+)"/);
            const startMs = mLo ? Date.parse(mLo[1]) : 0;
            const endMs = mHi ? Date.parse(mHi[1]) : (startMs + 86400 * 1000);
            const pts = [];
            for (let cur = startMs; cur < endMs; cur += 86400 * 1000) {
              // IST is UTC+05:30: add 5.5h + 60s to convert IST midnight UTC string back to YYYY-MM-DD
              const d = new Date(cur + (5.5 * 3600 + 60) * 1000).toISOString().slice(0, 10);
              fetchedHrDays.push(d);
              // Make 2026-09-08 genuinely empty (non-wear, inside the 14d routine audit window) and all other days have band HR
              if (d === '2026-09-08') continue;
              const sampleIso = new Date(cur + 8 * 3600 * 1000).toISOString();
              pts.push({ dataSource: { platform: 'GOOGLE_FITBIT' }, heartRate: { sampleTime: { physicalTime: sampleIso }, beatsPerMinute: '66' } });
            }
            return jsonRes({ dataPoints: pts });
          }
          return mockFetch(url, opts);
        },
        now: () => nowMs,
        sleep: async () => {},
        env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
        mergeReal: (parsed) => { Object.assign(mergedDays, parsed.days || {}); },
        saveIntraday: (_d, map) => { for (const k of Object.keys(map)) savedDays.add(k); return Object.keys(map).length; },
        listIntraday: () => [...savedDays].sort(),
        getAccount: () => boundAccount,
        setAccount: (a) => { boundAccount = a; },
        hasRealData: () => hasReal,
        getClearGeneration: () => clearGen,
      });

      // Full 90d sync with progressive background HR: Phase 1 returns fast with newest 14d HR, Phase 2 completes remaining 76d!
      const r90 = await connPerf.sync({ days: 90, intradayDays: 90 });
      assert.equal(r90.ok, true);
      assert.equal(hourlyWindows.length, 1, '90-day hourly steps rollUp must fit in 1×90d window');
      assert.equal(hourlyWindows[0][0], '2026-06-14T18:30:00.000Z', '90 inclusive days from local midnight');
      assert.equal(mergedDays['2026-06-15'].steps_hourly[0], 42);
      assert.equal(stepsRollupCalls, 2, '90-day steps rollup must use 1×90d chunk (+1 paginated page), not 7×14d chunks');
      assert.equal(rollupCounts.distance, 1, '90-day distance rollup must use 1×90d chunk');
      assert.equal(rollupCounts['active-zone-minutes'], 1, '90-day active-zone-minutes rollup must use 1×90d chunk');
      assert.equal(rollupCounts['sedentary-period'], 1, '90-day sedentary-period rollup must use 1×90d chunk');
      assert.equal(stepsRollupPaged, true, 'dailyRollUp must follow nextPageToken');
      assert.equal(mergedDays['2026-09-12'].steps, 9100, 'page 1 rollup steps must map');
      assert.equal(mergedDays['2026-09-11'].steps, 8200, 'page 2 paginated rollup steps must map');
      assert.ok(fetchedHrDays.includes('2026-09-05'), 'Phase 1 HR sync must immediately recover 7 days prior (2026-09-05 on 2026-09-12)');
      assert.equal(r90.backgroundHrPending, 76, 'remaining 76 older HR days must offload to progressive background backfill');
      // Wait for background HR backfill to finish in synthetic 0ms clock
      for (let i = 0; i < 40 && connPerf.info().hrBackfill; i++) await new Promise((r) => setTimeout(r, 15));
      assert.equal(connPerf.info().hrBackfill, null, 'background HR backfill finishes cleanly');
      assert.ok(fetchedHrDays.includes('2026-06-15'), 'background HR backfill must reach 89 days prior (2026-06-15)');

      // Routine 15-min auto sync right after: skips fresh overnight metrics & already-covered historical HR!
      let autoReqCount = 0;
      const autoSkippedUrls = [];
      let emptyDayAttempts = 1; // attempt 1 already happened during r90 for 2026-09-08
      const extractHrDay = (u) => {
        const filter = new URL(u).searchParams.get('filter') || '';
        const m = filter.match(/>=\s*"([^"]+)"/);
        const startMs = m ? Date.parse(m[1]) : 0;
        return startMs ? new Date(startMs + (5.5 * 3600 + 60) * 1000).toISOString().slice(0, 10) : '';
      };
      const autoStepStarts = [];
      const connAuto = gh.createConnector({
        dataDir: tmp,
        tz: 'Asia/Kolkata',
        fetch: async (url, opts) => {
          autoReqCount++;
          const u = String(url);
          autoSkippedUrls.push(u);
          if (u.includes('/dataTypes/steps/dataPoints:rollUp')) {
            const st = JSON.parse(opts.body).range.startTime;
            autoStepStarts.push(new Date(Date.parse(st) + (5.5 * 3600 + 60) * 1000).toISOString().slice(0, 10));
          }
          if (u.includes('/dataTypes/heart-rate/dataPoints?')) {
            if (extractHrDay(u) === '2026-09-08') emptyDayAttempts++;
            return jsonRes({ dataPoints: [] });
          }
          return mockFetch(url, opts);
        },
        now: () => nowMs + 15 * 60 * 1000,
        sleep: async () => {},
        env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
        mergeReal: () => {},
        saveIntraday: () => 0,
        listIntraday: () => [...savedDays].sort(),
        getAccount: () => boundAccount,
        setAccount: (a) => { boundAccount = a; },
        hasRealData: () => hasReal,
        getClearGeneration: () => clearGen,
      });
      const rAuto = await connAuto.sync({ days: 7, auto: true });
      assert.equal(rAuto.ok, true);
      assert.deepEqual(autoStepStarts, ['2026-09-11'], 'routine hourly refresh starts yesterday');
      assert.equal(emptyDayAttempts, 2, 'in-range empty historical day 2026-09-08 retried on attempt 2');
      assert.ok(autoReqCount <= 11, `expected routine 15m auto-sync <= 11 requests (down from 21+), got ${autoReqCount}`);
      assert.ok(!autoSkippedUrls.some((u) => u.includes('/daily-resting-heart-rate/')), 'fresh overnight RHR skipped on 15m auto tick');
      assert.ok(!autoSkippedUrls.some((u) => u.includes('/pairedDevices')), 'fresh pairedDevices skipped on 15m auto tick');

      // Bounded retries on in-range empty historical day 2026-09-08 (attempt 3 hits cap, 4th skips it!).
      await connAuto.sync({ days: 7, auto: true }); // attempt 3
      assert.equal(emptyDayAttempts, 3, 'in-range empty historical day 2026-09-08 retried on attempt 3');
      const fourthHrDays = [];
      const connAuto4 = gh.createConnector({
        dataDir: tmp,
        tz: 'Asia/Kolkata',
        fetch: async (url, opts) => {
          const u = String(url);
          if (u.includes('/dataTypes/heart-rate/dataPoints?')) {
            fourthHrDays.push(extractHrDay(u));
            return jsonRes({ dataPoints: [] });
          }
          return mockFetch(url, opts);
        },
        now: () => nowMs + 30 * 60 * 1000,
        sleep: async () => {},
        env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
        mergeReal: () => {},
        saveIntraday: () => 0,
        listIntraday: () => [...savedDays].sort(),
        getAccount: () => boundAccount,
        setAccount: (a) => { boundAccount = a; },
        hasRealData: () => hasReal,
        getClearGeneration: () => clearGen,
      });
      await connAuto4.sync({ days: 7, auto: true });
      assert.ok(!fourthHrDays.includes('2026-09-08'),
        'in-range empty historical HR day 2026-09-08 must stop retrying after 3 attempts');

      // Single-flight deduplicated token refresh under concurrent staggered 401s with token rotation!
      let tokenPostCount = 0;
      let apiHitCount = 0;
      const connDedup = gh.createConnector({
        dataDir: tmp,
        fetch: async (url, opts) => {
          const u = String(url);
          if (u === 'https://oauth2.googleapis.com/token') {
            tokenPostCount++;
            await new Promise((r) => setTimeout(r, 20));
            return jsonRes({ access_token: `tok-dedup-fresh-${tokenPostCount}`, refresh_token: `ref-dedup-${tokenPostCount}`, expires_in: 3600 });
          }
          apiHitCount++;
          // Stagger first 401 responses so worker 2/3 see 401 AFTER worker 1 already saved fresh token!
          if (!String(opts?.headers?.authorization || '').startsWith('Bearer tok-dedup-fresh-')) {
            if (apiHitCount > 1) await new Promise((r) => setTimeout(r, 35));
            return jsonRes({ error: { message: 'expired' } }, 401);
          }
          return mockFetch(url, opts);
        },
        now: () => nowMs,
        sleep: async () => {},
        env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
        mergeReal: () => {},
        saveIntraday: () => 0,
        getAccount: () => boundAccount,
        setAccount: (a) => { boundAccount = a; },
        hasRealData: () => hasReal,
        getClearGeneration: () => clearGen,
      });
      const dedupRes = await connDedup.sync({ days: 2, intradayDays: 0 });
      assert.equal(dedupRes.ok, true);
      assert.equal(tokenPostCount, 1, `expected 1 shared token refresh across staggered concurrent 401s, got ${tokenPostCount}`);
      assert.equal(connDedup.info().revoked, false, 'staggered concurrent 401s must never falsely revoke grant');
      assert.ok(apiHitCount > 5);

      // Failed HR date 75 days old must NEVER disappear from failedSync under a capped routine auto-sync!
      const authPath2 = path.join(tmp, 'google-health-auth.json');
      const a75 = JSON.parse(fs.readFileSync(authPath2, 'utf8'));
      a75.failedSync = { fromDay: '2026-06-29', toDay: '2026-09-12', metrics: ['heart-rate'], windows: { 'heart-rate': { fromDay: '2026-06-29', toDay: '2026-09-12', dates: ['2026-06-29'] } }, at: new Date(nowMs).toISOString() };
      fs.writeFileSync(authPath2, JSON.stringify(a75), { mode: 0o600 });
      const tried75 = [];
      const conn75 = gh.createConnector({
        dataDir: tmp,
        fetch: async (url, opts) => {
          const u = String(url);
          if (u.includes('/dataTypes/heart-rate/dataPoints?')) {
            const filter = new URL(u).searchParams.get('filter') || '';
            const m = filter.match(/>=\s*"([^"]+)"/);
            const startMs = m ? Date.parse(m[1]) : 0;
            const d = startMs ? new Date(startMs + (5.5 * 3600 + 60) * 1000).toISOString().slice(0, 10) : '';
            tried75.push(d);
            const sampleIso = new Date(startMs + 8 * 3600 * 1000).toISOString();
            return jsonRes({ dataPoints: [{ dataSource: { platform: 'GOOGLE_FITBIT' }, heartRate: { sampleTime: { physicalTime: sampleIso }, beatsPerMinute: '65' } }] });
          }
          return mockFetch(url, opts);
        },
        now: () => nowMs + 45 * 60 * 1000,
        sleep: async () => {},
        env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
        mergeReal: () => {},
        saveIntraday: (_d, map) => { for (const k of Object.keys(map)) savedDays.add(k); return Object.keys(map).length; },
        listIntraday: () => [...savedDays].sort(),
        getAccount: () => boundAccount,
        setAccount: (a) => { boundAccount = a; },
        hasRealData: () => hasReal,
        getClearGeneration: () => clearGen,
      });
      await conn75.sync({ days: 7, auto: true });
      assert.ok(tried75.includes('2026-06-29'), 'prioritized failed HR date 75d ago must be retried on routine auto-sync');
      assert.equal(conn75.info().failedSync, null, 'failedSync clears once failed HR date succeeds');

      // 6-hour audit must actually fire after 6h even after repeated 15m auto-syncs!
      let sixHourStepsFrom = null;
      const conn6h = gh.createConnector({
        dataDir: tmp,
        fetch: async (url, opts) => {
          const u = String(url);
          if (u.includes('/dataTypes/steps/dataPoints:dailyRollUp')) {
            const b = JSON.parse(opts.body);
            const dt = b.range && b.range.start && b.range.start.date;
            if (dt) sixHourStepsFrom = `${dt.year}-${String(dt.month).padStart(2, '0')}-${String(dt.day).padStart(2, '0')}`;
          }
          return mockFetch(url, opts);
        },
        now: () => nowMs + 7 * 3600 * 1000, // > 6h after initial audit!
        sleep: async () => {},
        env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
        mergeReal: () => {},
        saveIntraday: () => 0,
        listIntraday: () => [...savedDays].sort(),
        getAccount: () => boundAccount,
        setAccount: (a) => { boundAccount = a; },
        hasRealData: () => hasReal,
        getClearGeneration: () => clearGen,
      });
      await conn6h.sync({ days: 7, auto: true });
      assert.equal(sixHourStepsFrom, '2026-09-06', '6-hour full 7-day audit must fire after 6h despite intervening 15m ticks');
    }

    // Regression: disconnect during same-grant refresh-token rotation + legacy sub backfill must revoke BOTH tokens and clear grant
    {
      const tmpDisc = fs.mkdtempSync(path.join(os.tmpdir(), 'airhealth-disc-rot-'));
      try {
        const authPath = path.join(tmpDisc, 'google-health-auth.json');
        fs.writeFileSync(authPath, JSON.stringify({
          clientId: 'cid', clientSecret: 'csec',
          sub: null, email: 'rot@example.com', grantId: 'gid-rot-1',
          accessToken: 'at-old', refreshToken: 'rt-1', expiresAt: Math.floor(nowMs / 1000) + 3600,
        }));
        let releaseRevoke;
        const revokeGate = new Promise((r) => { releaseRevoke = r; });
        const revoked = [];
        const connDisc = gh.createConnector({
          dataDir: tmpDisc,
          fetch: async (url, opts) => {
            if (String(url).includes('oauth2.googleapis.com/revoke')) {
              const tok = new URLSearchParams(String(opts?.body || '')).get('token');
              revoked.push(tok);
              if (tok === 'rt-1') await revokeGate;
              return { ok: true, status: 200, text: async () => '{}' };
            }
            return { ok: true, status: 200, text: async () => '{}' };
          },
          now: () => nowMs,
          sleep: async () => {},
          env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
        });
        const discP = connDisc.disconnect();
        await new Promise((r) => setTimeout(r, 10));
        // Simulate same-grant refresh token rotation + legacy sub backfill while revoke is in flight
        const cur = JSON.parse(fs.readFileSync(authPath, 'utf8'));
        fs.writeFileSync(authPath, JSON.stringify({ ...cur, sub: 'sub-backfilled', refreshToken: 'rt-2-rotated' }));
        releaseRevoke();
        const res = await discP;
        assert.equal(res.connected, false, 'disconnect must clear grant even if sub backfilled & refreshToken rotated on same grantId');
        assert.deepEqual(revoked, ['rt-1', 'rt-2-rotated'], 'disconnect must also revoke rotated refresh token on same grant');
      } finally { fs.rmSync(tmpDisc, { recursive: true, force: true }); }
    }

    // Regression: disconnect of legacy grant (no grantId/connectedAt) must NOT erase a brand-new OAuth grant reusing refreshToken
    {
      const tmpDisc2 = fs.mkdtempSync(path.join(os.tmpdir(), 'airhealth-disc-legacy-'));
      try {
        const authPath = path.join(tmpDisc2, 'google-health-auth.json');
        fs.writeFileSync(authPath, JSON.stringify({
          clientId: 'cid', clientSecret: 'csec',
          email: 'legacy@example.com',
          accessToken: 'at-old', refreshToken: 'rt-shared', expiresAt: Math.floor(nowMs / 1000) + 3600,
        }));
        let releaseRevoke;
        const revokeGate = new Promise((r) => { releaseRevoke = r; });
        const connDisc2 = gh.createConnector({
          dataDir: tmpDisc2,
          fetch: async (url) => {
            if (String(url).includes('oauth2.googleapis.com/revoke')) {
              await revokeGate;
              return { ok: true, status: 200, text: async () => '{}' };
            }
            return { ok: true, status: 200, text: async () => '{}' };
          },
          now: () => nowMs,
          sleep: async () => {},
          env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
        });
        const discP = connDisc2.disconnect();
        await new Promise((r) => setTimeout(r, 10));
        // Simulate a brand-new OAuth connection (with fresh grantId) reusing the same refresh token during revoke
        fs.writeFileSync(authPath, JSON.stringify({
          clientId: 'cid', clientSecret: 'csec',
          sub: 'sub-new', email: 'new@example.com', grantId: 'gid-new-oauth',
          accessToken: 'at-new', refreshToken: 'rt-shared', expiresAt: Math.floor(nowMs / 1000) + 3600,
        }));
        releaseRevoke();
        const res = await discP;
        assert.equal(res.connected, true, 'legacy disconnect must NOT erase a brand-new OAuth grant that reused refreshToken');
        assert.equal(res.email, 'new@example.com');
      } finally { fs.rmSync(tmpDisc2, { recursive: true, force: true }); }
    }

    // Regression: legacy migration assigning grantId during disconnect (with or without connectedAt) still clears credentials
    for (const withConnectedAt of [false, true]) {
      const tmpMig = fs.mkdtempSync(path.join(os.tmpdir(), 'airhealth-disc-mig-'));
      try {
        const authPath = path.join(tmpMig, 'google-health-auth.json');
        const initial = {
          clientId: 'cid', clientSecret: 'csec', email: 'leg@example.com',
          accessToken: 'at-leg', refreshToken: 'rt-leg', expiresAt: Math.floor(nowMs / 1000) + 3600,
          ...(withConnectedAt ? { connectedAt: '2026-09-01T00:00:00.000Z' } : {}),
        };
        fs.writeFileSync(authPath, JSON.stringify(initial));
        let releaseRevoke;
        const revokeGate = new Promise((r) => { releaseRevoke = r; });
        const connDiscMig = gh.createConnector({
          dataDir: tmpMig,
          fetch: async (url) => {
            if (String(url).includes('oauth2.googleapis.com/revoke')) {
              await revokeGate;
              return { ok: true, status: 200, text: async () => '{}' };
            }
            return { ok: true, status: 200, text: async () => '{}' };
          },
          now: () => nowMs,
          sleep: async () => {},
          env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
        });
        const discP = connDiscMig.disconnect();
        await new Promise((r) => setTimeout(r, 10));
        // Simulate concurrent legacy backfill writing grantId + legacyMigratedFrom while revoke is in flight
        fs.writeFileSync(authPath, JSON.stringify({
          ...initial,
          grantId: 'gid-migrated-1',
          legacyMigratedFrom: withConnectedAt ? initial.connectedAt : initial.refreshToken,
        }));
        releaseRevoke();
        const res = await discP;
        assert.equal(res.connected, false, `disconnect must clear legacy grant migrated during revoke (connectedAt=${withConnectedAt})`);
      } finally { fs.rmSync(tmpMig, { recursive: true, force: true }); }
    }

    // Regression: canceled BG request receiving HTTP 429 Retry-After must still enforce cooldown on replacement sync
    {
      const tmp429 = fs.mkdtempSync(path.join(os.tmpdir(), 'airhealth-429-cancel-'));
      try {
        const authPath = path.join(tmp429, 'google-health-auth.json');
        fs.writeFileSync(authPath, JSON.stringify({
          clientId: 'cid', clientSecret: 'csec',
          sub: 'sub-429', email: 'r429@example.com', grantId: 'gid-429-1',
          accessToken: 'at-429', refreshToken: 'rt-429', expiresAt: Math.floor(nowMs / 1000) + 3600,
        }));
        let virtNow = nowMs;
        const sleeps = [];
        let releaseBgHr;
        const bgHrGate = new Promise((r) => { releaseBgHr = r; });
        let bgHitOnce = false;
        let acct429 = { provider: 'google', sub: 'sub-429', email: 'r429@example.com' };
        const conn429 = gh.createConnector({
          dataDir: tmp429,
          tz: 'Asia/Kolkata',
          fetch: async (url, opts) => {
            const u = String(url);
            if (u.includes('/dataTypes/heart-rate/dataPoints?')) {
              const filter = new URL(u).searchParams.get('filter') || '';
              // Hold the background HR window covering day 15 (2026-08-29) and return 429 Retry-After: 60 after replacement sync cancels BG
              const mLo = filter.match(/>=\s*"([^"]+)"/);
              const mHi = filter.match(/<\s*"([^"]+)"/);
              const loMs = mLo ? Date.parse(mLo[1]) : 0;
              const hiMs = mHi ? Date.parse(mHi[1]) : 0;
              const day15Ms = Date.parse('2026-08-28T18:30:00.000Z');
              if (!bgHitOnce && loMs <= day15Ms && hiMs > day15Ms) {
                bgHitOnce = true;
                await bgHrGate;
                return { ok: false, status: 429, headers: new Headers({ 'retry-after': '60' }), text: async () => '{}', body: { cancel: async () => {} } };
              }
              return jsonRes({ dataPoints: [] });
            }
            return mockFetch(url, opts);
          },
          now: () => virtNow,
          sleep: async (ms) => { sleeps.push(ms); virtNow += ms; },
          env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
          mergeReal: () => {},
          saveIntraday: () => 0,
          listIntraday: () => [],
          getAccount: () => acct429,
          setAccount: (a) => { acct429 = a; },
          hasRealData: () => true,
          getClearGeneration: () => 0,
        });
        const firstSync = await conn429.sync({ days: 20, intradayDays: 20 });
        assert.equal(firstSync.backgroundHrPending, 6);
        for (let i = 0; i < 40 && !bgHitOnce; i++) await new Promise((r) => setTimeout(r, 10));
        assert.equal(bgHitOnce, true, 'background HR worker started');
        sleeps.length = 0;
        // Start replacement sync (cancels BG worker), then release BG's 429 Retry-After: 60 response
        const repP = conn429.sync({ days: 2, intradayDays: 0 });
        releaseBgHr();
        await new Promise((r) => setTimeout(r, 15));
        await repP;
        assert.ok(sleeps.some((ms) => ms >= 60000), `expected replacement sync to honor full 60s Retry-After from canceled BG 429, sleeps=${JSON.stringify(sleeps)}`);
      } finally { fs.rmSync(tmp429, { recursive: true, force: true }); }
    }

    // Regression: partial today HR coverage (complete: false) is re-fetched once historical, and pendingHrDates resumes after restart
    {
      const tmpCov = fs.mkdtempSync(path.join(os.tmpdir(), 'airhealth-hr-cov-'));
      try {
        const authPath = path.join(tmpCov, 'google-health-auth.json');
        fs.writeFileSync(authPath, JSON.stringify({
          clientId: 'cid', clientSecret: 'csec',
          sub: 'sub-cov', email: 'cov@example.com', grantId: 'gid-cov-1',
          accessToken: 'at-cov', refreshToken: 'rt-cov', expiresAt: Math.floor(nowMs / 1000) + 86400 * 5,
        }));
        const diskHr = new Set();
        let curNow = nowMs; // 2026-09-12
        const hrFetched = [];
        let covAcct = { provider: 'google', sub: 'sub-cov', email: 'cov@example.com' };
        const makeCovConn = () => gh.createConnector({
          dataDir: tmpCov,
          tz: 'Asia/Kolkata',
          fetch: async (url, opts) => {
            const u = String(url);
            if (u.includes('/dataTypes/heart-rate/dataPoints?')) {
              const filter = new URL(u).searchParams.get('filter') || '';
              const mLo = filter.match(/>=\s*"([^"]+)"/);
              const mHi = filter.match(/<\s*"([^"]+)"/);
              const startMs = mLo ? Date.parse(mLo[1]) : 0;
              const endMs = mHi ? Date.parse(mHi[1]) : (startMs + 86400 * 1000);
              const pts = [];
              for (let cur = startMs; cur < endMs; cur += 86400 * 1000) {
                const d = new Date(cur + (5.5 * 3600 + 60) * 1000).toISOString().slice(0, 10);
                hrFetched.push(d);
                const sampleIso = new Date(cur + 8 * 3600 * 1000).toISOString();
                pts.push({ dataSource: { platform: 'GOOGLE_FITBIT' }, heartRate: { sampleTime: { physicalTime: sampleIso }, beatsPerMinute: '64' } });
              }
              return jsonRes({ dataPoints: pts });
            }
            return mockFetch(url, opts);
          },
          now: () => curNow,
          sleep: async () => {},
          env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
          mergeReal: () => {},
          saveIntraday: (_d, map) => { for (const k of Object.keys(map)) diskHr.add(k); return Object.keys(map).length; },
          listIntraday: () => [...diskHr].sort(),
          getAccount: () => covAcct,
          setAccount: (a) => { covAcct = a; },
          hasRealData: () => true,
          getClearGeneration: () => 0,
        });
        const c1 = makeCovConn();
        await c1.sync({ days: 2, intradayDays: 1 }); // fetches only 2026-09-12 (today -> complete: false)
        const savedAfterDay1 = JSON.parse(fs.readFileSync(authPath, 'utf8'));
        assert.equal(savedAfterDay1.hrCoverage['2026-09-12'].complete, false, 'today HR must be recorded as incomplete');
        // Jump 3 days forward (2026-09-15): 2026-09-12 is now historical (outside recent 2d), so it MUST be re-fetched & marked complete!
        curNow = nowMs + 3 * 86400 * 1000;
        hrFetched.length = 0;
        // Also seed an interrupted pendingHrDates entry (2026-08-20) to verify persistence across restart
        savedAfterDay1.pendingHrDates = ['2026-08-20'];
        fs.writeFileSync(authPath, JSON.stringify(savedAfterDay1));
        const c2 = makeCovConn();
        await c2.sync({ days: 7, auto: true });
        assert.ok(hrFetched.includes('2026-09-12'), 'incomplete partial today HR day must be re-fetched once historical');
        assert.ok(hrFetched.includes('2026-08-20'), 'interrupted pendingHrDates must resume automatically on next sync');
        const savedAfterDay4 = JSON.parse(fs.readFileSync(authPath, 'utf8'));
        assert.equal(savedAfterDay4.hrCoverage['2026-09-12'].complete, true, 're-fetched historical day must now be marked complete');
        assert.equal(savedAfterDay4.pendingHrDates, null, 'completed pendingHrDates must clear');
      } finally { fs.rmSync(tmpCov, { recursive: true, force: true }); }
    }

    // Regression: replacement sync joining a canceled background refresh must NOT inherit "aborted"
    {
      const tmpRef = fs.mkdtempSync(path.join(os.tmpdir(), 'airhealth-shared-ref-'));
      try {
        const authPath = path.join(tmpRef, 'google-health-auth.json');
        fs.writeFileSync(authPath, JSON.stringify({
          clientId: 'cid', clientSecret: 'csec',
          sub: 'sub-ref', email: 'ref@example.com', grantId: 'gid-ref-1',
          accessToken: 'at-exp', refreshToken: 'rt-ref', expiresAt: Math.floor(nowMs / 1000) - 60,
        }));
        let releaseTok;
        const tokGate = new Promise((r) => { releaseTok = r; });
        const connRef = gh.createConnector({
          dataDir: tmpRef,
          fetch: async (url) => {
            if (String(url).includes('oauth2.googleapis.com/token')) {
              await tokGate;
              return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'at-fresh', expires_in: 3600 }) };
            }
            return { ok: true, status: 200, text: async () => '{}' };
          },
          now: () => nowMs,
          sleep: async () => {},
          env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
        });
        let bgCanceled = false;
        const bgP = connRef.getAccessToken({ isCanceled: () => bgCanceled });
        await new Promise((r) => setTimeout(r, 10));
        bgCanceled = true; // BG worker gets canceled while refresh is in flight
        const fgP = connRef.getAccessToken({ isCanceled: () => false }); // Replacement foreground sync joins shared refresh
        releaseTok();
        const fgTok = await fgP;
        assert.equal(fgTok, 'at-fresh', 'replacement sync joining shared refresh must succeed cleanly');
        await assert.rejects(bgP, (e) => e && e.code === 'aborted', 'canceled BG caller must still throw aborted');
      } finally { fs.rmSync(tmpRef, { recursive: true, force: true }); }
    }

    // Regression: double-401 API revocation (valid token -> 401 -> refresh succeeds -> 401 again) must mark revoked & lastReport.partial = true
    {
      const tmpRev = fs.mkdtempSync(path.join(os.tmpdir(), 'airhealth-bg-rev-'));
      try {
        const authPath = path.join(tmpRev, 'google-health-auth.json');
        fs.writeFileSync(authPath, JSON.stringify({
          clientId: 'cid', clientSecret: 'csec',
          sub: 'sub-rev', email: 'rev@example.com', grantId: 'gid-rev-1',
          accessToken: 'at-valid-1', refreshToken: 'rt-rev', expiresAt: Math.floor(nowMs / 1000) + 3600,
          lastReport: { at: new Date(nowMs).toISOString(), partial: false, errors: {} },
        }));
        let revAcct = { provider: 'google', sub: 'sub-rev', email: 'rev@example.com' };
        let tokenRefreshes = 0;
        let api401s = 0;
        const connRev = gh.createConnector({
          dataDir: tmpRev,
          fetch: async (url) => {
            const u = String(url);
            if (u === 'https://oauth2.googleapis.com/token') {
              tokenRefreshes++;
              return jsonRes({ access_token: `at-valid-refreshed-${tokenRefreshes}`, expires_in: 3600 });
            }
            api401s++;
            return jsonRes({ error: { status: 'UNAUTHENTICATED' } }, 401);
          },
          now: () => nowMs,
          sleep: async () => {},
          env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
          mergeReal: () => {},
          saveIntraday: () => 0,
          getAccount: () => revAcct,
          setAccount: (a) => { revAcct = a; },
          hasRealData: () => true,
          getClearGeneration: () => 0,
        });
        await assert.rejects(connRev.sync({ days: 2, intradayDays: 0 }), (e) => e && e.code === 'auth_revoked');
        assert.ok(tokenRefreshes >= 1, 'double-401 test must exercise token refresh between API 401s');
        assert.ok(api401s >= 2, 'double-401 test must hit API 401 before and after refresh');
        const infoRev = connRev.info();
        assert.equal(infoRev.revoked, true);
        assert.equal(infoRev.lastReport.partial, true, 'double-401 revocation must set lastReport.partial = true');
      } finally { fs.rmSync(tmpRev, { recursive: true, force: true }); }
    }

    // 6) 10WH resilience & throughput regressions:
    //    - Circuit breaker aborts remaining tasks & skips Phase 5 HR after 3 consecutive network failures
    //    - Incremental HR cursor merges cleanly & finalized yesterday is skipped past 01:00 local
    //    - 14-day HR window packing packs contiguous dates newest-first
    //    - Auto-sync skips active hrBackfill; manual 90d chains behind in-flight 7d auto-sync
    {
      // 6a) packDateWindows, adaptive pickHrWindowDays & mergeHeartRateDayIncremental
      const packed = gh.packDateWindows(['2026-09-01', '2026-09-02', '2026-09-03', '2026-09-05', '2026-09-06'], 14);
      assert.deepEqual(packed, [['2026-09-05', '2026-09-06'], ['2026-09-01', '2026-09-02', '2026-09-03']]);
      assert.equal(gh.pickHrWindowDays({}), 1, 'cold first sync must use 1-day parallel windows');
      assert.equal(gh.pickHrWindowDays({ '2026-09-12': { state: 'ok', samples: 38900 } }), 1, 'dense 2s/5s Fitbit wearable must stay 1-day parallel');
      assert.equal(gh.pickHrWindowDays({ '2026-09-12': { state: 'ok', samples: 1440 } }), 6, '1-min wearable packs 6 days per page');
      assert.equal(gh.pickHrWindowDays({ '2026-09-12': { state: 'ok', samples: 400 } }), 14, 'sparse wearable packs up to 14 days');

      const baseHr = gh.mapHeartRateDay('2026-09-12', [
        { dataSource: { platform: 'FITBIT' }, heartRate: { sampleTime: { physicalTime: '2026-09-11T19:00:00Z' }, beatsPerMinute: 60 } }, // 00:30 IST
        { dataSource: { platform: 'FITBIT' }, heartRate: { sampleTime: { physicalTime: '2026-09-11T20:00:00Z' }, beatsPerMinute: 65 } }, // 01:30 IST
      ], null, 'Asia/Kolkata');
      const overlapStart = Date.parse('2026-09-11T19:58:00Z') / 1000;
      const mergedInc = gh.mergeHeartRateDayIncremental('2026-09-12', baseHr.intraday, [
        { dataSource: { platform: 'FITBIT' }, heartRate: { sampleTime: { physicalTime: '2026-09-11T20:00:00Z' }, beatsPerMinute: 67 } },
        { dataSource: { platform: 'FITBIT' }, heartRate: { sampleTime: { physicalTime: '2026-09-11T20:10:00Z' }, beatsPerMinute: 80 } }, // 01:40 IST
      ], null, 'Asia/Kolkata', overlapStart);
      assert.equal(mergedInc.status, 'ok');
      assert.equal(mergedInc.mapped.intraday.avg[30], 60, 'earlier minute before overlap must be preserved');
      assert.equal(mergedInc.mapped.intraday.avg[90], 67, 'overlapped minute must update cleanly');
      assert.equal(mergedInc.mapped.intraday.avg[100], 80, 'new minute must append cleanly');

      // 6b) Circuit breaker trips on consecutive network failures and skips Phase 5 HR
      const tmpCb = fs.mkdtempSync(path.join(os.tmpdir(), 'airhealth-cb-'));
      try {
        fs.writeFileSync(path.join(tmpCb, 'google-health-auth.json'), JSON.stringify({
          clientId: 'cid', clientSecret: 'csec', sub: 'sub-cb', email: 'cb@example.com', grantId: 'gid-cb-1',
          accessToken: 'at-cb', refreshToken: 'rt-cb', expiresAt: Math.floor(nowMs / 1000) + 3600,
          lastSyncAt: new Date(nowMs - 3600 * 1000).toISOString(),
        }));
        let cbAttempts = 0;
        let hrAttempted = false;
        const connCb = gh.createConnector({
          dataDir: tmpCb,
          tz: 'Asia/Kolkata',
          fetch: async (url) => {
            cbAttempts++;
            if (String(url).includes('/heart-rate/')) hrAttempted = true;
            throw new Error('ECONNRESET');
          },
          now: () => nowMs,
          sleep: async () => {},
          env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
          mergeReal: () => {},
          saveIntraday: () => 0,
          listIntraday: () => [],
          getAccount: () => ({ provider: 'google', sub: 'sub-cb', email: 'cb@example.com' }),
          setAccount: () => {},
          hasRealData: () => true,
          getClearGeneration: () => 0,
        });
        const cbRes = await connCb.sync({ days: 7 });
        assert.equal(cbRes.ok, false);
        assert.equal(cbRes.partial, true);
        assert.equal(cbRes.report.circuitBroken, true);
        assert.equal(hrAttempted, false, 'circuit breaker must skip Phase 5 HR when upstream is unreachable');
        assert.ok(cbAttempts <= 6, `expected <= 6 attempts before circuit breaker trips, got ${cbAttempts}`);
        assert.ok(connCb.info().failedSync && connCb.info().failedSync.metrics.includes('heart-rate'), 'skipped HR must remain queued in failedSync');
      } finally { fs.rmSync(tmpCb, { recursive: true, force: true }); }

      // 6c) Incremental HR cursor on 15-min auto-sync + skip finalized yesterday past 01:00 local
      const tmpInc = fs.mkdtempSync(path.join(os.tmpdir(), 'airhealth-inc-'));
      try {
        const t1Ms = Date.parse('2026-09-12T04:30:00Z'); // 10:00 IST (after 01:00 IST)
        let curIncMs = t1Ms;
        fs.writeFileSync(path.join(tmpInc, 'google-health-auth.json'), JSON.stringify({
          clientId: 'cid', clientSecret: 'csec', sub: 'sub-inc', email: 'inc@example.com', grantId: 'gid-inc-1',
          accessToken: 'at-inc', refreshToken: 'rt-inc', expiresAt: Math.floor(t1Ms / 1000) + 86400,
          lastSyncAt: new Date(t1Ms - 3600 * 1000).toISOString(),
        }));
        const hrFilters = [];
        const connInc = gh.createConnector({
          dataDir: tmpInc,
          tz: 'Asia/Kolkata',
          fetch: async (url, opts) => {
            const u = String(url);
            if (u.includes('/heart-rate/dataPoints?')) {
              const filter = new URL(u).searchParams.get('filter') || '';
              hrFilters.push(filter);
              const mLo = filter.match(/>=\s*"([^"]+)"/);
              const mHi = filter.match(/<\s*"([^"]+)"/);
              const loMs = mLo ? Date.parse(mLo[1]) : 0;
              const hiMs = mHi ? Date.parse(mHi[1]) : loMs;
              const pts = [];
              for (let ms = loMs + 60_000; ms < hiMs; ms += 600_000) {
                pts.push({ dataSource: { platform: 'FITBIT' }, heartRate: { sampleTime: { physicalTime: new Date(ms).toISOString() }, beatsPerMinute: 70 } });
              }
              return jsonRes({ dataPoints: pts });
            }
            return mockFetch(url, opts);
          },
          now: () => curIncMs,
          sleep: async () => {},
          env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
          mergeReal: () => {},
          getAccount: () => ({ provider: 'google', sub: 'sub-inc', email: 'inc@example.com' }),
          setAccount: () => {},
          hasRealData: () => true,
          getClearGeneration: () => 0,
        });
        await connInc.sync({ days: 14, intradayDays: 14 });
        hrFilters.length = 0;
        curIncMs = t1Ms + 15 * 60 * 1000; // 10:15 IST
        await connInc.sync({ days: 7, auto: true });
        assert.equal(hrFilters.length, 1, 'finalized yesterday past 01:00 IST must be skipped on routine auto-sync');
        const mLo2 = hrFilters[0].match(/>=\s*"([^"]+)"/);
        assert.ok(mLo2 && Date.parse(mLo2[1]) > Date.parse('2026-09-12T04:00:00Z'), `expected incremental cursor near 09:50 IST, got ${hrFilters[0]}`);
      } finally { fs.rmSync(tmpInc, { recursive: true, force: true }); }

      // 6d) Overlap races: auto-sync skips active hrBackfill, and manual 90d chains behind in-flight 7d auto-sync
      const tmpRace = fs.mkdtempSync(path.join(os.tmpdir(), 'airhealth-race-'));
      try {
        fs.writeFileSync(path.join(tmpRace, 'google-health-auth.json'), JSON.stringify({
          clientId: 'cid', clientSecret: 'csec', sub: 'sub-race', email: 'race@example.com', grantId: 'gid-race-1',
          accessToken: 'at-race', refreshToken: 'rt-race', expiresAt: Math.floor(nowMs / 1000) + 86400,
          lastSyncAt: new Date(nowMs - 3600 * 1000).toISOString(),
        }));
        let holdFirstAuto = true;
        let releaseFirstAuto;
        const firstAutoGate = new Promise((r) => { releaseFirstAuto = r; });
        let bgStarted = false;
        let releaseBg;
        const bgGate = new Promise((r) => { releaseBg = r; });
        const stepStarts = [];
        const connRace = gh.createConnector({
          dataDir: tmpRace,
          tz: 'Asia/Kolkata',
          fetch: async (url, opts) => {
            const u = String(url);
            if (u.includes('/steps/dataPoints:dailyRollUp')) {
              const b = JSON.parse(opts.body);
              stepStarts.push(b.range.start.date);
              if (holdFirstAuto) { holdFirstAuto = false; await firstAutoGate; }
            }
            if (u.includes('/heart-rate/dataPoints?')) {
              const filter = new URL(u).searchParams.get('filter') || '';
              const mLo = filter.match(/>=\s*"([^"]+)"/);
              if (mLo && Date.parse(mLo[1]) < Date.parse('2026-08-29T00:00:00Z') && !bgStarted) {
                bgStarted = true;
                await bgGate;
              }
            }
            return mockFetch(url, opts);
          },
          now: () => nowMs,
          sleep: async () => {},
          env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
          mergeReal: () => {},
          saveIntraday: () => 0,
          listIntraday: () => [],
          getAccount: () => ({ provider: 'google', sub: 'sub-race', email: 'race@example.com' }),
          setAccount: () => {},
          hasRealData: () => true,
          getClearGeneration: () => 0,
        });
        const pAuto7 = connRace.sync({ days: 7, auto: true });
        await new Promise((r) => setTimeout(r, 15));
        const pManual90 = connRace.sync({ days: 90, intradayDays: 90 });
        releaseFirstAuto();
        const [, resManual90] = await Promise.all([pAuto7, pManual90]);
        assert.ok(stepStarts.some((d) => d.month <= 6), 'manual 90d sync arriving during 7d auto-sync must chain and run 90d');
        assert.equal(resManual90.backgroundHrPending, 76);
        for (let i = 0; i < 40 && !bgStarted; i++) await new Promise((r) => setTimeout(r, 10));
        assert.equal(!!connRace.info().hrBackfill, true);
        const autoDuringBg = await connRace.sync({ days: 7, auto: true });
        assert.equal(autoDuringBg.skipped, true, 'auto-sync during active hrBackfill must skip cleanly');
        assert.equal(!!connRace.info().hrBackfill, true, 'hrBackfill must NOT be killed by auto-sync');
        releaseBg();
        for (let i = 0; i < 40 && connRace.info().hrBackfill; i++) await new Promise((r) => setTimeout(r, 10));
        assert.equal(connRace.info().hrBackfill, null);
      } finally { fs.rmSync(tmpRace, { recursive: true, force: true }); }
    }

    // 7) Deletion reconciliation: deleted workouts, sleep sessions, and daytime naps are pruned within the synced window
    //    without touching Takeout records, out-of-window records, or records when an endpoint fails.
    {
      const tmpRec = fs.mkdtempSync(path.join(os.tmpdir(), 'airhealth-reconcile-'));
      try {
        const prevDataDir = process.env.DATA_DIR;
        process.env.DATA_DIR = tmpRec;
        delete require.cache[require.resolve('../lib/store')];
        const storeMod = require('../lib/store');
        fs.writeFileSync(path.join(tmpRec, 'google-health-auth.json'), JSON.stringify({
          clientId: 'cid', clientSecret: 'csec', sub: 'sub-rec', email: 'rec@example.com', grantId: 'gid-rec-1',
          accessToken: 'at-rec', refreshToken: 'rt-rec', expiresAt: Math.floor(nowMs / 1000) + 86400,
          lastSyncAt: new Date(nowMs - 3600 * 1000).toISOString(),
        }));
        // Seed a Takeout workout + Takeout sleep + an old out-of-window Google Health workout
        storeMod.mergeReal({
          days: { '2026-08-01': { date: '2026-08-01', steps: 5000 } },
          sleep: [{ logId: 'takeout-999', date: '2026-09-12', start: '2026-09-11T23:00', end: '2026-09-12T06:00', minutes_asleep: 400, main: true }],
          exercises: [
            { id: 'takeout-ex-1', date: '2026-09-12', start: '2026-09-12T07:00', end: '2026-09-12T07:30', duration_min: 30, type: 'RUN', name: 'Takeout Run', source: 'takeout' },
            { id: 'users/me/dataTypes/exercise/dataPoints/old-1', date: '2026-08-01', start: '2026-08-01T08:00', end: '2026-08-01T08:40', duration_min: 40, type: 'RUN', name: 'Old GH Run', source: 'google-health-api' },
          ],
        }, { source: 'takeout-upload', days: 1 });
        storeMod.setAccount({ provider: 'google', sub: 'sub-rec', email: 'rec@example.com' });

        let remoteExercises = [
          { name: 'users/me/dataTypes/exercise/dataPoints/ex-1', exercise: { interval: { startTime: '2026-09-12T03:00:00Z', endTime: '2026-09-12T03:45:00Z' }, exerciseType: 'RUN', displayName: 'Morning Run', metricsSummary: { caloriesKcal: 350 } } },
          { name: 'users/me/dataTypes/exercise/dataPoints/ex-2', exercise: { interval: { startTime: '2026-09-12T10:00:00Z', endTime: '2026-09-12T10:30:00Z' }, exerciseType: 'WALK', displayName: 'Evening Walk', metricsSummary: { caloriesKcal: 120 } } },
        ];
        let remoteSleeps = [
          { name: 'users/me/dataTypes/sleep/dataPoints/slp-main', dataSource: { platform: 'FITBIT' }, sleep: { interval: { startTime: '2026-09-11T17:30:00Z', endTime: '2026-09-12T01:00:00Z' }, metadata: { mainSleep: true }, summary: { minutesAsleep: 420 } } },
          { name: 'users/me/dataTypes/sleep/dataPoints/slp-nap', dataSource: { platform: 'FITBIT' }, sleep: { interval: { startTime: '2026-09-12T08:30:00Z', endTime: '2026-09-12T09:10:00Z' }, metadata: { mainSleep: false }, summary: { minutesAsleep: 35 } } },
        ];
        let failExercise = false;

        const connRec = gh.createConnector({
          dataDir: tmpRec,
          tz: 'Asia/Kolkata',
          fetch: async (url, opts) => {
            const u = String(url);
            if (u.includes('/dataTypes/exercise/dataPoints?')) {
              if (failExercise) return jsonRes({ error: { message: 'boom' } }, 500);
              return jsonRes({ dataPoints: remoteExercises });
            }
            if (u.includes('/dataTypes/sleep/dataPoints?')) return jsonRes({ dataPoints: remoteSleeps });
            return mockFetch(url, opts);
          },
          now: () => nowMs,
          sleep: async () => {},
          env: { GOOGLE_HEALTH_AUTO_SYNC: 'false' },
          mergeReal: storeMod.mergeReal,
          saveIntraday: () => 0,
          listIntraday: () => [],
          getAccount: storeMod.getAccount,
          setAccount: storeMod.setAccount,
          hasRealData: storeMod.hasRealData,
          getClearGeneration: storeMod.getClearGeneration,
        });

        // Initial 7d sync imports both workouts, main sleep, and daytime nap
        await connRec.sync({ days: 7, intradayDays: 0 });
        assert.deepEqual(storeMod.active().exercises.map((x) => x.id).sort(), [
          'takeout-ex-1',
          'users/me/dataTypes/exercise/dataPoints/ex-1',
          'users/me/dataTypes/exercise/dataPoints/ex-2',
          'users/me/dataTypes/exercise/dataPoints/old-1',
        ]);
        assert.equal(storeMod.active().days['2026-09-12'].nap_minutes, 35);
        assert.equal(storeMod.active().sleep.filter((x) => x.logId.includes('slp-')).length, 2);

        // Delete ex-2 and the daytime nap in Google Health, then sync again
        remoteExercises = [remoteExercises[0]];
        remoteSleeps = [remoteSleeps[0]];
        await connRec.sync({ days: 7, intradayDays: 0 });
        assert.deepEqual(storeMod.active().exercises.map((x) => x.id).sort(), [
          'takeout-ex-1',
          'users/me/dataTypes/exercise/dataPoints/ex-1',
          'users/me/dataTypes/exercise/dataPoints/old-1',
        ], 'deleted workout must be pruned while preserving Takeout & out-of-window workouts');
        assert.equal(storeMod.active().days['2026-09-12'].naps, undefined, 'deleted nap must be cleared from daily row');
        assert.equal(storeMod.active().days['2026-09-12'].nap_minutes, undefined);
        assert.deepEqual(storeMod.active().sleep.map((x) => x.logId).sort(), [
          'takeout-999',
          'users/me/dataTypes/sleep/dataPoints/slp-main',
        ], 'deleted nap must be pruned from sleep sessions while preserving Takeout sleep');

        // Endpoint error on exercise must NOT prune remaining workout
        failExercise = true;
        await connRec.sync({ days: 7, intradayDays: 0 });
        assert.ok(storeMod.active().exercises.some((x) => x.id.endsWith('/ex-1')), 'failed exercise fetch must not prune existing workouts');
        failExercise = false;

        // Delete ALL remaining workouts and main sleep in Google Health (API returns empty arrays)
        remoteExercises = [];
        remoteSleeps = [];
        await connRec.sync({ days: 7, intradayDays: 0 });
        assert.deepEqual(storeMod.active().exercises.map((x) => x.id).sort(), [
          'takeout-ex-1',
          'users/me/dataTypes/exercise/dataPoints/old-1',
        ], 'deleting all workouts in window must prune them even when API returns []');
        assert.deepEqual(storeMod.active().sleep.map((x) => x.logId), ['takeout-999'], 'deleting main sleep must remove Google Health sleep session');
        assert.equal(storeMod.active().days['2026-09-12'].sleep_minutes, undefined, 'deleting main sleep must clear day sleep summary');

        if (prevDataDir === undefined) delete process.env.DATA_DIR;
        else process.env.DATA_DIR = prevDataDir;
        delete require.cache[require.resolve('../lib/store')];
      } finally { fs.rmSync(tmpRec, { recursive: true, force: true }); }
    }

    // Disconnect revokes grant and preserves client config
    const after = await conn.disconnect();
    assert.equal(revokeCalled, true);
    assert.equal(after.connected, false);
    assert.equal(after.clientConfigured, true);

    console.log('OK: Google Health API v4 OAuth, mappers, 401 refresh, sync merge, intraday HR & revoke');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

run().catch((e) => { console.error(e); process.exitCode = 1; });
