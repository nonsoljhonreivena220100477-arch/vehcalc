// Full-screen trip view: MapLibre GL map (rotates with your heading, 3D tilt), planned route drawn,
// turn-by-turn card, floating trip sheet, voice prompts. Pure UI: the GPS logic stays in livetrack.js.
// Look: violet palette, frosted floating panels, desaturated map so the route is the loudest thing on screen.
// Map tiles: OpenStreetMap raster tiles (fine for testing; for heavy production use get a tile provider).
import { makeRouteIndex } from './livetrack.js';

/* ---------- MapLibre loader (CDN, so index.html does not change) ---------- */
const VER = '4.7.1';
const SOURCES = [
  [`https://unpkg.com/maplibre-gl@${VER}/dist/maplibre-gl.js`, `https://unpkg.com/maplibre-gl@${VER}/dist/maplibre-gl.css`],
  [`https://cdn.jsdelivr.net/npm/maplibre-gl@${VER}/dist/maplibre-gl.js`, `https://cdn.jsdelivr.net/npm/maplibre-gl@${VER}/dist/maplibre-gl.css`]
];
const loadScript = src => new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('load failed')); document.head.appendChild(s); });
const loadCss = href => { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; document.head.appendChild(l); };
let loading = null;
export function loadMapLibre() {
  if (window.maplibregl) return Promise.resolve(window.maplibregl);
  if (!loading) loading = (async () => {
    for (const [js, css] of SOURCES) { try { loadCss(css); await loadScript(js); if (window.maplibregl) return window.maplibregl; } catch { /* try the next CDN */ } }
    loading = null; throw new Error('Could not load the map engine. Check your internet connection and try again.');
  })();
  return loading;
}

/* ---------- Turn instructions (from OSRM maneuvers) ---------- */
const ARROWS = { uturn: '↶', 'sharp right': '↘', right: '→', 'slight right': '↗', straight: '↑', 'slight left': '↖', left: '←', 'sharp left': '↙' };
export const stepIcon = st => st.mtype === 'arrive' ? '⚑' : /roundabout|rotary/.test(st.mtype || '') ? '⟳' : ARROWS[st.mmod] || '↑';
const cap = s => s ? s[0].toUpperCase() + s.slice(1) : s;
export function stepText(st) {
  const road = st.name || st.ref || '', to = st.destinations ? String(st.destinations).split(/[,;]/)[0].replace(/^.*:\s*/, '').trim() : '';
  const dir = (st.mmod || '').replace('uturn', 'U-turn'), onto = road ? ` onto ${road}` : '';
  switch (st.mtype) {
    case 'arrive': return 'Arrive at your destination' + (/left|right/.test(st.mmod || '') ? `, on the ${st.mmod.replace(/slight |sharp /, '')}` : '');
    case 'roundabout': case 'rotary': return st.mexit ? `At the roundabout, take exit ${st.mexit}${onto}` : `Enter the roundabout${onto}`;
    case 'roundabout turn': return `${cap(dir) || 'Turn'} at the roundabout${onto}`;
    case 'on ramp': return `Take the ramp${dir && dir !== 'straight' ? ' ' + dir : ''}${onto}`;
    case 'off ramp': return `Take the exit${dir && dir !== 'straight' ? ' ' + dir : ''}${to ? ' toward ' + to : onto}`;
    case 'merge': return `Merge${dir && dir !== 'straight' ? ' ' + dir : ''}${onto}`;
    case 'fork': return `Keep ${/left/.test(dir) ? 'left' : /right/.test(dir) ? 'right' : 'straight'}${onto}`;
    default:
      if (dir === 'U-turn') return 'Make a U-turn' + onto;
      if (!dir || dir === 'straight') return 'Continue straight' + onto;
      return (/slight|sharp/.test(dir) ? cap(dir) : 'Turn ' + dir) + onto;
  }
}
const useful = st => !(['depart', 'notification', 'use lane'].includes(st.mtype) || (['new name', 'continue'].includes(st.mtype) && (!st.mmod || st.mmod === 'straight')));
export function prepareSteps(route) {                         // adds `along` (meters from the route start) to every maneuver
  const idx = makeRouteIndex(route.geometry); let hint = 0, prev = 0; const out = [];
  for (const st of route.steps || []) {
    if (!st.mloc || !st.mtype) continue;
    const n = idx.nearest([st.mloc[1], st.mloc[0]], hint); hint = n.i; prev = Math.max(prev, n.along);
    out.push({ ...st, along: prev });
  }
  const lastArrive = out.map(x => x.mtype).lastIndexOf('arrive');   // via-points inside the route also produce 'arrive': only the final one is the destination
  return out.filter((x, i) => x.mtype !== 'arrive' || i === lastArrive);
}
const fmtDist = m => m < 950 ? `${Math.max(10, Math.round(m / 10) * 10)} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`;
const spokenDist = m => m < 950 ? `${Math.max(10, Math.round(m / 10) * 10)} meters` : `${(m / 1000).toFixed(1)} kilometers`;
const fmtMin = min => { const m = Math.round(min), h = Math.floor(m / 60); return h ? `${h} hr${m % 60 ? ' ' + (m % 60) + ' min' : ''}` : `${Math.max(1, m)} min`; };
const lower = s => s ? s[0].toLowerCase() + s.slice(1) : s;

