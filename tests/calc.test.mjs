// Run: node tests/calc.test.mjs
import assert from 'node:assert/strict';
import { computeTrip, computeFare, compareRoutes, validateTargetMargin, varianceReview } from '../assets/js/modules/calc.js';

const sedan = { kmPerLiter: 12, maintPerKm: 2, fixedDaily: 0, rateMultiplier: 1 };
const rules = { baseFare: 500, perKm: 20, hourlyCharge: 0, extraStopCharge: 0, waitingPerHour: 0, otherFee: 0 };
const base = { outboundKm: 100, roundTrip: false, fuelPrice: 60, driverAllowance: 500, parking: 0, meals: 0, otherExpenses: 0, toll: null, targetMarginPct: 20 };

// 1. One-way: fuel 100/12*60=500, maint 200, driver 500 => 1200; fare 500+2000=2500
let r = computeTrip(sedan, rules, base);
assert.equal(r.fare.total, 2500); assert.equal(r.operatingExpenses, 1200);
assert.equal(r.netProfit, 1300); assert.equal(r.marginPct, 52); assert.equal(r.minQuote, 1500); assert.equal(r.status, 'PROFITABLE');

// 2. Empty return (operator expense): fare unchanged, fuel + maintenance double
r = computeTrip(sedan, rules, { ...base, roundTrip: true, returnKm: 100, returnPolicy: 'OPERATOR' });
assert.equal(r.fare.total, 2500); assert.equal(r.operationalKm, 200); assert.equal(r.expenses.fuel, 1000); assert.equal(r.expenses.maintenance, 400);

// 3. Return billed => chargeable km 200
r = computeTrip(sedan, rules, { ...base, roundTrip: true, returnKm: 100, returnPolicy: 'BILLED' });
assert.equal(r.fare.total, 4500);

// 4. Toll billed and reimbursed: offsets exactly (profit unchanged)
r = computeTrip(sedan, rules, { ...base, toll: 300, tollBilledToCustomer: true });
assert.equal(r.customerRevenue, 2800); assert.equal(r.expenses.toll, 300); assert.equal(r.netProfit, 1300);

// 5. Toll absorbed: expense only
r = computeTrip(sedan, rules, { ...base, toll: 300, tollBilledToCustomer: false });
assert.equal(r.customerRevenue, 2500); assert.equal(r.netProfit, 1000);

// 6. Statuses
assert.equal(computeTrip(sedan, rules, { ...base, quotationOverride: 1100 }).status, 'UNPROFITABLE');
assert.equal(computeTrip(sedan, rules, { ...base, quotationOverride: 1300 }).status, 'LOW PROFIT');

// 7. Destination modes (normal fare = 2500)
const f = (m, rate = 3000) => computeFare(rules, sedan, { chargeableKm: 100, destRule: { name: 'X', rate, mode: m } }).total;
assert.equal(f('OVERRIDE'), 3000); assert.equal(f('ADDITION'), 5500); assert.equal(f('MINIMUM'), 3000); assert.equal(f('MINIMUM', 1000), 2500);

// 8. Margin validation and zero revenue
assert.ok(validateTargetMargin(0)); assert.ok(!validateTargetMargin(100)); assert.ok(!validateTargetMargin(-1));
assert.equal(computeTrip(sedan, rules, { ...base, quotationOverride: 0 }).marginPct, 0);

// 9. Route comparison: shorter route is slower; toll unknown => flagged as fuel-only
const routes = [{ distanceKm: 50, durationMin: 80 }, { distanceKm: 60, durationMin: 60 }];
let c = compareRoutes(routes, sedan, { fuelPrice: 60, legsMultiplier: 1, toll: null, costWeight: 0.5 });
assert.equal(c.fastest, 1); assert.equal(c.lowest, 0); assert.equal(c.tollKnown, false);
c = compareRoutes([{ distanceKm: 10, durationMin: 10 }, { distanceKm: 10, durationMin: 10 }], sedan, { fuelPrice: 60, toll: null });
assert.ok(Number.isFinite(c.rows[0].score));

// 10. Variance
const v = varianceReview({ fuel: 500, driver: 500, revenue: 2500 }, { fuel: 650, driver: 500, revenue: 2500 });
assert.equal(v.largest.key, 'fuel'); assert.equal(v.largest.variance, 150);
console.log('All calculation tests passed.');
