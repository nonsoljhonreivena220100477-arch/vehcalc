// Full-screen, Google-Maps-style trip view: MapLibre GL map (rotates with your heading, 3D tilt), planned route drawn,
// turn-by-turn banner, ETA panel, voice prompts. Pure UI: the GPS logic stays in livetrack.js.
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

/* ---------- The navigation screen ---------- */
const lineGeo = coords => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: coords } });
const circleBtn = 'width:46px;height:46px;border-radius:50%;background:#fff;color:#222;border:0;box-shadow:0 2px 8px rgba(0,0,0,.35);font-size:20px;cursor:pointer;display:flex;align-items:center;justify-content:center';

// opts: { route, sim, destName, onExit }. Returns { update(trackerState, pathLatLng), close() }.
export async function openNavigator({ route, sim = false, destName = 'Destination', onExit = () => { } }) {
  const ml = await loadMapLibre();
  const steps = prepareSteps(route);
  const el = document.createElement('div');
  el.style.cssText = 'position:fixed;inset:0;z-index:9999;background:#111;display:flex;flex-direction:column;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif';
  el.innerHTML = `
    <div style="position:relative;flex:1;min-height:0">
      <div id="nvMap" style="position:absolute;inset:0"></div>
      <div id="nvBanner" style="position:absolute;left:10px;right:10px;top:calc(10px + env(safe-area-inset-top,0px));background:#0b5f55;color:#fff;border-radius:14px;padding:10px 14px;box-shadow:0 4px 14px rgba(0,0,0,.4);display:flex;gap:14px;align-items:center;z-index:5">
        <div id="nvIcon" style="font-size:44px;line-height:1;width:50px;text-align:center">↑</div>
        <div style="min-width:0;flex:1"><div id="nvDist" style="font-size:28px;font-weight:700;line-height:1.1">Starting…</div>
          <div id="nvText" style="font-size:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">Heading to ${destName.replace(/[<&]/g, '')}</div>
          <div id="nvThen" style="font-size:13px;opacity:.85"></div></div></div>
      <div style="position:absolute;right:12px;top:calc(120px + env(safe-area-inset-top,0px));display:flex;flex-direction:column;gap:10px;z-index:5">
        <button id="nvCompass" aria-label="Toggle north-up / heading-up" style="${circleBtn}"><span id="nvNeedle" style="display:inline-block;color:#d93025;transition:transform .2s">▲</span></button>
        <button id="nvMute" aria-label="Voice on/off" style="${circleBtn}">🔊</button></div>
      <button id="nvRecenter" style="display:none;position:absolute;right:12px;bottom:14px;z-index:5;background:#fff;color:#1a73e8;border:0;border-radius:24px;padding:11px 18px;font-weight:600;box-shadow:0 2px 8px rgba(0,0,0,.35);cursor:pointer">⌖ Recenter</button>
      <div id="nvSpeed" style="position:absolute;left:12px;bottom:14px;z-index:5;width:64px;height:64px;border-radius:50%;background:#fff;color:#111;box-shadow:0 2px 8px rgba(0,0,0,.35);display:flex;flex-direction:column;align-items:center;justify-content:center;line-height:1"><b id="nvSpeedV" style="font-size:24px">0</b><small style="font-size:10px;color:#666">km/h</small></div>
    </div>
    <div style="background:#fff;color:#111;padding:10px 16px calc(10px + env(safe-area-inset-bottom,0px));box-shadow:0 -3px 12px rgba(0,0,0,.3);display:flex;align-items:center;justify-content:space-between;gap:12px">
      <div style="min-width:0"><div id="nvEta" style="font-size:24px;font-weight:700;color:#188038">— min</div>
        <div id="nvSub" style="font-size:14px;color:#555">Acquiring GPS signal…</div></div>
      <button id="nvExit" style="background:#d93025;color:#fff;border:0;border-radius:24px;padding:12px 26px;font-size:16px;font-weight:700;cursor:pointer">Exit</button>
    </div>`;
  document.body.appendChild(el);
  const $ = s => el.querySelector(s);

  let map;
  try {
    const b0 = route.geometry[0];
    map = new ml.Map({
      container: $('#nvMap'), center: [b0[1], b0[0]], zoom: 12, maxPitch: 70, attributionControl: false,
      style: { version: 8, sources: { osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, maxzoom: 19, attribution: '© OpenStreetMap contributors' } }, layers: [{ id: 'osm', type: 'raster', source: 'osm' }] }
    });
  } catch { el.remove(); throw new Error('This device cannot draw the navigation map (WebGL is not available).'); }
  map.addControl(new ml.AttributionControl({ compact: true }), 'bottom-right');

  const coords = route.geometry.map(([la, ln]) => [ln, la]);
  let ready = false, follow = true, headingUp = true, userZoom = null, first = true, lastHdg = null, lastState = null;
  let muted = readMuted(), curIdx = -2, stage = 0, wasOff = false, started = false, arrivedSaid = false;
  const synth = window.speechSynthesis;
  const say = t => { if (muted || !synth) return; try { synth.cancel(); const u = new SpeechSynthesisUtterance(t); u.lang = 'en-US'; synth.speak(u); } catch { /* optional */ } };
  $('#nvMute').textContent = muted ? '🔇' : '🔊';

  const vehicleEl = document.createElement('div');
  vehicleEl.innerHTML = '<svg viewBox="0 0 44 44" width="48" height="48"><circle cx="22" cy="22" r="20" fill="#1a73e8" fill-opacity=".22"/><path d="M22 5 L33 36 L22 29 L11 36 Z" fill="#1a73e8" stroke="#fff" stroke-width="2.5" stroke-linejoin="round"/></svg>';
  const vehicle = new ml.Marker({ element: vehicleEl, rotationAlignment: 'map', pitchAlignment: 'map' });
  let vehicleOn = false;

  map.on('load', () => {
    const w = (a, b, c, d) => ['interpolate', ['linear'], ['zoom'], 8, a, 12, b, 16, c, 19, d];
    map.addSource('plan', { type: 'geojson', data: lineGeo(coords) });
    map.addLayer({ id: 'plan-casing', type: 'line', source: 'plan', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': w(6, 11, 20, 34) } });
    map.addLayer({ id: 'plan-line', type: 'line', source: 'plan', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#4285f4', 'line-width': w(3, 6, 12, 22) } });
    map.addSource('done', { type: 'geojson', data: lineGeo([]) });
    map.addLayer({ id: 'done-line', type: 'line', source: 'done', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#8d99a6', 'line-width': w(2, 4, 8, 14), 'line-opacity': 0.95 } });
    new ml.Marker({ color: '#188038' }).setLngLat(coords[0]).addTo(map);
    new ml.Marker({ color: '#d93025' }).setLngLat(coords[coords.length - 1]).addTo(map);
    const bb = coords.reduce((b, c) => b.extend(c), new ml.LngLatBounds(coords[0], coords[0]));
    map.fitBounds(bb, { padding: 60, duration: 0 });
    ready = true;
    if (lastState) update(lastState, lastPath);
  });

  const setFollow = on => {
    follow = on; $('#nvRecenter').style.display = on ? 'none' : 'block';
    if (on && lastState) camera(lastState, true);
  };
  const user = e => e && e.originalEvent;
  map.on('dragstart', e => { if (user(e)) setFollow(false); });
  map.on('rotatestart', e => { if (user(e)) setFollow(false); });
  map.on('pitchstart', e => { if (user(e)) setFollow(false); });
  map.on('zoomend', e => { if (user(e)) userZoom = map.getZoom(); });
  map.on('rotate', () => { $('#nvNeedle').style.transform = `rotate(${-map.getBearing()}deg)`; });

  function camera(s, jump = false) {
    const speed = s.speedKmh || 0, auto = speed > 100 ? 15.5 : speed > 70 ? 16 : 17, zoom = userZoom ?? auto, ll = [s.last.lng, s.last.lat];
    if (speed > 3 && s.heading != null) lastHdg = s.heading;
    const dur = jump || first ? 0 : 900;
    if (headingUp) {
      map.easeTo({ center: ll, bearing: lastHdg ?? map.getBearing(), pitch: 55, zoom, offset: [0, Math.round($('#nvMap').clientHeight * 0.22)], duration: dur, easing: t => t });
    } else map.easeTo({ center: ll, bearing: 0, pitch: 0, zoom, offset: [0, 0], duration: dur, easing: t => t });
  }

  const nextStep = along => { for (let i = 0; i < steps.length; i++) if (useful(steps[i]) && (steps[i].along > along + 8 || steps[i].mtype === 'arrive')) return i; return -1; };
  const banner = bg => { $('#nvBanner').style.background = bg; };
  let lastPath = [];

  function update(s, path = []) {
    lastState = s; lastPath = path;
    if (s.error) { $('#nvSub').textContent = s.error; return; }
    if (!ready || !s.last) return;
    const ll = [s.last.lng, s.last.lat];
    if ((s.speedKmh || 0) > 3 && s.heading != null) lastHdg = s.heading;
    vehicle.setLngLat(ll).setRotation(lastHdg ?? s.heading ?? 0); if (!vehicleOn) { vehicle.addTo(map); vehicleOn = true; }
    map.getSource('done').setData(lineGeo(path.map(([la, ln]) => [ln, la])));
    if (follow) camera(s);
    first = false;
    $('#nvSpeedV').textContent = Math.round(s.speedKmh || 0);

    const off = s.offRoute, arrived = s.remainingKm < 0.05 && s.progressPct > 90;
    if (arrived) {
      banner('#188038'); $('#nvIcon').textContent = '⚑'; $('#nvDist').textContent = 'Arrived'; $('#nvText').textContent = `You have arrived at ${destName}`; $('#nvThen').textContent = '';
      if (!arrivedSaid) { arrivedSaid = true; say('You have arrived at your destination.'); }
    } else if (off) {
      banner('#b3261e'); $('#nvIcon').textContent = '⚠'; $('#nvDist').textContent = 'Off route'; $('#nvText').textContent = `${Math.round(s.devM)} m from the planned route`; $('#nvThen').textContent = '';
      if (!wasOff) { say('You are off route.'); if (navigator.vibrate) navigator.vibrate([300, 100, 300]); }
    } else {
      banner('#0b5f55');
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
    if (s.etaMin != null) {
      $('#nvEta').textContent = fmtMin(s.etaMin);
      $('#nvSub').textContent = `${s.remainingKm.toFixed(1)} km · ${new Date(Date.now() + s.etaMin * 60000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}${sim ? ' · simulation' : ` · GPS ±${Math.round(s.acc || 0)} m`}`;
    }
  }

  el.addEventListener('click', e => {
    const id = e.target.closest('button')?.id;
    if (id === 'nvRecenter') setFollow(true);
    if (id === 'nvMute') { muted = !muted; saveMuted(muted); $('#nvMute').textContent = muted ? '🔇' : '🔊'; if (muted && synth) synth.cancel(); }
    if (id === 'nvCompass') { headingUp = !headingUp; follow = true; $('#nvRecenter').style.display = 'none'; if (lastState && lastState.last) camera(lastState, true); else map.easeTo({ bearing: 0, pitch: 0 }); }
    if (id === 'nvExit') { if (lastState && lastState.remainingKm > 0.3 && !confirm('End this trip now?')) return; onExit(); }
  });
  setTimeout(() => map.resize(), 60);

  return {
    update,
    close() { try { if (synth) synth.cancel(); } catch { } try { map.remove(); } catch { } el.remove(); }
  };
}