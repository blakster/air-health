'use strict';
// Offline smoke test. Playwright serves only bundled assets and synthetic API responses.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { generateSample } = require('../lib/sample');
const { build } = require('../lib/analytics');
const { sampleDay } = require('../lib/intraday');

async function test() {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await browser.newPage({ reducedMotion: 'reduce' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(5000);
    const dashboard = build({ ...generateSample(40, '2025-06-14'), isSample: true },
      { stepGoal: 10000, sleepGoalMinutes: 450 });
    dashboard.status = { real: { days: 0, imports: [] } };
    dashboard.sources = [];
    dashboard.coach = { configured: true };
    const phone = { paired: true, origins: [], device: { name: 'Test phone', pairedAt: 1 } };
    const dates = dashboard.rows.map(row => row.date);
    const last = dashboard.rows.at(-1);
    const previous = dashboard.rows.at(-2);
    Object.assign(last, { recovery: null, sleep_minutes: null, steps: 6000, steps_hourly: Array(24).fill(250) });
    let recoveryRequest;
    await page.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      const name = url.pathname;
      const reply = json => route.fulfill({ json });
      if (url.origin !== 'http://dashboard.test') {
        errors.push('Unexpected external request');
        return route.abort();
      }
      if (name === '/api/dashboard') return reply(dashboard);
      if (name === '/api/intraday') return reply({ dates, sample: true });
      if (name.startsWith('/api/intraday/')) return reply(sampleDay(name.split('/').pop(), 60));
      if (name === '/api/coach') return reply({ answer: '**Test response**' });
      if (name === '/api/hc/info') return reply(phone);
      if (name === '/api/day-tag') return reply({ ok: true, tag: request.postDataJSON() });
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
        if (section === 'sleep') await page.click('[data-v="14"]');
        if (section === 'heart') {
          await page.click('#ihPrev');
          await page.waitForSelector('#ihDate:has-text("13 June")');
        }
        if (section === 'coach') {
          await page.fill('#q', 'Compare my sleep this week');
          await page.press('#q', 'Enter');
          await page.waitForSelector('#msgs strong:has-text("Test response")');
          await page.click('#clearChat');
        }
        if (section === 'data') {
          await page.click('#hcSleepResync');
          await page.waitForSelector('#hcSleepResync:has-text("requested")');
          assert.deepEqual(recoveryRequest, { sleep: true, days: 3 });
        }
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), section + ' overflow at ' + width);
      }
    }
    assert.deepEqual(errors, []);
    console.log('OK: responsive dashboard, sleep fallback, scrubbing, day selection, Coach and sleep recovery');
  } finally {
    await browser.close();
  }
}
test().catch(error => { console.error(error); process.exitCode = 1; });
