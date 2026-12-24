# Kindle Dashboard

A Cloudflare Worker that renders dashboard images for an old Kindle (Kindle 4, 600×800 e-ink display). The Kindle polls a PNG URL, the worker builds an HTML page from live data, screenshots it with Cloudflare Browser Rendering, converts it to the single-channel grayscale PNG the Kindle expects, and stores the result in R2.

There are two dashboard variants sharing the same pipeline:

| Variant | URL param | R2 key | Contents |
|---|---|---|---|
| Default | *(none)* | `dashboard.png` | Bikram Sambat date, room temperature, current weather, 5-day forecast, next transit connections |
| Calendar ("Nepali Patro") | `variant=calendar` | `calendar.png` | Large two-column Nepali date hero (big Devanagari date on the left; Nepali weekday, tithi and today's festivals/events on the right), room temperature, current weather, 5-day forecast |

Both variants are 600×800 grayscale PNGs designed for the Kindle's e-ink screensaver pipeline.

## Data sources

- **Home Assistant** (REST API) — room temperature sensor, current weather + daily forecast (`weather.get_forecasts`), and for the default variant the BS date sensors and transit connection sensors.
- **[`@namlo/nepali-calendar`](https://www.npmjs.com/package/@namlo/nepali-calendar)** (bundled, offline) — used by the calendar variant for AD→BS conversion, panchang (tithi, nakshatra computed at Kathmandu sunrise), Devanagari numerals/weekdays, and curated festivals/holidays. No external calendar API is called.
- The calendar date is computed from the `Asia/Kathmandu` clock, so the Nepali day rolls over at midnight Nepal time regardless of the worker's UTC runtime. "Updated at" and transit times are formatted in `Europe/Berlin`.

## How rendering works

1. A request triggers `generateAndStore(env, battery, variant)`.
2. `buildDashboardHtml` fetches the data, builds template tokens and substitutes `{{TOKEN}}` placeholders in the variant's HTML template.
3. `generateAndStore` injects a CSS `zoom` of `600/1080` so the 1080×1440 design canvas renders crisply into a 600×800 viewport.
4. `@cloudflare/puppeteer` (Cloudflare Browser Rendering, binding `MYBROWSER`) screenshots the page at 600×800.
5. `fast-png` converts the screenshot to an 8-bit **single-channel grayscale** PNG — the Kindle's eips screensaver path misinterprets RGB pixel data.
6. The PNG is stored in the R2 bucket under the variant's key (`dashboard.png` or `calendar.png`).

Battery level: when a request carries `?battery=<n>`, the worker stores it in R2 (`battery.txt`) and renders it in the footer. Renders without a battery reading (e.g. `/run`) fall back to the last stored value so the footer doesn't blank out between device polls.

## HTTP routes

| Route | Behaviour |
|---|---|
| `GET /dashboard.png` | Serve the stored `dashboard.png` from R2. Returns `404 Not generated yet` if it has never been rendered. |
| `GET /dashboard.png?variant=calendar` | Serve the stored `calendar.png`. |
| `GET /dashboard.png?battery=<n>` (optionally `&variant=calendar`) | Render a fresh PNG, store the battery value, store the new PNG, and return it. This is the Kindle poll path. |
| `GET /run` (optionally `?variant=calendar`) | Manually render and store the PNG. Returns `Generated (default)` / `Generated (calendar)`. |
| `GET /preview` (optionally `?variant=calendar`) | Return the templated HTML with live data. Cheap — no browser launch, no R2 write. Useful for iterating on layout. |

Without `variant=calendar`, every route behaves as the original v1 dashboard.

## Setup

Requirements: Node 18+, a Cloudflare account with Workers, R2, and Browser Rendering enabled.

```bash
npm install
```

Create `.dev.vars` for local development (it is gitignored):

```bash
HA_TOKEN=your-home-assistant-long-lived-access-token
```

The bindings and non-secret variables are declared in both `wrangler.toml` (used by `wrangler`) and `cloudflare.config.ts` (used by the `cf` CLI):

- `DASHBOARD_BUCKET` — R2 bucket `kindle-dashboard`
- `MYBROWSER` — Browser Rendering binding
- `HA_BASE_URL`, `HA_ROOM_ENTITY_ID`, `HA_WEATHER_ENTITY_ID`, `HA_BS_DAY_ENTITY_ID`, `HA_BS_MONTH_ENTITY_ID`, `HA_BS_YEAR_ENTITY_ID`, `HA_TRANSIT_ENTITY_PREFIX` — Home Assistant connection details

## Local development

```bash
npm run dev        # cf dev, listens on http://localhost:8787
```

Useful local commands:

```bash
# View the HTML with live data (no screenshot)
curl "http://localhost:8787/preview?variant=calendar"

# Render and store locally (R2 is local miniflare state in dev)
curl "http://localhost:8787/run?variant=calendar"

# Fetch the resulting PNG
curl "http://localhost:8787/dashboard.png?variant=calendar" -o calendar.png

# Simulate a Kindle poll (renders fresh with battery)
curl "http://localhost:8787/dashboard.png?variant=calendar&battery=85" -o calendar.png
```

`calendar-preview.png` in the repo root is an RGB/RGBA convenience copy of the calendar render for viewing in normal image viewers (the real output is grayscale).

## Deploy

```bash
npx wrangler login      # once
npm run deploy          # runs `cf deploy` using cloudflare.config.ts
# or: npx wrangler deploy   (uses wrangler.toml)
```

Production secret (`.dev.vars` is local only):

```bash
npx wrangler secret list
npx wrangler secret put HA_TOKEN
```

After deploying, generate the calendar PNG once and verify:

```bash
curl "https://<your-worker-url>/run?variant=calendar"
curl "https://<your-worker-url>/dashboard.png?variant=calendar" -o calendar.png
```

## Kindle setup

Point the Kindle at the variant it should display. Include a `battery` query parameter if you want each poll to trigger a fresh render:

```
https://<your-worker-url>/dashboard.png?variant=calendar&battery=<level>
```

Notes:

- A plain request **without** `battery` only serves the last stored PNG — it does not regenerate. Fresh renders happen on battery-bearing requests and on `/run`.
- A single request renders a single variant; to keep both dashboards fresh, poll both URLs.
- The worker currently exports only the `fetch` handler and has no cron trigger configured. A stored PNG can go stale if nothing polls it; add a `scheduled()` handler plus a Cron Trigger in `cloudflare.config.ts` / `wrangler.toml` if you need background refreshes.

## Project structure

```
worker.js                Cloudflare Worker: data fetching, templating, screenshot, routes
kindle-dashboard.html    Default (v1) dashboard template
kindle-calendar.html     Nepali Patro (v2) dashboard template
wrangler.toml            Wrangler config (bindings, vars)
cloudflare.config.ts     cf CLI config (bindings, vars)
package.json             Dependencies and cf scripts (dev, deploy, build)
calendar-preview.png     Viewable color copy of the calendar render
dashboard-*.png          Reference screenshots of the default dashboard
```

### Template notes

- Both templates are plain HTML/CSS using `{{TOKEN}}` placeholders filled by `render()` in `worker.js`.
- Layout is designed on a **1080×1440** canvas and scaled down by CSS `zoom` to 600×800. Fonts are Mukta (Devanagari) and Inter (Latin) loaded from Google Fonts during the browser render.
- `kindle-calendar.html` uses an inline script that measures the date string after the Mukta font loads and shrinks the date font when needed, so wide dates like `३० आश्विन` stay on one line inside the fixed-width left column.
- Rendered colors are pure black/white/gray so the grayscale conversion is lossless.