/* ---------- Voice ---------- */
export function primeVoice() {                                // call inside the click handler: iOS only allows speech after a tap
  try { const s = window.speechSynthesis; if (s) { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; s.speak(u); } } catch { /* optional */ }
}
const readMuted = () => { try { return localStorage.getItem('ivr:navMute') === '1'; } catch { return false; } };
const saveMuted = v => { try { localStorage.setItem('ivr:navMute', v ? '1' : '0'); } catch { /* optional */ } };

/* ---------- Look & feel ---------- */
const STYLE_ID = 'nv-style';
const CSS = `
.nv{--ink:#1e0a3c;--deep:#2e1065;--violet:#7c3aed;--lav:#c4b5fd;--soft:#f3efff;--muted:#6b5b8f;--rose:#e11d48;
  position:fixed;inset:0;z-index:9999;background:var(--deep);color:var(--ink);-webkit-font-smoothing:antialiased;
  font-family:"Poppins",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.nv *{box-sizing:border-box}
.nv button{font-family:inherit}
.nv button:focus-visible{outline:3px solid var(--lav);outline-offset:2px}
.nv-map{position:absolute;inset:0}

.nv-turn{position:absolute;z-index:5;left:10px;right:10px;top:calc(10px + env(safe-area-inset-top,0px));display:flex;gap:14px;align-items:center;
  padding:12px 16px 12px 12px;border-radius:26px;color:#fff;background:linear-gradient(135deg,#3b0f8c 0%,#6d28d9 100%);
  box-shadow:0 14px 34px rgba(46,16,101,.45);transition:background .3s}
.nv-turn[data-mode=off]{background:linear-gradient(135deg,#9f1239 0%,#e11d48 100%)}
.nv-turn[data-mode=arrived]{background:linear-gradient(135deg,#047857 0%,#10b981 100%)}
.nv-ticon{flex:none;width:66px;height:66px;border-radius:20px;background:rgba(255,255,255,.16);display:grid;place-items:center;font-size:38px;line-height:1;font-weight:700}
.nv-tbody{min-width:0;flex:1}
.nv-tdist{font-size:30px;font-weight:700;line-height:1.05;letter-spacing:-.02em}
.nv-ttext{margin-top:3px;font-size:15px;opacity:.95;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.nv-tthen{margin-top:7px;display:inline-block;max-width:100%;padding:3px 11px;border-radius:999px;background:rgba(255,255,255,.16);font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;vertical-align:top}
.nv-tthen:empty{display:none}

.nv-tools{position:absolute;z-index:5;right:12px;top:calc(158px + env(safe-area-inset-top,0px));display:flex;flex-direction:column;gap:10px}
.nv-btn{width:48px;height:48px;border-radius:16px;border:0;cursor:pointer;display:grid;place-items:center;color:var(--deep);
  background:rgba(255,255,255,.88);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);box-shadow:0 6px 18px rgba(46,16,101,.3);transition:transform .12s}
.nv-btn:active{transform:scale(.95)}
#nvNeedle{display:inline-grid;transition:transform .2s}

.nv-bottom{position:absolute;z-index:5;left:10px;right:10px;bottom:calc(10px + env(safe-area-inset-bottom,0px));display:flex;flex-direction:column;gap:10px;pointer-events:none}
.nv-bottom>*{pointer-events:auto}
.nv-row{display:flex;justify-content:space-between;align-items:flex-end;pointer-events:none}
.nv-row>*{pointer-events:auto}
.nv-speed{width:70px;height:70px;border-radius:24px;background:var(--ink);color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;line-height:1;box-shadow:0 8px 22px rgba(30,10,60,.5)}
.nv-speed b{font-size:27px;font-weight:700;letter-spacing:-.02em}
.nv-speed small{margin-top:4px;font-size:10.5px;opacity:.7}
.nv-recenter{display:none;border:0;cursor:pointer;padding:13px 20px;border-radius:999px;background:var(--violet);color:#fff;font-size:14px;font-weight:600;box-shadow:0 8px 22px rgba(109,40,217,.55)}

.nv-sheet{padding:16px 14px 12px 20px;border-radius:30px;background:rgba(255,255,255,.93);-webkit-backdrop-filter:blur(18px);backdrop-filter:blur(18px);box-shadow:0 -4px 34px rgba(46,16,101,.32)}
.nv-main{display:flex;align-items:center;gap:14px}
.nv-stats{flex:1;min-width:0;display:flex;justify-content:space-between;gap:10px}
.nv-stat{min-width:0}
.nv-stat b{display:block;font-size:21px;font-weight:700;line-height:1.1;color:var(--deep);white-space:nowrap;letter-spacing:-.01em}
.nv-stat.big b{font-size:25px;color:var(--violet)}
.nv-stat span{font-size:12px;color:var(--muted)}
.nv-exit{flex:none;width:54px;height:54px;border-radius:19px;border:0;cursor:pointer;display:grid;place-items:center;background:var(--rose);color:#fff;box-shadow:0 8px 20px rgba(225,29,72,.4)}
.nv-exit:active{transform:scale(.95)}
.nv-prog{margin-top:14px;height:6px;border-radius:99px;background:var(--soft);overflow:hidden}
.nv-prog i{display:block;height:100%;width:0;border-radius:inherit;background:linear-gradient(90deg,#a78bfa,#7c3aed);transition:width .6s ease}
.nv-foot{margin-top:9px;display:flex;justify-content:space-between;align-items:baseline;gap:10px;font-size:12px;color:var(--muted)}
.nv-attr{font-size:10px;opacity:.75;white-space:nowrap}

.nv-car{width:60px;height:60px;position:relative}
.nv-car .pulse{position:absolute;inset:8px;border-radius:50%;background:rgba(124,58,237,.3);animation:nvPulse 2.2s ease-out infinite}
.nv-car svg{position:absolute;inset:0;filter:drop-shadow(0 3px 5px rgba(46,16,101,.5))}
.nv-start{width:20px;height:20px;border-radius:50%;background:#fff;border:5px solid var(--violet);box-shadow:0 2px 8px rgba(46,16,101,.45)}
.nv-dest svg{display:block;filter:drop-shadow(0 4px 5px rgba(46,16,101,.45))}
@keyframes nvPulse{0%{transform:scale(.7);opacity:.9}100%{transform:scale(1.55);opacity:0}}
@media (prefers-reduced-motion:reduce){.nv-car .pulse{animation:none}.nv-prog i,.nv-turn,#nvNeedle,.nv-btn{transition:none}}
`;
function injectStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style'); s.id = STYLE_ID; s.textContent = CSS; document.head.appendChild(s);
}
const svg = (inner, size = 24) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
const ICON_VOICE_ON = svg('<path d="M11 5 6 9H3v6h3l5 4z" fill="currentColor"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/>');
const ICON_VOICE_OFF = svg('<path d="M11 5 6 9H3v6h3l5 4z" fill="currentColor"/><path d="m16 9 5 6"/><path d="m21 9-5 6"/>');
const ICON_NEEDLE = '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M12 2.5 17 13H7z" fill="#e11d48"/><path d="M12 21.5 7 11h10z" fill="#7c3aed"/></svg>';
const ICON_CLOSE = svg('<path d="M6 6l12 12"/><path d="M18 6 6 18"/>', 26);
const CAR_SVG = '<span class="pulse"></span><svg viewBox="0 0 60 60" aria-hidden="true"><path d="M30 9 43 47 30 39 17 47z" fill="#7c3aed" stroke="#fff" stroke-width="3.5" stroke-linejoin="round"/></svg>';
const PIN_SVG = '<svg viewBox="0 0 36 46" width="36" height="46" aria-hidden="true"><path d="M18 2C9.2 2 2 9 2 17.6 2 29 18 44 18 44s16-15 16-26.4C34 9 26.8 2 18 2z" fill="#4c1d95" stroke="#fff" stroke-width="3"/><circle cx="18" cy="17.5" r="6" fill="#fff"/></svg>';

