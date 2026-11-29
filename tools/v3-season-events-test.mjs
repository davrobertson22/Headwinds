// Demand model v3 seasons must not carry one-off events from the source year.
//
// The v3 profiles (data/demandV3Seasons.js, fitted in Tailwinds by
// tools/demand-audit/v3/fit-v3-seasons.mjs) come from one year of real traffic.
// A closure, opening, flood or suspension in that year was read as a season
// that repeats every year: Adana at x0.04 from September (the airport closed
// in Aug 2024), Tehran routes at x0.3 in October (suspended Iran service),
// Porto Alegre near zero May-Oct (the 2024 floods). The fitter now leaves those
// airports out; this guards the regenerated file.
//
//   node tools/run-tests.mjs v3-season-events
import assert from 'node:assert/strict';
import { setDemandModel, DEMAND_MODEL_LATEST } from '../packages/engine/src/utils/market.js';
import { getSeasonalProfile } from '../packages/engine/src/models/demand.js';
import { SEASONS } from '../packages/engine/src/data/demandV3Seasons.js';

setDemandModel(DEMAND_MODEL_LATEST);

// Routes from the bug report and the other event airports: no month may fall
// to a near-dead level on a year-round trunk route.
const PAIRS = [
  ['IKA', 'RUH'], ['IKA', 'MHD'], ['IKA', 'HND'], ['IKA', 'IST'],
  ['ADA', 'IST'], ['ADA', 'ESB'],
  ['POA', 'GRU'], ['URG', 'POA'], ['RIA', 'GRU'],
  ['QSR', 'FCO'], ['REG', 'FCO'], ['HTY', 'IST'], ['KUO', 'HEL'], ['OGU', 'IST'],
];
for (const [a, b] of PAIRS) {
  const p = getSeasonalProfile(a, b).slice(1);
  const min = Math.min(...p);
  assert.ok(min >= 0.3, `${a}-${b}: month at x${min.toFixed(2)} (${p.map((x) => x.toFixed(2)).join(' ')})`);
}

// Tehran is fitted from too few routes, all disrupted: no fitted profile.
assert.equal(SEASONS.IKA, undefined, 'IKA should fall back to the classic Middle East curve');

// The genuinely seasonal airports keep their seasons (the guard is not a flattener).
assert.ok(Math.min(...SEASONS.HER) < 0.2 && Math.max(...SEASONS.HER) > 1.8, 'Heraklion keeps its summer season');
assert.ok(SEASONS.INN[0] > 2.5 && SEASONS.INN[6] < 0.2, 'Innsbruck keeps its ski season');

console.log(`v3 season events: ${PAIRS.length} routes clear, IKA unfitted, HER/INN seasons intact`);
