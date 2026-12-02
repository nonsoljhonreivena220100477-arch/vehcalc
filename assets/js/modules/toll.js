// Class 1 toll reference from "Philippines Expressway Toll Rate Reference 2026" (VAT-inclusive PHP).
// Each row is [exitPlaza, ...values] aligned from the left to `cols` (entry plazas). Verify with TRB before billing.
// Not loaded yet (cells ambiguous in the PDF text): Skyway Stage 3, NAIAX, NLEX Connector, Harbor Link, SLEX "Filinvest" as exit.
const T = (id, name, cols, rows) => ({ id, name, cols, rows });

export const TOLLWAYS = [
  T('slex', 'SLEX / Skyway / MCX',
    ['Buendia', 'Magallanes', 'C-5', 'Bicutan', 'Skyway/NAIAX', 'Sucat', 'Alabang', 'Filinvest', 'MCX', 'Susana Hts', 'San Pedro', 'Southwoods', 'Carmona', 'Mamplasan', 'Sta. Rosa', 'Greenfield', 'Cabuyao', 'Silangan', 'Calamba'],
    [['Bicutan', 72, 49, 49, 0], ['Sucat', 118, 84, 84, 34, 118], ['Alabang', 164, 118, 118, 69, 164, 34],
     ['MCX', 210, 164, 164, 115, 210, 80, 46, 40], ['Susana Hts', 187, 141, 141, 92, 187, 57, 23, 17, 23],
     ['San Pedro', 194, 148, 148, 99, 194, 64, 30, 24, 31, 8], ['Southwoods', 213, 167, 167, 118, 213, 83, 49, 43, 50, 27, 19],
     ['Carmona', 221, 175, 175, 126, 221, 91, 57, 51, 57, 34, 26, 7], ['Mamplasan', 233, 187, 187, 138, 233, 103, 69, 63, 70, 47, 39, 20, 13],
     ['Sta. Rosa', 245, 199, 199, 150, 245, 115, 81, 75, 81, 58, 50, 31, 24, 11], ['Greenfield', 261, 215, 215, 166, 261, 131, 97, 91, 97, 74, 66, 48, 40, 27, 16],
     ['Cabuyao', 271, 225, 225, 176, 271, 141, 107, 101, 107, 84, 77, 58, 50, 38, 26, 10], ['Silangan', 278, 232, 232, 183, 278, 148, 114, 108, 114, 91, 84, 65, 57, 45, 33, 17, 7],
     ['Calamba', 301, 255, 255, 206, 301, 171, 137, 131, 137, 114, 106, 88, 80, 67, 56, 40, 30, 23]]),
  T('star', 'STAR Tollway', ['Calamba', 'Sto. Tomas', 'Tanauan', 'Malvar', 'Sto. Toribio', 'Lipa', 'Ibaan'],
    [['Sto. Tomas', 37], ['Tanauan', 43, 14], ['Malvar', 58, 31, 17], ['Sto. Toribio', 76, 52, 38, 21], ['Lipa', 86, 64, 50, 33, 12],
     ['Ibaan', 114, 97, 83, 66, 45, 33], ['Batangas', 135, 121, 107, 90, 69, 57, 24]]),
  T('calax', 'CALAX', ['Greenfield / Mamplasan', 'Technopark', 'Laguna Blvd.', 'Sta. Rosa / Tagaytay', 'Silang East'],
    [['Laguna Blvd.', 30, 15], ['Sta. Rosa / Tagaytay', 44, 29, 14], ['Silang East', 64, 48, 33, 27], ['Silang Interchange', 81, 66, 51, 45, 17]]),
  T('cavitex', 'CAVITEX / C5 Link', ['Kawit', 'Bacoor / Zapote', 'Parañaque / Sucat', 'Roxas Blvd.', 'Merville'],
    [['Bacoor / Zapote', 103], ['Parañaque / Sucat', 141, 38], ['Roxas Blvd.', 142, 39, 38], ['Taguig', 200, 97, 59, 97, 32]]),
  T('nlex', 'NLEX / SCTEX', ['Balintawak', 'Bocaue', 'Balagtas', 'Sta. Rita', 'Pulilan', 'San Simon', 'San Fernando', 'Mexico', 'Angeles', 'Dau', 'Sta. Ines', 'Tipo / Subic'],
    [['Bocaue', 105], ['Balagtas', 136, 31], ['Tabang', 157, 52, 21], ['Sta. Rita', 164, 59, 28], ['Pulilan', 202, 97, 66, 37],
     ['San Simon', 266, 160, 130, 101, 64], ['San Fernando', 314, 209, 178, 150, 113, 49], ['Mexico', 353, 248, 217, 189, 151, 87, 39],
     ['Angeles', 399, 294, 263, 235, 198, 134, 85, 46], ['Dau', 411, 305, 275, 246, 209, 145, 96, 57, 11],
     ['Sta. Ines', 440, 334, 304, 275, 238, 174, 125, 86, 40, 29], ['Tipo / Subic', 857, 751, 721, 692, 655, 591, 542, 503, 457, 446, 47]]),
  T('tplex', 'TPLEX', ['La Paz', 'Victoria', 'Gerona', 'Paniqui', 'Moncada', 'Carmen', 'Urdaneta', 'Binalonan', 'Pozorrubbio', 'Sison'],
    [['Victoria', 30], ['Gerona', 58, 28], ['Paniqui', 79, 49, 21], ['Moncada', 99, 69, 41, 20], ['Carmen', 164, 134, 106, 85, 65],
     ['Urdaneta', 216, 186, 158, 137, 117, 52], ['Binalonan', 235, 205, 177, 156, 136, 71, 19], ['Pozorrubbio', 270, 240, 212, 191, 171, 106, 54, 35],
     ['Sison', 290, 260, 232, 212, 192, 127, 75, 56, 21], ['Rosario / Baguio', 311, 281, 253, 232, 212, 147, 95, 76, 41, 21]])
];

