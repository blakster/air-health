<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/poise-logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/poise-logo-light.svg">
    <img src="docs/poise-logo-light.svg" width="72" height="72" alt="Poise logo" />
  </picture>
</p>

<h1 align="center">Poise</h1>

<p align="center">Local-first health dashboard for Fitbit Air &amp; Google Health.</p>

<p align="center">
  <a href="#quick-start"><strong>Quick start</strong></a> ·
  <a href="#data-sources">Data sources</a> ·
  <a href="#coach">Coach</a> ·
  <a href="#privacy">Privacy</a> ·
  <a href="#screenshots">Screenshots</a>
</p>

<p align="center">
  <img src="docs/screenshots/desktop-today.png" width="100%" alt="Poise Today view showing Recovery, Sleep, Strain rings, intraday heart rate, and overnight vitals (sample data)" />
</p>

Poise runs on **the machine you own** and brings sleep, recovery, overnight vitals, intraday heart rate, strain, and an optional AI coach into one calm interface. There is no Poise cloud for health data — only optional Coach calls you configure yourself (SuperGrok or an API key).

## Why self-host

- **Privacy** — store, passcode, OAuth tokens, and exports live under `data/` (gitignored)
- **Your network** — runs locally or over your private network (e.g. Tailscale)
- **No account required** for the dashboard itself — one passcode on first run

> Screenshots below use **sample** numbers, not anyone’s real health export.

<p align="center">
  <img src="docs/screenshots/desktop-heart.png" width="48%" alt="Movement · Pulse (sample)" />
  <img src="docs/screenshots/desktop-coach.png" width="48%" alt="Coach (sample)" />
</p>

## Quick start

```bash
git clone https://github.com/blakster/poise.git
cd poise
cp .env.example .env   # optional
npm install
./start.sh             # http://localhost:4870  (override with PORT=…)
```

Passcode is written to `data/.passcode` on first run (or set `APP_PASSCODE` in `.env`).

Stack: Node 22 + Express, vanilla JS + Chart.js — no frontend build step. JSON store: `data/store.json`.

**Theme:** Poise follows your device by default. Use the header to switch between light and dark. On mobile, choose **Data sources → Appearance → Device** to follow your system again. Poise saves your choice in `localStorage`.

## Data sources

### 1. Google Health API v4 (live sync)

Connect your Google account directly on the **Data sources** page to pull sleep, vitals, workouts, steps, and intraday heart rate automatically every 15 minutes.

### 2. Google Takeout

1. Export Fitbit / Google Health from [Google Takeout](https://takeout.google.com/)
2. Open **Data sources** in the dashboard → upload the zip(s), an extracted folder, or loose JSON/CSV
3. Until you import or connect Google Health API, the UI shows clearly labelled **sample data** (~60 days)

## Coach

On the **Coach** page:

1. **Connect SuperGrok** — device-code login (tokens in `data/.coach-oauth.json`), or
2. **API key** — XAI / OpenAI / Anthropic / Gemini (saved under `data/.coach-secrets.json`, or set keys in `.env`)

Keys never go to the browser. Coach receives a compact snapshot of loaded metrics (not the raw Takeout zip). Wellness guidance only — **not medical advice**.

Optional personalization:

```bash
DISPLAY_NAME=Alex   # greeting + coach tone; default "there"
```

## Privacy

| What | Where |
|------|-------|
| Metrics, imports, passcode | `data/` on your machine — **not** in git |
| Google Health API tokens | `data/google-health-auth.json` (mode `0600`) |
| Coach providers | Only the prompt context the app builds (see in-app “What Coach sees”) |

## Screenshots

| Today | Movement · Pulse | Coach |
|-------|-------|-------|
| ![](docs/screenshots/desktop-today.png) | ![](docs/screenshots/desktop-heart.png) | ![](docs/screenshots/desktop-coach.png) |

Light theme (sample):

| Today | Movement · Pulse |
|-------|-------|
| ![](docs/screenshots/desktop-today-light.png) | ![](docs/screenshots/desktop-heart-light.png) |

## Tests

```bash
python3 scripts/make_synthetic_export.py /tmp/synthetic_takeout.zip
node scripts/test_parser.js /tmp/synthetic_takeout.zip
node scripts/test_coach_oauth.js
node scripts/test_google_health_api.js
node scripts/test_dashboard.js
node scripts/test_integrity.js
```

## License

MIT — see [LICENSE](LICENSE).
