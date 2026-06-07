"use strict";

/* ------------------------------------------------------------------ *
 *  Surf Forecast — pulls free marine + weather model data from
 *  Open-Meteo (no API key) and builds a 10-day surf outlook.
 * ------------------------------------------------------------------ */

const FORECAST_DAYS = 10;

const MARINE_DAILY = [
  "wave_height_max",
  "wave_direction_dominant",
  "wave_period_max",
  "swell_wave_height_max",
  "swell_wave_period_max",
  "swell_wave_direction_dominant",
  "wind_wave_height_max",
];
const MARINE_HOURLY = [
  "wave_height",
  "swell_wave_height",
  "swell_wave_period",
  "swell_wave_direction",
  "wind_wave_height",
  "sea_surface_temperature",
  "sea_level_height_msl", // tide height relative to mean sea level
];
const WX_DAILY = [
  "temperature_2m_max",
  "temperature_2m_min",
  "wind_speed_10m_max",
  "wind_gusts_10m_max",
  "wind_direction_10m_dominant",
];
const WX_HOURLY = ["wind_speed_10m", "wind_direction_10m", "wind_gusts_10m", "temperature_2m"];

// --- DOM ---
const el = (id) => document.getElementById(id);
const statusEl = el("status");
const heroEl = el("hero");
const forecastEl = el("forecast");
const detailEl = el("detail");

const state = {
  units: "metric",     // "metric" | "surf"
  facing: null,        // degrees the beach looks out to sea, or null
  location: null,      // {name, lat, lon, country, admin1}
  days: [],            // assembled daily forecast
};

// ================================================================== //
//  Utilities
// ================================================================== //

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Coerce a model-supplied value to a finite number, or null. This is the trust
// boundary for third-party API JSON: it guarantees no string can survive to a
// DOM/style sink (e.g. a string swellDir would otherwise concatenate, not add).
const num = (v) => (v == null ? null : Number.isFinite(Number(v)) ? Number(v) : null);

const COMPASS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
function compass(deg) {
  if (deg == null || Number.isNaN(deg)) return "–";
  return COMPASS[Math.round(deg / 22.5) % 16];
}

