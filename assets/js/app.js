// UI layer only: renders views and wires events. All math lives in modules/calc.js.
import { computeTrip, compareRoutes, validateVehicle, validateTargetMargin, PACKAGES, round2 } from './modules/calc.js';
import { TOLLWAYS, stations, lookup, dedupeSegs, summarizeToll } from './modules/toll.js';
import { detectTolls, clearTollCache, stats as overpassStats } from './modules/tolldetect.js';
import { buildMatrix } from './modules/defaults.js';
import * as Store from './modules/storage.js';
import { getRoutes, geocode } from './modules/routing.js';
import { Tracker, matchTrack } from './modules/livetrack.js';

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

/* ---------- Navigation ---------- */
$('#nav').addEventListener('click', e => { const b = e.target.closest('button'); if (b) go(b.dataset.view); });
function go(view) {
  currentView = view;
  stopTrackSilently();
  document.querySelectorAll('#nav button').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  if (map) { map.remove(); map = null; }
  killCharts();
  ({ dashboard, planner, vehicles, fares, settings }[view])();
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
  const f = state.fare;
  const fields = [['hourlyCharge', 'Duration charge / hour'], ['extraStopCharge', 'Extra stop charge'], ['waitingPerHour', 'Waiting / overtime per hour'], ['otherFee', 'Other fee'], ['baseFare', 'Fallback base fare (beyond matrix)'], ['perKm', 'Fallback per-km rate (beyond matrix)']];
  $('#view').innerHTML = `<h2>Fare Matrix</h2>
    <div class="card"><h3>Distance fare matrix</h3>
      <p class="note">Price by distance band and package. A distance that falls between bands (e.g. 24.6 km) is charged at the next band up. Day tour, 2D1N and 3D2N are the total price for the whole package; <b>All out</b> is a per-day rate multiplied by the number of days. Distances beyond the last band use the fallback per-km rate below.</p>
      <div class="table-wrap"><table><tr><th>Distance (km)</th>${MATRIX_COLS.map(([, l]) => `<th>${l}</th>`).join('')}</tr>
      ${f.matrix.map((b, i) => `<tr><td>${b.from} – ${b.to}</td>${MATRIX_COLS.map(([k]) => `<td><input data-m="${i}:${k}" type="number" min="0" step="1" value="${b[k]}" style="width:100px"></td>`).join('')}</tr>`).join('')}
      </table></div>
      <div class="row"><button class="btn" id="msave">Save matrix</button><button class="btn danger" id="mreset">Reset matrix to reference table</button></div></div>
    <div class="card"><h3>Other charges</h3><div class="form">${fields.map(([k, l]) => `<label>${l}<input data-k="${k}" type="number" min="0" step="0.01" value="${f[k]}"></label>`).join('')}</div>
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
      f.matrix = next; persist(); toast('Fare matrix saved.');
    }
    if (b.id === 'mreset' && confirm('Replace the whole matrix with the reference table? Your edits to prices will be lost.')) {
      f.matrix = buildMatrix(); persist(); fares(); toast('Matrix reset to reference table.');
    }
    if (b.id === 'fsave') {
      const next = {}; let bad = false;
      document.querySelectorAll('[data-k]').forEach(i => { const v = +i.value; if (!(v >= 0) || i.value === '') bad = true; next[i.dataset.k] = v; });
      if (bad) return toast('All rates must be zero or greater.', true);
      Object.assign(state.fare, next); persist(); toast('Charges saved.');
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
let P = { origin: null, dest: null, routes: [], sel: 0, layers: [], markers: [], tollSegs: [] };
function syncPackage() { const d = $('#days'); if (d) d.disabled = $('#package').value !== 'ALLOUT'; }
function planner() {
  P = { origin: null, dest: null, routes: [], sel: 0, layers: [], markers: [], tollSegs: [] };
  const s = state.settings, active = state.vehicles.filter(v => v.active);
  $('#view').innerHTML = `<h2>Trip Planner</h2>
  <div class="grid g2"><div>
    <div class="card"><h3>1. Trip details</h3><div class="form">
      <label>Origin<input id="origin" placeholder="e.g. Biñan, Laguna"></label>
      <label>Destination<input id="destination" placeholder="e.g. NAIA Terminal 3"></label>
      <label>Vehicle<select id="vehicle">${active.map(v => `<option value="${v.id}">${esc(v.name)} (${v.capacity} seats)</option>`).join('')}</select></label>
      <label>Passengers<input id="pax" type="number" min="1" value="1"></label>
      <label>Package<select id="package">${Object.entries(PACKAGES).map(([k, p]) => `<option value="${k}">${esc(p.label)}</option>`).join('')}</select></label>
      <label>Days (All out only)<input id="days" type="number" min="1" step="1" value="1" disabled></label>
      <label>Trip type<select id="tripType"><option value="one">One-way</option><option value="round">Round trip</option></select></label>
      <label>Return leg policy<select id="returnPolicy"><option value="BILLED">Billed to customer (adds return km to fare band)</option><option value="PACKAGE">Included in package (fare band uses outbound km)</option><option value="OPERATOR" selected>Operator expense (fare band uses outbound km)</option></select></label>
      <label>Extra stops<input id="extraStops" type="number" min="0" value="0"></label>
      <label>Waiting hours<input id="waitingHours" type="number" min="0" step="0.5" value="0"></label>
      <label>Destination rule<select id="destRule"><option value="">None</option>${state.fare.destinationRules.map(d => `<option value="${d.id}">${esc(d.name)} (${d.mode})</option>`).join('')}</select></label>
    </div>
    <div class="row"><button class="btn sec" id="locate">Locate on map</button><button class="btn" id="getRoutes">Get route alternatives</button><button class="btn sec" id="viewRoutes" hidden>View route alternatives</button></div>
    <p class="note">Click the map to set the origin, then the destination. Place search uses OpenStreetMap Nominatim (low-volume use only).</p></div>
    <div class="card"><h3>2. Costs &amp; pricing</h3><div class="form">
      <label>Fuel price / liter<input id="fuelPrice" type="number" min="0" step="0.01" value="${s.fuelPrice}"></label>
      <label>Driver allowance<input id="driver" type="number" min="0" value="0"></label>
      <label>Parking<input id="parking" type="number" min="0" value="0"></label>
      <label>Meals<input id="meals" type="number" min="0" value="0"></label>
      <label>Other expenses<input id="other" type="number" min="0" value="0"></label>
      <label>Toll (blank = not available)<input id="toll" type="number" min="0" placeholder="Not available"></label>
      <label>Toll handling<select id="tollBill"><option value="1">Billed to customer</option><option value="0">Absorbed by operator</option></select></label>
      <label>Target margin %<input id="target" type="number" min="0" max="99.9" value="${s.targetMarginPct}"></label>
      <label>Quotation override (blank = computed)<input id="quote" type="number" min="0"></label>
    </div>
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
  <div class="row"><button class="btn" id="calc">Calculate profitability</button></div>
  <dialog id="resultModal" class="modal wide" aria-labelledby="resTitle">
    <div class="modal-head"><h3 id="resTitle">Profitability &amp; customer quotation</h3><button type="button" class="btn sm sec" data-close aria-label="Close results">Close</button></div>
    <div class="modal-body"><div id="result"></div></div>
    <div class="modal-foot"><button type="button" class="btn sec" data-close>Close</button><button type="button" class="btn" id="saveTrip" disabled>Save analysis</button></div>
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
  $('#view').oninput = e => { if (e.target.id === 'cw') updateRoutesTable(); };
  $('#view').onclick = async e => {
    if (e.target.tagName === 'DIALOG') return e.target.close();   // click on the backdrop
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.close !== undefined) return b.closest('dialog')?.close();
    if (b.id === 'viewRoutes') return openRoutes();
    if (b.id === 'locate') await locate();
    if (b.id === 'getRoutes') await fetchRoutes();
    if (b.id === 'calc') calculate();
    if (b.id === 'saveTrip') saveTrip();
    if (b.id === 'trkStart') await startTrack(false);
    if (b.id === 'trkSim') await startTrack(true);
    if (b.id === 'trkGpx') downloadGpx();
    if (b.id === 'addTollSeg') { P.tollSegs.push({ way: 'slex', a: '', b: '' }); renderTollSegs(); }
    if (b.dataset.rmseg !== undefined) { P.tollSegs.splice(+b.dataset.rmseg, 1); renderTollSegs(); updateToll(); }
    if (b.dataset.pick !== undefined) pickRoute(+b.dataset.pick);
  };
  $('#view').onchange = e => {
    if (e.target.id === 'package') syncPackage();
    if (e.target.dataset.seg !== undefined) {
      const seg = P.tollSegs[+e.target.dataset.seg], f = e.target.dataset.f;
      seg[f] = e.target.value; seg.auto = false;
      if (f === 'way') { seg.a = ''; seg.b = ''; renderTollSegs(); }
      updateToll();
    }
    if (['vehicle', 'tripType'].includes(e.target.id)) updateToll();
    if (['vehicle', 'tripType', 'fuelPrice', 'toll'].includes(e.target.id)) updateRoutesTable();
  };
  syncPackage();
  renderTollSegs();
  updateRoutesTable();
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
}
function initMap() {
  map = L.map('map').setView([14.3, 121.08], 10);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' }).addTo(map);
  map.on('click', e => {
    if (!P.origin) setPoint('origin', e.latlng, 'Pinned origin');
    else setPoint('dest', e.latlng, 'Pinned destination');
  });
}
function setPoint(which, ll, label) {
  P[which] = { lat: ll.lat, lng: ll.lng };
  const id = which === 'origin' ? 'origin' : 'destination';
  if (!$('#' + id).value) $('#' + id).value = label;
  P.markers.push(L.marker(ll).addTo(map).bindPopup(which === 'origin' ? 'Origin' : 'Destination'));
}
function clearMarkers() { P.markers.forEach(m => m.remove()); P.markers = []; }
async function locate() {
  try {
    clearMarkers(); P.origin = P.dest = null;
    const o = $('#origin').value.trim(), d = $('#destination').value.trim();
    if (!o || !d) return toast('Enter both origin and destination.', true);
    const [a, b] = [await geocode(o, state.settings.nominatimUrl), await geocode(d, state.settings.nominatimUrl)];
    setPoint('origin', a, o); setPoint('dest', b, d);
    map.fitBounds([[a.lat, a.lng], [b.lat, b.lng]], { padding: [40, 40] });
  } catch (e) { toast('Place search failed: ' + e.message, true); }
}
async function fetchRoutes() {
  if (!P.origin || !P.dest) await locate();
  if (!P.origin || !P.dest) return;
  syncRouteBtn(); openRoutes();
  $('#routes').innerHTML = 'Requesting routes…';
  try {
    P.routes = await getRoutes([P.origin, P.dest], state.settings.osrmUrl); P.sel = -1; // no auto-pick: the operator chooses 1 of up to 3 routes
    drawRoutes();
    $('#routes').innerHTML = 'Detecting toll entry/exit for each route…';
    clearTollCache(); // every click is a fresh attempt (also resets the Overpass circuit breaker)
    await detectTolls(P.routes);
    selectRouteToll();
  } catch (e) {
    P.routes = []; $('#routes').innerHTML = `<div class="warnbox">Routing unavailable: ${esc(e.message)} Enter a manual distance below to continue with the financial calculation.</div>`;
  }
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
  if (errs.length) { $('#result').innerHTML = ''; return; }
  const r = run(v, i); last = { input: i, result: r, vehicleName: v.name };
  $('#saveTrip').disabled = false;
  const kv = (l, a, c = '') => `<div class="kv ${c}"><span>${l}</span><span>${a}</span></div>`;
  const cmp = state.vehicles.filter(x => x.active).map(x => ({ x, r: run(x, i) }));
  const legs = i.roundTrip ? 2 : 1, driveMin = i.durationMin == null ? null : i.durationMin * legs, waitMin = (i.waitingHours || 0) * 60;
  const timeMain = driveMin == null ? '—' : hm(driveMin + waitMin);
  const timeSub = driveMin == null ? 'Select a route to get travel time' : `${hm(i.durationMin)} per leg${i.roundTrip ? ' × 2' : ''}${waitMin ? ' + ' + hm(waitMin) + ' waiting' : ''}`;
  $('#result').innerHTML = `<div class="rsum">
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
function saveTrip() {
  if (!last) return;
  const id = Store.uid('t'); state.trips.push({ ...structuredClone(last), id, createdAt: Date.now() }); last.savedId = id;
  persist(); toast('Analysis saved locally.');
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
    <label>Nominatim base URL<input data-s="nominatimUrl" value="${esc(s.nominatimUrl)}"></label></div>
    <p class="note">The public OSRM demo server and OSM tile/Nominatim services are for light use only. For production, self-host or use a paid provider.</p>
    <div class="row"><button class="btn" id="ssave">Save settings</button></div></div>
  <div class="card"><h3>Backup</h3><p class="note">Records live in this browser only and are lost if browser data is cleared. Export regularly.</p>
    <div class="row"><button class="btn" id="exp">Export backup (JSON)</button><label class="btn sec" style="flex-direction:row;cursor:pointer">Import backup<input type="file" id="imp" accept=".json,application/json" hidden></label>
    <button class="btn danger" id="reset">Reset to sample data</button></div></div>`;
  $('#view').onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.id === 'ssave') {
      const n = {}; document.querySelectorAll('[data-s]').forEach(i => (n[i.dataset.s] = i.type === 'number' ? +i.value : i.value.trim()));
      if (!validateTargetMargin(n.targetMarginPct) || !(n.fuelPrice >= 0)) return toast('Check fuel price and target margin (0–99.9%).', true);
      Object.assign(state.settings, n); persist(); toast('Settings saved.');
    }
    if (b.id === 'exp') Store.exportBackup(state);
    if (b.id === 'reset' && confirm('Replace ALL local data with sample data?')) { localStorage.removeItem('ivr:data:v1'); state = Store.load(); toast('Reset done.'); settings(); }
  };
  $('#imp').onchange = async e => {
    try {
      const d = Store.migrate(JSON.parse(await e.target.files[0].text())), v = Store.validateBackup(d);
      if (!v.ok) return toast('Import rejected: ' + v.errors[0], true);
      if (!confirm('Importing replaces current local data. Continue?')) return;
      delete d.exportedAt; state = d; persist(); toast('Backup imported.'); settings();
    } catch { toast('Import rejected: not valid JSON.', true); }
  };
}