// Skyway Stage 3 (Buendia -> NLEX Balintawak), Class 1, VAT-inclusive: P264 end to end (TRB: 105 Buendia-Sta. Mesa + 30 + 129 to Balintawak).
// Modelled as one extra SLEX-system station at the Stage 3 north end: fare = (SLEX/Skyway fare to Buendia) + P264.
// Verify the amount with TRB / SMC Skyway before billing; Stage 3 is not in the 2026 PDF this file was built from.
export const SKY3 = { station: 'Skyway 3 / Balintawak', from: 'Buendia', fare: 264 };

export const stations = w => {
  const s = [...new Set([...w.cols, ...w.rows.map(r => r[0])])];
  if (w.id === 'slex') s.push(SKY3.station);
  return s;
};

// Matrices are published one-directional (exit row x entry column); the same fare is assumed for the reverse direction.
// Returns a number, or null when the PDF publishes no direct fare for the pair.
export function lookup(w, a, b) {
  if (a === b) return null;
  if (w.id === 'slex' && (a === SKY3.station || b === SKY3.station)) {
    const other = a === SKY3.station ? b : a;
    if (other === SKY3.station) return null;
    if (other === SKY3.from || other === 'Skyway/NAIAX') return SKY3.fare;   // 'Skyway/NAIAX' is priced like Buendia in this file
    const base = baseLookup(w, other, SKY3.from);
    return base == null ? null : base + SKY3.fare;
  }
  return baseLookup(w, a, b);
}
function baseLookup(w, a, b) {
  const get = (exit, entry) => {
    const r = w.rows.find(x => x[0] === exit), i = w.cols.indexOf(entry);
    const v = r && i >= 0 ? r[i + 1] : undefined;
    return typeof v === 'number' ? v : null;
  };
  return get(b, a) ?? get(a, b);
}

// Sums the fares that ARE known for a route's detected toll segments (route.tollSegs) and reports what is missing.
// Use this in the UI instead of treating "any unresolved segment" as "no toll":
//   const t = summarizeToll(r.tollSegs);
//   t.total      -> known toll so far (PHP)
//   t.complete   -> true only when every detected segment has a fare (then it is safe to rank by total cost)
//   t.missing    -> human-readable list of what could not be priced (show it, e.g. "₱420 + unpriced: NLEX Connector")
// Removes double charging before pricing:
//  1. exact duplicates (same tollway, same plaza pair in either direction) are counted once;
//  2. continuous stretches on the SAME tollway (a->b then b->c, no gap) are merged into one trip a->c, so the shared
//     plaza is never charged as both an exit and a new entry. Unidentified/unpriced segments are left untouched.
// Different tollways that meet at a shared plaza (SLEX Calamba -> STAR Calamba) stay separate: each fare covers its own road only.
export function dedupeSegs(segs = []) {
  const out = [];
  for (const s of segs || []) {
    if (!s) continue;
    const ok = s.way && s.a && s.b && !s.unpriced;
    if (ok && s.a === s.b) continue;                                   // ramp loop, nothing to charge
    if (ok && out.some(o => o.way === s.way && o.a && o.b && ((o.a === s.a && o.b === s.b) || (o.a === s.b && o.b === s.a)))) continue;
    const prev = out[out.length - 1];
    if (ok && prev && prev.way === s.way && prev.a && prev.b && !prev.unpriced) {
      if (prev.b === s.a && prev.a !== s.b) { out[out.length - 1] = { ...prev, b: s.b, merged: true }; continue; }   // a->b + b->c
      if (prev.a === s.b && prev.b !== s.a) { out[out.length - 1] = { ...prev, a: s.a, merged: true }; continue; }   // b->c + a->b
    }
    out.push({ ...s });
  }
  return out;
}

export function summarizeToll(rawSegs = []) {
  let total = 0; const missing = [];
  const segs = dedupeSegs(rawSegs);
  for (const s of segs) {
    const w = TOLLWAYS.find(t => t.id === s.way);
    const fare = w && s.a && s.b ? lookup(w, s.a, s.b) : null;
    if (typeof fare === 'number') total += fare;
    else missing.push(s.unpriced ? `No fare table: ${s.note || 'expressway'}`
      : w ? `${w.name}: ${s.a || '?'} → ${s.b || '?'}${s.a && s.b ? ' (no published fare)' : ' (plaza not identified)'}`
      : `Unidentified expressway${s.note ? ` (${s.note})` : ''}`);
  }
  return { total, complete: missing.length === 0, missing, segments: segs.length, charged: segs };
}