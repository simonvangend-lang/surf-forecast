# 🌊 Surf Forecast

A no-build, no-API-key web app that pulls free marine + weather model data and
builds a **10-day surf outlook** for your current location (or any surf spot you search).

## Data sources (all free, no key)

- **[Open-Meteo Marine API](https://open-meteo.com/en/docs/marine-weather-api)** —
  wave height, swell height/period/direction, wind-wave height, sea-surface
  temperature, and **tide height** (`sea_level_height_msl`, from MeteoFrance SMOC
  tides/currents via Copernicus Marine — global, 0.08°, hourly). Waves are backed by
  the ECMWF WAM, MeteoFrance MFWAM and NCEP GFS-Wave models (`best_match` picks the
  best available for each point).
- **[Open-Meteo Forecast API](https://open-meteo.com/en/docs)** — 10-m wind speed,
  gusts, direction and air temperature.
- **[Open-Meteo Geocoding API](https://open-meteo.com/en/docs/geocoding-api)** —
  primary spot/town search (cities/towns gazetteer), with **OpenStreetMap
  [Nominatim](https://nominatim.org/)** as a keyless fallback for beaches, points and
  capes the gazetteer misses (e.g. "Snapper Rocks"). Apostrophes are stripped from the
  query so "Bell's Beach" matches "Bells Beach".
- **Browser Geolocation API** for "near me", with BigDataCloud reverse-geocoding for
  a friendly place name.

## Features

- Current-location detection with a searchable spot fallback.
- A transparent **0–100 surf score** per day, blending swell period (40%), wave size
  (30%) and wind (30%).
- Optional **beach-facing** selector — once set, the app judges wind as
  offshore / cross-shore / onshore and adjusts the score.
- **Tides**: high/low times + heights per day, derived from the hourly sea-level
  curve, with an inline tide-curve sparkline on every day card and a "next tide"
  readout. Tap any day for an hourly breakdown and a **best surf window** (lightest
  daylight wind).
- Metric (m · km/h) or surf units (ft · kt) toggle.

## Run it

It's a static site — just serve the folder:

```sh
python3 -m http.server 8000
# then open http://localhost:8000
```

No build step, no dependencies, no keys.

## Notes & limits

- Tides come from Open-Meteo's **`sea_level_height_msl`** (MeteoFrance SMOC
  tides/currents via Copernicus Marine), expressed relative to **mean sea level** —
  not chart datum (LAT). It accounts for ocean tides *plus* the inverted-barometer
  effect and steric/mass sea-level variation, so it's tide-dominated total water level
  rather than pure astronomical tide. The *timing* of highs/lows is the useful part;
  absolute heights won't match a local table's datum. Open-Meteo warns that **coastal
  accuracy is limited and it does not replace a nautical almanac** — for anything
  safety-critical use the official SANHO / local tide tables.
- The surf score is a general heuristic, not local knowledge — reef vs. beach break,
  bathymetry and local wind effects matter. Treat it as a planning aid.
- Inland points return no marine data; the app tells you to pick a coastal spot.
