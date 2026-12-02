// Pure calculation engine. No DOM, no localStorage, no map code. Unit-testable in Node.
const num = (v, d = 0) => (v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : d);
export const round2 = n => Math.round((n + Number.EPSILON) * 100) / 100;

// Package -> matrix column. days: fixed length of the package, or null = operator enters days (rate is per day).
export const PACKAGES = {
  DAY: { label: 'Day tour', key: 'dayTour', days: 1 },
  D2N1: { label: '2D1N', key: 'd2n1', days: 2 },
  D3N2: { label: '3D2N', key: 'd3n2', days: 3 },
  ALLOUT: { label: 'All out (per day)', key: 'allOut', days: null }
};

export function validateVehicle(v) {
  const errs = [];
  if (!String(v.name || '').trim()) errs.push('Vehicle name is required.');
  if (!(num(v.kmPerLiter) > 0)) errs.push('Fuel efficiency (km/L) must be greater than zero.');
  if (!(num(v.capacity) > 0)) errs.push('Passenger capacity must be greater than zero.');
  if (num(v.maintPerKm, -1) < 0) errs.push('Maintenance per km cannot be negative.');
  if (num(v.rateMultiplier, 1) <= 0) errs.push('Rate multiplier must be greater than zero.');
  return errs;
}

export function validateTargetMargin(pct) {
  const d = num(pct, NaN) / 100;
  return Number.isFinite(d) && d >= 0 && d < 1;
}

// Bands have gaps (24 -> 26). A distance in a gap (e.g. 24.6 km) rounds UP to the next band.
// Returns null when km is invalid or exceeds the last band.
export function findBand(matrix, km) {
  const d = num(km, NaN);
  if (!Array.isArray(matrix) || !matrix.length || !(d > 0)) return null;
  const sorted = matrix.slice().sort((a, b) => num(a.to) - num(b.to));
  return sorted.find(b => d <= num(b.to)) || null;
}

// Fare rule precedence:
//   1. Core fare = fare matrix (distance band x package) x vehicle multiplier.
//      Beyond the last band (or with no package) it falls back to base fare + chargeable km x per-km rate.
//   2. Destination rule mode decides how it combines with the core fare:
//      OVERRIDE -> replaces core, ADDITION -> added on top, MINIMUM -> max(core, destination rate)
export function computeFare(rules, vehicle, t) {
  const mult = num(vehicle.rateMultiplier, 1);
  const lines = [];
  let core, coreLabel, band = null, fallback = false;
  const pkg = PACKAGES[t.package];
  if (pkg) band = findBand(rules.matrix, t.chargeableKm);

  if (pkg && band) {
    // Day Tour / 2D1N / 3D2N rates are the total for the whole package. Only "All out" is a per-day rate.
    const perDay = pkg.days === null;
    const days = perDay ? Math.max(1, Math.round(num(t.days, 1))) : 1;
    core = num(band[pkg.key]) * days * mult;
    coreLabel = `${pkg.label} fare, ${band.from}–${band.to} km band` + (perDay ? ` × ${days} day${days > 1 ? 's' : ''}` : '');
  } else {
    fallback = !!pkg; // a package was chosen but the distance is outside the matrix
    core = num(rules.baseFare) * mult + t.chargeableKm * num(rules.perKm) * mult;
    coreLabel = fallback ? 'Per-km fallback fare (distance beyond fare matrix)' : 'Base fare + distance charge';
  }

  const dest = t.destRule;
  if (dest && num(dest.rate) > 0) {
    const d = num(dest.rate) * mult;
    if (dest.mode === 'OVERRIDE') { core = d; coreLabel = `Destination rate "${dest.name}" (override)`; }
    else if (dest.mode === 'MINIMUM' && d > core) { core = d; coreLabel = `Destination minimum fare "${dest.name}"`; }
  }
  lines.push({ label: coreLabel, amount: core });
  if (dest && dest.mode === 'ADDITION' && num(dest.rate) > 0) lines.push({ label: `Destination addition "${dest.name}"`, amount: num(dest.rate) * mult });
  const time = num(t.durationHours) * num(rules.hourlyCharge);
  if (time > 0) lines.push({ label: 'Duration charge', amount: time });
  const stops = num(t.extraStops) * num(rules.extraStopCharge);
  if (stops > 0) lines.push({ label: 'Extra stops', amount: stops });
  const wait = num(t.waitingHours) * num(rules.waitingPerHour);
  if (wait > 0) lines.push({ label: 'Waiting / overtime', amount: wait });
  if (num(rules.otherFee) > 0) lines.push({ label: 'Other fee', amount: num(rules.otherFee) });
  const out = lines.map(l => ({ ...l, amount: round2(l.amount) }));
  return { lines: out, total: round2(out.reduce((s, l) => s + l.amount, 0)), band, fallback };
}

