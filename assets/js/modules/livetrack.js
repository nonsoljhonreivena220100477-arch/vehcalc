// Live GPS tracking: records the actually-driven path and compares it with the planned (OSRM) route.
// Pure logic + a small Tracker class. No UI here. Points are [lat, lng] like routing.js geometry.
// Needs HTTPS (or localhost) for navigator.geolocation. Browsers pause GPS when the screen locks or the tab is
// backgrounded, so keep the screen on (the Tracker requests a Wake Lock where supported, and asks again when you come back to the tab).
export const CFG = {
  MAX_ACCURACY_M: 50,     // ignore fixes worse than this
  MIN_STEP_M: 8,          // ignore GPS jitter smaller than this when summing distance
  MAX_SPEED_KMH: 160,     // ignore teleport jumps
  OFF_ROUTE_M: 150,       // farther than this from the planned line = off route
  BACK_ON_M: 80,          // closer than this = back on route
  OFF_CONFIRM: 3          // consecutive off-route fixes before an off-route event is logged
};

const K = 111320;
export const meters = (a, b) => {
  const cos = Math.cos(((a[0] + b[0]) / 2) * Math.PI / 180);
  return Math.hypot((a[0] - b[0]) * K, (a[1] - b[1]) * K * cos);
};
export const bearing = (a, b) => {   // degrees clockwise from north, a -> b ([lat,lng])
  const r = x => x * Math.PI / 180, y = Math.sin(r(b[1] - a[1])) * Math.cos(r(b[0])), x = Math.cos(r(a[0])) * Math.sin(r(b[0])) - Math.sin(r(a[0])) * Math.cos(r(b[0])) * Math.cos(r(b[1] - a[1]));
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
};
// meters from p to segment a-b, plus t (0..1) of the closest point
function segInfo(p, a, b) {
  const cos = Math.cos(p[0] * Math.PI / 180), x = q => (q[1] - p[1]) * K * cos, y = q => (q[0] - p[0]) * K;
  const ax = x(a), ay = y(a), bx = x(b), by = y(b), dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
  return { d: Math.hypot(ax + t * dx, ay + t * dy), t };
}

// Planned route helper: cumulative distance + nearest-point search (windowed around the last match for speed).
export function makeRouteIndex(geometry) {
  const cum = [0];
  for (let i = 1; i < geometry.length; i++) cum.push(cum[i - 1] + meters(geometry[i - 1], geometry[i]));
  const total = cum[cum.length - 1];
  const scan = (p, from, to) => {
    let best = { d: Infinity, along: 0, i: from };
    for (let i = Math.max(1, from); i <= Math.min(geometry.length - 1, to); i++) {
      const s = segInfo(p, geometry[i - 1], geometry[i]);
      if (s.d < best.d) best = { d: s.d, along: cum[i - 1] + s.t * (cum[i] - cum[i - 1]), i };
    }
    return best;
  };
  const nearest = (p, hint = 0) => {
    const w = scan(p, hint - 40, hint + 400);
    return w.d <= 400 ? w : scan(p, 1, geometry.length - 1);    // lost the window: full scan
  };
  return { total, nearest };
}

