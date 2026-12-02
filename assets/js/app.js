// UI layer only: renders views and wires events. All math lives in modules/calc.js.
import { computeTrip, compareRoutes, validateVehicle, validateTargetMargin, PACKAGES, round2 } from './modules/calc.js';
import { TOLLWAYS, stations, lookup, dedupeSegs, summarizeToll } from './modules/toll.js';
import { detectTolls, clearTollCache, stats as overpassStats } from './modules/tolldetect.js';
import { buildMatrix } from './modules/defaults.js';
import * as Store from './modules/storage.js';
import { getRoutes, geocode } from './modules/routing.js';
import { Tracker, matchTrack } from './modules/livetrack.js';
import { openNavigator, primeVoice } from './modules/navigator.js';

let state = Store.load();
let currentView = 'dashboard';
let map = null, chart = null;
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => state.settings.currency + Number(n || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const persist = () => { if (!Store.save(state)) toast('Could not save to browser storage.', true); };
function toast(msg, err = false) {
  const t = $('#toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 3500);
}
const badge = s => `<span class="badge ${s === 'PROFITABLE' ? 'b-ok' : s === 'LOW PROFIT' ? 'b-warn' : 'b-bad'}">${s}</span>`;

/* ---------- Fuel-linked fare matrix ----------
   The stored matrix = the BASE matrix scaled by today's fuel price (Settings).
   The base matrix is kept separately, so 55 -> 85 -> 55 returns to the exact original prices (no drift). */
const REFERENCE_FUEL = 95;   // fuel price (₱/L) the reference fare matrix was originally built at
function ensureFuelBase() {
  const f = state.fare;
  f.fuelSharePct ??= 50; f.fuelAdjust ??= 1;
  f.base ??= { matrix: structuredClone(f.matrix) };      // first time: the current matrix is the price at the reference fuel
  f.baseFuelPrice ??= REFERENCE_FUEL;
  // One-time repair: older versions wrongly assumed the stored matrix was built at 55, so changing
  // the Settings fuel price to 55 gave a multiplier of exactly 1 and the matrix never moved.
  if (!f.fuelBaseFixed) { if (+f.baseFuelPrice === 55) f.baseFuelPrice = REFERENCE_FUEL; f.fuelBaseFixed = true; }
}
function applyFuelToMatrix() {
  ensureFuelBase();
  const f = state.fare, price = +state.settings.fuelPrice;
  if (!+f.fuelAdjust || !(+f.baseFuelPrice > 0) || !(price > 0)) return 1;
  const k = Math.max(0, 1 + (+f.fuelSharePct / 100) * (price / +f.baseFuelPrice - 1));
  const r10 = v => Math.round(v * k / 10) * 10;           // nearest ₱10
  f.matrix = f.base.matrix.map(b => ({ ...b, dayTour: r10(b.dayTour), d2n1: r10(b.d2n1), d3n2: r10(b.d3n2), allOut: r10(b.allOut) }));
  return k;
}

applyFuelToMatrix(); persist();   // re-price the matrix to the current Settings fuel price on load

/* ---------- Navigation ---------- */
$('#nav').addEventListener('click', e => { const b = e.target.closest('button'); if (b) go(b.dataset.view); });
function go(view) {
  currentView = view;
  stopTrackSilently();
  document.querySelectorAll('#nav button').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  if (map) { map.remove(); map = null; }
  killCharts();
  ({ dashboard, planner, bookings, vehicles, fares, settings }[view])();
}

/* ---------- Dashboard ---------- */
const dash = { range: 'all', vehicle: '' };
let extraCharts = [];
function killCharts() { if (chart) { chart.destroy(); chart = null; } extraCharts.forEach(c => c.destroy()); extraCharts = []; }
const num = (v, d = 0) => (+v || 0).toLocaleString(undefined, { maximumFractionDigits: d });
const nz = v => +v || 0;
const EXP_LABELS = { fuel: 'Fuel', toll: 'Toll', driver: 'Driver', maintenance: 'Maintenance', parking: 'Parking', meals: 'Meals', other: 'Other' };
const EXP_COLORS = ['#c6a15b', '#8a6a2b', '#2f6f6a', '#5b8f8a', '#a8a08c', '#d9c28a', '#6f685b'];

/* Everything the dashboard shows for one saved trip, derived from what was saved. */
function tripMetrics(x) {
  const r = x.result || {}, i = x.input || {}, e = r.expenses || {};
  const km = nz(r.operationalKm), fuelCost = nz(e.fuel), price = nz(i.fuelPrice);
  let liters = price > 0 ? fuelCost / price : 0;                       // exactly what was priced at save time
  if (!liters) { const v = state.vehicles.find(v => v.id === i.vehicleId); if (v && +v.kmPerLiter > 0) liters = km / +v.kmPerLiter; }
  const mins = i.durationMin == null ? null : nz(i.durationMin) * (i.roundTrip ? 2 : 1) + nz(i.waitingHours) * 60;
  return { km, ckm: nz(r.chargeableKm), liters, fuelCost, toll: nz(e.toll), mins, rev: nz(r.customerRevenue), exp: nz(r.operatingExpenses),
    profit: nz(r.netProfit), margin: nz(r.marginPct), days: nz(r.tripDays) || 1, round: !!i.roundTrip };
}
function exportCsv(M) {
  const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['Date', 'Origin', 'Destination', 'Vehicle', 'Package', 'Distance km', 'Chargeable km', 'Trip hours', 'Fuel liters', 'Fuel cost', 'Toll', 'Quotation', 'Expenses', 'Net profit', 'Margin %', 'Status'];
  const rows = M.map(({ x, m }) => [new Date(x.createdAt).toISOString().slice(0, 10), x.input.origin, x.input.destination, x.vehicleName, PACKAGES[x.input.package]?.label || '',
    m.km, m.ckm, m.mins == null ? '' : round2(m.mins / 60), round2(m.liters), m.fuelCost, m.toll, m.rev, m.exp, m.profit, m.margin, x.result.status].map(q).join(','));
  const url = URL.createObjectURL(new Blob(['\ufeff' + [head.map(q).join(','), ...rows].join('\n')], { type: 'text/csv' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: `trip-analyses-${new Date().toISOString().slice(0, 10)}.csv` });
  document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
}

function dashboard() {
  killCharts();
  const cutoff = dash.range === 'all' ? 0 : Date.now() - nz(dash.range) * 864e5;
  const vehicles = [...new Map(state.trips.map(x => [x.input?.vehicleId, x.vehicleName])).entries()];
  if (dash.vehicle && !vehicles.some(([id]) => id === dash.vehicle)) dash.vehicle = '';
  const t = state.trips.filter(x => x.createdAt >= cutoff && (!dash.vehicle || x.input?.vehicleId === dash.vehicle));
  const M = t.map(x => ({ x, m: tripMetrics(x) }));
  const S = k => M.reduce((s, o) => s + o.m[k], 0);
  const n = M.length, km = S('km'), liters = S('liters'), rev = S('rev'), exp = S('exp'), profit = S('profit'), fuelCost = S('fuelCost');
  const timed = M.filter(o => o.m.mins != null), mins = timed.reduce((s, o) => s + o.m.mins, 0);
  const count = s => t.filter(x => x.result.status === s).length;
  const pct = (a, b) => (b > 0 ? Math.round(a / b * 100) : 0);
  const per = (a, b) => (b > 0 ? a / b : 0);
  const stat = (v, l, s = '') => `<div class="card stat"><div class="v">${v}</div><div class="l">${l}</div>${s ? `<div class="s">${s}</div>` : ''}</div>`;

  /* Per-vehicle and per-route roll-ups */
  const byVeh = {}, byRoute = {};
  M.forEach(({ x, m }) => {
    const v = byVeh[x.vehicleName] ??= { name: x.vehicleName, n: 0, km: 0, l: 0, fuel: 0, rev: 0, profit: 0 };
    v.n++; v.km += m.km; v.l += m.liters; v.fuel += m.fuelCost; v.rev += m.rev; v.profit += m.profit;
    const key = `${(x.input.origin || '').trim()} → ${(x.input.destination || '').trim()}`, r = byRoute[key.toLowerCase()] ??= { key, n: 0, km: 0, rev: 0, profit: 0 };
    r.n++; r.km += m.km; r.rev += m.rev; r.profit += m.profit;
  });
  const vehRows = Object.values(byVeh).sort((a, b) => b.profit - a.profit);
  const routeRows = Object.values(byRoute).sort((a, b) => b.n - a.n || b.profit - a.profit).slice(0, 6);
  const best = M.reduce((a, o) => (!a || o.m.profit > a.m.profit ? o : a), null), worst = M.reduce((a, o) => (!a || o.m.profit < a.m.profit ? o : a), null);
  const longest = M.reduce((a, o) => (!a || o.m.km > a.m.km ? o : a), null);
  const routeName = o => `${esc(o.x.input.origin)} → ${esc(o.x.input.destination)}`;
  const kv = (l, v) => `<div class="kv"><span>${l}</span><b>${v}</b></div>`;
  const bar = (label, c, cls) => `<div class="pbar ${cls}"><span>${label}</span><div class="track"><div class="fill" style="width:${pct(c, n)}%"></div></div><b>${c} <small>(${pct(c, n)}%)</small></b></div>`;
  const BKV = bkLoad().filter(b => (!cutoff || new Date(b.start).getTime() >= cutoff) && (!dash.vehicle || b.vehicleId === dash.vehicle)).map(b => ({ b, v: bkVariance(b) })).filter(o => o.v);
  const CP = BKV.filter(o => o.v.pExp !== null), sum = (a, f) => a.reduce((t, o) => t + f(o), 0);
  const over = Object.keys(EXP_LABELS).map(k => [k, sum(CP, o => nz(o.b.actual[k]) - nz(o.b.proj.expenses?.[k]))]).sort((a, c) => c[1] - a[1])[0];
  const dcol = (d, badWhenPositive) => `<b style="color:${d === 0 ? 'inherit' : (d > 0) === badWhenPositive ? '#b3402a' : '#2e8b57'}">${sg(d)}</b>`;
  const bkCard = `<div class="card"><h3>Projected vs actual <small>(bookings with actual costs)</small></h3>${BKV.length ? `
    ${CP.length ? `${kv('Trips compared', CP.length)}${kv('Expenses: estimate → actual', `${money(sum(CP, o => o.v.pExp))} → ${money(sum(CP, o => o.v.exp))} (${dcol(sum(CP, o => o.v.dExp), true)})`)}
    ${kv('Profit: estimate → actual', `${money(sum(CP, o => o.v.pProfit))} → ${money(sum(CP, o => o.v.profit))} (${dcol(sum(CP, o => o.v.dProfit), false)})`)}
    ${over && over[1] > 0 ? kv('Biggest cost overrun', `${EXP_LABELS[over[0]]} ${sg(over[1])}`) : ''}` : ''}
    <div class="table-wrap"><table><tr><th>Date</th><th>Trip</th><th>Est. expenses</th><th>Actual expenses</th><th>Diff</th><th>Est. profit</th><th>Actual profit</th><th>Diff</th></tr>
    ${BKV.slice().sort((a, c) => c.b.start.localeCompare(a.b.start)).slice(0, 15).map(({ b, v }) => `<tr><td>${dtShort(b.start)}</td><td>${esc([b.pickup, b.destination].filter(Boolean).join(' → ') || b.customer)}</td>
      <td>${v.pExp === null ? '—' : money(v.pExp)}</td><td>${money(v.exp)}</td><td>${v.dExp === null ? '—' : dcol(v.dExp, true)}</td><td>${v.pProfit === null ? '—' : money(v.pProfit)}</td><td>${money(v.profit)}</td><td>${v.dProfit === null ? '—' : dcol(v.dProfit, false)}</td></tr>`).join('')}</table></div>
    <p class="note">Estimates come from the analysis saved when the booking was made. Blank cost lines count as ${money(0)}.</p>` : '<div class="empty">After a trip, open its booking (Bookings page) and fill in <b>Actual trip costs</b> to compare with the estimate here.</div>'}</div>`;
  const rangeOpts = { all: 'All time', 30: 'Last 30 days', 90: 'Last 90 days', 365: 'Last 12 months' };

  $('#view').innerHTML = `
    <h2>Dashboard</h2>
    <p class="note">Saved analyses are stored in this browser only. Use Settings &amp; Backup to export them.</p>
    <div class="dash-bar">
      <label>Period<select id="dashRange">${Object.entries(rangeOpts).map(([k, l]) => `<option value="${k}" ${String(dash.range) === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label>Vehicle<select id="dashVeh"><option value="">All vehicles</option>${vehicles.map(([id, nm]) => `<option value="${esc(id)}" ${dash.vehicle === id ? 'selected' : ''}>${esc(nm)}</option>`).join('')}</select></label>
      <button class="btn sec" data-a="csv" ${n ? '' : 'disabled'}>Export CSV</button>
    </div>

    <div class="grid g4">
      ${stat(n, 'Saved trip analyses', n ? `${pct(count('PROFITABLE'), n)}% profitable` : '')}
      ${stat(num(km, 1) + ' km', 'Total distance', n ? `${num(S('ckm'), 1)} km chargeable · ${num(per(km, n), 1)} km avg / trip` : '')}
      ${stat(money(rev), 'Projected revenue', n ? `${money(per(rev, n))} avg quotation` : '')}
      ${stat(money(profit), 'Projected net profit', n ? `${rev > 0 ? round2(profit / rev * 100) : 0}% overall margin` : '')}
    </div>
    <div class="grid g4">
      ${stat(num(liters, 1) + ' L', 'Fuel consumed', liters ? `${num(per(km, liters), 1)} km/L actual · ${num(per(liters, n), 1)} L avg / trip` : '')}
      ${stat(money(fuelCost), 'Fuel cost', exp > 0 ? `${pct(fuelCost, exp)}% of expenses · ${money(per(fuelCost, km))} per km` : '')}
      ${stat(mins ? hm(mins) : '—', 'Total trip time', timed.length ? `${hm(per(mins, timed.length))} avg / trip · ${num(mins / 60 / 24, 1)} days on the road` : 'Needs routes with travel time')}
      ${stat(money(per(rev, km)), 'Revenue per km', km ? `${money(per(exp, km))} cost per km · ${money(per(profit, km))} profit per km` : '')}
    </div>

    <div class="grid g2">
      <div class="card"><h3>Revenue, expenses &amp; profit by month</h3>${n ? '<div class="chart-box"><canvas id="c2"></canvas></div>' : '<div class="empty">No saved analyses for this filter.</div>'}</div>
      <div class="card"><h3>Expense composition</h3>${n ? '<div class="chart-box"><canvas id="c1"></canvas></div>' : '<div class="empty">No saved analyses for this filter.</div>'}</div>
    </div>

    <div class="grid g2">
      <div class="card"><h3>Profitability status</h3>
        ${bar('Profitable', count('PROFITABLE'), 'ok')}${bar('Low profit', count('LOW PROFIT'), 'warn')}${bar('Unprofitable', count('UNPROFITABLE'), 'bad')}
        <p class="note" style="margin-top:10px">Share of the ${n} trip${n === 1 ? '' : 's'} in the selected period.</p></div>
      <div class="card"><h3>Highlights</h3>${n ? `
        ${kv('Most profitable trip', `${routeName(best)} · ${money(best.m.profit)}`)}
        ${kv('Lowest-profit trip', `${routeName(worst)} · ${money(worst.m.profit)}`)}
        ${kv('Longest trip', `${routeName(longest)} · ${num(longest.m.km, 1)} km`)}
        ${kv('Round trips', `${M.filter(o => o.m.round).length} of ${n}`)}
        ${kv('Toll paid (all trips)', money(S('toll')))}
        ${kv('Average margin per trip', round2(M.reduce((s, o) => s + o.m.margin, 0) / n) + '%')}` : '<div class="empty">Highlights appear after you save an analysis.</div>'}</div>
    </div>

    <div class="card"><h3>Vehicle performance</h3>${vehRows.length ? `<div class="table-wrap"><table>
      <tr><th>Vehicle</th><th>Trips</th><th>Distance</th><th>Fuel used</th><th>Avg km/L</th><th>Fuel cost</th><th>Revenue</th><th>Net profit</th><th>Margin</th></tr>
      ${vehRows.map(v => `<tr><td>${esc(v.name)}</td><td>${v.n}</td><td>${num(v.km, 1)} km</td><td>${num(v.l, 1)} L</td><td>${v.l ? num(v.km / v.l, 1) : '—'}</td>
        <td>${money(v.fuel)}</td><td>${money(v.rev)}</td><td>${money(v.profit)}</td><td>${v.rev > 0 ? round2(v.profit / v.rev * 100) + '%' : '—'}</td></tr>`).join('')}
      </table></div>` : '<div class="empty">No vehicle data yet.</div>'}</div>

    <div class="card"><h3>Most frequent routes</h3>${routeRows.length ? `<div class="table-wrap"><table>
      <tr><th>Route</th><th>Trips</th><th>Avg distance</th><th>Avg quotation</th><th>Avg profit</th></tr>
      ${routeRows.map(r => `<tr><td>${esc(r.key)}</td><td>${r.n}</td><td>${num(r.km / r.n, 1)} km</td><td>${money(r.rev / r.n)}</td><td>${money(r.profit / r.n)}</td></tr>`).join('')}
      </table></div>` : '<div class="empty">No routes yet.</div>'}</div>

    ${bkCard}
    ${calibCard()}

    <div class="card"><h3>Recent analyses</h3>${n ? `<div class="table-wrap"><table>
      <tr><th>Date</th><th>Trip</th><th>Package</th><th>Vehicle</th><th>Distance</th><th>Time</th><th>Fuel</th><th>Fuel cost</th><th>Toll</th><th>Quotation</th><th>Profit</th><th>Margin</th><th>Status</th><th></th></tr>
      ${M.slice().reverse().slice(0, 15).map(({ x, m }) => `<tr><td>${new Date(x.createdAt).toLocaleDateString()}</td>
        <td>${esc(x.input.origin)} → ${esc(x.input.destination)}</td><td>${esc(PACKAGES[x.input.package]?.label || '—')}</td><td>${esc(x.vehicleName)}</td>
        <td>${num(m.km, 1)} km</td><td>${m.mins == null ? '—' : hm(m.mins)}</td><td>${num(m.liters, 1)} L</td><td>${money(m.fuelCost)}</td><td>${m.toll ? money(m.toll) : '—'}</td>
        <td>${money(m.rev)}</td><td>${money(m.profit)}</td><td>${m.margin}%</td><td>${badge(x.result.status)}</td>
        <td><button class="btn sm sec" data-a="view" data-id="${x.id}">View</button>
            <button class="btn sm sec" data-a="dup" data-id="${x.id}">Duplicate</button>
            <button class="btn sm danger" data-a="del" data-id="${x.id}">Delete</button></td></tr>`).join('')}
      </table></div>` : '<div class="empty">Nothing saved yet. Open the Trip Planner to analyze a trip.</div>'}</div>`;

  if (n) {
    const css = getComputedStyle(document.documentElement), c = v => css.getPropertyValue(v).trim();
    Chart.defaults.color = c('--muted'); Chart.defaults.borderColor = c('--line'); Chart.defaults.font.family = '"Poppins",system-ui,sans-serif';
    const keys = Object.keys(EXP_LABELS), totals = keys.map(k => M.reduce((s, o) => s + nz(o.x.result.expenses?.[k]), 0));
    chart = new Chart($('#c1'), { type: 'doughnut',
      data: { labels: keys.map(k => EXP_LABELS[k]), datasets: [{ data: totals, backgroundColor: EXP_COLORS, borderColor: c('--surface'), borderWidth: 3 }] },
      options: { maintainAspectRatio: false, cutout: '62%', plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, usePointStyle: true } },
        tooltip: { callbacks: { label: i => ` ${i.label}: ${money(i.parsed)} (${pct(i.parsed, totals.reduce((a, b) => a + b, 0))}%)` } } } } });
    const months = {};
    M.forEach(({ x, m }) => { const d = new Date(x.createdAt), k = d.getFullYear() * 100 + d.getMonth(); const b = months[k] ??= { d, rev: 0, exp: 0, profit: 0 }; b.rev += m.rev; b.exp += m.exp; b.profit += m.profit; });
    const ms = Object.keys(months).sort().map(k => months[k]);
    extraCharts.push(new Chart($('#c2'), {
      data: { labels: ms.map(b => b.d.toLocaleDateString(undefined, { month: 'short', year: '2-digit' })),
        datasets: [
          { type: 'bar', label: 'Revenue', data: ms.map(b => b.rev), backgroundColor: '#c6a15b', borderRadius: 6 },
          { type: 'bar', label: 'Expenses', data: ms.map(b => b.exp), backgroundColor: '#2f6f6a', borderRadius: 6 },
          { type: 'line', label: 'Net profit', data: ms.map(b => b.profit), borderColor: c('--ink'), backgroundColor: c('--ink'), tension: .3, pointRadius: 4 }] },
      options: { maintainAspectRatio: false, interaction: { mode: 'index', intersect: false }, scales: { y: { ticks: { callback: v => num(v) } } },
        plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, usePointStyle: true } }, tooltip: { callbacks: { label: i => ` ${i.dataset.label}: ${money(i.parsed.y)}` } } } } }));
  }

  $('#view').onchange = e => {
    if (e.target.id === 'dashRange') { dash.range = e.target.value; dashboard(); }
    if (e.target.id === 'dashVeh') { dash.vehicle = e.target.value; dashboard(); }
  };
  $('#view').onclick = e => {
    const b = e.target.closest('button[data-a]'); if (!b) return;
    if (b.dataset.a === 'csv') return exportCsv(M);
    if (b.dataset.a === 'kml') {                                // apply a measured km/L to the vehicle profile (affects future quotes only)
      const veh = state.vehicles.find(z => z.id === b.dataset.id), val = +b.dataset.val; if (!veh || !(val > 0)) return;
      if (confirm(`Change ${veh.name} from ${veh.kmPerLiter} to ${val} km/L? Future quotations use the new value; saved analyses stay as they are.`)) { veh.kmPerLiter = val; persist(); dashboard(); toast(`${veh.name} is now ${val} km/L.`); }
      return;
    }
    const x = state.trips.find(t => t.id === b.dataset.id); if (!x) return;
    if (b.dataset.a === 'del' && confirm('Delete this analysis?')) { state.trips = state.trips.filter(t => t !== x); persist(); dashboard(); }
    if (b.dataset.a === 'dup') { state.trips.push({ ...structuredClone(x), id: Store.uid('t'), createdAt: Date.now() }); persist(); dashboard(); toast('Duplicated.'); }
    if (b.dataset.a === 'view') { go('planner'); fillPlanner(x.input); }
  };
}

/* ---------- Vehicles ---------- */
function vehicles() {
  $('#view').innerHTML = `<h2>Vehicle Profiles</h2>
    <div class="card"><div class="table-wrap"><table><tr><th>Name</th><th>Category</th><th>Fuel</th><th>km/L</th><th>Seats</th><th>Maint/km</th><th>Rate ×</th><th>Status</th><th></th></tr>
    ${state.vehicles.map(v => `<tr><td>${esc(v.name)}</td><td>${esc(v.category)}</td><td>${esc(v.fuelType)}</td><td>${v.kmPerLiter}</td><td>${v.capacity}</td><td>${v.maintPerKm}</td><td>${v.rateMultiplier}</td>
      <td>${v.active ? '<span class="badge b-ok">Active</span>' : '<span class="badge b-info">Inactive</span>'}</td>
      <td><button class="btn sm sec" data-a="edit" data-id="${v.id}">Edit</button> <button class="btn sm danger" data-a="del" data-id="${v.id}">Delete</button></td></tr>`).join('')}
    </table></div>
    <p class="note">Rate × multiplies the fare-matrix price for that vehicle. Leave at 1 to charge the matrix price as-is.</p></div>
    <div class="card"><h3 id="vt">Add vehicle</h3><div class="form" id="vf">
      <label>Name / model<input name="name"></label>
      <label>Category<input name="category" value="sedan" list="cats"></label><datalist id="cats"><option>sedan<option>SUV<option>MPV<option>van<option>coaster<option>bus</datalist>
      <label>Fuel type<input name="fuelType" value="Diesel"></label>
      <label>Fuel efficiency (km/L)<input name="kmPerLiter" type="number" step="0.1" min="0"></label>
      <label>Passenger capacity<input name="capacity" type="number" min="1"></label>
      <label>Maintenance per km<input name="maintPerKm" type="number" step="0.01" min="0" value="0"></label>
      <label>Toll class<input name="tollClass" value="Class 1"></label>
      <label>Fixed daily cost<input name="fixedDaily" type="number" min="0" value="0"></label>
      <label>Rate multiplier<input name="rateMultiplier" type="number" step="0.05" min="0.1" value="1"></label>
      <label>Status<select name="active"><option value="1">Active</option><option value="0">Inactive</option></select></label>
    </div><div id="verr" class="warnbox" hidden></div>
    <div class="row"><button class="btn" id="vsave">Save vehicle</button><button class="btn sec" id="vclear">Clear</button></div></div>`;
  let editId = null;
  const form = () => Object.fromEntries([...document.querySelectorAll('#vf [name]')].map(i => [i.name, i.value]));
  $('#view').onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.id === 'vclear') return vehicles();
    if (b.id === 'vsave') {
      const f = form();
      const v = { id: editId || Store.uid('v'), name: f.name.trim(), category: f.category, fuelType: f.fuelType, kmPerLiter: +f.kmPerLiter, capacity: +f.capacity,
        maintPerKm: +f.maintPerKm, tollClass: f.tollClass, fixedDaily: +f.fixedDaily || 0, rateMultiplier: +f.rateMultiplier, active: f.active === '1' };
      const errs = validateVehicle(v);
      if (errs.length) { $('#verr').hidden = false; $('#verr').innerHTML = errs.map(esc).join('<br>'); return; }
      const i = state.vehicles.findIndex(x => x.id === v.id);
      i >= 0 ? (state.vehicles[i] = v) : state.vehicles.push(v);
      persist(); toast('Vehicle saved.'); vehicles();
    }
    if (b.dataset.a === 'edit') {
      const v = state.vehicles.find(x => x.id === b.dataset.id); editId = v.id; $('#vt').textContent = 'Edit vehicle';
      document.querySelectorAll('#vf [name]').forEach(i => (i.value = i.name === 'active' ? (v.active ? '1' : '0') : v[i.name] ?? ''));
    }
    if (b.dataset.a === 'del' && confirm('Delete this vehicle? Saved analyses keep their own copy of the results.')) {
      state.vehicles = state.vehicles.filter(x => x.id !== b.dataset.id); persist(); vehicles();
    }
  };
}

/* ---------- Fare matrix ---------- */
const MATRIX_COLS = [['dayTour', 'Day tour'], ['d2n1', '2D1N'], ['d3n2', '3D2N'], ['allOut', 'All out / day']];
function fares() {
  ensureFuelBase();
  const f = state.fare;
  const fields = [['hourlyCharge', 'Duration charge / hour'], ['extraStopCharge', 'Extra stop charge'], ['waitingPerHour', 'Waiting / overtime per hour'], ['otherFee', 'Other fee'], ['baseFare', 'Fallback base fare (beyond matrix)'], ['perKm', 'Fallback per-km rate (beyond matrix)'],
    ['baseFuelPrice', 'Base fuel price (gas price of the base matrix)'], ['fuelSharePct', 'Fuel share of fare % (0–100)']];
  $('#view').innerHTML = `<h2>Fare Matrix</h2>
    <div class="card"><h3>Distance fare matrix</h3>
      <p class="note">Price by distance band and package. A distance that falls between bands (e.g. 24.6 km) is charged at the next band up. Day tour, 2D1N and 3D2N are the total price for the whole package; <b>All out</b> is a per-day rate multiplied by the number of days. Distances beyond the last band use the fallback per-km rate below.</p>
      <p class="note">Prices below follow the fuel price in Settings (currently ${money(state.settings.fuelPrice)}/L, base ${money(f.baseFuelPrice)}/L, ${f.fuelAdjust ? 'auto-adjust ON' : 'auto-adjust OFF'}). If you edit and save these prices by hand, they become the new base at the current fuel price.</p>
      <div class="table-wrap"><table><tr><th>Distance (km, one way)</th>${MATRIX_COLS.map(([, l]) => `<th>${l}</th>`).join('')}</tr>
      ${f.matrix.map((b, i) => `<tr><td>${i === 0 ? `Up to ${b.to}` : `Over ${f.matrix[i - 1].to} – ${b.to}`}</td>${MATRIX_COLS.map(([k]) => `<td><input data-m="${i}:${k}" type="number" min="0" step="1" value="${b[k]}" style="width:100px"></td>`).join('')}</tr>`).join('')}
      </table></div>
      <div class="row"><button class="btn" id="msave">Save matrix</button><button class="btn danger" id="mreset">Reset matrix to reference table</button></div></div>
    <div class="card"><h3>Other charges</h3><div class="form">${fields.map(([k, l]) => `<label>${l}<input data-k="${k}" type="number" min="0" step="0.01" value="${f[k]}"></label>`).join('')}
      <label>Auto-adjust matrix to Settings fuel price<select data-k="fuelAdjust"><option value="1" ${+f.fuelAdjust ? 'selected' : ''}>On</option><option value="0" ${+f.fuelAdjust ? '' : 'selected'}>Off</option></select></label></div>
    <p class="note">Vehicle rate multiplier (set per vehicle) applies to the matrix fare and destination rates. Toll is configured per trip as a separate charge.</p>
    <div class="row"><button class="btn" id="fsave">Save charges</button></div></div>
    <div class="card"><h3>Destination rules</h3>
      <p class="note">Optional special prices on top of the matrix. <b>Override</b> replaces the matrix fare. <b>Addition</b> is added on top. <b>Minimum</b> applies only if higher than the matrix fare. Nothing is double-charged unless you choose Addition.</p>
      <table><tr><th>Name</th><th>Rate</th><th>Mode</th><th></th></tr>
      ${f.destinationRules.map(d => `<tr><td>${esc(d.name)}</td><td>${money(d.rate)}</td><td>${d.mode}</td><td><button class="btn sm danger" data-del="${d.id}">Remove</button></td></tr>`).join('') || '<tr><td colspan="4" class="empty">None.</td></tr>'}</table>
      <div class="form" style="margin-top:12px"><label>Destination name<input id="dn"></label><label>Rate<input id="dr" type="number" min="0"></label>
      <label>Mode<select id="dm"><option>OVERRIDE</option><option>ADDITION</option><option selected>MINIMUM</option></select></label></div>
      <div class="row"><button class="btn" id="dadd">Add destination rule</button></div></div>`;
  $('#view').onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.id === 'msave') {
      const next = f.matrix.map(r => ({ ...r })); let bad = false;
      document.querySelectorAll('[data-m]').forEach(i => {
        const [idx, key] = i.dataset.m.split(':'), v = +i.value;
        if (i.value === '' || !(v >= 0)) bad = true; else next[+idx][key] = v;
      });
      if (bad) return toast('All matrix prices must be zero or greater.', true);
      // Manual edit: what you typed is the new base, at the current Settings fuel price.
      f.matrix = next; f.base = { matrix: structuredClone(next) }; f.baseFuelPrice = +state.settings.fuelPrice || f.baseFuelPrice;
      persist(); fares(); toast('Fare matrix saved as the new base at ' + money(f.baseFuelPrice) + '/L.');
    }
    if (b.id === 'mreset' && confirm('Replace the whole matrix with the reference table? Your edits to prices will be lost.')) {
      f.matrix = buildMatrix(); f.base = { matrix: structuredClone(f.matrix) }; f.baseFuelPrice = REFERENCE_FUEL;
      applyFuelToMatrix(); persist(); fares(); toast('Matrix reset to reference table.');
    }
    if (b.id === 'fsave') {
      const next = {}; let bad = false;
      document.querySelectorAll('[data-k]').forEach(i => { const v = +i.value; if (!(v >= 0) || i.value === '') bad = true; next[i.dataset.k] = v; });
      if (bad) return toast('All rates must be zero or greater.', true);
      Object.assign(state.fare, next); applyFuelToMatrix(); persist(); fares(); toast('Charges saved.');
    }
    if (b.id === 'dadd') {
      const name = $('#dn').value.trim(), rate = +$('#dr').value;
      if (!name || !(rate > 0)) return toast('Enter a name and a rate above zero.', true);
      f.destinationRules.push({ id: Store.uid('d'), name, rate, mode: $('#dm').value }); persist(); fares();
    }
    if (b.dataset.del) { f.destinationRules = f.destinationRules.filter(d => d.id !== b.dataset.del); persist(); fares(); }
  };
}

/* ---------- Trip planner ---------- */
let P = { origin: null, dest: null, routes: [], sel: 0, layers: [], markers: [], mk: {}, tollSegs: [] };
function syncPackage() { const d = $('#days'); if (d) d.disabled = $('#package').value !== 'ALLOUT'; }
function planner() {
  P = { origin: null, dest: null, routes: [], sel: 0, layers: [], markers: [], mk: {}, tollSegs: [] };
  injectUx();
  const s = state.settings, active = state.vehicles.filter(v => v.active);
  $('#view').innerHTML = `<h2>Trip Planner</h2>
  <div class="grid g2"><div>
    <div class="card"><h3>1. Trip details</h3><div class="form">
      <label>Origin<input id="origin" value="Your location" placeholder="e.g. Biñan, Laguna"></label>
      <label>Destination<input id="destination" placeholder="e.g. NAIA Terminal 3"></label>
      <label>Vehicle<select id="vehicle">${active.map(v => `<option value="${v.id}">${esc(v.name)} (${v.capacity} seats)</option>`).join('')}</select></label>
      <label>Passengers<input id="pax" type="number" min="1" value="1"></label>
      <label>Trip type<select id="tripType"><option value="one">One-way</option><option value="round">Round trip</option></select></label>
    </div>
    <details class="more"><summary>More trip options <small>package, waiting time, extra stops</small></summary><div class="form" style="margin-top:8px">
      <label>Package<select id="package">${Object.entries(PACKAGES).map(([k, p]) => `<option value="${k}">${esc(p.label)}</option>`).join('')}</select></label>
      <label>Days (All out only)<input id="days" type="number" min="1" step="1" value="1" disabled></label>
      <label>Return leg policy<select id="returnPolicy"><option value="BILLED">Billed to customer (adds return km to fare band)</option><option value="PACKAGE">Included in package (fare band uses outbound km)</option><option value="OPERATOR" selected>Operator expense (fare band uses outbound km)</option></select></label>
      <label>Extra stops<input id="extraStops" type="number" min="0" value="0"></label>
      <label>Waiting hours<input id="waitingHours" type="number" min="0" step="0.5" value="0"></label>
      <label>Destination rule<select id="destRule"><option value="">None</option>${state.fare.destinationRules.map(d => `<option value="${d.id}">${esc(d.name)} (${d.mode})</option>`).join('')}</select></label>
    </div></details>
    <div class="row"><button class="btn sec" id="myLoc">📍 Use my location</button><button class="btn sec" id="locate">Locate on map</button><button class="btn" id="getRoutes">Compare routes</button><button class="btn sec" id="viewRoutes" hidden>View route alternatives</button></div>
    <p class="note">Click the map to set the origin, then the destination. Place search uses OpenStreetMap Nominatim (low-volume use only).</p></div>
    <div class="card"><h3>2. Costs &amp; pricing</h3><details class="more"><summary>Defaults applied <small>fuel price, expenses, target margin, quotation override</small></summary><div class="form" style="margin-top:8px">
      <label>Fuel price / liter<input id="fuelPrice" type="number" min="0" step="0.01" value="${s.fuelPrice}"></label>
      <label>Driver allowance<input id="driver" type="number" min="0" value="0"></label>
      <label>Parking<input id="parking" type="number" min="0" value="0"></label>
      <label>Meals<input id="meals" type="number" min="0" value="0"></label>
      <label>Other expenses<input id="other" type="number" min="0" value="0"></label>
      <label>Toll (blank = not available)<input id="toll" type="number" min="0" placeholder="Not available"></label>
      <label>Toll handling<select id="tollBill"><option value="1">Billed to customer</option><option value="0">Absorbed by operator</option></select></label>
      <label>Target margin %<input id="target" type="number" min="0" max="99.9" value="${s.targetMarginPct}"></label>
      <label>Quotation override (blank = computed)<input id="quote" type="number" min="0"></label>
    </div></details>
    <h3 style="margin-top:12px">Toll (automatic)</h3>
    <div id="tollInfo" class="note"></div>
    <details id="tollBox" style="margin-top:8px"><summary>Toll segments detected (edit only if something is wrong)</summary>
      <div id="tollSegs"></div>
      <div class="row"><button class="btn sm sec" id="addTollSeg">+ Add toll segment</button></div></details>
    <details style="margin-top:8px"><summary>Detection report (send this if toll is not detected)</summary><pre id="tollReport" style="white-space:pre-wrap;font-size:12px;user-select:all"></pre></details></div></div>
  <div><div class="card"><div id="map"></div><p class="note">Map data © OpenStreetMap contributors. Route duration is an estimate, not live traffic.</p></div>
    <div class="card"><h3>3. Live tracking (GPS)</h3>
      <div class="row"><button class="btn" id="trkStart">▶ Start trip</button><button class="btn sec" id="trkSim">Simulate drive</button><button class="btn sec" id="trkGpx" disabled>Download GPX</button></div>
      <div id="trkLive" class="note">Pick a route, then press Start trip. A full-screen map opens with your route and live GPS position (phone, HTTPS, keep the screen on).</div>
      <div id="trkResult"></div></div>
  </div></div>
  <div id="errs" class="warnbox" hidden></div>
  <div class="actionbar"><div class="ab-sum"><div><small>Quotation</small><b id="abQuote">—</b></div><div><small>Net profit</small><b id="abProfit">—</b></div><span id="abBadge"></span><small id="abHint"></small></div><button class="btn" id="calc">Calculate profit</button></div>
  <dialog id="resultModal" class="modal wide" aria-labelledby="resTitle">
    <div class="modal-head"><h3 id="resTitle">Profitability &amp; customer quotation</h3><button type="button" class="btn sm sec" data-close aria-label="Close results">Close</button></div>
    <div class="modal-body"><div id="result"></div></div>
    <div class="modal-foot"><button type="button" class="btn sec" data-close>Close</button><button type="button" class="btn sec" id="msgTrip" disabled>Message sa customer</button><button type="button" class="btn sec" id="bookTrip" disabled>Book this trip</button><button type="button" class="btn" id="saveTrip" disabled>Save analysis</button></div>
  </dialog>
  <dialog id="routesModal" class="modal" aria-labelledby="rmTitle">
    <div class="modal-head"><h3 id="rmTitle">Route alternatives</h3><button type="button" class="btn sm sec" data-close aria-label="Close route alternatives">Close</button></div>
    <div class="modal-body">
      <div id="routes" class="empty">No routes yet.</div>
      <div class="form" style="margin-top:14px"><label>Cost weight: <b id="wl"></b><input id="cw" type="range" min="0" max="1" step="0.05" value="${s.costWeight}"></label>
      <label>Manual distance (km) — fallback<input id="manualKm" type="number" min="0" step="0.1"></label></div>
    </div>
    <div class="modal-foot"><button type="button" class="btn" data-close>Done</button></div>
  </dialog>`;
  initMap();
  useMyLocation(true);                                         // origin starts as "Your location" (GPS)
  $('#view').oninput = e => {
    const id = e.target.id;
    if (id === 'cw') return updateRoutesTable();
    if (id === 'origin' || id === 'destination') invalidateRoutes(id);   // typed text no longer matches the old pin/route
    if (e.target.closest('.form')) schedulePreview();                     // live profit as you type
  };
  $('#view').onkeydown = e => { if (e.key === 'Enter' && (e.target.id === 'origin' || e.target.id === 'destination')) { e.preventDefault(); quickCalc(); } };
  $('#view').onclick = async e => {
    if (e.target.tagName === 'DIALOG') return e.target.close();   // click on the backdrop
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.close !== undefined) return b.closest('dialog')?.close();
    if (b.id === 'viewRoutes') return openRoutes();
    if (b.id === 'myLoc') { $('#origin').value = MY_LOC; await useMyLocation(); }
    if (b.id === 'locate') await locate();
    if (b.id === 'getRoutes') await fetchRoutes({ open: true });
    if (b.id === 'calc') await quickCalc();
    if (b.id === 'saveTrip') saveTrip();
    if (b.id === 'bookTrip') return bookTrip();
    if (b.id === 'msgTrip') return showMessage(planMessage());
    if (b.id === 'trkStart') await startTrack(false);
    if (b.id === 'trkSim') await startTrack(true);
    if (b.id === 'trkGpx') downloadGpx();
    if (b.id === 'addTollSeg') { P.tollSegs.push({ way: 'slex', a: '', b: '' }); renderTollSegs(); }
    if (b.dataset.rmseg !== undefined) { P.tollSegs.splice(+b.dataset.rmseg, 1); renderTollSegs(); updateToll(); }
    if (b.dataset.pick !== undefined) pickRoute(+b.dataset.pick);
  };
  $('#view').onchange = e => {
    if (e.target.id === 'package') syncPackage();
    if (e.target.id === 'tripType') syncTripType();
    if (e.target.dataset.seg !== undefined) {
      const seg = P.tollSegs[+e.target.dataset.seg], f = e.target.dataset.f;
      seg[f] = e.target.value; seg.auto = false;
      if (f === 'way') { seg.a = ''; seg.b = ''; renderTollSegs(); }
      updateToll();
    }
    if (['vehicle', 'tripType'].includes(e.target.id)) updateToll();
    if (['vehicle', 'tripType', 'fuelPrice', 'toll'].includes(e.target.id)) updateRoutesTable();
  };
  restorePlan();
  syncPackage();
  syncTripType();
  renderTollSegs();
  updateRoutesTable();
  schedulePreview();
}

/* ---------- Toll (auto-detected per route; manual fallback) ---------- */
// toll.js is Class 1 only. Other classes are ESTIMATED as Class 1 x class number (e.g. "Class 2" -> x2). Verify with TRB before billing.
function tollClassMult() {
  const v = vehicle(), m = /(\d+)/.exec(v?.tollClass || '');
  return m ? Math.max(1, +m[1]) : 1;
}
// One-way Class 1 total of a segment list. known=false when anything is unidentified (never treat partial as complete).
function tollOneWay(segs, supported) {
  let sum = 0, found = 0, bad = 0;
  dedupeSegs(segs || []).forEach(s => {   // never charge the same toll segment twice
    const w = TOLLWAYS.find(x => x.id === s.way), f = w && s.a && s.b ? lookup(w, s.a, s.b) : null;
    if (f === null) bad++; else { sum += f; found++; }
  });
  return { sum, found, bad, known: segs ? (segs.length ? bad === 0 : !!supported) : false };
}
function selectRouteToll() {
  const r = P.routes[P.sel];
  if (r && r.tollSegs) P.tollSegs = r.tollSegs; // same array: manual edits stay with this route
  else if (!r) { P.tollSegs = []; const t = $('#toll'); if (t) t.value = ''; } // no route chosen yet: no stale toll
  updateToll();
}
const hm = min => { const m = Math.round(min), h = Math.floor(m / 60); return h ? `${h} hr${m % 60 ? ' ' + (m % 60) + ' min' : ''}` : `${m} min`; };
function openResult() { const d = $('#resultModal'); if (d && !d.open) d.showModal(); }
function openRoutes() { const d = $('#routesModal'); if (d && !d.open) d.showModal(); }
function closeRoutes() { const d = $('#routesModal'); if (d && d.open) d.close(); }
function syncRouteBtn() {
  const b = $('#viewRoutes'); if (!b) return;
  b.hidden = false; b.textContent = P.sel >= 0 ? `Route ${P.sel + 1} selected · change` : 'View route alternatives';
}
function pickRoute(i) { P.sel = i; drawRoutes(); selectRouteToll(); syncRouteBtn(); }
function renderTollSegs() {
  const el = $('#tollSegs'); if (!el) return;
  const cm = tollClassMult();
  el.innerHTML = P.tollSegs.map((s, n) => {
    const w = TOLLWAYS.find(x => x.id === s.way);
    const opts = v => `<option value="">Select…</option>` + (w ? stations(w) : []).map(x => `<option value="${esc(x)}" ${x === v ? 'selected' : ''}>${esc(x)}</option>`).join('');
    const fare = w && s.a && s.b ? lookup(w, s.a, s.b) : undefined;
    const msg = !w ? 'Tollway not identified: select it.' : !s.a || !s.b ? 'Plaza not identified: select entry/exit.' : fare === null ? 'No published fare for this pair.' : `${money(fare * cm)} one-way`;
    return `<div class="form" style="margin-bottom:8px">
      <label>Tollway<select data-seg="${n}" data-f="way"><option value="">Select…</option>${TOLLWAYS.map(t => `<option value="${t.id}" ${t.id === s.way ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select></label>
      <label>Entry<select data-seg="${n}" data-f="a">${opts(s.a)}</select></label>
      <label>Exit<select data-seg="${n}" data-f="b">${opts(s.b)}</select></label>
      <div class="note">${s.auto ? '<span class="badge b-info">Auto-detected</span> ' : ''}${s.how && s.how.includes('snap') ? '<span class="badge b-warn">Estimated: nearest plaza</span> ' : ''}${esc(msg)}${s.dbg ? `<br><small>entry ${s.dbg.entry.slice().reverse().map(x => x.toFixed(4))} (${s.how ? s.how[0] || 'none' : '—'}) · exit ${s.dbg.exit.slice().reverse().map(x => x.toFixed(4))} (${s.how ? s.how[1] || 'none' : '—'})</small>` : ''} <button class="btn sm sec" data-rmseg="${n}">Remove</button></div></div>`;
  }).join('');
}
function updateToll() {
  const info = $('#tollInfo'), tollEl = $('#toll'); if (!info || !tollEl) return;
  const r = P.routes[P.sel], cm = tollClassMult(), legs = mult(), t = tollOneWay(P.tollSegs, r ? r.tollSupported : false);
  renderTollSegs();
  const rep = $('#tollReport');
  if (rep) rep.textContent = P.routes.length ? P.routes.map((x, i) => `Route ${i + 1}${i === P.sel ? ' (selected)' : ''}: ${x.distanceKm} km\n  OSRM toll class in response: ${x.tollDebug ? x.tollDebug.classesInResponse : '?'} | toll points on route: ${x.tollDebug ? x.tollDebug.tollIntersections : '?'} | method: ${x.tollDebug ? x.tollDebug.method : '?'} | stretches: ${x.tollDebug ? x.tollDebug.stretches.join(', ') || 'none' : '?'}\n  road names on route: ${x.tollDebug ? x.tollDebug.stepNames.join(' > ') : '?'}\n` + (x.tollSegs || []).map((s, k) => `  seg ${k + 1}: way=${s.way || '?'} entry=${s.a || '?'} (${s.how ? s.how[0] || 'none' : '-'}) exit=${s.b || '?'} (${s.how ? s.how[1] || 'none' : '-'})${s.dbg ? `\n    entry@${s.dbg.entry.slice().reverse().map(n => n.toFixed(4))} near: ${s.dbg.entryNear}\n    exit@${s.dbg.exit.slice().reverse().map(n => n.toFixed(4))} near: ${s.dbg.exitNear}` : ''}`).join('\n')).join('\n') + `\nOverpass requests ok=${overpassStats.ok} failed=${overpassStats.fail} (errors: ${overpassStats.codes.join(', ') || 'none'})\nOSRM server: ${state.settings.osrmUrl}` : 'No routes yet.';
  const box = $('#tollBox'); if (box) box.open = t.bad > 0 || (!!r && !r.tollSupported && !t.found);
  if (t.found || t.known) {
    const total = round2(t.sum * cm * legs);
    tollEl.value = total;
    info.innerHTML = t.found
      ? `Toll: ${money(t.sum)} Class 1 × class ${cm} × ${legs} way${legs > 1 ? 's' : ''} = <b>${money(total)}</b>.` + (cm > 1 ? ' Non-Class 1 rate is an estimate (toll.js has Class 1 only).' : '') +
        (t.bad ? `<br>${t.bad} segment(s) not identified yet and NOT included.` : '') + '<br>Verify with TRB before billing.'
      : 'No toll road detected on this route (toll = 0).';
  } else {
    info.innerHTML = (P.routes.length && !r) ? 'Choose one of the route alternatives to see its toll.' : P.tollSegs.length ? 'Select the missing tollway/plaza above, or type the toll manually.'
      : (r && !r.tollSupported ? 'Routing server does not return toll data: add a toll segment or type the toll manually.' : 'Get route alternatives to auto-detect toll, or add a toll segment / type it manually.');
  }
  updateRoutesTable();
  schedulePreview();
}
function initMap() {
  map = L.map('map').setView([14.3, 121.08], 10);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' }).addTo(map);
  map.on('click', e => {
    if (!P.origin) { if (isMyLoc($('#origin').value)) $('#origin').value = ''; setPoint('origin', e.latlng, 'Pinned origin'); }
    else setPoint('dest', e.latlng, 'Pinned destination');
  });
}
function setPoint(which, ll, label) {
  P[which] = { lat: ll.lat, lng: ll.lng };
  const id = which === 'origin' ? 'origin' : 'destination';
  if (!$('#' + id).value) $('#' + id).value = label;
  if (P.mk[which]) P.mk[which].remove();                       // replace the old pin instead of stacking pins
  const mk = L.marker(ll).addTo(map).bindPopup(which === 'origin' ? 'Origin' : 'Destination');
  P.mk[which] = mk; P.markers.push(mk);
}
function clearMarkers() { P.markers.forEach(m => m.remove()); P.markers = []; P.mk = {}; }

/* "Your location" origin (browser GPS; needs HTTPS or localhost) */
const MY_LOC = 'Your location';
const isMyLoc = v => /^\s*(your|my|current)\s+location\s*$/i.test(v || '');
function getMyLocation() {
  return new Promise((res, rej) => {
    if (!navigator.geolocation) return rej(new Error('This device/browser has no location support. Type the origin instead.'));
    navigator.geolocation.getCurrentPosition(
      p => res({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy }),
      e => rej(new Error(e.code === 1 ? 'Location permission is blocked. Allow it in the browser settings, or type the origin.' : e.code === 3 ? 'Getting your location timed out.' : 'Could not get your location.')),
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 });
  });
}
async function useMyLocation(auto = false) {
  try {
    const me = await getMyLocation(), el = $('#origin');
    if (!el || !map) return;                                   // left the planner while waiting
    if (auto && !isMyLoc(el.value)) return;                    // user typed/loaded another origin meanwhile
    setPoint('origin', me, MY_LOC);
    if (P.dest) map.fitBounds([[me.lat, me.lng], [P.dest.lat, P.dest.lng]], { padding: [40, 40] });
    else map.setView([me.lat, me.lng], 14);
  } catch (e) {
    if (!auto) toast(e.message, true);                         // on auto, stay quiet: the field stays editable
    else if ($('#origin') && isMyLoc($('#origin').value)) $('#origin').value = '';
  }
}
async function locate() {
  try {
    const po = P.origin, pd = P.dest;                           // keep pins the user did not retype
    clearMarkers(); P.origin = P.dest = null;
    const o = $('#origin').value.trim(), d = $('#destination').value.trim();
    if (!o || !d) return toast('Enter both origin and destination.', true);
    const a = po || (isMyLoc(o) ? await getMyLocation() : await geocode(o, state.settings.nominatimUrl)), b = pd || await geocode(d, state.settings.nominatimUrl);
    setPoint('origin', a, o); setPoint('dest', b, d);
    map.fitBounds([[a.lat, a.lng], [b.lat, b.lng]], { padding: [40, 40] });
  } catch (e) { toast((isMyLoc($('#origin')?.value) ? '' : 'Place search failed: ') + e.message, true); }
}
async function fetchRoutes({ open = false } = {}) {
  if (!P.origin || !P.dest) await locate();
  if (!P.origin || !P.dest) return;
  P.sel = -1;
  syncRouteBtn(); if (open) openRoutes();                      // the modal only opens when the user asks to compare
  $('#routes').innerHTML = 'Requesting routes…';
  try {
    P.routes = await getRoutes([P.origin, P.dest], state.settings.osrmUrl); P.sel = -1;
    drawRoutes();
    $('#routes').innerHTML = 'Detecting toll entry/exit for each route…';
    clearTollCache(); // every click is a fresh attempt (also resets the Overpass circuit breaker)
    await detectTolls(P.routes);
    if (!$('#routes')) return;                                 // user left the planner meanwhile
    pickRoute(bestRouteIndex());                               // auto-pick "Balanced"; "Route n selected · change" lets the user override
  } catch (e) {
    P.routes = []; $('#routes').innerHTML = `<div class="warnbox">Routing unavailable: ${esc(e.message)} Enter a manual distance below to continue with the financial calculation.</div>`;
    openRoutes();                                              // show the manual-distance fallback
  }
}

/* ---------- One-tap flow helpers ---------- */
function bestRouteIndex() {
  const v = vehicle(); if (!P.routes.length || !v) return 0;
  const cm = tollClassMult(), legs = mult(), detected = P.routes.some(r => r.tollSegs);
  const routes = P.routes.map(r => { const t = tollOneWay(r.tollSegs, r.tollSupported); return { ...r, toll: t.known ? round2(t.sum * cm * legs) : null }; });
  const c = compareRoutes(routes, v, { fuelPrice: +$('#fuelPrice').value || 0, legsMultiplier: legs, toll: detected || $('#toll').value === '' ? null : +$('#toll').value, costWeight: +$('#cw').value });
  return Number.isInteger(c.balanced) ? c.balanced : 0;
}
async function quickCalc() {                                   // one tap: find route -> auto-pick -> calculate -> show result
  const btn = $('#calc'); if (!btn || btn.disabled) return;
  if (!$('#destination').value.trim()) { $('#destination').focus(); return toast('Enter a destination first.', true); }
  if (!P.routes.length && !$('#manualKm').value) {
    btn.disabled = true; btn.textContent = 'Finding best route…';
    try { await fetchRoutes(); } finally { btn.disabled = false; btn.textContent = 'Calculate profit'; }
    if (!$('#calc') || (P.sel < 0 && !$('#manualKm').value)) return;   // routing failed: manual-distance box is open
  }
  calculate();
}
function invalidateRoutes(which) {
  const k = which === 'origin' ? 'origin' : 'dest';
  P.mk[k]?.remove(); delete P.mk[k]; P[k] = null;
  if (!P.routes.length) return;
  P.routes = []; P.sel = 0; P.layers.forEach(l => l.remove()); P.layers = []; P.tollSegs = [];
  const t = $('#toll'); if (t) t.value = ''; const b = $('#viewRoutes'); if (b) b.hidden = true;
  updateToll();
}
let pvT;
function schedulePreview() { clearTimeout(pvT); pvT = setTimeout(updatePreview, 200); }
function updatePreview() {                                     // quiet: no popups, no modal
  if (!$('#abQuote')) return;
  const i = gatherInput(), v = vehicle(); let r = null;
  if (v && i.distanceKm > 0 && i.fuelPrice >= 0 && validateTargetMargin(i.targetMarginPct)) { try { r = run(v, i); } catch { } }
  $('#abQuote').textContent = r ? money(r.customerRevenue) : '—';
  $('#abProfit').textContent = r ? money(r.netProfit) : '—';
  $('#abBadge').innerHTML = r ? badge(r.status) : '';
  $('#abHint').textContent = r ? `${P.routes.length && P.sel >= 0 ? `Route ${P.sel + 1} · ` : ''}${r.operationalKm} km · ${r.marginPct}% margin` : 'Enter a destination, then tap Calculate profit.';
}
function syncTripType() { const l = $('#returnPolicy')?.closest('label'); if (l) l.style.display = $('#tripType').value === 'round' ? '' : 'none'; }
const LAST_KEY = 'ivr:lastplan:v1';                            // remembers vehicle / pax / package / trip type for next time
function rememberPlan(i) { try { localStorage.setItem(LAST_KEY, JSON.stringify({ vehicleId: i.vehicleId, pax: i.pax, package: i.package, roundTrip: i.roundTrip })); } catch { } }
function restorePlan() {
  try {
    const p = JSON.parse(localStorage.getItem(LAST_KEY) || 'null'); if (!p) return;
    if (state.vehicles.some(v => v.id === p.vehicleId && v.active)) $('#vehicle').value = p.vehicleId;
    if (p.pax > 0) $('#pax').value = p.pax;
    if (PACKAGES[p.package]) $('#package').value = p.package;
    $('#tripType').value = p.roundTrip ? 'round' : 'one';
  } catch { }
}
function fitBar() {                                            // keep the action bar above a bottom nav (phones); 0 for a side/top nav
  const n = $('#nav'); if (!n) return;
  const r = n.getBoundingClientRect(), atBottom = r.height > 0 && r.top > innerHeight / 2;
  document.documentElement.style.setProperty('--nav-h', atBottom ? Math.ceil(innerHeight - r.top + 8) + 'px' : '0px');
}
function injectUx() {
  fitBar();
  if (!injectUx.on) { injectUx.on = true; addEventListener('resize', fitBar); }
  if (document.getElementById('plannerUx')) return;
  const s = document.createElement('style'); s.id = 'plannerUx';
  s.textContent = `.actionbar{position:sticky;bottom:var(--nav-h,0px);z-index:20;display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap;margin-top:12px;padding:10px 14px calc(10px + env(safe-area-inset-bottom,0px));background:var(--surface,#fff);border:1px solid var(--line,#ddd);border-radius:12px;box-shadow:0 -4px 14px rgba(0,0,0,.08)}
.actionbar .ab-sum{display:flex;gap:16px;align-items:center;flex-wrap:wrap}.actionbar .ab-sum>div{display:flex;flex-direction:column;line-height:1.2}.actionbar small{color:var(--muted,#777)}.actionbar b{font-size:1.1rem}.actionbar .btn{min-width:170px}
details.more>summary{cursor:pointer;font-weight:500;padding:6px 0}details.more>summary small{color:var(--muted,#777);font-weight:400;margin-left:6px}`;
  document.head.appendChild(s);
}
const ROUTE_COLORS = ['#1f4e79', '#d9822b', '#2e8b57'];
function drawRoutes() {
  P.layers.forEach(l => l.remove()); P.layers = [];
  const none = P.sel < 0;
  P.routes.forEach((r, i) => {
    const on = i === P.sel;
    const line = L.polyline(r.geometry, { color: ROUTE_COLORS[i % 3], weight: on ? 8 : 5, opacity: none || on ? 0.95 : 0.45 }).addTo(map);
    line.bindTooltip(`Route ${i + 1}: ${r.distanceKm} km · ${r.durationMin} min`, { sticky: true });
    line.on('click', () => pickRoute(i));
    if (on) line.bringToFront();
    P.layers.push(line);
  });
  if (P.routes.length) map.fitBounds(none ? L.featureGroup(P.layers).getBounds() : P.layers[P.sel].getBounds(), { padding: [30, 30] });
}
const vehicle = () => state.vehicles.find(v => v.id === $('#vehicle')?.value);
const mult = () => ($('#tripType').value === 'round' ? 2 : 1);
function updateRoutesTable() {
  const el = $('#routes'); if (!el) return;
  $('#wl').textContent = `${Math.round($('#cw').value * 100)}% cost / ${100 - Math.round($('#cw').value * 100)}% time`;
  const v = vehicle(); if (!P.routes.length || !v) return;
  const cm = tollClassMult(), legs = mult(), detected = P.routes.some(r => r.tollSegs);
  const routes = P.routes.map(r => { const t = tollOneWay(r.tollSegs, r.tollSupported); return { ...r, toll: t.known ? round2(t.sum * cm * legs) : null }; });
  const c = compareRoutes(routes, v, { fuelPrice: +$('#fuelPrice').value || 0, legsMultiplier: legs, toll: detected || $('#toll').value === '' ? null : +$('#toll').value, costWeight: +$('#cw').value });
  const tag = i => [i === c.fastest && 'Fastest', i === c.lowest && (c.tollKnown ? 'Lowest cost' : 'Lowest fuel-only'), i === c.balanced && 'Balanced'].filter(Boolean).map(t => `<span class="badge b-info">${t}</span>`).join(' ');
  el.className = ''; el.innerHTML = `${P.sel < 0 ? '<div class="warnbox">Choose 1 of the routes below (or click a line on the map). The tags are only hints; the final pick is yours.</div>' : ''}${c.tollKnown ? '' : `<div class="warnbox">${detected ? 'Toll could not be fully identified for some routes (select the plazas below).' : 'Toll not available.'} Cost columns are fuel-only for those routes, so no route is confirmed as cheapest overall.</div>`}
    <div class="table-wrap"><table><tr><th>Route</th><th>Km</th><th>Min</th><th>Toll</th><th>Est. cost</th><th>Score</th><th>Tags</th></tr>
    ${c.rows.map(r => `<tr><td><span style="display:inline-block;width:12px;height:12px;border-radius:50%;background:${ROUTE_COLORS[r.index % 3]};margin-right:6px"></span>Route ${r.index + 1} <button class="btn sm ${r.index === P.sel ? '' : 'sec'}" data-pick="${r.index}">${r.index === P.sel ? 'Selected' : 'Select'}</button></td>
    <td>${r.distanceKm}</td><td>${r.durationMin}</td><td>${r.toll === null ? '—' : money(r.toll)}</td><td>${money(r.cost)}</td><td>${r.score}</td><td>${tag(r.index)}</td></tr>`).join('')}</table></div>
    <p class="note"><b>Fastest:</b> ${c.reasons.fastest}<br><b>Lowest:</b> ${c.reasons.lowest}<br><b>Balanced:</b> ${c.reasons.balanced} Lower score is better.</p>`;
}
function gatherInput() {
  const manual = $('#manualKm').value, r = P.routes[P.sel];
  const km = r ? r.distanceKm : (manual ? +manual : null);
  return {
    origin: $('#origin').value.trim(), destination: $('#destination').value.trim(), vehicleId: $('#vehicle').value,
    pax: +$('#pax').value, package: $('#package').value, days: Math.max(1, Math.round(+$('#days').value || 1)),
    roundTrip: $('#tripType').value === 'round', returnPolicy: $('#returnPolicy').value,
    extraStops: +$('#extraStops').value || 0, waitingHours: +$('#waitingHours').value || 0, destRuleId: $('#destRule').value,
    fuelPrice: +$('#fuelPrice').value, driverAllowance: +$('#driver').value || 0, parking: +$('#parking').value || 0, meals: +$('#meals').value || 0,
    otherExpenses: +$('#other').value || 0, toll: $('#toll').value === '' ? null : +$('#toll').value, tollBilledToCustomer: $('#tollBill').value === '1',
    targetMarginPct: +$('#target').value, quotationOverride: $('#quote').value === '' ? null : +$('#quote').value,
    distanceKm: km, durationMin: r ? r.durationMin : null, distanceSource: r ? 'OSRM route' : 'Manual entry'
  };
}
function fillPlanner(i) {
  const set = (id, v) => { if ($('#' + id) && v !== null && v !== undefined) $('#' + id).value = v; };
  set('origin', i.origin); set('destination', i.destination); set('vehicle', i.vehicleId); set('pax', i.pax);
  set('package', i.package); set('days', i.days); syncPackage();
  set('tripType', i.roundTrip ? 'round' : 'one'); set('returnPolicy', i.returnPolicy); set('extraStops', i.extraStops); set('waitingHours', i.waitingHours);
  set('destRule', i.destRuleId); set('fuelPrice', i.fuelPrice); set('driver', i.driverAllowance); set('parking', i.parking); set('meals', i.meals);
  set('other', i.otherExpenses); set('toll', i.toll); set('tollBill', i.tollBilledToCustomer ? '1' : '0'); set('target', i.targetMarginPct); set('quote', i.quotationOverride);
  set('manualKm', i.distanceKm); calculate();
}
function validateInput(i, v) {
  const e = [];
  if (!i.origin || !i.destination) e.push('Origin and destination are required.');
  if (!v) e.push('Select an active vehicle.');
  if (P.routes.length && P.sel < 0 && !$('#manualKm').value) e.push('Choose one of the route alternatives first (or enter a manual distance).');
  else if (!(i.distanceKm > 0)) e.push('No distance available: get route alternatives or enter a manual distance.');
  if (v && i.pax > v.capacity && !confirm(`Passengers (${i.pax}) exceed capacity (${v.capacity}). Continue as an override?`)) e.push('Passenger count exceeds vehicle capacity.');
  if (!(i.fuelPrice >= 0)) e.push('Fuel price must be zero or greater.');
  if (!validateTargetMargin(i.targetMarginPct)) e.push('Target margin must be at least 0% and less than 100%.');
  return e;
}
let last = null;
function run(v, i) {
  const rule = state.fare.destinationRules.find(d => d.id === i.destRuleId);
  return computeTrip(v, state.fare, { ...i, outboundKm: i.distanceKm, returnKm: i.distanceKm, durationHours: (i.durationMin || 0) / 60 * (i.roundTrip ? 2 : 1), destRule: rule });
}
function calculate() {
  const i = gatherInput(), v = vehicle(), errs = validateInput(i, v), box = $('#errs');
  box.hidden = !errs.length; box.innerHTML = errs.map(esc).join('<br>');
  if (errs.length) { $('#result').innerHTML = ''; toast(errs[0], true); return; }
  const r = run(v, i); last = { input: i, result: r, vehicleName: v.name }; rememberPlan(i);
  $('#saveTrip').disabled = false; $('#bookTrip').disabled = false; $('#msgTrip').disabled = false;
  const kv = (l, a, c = '') => `<div class="kv ${c}"><span>${l}</span><span>${a}</span></div>`;
  const cmp = state.vehicles.filter(x => x.active).map(x => ({ x, r: run(x, i) }));
  const legs = i.roundTrip ? 2 : 1, driveMin = i.durationMin == null ? null : i.durationMin * legs, waitMin = (i.waitingHours || 0) * 60;
  const timeMain = driveMin == null ? '—' : hm(driveMin + waitMin);
  const timeSub = driveMin == null ? 'Select a route to get travel time' : `${hm(i.durationMin)} per leg${i.roundTrip ? ' × 2' : ''}${waitMin ? ' + ' + hm(waitMin) + ' waiting' : ''}`;
  $('#result').innerHTML = `${routeAlertHtml(i)}<div class="rsum">
    <div class="rs main"><span>Customer quotation</span><b>${money(r.customerRevenue)}</b><small>${badge(r.status)}</small></div>
    <div class="rs"><span>Trip duration</span><b>${timeMain}</b><small>${timeSub}</small></div>
    <div class="rs"><span>Distance</span><b>${r.operationalKm} km</b><small>${r.chargeableKm} km chargeable</small></div>
    <div class="rs"><span>Net profit</span><b>${money(r.netProfit)}</b><small>${r.marginPct}% margin</small></div>
  </div>
  <div class="grid g2">
    <div class="card"><h3>Customer quotation ${badge(r.status)}</h3>
      ${r.fare.fallback ? '<div class="warnbox">Distance is beyond the fare matrix. A per-km fallback fare was used — review this quotation manually.</div>' : ''}
      ${r.fare.lines.map(l => kv(esc(l.label), money(l.amount))).join('')}
      ${r.billedToll ? kv('Toll billed to customer', money(r.billedToll)) : ''}${kv('Total customer quotation', money(r.customerRevenue), 'total')}
      <p class="note">Distance: ${r.operationalKm} km operational / ${r.chargeableKm} km chargeable (${esc(i.distanceSource)}). Trip length: ${r.tripDays} day${r.tripDays > 1 ? 's' : ''}.</p></div>
    <div class="card"><h3>Operating expenses (internal)</h3>${Object.entries(r.expenses).map(([k, a]) => kv(k[0].toUpperCase() + k.slice(1), money(a))).join('')}
      ${kv('Total operating expenses', money(r.operatingExpenses), 'total')}${kv('Net projected profit', money(r.netProfit), 'total')}${kv('Profit margin', r.marginPct + '%')}
      ${kv('Target margin', i.targetMarginPct + '%')}${r.minQuote === null ? '' : kv('Minimum recommended quotation', money(r.minQuote))}
      ${r.quoteGap === null ? '' : kv('Quotation vs. minimum', (r.quoteGap >= 0 ? '+' : '') + money(r.quoteGap))}
      <h3 style="margin-top:12px">Assumptions</h3><ul class="note">${r.assumptions.map(a => `<li>${esc(a)}</li>`).join('')}</ul></div></div>
    <div class="card"><h3>Vehicle comparison (same trip)</h3><div class="table-wrap"><table><tr><th>Vehicle</th><th>Quotation</th><th>Expenses</th><th>Profit</th><th>Margin</th><th>Status</th></tr>
    ${cmp.map(c => `<tr><td>${esc(c.x.name)}${i.pax > c.x.capacity ? ' <span class="badge b-warn">over capacity</span>' : ''}</td><td>${money(c.r.customerRevenue)}</td><td>${money(c.r.operatingExpenses)}</td><td>${money(c.r.netProfit)}</td><td>${c.r.marginPct}%</td><td>${badge(c.r.status)}</td></tr>`).join('')}</table></div>
    <p class="note">What-if: change package, fuel price, vehicle, quotation override or any expense above and press Calculate again. Saved analyses are not changed until you press Save.</p></div>`;
  openResult();
}
function saveTrip(quiet) {
  if (!last) return;
  if (last.savedId && state.trips.some(t => t.id === last.savedId)) return quiet || toast('This analysis is already saved.');
  const id = Store.uid('t'); state.trips.push({ ...structuredClone(last), id, createdAt: Date.now() }); last.savedId = id;
  persist(); if (!quiet) toast('Analysis saved locally.');
}

function bookTrip() {                                          // pre-fills a new booking from the quotation currently shown
  if (!last) return;
  const { input: i, result: r } = last, n = new Date();
  const start = new Date(n.getFullYear(), n.getMonth(), n.getDate(), 8, 0);               // default pick-up 8:00 today; change it in the form
  const mins = i.durationMin == null ? 0 : i.durationMin * (i.roundTrip ? 2 : 1) + (i.waitingHours || 0) * 60;
  const end = r.tripDays > 1 ? new Date(start.getFullYear(), start.getMonth(), start.getDate() + r.tripDays - 1, 18, 0)
    : mins > 0 ? new Date(start.getTime() + Math.max(mins, 60) * 6e4) : new Date(start.getFullYear(), start.getMonth(), start.getDate(), 18, 0);
  const pre = { vehicleId: i.vehicleId, pkg: i.package, pickup: i.origin === MY_LOC ? '' : i.origin, destination: i.destination, amount: round2(r.customerRevenue),
    start: dtLocal(start), end: dtLocal(end), notes: `From Trip Planner: ${r.operationalKm} km${i.roundTrip ? ' round trip' : ''}, ${i.pax} pax` };
  saveTrip(true);                                              // the booking points to its saved analysis
  pre.tripId = last.savedId;
  pre.proj = { rev: r.customerRevenue, exp: r.operatingExpenses, profit: r.netProfit, km: r.operationalKm, expenses: { ...r.expenses } };   // snapshot: survives deleting the analysis
  go('bookings'); bkForm(null, null, pre); $('#bkCust')?.focus();
}

/* ---------- Self-calibration: real km/L per vehicle, real cost per route ----------
   Uses finished bookings that have "Actual trip costs". Fuel that was auto-filled from the GPS formula (km ÷ km/L)
   is NOT evidence of real consumption, so only fuel you typed or corrected yourself counts for km/L. */
const round1 = v => Math.round(v * 10) / 10;
const rkey = (o, d) => `${isMyLoc(o) ? MY_LOC : String(o || '').trim()}→${String(d || '').trim()}`.toLowerCase();
function calib() {
  const veh = {}, routes = {}, tgt = nz(state.settings.targetMarginPct);
  bkLoad().filter(b => b.status !== 'CANCELLED' && b.actual && Object.keys(b.actual).length).forEach(b => {
    const v = bkVariance(b), tr = b.tripId && state.trips.find(t => t.id === b.tripId), inp = tr?.input || {};
    const km = nz(b.track?.km) || nz(b.proj?.km), price = nz(b.track?.fuelPrice) || nz(inp.fuelPrice) || nz(state.settings.fuelPrice);
    const fromGpsFormula = b.track && b.track.autoFuel != null && Math.abs(nz(b.actual.fuel) - nz(b.track.autoFuel)) < 0.5;
    if (nz(b.actual.fuel) > 0 && km > 0 && price > 0 && !fromGpsFormula) {
      const x = veh[b.vehicleId] ??= { n: 0, km: 0, l: 0 }; x.n++; x.km += km; x.l += nz(b.actual.fuel) / price;
    }
    const o = inp.origin ?? b.pickup ?? '', d = inp.destination ?? b.destination ?? '';
    if (!String(d).trim() || !v) return;
    const r = routes[rkey(o, d)] ??= { label: `${isMyLoc(o) || !String(o).trim() ? 'Your location' : String(o).trim()} → ${String(d).trim()}`, n: 0, lugi: 0, rev: 0, exp: 0, profit: 0, m: 0, cKm: 0, cExp: 0, pExp: 0, pProfit: 0 };
    r.n++; r.rev += v.rev; r.exp += v.exp; r.profit += v.profit; if (v.profit < 0) r.lugi++;
    if (v.pExp !== null && km > 0) { r.m++; r.cKm += km; r.cExp += v.exp; r.pExp += v.pExp; r.pProfit += nz(v.pProfit); }
  });
  Object.values(routes).forEach(r => {
    r.margin = r.rev > 0 ? r.profit / r.rev * 100 : 0;
    r.cpk = r.cKm > 0 ? r.cExp / r.cKm : null; r.ecpk = r.cKm > 0 ? r.pExp / r.cKm : null;
    r.sugg = Math.ceil(r.exp / r.n / (1 - Math.min(tgt, 95) / 100) / 50) * 50;      // average real expenses, grossed up to the target margin
    r.flag = '';
    if (r.n >= 2 && (r.profit < 0 || r.lugi / r.n >= .5))
      r.flag = `${r.label}: ${r.lugi} of ${r.n} trips lost money (average ${sg(r.profit / r.n)} per trip).${r.m && r.pProfit > 0 ? ' The saved estimates said profitable.' : ''} Real expenses average ${money(r.exp / r.n)}; a quotation near ${money(r.sugg)} would reach your ${tgt}% target.`;
    else if (r.n >= 2 && r.m && r.cExp > r.pExp * 1.1 && r.margin < tgt)
      r.flag = `${r.label}: real costs ran ${Math.round((r.cExp / r.pExp - 1) * 100)}% above the estimate. Actual margin ${round2(r.margin)}% vs target ${tgt}%. A quotation near ${money(r.sugg)} would reach the target.`;
  });
  return { veh, routes };
}
function routeAlertHtml(i) {                                    // shown on top of the result when history says this trip is under-priced
  const C = calib(), out = [], r = C.routes[rkey(i.origin, i.destination)], v = state.vehicles.find(z => z.id === i.vehicleId), cv = C.veh[i.vehicleId];
  if (r?.flag) out.push('⚠ ' + r.flag);
  if (v && cv && cv.n >= 2 && cv.l > 0) { const m = round1(cv.km / cv.l); if (Math.abs(m / +v.kmPerLiter - 1) >= .08) out.push(`⚠ ${v.name}: measured ${m} km/L over ${cv.n} trips, but the profile says ${v.kmPerLiter}. Fuel in this quotation may be ${m < +v.kmPerLiter ? 'under' : 'over'}estimated (Dashboard → Self-calibration).`); }
  return out.length ? `<div class="warnbox">${out.map(esc).join('<br>')}</div>` : '';
}
function calibCard() {
  const C = calib(), vr = Object.entries(C.veh).map(([id, x]) => ({ id, x, v: state.vehicles.find(z => z.id === id) })).filter(o => o.v && o.x.l > 0);
  const rr = Object.values(C.routes).sort((a, b) => (b.flag ? 1 : 0) - (a.flag ? 1 : 0) || b.n - a.n).slice(0, 10), flags = rr.filter(r => r.flag);
  const vrows = vr.map(({ id, x, v }) => {
    const m = round1(x.km / x.l), cfg = +v.kmPerLiter, d = cfg > 0 ? (m / cfg - 1) * 100 : 0, off = Math.abs(d) >= 5;
    return `<tr><td>${esc(v.name)}</td><td>${cfg}</td><td><b>${m}</b></td><td>${d > 0 ? '+' : ''}${round2(d)}%</td><td>${x.n} trip${x.n === 1 ? '' : 's'}${x.n < 3 ? ' <small>(low confidence)</small>' : ''}</td>
      <td>${off ? `<button class="btn sm" data-a="kml" data-id="${esc(id)}" data-val="${m}">Fix km/L: ${cfg} → ${m}</button>` : '<span class="badge b-ok">On target</span>'}</td></tr>`;
  }).join('');
  const rrows = rr.map(r => `<tr><td>${esc(r.label)}</td><td>${r.n}</td><td>${r.ecpk == null ? '—' : money(r.ecpk)}</td><td>${r.cpk == null ? '—' : money(r.cpk)}</td><td>${money(r.profit / r.n)}</td><td>${r.lugi}/${r.n}</td><td>${r.flag ? '<span class="badge b-bad">Under-priced</span>' : '<span class="badge b-ok">OK</span>'}</td></tr>`).join('');
  return `<div class="card"><h3>Self-calibration <small>(from finished bookings with actual costs)</small></h3>
    ${flags.length ? `<div class="warnbox">${flags.map(r => esc(r.flag)).join('<br><br>')}</div>` : ''}
    <h4>Real km/L per vehicle</h4>${vrows ? `<div class="table-wrap"><table><tr><th>Vehicle</th><th>Profile km/L</th><th>Measured km/L</th><th>Diff</th><th>Based on</th><th></th></tr>${vrows}</table></div>`
      : '<div class="empty">No data yet. After a trip, open its booking and replace the GPS fuel estimate with your real fuel cost (from the receipt). The GPS value is computed from the profile km/L, so it cannot measure it.</div>'}
    <h4 style="margin-top:14px">Real cost per route <small>(cost/km: estimate vs actual)</small></h4>${rrows ? `<div class="table-wrap"><table><tr><th>Route</th><th>Trips</th><th>Est. cost/km</th><th>Actual cost/km</th><th>Avg actual profit</th><th>Lost money</th><th></th></tr>${rrows}</table></div>`
      : '<div class="empty">Routes appear after a booking has actual trip costs.</div>'}
    <p class="note">Applying a km/L only changes future quotations. A route is flagged after 2 or more finished trips.</p></div>`;
}

/* ---------- Customer message (Messenger / Viber, plain text) ---------- */
function customerMessage(o) {
  const s = state.settings, pct = nz(s.depositPct ?? 50), amt = nz(o.amount), got = nz(o.deposit);
  const dep = amt > 0 && pct > 0 ? Math.min(amt, Math.ceil(amt * pct / 100 / 100) * 100) : 0;   // deposit rounded up to the next ₱100
  const L = [`Magandang araw po${o.customer ? ', ' + o.customer : ''}! 😊`, 'Narito po ang quotation para sa inyong biyahe:', ''];
  if (o.vehicle) L.push(`🚐 Sasakyan: ${o.vehicle}`);
  if (o.pkg) L.push(`📦 Package: ${o.pkg}${o.roundTrip ? ' (round trip)' : ''}`);
  if (o.pax) L.push(`👥 Pasahero: ${o.pax}`);
  L.push(`📍 Lugar ng pick-up: ${o.pickup || 'Pakikumpirma po'}`);
  if (o.destination) L.push(`🏁 Destinasyon: ${o.destination}`);
  L.push(`🗓️ Pick-up: ${o.start ? dtShort(o.start) : 'Pakikumpirma po ang petsa at oras'}`);
  if (o.end) L.push(`🔙 Balik: ${dtShort(o.end)}`);
  L.push('', amt > 0 ? `💰 Quotation: ${money(amt)}${o.tollNote || ''}` : '💰 Quotation: ipapadala po namin');
  if (amt > 0) {
    if (got > 0) L.push(`✅ Natanggap na po namin ang deposit na ${money(got)}.`, `Balance: ${money(Math.max(0, amt - got))}`);
    else if (dep > 0) L.push('', `Para po ma-reserve ang inyong petsa, kailangan po ng deposit na ${money(dep)} (${pct}%). Balance: ${money(amt - dep)}.`, 'Makukumpirma po ang booking pagkatapos matanggap ang deposit.');
    if (s.paymentInfo && (got <= 0 || amt - got > 0)) L.push(`💳 Pagbabayad: ${s.paymentInfo}`, 'Pakisend na lang po ang screenshot ng resibo.');
  }
  L.push('', 'Salamat po! 🙏', s.businessName || '');
  return L.join('\n').trim();
}
function planMessage() {
  if (!last) return '';
  const { input: i, result: r } = last;
  return customerMessage({ vehicle: last.vehicleName, pkg: PACKAGES[i.package]?.label, pax: i.pax, roundTrip: i.roundTrip, pickup: isMyLoc(i.origin) ? '' : i.origin,
    destination: i.destination, amount: r.customerRevenue, tollNote: r.billedToll ? ' (kasama na ang toll)' : '' });
}
function bkMessage() {
  const g = id => $('#' + id)?.value ?? '', n = id => (g(id) === '' ? 0 : +g(id));
  return customerMessage({ customer: g('bkCust').trim(), vehicle: ($('#bkVehSel')?.selectedOptions[0]?.textContent || '').replace(/ \(inactive\)$/, ''), pkg: PACKAGES[g('bkPkg')]?.label,
    pickup: g('bkPick').trim(), destination: g('bkDest').trim(), start: g('bkStart'), end: g('bkEnd'), amount: n('bkAmt'), deposit: n('bkDep') });
}
async function copyText(t) {
  const st = $('#msgState'), ok = m => { if (st) st.textContent = m; };
  try { await navigator.clipboard.writeText(t); ok('✔ Copied. Paste it in Messenger or Viber.'); }
  catch { const ta = $('#msgText'); ta.focus(); ta.select(); let done = false; try { done = document.execCommand('copy'); } catch { } ok(done ? '✔ Copied.' : 'Could not copy automatically. Select the text and copy it.'); }
}
function showMessage(text) {
  if (!text) return toast('Calculate a trip first.', true);
  let d = document.getElementById('msgModal');
  if (!d) {                                                    // lives on <body> so it can open on top of the booking form
    d = document.createElement('dialog'); d.id = 'msgModal'; d.className = 'modal'; d.setAttribute('aria-labelledby', 'msgT');
    d.innerHTML = `<div class="modal-head"><h3 id="msgT">Message sa customer</h3><button type="button" class="btn sm sec" data-close aria-label="Close">Close</button></div>
      <div class="modal-body"><textarea id="msgText" rows="16" style="width:100%;font:inherit"></textarea><p class="note">Plain text para sa Messenger o Viber. I-edit muna kung kailangan, tapos pindutin ang Copy.</p></div>
      <div class="modal-foot"><span id="msgState" class="note" style="margin-right:auto"></span><button type="button" class="btn sec" data-close>Close</button><button type="button" class="btn" id="msgCopy">Copy message</button></div>`;
    document.body.appendChild(d);
    d.addEventListener('click', e => { if (e.target === d || e.target.closest('[data-close]')) return d.close(); if (e.target.id === 'msgCopy') copyText($('#msgText').value); });
  }
  $('#msgText').value = text; $('#msgState').textContent = ''; d.showModal(); copyText(text);   // already copied on open: one tap
}

/* ---------- Settings & backup ---------- */
function settings() {
  const s = state.settings;
  $('#view').innerHTML = `<h2>Settings &amp; Backup</h2>
  <div class="card"><h3>General</h3><div class="form">
    <label>Business name (used on reports)<input data-s="businessName" value="${esc(s.businessName)}"></label>
    <label>Currency symbol<input data-s="currency" value="${esc(s.currency)}"></label>
    <label>Default fuel price / liter<input data-s="fuelPrice" type="number" step="0.01" value="${s.fuelPrice}"></label>
    <label>Default target margin %<input data-s="targetMarginPct" type="number" value="${s.targetMarginPct}"></label>
    <label>OSRM base URL<input data-s="osrmUrl" value="${esc(s.osrmUrl)}"></label>
    <label>Nominatim base URL<input data-s="nominatimUrl" value="${esc(s.nominatimUrl)}"></label>
    <label>Deposit % in customer messages<input data-s="depositPct" type="number" min="0" max="100" value="${s.depositPct ?? 50}"></label>
    <label>Payment details in messages (GCash / bank)<input data-s="paymentInfo" value="${esc(s.paymentInfo ?? '')}" placeholder="e.g. GCash 09XX XXX XXXX – Juan D."></label></div>
    <p class="note">Saving a new fuel price also re-prices the Fare Matrix (see Fare Matrix page for base price and fuel share). The public OSRM demo server and OSM tile/Nominatim services are for light use only. For production, self-host or use a paid provider.</p>
    <div class="row"><button class="btn" id="ssave">Save settings</button></div></div>
  <div class="card"><h3>Backup</h3><p class="note">Records live in this browser only and are lost if browser data is cleared. Export regularly. Backups include bookings.</p>
    <div class="row"><button class="btn" id="exp">Export backup (JSON)</button><label class="btn sec" style="flex-direction:row;cursor:pointer">Import backup<input type="file" id="imp" accept=".json,application/json" hidden></label>
    <button class="btn danger" id="reset">Reset to sample data</button></div></div>`;
  $('#view').onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.id === 'ssave') {
      const n = {}; document.querySelectorAll('[data-s]').forEach(i => (n[i.dataset.s] = i.type === 'number' ? +i.value : i.value.trim()));
      if (!validateTargetMargin(n.targetMarginPct) || !(n.fuelPrice >= 0)) return toast('Check fuel price and target margin (0–99.9%).', true);
      Object.assign(state.settings, n);
      const k = applyFuelToMatrix(); persist();
      toast(k !== 1 ? `Settings saved. Fare matrix adjusted ×${k.toFixed(3)} for ${n.fuelPrice}/L.` : 'Settings saved.');
    }
    if (b.id === 'exp') exportAllBackup();
    if (b.id === 'reset' && confirm('Replace ALL local data with sample data? (Bookings are not affected.)')) { localStorage.removeItem('ivr:data:v1'); state = Store.load(); toast('Reset done.'); settings(); }
  };
  $('#imp').onchange = async e => {
    try {
      const raw = JSON.parse(await e.target.files[0].text());
      const bks = raw && Array.isArray(raw.bookings) ? bkClean(raw.bookings) : null;      // older backups have no bookings: current ones are kept
      if (raw && typeof raw === 'object') delete raw.bookings;                            // bookings live under their own key, not in state
      const d = Store.migrate(raw), v = Store.validateBackup(d);
      if (!v.ok) return toast('Import rejected: ' + v.errors[0], true);
      if (!confirm(`Importing replaces current local data${bks ? ` and bookings (${bks.length} in this file, ${bkLoad().length} here now)` : ' (this backup has no bookings, so your current bookings are kept)'}. Continue?`)) return;
      delete d.exportedAt; state = d; persist();
      if (bks && !bkSave(bks)) return settings();
      toast(bks ? `Backup imported (${bks.length} booking${bks.length === 1 ? '' : 's'}).` : 'Backup imported.'); settings();
    } catch { toast('Import rejected: not valid JSON.', true); }
  };
}

/* ---------- Live trip navigation (full-screen MapLibre view: heading-up, 3D tilt, turn-by-turn, voice) ---------- */
let TRK = null, NAVC = null;
function stopTrackSilently() { if (TRK) { try { TRK.stop(); } catch { } TRK = null; } if (NAVC) { NAVC.close(); NAVC = null; } }

async function startTrack(sim = false) {
  const r = P.routes[P.sel];
  if (!r) return toast('Get route alternatives and select one first. That route is the plan to compare against.', true);
  primeVoice();                                             // must run inside the tap, or phones block the voice
  stopTrackSilently();
  TRK = new Tracker({ geometry: r.geometry, distanceKm: r.distanceKm, durationMin: r.durationMin }, s => {
    if (s.done) return finishTrip();                        // simulation reached the destination
    if (NAVC) NAVC.update(s, TRK ? TRK.path() : []);
  });
  TRK.route = r;
  try { NAVC = await openNavigator({ route: r, sim, destName: $('#destination').value || 'Destination', onExit: finishTrip }); }
  catch (e) { toast(e.message, true); stopTrackSilently(); return; }
  try { sim ? TRK.simulate(60) : await TRK.start(); }
  catch (e) { toast(e.message, true); stopTrackSilently(); return; }
  const g = $('#trkGpx'); if (g) g.disabled = false;
  const res = $('#trkResult'); if (res) res.innerHTML = '';
}

function downloadGpx() {
  if (!TRK) return toast('Start a trip first.', true);
  const url = URL.createObjectURL(new Blob([TRK.toGPX(`${$('#origin').value} to ${$('#destination').value}`)], { type: 'application/gpx+xml' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: `actual-trip-${new Date().toISOString().slice(0, 10)}.gpx` });
  document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
}

// Actual costs derived from the GPS track: fuel = actual km ÷ vehicle km/L × fuel price at planning time.
function trackCosts(trk, input) {
  const v = state.vehicles.find(x => x.id === input?.vehicleId), km = nz(trk?.actualKm);
  if (!v || !(km > 0)) return null;
  const costs = {}; let liters = 0;
  if (+v.kmPerLiter > 0) { liters = km / +v.kmPerLiter; if (nz(input.fuelPrice) >= 0) costs.fuel = round2(liters * nz(input.fuelPrice)); }
  if (+v.maintPerKm > 0) costs.maintenance = round2(km * +v.maintPerKm);
  if (trk.actualToll && trk.actualToll.complete) costs.toll = trk.actualToll.total;
  return Object.keys(costs).length ? { costs, km, liters } : null;
}

async function finishTrip() {
  if (!TRK) return;
  const s = TRK.stop(), r = TRK.route, path = TRK.path();
  if (NAVC) { NAVC.close(); NAVC = null; }                    // keep TRK so the GPX can still be downloaded
  const res = $('#trkResult'); if (!res) return;
  res.scrollIntoView({ behavior: 'smooth', block: 'center' });
  if (s.fixes < 2) { res.innerHTML = '<div class="warnbox">Not enough GPS points were recorded.</div>'; return; }
  res.innerHTML = '<p class="note">Comparing with the plan…</p>';
  const cm = tollClassMult(), legs = mult(), pt = tollOneWay(r.tollSegs, r.tollSupported);
  s.plannedToll = pt.known ? round2(pt.sum * cm * legs) : null;
  let tollNote = '';
  try {                                 // toll of what was ACTUALLY driven: snap the track to roads, then reuse the same detector
    const m = await matchTrack(path, state.settings.osrmUrl);
    await detectTolls([m]);
    const t = summarizeToll(m.tollSegs);
    s.actualToll = { total: round2(t.total * cm * legs), complete: t.complete, missing: t.missing };
  } catch (e) { s.actualToll = null; tollNote = `Actual toll not computed: ${esc(e.message)}`; }
  if (last) { last.actual = s; const saved = last.savedId && state.trips.find(x => x.id === last.savedId); if (saved) { saved.actual = structuredClone(s); persist(); } }
  const tc = last ? trackCosts(s, last.input) : null;
  let autoNote = '';
  if (tc && last.savedId) {                                   // fill the linked booking's "Actual trip costs" (never overwrites costs you already typed)
    const bl = bkLoad(); let filled = 0;
    bl.forEach(b => { if (b.tripId === last.savedId && !(b.actual && Object.keys(b.actual).length)) { b.actual = { ...tc.costs }; b.track = { km: tc.km, min: s.actualMin, liters: tc.liters, autoFuel: tc.costs.fuel ?? null, fuelPrice: nz(last.input.fuelPrice) }; filled++; } });
    if (filled && bkSave(bl)) autoNote = ` Actual costs (fuel${tc.costs.toll != null ? ', toll' : ''}${tc.costs.maintenance != null ? ', maintenance' : ''}) were filled into the linked booking.`;
    else if (!filled) autoNote = ' No booking without actual costs is linked to this trip; the GPS costs will pre-fill when you open its booking.';
  } else if (tc) autoNote = ' Press Calculate, then Book this trip or Save analysis, so the GPS costs can be filled into a booking.';
  const row = (l, p, a, d) => `<tr><td>${l}</td><td>${p}</td><td>${a}</td><td>${d}</td></tr>`, sg = v => (v > 0 ? '+' : '') + v, at = s.actualToll;
  const el = $('#trkResult'); if (!el) return;
  el.innerHTML = `<div class="table-wrap"><table><tr><th></th><th>Planned</th><th>Actual (GPS)</th><th>Difference</th></tr>
    ${row('Distance', num(s.plannedKm, 1) + ' km', num(s.actualKm, 1) + ' km', s.deltaPct == null ? '—' : `${sg(s.deltaKm)} km (${sg(s.deltaPct)}%)`)}
    ${row('Time', hm(s.plannedMin), hm(s.actualMin), `${sg(s.deltaMin)} min`)}
    ${row('Toll', s.plannedToll == null ? '—' : money(s.plannedToll), at ? money(at.total) + (at.complete ? '' : ' (partial)') : '—', at && s.plannedToll != null ? money(at.total - s.plannedToll) : '—')}
    ${tc && tc.costs.fuel != null && last ? row('Fuel (km ÷ km/L)', money(last.result.expenses.fuel), `${money(tc.costs.fuel)} · ${num(tc.liters, 1)} L`, money(round2(tc.costs.fuel - nz(last.result.expenses.fuel)))) : ''}
    ${row('Route followed', '100%', s.progressPct + '%', `${s.offRouteEvents} off-route event(s), max ${s.maxDeviationM} m away`)}
    </table></div><p class="note">Average moving speed ${s.avgSpeedKmh ?? '—'} km/h · ${s.fixes} GPS points (${s.rejected} rejected as inaccurate). ${tollNote}${esc(autoNote)}${last && !last.savedId ? ' Press Calculate, then Save analysis, to keep this comparison with the trip.' : ''}</p>`;
}

/* ---------- Booking calendar ----------
   Bookings are kept under their own localStorage key, so they never touch trips/fares/settings data.
   Same-vehicle overlaps are detected; cancelled bookings don't block a vehicle. */
const BK_KEY = 'ivr:bookings:v1';
const BK_STATUS = { PENDING: 'Pending', CONFIRMED: 'Confirmed', ONGOING: 'Ongoing', COMPLETED: 'Completed', CANCELLED: 'Cancelled' };
const BK_COLOR = { PENDING: '#d9822b', CONFIRMED: '#1f4e79', ONGOING: '#7a3fb0', COMPLETED: '#2e8b57', CANCELLED: '#8a8f98' };
const BK = { month: new Date(new Date().getFullYear(), new Date().getMonth(), 1), vehicle: '' };
const p2 = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const dtLocal = d => `${ymd(d)}T${p2(d.getHours())}:${p2(d.getMinutes())}`;
const tShort = s => new Date(s).toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit' });
const dtShort = s => new Date(s).toLocaleString('en-PH', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const bkVeh = b => state.vehicles.find(v => v.id === b.vehicleId)?.name || b.vehicleName || 'Unknown vehicle';
function bkLoad() { try { const a = JSON.parse(localStorage.getItem(BK_KEY) || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } }
function bkSave(list) { try { localStorage.setItem(BK_KEY, JSON.stringify(list)); return true; } catch { toast('Could not save bookings to browser storage.', true); return false; } }
const bkClean = a => (Array.isArray(a) ? a : []).filter(b => b && typeof b === 'object' && typeof b.id === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(b.start) && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(b.end))
  .map(b => ({ ...b, customer: String(b.customer ?? ''), status: BK_STATUS[b.status] ? b.status : 'PENDING' }));   // drop malformed rows, repair bad status
function exportAllBackup() {                                    // app data + bookings in one JSON file
  const data = { ...state, bookings: bkLoad(), exportedAt: new Date().toISOString() };
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })), download: `backup-${ymd(new Date())}.json` });
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const sg = d => (d > 0 ? '+' : d < 0 ? '−' : '') + money(Math.abs(d));
function bkVariance(b) {                                        // projected (snapshot) vs actual costs for one booking; null until actual costs are entered
  const a = b.actual; if (!a || !Object.keys(a).length) return null;
  const p = b.proj || null, exp = Object.values(a).reduce((t, v) => t + nz(v), 0), rev = b.amount !== '' && b.amount != null ? nz(b.amount) : p ? nz(p.rev) : 0;
  return { exp, rev, profit: round2(rev - exp), pExp: p ? nz(p.exp) : null, pProfit: p ? nz(p.profit) : null,
    dExp: p ? round2(exp - nz(p.exp)) : null, dProfit: p ? round2(rev - exp - nz(p.profit)) : null };
}
function bkVarHtml(b) {
  const v = bkVariance(b); if (!v) return '';
  const row = (l, a) => `<div class="kv"><span>${l}</span><b>${a}</b></div>`;
  return row('Actual expenses', money(v.exp)) + (v.pExp === null ? '' : row(`vs. estimate ${money(v.pExp)}`, sg(v.dExp)))
    + row('Actual profit', money(v.profit)) + (v.pProfit === null ? '' : row(`vs. estimate ${money(v.pProfit)}`, sg(v.dProfit)));
}
const bkConflicts = (b, list) => b.status === 'CANCELLED' ? [] : list.filter(o => o.id !== b.id && o.vehicleId === b.vehicleId && o.status !== 'CANCELLED' && o.start < b.end && b.start < o.end);