/* ---------- Live trip navigation (full-screen map, GPS vs planned route) ---------- */
let TRK = null, NAV = null;
const NAV_PLAN = '#7aa7e8', NAV_DONE = '#0a4fc2', NAV_OFF = '#d93025';
const navArrow = (deg, off) => { const c = off ? NAV_OFF : '#1a73e8'; return `<div style="width:40px;height:40px;transform:rotate(${deg || 0}deg);transition:transform .3s"><svg viewBox="0 0 34 34" width="40" height="40"><circle cx="17" cy="17" r="15" fill="${c}" fill-opacity=".2"/><path d="M17 4 L26 27 L17 22 L8 27 Z" fill="${c}" stroke="#fff" stroke-width="2" stroke-linejoin="round"/></svg></div>`; };
function closeNav() { if (NAV) { try { NAV.map.remove(); } catch { } NAV.el.remove(); NAV = null; } }
function stopTrackSilently() { if (TRK) { try { TRK.stop(); } catch { } TRK = null; } closeNav(); }
function setNavFollow(on) {
  if (!NAV) return;
  NAV.follow = on; $('#navRecenter').style.display = on ? 'none' : 'inline-block';
  const last = TRK && TRK.fixes[TRK.fixes.length - 1];
  if (on && last) NAV.map.setView([last.lat, last.lng], Math.max(NAV.map.getZoom(), 16), { animate: true });
}
function openNav(r, sim) {
  closeNav();
  const el = document.createElement('div');
  el.id = 'navOv'; el.style.cssText = 'position:fixed;inset:0;z-index:9999;background:#111;display:flex;flex-direction:column;font-family:inherit';
  el.innerHTML = `
    <div style="background:#1a73e8;color:#fff;padding:calc(10px + env(safe-area-inset-top,0px)) 14px 10px;display:flex;justify-content:space-between;align-items:center;gap:10px">
      <div style="min-width:0"><div style="font-size:12px;opacity:.85">${sim ? 'Simulated trip' : 'Trip in progress'}</div><b style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc($('#destination').value || 'Destination')}</b></div>
      <button id="navClose" aria-label="End trip" style="background:rgba(255,255,255,.2);color:#fff;border:0;border-radius:8px;font-size:20px;padding:4px 12px;cursor:pointer">✕</button></div>
    <div id="navMap" style="flex:1;min-height:0"></div>
    <button id="navRecenter" style="display:none;position:absolute;right:14px;bottom:170px;z-index:10001;background:#fff;color:#1a73e8;border:0;border-radius:24px;padding:10px 16px;font-weight:600;box-shadow:0 2px 8px rgba(0,0,0,.35);cursor:pointer">⌖ Recenter</button>
    <div style="background:#fff;color:#111;padding:12px 16px calc(12px + env(safe-area-inset-bottom,0px));box-shadow:0 -2px 10px rgba(0,0,0,.3)">
      <div id="navStats" style="display:flex;gap:22px;flex-wrap:wrap;align-items:flex-end"><span>Acquiring GPS signal…</span></div>
      <div id="navStatus" style="margin-top:6px;font-size:13px;color:#555"></div>
      <div style="display:flex;gap:10px;margin-top:10px"><button id="navStop" style="flex:1;background:#d93025;color:#fff;border:0;border-radius:10px;padding:12px;font-size:16px;font-weight:600;cursor:pointer">End trip &amp; compare</button></div>
    </div>`;
  document.body.appendChild(el);
  const m = L.map(el.querySelector('#navMap'), { zoomControl: false });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(m);
  L.polyline(r.geometry, { color: '#fff', weight: 12, opacity: 0.9 }).addTo(m);                 // planned route: white casing + blue line
  const plan = L.polyline(r.geometry, { color: NAV_PLAN, weight: 8, opacity: 1 }).addTo(m);
  const a = r.geometry[0], b = r.geometry[r.geometry.length - 1];
  L.circleMarker(a, { radius: 8, color: '#fff', weight: 3, fillColor: '#188038', fillOpacity: 1 }).addTo(m).bindTooltip('Start');
  L.circleMarker(b, { radius: 9, color: '#fff', weight: 3, fillColor: '#d93025', fillOpacity: 1 }).addTo(m).bindTooltip('Destination');
  m.fitBounds(plan.getBounds(), { padding: [40, 40] });
  NAV = { el, map: m, follow: true, first: true, line: null, dot: null, acc: null, sim };
  m.on('dragstart', () => setNavFollow(false));
  el.addEventListener('click', e => {
    const id = e.target.closest('button')?.id;
    if (id === 'navRecenter') setNavFollow(true);
    if (id === 'navStop') finishTrip();
    if (id === 'navClose' && confirm('End this trip and compare with the plan?')) finishTrip();
  });
  setTimeout(() => m.invalidateSize(), 50);
}