export class Tracker {
  // planned: {geometry:[[lat,lng]], distanceKm, durationMin}; onUpdate(state) is called on every accepted fix.
  constructor(planned, onUpdate = () => { }, opts = {}) {
    this.cfg = { ...CFG, ...opts };
    this.planned = planned; this.idx = makeRouteIndex(planned.geometry);
    this.onUpdate = onUpdate; this.reset();
  }
  reset() {
    this.fixes = [];            // accepted fixes {lat,lng,t,acc,dev,along}
    this.meters = 0; this.moving = 0; this.hint = 0; this.maxAlong = 0;
    this.events = []; this.offRun = 0; this.cur = null; this.rejected = 0;
    this.live = null;           // newest position for DRAWING (also updated on jitter fixes that are not recorded): {lat,lng,t,acc,spd,hdg}
  }
  // Feed one position. Returns the state, or null when the fix was rejected.
  push(lat, lng, t = Date.now(), acc = 0, info = {}) {
    const c = this.cfg, p = [lat, lng], prev = this.fixes[this.fixes.length - 1];
    if (acc > c.MAX_ACCURACY_M) { this.rejected++; return null; }
    const devSpd = Number.isFinite(info.speed) && info.speed >= 0 ? info.speed * 3.6 : null;
    let step = 0;
    if (prev) {
      step = meters([prev.lat, prev.lng], p);
      const dt = (t - prev.t) / 1000;
      if (dt > 0 && step / dt * 3.6 > c.MAX_SPEED_KMH) { this.rejected++; return null; }
      if (step < c.MIN_STEP_M) {                                              // jitter: stay in place, don't add distance
        this.live = { lat, lng, t, acc, spd: devSpd ?? (dt > 0 ? step / dt * 3.6 : 0), hdg: this.live?.hdg ?? prev.hdg ?? null };
        prev.t = t; return this.state();
      }
      this.meters += step; this.moving += Math.max(0, dt);
    }
    const n = this.idx.nearest(p, this.hint); this.hint = n.i;
    this.maxAlong = Math.max(this.maxAlong, n.along);
    // speed (km/h) and heading (deg): use the device values when present, otherwise derive them from the last two fixes
    let spd = devSpd;
    let hdg = Number.isFinite(info.heading) && (spd == null || spd > 3) ? info.heading : null;
    if (prev) {
      const dt = (t - prev.t) / 1000;
      if (spd == null && dt > 0) spd = step / dt * 3.6;
      if (hdg == null && step >= c.MIN_STEP_M) hdg = bearing([prev.lat, prev.lng], p);
      if (hdg == null) hdg = prev.hdg ?? null;
    }
    const fix = { lat, lng, t, acc, dev: n.d, along: n.along, spd: spd ?? 0, hdg }; this.fixes.push(fix);
    this.live = { lat, lng, t, acc, spd: fix.spd, hdg: fix.hdg };
    // off-route events
    if (n.d > c.OFF_ROUTE_M) {
      this.offRun++;
      if (this.offRun === c.OFF_CONFIRM && !this.cur) this.cur = { startedAt: t, from: [lat, lng], maxDevM: n.d, startAlongM: n.along };
    } else if (n.d < c.BACK_ON_M) {
      this.offRun = 0;
      if (this.cur) { this.cur.endedAt = t; this.cur.to = [lat, lng]; this.events.push(this.cur); this.cur = null; }
    }
    if (this.cur) this.cur.maxDevM = Math.max(this.cur.maxDevM, n.d);
    return this.state();
  }
  state() {
    const last = this.fixes[this.fixes.length - 1];
    const rem = (last ? Math.max(0, this.idx.total - last.along) : this.idx.total) / 1000;
    const plannedPace = this.planned.durationMin ? this.planned.distanceKm / this.planned.durationMin * 60 : 0;
    const pace = this.moving > 30 && this.meters > 100 ? this.meters / this.moving * 3.6 : plannedPace;
    return { fixes: this.fixes.length, last, live: this.live, offRoute: !!this.cur, devM: last ? last.dev : 0,
      heading: last ? last.hdg : null, speedKmh: this.live ? this.live.spd : (last ? last.spd : 0), acc: last ? last.acc : 0, remainingKm: rem, etaMin: pace > 3 ? rem / pace * 60 : null,
      actualKm: this.meters / 1000, progressPct: this.idx.total ? Math.min(100, this.maxAlong / this.idx.total * 100) : 0, rejected: this.rejected };
  }
  summary() {
    const f = this.fixes, first = f[0], last = f[f.length - 1];
    const events = [...this.events, ...(this.cur ? [{ ...this.cur, ongoing: true }] : [])];
    const actualKm = Math.round(this.meters / 10) / 100, durationMin = first ? Math.round((last.t - first.t) / 6000) / 10 : 0;
    const pKm = this.planned.distanceKm || 0, pMin = this.planned.durationMin || 0;
    return {
      fixes: f.length, rejected: this.rejected, startedAt: first && first.t, endedAt: last && last.t,
      actualKm, plannedKm: pKm, deltaKm: Math.round((actualKm - pKm) * 100) / 100, deltaPct: pKm ? Math.round((actualKm - pKm) / pKm * 1000) / 10 : null,
      actualMin: durationMin, plannedMin: pMin, deltaMin: Math.round((durationMin - pMin) * 10) / 10,
      avgSpeedKmh: this.moving > 0 ? Math.round(this.meters / this.moving * 3.6 * 10) / 10 : null,
      progressPct: Math.round(this.idx.total ? Math.min(100, this.maxAlong / this.idx.total * 100) : 0),
      maxDeviationM: Math.round(Math.max(0, ...f.map(x => x.dev))), offRouteEvents: events.length,
      offRoute: events.map(e => ({ at: e.startedAt, maxDevM: Math.round(e.maxDevM), from: e.from, to: e.to || null, ongoing: !!e.ongoing }))
    };
  }
  path() { return this.fixes.map(x => [x.lat, x.lng]); }
  toGPX(name = 'Actual trip') {
    const pts = this.fixes.map(x => `<trkpt lat="${x.lat}" lon="${x.lng}"><time>${new Date(x.t).toISOString()}</time></trkpt>`).join('');
    return `<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" creator="trip-planner" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>${name.replace(/[<&]/g, '')}</name><trkseg>${pts}</trkseg></trk></gpx>`;
  }

