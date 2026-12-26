/* Air Health — Data page card "Phone sync (Health Connect)". Loaded before app.js; pageData() calls window.hcCard(grid). */
(function () {
  const style = document.createElement('style');
  style.textContent = `
  .hc .paircode{font-family:var(--serif);font-size:2.1rem;letter-spacing:.08em;font-variant-numeric:tabular-nums;margin:4px 0 2px}
  .hc .pairbox{display:flex;gap:18px;align-items:center;flex-wrap:wrap;padding:14px;border-radius:var(--r-ctl);background:var(--sheet-2);box-shadow:inset 0 0 0 1px var(--rule);margin:12px 0}
  .hc .qr{width:148px;height:148px;background:#fff;border-radius:8px;padding:6px;flex:none}.hc .qr svg{width:100%;height:100%;display:block}
  .hc dl{display:grid;grid-template-columns:auto 1fr;gap:6px 16px;margin:0 0 4px;font-size:.875rem}.hc dt{color:var(--text-3)}.hc dd{margin:0;font-variant-numeric:tabular-nums}
  .hc .types{color:var(--text-3);font-size:.8125rem}`;
  document.head.appendChild(style);

  const e = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ist = (t) => (t ? `${new Date(t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })} IST` : '—');
  const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
  const day = (d) => { const x = new Date(d + 'T00:00:00Z'); return `${x.getUTCDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][x.getUTCMonth()]}`; };
  const TYPE = { Steps: 'steps', Distance: 'distance', TotalCaloriesBurned: 'calories', ActiveCaloriesBurned: 'active calories', HeartRate: 'heart rate', RestingHeartRate: 'resting HR', HeartRateVariabilityRmssd: 'HRV', SleepSession: 'sleep', OxygenSaturation: 'SpO₂', RespiratoryRate: 'breathing', SkinTemperature: 'skin temp', Vo2Max: 'VO₂ max', ExerciseSession: 'workouts', Weight: 'weight' };
  let timer = null;

  async function post(path, body) { const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); if (r.status === 401) { location.href = '/login'; throw new Error('auth'); } return r.json(); }

  const CHEV = '<svg class="disc-chev" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const PHONE_ICO = '<span class="svc-ico" style="--svc-tone:var(--sleep-ink)" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M10.5 18h3"/><path d="M9.5 10.5l1.6 1.6 3.4-3.6"/></svg></span>';

  function body(s) {
    const apk = s.apk ? `<a class="btn ghost" href="${e(s.apk.url)}" download>Download APK (${mb(s.apk.size)})</a>` : '<span class="pill">APK not built</span>';
    if (!s.paired) return `
      <p style="margin:0 0 12px;color:var(--text-2)">Auto-sync every 15 min from Health Connect on Android.</p>
      <div class="row">${apk}<button type="button" class="btn${s.apk ? '' : ' ghost'}" id="hcPair">Pair phone</button></div><div id="hcCode"></div>
      <details class="mini-disc"><summary>Setup steps (3)${CHEV}</summary>
        <ol class="steps" style="margin:.2rem 0 .4rem"><li>Open this dashboard over Tailscale on Android, install the APK, and allow your browser to install unknown apps when prompted.</li>
        <li>In Google Health: <b>Connections › Partner apps › Sync your favorite health apps</b> and allow all.</li>
        <li>Tap <b>Pair phone</b> above to create a code/QR, then open <b>Air Health Sync</b> to scan or enter it.</li></ol>
      </details>`;
    const list = Array.isArray(s.origins) ? s.origins.filter((o) => o && typeof o === 'object') : [];
    const origins = list.length ? `<h3>Origins</h3><div class="sources">${list.map((o) => `<div class="s"><span><b>${e(o.label || o.pkg || 'Source')}</b><small>${e(o.pkg || '')}${Array.isArray(o.devices) && o.devices.length ? ` · ${e(o.devices.join(', '))}` : ''}</small><small class="types">${Object.entries(o.types || {}).filter(([, n]) => n).map(([t, n]) => `${e(TYPE[t] || t)} ${Number(n).toLocaleString('en-IN')}`).join(' · ') || 'no new records'}</small></span>${o.preferred ? '<span class="pill real"><i></i>Preferred</span>' : '<span class="pill">Fallback</span>'}</div>`).join('')}</div><p class="note">Phone data replaces Takeout per day and metric; totals use one source and never double-count.</p>` : '';
    const dev = s.device && typeof s.device === 'object' ? s.device : {};
    const rng = Array.isArray(s.range) && s.range.length === 2 ? ` (${day(s.range[0])} – ${day(s.range[1])})` : '';
    return `
      <dl><dt>Phone</dt><dd>${e(dev.name || 'Paired phone')}</dd><dt>Paired</dt><dd>${ist(dev.pairedAt)}</dd><dt>Last sync</dt><dd>${s.lastIngestAt ? ist(s.lastIngestAt) : 'Waiting for first sync'}</dd>
      <dt>Synced</dt><dd>${s.days ? `${s.days} ${s.days === 1 ? 'day' : 'days'}${rng}` : '—'}</dd><dt>Records</dt><dd>${(Number(s.records) || 0).toLocaleString('en-IN')}</dd></dl>
      ${origins}
      <div class="row" style="margin-top:14px">${apk}<button type="button" class="btn" id="hcSleepResync" title="Re-read SleepSession for the last 3 nights (Sync 1.1.1+).">${s.sleepResync ? `Sleep recovery requested (${s.sleepResync.days}n)` : 'Recover last-night sleep'}</button><button type="button" class="btn ghost" id="hcHrResync" title="Re-read missing HeartRate records for the last 14 days.">${s.hrResync ? `HR recovery requested (${s.hrResync.days}d)` : 'Recover missing HR'}</button><button type="button" class="btn ghost" id="hcResync" title="Resend whole Health Connect history">${s.resync ? 'Full resend requested' : 'Resend all'}</button><button type="button" class="btn ghost" id="hcPair">Switch phone</button><button type="button" class="btn danger" id="hcUnpair">Unpair</button></div><div id="hcCode"></div>`;
  }

  function showCode(j) {
    const box = document.getElementById('hcCode'); if (!box) return;
    clearInterval(timer);
    const tick = () => {
      const left = Math.max(0, Math.round((j.expiresAt - Date.now()) / 1000));
      const t = document.getElementById('hcLeft'); if (t) t.textContent = left ? `Expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : 'Expired. Make a new code.';
      if (!left) clearInterval(timer);
    };
    box.innerHTML = `<div class="pairbox">${j.qr ? `<div class="qr" aria-label="Pairing QR code">${j.qr}</div>` : ''}<div><div class="note" style="margin:0">Pairing code for Air Health Sync</div><div class="paircode">${e(j.code)}</div>
      <div class="note" style="margin:0" id="hcLeft"></div><div class="note">Server address: <code>${e(j.server)}</code>. The code works once. The phone then gets its own private key; the code is not a password for this site.</div></div></div>`;
    tick(); timer = setInterval(tick, 1000);
    // Refresh the card once the phone has paired.
    const poll = setInterval(async () => { if (!document.getElementById('hcCode')) return clearInterval(poll); const s = await (await fetch('/api/hc/info')).json(); if (!s.pairingActive) { clearInterval(poll); clearInterval(timer); render(s); } }, 3000);
  }

  let card = null;
  function render(s) {
    if (!card || !card.isConnected) return;
    card.innerHTML = `<h2><span class="card-title-ico">${PHONE_ICO}Phone sync</span> ${s.paired ? '<span class="pill real"><i></i>Paired</span>' : '<span class="pill">Not paired</span>'}</h2>${body(s)}`;
    const p = card.querySelector('#hcPair'); if (p) p.onclick = async () => { if (s.paired && !confirm('Pair a different phone? The current phone will stop syncing.')) return; p.disabled = true; try { showCode(await post('/api/hc/pair')); } finally { p.disabled = false; } };
    const sl = card.querySelector('#hcSleepResync'); if (sl) sl.onclick = async () => { sl.disabled = true; try { render(await post('/api/hc/resync', { sleep: true, days: 3 })); } finally { sl.disabled = false; } };
    const hr = card.querySelector('#hcHrResync'); if (hr) hr.onclick = async () => { hr.disabled = true; try { render(await post('/api/hc/resync', { hr: true, days: 14 })); } finally { hr.disabled = false; } };
    const rs = card.querySelector('#hcResync'); if (rs) rs.onclick = async () => { if (!confirm('Resend the phone\'s whole Health Connect history? This is slow. Prefer "Recover last-night sleep" when only sleep is missing.')) return; render(await post('/api/hc/resync')); };
    const u = card.querySelector('#hcUnpair'); if (u) u.onclick = async () => { if (!confirm('Unpair this phone? It stops syncing. Data already synced stays on the dashboard.')) return; render(await post('/api/hc/unpair')); };
  }

  window.hcCard = async function (grid) {
    if (!grid) return;
    card = document.createElement('div'); card.className = 'card hc'; card.innerHTML = `<h2><span class="card-title-ico">${PHONE_ICO}Phone sync</span></h2><p class="calm">Loading…</p>`;
    const gh = grid.querySelector('#ghCard');
    const first = grid.firstElementChild;
    const anchor = gh || first;
    grid.insertBefore(card, anchor ? anchor.nextSibling : null);
    try { const r = await fetch('/api/hc/info'); if (r.status === 401) return (location.href = '/login'); render(await r.json()); }
    catch (err) { card.innerHTML = `<h2><span class="card-title-ico">${PHONE_ICO}Phone sync</span></h2><p class="calm">Unavailable (${e(err.message)}).</p>`; }
  };
})();
