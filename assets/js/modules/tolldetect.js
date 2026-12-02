// Auto toll detection. Works on the OSRM steps of each route alternative:
//   1. OSRM marks toll roads with class "toll" on route intersections -> toll stretches (entry point / exit point).
//   2. The tollway (SLEX, STAR, CALAX...) is identified from the road names/refs of the stretch.
//   3. Entry/exit plaza names are looked up from OpenStreetMap (Overpass: toll booths + motorway junctions near the point)
//      and matched to the station names in toll.js.
// Never guesses: anything it cannot identify is left blank so the UI asks the operator to choose it.
import { TOLLWAYS, stations, SKY3, dedupeSegs } from './toll.js';
import { COORDS, SNAP_M } from './tollcoords.js';

const OVERPASS = 'https://overpass-api.de/api/interpreter';
// Public Overpass servers are often busy/rate-limited, so if the main one fails the next mirror is tried.
const MIRRORS = [OVERPASS, 'https://overpass.private.coffee/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
const RADII = [1500, 4000];            // meters: nearest plazas are preferred, but ONE query (max radius) serves both
const QUERY_RADIUS = RADII[RADII.length - 1];
const REQUEST_GAP_MS = 400;            // pause between Overpass requests (public servers rate-limit bursts)
const FAIL_TTL_MS = 45000;             // a failed lookup is not retried for this long
const WAYS = [
  ['slex', /south luzon|slex|skyway|muntinlupa.?cavite|\bmcx\b/i],
  ['star', /star toll|southern tagalog/i],
  ['calax', /calax|cavite.?laguna/i],
  ['cavitex', /cavitex|cavite expressway|c-?5 link/i],
  ['nlex', /nlex|north luzon|sctex|subic.?clark/i],
  ['tplex', /tplex|tarlac.?pangasinan/i]
];
// Expressways that are REAL toll roads but have no fare table in toll.js. They must be reported as "unpriced",
// not silently dropped (-> fake zero) and not mis-matched to another tollway (e.g. "NLEX Connector" matching /nlex/).
const UNPRICED = /naiax|naia expressway|harbou?r ?link|nlex ?connector|northlink|c-?5 ?north|nlex ?segment|segment 8|mindanao ?(ave|avenue)?[ -]?link|cavitex.?calax/i;
export const detectWay = text => {
  if (UNPRICED.test(text || '')) return 'unpriced';
  for (const [id, re] of WAYS) if (re.test(text || '')) return id;
  return null;
};

const dist = (a, b) => { // meters, points are [lng, lat]
  const R = 6371000, r = x => x * Math.PI / 180, dLat = r(b[1] - a[1]), dLng = r(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a[1])) * Math.cos(r(b[1])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

// steps: [{name, ref, destinations, intersections:[{loc:[lng,lat], classes}]}]
export function extractStretches(steps) {
  const items = [];
  for (const st of steps || []) {
    const text = [st.name, st.ref, st.destinations].filter(Boolean).join(' ');
    for (const it of st.intersections || []) items.push({ loc: it.loc, toll: !!(it.classes && it.classes.includes('toll')), text });
  }
  const out = []; let cur = null;
  const close = i => { if (cur) { cur.entry = cur.pts[0]; cur.exit = (items[i] && items[i].loc) || cur.pts[cur.pts.length - 1]; out.push(cur); cur = null; } };
  items.forEach((it, i) => {
    if (!it.toll) { close(i); return; }
    const w = detectWay(it.text);
    if (cur && w && cur.way && w !== cur.way) close(i);
    if (!cur) cur = { way: null, pts: [] };
    if (w && !cur.way) cur.way = w;
    cur.pts.push(it.loc);
  });
  close(items.length);
  const merged = [];
  for (const s of out) {
    const p = merged[merged.length - 1];
    if (p && p.way === s.way && dist(p.exit, s.entry) < 3000) p.exit = s.exit; else merged.push({ way: s.way, entry: s.entry, exit: s.exit });
  }
  return merged;
}

// Name-based detection, used when the OSRM server sends no "toll" class (the public demo server does not).
// A step on a known expressway (by its road name/ref) is a toll stretch. Entry = start of the on-ramp before it, exit = start of the off-ramp after it.
// Service/access roads that run beside an expressway share its name, so they are excluded.
const NOT_TOLL = /service road|access road|frontage|feeder|bypass road/i;
const GENERIC_TOLL = /expressway|tollway|skyway|\btoll\b/i; // an expressway that toll.js does not know: flagged, never silently charged as zero
const REF_ONLY = /^E\d{1,2}$/i;                              // steps that carry only a route ref like "E2" (no road name)
const stepText = st => [st.name, st.ref].filter(Boolean).join(' ');
export function extractNameStretches(steps) {
  const S = steps || [], hit = [];
  S.forEach((st, i) => {
    const text = stepText(st);
    if (!text || NOT_TOLL.test(text)) return;
    const way = detectWay(text);
    if (way || GENERIC_TOLL.test(text) || REF_ONLY.test(String(st.ref || '').trim())) hit.push({ i, way });
  });
  const groups = [];
  for (const h of hit) {
    const g = groups[groups.length - 1];
    if (g && g.way === h.way && h.i - g.last <= 3) { g.last = h.i; } else groups.push({ way: h.way, first: h.i, last: h.i });
  }
  return groups.map(g => {
    const a = S[g.first], b = S[g.last], prev = S[g.first - 1], next = S[g.last + 1];
    const firstPt = (a.intersections && a.intersections[0] && a.intersections[0].loc) || a.mloc;
    const lastPt = (b.intersections && b.intersections.length && b.intersections[b.intersections.length - 1].loc) || b.mloc;
    const entry = prev && prev.mloc && firstPt && dist(prev.mloc, firstPt) < 2500 ? prev.mloc : firstPt;
    const exit = next && next.mloc ? next.mloc : lastPt;
    const names = [...new Set(S.slice(g.first, g.last + 1).map(stepText).filter(Boolean))].join(', ');
    return { way: g.way, entry, exit, names };
  }).filter(s => s.entry && s.exit);
}
const hasNames = steps => (steps || []).some(st => st.name || st.ref);

// BUG FIX: before, if the OSRM server sent ANY road classes, only the "toll" class was trusted. OSM in the Philippines often
// lacks toll=yes on expressway ways, so the class detector found nothing and the route silently became "no toll".
// Now both detectors run: class-based stretches first, plus any name-based stretch that the class detector missed.
const getStretches = steps => {
  const byName = extractNameStretches(steps);
  if (!supportsClasses(steps)) return byName;
  const byClass = extractStretches(steps);
  if (!byClass.length) return byName;
  const near = (p, q) => p && q && dist(p, q) < 3000;
  const extra = byName.filter(n => !byClass.some(c => near(c.entry, n.entry) || near(c.exit, n.exit) || near(c.entry, n.exit) || near(c.exit, n.entry)));
  return [...byClass, ...extra];
};

// Does this OSRM response carry road classes at all? If not (custom server), "no toll found" must not be trusted.
export const supportsClasses = steps => (steps || []).some(st => (st.intersections || []).some(i => i.classes && i.classes.length));

const norm = s => String(s || '').toLowerCase()
  .replace(/\bsta\.?\s/g, 'santa ').replace(/\bsto\.?\s/g, 'santo ')
  .replace(/toll\s*(plaza|gate|booth)?|plaza|interchange|exit|entry|entrance|barrier/g, ' ')
  .replace(/[^a-z0-9]+/g, ' ').trim();
const aliases = st => st.split('/').map(norm).filter(x => x.length >= 3);

// cands: [{name, 'name:en', alt_name, ref}] sorted nearest first. Returns the toll.js station name or null.
export function matchStation(w, cands) {
  const sts = stations(w).filter(s => s !== SKY3.station).map(s => ({ s, al: aliases(s) }));   // SKY3 is matched by coordinates only
  for (const c of cands) {
    for (const n of [c.name, c['name:en'], c.alt_name, c.ref].filter(Boolean).map(norm)) {
      if (n.length < 3) continue;
      const hit = sts.find(x => x.al.some(a => a === n || (a.length >= 4 && n.includes(a)) || (n.length >= 4 && a.includes(n))));
      if (hit) return hit.s;
    }
  }
  return null;
}

// ---------- Overpass access: serialized, de-duplicated, cached, failure-aware ----------
// stats.ok / stats.fail count HTTP attempts. stats.codes lists every non-OK status or error seen (e.g. "429", "timeout").
export const stats = { ok: 0, fail: 0, codes: [] };
const cache = new Map();      // key -> real answers only
const inflight = new Map();   // key -> pending promise (two callers asking for the same spot share one request)
const failedUntil = new Map(); // key -> timestamp: negative cache so failures are not hammered
let downUntil = 0;             // circuit breaker: after every mirror failed, skip Overpass entirely until this time
const sleep = ms => new Promise(r => setTimeout(r, ms));
let chain = Promise.resolve(); // all Overpass traffic goes through this one queue
const queued = fn => { const p = chain.then(fn); chain = p.catch(() => { }).then(() => sleep(REQUEST_GAP_MS)); return p; };
const noteFail = code => { stats.fail++; if (stats.codes.length < 20) stats.codes.push(String(code)); };

async function fetchMirrors(q, url) {
  if (downUntil > Date.now()) return null; // already known to be down: don't queue minutes of timeouts
  const urls = url === OVERPASS ? MIRRORS : [url];
  for (const u of urls) {
    const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), 10000);
    try {
      const r = await fetch(u, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ctrl.signal });
      if (r.ok) { stats.ok++; return await r.json(); }
      noteFail(r.status); // 429 / 504 etc. used to be silent
      if (r.status === 429) await sleep(1200); // asked to slow down: breathe before the next mirror
    } catch (e) { noteFail(e && e.name === 'AbortError' ? 'timeout' : 'network'); /* try next mirror */ }
    finally { clearTimeout(t); }
  }
  downUntil = Date.now() + FAIL_TTL_MS; // every mirror failed: stop trying for a while
  return null;
}

