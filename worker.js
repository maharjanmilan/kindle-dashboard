import puppeteer from "@cloudflare/puppeteer";
import { decode, encode } from "fast-png";
import dashboardHtml from "./kindle-dashboard.html";

// Kindle's eips-based screensaver pipeline expects a true single-channel
// grayscale PNG — an RGB PNG gets its pixel data misinterpreted, which
// looks like a garbled/stretched image on-device. The dashboard is already
// pure black/white/gray, so this conversion is lossless.
function toGrayscalePng(rgbaPng) {
  const img = decode(rgbaPng);
  const { width, height, data, channels } = img;
  const gray = new Uint8Array(width * height);
  for (let i = 0, p = 0; p < gray.length; i += channels, p++) {
    gray[p] = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
  }
  return encode({ width, height, channels: 1, depth: 8, data: gray });
}

// Maps Home Assistant condition strings to the icon symbols defined in kindle-dashboard.html
const CONDITION_ICON = {
  "clear-night": "icon-sunny",
  sunny: "icon-sunny",
  partlycloudy: "icon-partly-cloudy",
  cloudy: "icon-cloudy",
  fog: "icon-cloudy",
  rainy: "icon-rainy",
  pouring: "icon-rainy",
  snowy: "icon-snowy",
  "snowy-rainy": "icon-snowy",
  lightning: "icon-thunderstorm",
  "lightning-rainy": "icon-thunderstorm",
};

const CONDITION_LABEL = {
  "clear-night": "Clear",
  sunny: "Sunny",
  partlycloudy: "Partly cloudy",
  cloudy: "Cloudy",
  fog: "Foggy",
  rainy: "Rainy",
  pouring: "Heavy rain",
  snowy: "Snowy",
  "snowy-rainy": "Snow & rain",
  lightning: "Thunderstorm",
  "lightning-rainy": "Thunderstorm",
};

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// Simple {{TOKEN}} templating — no library needed.
function render(template, data) {
  return template.replace(/{{\s*(\w+)\s*}}/g, (match, key) =>
    key in data ? String(data[key]) : match
  );
}

async function haGet(env, path) {
  const res = await fetch(`${env.HA_BASE_URL}${path}`, {
    headers: { Authorization: `Bearer ${env.HA_TOKEN}` },
  });
  if (!res.ok) throw new Error(`Home Assistant GET ${path} failed: ${res.status}`);
  return res.json();
}

async function haPost(env, path, body) {
  const res = await fetch(`${env.HA_BASE_URL}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.HA_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Home Assistant POST ${path} failed: ${res.status}`);
  return res.json();
}

async function getRoomTemp(env) {
  const state = await haGet(env, `/api/states/${env.HA_ROOM_ENTITY_ID}`);
  return parseFloat(state.state).toFixed(1);
}

async function getWeather(env) {
  const state = await haGet(env, `/api/states/${env.HA_WEATHER_ENTITY_ID}`);
  const condition = state.state; // e.g. "partlycloudy"
  const currentTemp = state.attributes.temperature;

  // Modern Home Assistant (2023.9+) no longer exposes forecast as an
  // attribute — it's fetched via the weather.get_forecasts action instead.
  const forecastRes = await haPost(
    env,
    "/api/services/weather/get_forecasts?return_response",
    { entity_id: env.HA_WEATHER_ENTITY_ID, type: "daily" }
  );
  // Skip index 0 (today) — today's conditions are already shown in the
  // date/weather cards, so the forecast row covers the next 5 days only.
  const forecast = (
    forecastRes.service_response?.[env.HA_WEATHER_ENTITY_ID]?.forecast || []
  ).slice(0, 6);

  return { condition, currentTemp, forecast };
}

async function getBsDate(env) {
  const [day, month, year] = await Promise.all([
    haGet(env, `/api/states/${env.HA_BS_DAY_ENTITY_ID}`),
    haGet(env, `/api/states/${env.HA_BS_MONTH_ENTITY_ID}`),
    haGet(env, `/api/states/${env.HA_BS_YEAR_ENTITY_ID}`),
  ]);
  return { day: day.state, month: month.state, year: year.state };
}

function getUpdatedAt() {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Berlin",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date());
}

