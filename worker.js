import puppeteer from "@cloudflare/puppeteer";
import { decode, encode } from "fast-png";
import {
  adToBs,
  getBsDay,
  listFestivals,
  BS_MONTHS_NP,
  WEEKDAYS_NP,
  toDevanagari,
} from "@namlo/nepali-calendar";
import dashboardHtml from "./kindle-dashboard.html";
import calendarHtml from "./kindle-calendar.html";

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

// Tolerate a pasted secret with stray whitespace or a leading "Bearer ".
function haToken(env) {
  return String(env.HA_TOKEN || "").trim().replace(/^Bearer\s+/i, "");
}

async function haGet(env, path) {
  const res = await fetch(`${env.HA_BASE_URL}${path}`, {
    headers: { Authorization: `Bearer ${haToken(env)}` },
  });
  if (!res.ok) throw new Error(`Home Assistant GET ${path} failed: ${res.status}`);
  return res.json();
}

async function haPost(env, path, body) {
  const res = await fetch(`${env.HA_BASE_URL}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${haToken(env)}`,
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

// Cloudflare Workers run in UTC; the Nepali calendar day rolls over at
// midnight Nepal time, so "today" is derived from Kathmandu's clock.
function getKathmanduTodayAd() {
  const iso = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kathmandu",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  return new Date(`${iso}T00:00:00Z`);
}

// The calendar variant's date + panchang come entirely from the offline
// @namlo/nepali-calendar package (AD->BS conversion, tithi/nakshatra at
// sunrise, curated festivals) — no Home Assistant or external API involved.
function getCalendarData() {
  const adDate = getKathmanduTodayAd();
  const bs = adToBs(adDate);
  const day = getBsDay(bs.year, bs.month, bs.day);
  return { bs, day, adDate };
}

// "आज: ..." for days with festivals; otherwise the next upcoming event so
// the line is never empty. Sorted explicitly since the package makes no
// ordering promise.
function formatEvents(day) {
  const today = [...day.holidays, ...day.events];
  if (today.length) return `${today.join(" · ")}`;

  const next = listFestivals(day.year)
    .filter((e) => e.month > day.month || (e.month === day.month && e.gatey > day.gatey))
    .sort((a, b) => a.month - b.month || a.gatey - b.gatey)
    .find((e) => (e.holidays?.length || 0) + (e.events?.length || 0) > 0);
  if (!next) return "आज कुनै विशेष दिन छैन";

  const titles = [...(next.holidays || []), ...(next.events || [])];
  return `अर्को: ${titles.join(" · ")} · ${BS_MONTHS_NP[next.month - 1]} ${toDevanagari(next.gatey)}`;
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

function addForecastTokens(data, weather) {
  weather.forecast.forEach((day, i) => {
    const n = i + 1;
    const dow = DAY_NAMES[new Date(day.datetime).getDay()];
    data[`DAY${n}_NAME`] = dow;
    data[`DAY${n}_ICON`] = CONDITION_ICON[day.condition] || "icon-cloudy";
    data[`DAY${n}_HIGH`] = Math.round(day.temperature);
    data[`DAY${n}_LOW`] = Math.round(day.templow ?? day.temperature);
  });
  return data;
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

  addForecastTokens(data, weather);

  transit.forEach((t, i) => {
    const n = i + 1;
    data[`T${n}_START`] = t ? t.start : "—";
    data[`T${n}_LINE`] = t ? t.line : "—";
    data[`T${n}_DEP`] = t ? t.dep : "—";
    data[`T${n}_ARR`] = t ? t.arr : "—";
  });

  return data;
}

// Live power draw of the smart plug. Best-effort via haGetSafe: a missing
// or unavailable sensor shows "—" instead of failing the render.
async function getPower(env) {
  const s = await haGetSafe(env, `/api/states/${env.HA_POWER_ENTITY_ID}`);
  const value = parseFloat(s?.state);
  if (!Number.isFinite(value)) return null;
  return {
    value: value < 10 ? value.toFixed(1) : String(Math.round(value)),
    unit: s.attributes?.unit_of_measurement || "W",
  };
}

// Best EUR->NPR deal from the "remit" worker's /best route: the provider
// whose recipient gets the most NPR for €1000 after fees
// ({ sourceAmount, provider, amount }). The REMIT service binding is used when deployed;
// in local dev (where remit isn't running) it falls back to remit's public
// URL. Best-effort: a failure shows "—" instead of breaking the render.
async function fetchBestRate(env) {
  try {
    const res = await env.REMIT.fetch("https://remit/best");
    if (res.ok) return await res.json();
  } catch {}
  const res = await fetch(`${env.REMIT_URL}/best`);
  if (!res.ok) throw new Error(`remit /best failed: ${res.status}`);
  return res.json();
}

async function getBestRate(env) {
  try {
    const { sourceAmount, provider, amount } = await fetchBestRate(env);
    return Number.isFinite(amount) ? { sourceAmount, provider, amount } : null;
  } catch {
    return null;
  }
}

function buildCalendarTemplateData(roomTemp, weather, calendar, battery, fx, power) {
  const { bs, day, adDate } = calendar;
  const data = {
    DATE_BS: `${toDevanagari(bs.day)} ${BS_MONTHS_NP[bs.month - 1]}`,
    DATE_YEAR: toDevanagari(bs.year),
    DATE_AD: `${WEEKDAYS_NP[day.weekday]}`,
    TITHI: day.panchang.tithiNameNp,
    PAKSHA: day.paksha === "Shukla" ? "शुक्ल पक्ष" : "कृष्ण पक्ष",
    NAKSHATRA: day.panchang.nakshatraNameNp,
    EVENTS: formatEvents(day),
    ROOM_TEMP: roomTemp,
    COND_ICON: CONDITION_ICON[weather.condition] || "icon-cloudy",
    COND_TEXT: CONDITION_LABEL[weather.condition] || weather.condition,
    COND_TEMP: weather.currentTemp,
    UPDATED_AT: getUpdatedAt(),
    BATTERY_LABEL: battery != null ? `${battery}%` : "—",
  };

  // Effective rate after fees: what €1 actually turns into, derived from
  // the best €1000 transfer.
  data.FX_AMOUNT = fx ? (fx.amount / fx.sourceAmount).toFixed(2) : "—";
  data.FX_PROVIDER = fx ? fx.provider : "";
  data.POWER = power ? power.value : "—";
  data.POWER_UNIT = power ? power.unit : "W";
  return addForecastTokens(data, weather);
}

async function buildDashboardHtml(env, battery, variant = "default") {
  if (variant === "calendar") {
    const [roomTemp, weather, calendar, fx, power] = await Promise.all([
      getRoomTemp(env),
      getWeather(env),
      getCalendarData(),
      getBestRate(env),
      getPower(env),
    ]);
    const data = buildCalendarTemplateData(roomTemp, weather, calendar, battery, fx, power);
    return render(calendarHtml, data);
  }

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

function variantPngKey(variant) {
  return variant === "calendar" ? "calendar.png" : "dashboard.png";
}

async function generateAndStore(env, battery, variant = "default") {
  // Cron-triggered refreshes don't know the battery level — fall back to
  // the last value a real device request supplied, so it doesn't blank
  // out between the Kindle's own polls.
  const resolvedBattery = battery ?? (await getLastBattery(env));
  let html = await buildDashboardHtml(env, resolvedBattery, variant);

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

  await env.DASHBOARD_BUCKET.put(variantPngKey(variant), grayscalePng, {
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
    // ?variant=calendar serves the second (Nepali Patro) dashboard;
    // omitting it keeps the original dashboard exactly as before.
    const variant = url.searchParams.get("variant") || "default";

    if (url.pathname === "/dashboard.png") {
      const battery = url.searchParams.get("battery");

      // A battery reading means this is a real device poll — render fresh
      // so the number is accurate, and remember it for cron-only refreshes.
      if (battery !== null) {
        await setLastBattery(env, battery);
        const png = await generateAndStore(env, battery, variant);
        return new Response(png, { headers: PNG_HEADERS });
      }

      const obj = await env.DASHBOARD_BUCKET.get(variantPngKey(variant));
      if (!obj) return new Response("Not generated yet", { status: 404 });
      return new Response(obj.body, { headers: PNG_HEADERS });
    }

    // manual trigger for testing: GET /run?variant=calendar
    if (url.pathname === "/run") {
      await generateAndStore(env, null, variant);
      return new Response(`Generated (${variant})`);
    }

    // debug: view the templated HTML (with live HA data) without
    // launching a browser or touching R2 — cheap and fast to iterate on
    if (url.pathname === "/preview") {
      const html = await buildDashboardHtml(env, null, variant);
      return new Response(html, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    return new Response("Not found", { status: 404 });
  },
};