function bkStyles() {
  if (document.getElementById('bkUx')) return;
  const s = document.createElement('style'); s.id = 'bkUx';
  s.textContent = `.bk-bar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px}.bk-bar h3{margin:0 8px;min-width:150px;text-align:center}.bk-bar .sp{flex:1}
.bk-grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));border:1px solid var(--line,#ddd);border-radius:12px;overflow:hidden}
.bk-dow{padding:6px;text-align:center;font-size:.8rem;font-weight:600;background:color-mix(in srgb,currentColor 6%,transparent)}
.bk-cell{min-height:96px;padding:4px;box-shadow:inset -1px -1px 0 var(--line,#ddd);cursor:pointer;display:flex;flex-direction:column;gap:2px;min-width:0}
.bk-cell.out{opacity:.45}.bk-cell:hover{background:color-mix(in srgb,currentColor 4%,transparent)}
.bk-num{font-size:.8rem;align-self:flex-start;padding:0 6px}.bk-cell.today .bk-num{background:#1f4e79;color:#fff;border-radius:999px}
.bk-chip{display:block;width:100%;text-align:left;font:inherit;font-size:.72rem;padding:2px 5px;border:0;border-left:3px solid var(--c);border-radius:4px;background:color-mix(in srgb,var(--c) 18%,transparent);color:inherit;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}
.bk-chip.x{text-decoration:line-through;opacity:.6}
.bk-more{font:inherit;font-size:.7rem;background:none;border:0;color:inherit;text-decoration:underline;text-align:left;padding:0 2px;cursor:pointer}
.bk-key{display:flex;flex-wrap:wrap;gap:4px 14px;margin-top:10px;font-size:.8rem}.bk-key span{display:inline-flex;align-items:center;gap:5px}.bk-key i{width:10px;height:10px;border-radius:3px;background:var(--c)}
.bk-stats{display:flex;gap:18px;flex-wrap:wrap;margin:0 0 12px}.bk-stats div{display:flex;flex-direction:column;line-height:1.25}.bk-stats small{opacity:.7}.bk-stats b{font-size:1.15rem}
.bk-warn{padding:8px 10px;border-radius:8px;background:color-mix(in srgb,#d9822b 18%,transparent);font-size:.85rem;margin-top:10px}
@media(max-width:640px){.bk-cell{min-height:60px}.bk-chip{font-size:0;height:6px;padding:0;border-left-width:0;background:var(--c)}.bk-more{font-size:.65rem}.bk-bar h3{order:-1;width:100%}}`;
  document.head.appendChild(s);
}