function formatTransitTime(iso) {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Berlin",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}

// Individual connections can be missing/stale — don't let one bad entity
// take down the whole dashboard render.
async function haGetSafe(env, path) {
  try {
    return await haGet(env, path);
  } catch {
    return null;
  }
}

async function getTransit(env) {
  const ids = [1, 2, 3, 4, 5, 6, 7].map((n) => `${env.HA_TRANSIT_ENTITY_PREFIX}${n}`);

  // Each of the 5 sensors is an independent alternate route (not slices of
  // one shared departure board — confirmed by testing: updating only one
  // left the other 4 stale on unrelated routes/times), so all 5 genuinely
  // need their own refresh call.
  await haPost(env, "/api/services/homeassistant/update_entity", {
    entity_id: ids,
  }).catch(() => {}); // best-effort — a stale reading beats a failed render

  const states = await Promise.all(
    ids.map((id) => haGetSafe(env, `/api/states/${id}`))
  );
  return states.map((s) => {
    if (!s) return null;
    const a = s.attributes;
    return {
      // "Departure" is always "City, Street" — drop the city, whatever it
      // is, since every connection here starts from the same home location.
      start: (a.Departure || "").split(",")[0].trim(),
      line: a.Name,
      dep: formatTransitTime(a["Departure Time"]),
      arr: formatTransitTime(a["Arrival Time"]),
    };
  });
}

async function getLastBattery(env) {
  const obj = await env.DASHBOARD_BUCKET.get("battery.txt");
  return obj ? (await obj.text()).trim() : null;
}

async function setLastBattery(env, battery) {
  await env.DASHBOARD_BUCKET.put("battery.txt", String(battery));
}

function buildTemplateData(roomTemp, weather, bsDate, battery, transit) {
  const data = {
    DATE_BS: `${bsDate.day} ${bsDate.month}`,
    DATE_YEAR: bsDate.year,
    ROOM_TEMP: roomTemp,
    COND_ICON: CONDITION_ICON[weather.condition] || "icon-cloudy",
    COND_TEXT: CONDITION_LABEL[weather.condition] || weather.condition,
    COND_TEMP: weather.currentTemp,
    UPDATED_AT: getUpdatedAt(),
    BATTERY_LABEL: battery != null ? `${battery}%` : "—",
  };

  weather.forecast.forEach((day, i) => {
    const n = i + 1;
    const dow = DAY_NAMES[new Date(day.datetime).getDay()];
    data[`DAY${n}_NAME`] = dow;
    data[`DAY${n}_ICON`] = CONDITION_ICON[day.condition] || "icon-cloudy";
    data[`DAY${n}_HIGH`] = Math.round(day.temperature);
    data[`DAY${n}_LOW`] = Math.round(day.templow ?? day.temperature);
  });

  transit.forEach((t, i) => {
    const n = i + 1;
    data[`T${n}_START`] = t ? t.start : "—";
    data[`T${n}_LINE`] = t ? t.line : "—";
    data[`T${n}_DEP`] = t ? t.dep : "—";
    data[`T${n}_ARR`] = t ? t.arr : "—";
  });

  return data;
}

async function buildDashboardHtml(env, battery) {
  const [roomTemp, weather, bsDate, transit] = await Promise.all([
    getRoomTemp(env),
    getWeather(env),
    getBsDate(env),
    getTransit(env),
  ]);
  console.log(transit);

  const data = buildTemplateData(roomTemp, weather, bsDate, battery, transit);
  return render(dashboardHtml, data);
}

async function generateAndStore(env, battery) {
  // Cron-triggered refreshes don't know the battery level — fall back to
  // the last value a real device request supplied, so it doesn't blank
  // out between the Kindle's own polls.
  const resolvedBattery = battery ?? (await getLastBattery(env));
  let html = await buildDashboardHtml(env, resolvedBattery);

  // The template is laid out for a 1080x1440 design canvas (matches the
  // Kindle's 600x800 aspect ratio). Rendering at the real target size and
  // scaling down via CSS zoom keeps text/icons crisp — better than
  // screenshotting large and resampling the bitmap afterward.
  const TARGET_WIDTH = 600;
  const TARGET_HEIGHT = 800;
  const DESIGN_WIDTH = 1080;
  const DESIGN_HEIGHT = DESIGN_WIDTH * (TARGET_HEIGHT / TARGET_WIDTH);
  const zoom = TARGET_WIDTH / DESIGN_WIDTH;
  // `vh` is computed against the un-zoomed viewport in Chromium, so the
  // template's `min-height:100vh` doesn't give the flex rows the full
  // design-space height to grow into once zoomed out. Pin an explicit
  // design-space height here instead.
  html = html.replace(
    "</head>",
    `<style>html{zoom:${zoom}} html,body{height:${DESIGN_HEIGHT}px;}</style></head>`
  );

  const browser = await puppeteer.launch(env.MYBROWSER);
  const page = await browser.newPage();
  await page.setViewport({ width: TARGET_WIDTH, height: TARGET_HEIGHT });
  await page.setContent(html, { waitUntil: "networkidle0" });
  const png = await page.screenshot({ type: "png" });
  await browser.close();

  const grayscalePng = toGrayscalePng(png);

  await env.DASHBOARD_BUCKET.put("dashboard.png", grayscalePng, {
    httpMetadata: { contentType: "image/png" },
  });

  return grayscalePng;
}

const PNG_HEADERS = {
  "Content-Type": "image/png",
  "Cache-Control": "no-store, must-revalidate",
  Pragma: "no-cache",
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/dashboard.png") {
      const battery = url.searchParams.get("battery");

      // A battery reading means this is a real device poll — render fresh
      // so the number is accurate, and remember it for cron-only refreshes.
      if (battery !== null) {
        await setLastBattery(env, battery);
        const png = await generateAndStore(env, battery);
        return new Response(png, { headers: PNG_HEADERS });
      }

      const obj = await env.DASHBOARD_BUCKET.get("dashboard.png");
      if (!obj) return new Response("Not generated yet", { status: 404 });
      return new Response(obj.body, { headers: PNG_HEADERS });
    }

    // manual trigger for testing: GET /run
    if (url.pathname === "/run") {
      await generateAndStore(env);
      return new Response("Generated");
    }

    // debug: view the templated HTML (with live HA data) without
    // launching a browser or touching R2 — cheap and fast to iterate on
    if (url.pathname === "/preview") {
      const html = await buildDashboardHtml(env);
      return new Response(html, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    return new Response("Not found", { status: 404 });
  },
};
