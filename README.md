# Intelligent Vehicle Rental Cost Analysis & Route Optimization System

Starter project (Phases 1–4 foundation + tested calculation engine). Database-less: settings and history are saved in browser localStorage.

## Run
- **XAMPP:** copy this folder to `C:\xampp\htdocs\vehicle-rental-system`, start Apache, open `http://localhost/vehicle-rental-system/`
- **No XAMPP:** run `python -m http.server 8000` in this folder, open `http://localhost:8000`
- Open it through `http://localhost` (ES modules do not work from `file://`). Internet is needed for map tiles, OSRM and the Leaflet/Chart.js CDNs.

## Test the formulas
`node tests/calc.test.mjs`

## Structure
```
index.html                    app shell
assets/css/style.css          design tokens + components
assets/js/app.js              UI only (views, events)
assets/js/modules/calc.js     ALL formulas (fare, trip cost, profit, route scoring, variance) - pure, tested
assets/js/modules/routing.js  OSRM + Nominatim adapter (swap for Valhalla later)
assets/js/modules/storage.js  localStorage, JSON export/import validation
assets/js/modules/defaults.js sample vehicles/fares (placeholders, edit them)
tests/calc.test.mjs           unit tests with hand-checkable numbers
api/ping.php                  PHP placeholder
```

## Done in this starter
Dashboard + chart, vehicle CRUD, fare matrix (OVERRIDE/ADDITION/MINIMUM destination rules), trip planner, Leaflet + OSM map, OSRM alternatives, manual-distance fallback, Fastest/Lowest/Balanced comparison (toll-missing warning), round-trip policies, profit/margin/minimum quotation, vehicle comparison, save/duplicate/delete, JSON backup.

## Next (from the master prompt)
1. Customer quotation + internal report (print stylesheet / PDF), kept separate
2. Estimated-vs-actual review UI (`varianceReview()` already exists in calc.js)
3. Dedicated what-if scenario panel, intermediate stops, tests for the UI flow
4. Responsive polish and sample demo scenarios (profitable / low-profit / loss)

## Known limits
OSM is not live traffic or toll data; OSRM duration is an estimate; toll is manual input; public demo servers have usage limits; localStorage is per-browser, not multi-user.
