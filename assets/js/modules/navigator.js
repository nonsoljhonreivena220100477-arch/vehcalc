// Full-screen trip view: MapLibre GL map (rotates with your heading, 3D tilt), planned route drawn,
// turn-by-turn card, floating trip sheet, voice prompts. Pure UI: the GPS logic stays in livetrack.js.
// Look: violet palette, frosted floating panels, desaturated map so the route is the loudest thing on screen.
// Layout: tablet/desktop landscape = left stack (turn, next turn, arrival) + speedometer + side tools;
//         phones = compact top banner, speedometer + recenter row, bottom arrival card.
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
.nv{--ink:#1e0a3c;--deep:#2e1065;--violet:#7c3aed;--lav:#c4b5fd;--soft:#f3efff;--muted:#6b5b8f;--rose:#e11d48;--glass:rgba(255,255,255,.93);
  position:fixed;inset:0;z-index:9999;background:var(--deep);color:var(--ink);-webkit-font-smoothing:antialiased;
  font-family:"Poppins",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.nv *{box-sizing:border-box}
.nv button{font-family:inherit}
.nv button:focus-visible{outline:3px solid var(--lav);outline-offset:2px}
.nv-map{position:absolute;inset:0}
.nv-haze{position:absolute;inset:0 0 auto 0;height:34%;z-index:2;pointer-events:none;background:linear-gradient(to bottom,rgba(46,16,101,.5),rgba(46,16,101,0))}

/* One grid holds every panel. Phones: banner on top, tools on the right, speedometer + recenter, arrival card at the bottom. */
.nv-ui{position:absolute;inset:0;z-index:5;display:grid;pointer-events:none;
  --lw:clamp(350px,32vw,440px);
  padding:calc(10px + env(safe-area-inset-top,0px)) 10px calc(10px + env(safe-area-inset-bottom,0px));
  grid-template-columns:minmax(0,1fr) auto;grid-template-rows:auto auto 1fr auto auto;
  grid-template-areas:"turn turn" "then tools" ". tools" "gauge recenter" "arrive arrive";column-gap:10px}
.nv-ui>*{pointer-events:auto}
.nv-glass,.nv-then,.nv-arrive,.nv-pill,.nv-destcard{background:var(--glass);-webkit-backdrop-filter:blur(16px);backdrop-filter:blur(16px);box-shadow:0 8px 28px rgba(46,16,101,.28);color:var(--deep)}

/* Turn banner */
.nv-turn{grid-area:turn;display:flex;gap:14px;align-items:center;margin-bottom:8px;padding:12px 16px 12px 12px;border-radius:26px;color:#fff;
  background:linear-gradient(135deg,#3b0f8c 0%,#6d28d9 100%);box-shadow:0 14px 34px rgba(46,16,101,.45);transition:background .3s}
.nv-turn[data-mode=off]{background:linear-gradient(135deg,#9f1239 0%,#e11d48 100%)}
.nv-turn[data-mode=arrived]{background:linear-gradient(135deg,#047857 0%,#10b981 100%)}
.nv-ticon{flex:none;width:66px;height:66px;border-radius:20px;background:rgba(255,255,255,.16);display:grid;place-items:center;font-size:38px;line-height:1;font-weight:700}
.nv-tbody{min-width:0;flex:1}
.nv-tdist{font-size:30px;font-weight:700;line-height:1.05;letter-spacing:-.02em}
.nv-ttext{margin-top:3px;font-size:15px;opacity:.95;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.nv-troad{margin-top:2px;font-size:12.5px;font-weight:500;color:#ddd6fe;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.nv-troad:empty{display:none}

/* Next turn */
.nv-then{grid-area:then;justify-self:start;max-width:100%;display:flex;align-items:center;gap:12px;margin-bottom:8px;padding:9px 18px 9px 9px;border-radius:22px}
.nv-then[hidden]{display:none}
.nv-then .ti{flex:none;width:42px;height:42px;border-radius:14px;background:var(--soft);color:var(--violet);display:grid;place-items:center;font-size:25px;font-weight:700;line-height:1}
.nv-then .tb{min-width:0}
.nv-then b{display:block;font-size:15px;font-weight:700;line-height:1.15;color:var(--deep);white-space:nowrap}
.nv-then span{display:block;font-size:12.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

/* Clock + battery (wide screens only) */
.nv-clock{grid-area:clock;display:none;justify-self:end;gap:10px;align-items:center}
.nv-pill{display:flex;align-items:center;gap:8px;padding:9px 16px;border-radius:999px;font-size:15px;font-weight:600;white-space:nowrap}
.nv-pill[hidden]{display:none}
.nv-pill svg{color:var(--violet)}

/* Side tools */
.nv-tools{grid-area:tools;align-self:start;display:flex;flex-direction:column;gap:10px}
.nv-btn{width:48px;height:48px;border-radius:16px;border:0;cursor:pointer;display:grid;place-items:center;color:var(--deep);
  background:rgba(255,255,255,.88);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);box-shadow:0 6px 18px rgba(46,16,101,.3);transition:transform .12s}
.nv-btn:active{transform:scale(.95)}
#nvNeedle{display:inline-grid;transition:transform .2s}

/* Speedometer */
.nv-gauge{grid-area:gauge;align-self:end;justify-self:start;width:112px;margin-bottom:10px;filter:drop-shadow(0 8px 18px rgba(46,16,101,.45))}
.nv-gauge svg{display:block;width:100%;height:auto;overflow:visible}
.nv-g-face{fill:var(--ink)}
.nv-g-track{fill:none;stroke:rgba(196,181,253,.22);stroke-width:12;stroke-linecap:round}
.nv-g-val{fill:none;stroke:url(#nvGaugeGrad);stroke-width:12;stroke-linecap:round;transition:stroke-dasharray .4s ease,opacity .2s}
.nv-g-tick{stroke:rgba(196,181,253,.55);stroke-width:2;stroke-linecap:round}
.nv-g-num{fill:#fff;font-size:54px;font-weight:700;letter-spacing:-.02em;text-anchor:middle}
.nv-g-unit{fill:var(--lav);font-size:15px;text-anchor:middle}

.nv-recenter{grid-area:recenter;align-self:end;justify-self:end;margin-bottom:10px;display:none;border:0;cursor:pointer;padding:13px 20px;border-radius:999px;
  background:var(--violet);color:#fff;font-size:14px;font-weight:600;box-shadow:0 8px 22px rgba(109,40,217,.55)}

/* Destination card (wide screens only) */
.nv-destcard{grid-area:dest;display:none;align-self:end;justify-self:end;align-items:center;gap:12px;max-width:300px;padding:10px 18px 10px 10px;border-radius:22px}
.nv-destcard .pin{flex:none;width:42px;height:42px;border-radius:14px;background:var(--soft);color:var(--violet);display:grid;place-items:center}
.nv-destcard .tx{min-width:0}
.nv-destcard b{display:block;font-size:15px;font-weight:700;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.nv-destcard span{font-size:12px;color:var(--muted)}

/* Arrival card */
.nv-arrive{grid-area:arrive;padding:14px 14px 10px 18px;border-radius:28px}
.nv-ar-main{display:flex;align-items:center;gap:12px}
.nv-ar-time{min-width:0}
.nv-ar-time span{display:flex;align-items:center;gap:5px;font-size:12px;color:var(--muted)}
.nv-ar-time span svg{color:var(--violet)}
.nv-ar-time b{display:block;font-size:24px;font-weight:700;line-height:1.1;color:var(--deep);white-space:nowrap;letter-spacing:-.01em}
.nv-ar-stats{flex:1;min-width:0;display:flex;justify-content:flex-end;gap:18px;text-align:right}
.nv-ar-stats b{display:block;font-size:20px;font-weight:700;line-height:1.1;color:var(--violet);white-space:nowrap;letter-spacing:-.01em}
.nv-ar-stats span{font-size:12px;color:var(--muted)}
.nv-exit{flex:none;width:54px;height:54px;border-radius:19px;border:0;cursor:pointer;display:grid;place-items:center;background:var(--rose);color:#fff;box-shadow:0 8px 20px rgba(225,29,72,.4)}
.nv-exit:active{transform:scale(.95)}
.nv-track{position:relative;margin-top:14px;height:6px;border-radius:99px;background:var(--soft)}
.nv-track i{display:block;height:100%;width:0;border-radius:inherit;background:linear-gradient(90deg,#a78bfa,#7c3aed);transition:width .6s ease}
.nv-carpin{position:absolute;top:50%;left:0;width:26px;height:26px;border-radius:50%;background:#fff;border:2px solid var(--violet);color:var(--violet);
  display:grid;place-items:center;transform:translate(-50%,-50%);box-shadow:0 2px 8px rgba(46,16,101,.35);transition:left .6s ease}
.nv-foot{margin-top:12px;display:flex;justify-content:space-between;align-items:baseline;gap:10px;font-size:12px;color:var(--muted)}
.nv-attr{font-size:10px;opacity:.75;white-space:nowrap}

/* Map markers */
.nv-car{width:60px;height:60px;position:relative}
.nv-car .pulse{position:absolute;inset:8px;border-radius:50%;background:rgba(124,58,237,.3);animation:nvPulse 2.2s ease-out infinite}
.nv-car svg{position:absolute;inset:0;filter:drop-shadow(0 3px 5px rgba(46,16,101,.5))}
.nv-start{width:20px;height:20px;border-radius:50%;background:#fff;border:5px solid var(--violet);box-shadow:0 2px 8px rgba(46,16,101,.45)}
.nv-dest{display:flex;flex-direction:column;align-items:center;gap:3px}
.nv-dest .lbl{max-width:190px;padding:5px 12px;border-radius:999px;background:#fff;color:#2e1065;font-size:12.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-shadow:0 4px 12px rgba(46,16,101,.35)}
.nv-dest svg{display:block;filter:drop-shadow(0 4px 5px rgba(46,16,101,.45))}
@keyframes nvPulse{0%{transform:scale(.7);opacity:.9}100%{transform:scale(1.55);opacity:0}}

/* Small phones */
@media (max-width:430px){
  .nv-ar-time b{font-size:21px}.nv-ar-stats{gap:12px}.nv-ar-stats b{font-size:17px}.nv-exit{width:48px;height:48px;border-radius:16px}.nv-ar-main{gap:8px}
}
/* Landscape phones: not much height, so keep it lean */
@media (max-height:520px){
  .nv-then{display:none}.nv-gauge{width:84px}.nv-ticon{width:52px;height:52px;font-size:30px}.nv-tdist{font-size:24px}
}

/* Tablet / desktop landscape: left stack, big speedometer, clock, destination card */
@media (min-width:820px) and (min-height:560px){
  .nv-ui{padding:calc(16px + env(safe-area-inset-top,0px)) 16px calc(16px + env(safe-area-inset-bottom,0px));column-gap:16px;
    grid-template-columns:var(--lw) minmax(0,1fr) auto;grid-template-rows:auto auto auto 1fr auto;
    grid-template-areas:"turn . clock" "then . tools" "arrive . tools" ". . ." "gauge recenter dest"}
  .nv-turn{margin-bottom:12px;padding:16px 20px 16px 16px;border-radius:30px;gap:18px}
  .nv-ticon{width:84px;height:84px;border-radius:26px;font-size:50px}
  .nv-tdist{font-size:42px}.nv-ttext{margin-top:4px;font-size:19px}.nv-troad{margin-top:3px;font-size:14px}
  .nv-then{justify-self:stretch;margin-bottom:12px;padding:11px 20px 11px 11px;border-radius:24px}
  .nv-then .ti{width:48px;height:48px}.nv-then b{font-size:17px}.nv-then span{font-size:13.5px}
  .nv-arrive{padding:16px 16px 12px 22px;border-radius:30px}
  .nv-clock,.nv-destcard{display:flex}
  .nv-btn{width:54px;height:54px;border-radius:18px}
  .nv-gauge{width:200px;margin-bottom:0}
  .nv-recenter{justify-self:center;margin-bottom:6px}
}
@media (prefers-reduced-motion:reduce){.nv-car .pulse{animation:none}.nv-track i,.nv-carpin,.nv-g-val,.nv-turn,#nvNeedle,.nv-btn{transition:none}}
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
const ICON_OVERVIEW = svg('<path d="M4 9V4h5"/><path d="M20 9V4h-5"/><path d="M4 15v5h5"/><path d="M20 15v5h-5"/>');
const ICON_FLAG = svg('<path d="M5 21V4"/><path d="M5 4h12l-2 4 2 4H5"/>', 14);
const ICON_CAR = svg('<path d="M5 17v-4l2-5h10l2 5v4"/><path d="M5 13h14"/><circle cx="8" cy="17" r="1.4"/><circle cx="16" cy="17" r="1.4"/>', 16);
const ICON_PIN = svg('<path d="M12 21s7-6.2 7-11.5A7 7 0 0 0 5 9.5C5 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>', 22);
const ICON_BATT = svg('<rect x="2" y="7" width="18" height="10" rx="2.5"/><path d="M22 11v2"/>', 18);
const CAR_SVG = '<span class="pulse"></span><svg viewBox="0 0 60 60" aria-hidden="true"><path d="M30 9 43 47 30 39 17 47z" fill="#7c3aed" stroke="#fff" stroke-width="3.5" stroke-linejoin="round"/></svg>';
const PIN_SVG = '<svg viewBox="0 0 36 46" width="36" height="46" aria-hidden="true"><path d="M18 2C9.2 2 2 9 2 17.6 2 29 18 44 18 44s16-15 16-26.4C34 9 26.8 2 18 2z" fill="#4c1d95" stroke="#fff" stroke-width="3"/><circle cx="18" cy="17.5" r="6" fill="#fff"/></svg>';

/* Speedometer: a 240-degree arc, 0-140 km/h, drawn once; only the dash length and the number change afterwards */
const G = { cx: 100, cy: 100, r: 78, a0: 150, a1: 390, max: 140 };
const gpt = (r, a) => { const t = a * Math.PI / 180; return [(G.cx + r * Math.cos(t)).toFixed(2), (G.cy + r * Math.sin(t)).toFixed(2)]; };
const GAUGE_ARC = (() => { const [x1, y1] = gpt(G.r, G.a0), [x2, y2] = gpt(G.r, G.a1); return `M${x1} ${y1}A${G.r} ${G.r} 0 1 1 ${x2} ${y2}`; })();
const GAUGE_TICKS = Array.from({ length: 8 }, (_, i) => {
  const a = G.a0 + (G.a1 - G.a0) * i / 7, [x1, y1] = gpt(G.r - 15, a), [x2, y2] = gpt(G.r - 21, a);
  return `<line class="nv-g-tick" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`;
}).join('');
const GAUGE_SVG = `<svg viewBox="0 0 200 200" aria-hidden="true">
  <defs><linearGradient id="nvGaugeGrad" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#c4b5fd"/><stop offset="1" stop-color="#7c3aed"/></linearGradient></defs>
  <circle class="nv-g-face" cx="100" cy="100" r="96"/>
  <path class="nv-g-track" d="${GAUGE_ARC}"/>
  <path id="nvGaugeVal" class="nv-g-val" d="${GAUGE_ARC}" pathLength="100" stroke-dasharray="0 100" style="opacity:0"/>
  ${GAUGE_TICKS}
  <text id="nvSpeedV" class="nv-g-num" x="100" y="112">0</text>
  <text class="nv-g-unit" x="100" y="136">km/h</text></svg>`;

/* Chevrons that run along the planned route (drawn to a canvas, so no sprite or font files are needed) */
function chevronImage() {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const g = c.getContext('2d'); g.lineCap = 'round'; g.lineJoin = 'round'; g.strokeStyle = '#fff'; g.lineWidth = 9;
  g.beginPath(); g.moveTo(25, 17); g.lineTo(43, 32); g.lineTo(25, 47); g.stroke();
  return g.getImageData(0, 0, 64, 64);
}

/* ---------- The navigation screen ---------- */
const lineGeo = coords => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: coords } });
const fmtClock = () => new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

// opts: { route, sim, destName, onExit }. Returns { update(trackerState, pathLatLng), close() }.
export async function openNavigator({ route, sim = false, destName = 'Destination', onExit = () => { } }) {
  const ml = await loadMapLibre();
  injectStyles();
  const steps = prepareSteps(route);
  const el = document.createElement('div');
  el.className = 'nv';
  el.innerHTML = `
    <div id="nvMap" class="nv-map"></div>
    <div class="nv-haze"></div>
    <div class="nv-ui">
      <div id="nvBanner" class="nv-turn" data-mode="route">
        <div id="nvIcon" class="nv-ticon">↑</div>
        <div class="nv-tbody"><div id="nvDist" class="nv-tdist">Starting…</div>
          <div id="nvText" class="nv-ttext"></div>
          <div id="nvRoad" class="nv-troad"></div></div></div>
      <div id="nvThenCard" class="nv-then" hidden>
        <div id="nvThenIcon" class="ti">↑</div>
        <div class="tb"><b id="nvThenDist"></b><span id="nvThenText"></span></div></div>

      <div class="nv-clock">
        <div class="nv-pill"><b id="nvClock">${fmtClock()}</b></div>
        <div id="nvBattPill" class="nv-pill" hidden>${ICON_BATT}<span id="nvBatt"></span></div></div>

      <div class="nv-tools">
        <button id="nvCompass" class="nv-btn" aria-label="Switch between heading-up and north-up"><span id="nvNeedle">${ICON_NEEDLE}</span></button>
        <button id="nvMute" class="nv-btn" aria-label="Turn voice on or off"></button>
        <button id="nvOverview" class="nv-btn" aria-label="Show the whole route" title="Show the whole route">${ICON_OVERVIEW}</button></div>

      <div class="nv-gauge">${GAUGE_SVG}</div>
      <button id="nvRecenter" class="nv-recenter">Recenter</button>
      <div class="nv-destcard"><div class="pin">${ICON_PIN}</div><div class="tx"><b id="nvDestName"></b><span>Destination</span></div></div>

      <div class="nv-arrive">
        <div class="nv-ar-main">
          <div class="nv-ar-time"><span>${ICON_FLAG} Arrive at</span><b id="nvArr">—</b></div>
          <div class="nv-ar-stats">
            <div><b id="nvEta">—</b><span>to go</span></div>
            <div><b id="nvKm">—</b><span>km left</span></div></div>
          <button id="nvExit" class="nv-exit" aria-label="End trip" title="End trip">${ICON_CLOSE}</button></div>
        <div class="nv-track"><i id="nvProg"></i><span id="nvCarPin" class="nv-carpin">${ICON_CAR}</span></div>
        <div class="nv-foot"><span id="nvSub">Acquiring GPS signal…</span><span class="nv-attr">© OpenStreetMap contributors · MapLibre</span></div></div>
    </div>`;
  document.body.appendChild(el);
  const $ = s => el.querySelector(s);
  $('#nvText').textContent = `Heading to ${destName}`;
  $('#nvDestName').textContent = destName;

  const wide = window.matchMedia('(min-width:820px) and (min-height:560px)');
  let leftPad = 0;                                              // on wide screens the left stack covers the map, so the camera centres on what is left
  const calcPad = () => { leftPad = wide.matches ? Math.round($('#nvBanner').getBoundingClientRect().right) + 12 : 0; };
  const fitPad = () => wide.matches ? { top: 80, bottom: 140, left: leftPad + 30, right: 110 } : { top: 190, bottom: 210, left: 40, right: 40 };
  calcPad();
  window.addEventListener('resize', calcPad);

  const clockTimer = setInterval(() => { $('#nvClock').textContent = fmtClock(); }, 15000);
  let offBatt = () => { };
  try {
    const gb = navigator.getBattery && navigator.getBattery();
    if (gb) gb.then(b => {
      const show = () => { $('#nvBatt').textContent = Math.round(b.level * 100) + '%' + (b.charging ? ' ⚡' : ''); $('#nvBattPill').hidden = false; };
      show(); b.addEventListener('levelchange', show); b.addEventListener('chargingchange', show);
      offBatt = () => { b.removeEventListener('levelchange', show); b.removeEventListener('chargingchange', show); };
    }).catch(() => { });
  } catch { /* optional: not on every browser */ }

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
  } catch { clearInterval(clockTimer); window.removeEventListener('resize', calcPad); el.remove(); throw new Error('This device cannot draw the navigation map (WebGL is not available).'); }

  const coords = route.geometry.map(([la, ln]) => [ln, la]);
  let ready = false, follow = true, headingUp = true, userZoom = null, interacting = false, lastHdg = null, lastState = null, lastPath = [], bounds = null;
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
    map.addLayer({ id: 'plan-glow', type: 'line', source: 'plan', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#7c3aed', 'line-width': w(10, 20, 36, 60), 'line-blur': w(6, 12, 20, 30), 'line-opacity': 0.35 } });
    map.addLayer({ id: 'plan-casing', type: 'line', source: 'plan', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': w(6, 11, 20, 34) } });
    map.addLayer({ id: 'plan-line', type: 'line', source: 'plan', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#7c3aed', 'line-width': w(3, 6, 12, 22) } });
    map.addSource('done', { type: 'geojson', data: lineGeo([]) });
    map.addLayer({ id: 'done-line', type: 'line', source: 'done', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#d8ccff', 'line-width': w(2, 4, 8, 14), 'line-opacity': 0.95 } });
    try {                                                           // direction chevrons along the route (cosmetic: skipped if the browser refuses the image)
      map.addImage('nv-chev', chevronImage(), { pixelRatio: 2 });
      map.addLayer({ id: 'plan-arrows', type: 'symbol', source: 'plan', layout: { 'symbol-placement': 'line', 'symbol-spacing': w(50, 60, 70, 80), 'icon-image': 'nv-chev',
        'icon-size': ['interpolate', ['linear'], ['zoom'], 12, 0.3, 16, 0.5, 19, 0.8], 'icon-allow-overlap': true, 'icon-ignore-placement': true, 'icon-rotation-alignment': 'map', 'icon-pitch-alignment': 'map' } });
    } catch { /* optional */ }
    const startEl = document.createElement('div'); startEl.className = 'nv-start';
    const destEl = document.createElement('div'); destEl.className = 'nv-dest';
    const lbl = document.createElement('span'); lbl.className = 'lbl'; lbl.textContent = destName;
    destEl.appendChild(lbl); destEl.insertAdjacentHTML('beforeend', PIN_SVG);
    new ml.Marker({ element: startEl }).setLngLat(coords[0]).addTo(map);
    new ml.Marker({ element: destEl, anchor: 'bottom' }).setLngLat(coords[coords.length - 1]).addTo(map);
    bounds = coords.reduce((b, c) => b.extend(c), new ml.LngLatBounds(coords[0], coords[0]));
    calcPad();
    map.fitBounds(bounds, { padding: fitPad(), duration: 0 });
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
        padding: { top: headingUp ? Math.round(map.getContainer().clientHeight * 0.36) : 0, bottom: 0, left: leftPad, right: 0 } });   // top padding puts the car in the lower part of the screen; left padding keeps it clear of the side stack
    }
    disp.has = true;
  }
  raf = requestAnimationFrame(tick);

  const nextStep = along => { for (let i = 0; i < steps.length; i++) if (useful(steps[i]) && (steps[i].along > along + 8 || steps[i].mtype === 'arrive')) return i; return -1; };
  const banner = mode => { $('#nvBanner').dataset.mode = mode; };          // 'route' | 'off' | 'arrived'
  const setTurn = (icon, dist, text, road = '') => { $('#nvIcon').textContent = icon; $('#nvDist').textContent = dist; $('#nvText').textContent = text; $('#nvRoad').textContent = road; };

  function update(s, path = []) {
    if (s.error) { $('#nvSub').textContent = s.error; return; }     // keep the last good state (exit prompt, recenter and the map need it)
    lastState = s; lastPath = path;
    if (!ready || !s.last) return;
    setTarget(s);
    map.getSource('done').setData(lineGeo(path.map(([la, ln]) => [ln, la])));

    const kmh = Math.round(s.speedKmh || 0), gv = $('#nvGaugeVal');
    $('#nvSpeedV').textContent = kmh;
    gv.setAttribute('stroke-dasharray', `${(Math.min(1, kmh / G.max) * 100).toFixed(1)} 100`); gv.style.opacity = kmh > 0 ? 1 : 0;

    const off = s.offRoute, arrived = s.remainingKm < 0.05 && s.progressPct > 90, thenCard = $('#nvThenCard');
    if (arrived) {
      banner('arrived'); setTurn('⚑', 'Arrived', `You have arrived at ${destName}`); thenCard.hidden = true;
      if (!arrivedSaid) { arrivedSaid = true; say('You have arrived at your destination.'); }
    } else if (off) {
      banner('off'); setTurn('⚠', 'Off route', `${Math.round(s.devM)} m from the planned route`); thenCard.hidden = true;
      if (!wasOff) { say('You are off route.'); if (navigator.vibrate) navigator.vibrate([300, 100, 300]); }
    } else {
      banner('route');
      const i = nextStep(s.last.along);
      if (i >= 0) {
        const st = steps[i], d = Math.max(0, st.along - s.last.along);
        if (i !== curIdx) { curIdx = i; stage = 0; }
        const road = st.name || st.ref || '', full = stepText(st), tail = ' onto ' + road;
        setTurn(stepIcon(st), fmtDist(d), road && full.endsWith(tail) ? full.slice(0, -tail.length) : full, road);   // "Turn right" on one line, the road name under it
        const nx = steps.slice(i + 1).find(useful);
        if (nx && st.mtype !== 'arrive' && nx.along - st.along < 400) {
          thenCard.hidden = false;
          $('#nvThenIcon').textContent = stepIcon(nx); $('#nvThenDist').textContent = `Then in ${fmtDist(Math.max(0, nx.along - s.last.along))}`; $('#nvThenText').textContent = stepText(nx);
        } else thenCard.hidden = true;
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
    const pct = Math.max(0, Math.min(100, s.progressPct || 0));
    $('#nvProg').style.width = pct + '%'; $('#nvCarPin').style.left = pct + '%';
    $('#nvSub').textContent = sim ? 'Simulation' : `GPS ±${Math.round(s.acc || 0)} m`;
  }

  el.addEventListener('click', e => {
    const id = e.target.closest('button')?.id;
    if (id === 'nvRecenter') setFollow(true);
    if (id === 'nvMute') { muted = !muted; saveMuted(muted); showMute(); if (muted && synth) synth.cancel(); }
    if (id === 'nvCompass') { headingUp = !headingUp; follow = true; $('#nvRecenter').style.display = 'none'; disp.has = false; if (!(lastState && lastState.last)) map.easeTo({ bearing: 0, pitch: 0 }); }
    if (id === 'nvOverview' && bounds) { setFollow(false); calcPad(); map.fitBounds(bounds, { padding: fitPad(), bearing: 0, pitch: 0, duration: 700 }); }
    if (id === 'nvExit') { if (lastState && lastState.remainingKm > 0.3 && !confirm('End this trip now?')) return; onExit(); }
  });
  setTimeout(() => map.resize(), 60);

  return {
    update,
    close() {
      cancelAnimationFrame(raf); clearInterval(clockTimer); window.removeEventListener('resize', calcPad); offBatt();
      try { if (synth) synth.cancel(); } catch { } try { map.remove(); } catch { } el.remove();
    }
  };
}