/* ---------- The navigation screen ---------- */
const lineGeo = coords => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: coords } });

// opts: { route, sim, destName, onExit }. Returns { update(trackerState, pathLatLng), close() }.
export async function openNavigator({ route, sim = false, destName = 'Destination', onExit = () => { } }) {
  const ml = await loadMapLibre();
  injectStyles();
  const steps = prepareSteps(route);
  const el = document.createElement('div');
  el.className = 'nv';
  el.innerHTML = `
    <div id="nvMap" class="nv-map"></div>
    <div id="nvBanner" class="nv-turn" data-mode="route">
      <div id="nvIcon" class="nv-ticon">↑</div>
      <div class="nv-tbody"><div id="nvDist" class="nv-tdist">Starting…</div>
        <div id="nvText" class="nv-ttext"></div>
        <div id="nvThen" class="nv-tthen"></div></div></div>
    <div class="nv-tools">
      <button id="nvCompass" class="nv-btn" aria-label="Switch between heading-up and north-up"><span id="nvNeedle">${ICON_NEEDLE}</span></button>
      <button id="nvMute" class="nv-btn" aria-label="Turn voice on or off"></button></div>
    <div class="nv-bottom">
      <div class="nv-row">
        <div id="nvSpeed" class="nv-speed"><b id="nvSpeedV">0</b><small>km/h</small></div>
        <button id="nvRecenter" class="nv-recenter">Recenter</button></div>
      <div class="nv-sheet">
        <div class="nv-main">
          <div class="nv-stats">
            <div class="nv-stat big"><b id="nvEta">—</b><span>to go</span></div>
            <div class="nv-stat"><b id="nvKm">—</b><span>km left</span></div>
            <div class="nv-stat"><b id="nvArr">—</b><span>arrival</span></div></div>
          <button id="nvExit" class="nv-exit" aria-label="End trip" title="End trip">${ICON_CLOSE}</button></div>
        <div class="nv-prog"><i id="nvProg"></i></div>
        <div class="nv-foot"><span id="nvSub">Acquiring GPS signal…</span><span class="nv-attr">© OpenStreetMap contributors · MapLibre</span></div></div></div>`;
  document.body.appendChild(el);
  const $ = s => el.querySelector(s);
  $('#nvText').textContent = `Heading to ${destName}`;

  let map;
  try {
    const b0 = route.geometry[0];
    map = new ml.Map({
      container: $('#nvMap'), center: [b0[1], b0[0]], zoom: 12, maxPitch: 70, attributionControl: false,
      style: { version: 8,
        sources: { osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, maxzoom: 19, attribution: '© OpenStreetMap contributors' } },
        layers: [
          { id: 'osm', type: 'raster', source: 'osm', paint: { 'raster-saturation': -0.7, 'raster-contrast': 0.05, 'raster-brightness-min': 0.08 } },   // calm, washed-out base so the route stands out
          { id: 'tint', type: 'background', paint: { 'background-color': '#7c3aed', 'background-opacity': 0.09 } }] }                                  // faint violet wash
    });
  } catch { el.remove(); throw new Error('This device cannot draw the navigation map (WebGL is not available).'); }

  const coords = route.geometry.map(([la, ln]) => [ln, la]);
  let ready = false, follow = true, headingUp = true, userZoom = null, interacting = false, lastHdg = null, lastState = null, lastPath = [];
  let muted = readMuted(), curIdx = -2, stage = 0, wasOff = false, started = false, arrivedSaid = false;
  const synth = window.speechSynthesis;
  const say = t => { if (muted || !synth) return; try { synth.cancel(); const u = new SpeechSynthesisUtterance(t); u.lang = 'en-US'; synth.speak(u); } catch { /* optional */ } };
  const showMute = () => { $('#nvMute').innerHTML = muted ? ICON_VOICE_OFF : ICON_VOICE_ON; };
  showMute();

  const vehicleEl = document.createElement('div');
  vehicleEl.className = 'nv-car'; vehicleEl.innerHTML = CAR_SVG;
  const vehicle = new ml.Marker({ element: vehicleEl, rotationAlignment: 'map', pitchAlignment: 'map' });
  let vehicleOn = false;

  map.on('load', () => {
    const w = (a, b, c, d) => ['interpolate', ['linear'], ['zoom'], 8, a, 12, b, 16, c, 19, d];
    map.addSource('plan', { type: 'geojson', data: lineGeo(coords) });
    map.addLayer({ id: 'plan-casing', type: 'line', source: 'plan', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': w(6, 11, 20, 34) } });
    map.addLayer({ id: 'plan-line', type: 'line', source: 'plan', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#7c3aed', 'line-width': w(3, 6, 12, 22) } });
    map.addSource('done', { type: 'geojson', data: lineGeo([]) });
    map.addLayer({ id: 'done-line', type: 'line', source: 'done', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#d8ccff', 'line-width': w(2, 4, 8, 14), 'line-opacity': 0.95 } });
    const startEl = document.createElement('div'); startEl.className = 'nv-start';
    const destEl = document.createElement('div'); destEl.className = 'nv-dest'; destEl.innerHTML = PIN_SVG;
    new ml.Marker({ element: startEl }).setLngLat(coords[0]).addTo(map);
    new ml.Marker({ element: destEl, anchor: 'bottom' }).setLngLat(coords[coords.length - 1]).addTo(map);
    const bb = coords.reduce((b, c) => b.extend(c), new ml.LngLatBounds(coords[0], coords[0]));
    map.fitBounds(bb, { padding: { top: 150, bottom: 170, left: 40, right: 40 }, duration: 0 });
    ready = true;
    if (lastState) update(lastState, lastPath);
  });

  const setFollow = on => {
    follow = on; $('#nvRecenter').style.display = on ? 'none' : 'block';
    if (on) disp.has = false;                                  // snap straight back to the car
  };
  const user = e => e && e.originalEvent;
  map.on('dragstart', e => { if (user(e)) setFollow(false); });
  map.on('rotatestart', e => { if (user(e)) setFollow(false); });
  map.on('pitchstart', e => { if (user(e)) setFollow(false); });
  map.on('movestart', e => { if (user(e)) interacting = true; });   // while a finger is on the map, the follow-camera stays out of the way
  map.on('moveend', () => { interacting = false; });
  map.on('zoomend', e => { if (user(e)) { userZoom = map.getZoom(); disp.zoom = userZoom; } });
  map.on('rotate', () => { $('#nvNeedle').style.transform = `rotate(${-map.getBearing()}deg)`; });

  /* Smooth motion. GPS only delivers ~1 fix per second, so the arrow and camera are drawn ~30 times a second:
     they glide toward the newest fix and are pushed a little ahead along the heading (dead reckoning, max 1.5 s). */
  const disp = { lat: 0, lng: 0, hdg: 0, zoom: 17, has: false };
  let tgt = null, raf = 0, lastFrame = 0;
  const wrap = a => ((a % 360) + 540) % 360 - 180;
  function setTarget(s) {
    const p = s.live && (s.live.spd || 0) >= 3 ? s.live : s.last;                // standing still: use the filtered fix so the arrow does not wobble
    if (((s.live ? s.live.spd : p.spd) || 0) > 3 && p.hdg != null) lastHdg = p.hdg;
    tgt = { lat: p.lat, lng: p.lng, at: performance.now(), v: ((s.live ? s.live.spd : p.spd) || 0) / 3.6, hdg: lastHdg };
  }
  function tick(ts) {
    raf = requestAnimationFrame(tick);
    if (ts - lastFrame < 32) return;
    const dt = Math.min(0.2, (ts - lastFrame) / 1000); lastFrame = ts;
    if (!tgt || !ready) return;
    let lat = tgt.lat, lng = tgt.lng;
    if (tgt.v > 2.5 && tgt.hdg != null) {
      const m = tgt.v * Math.min(1.5, (performance.now() - tgt.at) / 1000), r = tgt.hdg * Math.PI / 180;
      lat += m * Math.cos(r) / 111320; lng += m * Math.sin(r) / (111320 * Math.cos(lat * Math.PI / 180));
    }
    const k = disp.has ? 1 - Math.exp(-dt * 8) : 1;
    disp.lat += (lat - disp.lat) * k; disp.lng += (lng - disp.lng) * k;
    disp.hdg += wrap((tgt.hdg ?? disp.hdg) - disp.hdg) * k;
    vehicle.setLngLat([disp.lng, disp.lat]).setRotation(disp.hdg);
    if (!vehicleOn) { vehicle.addTo(map); vehicleOn = true; }
    if (follow && !interacting) {
      const kmh = tgt.v * 3.6, zoom = userZoom ?? (kmh > 100 ? 15.5 : kmh > 70 ? 16 : 17);
      disp.zoom += (zoom - disp.zoom) * (disp.has ? 1 - Math.exp(-dt * 2) : 1);
      map.jumpTo({ center: [disp.lng, disp.lat], bearing: headingUp ? disp.hdg : 0, pitch: headingUp ? 55 : 0, zoom: disp.zoom,
        padding: { top: headingUp ? Math.round(map.getContainer().clientHeight * 0.36) : 0, bottom: 0, left: 0, right: 0 } });   // top padding puts the car in the lower part of the screen
    }
    disp.has = true;
  }
  raf = requestAnimationFrame(tick);

  const nextStep = along => { for (let i = 0; i < steps.length; i++) if (useful(steps[i]) && (steps[i].along > along + 8 || steps[i].mtype === 'arrive')) return i; return -1; };
  const banner = mode => { $('#nvBanner').dataset.mode = mode; };          // 'route' | 'off' | 'arrived'

  function update(s, path = []) {
    if (s.error) { $('#nvSub').textContent = s.error; return; }     // keep the last good state (exit prompt, recenter and the map need it)
    lastState = s; lastPath = path;
    if (!ready || !s.last) return;
    setTarget(s);
    map.getSource('done').setData(lineGeo(path.map(([la, ln]) => [ln, la])));
    $('#nvSpeedV').textContent = Math.round(s.speedKmh || 0);

    const off = s.offRoute, arrived = s.remainingKm < 0.05 && s.progressPct > 90;
    if (arrived) {
      banner('arrived'); $('#nvIcon').textContent = '⚑'; $('#nvDist').textContent = 'Arrived'; $('#nvText').textContent = `You have arrived at ${destName}`; $('#nvThen').textContent = '';
      if (!arrivedSaid) { arrivedSaid = true; say('You have arrived at your destination.'); }
    } else if (off) {
      banner('off'); $('#nvIcon').textContent = '⚠'; $('#nvDist').textContent = 'Off route'; $('#nvText').textContent = `${Math.round(s.devM)} m from the planned route`; $('#nvThen').textContent = '';
      if (!wasOff) { say('You are off route.'); if (navigator.vibrate) navigator.vibrate([300, 100, 300]); }
    } else {
      banner('route');
      const i = nextStep(s.last.along);
      if (i >= 0) {
        const st = steps[i], d = Math.max(0, st.along - s.last.along);
        if (i !== curIdx) { curIdx = i; stage = 0; }
        $('#nvIcon').textContent = stepIcon(st); $('#nvDist').textContent = fmtDist(d); $('#nvText').textContent = stepText(st);
        const nx = steps.slice(i + 1).find(useful);
        $('#nvThen').textContent = nx && nx.along - st.along < 400 && st.mtype !== 'arrive' ? `Then ${stepIcon(nx)} ${stepText(nx)}` : '';
        const far = (s.speedKmh || 0) > 70 ? 900 : (s.speedKmh || 0) > 40 ? 500 : 250;
        if (!started) { started = true; say(`Starting trip. In ${spokenDist(d)}, ${lower(stepText(st))}.`); stage = d <= far ? 1 : 0; }
        else if (d <= 100 && stage < 2) { stage = 2; say(`${stepText(st)}.`); }
        else if (d <= far && stage < 1) { stage = 1; say(`In ${spokenDist(d)}, ${lower(stepText(st))}.`); }
      }
    }
    wasOff = off;
    if (Number.isFinite(s.remainingKm)) $('#nvKm').textContent = s.remainingKm.toFixed(1);
    if (s.etaMin != null) {
      $('#nvEta').textContent = fmtMin(s.etaMin);
      $('#nvArr').textContent = new Date(Date.now() + s.etaMin * 60000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    }
    $('#nvProg').style.width = Math.max(0, Math.min(100, s.progressPct || 0)) + '%';
    $('#nvSub').textContent = sim ? 'Simulation' : `GPS ±${Math.round(s.acc || 0)} m`;
  }

  el.addEventListener('click', e => {
    const id = e.target.closest('button')?.id;
    if (id === 'nvRecenter') setFollow(true);
    if (id === 'nvMute') { muted = !muted; saveMuted(muted); showMute(); if (muted && synth) synth.cancel(); }
    if (id === 'nvCompass') { headingUp = !headingUp; follow = true; $('#nvRecenter').style.display = 'none'; disp.has = false; if (!(lastState && lastState.last)) map.easeTo({ bearing: 0, pitch: 0 }); }
    if (id === 'nvExit') { if (lastState && lastState.remainingKm > 0.3 && !confirm('End this trip now?')) return; onExit(); }
  });
  setTimeout(() => map.resize(), 60);

  return {
    update,
    close() { cancelAnimationFrame(raf); try { if (synth) synth.cancel(); } catch { } try { map.remove(); } catch { } el.remove(); }
  };
}