function navUpdate(s) {
  if (!NAV || !TRK) return;
  if (s.error) { $('#navStatus').textContent = s.error; return; }
  if (s.done) return finishTrip();                          // simulation reached the destination
  const m = NAV.map, ll = [s.last.lat, s.last.lng], off = s.offRoute;
  const icon = L.divIcon({ className: '', html: navArrow(s.heading, off), iconSize: [40, 40], iconAnchor: [20, 20] });
  if (NAV.dot) { NAV.dot.setLatLng(ll); NAV.dot.setIcon(icon); } else NAV.dot = L.marker(ll, { icon, zIndexOffset: 1000 }).addTo(m);
  if (NAV.acc) { NAV.acc.setLatLng(ll); NAV.acc.setRadius(s.acc || 0); } else NAV.acc = L.circle(ll, { radius: s.acc || 0, color: '#1a73e8', weight: 1, fillOpacity: 0.1, interactive: false }).addTo(m);
  NAV.line ? NAV.line.setLatLngs(TRK.path()) : (NAV.line = L.polyline(TRK.path(), { color: NAV_DONE, weight: 5, opacity: 0.95 }).addTo(m));
  if (NAV.follow) m.setView(ll, NAV.first ? 17 : Math.max(m.getZoom(), 16), { animate: !NAV.first });
  NAV.first = false;
  if (off && !TRK.wasOff && navigator.vibrate) navigator.vibrate([300, 100, 300]);
  TRK.wasOff = off;
  const arrived = s.remainingKm < 0.1 && s.progressPct > 90;
  $('#navStats').innerHTML = `<div><b style="font-size:34px">${Math.round(s.speedKmh || 0)}</b> <small>km/h</small></div>
    <div><b style="font-size:20px">${num(s.remainingKm, 1)} km</b><br><small>${s.etaMin != null ? 'ETA ' + hm(s.etaMin) : 'to go'}</small></div>
    <div><b style="font-size:20px">${num(s.actualKm, 1)} km</b><br><small>driven</small></div>`;
  $('#navStatus').innerHTML = arrived ? '<b style="color:#188038">You have arrived.</b> Press End trip to compare.'
    : off ? `<b style="color:${NAV_OFF}">Off route</b> · ${Math.round(s.devM)} m from the planned route`
    : `On route · GPS ±${Math.round(s.acc || 0)} m`;
}