  /* ---- browser GPS ---- */
  async getLock() {                                   // screen Wake Lock: released by the browser whenever the tab is hidden, so ask again on return
    try { if (this.lock && !this.lock.released) return; this.lock = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }
  }
  async start() {
    if (!('geolocation' in navigator)) throw new Error('This device/browser has no GPS support.');
    this.reset();
    await this.getLock();
    this.onVis = () => { if (document.visibilityState === 'visible' && this.watch != null) this.getLock(); };
    document.addEventListener('visibilitychange', this.onVis);
    this.watch = navigator.geolocation.watchPosition(
      pos => { const s = this.push(pos.coords.latitude, pos.coords.longitude, pos.timestamp, pos.coords.accuracy, { heading: pos.coords.heading, speed: pos.coords.speed }); if (s) this.onUpdate(s); },
      err => this.onUpdate({ error: err.code === 1 ? 'Location permission denied.' : err.code === 3 ? 'GPS signal lost. Waiting for a fix…' : err.message }),
      { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
  }
  // Test mode: replays the planned route as if driving it (laptop GPS is too inaccurate to test with).
  simulate(speedKmh = 60, tickMs = 500) {
    this.reset(); const g = this.planned.geometry; let i = 1, t = Date.now(), pos = g[0].slice();
    const stepM = speedKmh / 3.6 * 6;                    // each tick = 6 simulated seconds of driving
    this.sim = setInterval(() => {
      let left = stepM;
      while (i < g.length && left > 0) {
        const d = meters(pos, g[i]);
        if (d <= left) { left -= d; pos = g[i].slice(); i++; } else { const f = left / d; pos = [pos[0] + (g[i][0] - pos[0]) * f, pos[1] + (g[i][1] - pos[1]) * f]; left = 0; }
      }
      t += 6000;
      const s = this.push(pos[0], pos[1], t, 5, { speed: speedKmh / 3.6 }); if (s) this.onUpdate(s);
      if (i >= g.length) { clearInterval(this.sim); this.sim = null; this.onUpdate({ done: true }); }
    }, tickMs);
  }
  stop() {
    if (this.sim) { clearInterval(this.sim); this.sim = null; }
    if (this.watch != null) navigator.geolocation.clearWatch(this.watch);
    this.watch = null; try { this.lock?.release(); } catch { } this.lock = null;
    if (this.onVis) { document.removeEventListener('visibilitychange', this.onVis); this.onVis = null; }
    return this.summary();
  }
}

// Optional: snap the recorded track to roads with OSRM /match so toll detection can run on what was ACTUALLY driven.
// Returns a route-shaped object ({steps, distanceKm, ...}) you can pass to detectTolls([route]).
export async function matchTrack(path, baseUrl) {
  const stride = Math.max(1, Math.ceil(path.length / 95));                 // public server limit is ~100 coordinates
  const pts = path.filter((_, i) => i % stride === 0 || i === path.length - 1).slice(0, 100);
  if (pts.length < 2) throw new Error('Not enough GPS points to match.');
  const coords = pts.map(p => `${p[1]},${p[0]}`).join(';');
  const radiuses = pts.map(() => 50).join(';');
  const url = `${baseUrl.replace(/\/$/, '')}/match/v1/driving/${coords}?overview=full&geometries=geojson&steps=true&radiuses=${radiuses}`;
  const res = await fetch(url); if (!res.ok) throw new Error(`Map-matching failed (HTTP ${res.status}).`);
  const data = await res.json(); if (data.code !== 'Ok' || !data.matchings?.length) throw new Error(`Track could not be matched (${data.code || 'unknown'}).`);
  const steps = data.matchings.flatMap(m => (m.legs || []).flatMap(l => l.steps || [])).map(st => ({ name: st.name, ref: st.ref, destinations: st.destinations, exits: st.exits, mtype: st.maneuver && st.maneuver.type, mloc: st.maneuver && st.maneuver.location, dist: st.distance, intersections: (st.intersections || []).map(i => ({ loc: i.location, classes: i.classes })) }));
  const dist = data.matchings.reduce((s, m) => s + m.distance, 0);
  return { distanceKm: Math.round(dist / 10) / 100, steps, geometry: data.matchings.flatMap(m => m.geometry.coordinates.map(([lng, lat]) => [lat, lng])) };
}