function bookings() {
  bkStyles();
  const v = $('#view'); v.oninput = v.onchange = v.onkeydown = null;           // drop other views' handlers
  const list = bkLoad(), y = BK.month.getFullYear(), m = BK.month.getMonth();
  const lead = new Date(y, m, 1).getDay(), dim = new Date(y, m + 1, 0).getDate(), rows = Math.ceil((lead + dim) / 7);
  const shown = list.filter(b => !BK.vehicle || b.vehicleId === BK.vehicle), today = ymd(new Date()), nowS = dtLocal(new Date());
  const cell = i => {
    const d = new Date(y, m, 1 - lead + i), key = ymd(d);
    const items = shown.filter(b => b.start.slice(0, 10) <= key && key <= b.end.slice(0, 10)).sort((a, b) => a.start.localeCompare(b.start));
    const chips = items.slice(0, 3).map(b => `<button class="bk-chip ${b.status === 'CANCELLED' ? 'x' : ''}" data-edit="${b.id}" style="--c:${BK_COLOR[b.status]}" title="${esc(b.customer)} · ${esc(bkVeh(b))} · ${BK_STATUS[b.status]}">${b.start.slice(0, 10) === key ? tShort(b.start) : '↳'} ${esc(b.customer)} · ${esc(bkVeh(b))}</button>`).join('');
    return `<div class="bk-cell ${d.getMonth() !== m ? 'out' : ''} ${key === today ? 'today' : ''}" data-day="${key}"><span class="bk-num">${d.getDate()}</span>${chips}${items.length > 3 ? `<button class="bk-more" data-day="${key}">+${items.length - 3} more</button>` : ''}</div>`;
  };
  const inMonth = list.filter(b => b.status !== 'CANCELLED' && b.start.slice(0, 7) === `${y}-${p2(m + 1)}`);
  const upcoming = shown.filter(b => b.end >= nowS && ['PENDING', 'CONFIRMED', 'ONGOING'].includes(b.status)).sort((a, b) => a.start.localeCompare(b.start)).slice(0, 10);
  v.innerHTML = `<h2>Bookings</h2>
  <div class="card">
    <div class="bk-bar"><button class="btn sm sec" data-bk="prev" aria-label="Previous month">‹</button><h3>${BK.month.toLocaleString('en-PH', { month: 'long', year: 'numeric' })}</h3><button class="btn sm sec" data-bk="next" aria-label="Next month">›</button>
      <button class="btn sm sec" data-bk="today">Today</button><span class="sp"></span>
      <select id="bkVeh" aria-label="Filter by vehicle"><option value="">All vehicles</option>${state.vehicles.map(x => `<option value="${x.id}" ${x.id === BK.vehicle ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
      <button class="btn sm" data-bk="new">+ New booking</button></div>
    <div class="bk-stats"><div><small>Bookings this month</small><b>${inMonth.length}</b></div><div><small>Quoted this month</small><b>${money(inMonth.reduce((s, b) => s + nz(b.amount), 0))}</b></div><div><small>Deposits received</small><b>${money(inMonth.reduce((s, b) => s + nz(b.deposit), 0))}</b></div></div>
    <div class="bk-grid">${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(d => `<div class="bk-dow">${d}</div>`).join('')}${Array.from({ length: rows * 7 }, (_, i) => cell(i)).join('')}</div>
    <div class="bk-key">${Object.keys(BK_STATUS).map(k => `<span style="--c:${BK_COLOR[k]}"><i></i>${BK_STATUS[k]}</span>`).join('')}</div>
    <p class="note">Click a day to see or add bookings, or click a booking to edit it. Bookings are saved in this browser only — use Export CSV to keep a copy.</p>
    <div class="row"><button class="btn sm sec" data-bk="export">Export CSV</button></div></div>
  <div class="card"><h3>Upcoming</h3>${upcoming.length ? `<div class="table-wrap"><table><tr><th>When</th><th>Customer</th><th>Vehicle</th><th>Trip</th><th>Quote</th><th>Status</th><th></th></tr>
    ${upcoming.map(b => `<tr><td>${dtShort(b.start)} → ${dtShort(b.end)}</td><td>${esc(b.customer)}${b.phone ? `<br><small>${esc(b.phone)}</small>` : ''}</td><td>${esc(bkVeh(b))}</td><td>${esc([b.pickup, b.destination].filter(Boolean).join(' → ')) || '—'}</td><td>${b.amount ? money(b.amount) : '—'}</td>
    <td><span class="badge" style="background:color-mix(in srgb,${BK_COLOR[b.status]} 20%,transparent)">${BK_STATUS[b.status]}</span></td><td><button class="btn sm sec" data-edit="${b.id}">Edit</button></td></tr>`).join('')}</table></div>` : '<p class="empty">No upcoming bookings.</p>'}</div>
  <dialog id="bkDay" class="modal" aria-labelledby="bkDayT"><div class="modal-head"><h3 id="bkDayT"></h3><button type="button" class="btn sm sec" data-close aria-label="Close">Close</button></div><div class="modal-body" id="bkDayBody"></div></dialog>
  <dialog id="bkForm" class="modal" aria-labelledby="bkFormT"><div class="modal-head"><h3 id="bkFormT">Booking</h3><button type="button" class="btn sm sec" data-close aria-label="Close">Close</button></div><div class="modal-body" id="bkFormBody"></div>
    <div class="modal-foot"><button type="button" class="btn danger" id="bkDel" hidden>Delete</button><button type="button" class="btn sec" id="bkMsg">Message sa customer</button><button type="button" class="btn sec" data-close>Cancel</button><button type="button" class="btn" id="bkSave">Save booking</button></div></dialog>`;
  v.onchange = e => { if (e.target.id === 'bkVeh') { BK.vehicle = e.target.value; bookings(); } };
  v.onclick = e => {
    if (e.target.tagName === 'DIALOG') return e.target.close();
    const t = e.target.closest('button');
    if (t) {
      if (t.dataset.close !== undefined) return t.closest('dialog')?.close();
      if (t.dataset.bk === 'prev') { BK.month = new Date(y, m - 1, 1); return bookings(); }
      if (t.dataset.bk === 'next') { BK.month = new Date(y, m + 1, 1); return bookings(); }
      if (t.dataset.bk === 'today') { const n = new Date(); BK.month = new Date(n.getFullYear(), n.getMonth(), 1); return bookings(); }
      if (t.dataset.bk === 'new') return bkForm(null);
      if (t.dataset.bk === 'export') return bkExport(list);
      if (t.dataset.edit) return bkForm(list.find(b => b.id === t.dataset.edit));
      if (t.dataset.day) return bkDay(t.dataset.day, shown);
      if (t.dataset.addday) { $('#bkDay').close(); return bkForm(null, t.dataset.addday); }
      if (t.id === 'bkSave') return bkSubmit();
      if (t.id === 'bkMsg') return showMessage(bkMessage());
      if (t.id === 'bkDel') {
        const id = t.dataset.id; if (!id || !confirm('Delete this booking?')) return;
        bkSave(bkLoad().filter(b => b.id !== id)); toast('Booking deleted.'); return bookings();
      }
    }
    const c = e.target.closest('.bk-cell'); if (c) bkDay(c.dataset.day, shown);
  };
}
function bkDay(key, shown) {
  const items = shown.filter(b => b.start.slice(0, 10) <= key && key <= b.end.slice(0, 10)).sort((a, b) => a.start.localeCompare(b.start));
  $('#bkDayT').textContent = new Date(key + 'T00:00').toLocaleDateString('en-PH', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  $('#bkDayBody').innerHTML = (items.length ? `<div class="table-wrap"><table><tr><th>Time</th><th>Customer</th><th>Vehicle</th><th>Status</th><th></th></tr>
    ${items.map(b => `<tr><td>${dtShort(b.start)} → ${dtShort(b.end)}</td><td>${esc(b.customer)}</td><td>${esc(bkVeh(b))}</td><td>${BK_STATUS[b.status]}</td><td><button class="btn sm sec" data-edit="${b.id}">Edit</button></td></tr>`).join('')}</table></div>` : '<p class="empty">No bookings on this day.</p>')
    + `<div class="row" style="margin-top:12px"><button class="btn" data-addday="${key}">+ Add booking for this day</button></div>`;
  $('#bkDay').showModal();
}
function bkForm(b, day, pre) {
  const act = state.vehicles.filter(x => x.active), sel = b?.vehicleId || BK.vehicle || act[0]?.id || '';
  const vs = (b && !act.some(x => x.id === b.vehicleId) ? [{ id: b.vehicleId, name: bkVeh(b) + ' (inactive)' }] : []).concat(act);
  const d = day || ymd(new Date()), x = b || { id: '', customer: '', phone: '', vehicleId: sel, start: d + 'T08:00', end: d + 'T18:00', pickup: '', destination: '', pkg: Object.keys(PACKAGES)[0], amount: '', deposit: '', status: 'PENDING', notes: '', ...pre };
  $('#bkFormT').textContent = b ? 'Edit booking' : 'New booking';
  const pj = x.proj, tr = b && !x.actual && x.tripId ? state.trips.find(t => t.id === x.tripId) : null, tc = tr?.actual ? trackCosts(tr.actual, tr.input) : null;
  const ac = x.actual || tc?.costs || {};
  const gps = x.track ? `<p class="note">From GPS: ${num(x.track.km, 1)} km${x.track.min != null ? ' · ' + hm(x.track.min) : ''} · ${num(x.track.liters, 1)} L fuel (km ÷ km/L). You can still edit these.</p>`
    : tc ? `<p class="note">Pre-filled from the GPS track (${num(tc.km, 1)} km, ${num(tc.liters, 1)} L). Press Save booking to keep it; you can edit any line.</p>` : '';
  const costs = !b ? '' : `<details class="more" style="margin-top:10px" ${x.status === 'COMPLETED' || x.actual || tc ? 'open' : ''}><summary>Actual trip costs <small>${pj ? 'compared with the saved analysis' : 'no analysis linked'}</small></summary>
    <div class="form" style="margin-top:8px">${Object.entries(EXP_LABELS).map(([k, l]) => `<label>${l}${pj ? ` <small>(est. ${money(pj.expenses?.[k])})</small>` : ''}<input id="bkAx_${k}" type="number" min="0" step="0.01" value="${ac[k] ?? ''}"></label>`).join('')}</div>
    ${gps}<p class="note">Fill these in after the trip. Blank lines count as ${money(0)}. Revenue is the quoted amount above.</p>${bkVarHtml(x)}</details>`;
  $('#bkFormBody').innerHTML = `<div class="form">
    <label>Customer name *<input id="bkCust" value="${esc(x.customer)}"></label>
    <label>Contact number<input id="bkPhone" type="tel" value="${esc(x.phone)}"></label>
    <label>Vehicle *<select id="bkVehSel">${vs.map(o => `<option value="${o.id}" ${o.id === x.vehicleId ? 'selected' : ''}>${esc(o.name)}</option>`).join('')}</select></label>
    <label>Status<select id="bkStat">${Object.entries(BK_STATUS).map(([k, l]) => `<option value="${k}" ${k === x.status ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    <label>Pick-up date &amp; time *<input id="bkStart" type="datetime-local" value="${x.start}"></label>
    <label>Return date &amp; time *<input id="bkEnd" type="datetime-local" value="${x.end}"></label>
    <label>Pick-up place<input id="bkPick" value="${esc(x.pickup)}"></label>
    <label>Destination<input id="bkDest" value="${esc(x.destination)}"></label>
    <label>Package<select id="bkPkg">${Object.entries(PACKAGES).map(([k, p]) => `<option value="${k}" ${k === x.pkg ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}</select></label>
    <label>Quoted amount<input id="bkAmt" type="number" min="0" step="0.01" value="${x.amount}"></label>
    <label>Deposit received<input id="bkDep" type="number" min="0" step="0.01" value="${x.deposit}"></label>
    <label>Notes<input id="bkNotes" value="${esc(x.notes)}"></label></div>${costs}<div id="bkErr" class="bk-warn" hidden></div>`;
  const del = $('#bkDel'); del.hidden = !b; del.dataset.id = b?.id || ''; $('#bkSave').dataset.id = b?.id || ''; $('#bkSave').dataset.trip = x.tripId || ''; $('#bkSave').dataset.proj = x.proj ? JSON.stringify(x.proj) : '';
  $('#bkDay')?.close(); $('#bkForm').showModal();
}
function bkSubmit() {
  const err = m => { const e = $('#bkErr'); e.textContent = m; e.hidden = false; };
  const id = $('#bkSave').dataset.id, list = bkLoad();
  const b = { id: id || Store.uid('b'), customer: $('#bkCust').value.trim(), phone: $('#bkPhone').value.trim(), vehicleId: $('#bkVehSel').value, status: $('#bkStat').value,
    start: $('#bkStart').value, end: $('#bkEnd').value, pickup: $('#bkPick').value.trim(), destination: $('#bkDest').value.trim(), pkg: $('#bkPkg').value,
    amount: $('#bkAmt').value === '' ? '' : +$('#bkAmt').value, deposit: $('#bkDep').value === '' ? '' : +$('#bkDep').value, notes: $('#bkNotes').value.trim() };
  b.vehicleName = state.vehicles.find(v => v.id === b.vehicleId)?.name || '';
  const sv = $('#bkSave').dataset; if (sv.trip) b.tripId = sv.trip; if (sv.proj) { try { b.proj = JSON.parse(sv.proj); } catch { } }
  const old = id && list.find(o => o.id === id); if (old?.track) b.track = old.track;      // keep the GPS summary on the booking
  if (!b.track && sv.trip) { const t = state.trips.find(z => z.id === sv.trip), c = t?.actual && trackCosts(t.actual, t.input); if (c && $('#bkAx_fuel')?.value !== '') b.track = { km: c.km, min: t.actual.actualMin, liters: c.liters, autoFuel: c.costs.fuel ?? null, fuelPrice: nz(t.input.fuelPrice) }; }
  const actual = {}; Object.keys(EXP_LABELS).forEach(k => { const el = $('#bkAx_' + k); if (el && el.value !== '') actual[k] = Math.max(0, +el.value || 0); });
  if (Object.keys(actual).length) b.actual = actual;
  if (!b.customer) return err('Enter the customer name.');
  if (!b.vehicleId) return err('Choose a vehicle (add one under Vehicles first).');
  if (!b.start || !b.end) return err('Enter the pick-up and return date & time.');
  if (b.end <= b.start) return err('Return time must be after the pick-up time.');
  if ((b.amount !== '' && !(b.amount >= 0)) || (b.deposit !== '' && !(b.deposit >= 0))) return err('Amounts must be zero or greater.');
  const cf = bkConflicts(b, list);
  if (cf.length && !confirm(`${b.vehicleName} is already booked at this time:\n\n${cf.map(o => `• ${o.customer}: ${dtShort(o.start)} → ${dtShort(o.end)}`).join('\n')}\n\nSave anyway (double booking)?`)) return;
  const i = list.findIndex(o => o.id === b.id); if (i >= 0) list[i] = b; else list.push(b);
  if (!bkSave(list)) return;
  BK.month = new Date(+b.start.slice(0, 4), +b.start.slice(5, 7) - 1, 1);       // jump to the month of the saved booking
  toast('Booking saved.'); bookings();
}
function bkExport(list) {
  const q = s => `"${String(s ?? '').replace(/"/g, '""')}"`, head = ['Customer', 'Contact', 'Vehicle', 'Pick-up', 'Return', 'Pick-up place', 'Destination', 'Package', 'Quoted', 'Deposit', 'Status', 'Est. expenses', 'Actual expenses', 'Est. profit', 'Actual profit', 'Notes'];
  const rows = list.slice().sort((a, b) => a.start.localeCompare(b.start)).map(b => [b.customer, b.phone, bkVeh(b), b.start.replace('T', ' '), b.end.replace('T', ' '), b.pickup, b.destination, PACKAGES[b.pkg]?.label || b.pkg, b.amount, b.deposit, BK_STATUS[b.status], b.proj?.exp ?? '', bkVariance(b)?.exp ?? '', b.proj?.profit ?? '', bkVariance(b)?.profit ?? '', b.notes].map(q).join(','));
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + [head.map(q).join(','), ...rows].join('\n')], { type: 'text/csv' }));
  a.download = `bookings-${ymd(new Date())}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
(function addBookingsNav() {                                    // adds the nav button even though index.html is unchanged
  const nav = $('#nav'); if (!nav || nav.querySelector('[data-view="bookings"]')) return;
  const ref = nav.querySelector('[data-view="planner"]') || nav.lastElementChild, b = ref.cloneNode(true);
  b.dataset.view = 'bookings'; b.classList.remove('active'); b.removeAttribute('aria-current');
  b.querySelectorAll('svg,img').forEach(x => x.replaceWith(Object.assign(document.createElement('span'), { textContent: '📅' })));
  const leaves = [...b.querySelectorAll('*')].filter(el => !el.children.length);
  if (leaves.length >= 2) { leaves[0].textContent = '📅'; leaves[leaves.length - 1].textContent = 'Bookings'; } else if (leaves.length === 1) leaves[0].textContent = 'Bookings'; else b.textContent = 'Bookings';
  ref.after(b);
})();

go('dashboard');