// Smallest absolute difference between two bearings (0–180).
function bearingDelta(a, b) {
  let d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

// Unit conversion + formatting --------------------------------------
function waveStr(m) {
  if (m == null) return "–";
  if (state.units === "surf") return (m * 3.28084).toFixed(1) + " ft";
  return m.toFixed(1) + " m";
}
function waveNum(m) {
  if (m == null) return "–";
  return state.units === "surf" ? (m * 3.28084).toFixed(1) : m.toFixed(1);
}
function waveUnit() { return state.units === "surf" ? "ft" : "m"; }

function windStr(kmh) {
  if (kmh == null) return "–";
  if (state.units === "surf") return Math.round(kmh / 1.852) + " kt";
  return Math.round(kmh) + " km/h";
}
function tempStr(c) {
  return c == null ? "–" : Math.round(c) + "°";
}
function tideDisp(m) {
  // tide height relative to mean sea level — can be negative
  if (m == null) return "–";
  const v = state.units === "surf" ? m * 3.28084 : m;
  return (v >= 0 ? "+" : "−") + Math.abs(v).toFixed(1) + " " + waveUnit();
}
function fmtHM(hourFloat) {
  let h = Math.floor(hourFloat);
  let m = Math.round((hourFloat - h) * 60);
  if (m === 60) { m = 0; h += 1; }
  return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
}

// ================================================================== //
//  Surf quality scoring
// ================================================================== //

/*
 * A transparent 0–100 score blending three things surfers care about:
 *   - swell period   (longer = more powerful, organised groundswell)
 *   - wave size       (a "fun" band scores best; tiny = flat, huge = unruly)
 *   - wind            (light is best; offshore is a bonus, onshore a penalty)
 * If the beach orientation is known we judge wind as offshore/onshore;
 * otherwise we just reward lighter wind.
 */
function surfScore(d) {
  // No marine model data for this day (common on the last day of the horizon)
  // — don't fabricate a low score from zeros; flag it as missing instead.
  if (d.waveHeight == null && d.swellHeight == null && d.wavePeriod == null) {
    return { score: null, windKind: "wind" };
  }

  const period = d.swellPeriod ?? d.wavePeriod ?? 0;
  const height = d.waveHeight ?? d.swellHeight ?? 0;
  const wind = d.windMax ?? 0;

  // Period: 5s → 0, 14s → 1
  const periodScore = clamp((period - 5) / 9, 0, 1);

  // Size: ideal 0.8–2.5 m
  let sizeScore;
  if (height < 0.5) sizeScore = (height / 0.5) * 0.45;
  else if (height <= 2.5) sizeScore = 1;
  else sizeScore = clamp(1 - (height - 2.5) / 3, 0.25, 1);

  // Wind: base on strength …
  let windScore = clamp(1 - wind / 35, 0, 1);
  let windKind = "wind";
  if (state.facing != null && d.windDir != null) {
    // Offshore wind blows from land → comes FROM the beach-facing+180 bearing.
    const offshoreFrom = (state.facing + 180) % 360;
    const delta = bearingDelta(d.windDir, offshoreFrom);
    if (delta < 60) {           // offshore-ish: clean it up
      windScore = clamp(windScore + 0.25, 0, 1);
      windKind = "offshore";
    } else if (delta > 120) {   // onshore-ish: mush it up
      windScore = clamp(windScore - 0.3, 0, 1);
      windKind = "onshore";
    } else {
      windKind = "cross-shore";
    }
  }

  const score = Math.round((periodScore * 0.4 + sizeScore * 0.3 + windScore * 0.3) * 100);
  return { score: clamp(score, 0, 100), windKind };
}

function rating(score) {
  if (score == null) return { label: "No data", color: "var(--flat)" };
  if (score >= 80) return { label: "Epic", color: "var(--epic)" };
  if (score >= 62) return { label: "Good", color: "var(--good)" };
  if (score >= 42) return { label: "Fair", color: "var(--fair)" };
  if (score >= 22) return { label: "Poor", color: "var(--poor)" };
  return { label: "Flat", color: "var(--flat)" };
}

// ================================================================== //
//  Data fetching
// ================================================================== //

async function fetchJSON(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  return res.json();
}

async function geocode(query) {
  // Open-Meteo's gazetteer (GeoNames) doesn't index apostrophes/quotes —
  // "Bell's Beach" returns nothing while "Bells Beach" matches. Strip them.
  const cleaned = query.replace(/['’‘`´"]/g, "").replace(/\s+/g, " ").trim();

  // 1) Open-Meteo — fast, good for towns and many named beaches.
  const data = await fetchJSON(
    `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(cleaned)}&count=6&language=en&format=json`
  );
  const primary = (data.results || []).map((r) => ({
    name: r.name,
    latitude: num(r.latitude),
    longitude: num(r.longitude),
    admin1: r.admin1,
    country: r.country,
  }));
  if (primary.length) return primary;

  // 2) Fallback — OpenStreetMap Nominatim covers beaches, points, capes and
  //    other features the cities/towns gazetteer misses. Free, keyless, CORS.
  //    Best-effort: never let a fallback error break the search.
  try {
    const osm = await fetchJSON(
      `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(cleaned)}&format=jsonv2&limit=6&addressdetails=1`
    );
    // jsonv2 names the feature class "category" (the legacy "json" format calls
    // it "class"); accept either. Keep only geographic features, drop shops/roads/etc.
    const geoCategories = new Set(["place", "natural", "boundary", "waterway", "leisure"]);
    const seen = new Set();
    return (Array.isArray(osm) ? osm : [])
      .filter((r) => geoCategories.has(r.category || r.class))
      .map((r) => ({
        name: r.name || (r.display_name || "").split(",")[0],
        latitude: Number(r.lat),
        longitude: Number(r.lon),
        admin1: (r.address && (r.address.state || r.address.region || r.address.county)) || "",
        country: (r.address && r.address.country) || "",
      }))
      .filter((r) => {
        const k = `${r.name}|${r.latitude.toFixed(2)}|${r.longitude.toFixed(2)}`;
        return seen.has(k) ? false : (seen.add(k), true);
      });
  } catch (_) {
    return [];
  }
}

async function loadForecast(lat, lon) {
  const marineUrl =
    `https://marine-api.open-meteo.com/v1/marine?latitude=${lat}&longitude=${lon}` +
    `&daily=${MARINE_DAILY.join(",")}&hourly=${MARINE_HOURLY.join(",")}` +
    `&timezone=auto&forecast_days=${FORECAST_DAYS}&length_unit=metric`;

  const wxUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&daily=${WX_DAILY.join(",")}&hourly=${WX_HOURLY.join(",")}` +
    `&timezone=auto&forecast_days=${FORECAST_DAYS}&wind_speed_unit=kmh`;

  const [marine, wx] = await Promise.all([fetchJSON(marineUrl), fetchJSON(wxUrl)]);
  return { marine, wx };
}

// Merge the two model responses into one array of daily objects.
function assembleDays({ marine, wx }) {
  const md = marine.daily || {};
  const wd = wx.daily || {};
  const dates = md.time || wd.time || [];

  // Tide extremes are derived once from the full hourly sea-level series,
  // then bucketed per day (avoids missing highs/lows that fall near midnight).
  const tideMap = computeTideExtremes(marine);
  state.utcOffset = marine.utc_offset_seconds ?? 0;

  return dates.map((date, i) => {
    const day = {
      date,
      waveHeight: num(md.wave_height_max?.[i]),
      wavePeriod: num(md.wave_period_max?.[i]),
      waveDir: num(md.wave_direction_dominant?.[i]),
      swellHeight: num(md.swell_wave_height_max?.[i]),
      swellPeriod: num(md.swell_wave_period_max?.[i]),
      swellDir: num(md.swell_wave_direction_dominant?.[i]),
      windWaveHeight: num(md.wind_wave_height_max?.[i]),
      tMax: num(wd.temperature_2m_max?.[i]),
      tMin: num(wd.temperature_2m_min?.[i]),
      windMax: num(wd.wind_speed_10m_max?.[i]),
      windGust: num(wd.wind_gusts_10m_max?.[i]),
      windDir: num(wd.wind_direction_10m_dominant?.[i]),
      tides: tideMap[date] || [],
      hours: extractHours(marine, wx, date),
    };
    const s = surfScore(day);
    day.score = s.score;
    day.windKind = s.windKind;
    return day;
  });
}

// Pull the hourly rows belonging to a given calendar date.
function extractHours(marine, wx, date) {
  const mh = marine.hourly || {};
  const wh = wx.hourly || {};
  const times = wh.time || mh.time || [];
  const rows = [];
  for (let i = 0; i < times.length; i++) {
    if (!times[i].startsWith(date)) continue;
    const hour = Number(times[i].slice(11, 13));
    // marine + weather hourly arrays share the same time axis from Open-Meteo
    rows.push({
      hour,
      waveHeight: num(mh.wave_height?.[i]),
      swellPeriod: num(mh.swell_wave_period?.[i]),
      sst: num(mh.sea_surface_temperature?.[i]),
      wind: num(wh.wind_speed_10m?.[i]),
      windDir: num(wh.wind_direction_10m?.[i]),
      gust: num(wh.wind_gusts_10m?.[i]),
      temp: num(wh.temperature_2m?.[i]),
      tide: num(mh.sea_level_height_msl?.[i]),
    });
  }
  return rows;
}

// Find high/low tides from the hourly sea-level series via local extrema,
// refined with a parabolic fit for sub-hour timing. Bucketed by calendar date.
function computeTideExtremes(marine) {
  const h = marine.hourly || {};
  const times = h.time || [];
  const vals = h.sea_level_height_msl || [];
  const map = Object.create(null); // null-proto: a "__proto__" date key can't hit Object.prototype
  for (let i = 1; i < times.length - 1; i++) {
    const y0 = vals[i - 1], y1 = vals[i], y2 = vals[i + 1];
    if (y0 == null || y1 == null || y2 == null) continue;
    const isHigh = y1 >= y0 && y1 >= y2 && (y1 > y0 || y1 > y2);
    const isLow = y1 <= y0 && y1 <= y2 && (y1 < y0 || y1 < y2);
    if (!isHigh && !isLow) continue;

    const denom = y0 - 2 * y1 + y2;
    const delta = denom !== 0 ? clamp(0.5 * (y0 - y2) / denom, -1, 1) : 0;
    const height = y1 - 0.25 * (y0 - y2) * delta;
    const date = times[i].slice(0, 10);
    const hourFloat = clamp(Number(times[i].slice(11, 13)) + delta, 0, 23.999);

    (map[date] ||= []).push({
      type: isHigh ? "High" : "Low",
      hourFloat,
      timeLabel: fmtHM(hourFloat),
      height,
    });
  }
  return map;
}

// The next high/low tide from now, across all days (using the spot's timezone).
function nextTide(days) {
  const now = Date.now();
  const off = state.utcOffset || 0;
  let best = null;
  for (const d of days) {
    for (const t of d.tides || []) {
      const ms = Date.parse(`${d.date}T${t.timeLabel}:00Z`) - off * 1000;
      if (ms > now && (!best || ms < best.ms)) best = { ...t, ms };
    }
  }
  return best;
}

// Inline SVG tide curve from a day's hourly sea-level values.
function tideSparkline(hours, opts = {}) {
  const H = opts.h || 24, W = 100;
  const real = hours.filter((h) => h.tide != null);
  if (real.length < 3) return "";
  const vals = real.map((p) => p.tide);
  const min = Math.min(...vals), max = Math.max(...vals), rng = (max - min) || 1;
  const n = hours.length;
  const y = (v) => H - 2 - ((v - min) / rng) * (H - 4);
  const x = (i) => (i / (n - 1)) * W;
  const line = hours
    .map((h, i) => (h.tide == null ? null : `${x(i).toFixed(1)},${y(h.tide).toFixed(1)}`))
    .filter(Boolean)
    .join(" ");
  const area = `0,${H} ${line} ${W},${H}`;
  const markers = (opts.extremes || [])
    .map((t) => {
      const cx = (t.hourFloat / 23) * W;
      const cy = y(clamp(t.height, min, max));
      return `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${opts.h ? 2.4 : 1.7}" class="${t.type === "High" ? "tmk-hi" : "tmk-lo"}"/>`;
    })
    .join("");
  return `<svg class="tide-spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><polygon points="${area}" class="tide-fill"/><polyline points="${line}" class="tide-line"/>${markers}</svg>`;
}

// Best daylight window = lightest average wind across 06:00–18:00.
function bestWindow(hours) {
  const day = hours.filter((h) => h.hour >= 6 && h.hour <= 18 && h.wind != null);
  if (day.length < 2) return null;
  let best = null;
  for (let i = 0; i < day.length - 1; i++) {
    const a = day[i], b = day[i + 1];
    const avg = (a.wind + b.wind) / 2;
    if (!best || avg < best.wind) best = { from: a.hour, to: b.hour + 1, wind: avg, dir: a.windDir };
  }
  return best;
}

// ================================================================== //
//  Rendering
// ================================================================== //

function setStatus(msg, isError = false) {
  statusEl.textContent = msg;
  statusEl.className = "status" + (isError ? " error" : "");
  statusEl.hidden = false;
}

function dowLabel(dateStr, i) {
  if (i === 0) return "Today";
  const d = new Date(dateStr + "T00:00:00");
  return d.toLocaleDateString(undefined, { weekday: "short" });
}
function dateLabel(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

function render() {
  const { days, location } = state;
  if (!days.length) return;

  // Hero (today)
  const t = days[0];
  const r = rating(t.score);
  const nt = nextTide(days);
  heroEl.innerHTML = `
    <div class="score-badge" style="background:${r.color}">
      <div class="n">${t.score ?? "–"}</div>
      <div class="l">${r.label}</div>
    </div>
    <div>
      <p class="loc-name">${escapeHtml(location.name)}</p>
      <p class="loc-sub">${escapeHtml([location.admin1, location.country].filter(Boolean).join(", "))}
        · ${location.lat.toFixed(2)}, ${location.lon.toFixed(2)}</p>
      <div class="hero-stats">
        <div class="hero-stat"><div class="k">Wave</div><div class="v">${waveStr(t.waveHeight)}</div></div>
        <div class="hero-stat"><div class="k">Swell period</div><div class="v">${t.swellPeriod != null ? t.swellPeriod.toFixed(0) + " s" : "–"}</div></div>
        <div class="hero-stat"><div class="k">Swell dir</div><div class="v">${compass(t.swellDir)}</div></div>
        <div class="hero-stat"><div class="k">Wind</div><div class="v">${windStr(t.windMax)} ${compass(t.windDir)}</div></div>
        <div class="hero-stat"><div class="k">Water</div><div class="v">${tempStr(seaTemp(t))}</div></div>
        <div class="hero-stat"><div class="k">Next tide</div><div class="v">${nt ? (nt.type === "High" ? "▲ High" : "▼ Low") + " " + nt.timeLabel : "–"}</div></div>
      </div>
      ${t.tides && t.tides.length ? `<div class="hero-tides"><span class="k">Today</span>${t.tides
        .map((x) => `<span class="${x.type === "High" ? "hi" : "lo"}">${x.type === "High" ? "▲" : "▼"} ${x.timeLabel} <b>${tideDisp(x.height)}</b></span>`)
        .join("")}</div>` : ""}
    </div>`;
  heroEl.hidden = false;

  // Forecast grid
  forecastEl.innerHTML = days
    .map((d, i) => {
      const rt = rating(d.score);
      return `
      <article class="day-card" data-index="${i}" tabindex="0" role="button" aria-label="${dowLabel(d.date, i)} forecast detail">
        <span class="score-pill" style="background:${rt.color}">${d.score ?? "–"}</span>
        <div class="dow">${dowLabel(d.date, i)}</div>
        <div class="date">${dateLabel(d.date)}</div>
        <div class="rating-bar" style="background:${rt.color}"></div>
        <div class="wave-h">${waveNum(d.waveHeight)}<small> ${waveUnit()}</small></div>
        <div class="metrics">
          <div class="metric"><span class="lab">Period</span><span>${d.swellPeriod != null ? d.swellPeriod.toFixed(0) + " s" : "–"}</span></div>
          <div class="metric"><span class="lab">Swell</span><span><span class="arrow" style="transform:rotate(${(d.swellDir ?? 0) + 180}deg)">↑</span> ${compass(d.swellDir)}</span></div>
          <div class="metric"><span class="lab">Wind</span><span>${windStr(d.windMax)} ${compass(d.windDir)}</span></div>
        </div>
        ${d.tides && d.tides.length ? `<div class="tide-mini"><span class="lab">tide</span>${tideSparkline(d.hours)}</div>` : ""}
      </article>`;
    })
    .join("");
  forecastEl.hidden = false;

  statusEl.hidden = true;
}

function seaTemp(day) {
  const noon = day.hours.find((h) => h.hour === 12) || day.hours.find((h) => h.sst != null);
  return noon ? noon.sst : null;
}

function showDetail(i) {
  const d = state.days[i];
  if (!d) return;
  const scoreText = d.score == null ? rating(d.score).label : `${rating(d.score).label} (${d.score}/100)`;
  el("detail-title").textContent = `${dowLabel(d.date, i)} · ${dateLabel(d.date)} — ${scoreText}`;

  const bw = bestWindow(d.hours);
  const windNote = state.facing != null ? ` Wind today is mostly <strong>${d.windKind}</strong>.` : "";
  const bwHtml = bw
    ? `<div class="best-window">🏄 Best window: <strong>${String(bw.from).padStart(2, "0")}:00–${String(bw.to).padStart(2, "0")}:00</strong>
        · lightest wind ~${windStr(bw.wind)} ${compass(bw.dir)}.${windNote}</div>`
    : `<div class="best-window">Not enough hourly wind data for a best-window estimate.${windNote}</div>`;

  const rows = d.hours
    .filter((h) => h.hour % 3 === 0)
    .map((h) => {
      const cls = h.wind == null ? "" : h.wind < 15 ? "wind-good" : h.wind > 28 ? "wind-bad" : "";
      return `<tr>
        <td class="hour">${String(h.hour).padStart(2, "0")}:00</td>
        <td>${waveStr(h.waveHeight)}</td>
        <td>${h.swellPeriod != null ? h.swellPeriod.toFixed(0) + " s" : "–"}</td>
        <td class="${cls}">${windStr(h.wind)} ${compass(h.windDir)}</td>
        <td>${windStr(h.gust)}</td>
        <td>${tempStr(h.temp)}</td>
        <td>${tideDisp(h.tide)}</td>
      </tr>`;
    })
    .join("");

  const tideBlock = d.tides && d.tides.length
    ? `<div class="tide-block">
        <div class="tide-block-head">Tides</div>
        <div class="tide-events">${d.tides
          .map((tt) => `<span class="tide-ev ${tt.type === "High" ? "hi" : "lo"}">${tt.type === "High" ? "▲ High" : "▼ Low"} ${tt.timeLabel} <b>${tideDisp(tt.height)}</b></span>`)
          .join("")}</div>
        <div class="tide-curve">${tideSparkline(d.hours, { h: 64, extremes: d.tides })}</div>
      </div>`
    : "";

  el("detail-body").innerHTML = `
    ${bwHtml}
    ${tideBlock}
    <table class="hour-table">
      <thead><tr><th>Time</th><th>Wave</th><th>Period</th><th>Wind</th><th>Gust</th><th>Air</th><th>Tide</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="7">No hourly data.</td></tr>`}</tbody>
    </table>`;

  detailEl.hidden = false;
  detailEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ================================================================== //
//  Orchestration
// ================================================================== //

async function goToLocation(loc) {
  state.location = loc;
  setStatus(`Loading 10-day forecast for ${loc.name}…`);
  hideResults();
  try {
    const raw = await loadForecast(loc.lat, loc.lon);
    state.days = assembleDays(raw);
    if (!state.days.length || state.days.every((d) => d.waveHeight == null)) {
      setStatus(
        `No marine model data for ${loc.name}. This usually means the point is inland — pick a coastal spot.`,
        true
      );
      heroEl.hidden = true;
      forecastEl.hidden = true;
      return;
    }
    detailEl.hidden = true;
    render();
  } catch (err) {
    setStatus(`Couldn't load the forecast: ${err.message}. Check your connection and try again.`, true);
  }
}