// t: { outboundKm, returnKm, roundTrip, returnPolicy:'BILLED'|'PACKAGE'|'OPERATOR', package, days, durationHours, extraStops, waitingHours,
//      destRule, fuelPrice, driverAllowance, parking, meals, otherExpenses,
//      toll (number|null), tollBilledToCustomer (bool), quotationOverride (number|null), targetMarginPct,
//      actualFuel (number|null: gas money really spent; blank/null = use the km/L estimate) }
export function computeTrip(vehicle, rules, t) {
  const outKm = num(t.outboundKm);
  const retKm = t.roundTrip ? num(t.returnKm, outKm) : 0;
  const operationalKm = outKm + retKm;
  const chargeableKm = outKm + (t.roundTrip && t.returnPolicy === 'BILLED' ? retKm : 0);

  const pkg = PACKAGES[t.package];
  const tripDays = pkg ? (pkg.days ?? Math.max(1, Math.round(num(t.days, 1)))) : Math.max(1, num(t.days, 1));

  const fare = computeFare(rules, vehicle, { ...t, chargeableKm });
  const tollKnown = t.toll !== null && t.toll !== undefined && t.toll !== '';
  const toll = tollKnown ? num(t.toll) : 0;
  const billedToll = tollKnown && t.tollBilledToCustomer ? toll : 0;

  const hasOverride = t.quotationOverride !== null && t.quotationOverride !== undefined && t.quotationOverride !== '';
  const customerRevenue = hasOverride ? num(t.quotationOverride) : round2(fare.total + billedToll);

  const fuelLiters = operationalKm / num(vehicle.kmPerLiter, 1);
  const fuel = computeFuel(operationalKm, vehicle, t.fuelPrice, t.actualFuel);
  const expenses = {
    fuel: fuel.used,
    toll: round2(toll),
    driver: round2(num(t.driverAllowance)),
    maintenance: round2(operationalKm * num(vehicle.maintPerKm)),
    parking: round2(num(t.parking)),
    meals: round2(num(t.meals)),
    other: round2(num(t.otherExpenses) + num(vehicle.fixedDaily) * tripDays)
  };
  const operatingExpenses = round2(Object.values(expenses).reduce((s, v) => s + v, 0));
  const netProfit = round2(customerRevenue - operatingExpenses);
  const marginPct = customerRevenue > 0 ? round2((netProfit / customerRevenue) * 100) : 0;
  const minQuote = validateTargetMargin(t.targetMarginPct) ? round2(operatingExpenses / (1 - num(t.targetMarginPct) / 100)) : null;

  const fareNote = fare.band && pkg
    ? `Fare from matrix: ${pkg.label}, ${fare.band.from}–${fare.band.to} km band (chargeable ${round2(chargeableKm)} km)${num(vehicle.rateMultiplier, 1) !== 1 ? `, vehicle multiplier ×${num(vehicle.rateMultiplier, 1)}` : ''}.`
    : fare.fallback
      ? `Chargeable distance ${round2(chargeableKm)} km is beyond the fare matrix (max ${Math.max(...(rules.matrix || [{ to: 0 }]).map(b => num(b.to)))} km): per-km fallback formula used. Review manually.`
      : 'Fare from base fare + per-km formula (no package selected).';
  return {
    operationalKm: round2(operationalKm), chargeableKm: round2(chargeableKm), fuelLiters: round2(fuelLiters), fuel, tripDays,
    fare, billedToll: round2(billedToll), tollKnown, customerRevenue: round2(customerRevenue),
    expenses, operatingExpenses, netProfit, marginPct, minQuote,
    quoteGap: minQuote === null ? null : round2(customerRevenue - minQuote),
    status: classify(netProfit, marginPct, t.targetMarginPct),
    assumptions: [
      fareNote,
      t.roundTrip ? `Round trip: return leg ${retKm} km; policy = ${t.returnPolicy}.` : 'One-way trip; no return leg included.',
      tollKnown ? (t.tollBilledToCustomer ? 'Toll billed to customer and also counted as an expense.' : 'Toll absorbed by operator (expense only).') : 'Toll data not available — toll excluded from totals.',
      fuel.actual === null
        ? `Fuel is an estimate: ${round2(operationalKm)} km ÷ ${num(vehicle.kmPerLiter, 1)} km/L × fuel price.`
        : `Fuel uses the ACTUAL gas spent (${fuel.actual}) instead of the estimate (${fuel.estimate}).`,
      hasOverride ? 'Customer quotation manually set by operator.' : 'Customer quotation computed from fare rules.'
    ]
  };
}

