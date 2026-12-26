'use strict';
// Offline smoke test. Playwright serves only bundled assets and synthetic API responses.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { generateSample } = require('../lib/sample');
const { build } = require('../lib/analytics');
const { sampleDay } = require('../lib/intraday');

function resolveChromiumPath() {
  if (process.env.CHROMIUM_PATH && fs.existsSync(process.env.CHROMIUM_PATH)) return process.env.CHROMIUM_PATH;
  const cacheRoots = [
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
  ];
  for (const root of cacheRoots) {
    if (!fs.existsSync(root)) continue;
    const dirs = fs.readdirSync(root).filter((d) => /^chromium/.test(d)).sort().reverse();
    for (const d of dirs) {
      const candidates = [
        path.join(root, d, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
        path.join(root, d, 'chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
        path.join(root, d, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
        path.join(root, d, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join(root, d, 'chrome-linux', 'chrome'),
      ];
      for (const c of candidates) if (fs.existsSync(c)) return c;
    }
  }
  const sysChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  return fs.existsSync(sysChrome) ? sysChrome : undefined;
}

async function test() {
  const executablePath = resolveChromiumPath();
  const browser = await chromium.launch(executablePath ? { executablePath } : {});
  try {
    const page = await browser.newPage({ reducedMotion: 'reduce' });
    const errors = [];
    let allowHttp500Console = false;
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', msg => {
      if (msg.type() !== 'error') return;
      const txt = msg.text();
      if (allowHttp500Console && /status of 500/i.test(txt)) return;
      errors.push(`console.error: ${txt}`);
    });
    page.setDefaultTimeout(5000);
    const sampleDash = build({ ...generateSample(40, '2025-06-14'), isSample: true },
      { stepGoal: 10000, sleepGoalMinutes: 450, displayName: 'there', age: null, sex: '' });
    const sampleRange = [sampleDash.rows[0].date, sampleDash.rows.at(-1).date];
    sampleDash.status = { real: { days: sampleDash.rows.length, sleepSessions: sampleDash.rows.length, range: sampleRange, imports: [] }, clearGen: 0, accountKey: 'local' };
    sampleDash.sources = [];
    sampleDash.coach = { configured: true };
    const realDash = build({ ...generateSample(40, '2025-06-14'), isSample: false },
      { stepGoal: 10000, sleepGoalMinutes: 450, displayName: 'Alex', age: 29, sex: 'male' });
    const realRange = [realDash.rows[0].date, realDash.rows.at(-1).date];
    realDash.status = { real: { days: realDash.rows.length, sleepSessions: realDash.rows.length, range: realRange, imports: [] }, clearGen: 0, accountKey: 'google:sub-1' };
    realDash.sources = [];
    realDash.coach = { configured: true };
    let activeDashboard = sampleDash;
    const personalSettings = { stepGoal: 10000, sleepGoalMinutes: 450, displayName: 'Alex', age: 29, sex: 'male' };
    const phone = { paired: true, origins: [], device: { name: 'Test phone', pairedAt: 1 } };
    const dates = sampleDash.rows.map(row => row.date);
    const last = sampleDash.rows.at(-1);
    const previous = sampleDash.rows.at(-2);
    Object.assign(last, { recovery: null, sleep_minutes: null, steps: 6000, steps_hourly: Array(24).fill(250) });
    let recoveryRequest;
    let failDayTag = false;
    let failStatus = false;
    let coachDelayMs = 0;
    let lastSettingsBody = null;
    let tagInFlight = 0;
    let tagPostCount = 0;
    let maxConcurrentTags = 0;
    let holdFirstTagGate = null;
    let releaseFirstTagGate = null;
    let lastCoachBody = null;
    let lastCtxQuery = null;
    await page.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      const name = url.pathname;
      const reply = json => route.fulfill({ json });
      if (url.origin !== 'http://dashboard.test') {
        errors.push('Unexpected external request');
        return route.abort();
      }
      if (name === '/api/dashboard') return reply(activeDashboard);
      if (name === '/api/status') {
        if (failStatus) return route.fulfill({ status: 500, json: { error: 'status unavailable' } });
        return reply({ status: activeDashboard.status, coach: activeDashboard.coach, sources: [], settings: personalSettings });
      }
      if (name === '/api/settings') {
        lastSettingsBody = request.postDataJSON();
        return reply({ ...personalSettings, ...lastSettingsBody });
      }
      if (name === '/api/source') {
        const body = request.postDataJSON();
        activeDashboard = body.active === 'real' ? realDash : sampleDash;
        return reply({ ok: true });
      }
      if (name === '/api/intraday') return reply({ dates, sample: true });
      if (name.startsWith('/api/intraday/')) return reply(sampleDay(name.split('/').pop(), 60));
      if (name === '/api/coach/context') {
        lastCtxQuery = Object.fromEntries(url.searchParams.entries());
        return route.fulfill({ contentType: 'text/plain', body: 'Synthetic context summary' });
      }
      if (name === '/api/coach') {
        lastCoachBody = request.postDataJSON();
        if (coachDelayMs > 0) await new Promise((r) => setTimeout(r, coachDelayMs));
        return reply({ answer: '**Test response**' });
      }
      if (name === '/api/hc/info') return reply(phone);
      if (name === '/api/day-tag') {
        tagPostCount++;
        tagInFlight++;
        maxConcurrentTags = Math.max(maxConcurrentTags, tagInFlight);
        if (holdFirstTagGate) {
          const gate = holdFirstTagGate;
          holdFirstTagGate = null;
          await gate;
        } else {
          await new Promise((r) => setTimeout(r, 40));
        }
        tagInFlight--;
        if (failDayTag) return route.fulfill({ status: 500, json: { error: 'Simulated disk error during check-in write' } });
        return reply({ ok: true, tag: request.postDataJSON() });
      }
      if (name === '/api/google-health/status') {
        return reply({ available: true, clientConfigured: false, fromEnv: false, redirectUri: 'http://dashboard.test/oauth/callback', configured: false, connected: false, revoked: false, syncing: false });
      }
      if (name === '/api/hc/resync') {
        recoveryRequest = request.postDataJSON();
        return reply({ ...phone, sleepResync: { days: 3 } });
      }
      if (name === '/vendor/chart.umd.min.js') {
        return route.fulfill({ path: path.join(__dirname, '../node_modules/chart.js/dist/chart.umd.min.js') });
      }
      if (name === '/' || /^\/(fonts|vendor)\//.test(name) || ['/styles.css', '/app.js', '/hc.js'].includes(name)) {
        return route.fulfill({ path: path.join(__dirname, '../public', name === '/' ? 'index.html' : name) });
      }
      return route.abort();
    });
    for (const width of [1600, 390, 320]) {
      activeDashboard = sampleDash;
      failDayTag = false;
      await page.setViewportSize({ width, height: 900 });
      await page.goto('http://dashboard.test/#/today');
      await page.waitForSelector('#ihc');
      assert.equal(await page.innerText('.gauge:first-child strong'), String(previous.recovery));
      assert.match(await page.innerText('.gauge:nth-child(2)'), /Logged 13 Jun/);
      await page.hover('[data-scrub=steps-day]');
      await page.waitForFunction(() => document.querySelector('#stepsScrub').innerText.includes('250'));
      await page.click('[aria-label="Previous recorded day"]');
      await page.waitForSelector('.date-tools>a');
      await page.click('.date-tools>a');
      for (const section of ['today', 'overview', 'sleep', 'activity', 'heart', 'coach', 'data']) {
        await page.click(section === 'data' && width < 1000 ? '#srcpill' : '[data-r=' + section + ']');
        await page.waitForSelector('[data-r=' + section + '][aria-current=page]', { state: 'attached' });
        if (section === 'today' && width === 1600) {
          // Verify hm(479.6) rounding bug fix (never '7h 60m')
          assert.equal(await page.evaluate(() => hm(479.6)), '8h 00m', 'hm(479.6) must round to 8h 00m');
          // Verify Pulse-style Timeline | Breakdown toggle on Sleep stages
          const brBtn = await page.$('#sleepStageSeg button[data-stab="breakdown"]');
          if (brBtn) {
            await brBtn.click();
            await page.waitForSelector('#sleepBreakdownPane:not([hidden])');
            assert.match(await page.innerText('#sleepBreakdownPane'), /Restorative/, 'Breakdown pane must include Restorative sleep row');
            await page.click('#sleepStageSeg button[data-stab="timeline"]');
            await page.waitForSelector('#sleepTimelinePane:not([hidden])');
          }
          // Verify 7-day Week Strip renders and jumps straight to another day in the week (plus Overnight Sleep HR card)
          await page.waitForSelector('.week-strip .ws-day.is-sel');
          await page.click('.week-strip .ws-day.is-has:not(.is-sel)');
          await page.waitForSelector('.date-tools>a');
          await page.waitForSelector('#sleepHrCard #shrc');
          await page.click('.date-tools>a');
          // Verify bespoke Calendar popover opens on desktop click, selects a recorded day, and closes cleanly
          await page.click('#todayJumpBtn');
          await page.waitForSelector('.cal-pop:not([hidden])');
          await page.click('.cal-pop .cal-day:not(:disabled):not(.is-sel)');
          await page.waitForSelector('.date-tools>a');
          await page.click('.date-tools>a');
          await page.waitForSelector('#todayJumpBtn[aria-expanded="false"]');
        }
        if (section === 'today' && width === 320) {
          // Verify bespoke Calendar popover opens cleanly on 320px without horizontal overflow
          await page.click('#todayJumpBtn');
          await page.waitForSelector('.cal-pop:not([hidden])');
          const calOverflow = await page.evaluate(() => {
            const r = document.querySelector('.cal-pop').getBoundingClientRect();
            return document.documentElement.scrollWidth > innerWidth || r.left < -1 || r.right > innerWidth + 1;
          });
          assert.equal(calOverflow, false, 'Calendar popover overflowed 320px viewport');
          await page.keyboard.press('Escape');
          await page.waitForSelector('.cal-pop[hidden]', { state: 'attached' });
          // Expand Health Monitor and check internal row bounds at 320px (zero clipping/overflow).
          const hmBtn = await page.$('#hmBtn');
          if (hmBtn && (await hmBtn.getAttribute('aria-expanded')) === 'false') await hmBtn.click();
          await page.waitForSelector('#hmPanel:not([hidden])');
          const hmOverflow = await page.evaluate(() => {
            const card = document.querySelector('#hmPanel');
            const cr = card.getBoundingClientRect();
            return [...card.querySelectorAll('.hm-row, .hm-row > *')].some((el) => el.getBoundingClientRect().right > cr.right + 1);
          });
          assert.equal(hmOverflow, false, 'Health Monitor row overflowed card at 320px');

          // Expand check-in, test tri-state a11y (no aria-pressed="mixed"), failed save overflow at 320px, and serialized queue.
          await page.click('.checkin-card > summary');
          failDayTag = true;
          allowHttp500Console = true;
          const firstHabit = '#habitTags [data-habit]:first-child';
          await page.click(firstHabit); // Yes
          assert.equal(await page.getAttribute(firstHabit, 'data-state'), 'yes');
          assert.equal(await page.getAttribute(firstHabit, 'aria-pressed'), null);
          await page.click(firstHabit); // No
          assert.equal(await page.getAttribute(firstHabit, 'data-state'), 'no');
          assert.equal(await page.getAttribute(firstHabit, 'aria-pressed'), null);
          await page.waitForSelector('#tagStatus.err');
          await page.waitForSelector('#tagRetryBtn');
          const failOverflow = await page.evaluate(() => {
            const card = document.querySelector('.checkin-card');
            const st = document.querySelector('#tagStatus');
            return document.documentElement.scrollWidth > innerWidth || st.getBoundingClientRect().right > card.getBoundingClientRect().right + 1;
          });
          assert.equal(failOverflow, false, 'Check-in save error overflowed 320px viewport or card');

          // Recover and verify serialized saves under genuinely overlapping gated POSTs across navigation.
          failDayTag = false;
          allowHttp500Console = false;
          maxConcurrentTags = 0;
          tagPostCount = 0;
          holdFirstTagGate = new Promise((r) => { releaseFirstTagGate = r; });
          await page.click(firstHabit); // Clear -> fires gated first POST after 220ms
          await page.waitForFunction(() => true);
          await page.waitForTimeout(260);
          assert.equal(tagInFlight, 1, 'first /api/day-tag POST must be actively in flight');
          await page.click('[data-r=overview]');
          await page.waitForSelector('[data-r=overview][aria-current=page]', { state: 'attached' });
          await page.click('[data-r=today]');
          await page.waitForSelector('.checkin-card > summary');
          await page.click('.checkin-card > summary');
          await page.waitForSelector('#habitTags');
          await page.click(firstHabit); // Yes -> debounces 220ms while first POST is STILL held open!
          await page.waitForTimeout(280);
          assert.equal(tagInFlight, 1, 'second edit past debounce must wait for first POST instead of overlapping');
          assert.equal(tagPostCount, 1, 'must not start a second concurrent POST while first is held');
          releaseFirstTagGate();
          await page.waitForSelector('#tagStatus.ok');
          assert.equal(maxConcurrentTags, 1, `expected serialized /api/day-tag requests across navigation, got ${maxConcurrentTags} concurrent`);
          assert.equal(tagPostCount, 2, 'queued second edit must flush sequentially after first completes');
        }
        if (section === 'sleep') {
          await page.click('[data-v="14"]');
          if (width === 320) {
            await page.click('#plannerWakeBtn');
            await page.waitForSelector('.time-pop:not([hidden])');
            const timeOverflow = await page.evaluate(() => {
              const r = document.querySelector('.time-pop').getBoundingClientRect();
              return document.documentElement.scrollWidth > innerWidth || r.left < -1 || r.right > innerWidth + 1;
            });
            assert.equal(timeOverflow, false, 'Wake time popover overflowed 320px viewport');
            await page.keyboard.press('Escape');
            await page.waitForSelector('.time-pop[hidden]', { state: 'attached' });
          }
          if (width === 1600) {
            // Test lockstep range switching (7d -> 14d -> All) updates top readouts & labels (no 1d button)
            assert.equal(await page.$('[data-v="1"]'), null, '1d toggle must not appear in trend range bar');
            await page.click('[data-v="7"]');
            await page.waitForSelector('.readouts .ro:first-child .label:has-text("7d")');
            await page.click('[data-v="14"]');
            await page.waitForSelector('.readouts .ro:first-child .label:has-text("14d")');
            await page.click('[data-v="0"]');
            await page.waitForSelector('.readouts .ro:first-child .label:has-text("All")');
            await page.click('[data-v="14"]');
            await page.waitForSelector('.need-compare');
            await page.waitForSelector('.tier-strip');
            const beforeBed = await page.innerText('#plannerBeds .bed-tier.is-peak strong');
            // Test bespoke wake time popover preset selection
            await page.click('#plannerWakeBtn');
            await page.waitForSelector('.time-pop:not([hidden])');
            await page.click('.time-preset[data-t="06:00"]');
            await page.waitForSelector('.time-pop[hidden]', { state: 'attached' });
            assert.equal(await page.inputValue('#plannerWake'), '06:00', 'Wake popover preset must update #plannerWake');
            await page.fill('#plannerWake', '05:30');
            await page.dispatchEvent('#plannerWake', 'input');
            const afterBed = await page.innerText('#plannerBeds .bed-tier.is-peak strong');
            assert.notEqual(afterBed, beforeBed, 'Sleep planner wake-time edit must recompute bedtime');
            await page.click('#plannerReset');
            assert.equal(await page.innerText('#plannerBeds .bed-tier.is-peak strong'), beforeBed, 'Sleep planner reset must restore expected bedtime');
            // Test interactive Stage Mix donut lock/unlock & center readout
            const deepRow = '.ring-row[data-slice="0"]';
            await page.click(deepRow);
            assert.equal(await page.getAttribute(deepRow, 'aria-pressed'), 'true', 'Stage mix row click must lock slice');
            assert.match(await page.innerText('.donut-center'), /Deep/, 'Stage mix center readout must show active stage');
            await page.click(deepRow);
            assert.equal(await page.getAttribute(deepRow, 'aria-pressed'), 'false', 'Second click unlocks stage mix slice');
            // Test interactive chart legend click-to-toggle
            const legBtn = '.legend button.leg-btn[data-ds="0"]';
            await page.click(legBtn);
            assert.equal(await page.getAttribute(legBtn, 'aria-pressed'), 'false', 'Legend button click must toggle dataset visibility');
            await page.click(legBtn);
            assert.equal(await page.getAttribute(legBtn, 'aria-pressed'), 'true');
          }
        }
        if (section === 'overview' && width === 1600) {
          // Verify clicking a day bar on Overview's Recovery & Sleep chart navigates directly to that day's detail
          const c1Box = await page.locator('#c1').boundingBox();
          assert.ok(c1Box && c1Box.width > 100);
          await page.mouse.click(c1Box.x + c1Box.width * 0.5, c1Box.y + c1Box.height * 0.5);
          await page.waitForFunction(() => location.hash.startsWith('#/today?day='));
          await page.click('[data-r=overview]');
          await page.waitForSelector('[data-r=overview][aria-current=page]', { state: 'attached' });
          // Verify theme radiogroup roving tabindex + keyboard ArrowRight activation
          const checkedTab = await page.evaluate(() => [...document.querySelectorAll('#themeCtl [role="radio"]')].map((b) => [b.getAttribute('aria-checked'), b.tabIndex]));
          assert.equal(checkedTab.filter(([c, t]) => c === 'true' && t === 0).length, 1, 'Theme radiogroup must have exactly one checked radio with tabindex=0');
          assert.equal(checkedTab.filter(([c, t]) => c === 'false' && t === -1).length, 2, 'Unchecked theme radios must have tabindex=-1');
          const beforeVal = await page.evaluate(() => document.querySelector('#themeCtl [role="radio"][aria-checked="true"]').dataset.themePref);
          await page.focus('#themeCtl [role="radio"][aria-checked="true"]');
          await page.keyboard.press('ArrowRight');
          const afterRadio = await page.evaluate(() => {
            const active = document.querySelector('#themeCtl [role="radio"][aria-checked="true"]');
            return { theme: active?.dataset.themePref, tabIndex: active?.tabIndex, focused: document.activeElement === active };
          });
          assert.notEqual(afterRadio.theme, beforeVal, 'ArrowRight must switch checked theme radio');
          assert.equal(afterRadio.tabIndex, 0, 'newly checked theme radio must have tabindex=0');
          assert.equal(afterRadio.focused, true, 'ArrowRight must move focus to the next theme radio');
          await page.keyboard.press('ArrowLeft');
        }
        if (section === 'activity' && width === 1600) {
          // Verify lockstep range label on Activity (7d -> All) & inline expandable Workout Detail drawer
          await page.click('[data-v="7"]');
          await page.waitForSelector('.readouts .ro:first-child .label:has-text("7d")');
          await page.click('[data-v="0"]');
          await page.waitForSelector('.readouts .ro:first-child .label:has-text("All")');
          const firstWk = await page.$('#workoutsTable tr.wk-row');
          if (firstWk) {
            await firstWk.click();
            await page.waitForSelector('#workoutsTable tr.wk-detail-row:not([hidden])');
            await firstWk.click();
            await page.waitForSelector('#workoutsTable tr.wk-detail-row[hidden]', { state: 'attached' });
          }
          await page.click('[data-v="30"]');
        }
        if (section === 'heart') {
          await page.click('#ihPrev');
          await page.waitForSelector('#ihDate:has-text("13 June")');
        }
        if (section === 'coach') {
          if (width === 1600) {
            await page.goto('http://dashboard.test/#/coach?q=Why%20did%20my%20HRV%20drop%3F');
            await page.waitForSelector('#q');
            assert.equal(await page.inputValue('#q'), 'Why did my HRV drop?', 'Coach deep link must pre-fill composer');
            await page.fill('#q', '');
          }
          await page.fill('#q', 'Sample secret question');
          await page.press('#q', 'Enter');
          await page.waitForSelector('#msgs strong:has-text("Test response")');
          if (width === 1600) {
            // Switch to Real data and confirm Sample Coach history does NOT leak into Real Coach!
            await page.click('[data-r=data]');
            await page.waitForSelector('#toggleSrc');
            // Settings form must show personal profile from /api/status even in Sample mode.
            await page.waitForFunction(() => document.querySelector('#setForm [name="displayName"]')?.value === 'Alex');
            await page.click('#toggleSrc');
            await page.waitForSelector('#srcpill:has-text("Your data")');
            await page.click('[data-r=coach]');
            await page.waitForSelector('#msgs');
            const realMsgs = await page.innerText('#msgs');
            assert.ok(!realMsgs.includes('Sample secret question'), 'Sample Coach history leaked into Real dataset');
            await page.fill('#q', 'Real dataset question');
            await page.press('#q', 'Enter');
            await page.waitForSelector('#msgs strong:has-text("Test response")');
            assert.ok(!JSON.stringify(lastCoachBody).includes('Sample secret question'), 'Sample Coach history leaked into Real /api/coach request');
            // Switch back to Sample for subsequent assertions
            await page.click('[data-r=data]');
            await page.waitForSelector('#toggleSrc');
            await page.click('#toggleSrc');
            await page.waitForSelector('#srcpill:has-text("Sample data")');

            // Failed /api/status in Sample mode must NOT wipe personal profile fields when saving step goal.
            failStatus = true;
            allowHttp500Console = true;
            lastSettingsBody = null;
            await page.click('[data-r=overview]');
            await page.click('[data-r=data]');
            await page.waitForSelector('#setForm');
            await page.fill('#setForm [name="stepGoal"]', '11500');
            await page.click('#setForm button[type=submit], #setForm .btn');
            await page.waitForSelector('#goalStatus:has-text("Saved")');
            assert.equal(lastSettingsBody.stepGoal, 11500);
            assert.equal('displayName' in lastSettingsBody, false, 'unloaded displayName must not be wiped on goal save');
            assert.equal('age' in lastSettingsBody, false, 'unloaded age must not be wiped on goal save');
            assert.equal('sex' in lastSettingsBody, false, 'unloaded sex must not be wiped on goal save');
            failStatus = false;
            allowHttp500Console = false;

            // Delayed Coach reply must NOT repopulate cleared Sample chat, and context preview sends dataset guards.
            await page.click('[data-r=coach]');
            await page.waitForSelector('#clearChat');
            await page.click('#ctxBtn');
            await page.waitForSelector('#ctx:not([hidden])');
            assert.equal(lastCtxQuery && lastCtxQuery.expectedDataset, 'sample');
            assert.equal(lastCtxQuery && lastCtxQuery.clearGen, '0');
            assert.equal(lastCtxQuery && lastCtxQuery.accountKey, 'local');
            coachDelayMs = 150;
            await page.fill('#q', 'Delayed message before clear');
            await page.press('#q', 'Enter');
            await page.click('#clearChat');
            await page.waitForTimeout(220);
            const afterClearMsgs = await page.innerText('#msgs');
            assert.ok(!afterClearMsgs.includes('Test response'), 'delayed Coach reply must not repopulate cleared chat');
            coachDelayMs = 0;
          }
          await page.click('#clearChat');
        }
        if (section === 'data') {
          await page.click('#hcSleepResync');
          await page.waitForSelector('#hcSleepResync:has-text("requested")');
          assert.deepEqual(recoveryRequest, { sleep: true, days: 3 });
        }
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), section + ' overflow at ' + width);
        const a11yOk = await page.evaluate(() => {
          const hs = [...document.querySelectorAll('main h1, main h2, main h3, main h4')].filter((el) => el.offsetParent !== null).map((el) => +el.tagName[1]);
          let skip = false;
          for (let i = 1; i < hs.length; i++) if (hs[i] > hs[i - 1] + 1) skip = true;
          const namelessBtn = [...document.querySelectorAll('main .dp-btn')].some((b) => !b.getAttribute('aria-label'));
          const crushedPill = [...document.querySelectorAll('.sources .pill')].some((p) => p.getBoundingClientRect().height > 34);
          return { skip, namelessBtn, crushedPill, hs };
        });
        assert.equal(a11yOk.skip, false, section + ' skipped heading level at ' + width + ': ' + JSON.stringify(a11yOk.hs));
        assert.equal(a11yOk.namelessBtn, false, section + ' has nameless .dp-btn at ' + width);
        assert.equal(a11yOk.crushedPill, false, section + ' has crushed source pill at ' + width);
      }
    }
    assert.deepEqual(errors, []);
    console.log('OK: responsive dashboard, 320px vitals/check-in bounds, tri-state a11y, serialized check-in, Coach isolation & sleep recovery');
  } finally {
    await browser.close();
  }
}
test().catch(error => { console.error(error); process.exitCode = 1; });
