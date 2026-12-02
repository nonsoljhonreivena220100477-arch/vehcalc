// Editable data. Vehicles are placeholders for the operator to change, NOT real specs.
// The fare matrix below is the operator's reference table (distance band x package).

// Reference fare matrix. Bands are 25 km wide (1-24, 26-49, 51-74 ... 676-700). The table is linear:
// Day Tour +400, 2D1N +600, 3D2N +700, All Out/day +200 per band. It is stored as explicit rows
// so every cell stays editable in the Fare Matrix screen.
export function buildMatrix() {
  const rows = [];
  for (let n = 0; n < 28; n++) {
    rows.push({
      from: n === 0 ? 1 : 25 * n + 1,
      to: n === 27 ? 700 : 25 * n + 24,
      dayTour: 4000 + 400 * n,
      d2n1: 7300 + 600 * n,
      d3n2: 10000 + 700 * n,
      allOut: 2300 + 200 * n
    });
  }
  return rows;
}

export const DEFAULTS = {
  version: 2,
  settings: {
    businessName: 'Your Business Name', currency: '₱', fuelPrice: 65, targetMarginPct: 20,
    osrmUrl: 'https://router.project-osrm.org', nominatimUrl: 'https://nominatim.openstreetmap.org', costWeight: 0.6
  },
  vehicles: [
    { id: 'v1', name: 'Sample Sedan', category: 'sedan', fuelType: 'Gasoline', kmPerLiter: 13, capacity: 4, maintPerKm: 2.5, tollClass: 'Class 1', fixedDaily: 0, rateMultiplier: 1, active: true },
    { id: 'v2', name: 'Sample MPV', category: 'MPV', fuelType: 'Diesel', kmPerLiter: 10, capacity: 7, maintPerKm: 3.5, tollClass: 'Class 1', fixedDaily: 0, rateMultiplier: 1, active: true },
    { id: 'v3', name: 'Sample Van', category: 'van', fuelType: 'Diesel', kmPerLiter: 8, capacity: 14, maintPerKm: 5, tollClass: 'Class 2', fixedDaily: 300, rateMultiplier: 1, active: true }
  ],
  fare: {
    // Matrix replaces the per-km formula. baseFare/perKm are only a fallback beyond the last band (700 km).
    matrix: buildMatrix(),
    baseFare: 500, perKm: 18, hourlyCharge: 0, extraStopCharge: 200, waitingPerHour: 150, otherFee: 0,
    destinationRules: []
  },
  trips: []
};