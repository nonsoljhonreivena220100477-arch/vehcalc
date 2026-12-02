// Routing adapter. Returns a provider-neutral shape so OSRM can be swapped for Valhalla later:
//   [{ distanceKm, durationMin, geometry: [[lat,lng],...], steps, expresswayKm, expresswayPct, label }]
// Never fabricates routes: throws on failure so the UI can offer manual distance entry.
//
// Expressway priority: public OSRM cannot be told to "prefer tollways", so getRoutes() builds candidates itself:
//   1. OSRM's own routes (fastest + its alternatives)
//   2. routes forced through an entry plaza near the origin and an exit plaza near the destination (from tollcoords.js)
//   3. a "no expressway" route (OSRM exclude=motorway) so you can compare cost, when the server supports it
// Every candidate is scored by how many km are on expressways / skyways (from step road names). The best sane expressway
// route is returned FIRST (label "Expressway priority"); detours that are silly or barely use an expressway are dropped.
async function fetchJson(url, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`Service responded with HTTP ${res.status}`);
    return await res.json();
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? 'Request timed out.' : e.message);
  } finally { clearTimeout(t); }
}

const MAX_ROUTES = 3;
const MAX_EXTRA_CALLS = 7;       // OSRM requests beyond the first one (public server: be polite)
const TIME_BUDGET_MS = 30000;    // stop adding candidates after this long
const EXPRESSWAY_RE = /expressway|skyway|slex|nlex|sctex|tplex|cavitex|calax|naiax|southern tagalog arterial|star tollway|harbor link|\bmcx\b|^e\d{1,2}$/i;
export const isExpressway = (name, ref) => EXPRESSWAY_RE.test(`${name || ''}`) || EXPRESSWAY_RE.test(`${ref || ''}`.trim());

const mapRoute = r => {
  const steps = (r.legs || []).flatMap(l => l.steps || []).map(st => ({ name: st.name, ref: st.ref, destinations: st.destinations, exits: st.exits, mtype: st.maneuver && st.maneuver.type, mmod: st.maneuver && st.maneuver.modifier, mexit: st.maneuver && st.maneuver.exit, mloc: st.maneuver && st.maneuver.location, dist: st.distance, intersections: (st.intersections || []).map(i => ({ loc: i.location, classes: i.classes })) }));
  const distanceKm = Math.round(r.distance / 10) / 100;
  const expresswayKm = Math.round(steps.reduce((s, st) => s + (isExpressway(st.name, st.ref) ? (st.dist || 0) : 0), 0) / 100) / 10;
  return {
    distanceKm, durationMin: Math.round(r.duration / 6) / 10,
    geometry: r.geometry.coordinates.map(([lng, lat]) => [lat, lng]),
    steps,   // used for toll detection (road names + "toll" class on intersections)
    expresswayKm, expresswayPct: distanceKm ? Math.round(expresswayKm / distanceKm * 100) : 0, label: 'Alternative'
  };
};

let excludeOk = null;            // null = unknown, false = this OSRM server rejected `exclude`
async function osrm(points, baseUrl, alternatives, exclude = '') {
  const coords = points.map(p => `${p.lng},${p.lat}`).join(';');
  const url = `${baseUrl.replace(/\/$/, '')}/route/v1/driving/${coords}?alternatives=${alternatives}&overview=full&geometries=geojson&steps=true${exclude ? `&exclude=${exclude}` : ''}`;
  const data = await fetchJson(url);
  if (data.code !== 'Ok' || !data.routes?.length) throw new Error(`No route returned (${data.code || 'unknown'}).`);
  return data.routes.map(mapRoute);
}

