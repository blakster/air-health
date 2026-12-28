'use strict';
// Offline smoke & regression test for Poolside Rich Poise dashboard.
// Playwright serves only bundled assets and synthetic API responses.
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
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (msg) => {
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
    const dates = sampleDash.rows.map((row) => row.date);
    const last = sampleDash.rows.at(-1);
    const previous = sampleDash.rows.at(-2);
    Object.assign(last, { recovery: null, sleep_minutes: null, steps: 6000, steps_hourly: Array(24).fill(250) });

    let googleStatus = {};
    let coachAnswer = '**Test response**';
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

    await page.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const name = url.pathname;
      const reply = (json) => route.fulfill({ json });
      if (url.origin !== 'http://dashboard.test') {
        errors.push('Unexpected external request: ' + url.href);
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
        return reply({ answer: coachAnswer });
      }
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
        return reply({ available: true, clientConfigured: false, fromEnv: false, redirectUri: 'http://dashboard.test/oauth/callback', configured: false, connected: false, revoked: false, syncing: false, ...googleStatus });
      }
      if (name === '/' || /^\/(fonts|vendor)\//.test(name) || ['/styles.css', '/favicon.svg', '/app.js', '/poolside.js'].includes(name)) {
        return route.fulfill({ path: path.join(__dirname, '../public', name === '/' ? 'index.html' : name) });
      }
      return route.abort();
    });

    const ALL_ROUTES = [
      'today', 'sleep', 'sleep-stages', 'movement', 'recovery', 'planner',
      'trends', 'your-nights', 'history', 'compare', 'fitness-age', 'training-load',
      'journal', 'patterns', 'coach', 'sources',
    ];

    const checkHeader = async (width) => {
      const ok = await page.evaluate(async () => {
        await document.fonts.ready;
        const rect = (sel) => document.querySelector(sel).getBoundingClientRect();
        const nav = rect('.primary-nav');
        return rect('#brandSlot').right <= nav.left && nav.right <= rect('.top-actions').left
          && document.documentElement.scrollWidth <= innerWidth;
      });
      assert.ok(ok, `header overlaps or overflows at ${width}px`);
    };

    const checkRings = async () => {
      const failures = await page.evaluate(async () => {
        await document.fonts.ready;
        return [...document.querySelectorAll('.ring')].filter((el) => {
          const ring = el.querySelector('canvas').getBoundingClientRect();
          const num = el.querySelector('.num').getBoundingClientRect();
          const dx = Math.abs(num.left + num.width / 2 - ring.left - ring.width / 2);
          const digits = el.querySelector('.num span');
          const style = getComputedStyle(digits);
          const c = document.createElement('canvas').getContext('2d');
          c.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
          const m = c.measureText(digits.textContent);
          const inkCenter = digits.getBoundingClientRect().left + (m.actualBoundingBoxRight - m.actualBoundingBoxLeft) / 2;
          const inkDx = Math.abs(inkCenter - ring.left - ring.width / 2);
          return dx > 0.5 || inkDx > 0.5 || num.width > ring.width * 0.58 || el.querySelector('small').offsetWidth > ring.width * 0.56;
        }).map((el) => el.innerText);
      });
      assert.deepEqual(failures, [], 'ring text must stay centered inside the arc');
    };

    for (const width of [1600, 1024, 820, 768, 390, 320]) {
      activeDashboard = sampleDash;
      failDayTag = false;
      await page.setViewportSize({ width, height: 900 });
      await page.goto('http://dashboard.test/#/today');
      await page.waitForSelector('#throughMount canvas');

      assert.equal(await page.title(), 'Poise');
      assert.equal(await page.innerText('#brandSlot'), 'Poise');
      assert.equal(await page.getAttribute('#brandSlot', 'aria-label'), 'Poise, Today');
      if (width > 760) await checkHeader(width);
      // Check fallback recovery & sleep provenance on Today when latest day lacks them
      assert.equal(await page.innerText('.rings .card:first-child .num'), String(previous.recovery));
      assert.match(await page.innerText('.rings .card:nth-child(2)'), /Logged Jun 13/);

      if (width === 1600) {
        const icon = await page.getAttribute('link[rel="icon"]', 'href');
        assert.equal(icon, '/favicon.svg');
        await page.evaluate(async (src) => {
          const image = new Image();
          image.src = src;
          await image.decode();
        }, icon);
        assert.equal(await page.evaluate(() => window.hm(479.6)), '8h 00m', 'hm(479.6) must round to 8h 00m');
        // Bespoke calendar popover + day stepping
        await page.click('#dayJumpBtn');
        await page.waitForSelector('.cal-pop:not([hidden])');
        await page.click('.cal-pop .cal-day:not(:disabled):not(.is-sel)');
        await page.waitForSelector('.latest-link');
        await page.click('.latest-link');
        await page.waitForSelector('#dayJumpBtn[aria-expanded="false"]');

        // Theme radiogroup keyboard ArrowRight roving tabindex
        const checkedTab = await page.evaluate(() => [...document.querySelectorAll('#themeCtl [role="radio"]')].map((b) => [b.getAttribute('aria-checked'), b.tabIndex]));
        assert.equal(checkedTab.filter(([c, t]) => c === 'true' && t === 0).length, 1);
        await page.focus('#themeCtl [role="radio"][aria-checked="true"]');
        await page.keyboard.press('ArrowRight');
        await page.keyboard.press('ArrowLeft');
      }

      if (width === 320) {
        const about = '.rings .info-btn[aria-label="About Recovery"]';
        await page.click(about);
        await page.waitForSelector('.info-pop[role="dialog"]');
        assert.equal(await page.getAttribute(about, 'aria-expanded'), 'true');
        assert.ok(await page.evaluate(() => {
          const r = document.querySelector('.info-pop').getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight
            && document.documentElement.scrollWidth <= innerWidth;
        }));
        await page.keyboard.press('Escape');
        assert.equal(await page.getAttribute(about, 'aria-expanded'), 'false');
        assert.equal(await page.locator('.info-pop').count(), 0);
        await page.click(about);
        await page.click(about);
        assert.equal(await page.locator('.info-pop').count(), 0);
        await page.click(about);
        await page.click('h1');
        assert.equal(await page.locator('.info-pop').count(), 0);
        await page.click(about);
        // Calendar popover must stay inside 320px viewport
        await page.click('#dayJumpBtn');
        await page.waitForSelector('.cal-pop:not([hidden])');
        assert.equal(await page.locator('.info-pop').count(), 0);
        const calOverflow = await page.evaluate(() => {
          const r = document.querySelector('.cal-pop').getBoundingClientRect();
          return document.documentElement.scrollWidth > innerWidth || r.left < -1 || r.right > innerWidth + 1;
        });
        assert.equal(calOverflow, false, 'Calendar popover overflowed 320px viewport');
        await page.keyboard.press('Escape');
        await page.waitForSelector('.cal-pop[hidden]', { state: 'attached' });
      }

      // Sweep ALL 16 Poolside Rich routes and verify 0px overflow & clean heading hierarchy
      for (const route of ALL_ROUTES) {
        await page.goto(`http://dashboard.test/#/${route}`);
        await page.waitForSelector('main h1');
        if (route === 'today') await page.waitForSelector('#throughMount canvas');
        if (route === 'sources') await page.waitForSelector('#ghCard h2');

        const layoutOk = await page.evaluate(() => {
          const overflow = document.documentElement.scrollWidth > innerWidth;
          const hs = [...document.querySelectorAll('main h1, main h2, main h3, main h4')].filter((el) => el.offsetParent !== null).map((el) => +el.tagName[1]);
          let skip = false;
          for (let i = 1; i < hs.length; i++) if (hs[i] > hs[i - 1] + 1) skip = true;
          return { overflow, skip, hs };
        });
        assert.equal(layoutOk.overflow, false, `${route} overflowed at ${width}px`);
        assert.equal(layoutOk.skip, false, `${route} skipped heading level at ${width}px: ${JSON.stringify(layoutOk.hs)}`);

        if (width > 760) await checkHeader(width);
        await checkRings();
        if (route === 'today' || route === 'movement') {
          const heading = page.locator('.step-heading');
          assert.match(await heading.innerText(), route === 'today' ? /6,000 steps\s+of 10,000/ : /6,000 steps\s+10,000 goal/);
          const aligned = await heading.evaluate((el) => {
            const goal = el.querySelector('small').getBoundingClientRect();
            const icon = el.querySelector('button').getBoundingClientRect();
            return icon.left >= goal.right && icon.top < goal.bottom && icon.bottom > goal.top;
          });
          assert.ok(aligned, `Steps help must follow the goal at ${width}px`);
        }
        if (route === 'sources') {
          const appearance = page.getByRole('radiogroup', { name: 'Appearance' });
          assert.equal(await appearance.isVisible(), width <= 760);
          if (width === 390) {
            await page.emulateMedia({ colorScheme: 'light' });
            await page.click('#themeCtl [data-theme-pref="dark"]');
            assert.ok(await appearance.getByRole('radio', { name: 'Dark' }).isChecked());
            await appearance.getByRole('radio', { name: 'Light' }).click();
            assert.equal(await page.getAttribute('html', 'data-theme'), 'light');
            await appearance.getByRole('radio', { name: 'Light' }).press('End');
            assert.ok(await appearance.getByRole('radio', { name: 'Device' }).isChecked());
            assert.equal(await page.evaluate(() => localStorage.getItem('air-theme')), null);
            await page.emulateMedia({ colorScheme: 'dark' });
            await page.waitForSelector('html[data-theme="dark"]');
            assert.equal(await page.getAttribute('#themeCtl [aria-checked="true"]', 'data-theme-pref'), 'system');
            await page.emulateMedia({ colorScheme: 'light' });
          }
        }
        assert.ok(await page.locator('main .info-btn[aria-haspopup="dialog"]').count(), `missing help on ${route}`);
        if (route === 'trends') {
          const banner = page.locator('.page-body > .fitness-banner[href="#/fitness-age"]');
          assert.ok(await banner.isVisible());
          assert.ok(await banner.evaluate((el) => el.getBoundingClientRect().bottom < innerHeight - 68));
        }
        if (route === 'history') {
          assert.equal(await page.locator('.history-list a').count(), 30);
          assert.ok(await page.locator('.history-list').evaluate((el) => el.clientHeight <= 280 && el.scrollHeight > el.clientHeight));
          const historyOrderOk = await page.evaluate(() => {
            const chart = document.querySelector('.split > section.card').getBoundingClientRect();
            const list = document.querySelector('.history-list').getBoundingClientRect();
            const avgs = document.querySelector('.period-averages').getBoundingClientRect();
            const btn = document.querySelector('.split .stack > a.btn[href="#/trends"]').getBoundingClientRect();
            return btn.top >= avgs.bottom - 1 && avgs.top >= list.bottom - 1 && (innerWidth > 1040 || list.top >= chart.bottom - 1);
          });
          assert.ok(historyOrderOk, `History layout order inconsistent at ${width}px`);
        }
        if (route === 'fitness-age') {
          assert.ok(await page.locator('#ageSpectrum canvas').isVisible());
          assert.ok(await page.locator('.age-lever a[href^="#/coach?q="]').isVisible());
        }

        // Planner wake-time popover check
        if (route === 'planner' && width === 320) {
          await page.click('#plannerWakeBtn');
          await page.waitForSelector('.time-pop:not([hidden])');
          const tOverflow = await page.evaluate(() => {
            const r = document.querySelector('.time-pop').getBoundingClientRect();
            return document.documentElement.scrollWidth > innerWidth || r.left < -1 || r.right > innerWidth + 1;
          });
          assert.equal(tOverflow, false, 'Wake time popover overflowed 320px');
          await page.keyboard.press('Escape');
        }

        // Journal check-in failure recovery & serialized overlapping POST queue across navigation
        if (route === 'journal' && width === 320) {
          failDayTag = true;
          allowHttp500Console = true;
          const yesBtn = '#habitList .habit-row:first-child [data-hval="yes"]';
          const noBtn = '#habitList .habit-row:first-child [data-hval="no"]';
          await page.click(yesBtn);
          await page.waitForSelector('#tagStatus.err');
          await page.waitForSelector('#tagRetryBtn');
          const failOverflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
          assert.equal(failOverflow, false, 'Check-in save error overflowed 320px');

          failDayTag = false;
          allowHttp500Console = false;
          maxConcurrentTags = 0;
          tagPostCount = 0;
          holdFirstTagGate = new Promise((r) => { releaseFirstTagGate = r; });
          await page.click(noBtn);
          await page.waitForTimeout(260);
          assert.equal(tagInFlight, 1, 'first /api/day-tag POST must be actively in flight');
          await page.goto('http://dashboard.test/#/trends');
          await page.waitForSelector('main h1');
          await page.goto('http://dashboard.test/#/journal');
          await page.waitForSelector('#habitList');
          await page.click(yesBtn);
          await page.waitForTimeout(280);
          assert.equal(tagInFlight, 1, 'second edit must wait for first POST');
          assert.equal(tagPostCount, 1, 'must not overlap two /api/day-tag POSTs');
          releaseFirstTagGate();
          await page.waitForSelector('#tagStatus.ok');
          assert.equal(maxConcurrentTags, 1);
          assert.equal(tagPostCount, 2);
        }

        // Coach isolation, deep link, context guards, delayed reply race guard
        if (route === 'coach' && width === 1600) {
          await page.goto('http://dashboard.test/#/coach?q=Why%20did%20my%20HRV%20drop%3F');
          await page.waitForSelector('#q');
          assert.equal(await page.inputValue('#q'), 'Why did my HRV drop?');
          await page.fill('#q', 'Sample secret question');
          await page.press('#q', 'Enter');
          await page.waitForSelector('#msgs strong:has-text("Test response")');

          // Switch to Real data -> Sample chat must NOT leak
          await page.goto('http://dashboard.test/#/sources');
          await page.waitForSelector('#toggleSrc');
          await page.waitForFunction(() => document.querySelector('#setForm [name="displayName"]')?.value === 'Alex');
          await page.click('#toggleSrc');
          await page.waitForSelector('#srcpill:has-text("Your data")');
          await page.goto('http://dashboard.test/#/coach');
          await page.waitForSelector('#msgs');
          assert.ok(!(await page.innerText('#msgs')).includes('Sample secret question'), 'Sample Coach history leaked into Real');
          await page.fill('#q', 'Real dataset question');
          await page.press('#q', 'Enter');
          await page.waitForSelector('#msgs strong:has-text("Test response")');
          assert.ok(!JSON.stringify(lastCoachBody).includes('Sample secret question'));

          // Switch back to Sample
          await page.goto('http://dashboard.test/#/sources');
          await page.click('#toggleSrc');
          await page.waitForSelector('#srcpill:has-text("Sample data")');

          // Failed /api/status must NOT wipe profile fields on step goal save
          failStatus = true;
          allowHttp500Console = true;
          lastSettingsBody = null;
          await page.goto('http://dashboard.test/#/trends');
          await page.goto('http://dashboard.test/#/sources');
          await page.waitForSelector('#setForm');
          await page.fill('#setForm [name="stepGoal"]', '11500');
          await page.click('#setForm button[type=submit]');
          await page.waitForSelector('#goalStatus:has-text("Saved")');
          assert.equal(lastSettingsBody.stepGoal, 11500);
          assert.equal('displayName' in lastSettingsBody, false);
          assert.equal('age' in lastSettingsBody, false);
          assert.equal('sex' in lastSettingsBody, false);
          failStatus = false;
          allowHttp500Console = false;

          // Context preview dataset guards + delayed reply clear race
          await page.goto('http://dashboard.test/#/coach');
          await page.click('#ctxBtn');
          await page.waitForSelector('#ctx:not([hidden])');
          assert.equal(lastCtxQuery?.expectedDataset, 'sample');
          assert.equal(lastCtxQuery?.clearGen, '0');
          assert.equal(lastCtxQuery?.accountKey, 'local');
          coachDelayMs = 150;
          await page.fill('#q', 'Delayed message before clear');
          await page.press('#q', 'Enter');
          await page.click('#clearChat');
          await page.waitForTimeout(220);
          assert.ok(!(await page.innerText('#msgs')).includes('Test response'));
          coachDelayMs = 0;
        }
      }
    }

    // Exercise the same API boundary with missing and unusually dense readings.
    const stress = structuredClone(realDash);
    activeDashboard = stress;
    const recent = stress.rows.at(-1);
    Object.assign(recent, {
      steps: 13050, steps_hourly: null, strain: 17.4, strain_target: { low: 12.2, high: 15.3 },
      recovery: 100, sleep_minutes: 825, sleep_score_val: null,
    });
    stress.sleep = [];
    stress.meta = { updatedAt: '2025-06-14T12:00:00Z' };
    stress.habits[0].label = 'MindfulnessWithoutNotifications';
    Object.assign(recent.health_monitor.vitals[0], { value: null, pos: 0.5 });
    stress.exercises = [6, 12, 14, 20, 16].map((duration_min, i) => ({
      date: recent.date, name: 'Walk', start: recent.date + 'T1' + (i + 1) + ':00:00', duration_min,
    }));
    stress.fitnessAge.factors[0].years = 4.5;
    googleStatus = { connected: true, clientConfigured: true, email: 'bartholomew.fitzgerald@northwind-industries-holdings.example.com',
      lastError: 'GOOGLE_HEALTH_ACTIVITY_DATA_SOURCE_UNAVAILABLE' };
    await page.goto('http://dashboard.test/?fixture=dense#/today');
    await page.waitForSelector('#throughMount canvas');
    assert.match(await page.innerText('#throughCard'), /5 workouts · 68m/);
    assert.match(await page.innerText('main'), /\+3,050 over goal/);
    assert.match(await page.innerText('.rings'), /13h 45m/);
    assert.equal(await page.locator('.vital-row:first-child .gauge em').count(), 0);
    for (const width of [768, 820, 900, 1024, 1100, 1280, 1440, 390, 360, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const ringSize = width <= 360 ? 84 : width <= 760 ? 96 : 130;
      await page.waitForFunction((n) => document.querySelector('.ring canvas')?.clientWidth === n, ringSize);
      if (width > 760) await checkHeader(width);
      await checkRings();
    }
    await page.click('.fitness-jump');
    await page.waitForSelector('#ageSpectrum');
    assert.match(await page.innerText('#ageSpectrum'), /29 yr/);
    assert.match(await page.innerText('.impact-axis'), /\+5/);
    await page.click('.age-lever a');
    await page.waitForSelector('#q');
    assert.match(await page.inputValue('#q'), /fitness age/);
    coachAnswer = '| Daily measure | Monday | Tuesday | Wednesday | Thursday | Friday |\n|---|---|---|---|---|---|\n| Recovery | 82 | 73 | 84 | 75 | 76 |';
    await page.press('#q', 'Enter');
    await page.waitForSelector('.msg.md table');
    assert.ok(await page.locator('.msg.md table').last().evaluate((el) => el.scrollWidth > el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
    for (const route of ['sources', 'journal', 'patterns', 'movement']) {
      await page.goto('http://dashboard.test/#/' + route);
      if (route === 'sources') await page.waitForSelector('#ghSyncNow');
      if (route === 'journal') {
        await page.click('[data-info="Mark unwell"]');
        assert.equal(await page.getAttribute('#sickToggle', 'aria-pressed'), 'false');
        await page.keyboard.press('Escape');
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), route + ' overflowed with long labels');
    }
    assert.match(await page.innerText('.hourly-empty'), /13,050 steps/);
    assert.equal(await page.locator('[data-out="Steps"]').count(), 0);
    recent.steps_hourly = Array(24).fill(0);
    recent.steps = 10000;
    recent.recovery = 57;
    recent.sleep_score_val = 75;
    recent.strain = 21;
    await page.reload();
    await page.waitForSelector('.hourly-empty');
    assert.match(await page.innerText('.hourly-empty'), /10,000 steps/);
    await page.click('[data-mt="1"]');
    await page.waitForSelector('#movePulseMount canvas');
    await page.goto('http://dashboard.test/#/today');
    await page.waitForSelector('#throughMount canvas');
    assert.match(await page.innerText('main'), /Goal reached/);
    await checkRings();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.waitForFunction(() => document.querySelector('.ring canvas')?.clientWidth === 130);
    await checkRings();

    // Verify coarse-pointer 16px input rule across mobile
    const coarseCtx = await browser.newContext({ hasTouch: true, viewport: { width: 390, height: 844 } });
    const cPage = await coarseCtx.newPage();
    await cPage.route('**/*', (route) => {
      const url = new URL(route.request().url());
      const name = url.pathname;
      if (name === '/api/dashboard') return route.fulfill({ json: sampleDash });
      if (name === '/api/status') return route.fulfill({ json: { status: sampleDash.status, coach: sampleDash.coach, sources: [], settings: personalSettings } });
      if (name === '/api/google-health/status') return route.fulfill({ json: { available: true, clientConfigured: false, connected: false } });
      if (name === '/' || /^\/(fonts|vendor)\//.test(name) || ['/styles.css', '/favicon.svg', '/app.js', '/poolside.js'].includes(name)) {
        return route.fulfill({ path: path.join(__dirname, '../public', name === '/' ? 'index.html' : name) });
      }
      return route.abort();
    });
    await cPage.goto('http://dashboard.test/#/sources');
    await cPage.waitForSelector('#setForm input');
    const minFont = await cPage.evaluate(() => Math.min(...[...document.querySelectorAll('input, select, textarea')].filter((el) => el.offsetParent !== null).map((el) => parseFloat(getComputedStyle(el).fontSize))));
    assert.ok(minFont >= 16, `expected coarse-pointer inputs >= 16px, got ${minFont}px`);
    await coarseCtx.close();

    assert.deepEqual(errors, []);
    console.log('OK: all 16 Poolside Rich routes verified across 1600/1024/820/768/390/320px, coarse 16px inputs, check-in queue & Coach isolation');
  } finally {
    await browser.close();
  }
}

test().catch((error) => { console.error(error); process.exitCode = 1; });
