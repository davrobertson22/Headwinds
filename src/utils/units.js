// ── Display units: metric or imperial ───────────────────────────────────────
//
// Discord, 2026-11-29 (tagged tailwinds): a toggle for miles/kilometres,
// feet/metres and pounds/kilograms. The game itself stays metric — data,
// saves and the simulation never see this. Only the text on screen changes,
// and only through these formatters, so a screen that prints "km" by hand is a
// screen that ignores the setting (tools/units-test.mjs looks for them).
//
// Imperial uses statute miles (1.609344 km), feet, pounds and US short tons
// (907.18474 kg) for freight, so weekly tonnages stay readable. Runway lengths
// are stored in feet; metric shows them in metres.

export const UNITS_KEY = 'units_v1';
export const UNITS_EVENT = 'tw:units-changed';

const KM_PER_MI = 1.609344;
const M_PER_FT = 0.3048;
const LB_PER_KG = 2.2046226218;
const SHORT_TON_PER_T = 1.1023113109;

function readStored() {
  try {
    const v = globalThis.localStorage?.getItem(UNITS_KEY);
    if (v === 'metric' || v === 'imperial') return v;
  } catch { /* storage blocked */ }
  return 'metric';
}

let current = readStored();

export function getUnits() { return current; }
export function isImperial() { return current === 'imperial'; }

export function setUnits(u) {
  const next = u === 'imperial' ? 'imperial' : 'metric';
  if (next === current) return;
  current = next;
  try { globalThis.localStorage?.setItem(UNITS_KEY, next); } catch { /* storage blocked */ }
  try { globalThis.dispatchEvent?.(new Event(UNITS_EVENT)); } catch { /* no window */ }
}

export function toggleUnits() { setUnits(isImperial() ? 'metric' : 'imperial'); }

const n0 = (x) => Math.round(Number(x) || 0).toLocaleString();

/** Distance or range, given in km. */
export function distValue(km) { return isImperial() ? (Number(km) || 0) / KM_PER_MI : Number(km) || 0; }
export function distUnit() { return isImperial() ? 'mi' : 'km'; }
export function fmtKm(km) { return `${n0(distValue(km))} ${distUnit()}`; }

/** Speed, given in km/h. */
export function fmtKmh(kmh) { return isImperial() ? `${n0((Number(kmh) || 0) / KM_PER_MI)} mph` : `${n0(kmh)} km/h`; }

/** Runway or other length, given in feet. */
export function fmtFt(ft) { return isImperial() ? `${n0(ft)} ft` : `${n0((Number(ft) || 0) * M_PER_FT)} m`; }

/** Mass, given in kg. */
export function fmtKg(kg) { return isImperial() ? `${n0((Number(kg) || 0) * LB_PER_KG)} lb` : `${n0(kg)} kg`; }

/** Freight mass, given in tonnes. Keeps one decimal below 10. */
export function massValue(t) { return isImperial() ? (Number(t) || 0) * SHORT_TON_PER_T : Number(t) || 0; }
export function massUnit() { return isImperial() ? 'tons' : 't'; }
export function fmtT(t) {
  const v = massValue(t);
  const s = Math.abs(v) < 10 && v !== Math.round(v) ? (+v.toFixed(1)).toLocaleString() : n0(v);
  return `${s} ${massUnit()}`;
}

/** A distance the player typed in the current unit, back to km. */
export function distToKm(v) { return isImperial() ? (Number(v) || 0) * KM_PER_MI : Number(v) || 0; }