// Approximate meters between two [lat,lng] points (fine for short distances).
const meters = (a, b) => {
  const k = 111320, cos = Math.cos(((a[0] + b[0]) / 2) * Math.PI / 180);
  return Math.hypot((a[0] - b[0]) * k, (a[1] - b[1]) * k * cos);
};
// Meters from point p to the segment a-b (all [lat,lng]), in a local flat projection.
const segDist = (p, a, b) => {
  const k = 111320, cos = Math.cos(p[0] * Math.PI / 180);
  const x = q => (q[1] - p[1]) * k * cos, y = q => (q[0] - p[0]) * k;
  const ax = x(a), ay = y(a), bx = x(b), by = y(b), dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
};
// Share (0..1) of route A's points that lie within `tol` meters of route B (checked against B's segments, not just its vertices).
export function overlap(a, b, tol = 400) {
  const step = Math.max(1, Math.floor(a.length / 60));
  let n = 0, hit = 0;
  for (let i = 0; i < a.length; i += step) {
    n++;
    for (let j = 1; j < b.length; j++) if (segDist(a[i], b[j - 1], b[j]) <= tol) { hit++; break; }
  }
  return n ? hit / n : 1;
}
// A point `km` to the side of the route point at fraction `f` (side = +1 / -1), perpendicular to origin->destination.
export function sidePoint(geometry, o, d, f, km, side) {
  const p = geometry[Math.min(geometry.length - 1, Math.max(0, Math.round(f * (geometry.length - 1))))];
  const cos = Math.cos(p[0] * Math.PI / 180);
  let dx = (d.lng - o.lng) * cos, dy = d.lat - o.lat;
  const len = Math.hypot(dx, dy) || 1; dx /= len; dy /= len;
  return { lat: p[0] + side * dx * km / 111.32, lng: p[1] + (side * -dy * km / 111.32) / cos };
}

/* ---------- Expressway gates (entry / exit plazas) ---------- */
let gatesCache = null;
async function loadGates() {
  if (gatesCache) return gatesCache;
  try {
    const { COORDS } = await import('./tollcoords.js');   // adjust the path if tollcoords.js lives elsewhere
    const seen = new Set(), out = [];
    for (const [way, plazas] of Object.entries(COORDS)) for (const [name, [lng, lat]] of Object.entries(plazas)) {
      const key = `${lat.toFixed(3)},${lng.toFixed(3)}`;
      if (!seen.has(key)) { seen.add(key); out.push({ way, name, lat, lng }); }
    }
    gatesCache = out;
  } catch { gatesCache = []; }   // no gates: expressway candidates are skipped, everything else still works
  return gatesCache;
}
const km2 = (a, b) => meters([a.lat, a.lng], [b.lat, b.lng]) / 1000;
// Best [entry, exit] plaza pairs: entry near the origin and on the way, exit near the destination, ranked by extra distance.
function gatePairs(gates, o, d, maxNearKm = 40) {
  const total = km2(o, d);
  if (total < 20 || !gates.length) return [];
  const cap = list => { const per = {}; return list.filter(x => (per[x.g.way] = (per[x.g.way] || 0) + 1) <= 2).slice(0, 4); };
  const E = cap(gates.map(g => ({ g, a: km2(o, g), b: km2(g, d) })).filter(x => x.a <= maxNearKm && x.b < total - 3).sort((p, q) => (p.a + p.b) - (q.a + q.b)));
  const X = cap(gates.map(g => ({ g, a: km2(g, d) })).filter(x => x.a <= maxNearKm).sort((p, q) => p.a - q.a));
  const pairs = [];
  for (const e of E) for (const x of X) {
    const between = km2(e.g, x.g);
    if (between < 12 || x.a >= e.b) continue;
    pairs.push({ e: e.g, x: x.g, cost: e.a + between + x.a - total });
  }
  return pairs.sort((p, q) => p.cost - q.cost).slice(0, 4);
}