async function startTrack(sim = false) {
  const r = P.routes[P.sel];
  if (!r) return toast('Get route alternatives and select one first. That route is the plan to compare against.', true);
  stopTrackSilently();
  TRK = new Tracker({ geometry: r.geometry, distanceKm: r.distanceKm, durationMin: r.durationMin }, navUpdate);
  TRK.route = r; TRK.wasOff = false;
  openNav(r, sim);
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

async function finishTrip() {
  if (!TRK) return;
  const s = TRK.stop(), r = TRK.route, path = TRK.path();
  closeNav();                                                 // keep TRK so the GPX can still be downloaded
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
  const row = (l, p, a, d) => `<tr><td>${l}</td><td>${p}</td><td>${a}</td><td>${d}</td></tr>`, sg = v => (v > 0 ? '+' : '') + v, at = s.actualToll;
  const el = $('#trkResult'); if (!el) return;
  el.innerHTML = `<div class="table-wrap"><table><tr><th></th><th>Planned</th><th>Actual (GPS)</th><th>Difference</th></tr>
    ${row('Distance', num(s.plannedKm, 1) + ' km', num(s.actualKm, 1) + ' km', s.deltaPct == null ? '—' : `${sg(s.deltaKm)} km (${sg(s.deltaPct)}%)`)}
    ${row('Time', hm(s.plannedMin), hm(s.actualMin), `${sg(s.deltaMin)} min`)}
    ${row('Toll', s.plannedToll == null ? '—' : money(s.plannedToll), at ? money(at.total) + (at.complete ? '' : ' (partial)') : '—', at && s.plannedToll != null ? money(at.total - s.plannedToll) : '—')}
    ${row('Route followed', '100%', s.progressPct + '%', `${s.offRouteEvents} off-route event(s), max ${s.maxDeviationM} m away`)}
    </table></div><p class="note">Average moving speed ${s.avgSpeedKmh ?? '—'} km/h · ${s.fixes} GPS points (${s.rejected} rejected as inaccurate). ${tollNote}${last && !last.savedId ? ' Press Calculate, then Save analysis, to keep this comparison with the trip.' : ''}</p>`;
}

go('dashboard');