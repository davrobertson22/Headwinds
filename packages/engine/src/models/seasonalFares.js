// seasonalFares.js — peak and off-peak fares (docs/seasonal-fares-design.md).
//
// Fares belong to the O&D pair (state.routePricing) and used to be the same
// all year, while demand swings with each pair's own seasonal curve. The
// player now sets two percentages — more in peak months, less off-peak —
// airline-wide, with an override per pair. The game decides which months are
// peak from the pair's curve (the one demand uses), so the player only sets
// the size of the move.
//
//   state.seasonalFares = { peakPct, offPeakPct, byPair: { [pairKey]: { peakPct, offPeakPct } } }
//
// Absent (every save before this, and every airline that never touches it)
// means 0% everywhere: the multiplier is exactly 1 and nothing moves.
//
// Smart AI rivals (smart-rival worlds) raise fares in peak months too, inside
// their own fare bands — see rivalSeasonalMult and demand.js buildCompetitorOffer.
//
// Pure module: no imports from utils/simulation.js or models/demand.js.

/** A month is peak when the pair's seasonal demand is at least this multiple of its average… */
export const PEAK_AT = 1.10;
/** …and off-peak at or below this. Shoulder in between: the base fare. */
export const OFF_PEAK_AT = 0.90;

export const SEASON_PCT_STEP = 5;
export const PEAK_PCT_MAX = 40;
export const OFF_PEAK_PCT_MIN = -40;

/** Smart rivals: what a peak / off-peak month does to their fare multiple.
 *  Peak only. A blanket off-peak cut (0.88 was tried) lost the AI airlines
 *  money in their quiet months, and they shed aircraft to match; their yield
 *  management (rivalBrain.js) already lowers a soft route's fare when, and
 *  only when, the cut pays on that route's own P&L. */
export const RIVAL_PEAK_MULT = 1.10;
export const RIVAL_OFF_PEAK_MULT = 1;

/** The band a month's seasonal demand value falls in. */
export function seasonBand(profileValue) {
  const v = Number(profileValue);
  if (!Number.isFinite(v)) return 'shoulder';
  if (v >= PEAK_AT - 1e-9) return 'peak';
  if (v <= OFF_PEAK_AT + 1e-9) return 'offPeak';
  return 'shoulder';
}

/** The bands of a 1-indexed 12-month profile: [null, band1, …, band12]. */
export function seasonBands(profile) {
  return [null, ...Array.from({ length: 12 }, (_, i) => seasonBand(profile?.[i + 1]))];
}

const step = (v) => Math.round(v / SEASON_PCT_STEP) * SEASON_PCT_STEP;

/** A peak percentage, stepped and clamped (0…+40), or null if unusable. */
export function cleanPeakPct(v) {
  const n = Number(v);
  if (v == null || v === '' || !Number.isFinite(n)) return null;
  return Math.max(0, Math.min(PEAK_PCT_MAX, step(n)));
}
/** An off-peak percentage, stepped and clamped (−40…0), or null if unusable. */
export function cleanOffPeakPct(v) {
  const n = Number(v);
  if (v == null || v === '' || !Number.isFinite(n)) return null;
  return Math.max(OFF_PEAK_PCT_MIN, Math.min(0, step(n)));
}

/** One { peakPct, offPeakPct } setting, cleaned (missing parts are 0). */
export function cleanSeasonSetting(s) {
  if (!s || typeof s !== 'object') return null;
  const peakPct = cleanPeakPct(s.peakPct) ?? 0;
  const offPeakPct = cleanOffPeakPct(s.offPeakPct) ?? 0;
  return { peakPct, offPeakPct };
}

const isZero = (s) => !s || ((s.peakPct ?? 0) === 0 && (s.offPeakPct ?? 0) === 0);

/**
 * A stored state.seasonalFares, cleaned. An airline default of 0/0 is left
 * off; a pair override is kept even at 0/0 (it means "no seasonal fares on
 * this pair" against a non-zero default). Returns null when nothing is set.
 */
export function cleanSeasonalFares(sf) {
  if (!sf || typeof sf !== 'object') return null;
  const out = {};
  const def = cleanSeasonSetting(sf);
  if (def && !isZero(def)) { out.peakPct = def.peakPct; out.offPeakPct = def.offPeakPct; }
  const byPair = {};
  for (const [k, v] of Object.entries(sf.byPair ?? {})) {
    if (typeof k !== 'string' || !/^[A-Z0-9]{3,4}-[A-Z0-9]{3,4}$/.test(k)) continue;
    const c = cleanSeasonSetting(v);
    if (c) byPair[k] = c;
  }
  if (Object.keys(byPair).length) out.byPair = byPair;
  return Object.keys(out).length ? out : null;
}

// ── This airline's settings (module state, like the turn times) ──────────────
// Set at the reducer's door, by the tick, and in workers — the places
// setPlayerTurnTimes is — so every fare read in the app sees this airline's.
let _cfg = null;
let _smartRivals = false;

/** Install a state's seasonal fares and whether its rivals are smart. Cheap. */
export function setSeasonalFares(state) {
  _cfg = state?.seasonalFares ?? null;
  _smartRivals = state?.smartRivalsWorld === true;
}
/** The live settings (or null): an identity a memo can key on. */
export function seasonalFaresTable() { return _cfg; }
/** Is anything set at all? (A fast exit for the common case.) */
export function seasonalFaresActive(cfg = _cfg) { return !!cfg; }

/** The setting a pair runs on: its own override, else the airline's, else 0/0. */
export function seasonSettingFor(pairKey, cfg = _cfg) {
  const own = cfg?.byPair?.[pairKey];
  if (own) return { peakPct: own.peakPct ?? 0, offPeakPct: own.offPeakPct ?? 0, own: true };
  return { peakPct: cfg?.peakPct ?? 0, offPeakPct: cfg?.offPeakPct ?? 0, own: false };
}

/**
 * The fare multiplier a pair charges in a month whose seasonal demand value is
 * `profileValue`: 1 + peakPct/100 in peak months, 1 + offPeakPct/100 off-peak,
 * exactly 1 in shoulder months and whenever nothing is set.
 */
export function seasonalFareMult(pairKey, profileValue, cfg = _cfg) {
  if (!cfg) return 1;
  const band = seasonBand(profileValue);
  if (band === 'shoulder') return 1;
  const s = seasonSettingFor(pairKey, cfg);
  const pct = band === 'peak' ? s.peakPct : s.offPeakPct;
  return pct ? 1 + pct / 100 : 1;
}

/** Smart rivals' seasonal multiple on their fare (1 outside smart-rival worlds). */
export function rivalSeasonalMult(profileValue, smart = _smartRivals) {
  if (!smart) return 1;
  const band = seasonBand(profileValue);
  return band === 'peak' ? RIVAL_PEAK_MULT : band === 'offPeak' ? RIVAL_OFF_PEAK_MULT : 1;
}
export function smartRivalsOn() { return _smartRivals; }
