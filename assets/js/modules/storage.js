// Browser-local persistence. Data belongs to this browser/device only (not a shared database).
import { DEFAULTS, buildMatrix } from './defaults.js';
const KEY = 'ivr:data:v1'; // key name kept so existing saved data is found and migrated, not lost

// v1 -> v2: adds the distance fare matrix. Existing vehicles, trips and settings are kept untouched.
export function migrate(d) {
  if (d && typeof d === 'object' && d.version === 1 && d.fare && typeof d.fare === 'object') {
    if (!Array.isArray(d.fare.matrix)) d.fare.matrix = buildMatrix();
    d.version = 2;
  }
  return d;
}

export function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return structuredClone(DEFAULTS);
    const d = migrate(JSON.parse(raw));
    return validateBackup(d).ok ? d : structuredClone(DEFAULTS);
  } catch { return structuredClone(DEFAULTS); }
}
export function save(state) {
  try { localStorage.setItem(KEY, JSON.stringify(state)); return true; } catch { return false; }
}
export function exportBackup(state) {
  const blob = new Blob([JSON.stringify({ ...state, exportedAt: new Date().toISOString() }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `vehicle-rental-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}
export function validateBackup(d) {
  const errors = [];
  if (!d || typeof d !== 'object') return { ok: false, errors: ['Not a JSON object.'] };
  if (d.version !== DEFAULTS.version) errors.push('Incompatible or missing backup version.');
  if (!d.settings || typeof d.settings !== 'object') errors.push('Missing settings.');
  if (!Array.isArray(d.vehicles)) errors.push('Missing vehicles list.');
  else if (d.vehicles.some(v => !v.id || !(Number(v.kmPerLiter) > 0))) errors.push('A vehicle has an invalid id or fuel efficiency.');
  if (!d.fare || typeof d.fare !== 'object') errors.push('Missing fare rules.');
  else if (!Array.isArray(d.fare.matrix) || d.fare.matrix.some(b => !(Number(b.to) > 0))) errors.push('Missing or invalid fare matrix.');
  if (!Array.isArray(d.trips)) errors.push('Missing trips list.');
  return { ok: errors.length === 0, errors };
}
export const uid = p => p + Math.random().toString(36).slice(2, 9);