/* ---------- Main entry ---------- */
// opts.preferExpressway (default true): false restores the old behaviour (fastest + side-point alternatives only).
export async function getRoutes(points, baseUrl, opts = {}) {
  const prefer = opts.preferExpressway !== false;
  const [o, d] = points, started = Date.now();
  const pool = await osrm(points, baseUrl, MAX_ROUTES);        // throws if the main route fails
  const fastest = pool[0];
  let calls = 0;
  const wait = () => new Promise(r => setTimeout(r, 300));    // be polite to the public OSRM server
  const canCall = () => calls < MAX_EXTRA_CALLS && Date.now() - started < TIME_BUDGET_MS;
  const sane = (r, dist = 1.5, dur = 1.4) => r.distanceKm <= fastest.distanceKm * dist + 10 && r.durationMin <= fastest.durationMin * dur + 10;
  const distinct = r => !pool.some(p => overlap(r.geometry, p.geometry) >= 0.8 || overlap(p.geometry, r.geometry) >= 0.9);
  const strong = r => r.expresswayKm >= Math.max(8, r.distanceKm * 0.25);
  const bestExpr = () => pool.filter(r => strong(r) && sane(r)).sort((a, b) => b.expresswayKm - a.expresswayKm || a.durationMin - b.durationMin)[0] || null;
  let free = null;

  if (prefer) {
    // 2. force routes through plazas near the origin / destination when no strong expressway route exists yet
    if (!strong(bestExpr() || fastest)) {
      for (const { e, x } of gatePairs(await loadGates(), o, d)) {
        if (!canCall()) break;
        try {
          calls++; await wait();
          const cand = (await osrm([o, e, x, d], baseUrl, false))[0];
          if (!strong(cand) || !sane(cand)) continue;
          if (distinct(cand)) pool.push(cand);
          else { const twin = pool.find(p => overlap(cand.geometry, p.geometry) >= 0.8); if (twin && cand.expresswayKm > twin.expresswayKm) pool[pool.indexOf(twin)] = cand; }
          if (bestExpr()) break;                                // one good expressway route is enough
        } catch { /* try the next pair */ }
      }
    }
    // 3. a route without expressways, for comparison (needs `exclude` support on the OSRM server)
    if (excludeOk !== false && canCall()) {
      try {
        calls++; await wait();
        const cand = (await osrm(points, baseUrl, false, 'motorway'))[0];
        excludeOk = true;
        if (cand.expresswayKm <= Math.max(2, cand.distanceKm * 0.1) && sane(cand, 1.6, 2.2) && distinct(cand)) free = cand;
      } catch (e) { if (/HTTP 4\d\d/.test(e.message)) excludeOk = false; }
    }
  }

  // 4. fill remaining slots with side-point alternatives (original behaviour)
  const straightKm = meters([o.lat, o.lng], [d.lat, d.lng]) / 1000, off = Math.min(20, Math.max(4, straightKm * 0.2));
  const tries = [[0.5, 1, off], [0.5, -1, off], [0.4, 1, off], [0.6, -1, off], [0.4, -1, off], [0.6, 1, off], [0.5, 1, off * 2], [0.5, -1, off * 2]];
  const have = () => new Set([...pool, free].filter(Boolean)).size;
  for (const [f, side, km] of tries) {
    if (have() >= MAX_ROUTES || !canCall()) break;
    try {
      calls++; await wait();
      const via = sidePoint(fastest.geometry, o, d, f, km, side);
      const cand = (await osrm([o, via, d], baseUrl, false))[0];
      if (cand.distanceKm > fastest.distanceKm * 1.8 + 5 || cand.durationMin > fastest.durationMin * 2 + 10) continue;   // silly detour
      if (!distinct(cand) || (free && overlap(cand.geometry, free.geometry) >= 0.8)) continue;                              // same road
      pool.push(cand);
    } catch { /* try the next candidate */ }
  }

  // 5. rank: best expressway route first, then the fastest, then the no-expressway route, then the rest by time
  const expr = prefer ? bestExpr() : null;
  const picks = [], add = r => { if (r && !picks.includes(r)) picks.push(r); };
  add(expr); add(fastest); add(free); [...pool].sort((a, b) => a.durationMin - b.durationMin).forEach(add);
  const out = picks.slice(0, MAX_ROUTES);
  out.forEach(r => { r.label = r === expr ? 'Expressway priority' : r === free ? 'No expressway' : r === fastest ? 'Fastest' : 'Alternative'; });
  return out;
}

// Nominatim policy: low volume, user-initiated searches only.
export async function geocode(query, baseUrl) {
  const url = `${baseUrl.replace(/\/$/, '')}/search?format=jsonv2&limit=1&countrycodes=ph&q=${encodeURIComponent(query)}`;
  const data = await fetchJson(url);
  if (!data.length) throw new Error('Place not found.');
  return { lat: Number(data[0].lat), lng: Number(data[0].lon), label: data[0].display_name };
}