// Gas calculation. estimate = km / (km per liter) x price per liter.
// actual (optional) = gas money really spent. When given it REPLACES the estimate in expenses, and the
// difference and the implied real km/L are reported so the vehicle's km/L can be corrected.
export function computeFuel(km, vehicle, fuelPrice, actualFuel) {
  const kmpl = num(vehicle.kmPerLiter, 0), price = num(fuelPrice);
  const litersEstimated = kmpl > 0 ? km / kmpl : 0;
  const estimate = round2(litersEstimated * price);
  const hasActual = actualFuel !== null && actualFuel !== undefined && actualFuel !== '' && num(actualFuel, -1) >= 0;
  const actual = hasActual ? round2(num(actualFuel)) : null;
  const litersActual = hasActual && price > 0 ? actual / price : null;
  return {
    estimate, actual, used: hasActual ? actual : estimate,
    litersEstimated: round2(litersEstimated),
    litersActual: litersActual === null ? null : round2(litersActual),
    variance: hasActual ? round2(actual - estimate) : null,
    impliedKmPerLiter: litersActual && litersActual > 0 ? round2(km / litersActual) : null
  };
}

export function classify(netProfit, marginPct, targetPct) {
  if (netProfit <= 0) return 'UNPROFITABLE';
  return marginPct >= num(targetPct) ? 'PROFITABLE' : 'LOW PROFIT';
}

// routes: [{distanceKm, durationMin}]; opts: {fuelPrice, legsMultiplier, toll (number|null), costWeight (0..1)}
export function compareRoutes(routes, vehicle, opts) {
  if (!routes.length) return null;
  // r.toll (already total for the trip) is the route's own detected toll; opts.toll is only a manual fallback for routes without one.
  const manualKnown = opts.toll !== null && opts.toll !== undefined && opts.toll !== '';
  const rows = routes.map((r, i) => {
    const km = r.distanceKm * (opts.legsMultiplier || 1);
    const fuel = (km / vehicle.kmPerLiter) * opts.fuelPrice;
    const rt = r.toll !== null && r.toll !== undefined ? num(r.toll) : (manualKnown ? num(opts.toll) : null);
    return { index: i, distanceKm: r.distanceKm, durationMin: r.durationMin ?? 0, toll: rt, cost: round2(fuel + (rt ?? 0)) };
  });
  const tollKnown = rows.every(r => r.toll !== null);
  const maxCost = Math.max(...rows.map(r => r.cost)), maxTime = Math.max(...rows.map(r => r.durationMin));
  const cw = Math.min(1, Math.max(0, opts.costWeight ?? 0.6)), tw = 1 - cw;
  rows.forEach(r => {
    r.normCost = maxCost > 0 ? r.cost / maxCost : 0;
    r.normTime = maxTime > 0 ? r.durationMin / maxTime : 0;
    r.score = Math.round((cw * r.normCost + tw * r.normTime) * 1000) / 1000;
  });
  const best = key => rows.reduce((a, b) => (b[key] < a[key] ? b : a)).index;
  const costLabel = tollKnown ? 'estimated cost (fuel + toll)' : 'fuel-only estimate (toll not available, so this is NOT a confirmed cheapest route)';
  return {
    rows, weights: { cost: cw, time: tw }, tollKnown,
    fastest: best('durationMin'), lowest: best('cost'), balanced: best('score'),
    reasons: {
      fastest: 'Lowest estimated duration among the returned alternatives.',
      lowest: `Lowest ${costLabel}.`,
      balanced: `Lowest weighted score (cost ${Math.round(cw * 100)}% / time ${Math.round(tw * 100)}%).`
    }
  };
}

// est/act: {fuel,toll,driver,maintenance,parking,meals,other, revenue}
export function varianceReview(est, act) {
  const keys = ['fuel', 'toll', 'driver', 'maintenance', 'parking', 'meals', 'other'];
  const rows = keys.map(k => {
    const e = num(est[k]), a = num(act[k]);
    return { key: k, est: e, act: a, variance: round2(a - e), pct: e > 0 ? round2(((a - e) / e) * 100) : null };
  });
  const largest = rows.reduce((a, b) => (Math.abs(b.variance) > Math.abs(a.variance) ? b : a));
  const estTotal = rows.reduce((s, r) => s + r.est, 0), actTotal = rows.reduce((s, r) => s + r.act, 0);
  return { rows, estTotal: round2(estTotal), actTotal: round2(actTotal), estProfit: round2(num(est.revenue) - estTotal), actProfit: round2(num(act.revenue ?? est.revenue) - actTotal), largest };
}