async function useGeolocation() {
  if (!navigator.geolocation) {
    setStatus("Geolocation isn't available here — search for a spot above.", true);
    return;
  }
  setStatus("Getting your location…");
  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      const { latitude, longitude } = pos.coords;
      // Reverse-geocode for a friendly name (best effort).
      let name = "My location";
      let admin1 = "", country = "";
      try {
        // Coarsen to ~1 km for the name lookup — a locality label doesn't need
        // house-level precision, and this limits what the third party logs.
        const rev = await fetchJSON(
          `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${latitude.toFixed(2)}&longitude=${longitude.toFixed(2)}&localityLanguage=en`
        );
        name = rev.locality || rev.city || rev.principalSubdivision || name;
        admin1 = rev.principalSubdivision || "";
        country = rev.countryName || "";
      } catch (_) { /* name is optional */ }
      goToLocation({ name, lat: latitude, lon: longitude, admin1, country });
    },
    (err) => {
      setStatus(
        `Location access ${err.code === 1 ? "was denied" : "failed"} — search for a surf spot above instead.`,
        true
      );
    },
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 600000 }
  );
}

function hideResults() {
  const r = el("search-results");
  r.hidden = true;
  r.innerHTML = "";
}

function showResults(results) {
  const r = el("search-results");
  if (!results.length) {
    r.innerHTML = `<button type="button" disabled>No matches — try the nearest beach or town</button>`;
    r.hidden = false;
    return;
  }
  r.innerHTML = results
    .map((res, idx) => {
      const sub = [res.admin1, res.country].filter(Boolean).join(", ");
      return `<button type="button" data-idx="${idx}">
        ${escapeHtml(res.name)} <span class="sub">${escapeHtml(sub)}</span>
      </button>`;
    })
    .join("");
  r.hidden = false;
  r._results = results;
}