// One query per location (QUERY_RADIUS); callers filter by distance themselves.
async function overpass(loc, url) {
  const key = `${loc[1].toFixed(3)},${loc[0].toFixed(3)}`;
  if (cache.has(key)) return cache.get(key);
  if ((failedUntil.get(key) || 0) > Date.now()) return [];
  if (inflight.has(key)) return inflight.get(key);
  const q = `[out:json][timeout:10];(node(around:${QUERY_RADIUS},${loc[1]},${loc[0]})["barrier"="toll_booth"];node(around:${QUERY_RADIUS},${loc[1]},${loc[0]})["highway"="motorway_junction"];);out body;`;
  const p = queued(() => fetchMirrors(q, url)).then(j => {
    if (!j) { failedUntil.set(key, Date.now() + FAIL_TTL_MS); return []; }
    const res = (j.elements || []).map(e => ({ ...(e.tags || {}), _d: dist(loc, [e.lon, e.lat]) })).sort((a, b) => a._d - b._d);
    cache.set(key, res); // only real answers are cached
    return res;
  }).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
export const clearTollCache = () => { cache.clear(); failedUntil.clear(); downUntil = 0; }; // call before a fresh detection / retry

// Plaza names printed on the OSRM ramp steps near a point (fallback when OpenStreetMap has no usable toll-booth node).
function hintsNear(steps, loc) {
  const out = [];
  for (const st of steps || []) {
    if (!st.mloc) continue;
    const d = dist(loc, st.mloc);
    if (d > 4000) continue;
    for (const x of [st.name, st.exits]) if (x && String(x).trim()) out.push({ name: String(x).trim(), _d: d, kind: 'name' });
    // destinations ("Skyway; Manila") say where the road LEADS, not which plaza this is: lowest-trust hint
    for (const x of (st.destinations || '').split(/[;,]/)) if (x && x.trim()) out.push({ name: x.trim(), _d: d, kind: 'dest' });
  }
  return out.sort((a, b) => a._d - b._d);
}

// Nearest known plaza of this tollway within SNAP_M (fallback only).
const TIGHT_SNAP_M = 1200;     // a point this close to a known plaza IS that plaza: beats ramp-name / destination guesses
function snap(wayId, loc, max = SNAP_M) {
  let best = null;
  for (const [name, p] of Object.entries(COORDS[wayId] || {})) { const d = dist(loc, p); if (d <= max && (!best || d < best.d)) best = { name, d }; }
  return best;
}
// Returns {name, how} where how = 'osm' | 'ramp' | 'snap' | ''.
async function findStation(w, loc, hints, url) {
  const cands = await overpass(loc, url); // ONE request (cached), then prefer the nearest plazas
  for (const r of RADII) { const m = matchStation(w, cands.filter(c => c._d <= r)); if (m) return { name: m, how: 'osm' }; }
  // priority: OSM plaza > very close known plaza > ramp names > nearest known plaza > ramp destinations (weakest)
  const tight = snap(w.id, loc, TIGHT_SNAP_M); if (tight) return { name: tight.name, how: 'snap' };
  const hn = matchStation(w, hints.filter(x => x.kind !== 'dest')); if (hn) return { name: hn, how: 'ramp' };
  const s = snap(w.id, loc); if (s) return { name: s.name, how: 'snap' };
  const hd = matchStation(w, hints.filter(x => x.kind === 'dest')); if (hd) return { name: hd, how: 'ramp' };
  return { name: '', how: '' };
}

async function resolve(s, url, steps) {
  const [hEntry, hExit] = [hintsNear(steps, s.entry), hintsNear(steps, s.exit)];
  const [entryC, exitC] = [await overpass(s.entry, url), await overpass(s.exit, url)]; // cached for everything below
  const unpriced = s.way === 'unpriced';          // real toll road, but no fare table in toll.js
  let way = unpriced ? null : s.way;
  if (!way && !unpriced) { // tollway unknown from road names: accept only if exactly one tollway matches BOTH plazas
    const ea = entryC.concat(hEntry), ex = exitC.concat(hExit);
    let ids = TOLLWAYS.filter(w => matchStation(w, ea) && matchStation(w, ex)).map(w => w.id);
    if (ids.length !== 1) ids = Object.keys(COORDS).filter(id => snap(id, s.entry) && snap(id, s.exit));
    if (ids.length === 1) way = ids[0];
  }
  const w = way && TOLLWAYS.find(t => t.id === way);
  const lab = c => c.slice(0, 5).map(x => (x.name || x.ref || x['name:en'] || '?') + ' ' + Math.round(x._d) + 'm').join(', ') || 'none';
  const dbg = { entry: s.entry, exit: s.exit, entryNear: lab(entryC), exitNear: lab(exitC) };
  if (!w) return { way: '', a: '', b: '', auto: true, unpriced, note: s.names || '', dbg };
  const [ea, eb] = [await findStation(w, s.entry, hEntry, url), await findStation(w, s.exit, hExit, url)];
  // an entry and exit resolving to the same plaza means a ramp loop/misread: leave unresolved instead of charging 0
  if (ea.name && ea.name === eb.name) return { way, a: '', b: '', auto: true, note: s.names || '', how: [ea.how, eb.how], dbg };
  return { way, a: ea.name, b: eb.name, auto: true, note: s.names || '', how: [ea.how, eb.how], dbg };
}

// Annotates each route: r.tollSupported (bool) and r.tollSegs [{way, a, b, auto}]. Never throws.
// Routes are processed in parallel, but every Overpass request goes through one throttled queue.
export async function detectTolls(routes, url = OVERPASS) {
  const supported = routes.some(r => supportsClasses(r.steps) || hasNames(r.steps)); // names are enough to detect known expressways
  await Promise.all(routes.map(async r => {
    r.tollSupported = supported; r.tollSegs = [];
    const tollPts = (r.steps || []).reduce((n, st) => n + (st.intersections || []).filter(i => i.classes && i.classes.includes('toll')).length, 0);
    r.tollDebug = { classesInResponse: supportsClasses(r.steps), tollIntersections: tollPts, method: supportsClasses(r.steps) ? 'OSRM toll class' : 'road names', stretches: getStretches(r.steps).map(s => s.way || 'unknown-way'), stepNames: [...new Set((r.steps || []).map(stepText).filter(Boolean))].slice(0, 30) };
    try { for (const s of getStretches(r.steps)) r.tollSegs.push(await resolve(s, url, r.steps)); } catch { /* keep what we have */ }
    r.tollSegs = dedupeSegs(r.tollSegs);   // never show or charge the same toll segment twice
  }));
}