// ================================================================== //
//  Wiring
// ================================================================== //

el("search-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const q = el("search-input").value.trim();
  if (!q) return;
  setStatus(`Searching for “${q}”…`);
  try {
    const results = await geocode(q);
    showResults(results);
    statusEl.hidden = !!state.days.length || results.length > 0 ? true : statusEl.hidden;
  } catch (err) {
    setStatus(`Search failed: ${err.message}`, true);
  }
});

el("search-results").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-idx]");
  if (!btn) return;
  const results = el("search-results")._results || [];
  const res = results[Number(btn.dataset.idx)];
  if (!res) return;
  el("search-input").value = res.name;
  goToLocation({ name: res.name, lat: res.latitude, lon: res.longitude, admin1: res.admin1, country: res.country });
});

el("geo-btn").addEventListener("click", useGeolocation);

el("facing-select").addEventListener("change", (e) => {
  const v = e.target.value;
  state.facing = v === "" ? null : Number(v);
  if (state.days.length) {
    state.days = state.days.map((d) => {
      const s = surfScore(d);
      return { ...d, score: s.score, windKind: s.windKind };
    });
    render();
    if (!detailEl.hidden) detailEl.hidden = true;
  }
});

el("units-select").addEventListener("change", (e) => {
  state.units = e.target.value;
  if (state.days.length) render();
});

forecastEl.addEventListener("click", (e) => {
  const card = e.target.closest(".day-card");
  if (card) showDetail(Number(card.dataset.index));
});
forecastEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    const card = e.target.closest(".day-card");
    if (card) { e.preventDefault(); showDetail(Number(card.dataset.index)); }
  }
});

el("detail-close").addEventListener("click", () => { detailEl.hidden = true; });

// Kick off: try geolocation immediately.
useGeolocation();
