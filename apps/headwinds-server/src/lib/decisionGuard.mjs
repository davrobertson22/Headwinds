// Server-authoritative validation of player decision payloads.
//
// The shared engine reducer trusts economic values (loan terms, reconfigure cost,
// cabin layout) that the SOLO client computes and clamps in its own UI. In
// multiplayer the client is untrusted, so we re-derive / bound those values here
// before the reducer runs. This module is multiplayer-only (imported by
// routes/decisions.mjs); the solo game never touches it, so single-player
// behaviour is unchanged. Values mirror src/components/Finance.jsx so a
// legitimate decision is never rejected. The cabin-refit price is no longer
// mirrored at all: calcReconfCost lives in the engine and the modal, this guard
// and the reducer all call the SAME function, so they cannot drift apart.

import { getAircraftType } from '@tailwinds/engine/data/aircraft.js';
import { getAirport } from '@tailwinds/engine/data/airports.js';
import {
  classSpaceUnits,
  defaultConfig,
  calcReconfCost,
} from '@tailwinds/engine/utils/simulation.js';
import {
  LOAN_MIN_PRINCIPAL, getLoanProduct, loanProductForTerm,
  borrowingCapacity, unencumberedOwnedFleet,
} from '@tailwinds/engine/data/credit.js';
import { MRO_MAX_CERTS_PER_BASE } from '@tailwinds/engine/data/mroBase.js';
import { isLiveryImage } from '@tailwinds/engine/data/customLivery.js';
import { LIVERY_TEMPLATES } from '@tailwinds/engine/data/liveryTemplates.js';
import { BULK_FREQUENCY_BATCH } from '@tailwinds/engine/reducer';
import { GROUND_STATION_MAX_LEVEL } from '@tailwinds/engine/data/groundStation.js';
import { CATERING_SUPPLIER_MAP, CATERING_TERM_MAP } from '@tailwinds/engine/data/cateringContracts.js';
import { sanitizeCateringPlan } from '@tailwinds/engine/data/cateringPlans.js';
import { TRAVEL_PARTNER_MAP } from '@tailwinds/engine/data/travelPartners.js';
import { LABOR_GROUP_MAP, CREW_PER_UNIT } from '@tailwinds/engine/data/labor.js';
import { normalizeLivery, isLiveryShaped } from '@tailwinds/engine/data/livery.js';
import { cleanHex, normalizeAirlineCode } from '@tailwinds/engine/utils/logoBranding.js';
import { HEDGE_DURATIONS, HEDGE_COVERAGES } from '@tailwinds/engine/utils/fuel.js';
import { FUEL_PROGRAMME_MAP } from '@tailwinds/engine/data/fuelProgrammes.js';
import { normalizeStarts, normalizeHubBankSetting, normalizeHold } from '@tailwinds/engine/models/schedule.js';
import { TURN_CLASSES } from '@tailwinds/engine/models/turnTimes.js';
import { CARGO_BULK_YIELD_BATCH, CARGO_BULK_YIELD_MODES, CARGO_BULK_PCT_MIN, CARGO_BULK_PCT_MAX, CARGO_BULK_DELTA_MAX } from '@tailwinds/engine/models/cargoYieldBulk.js';
import { OG_NAME_PATTERN } from './worldService.mjs';

import { setEraPriceYear, setLeaseCycleMult } from '@tailwinds/engine/data/aircraft.js';
import { calendarYear } from '@tailwinds/engine/utils/simulation.js';
import { cycleLeaseMult } from '@tailwinds/engine/models/economyCycle.js';

export class GuardError extends Error {
  constructor(message) {
    super(message);
    this.statusCode = 400;
  }
}

// ── Loans ────────────────────────────────────────────────────────────────────
// This guard used to re-derive its own loan bounds from constants copied out of
// Finance.jsx, and could only ever police the SHAPE of a payload — it had no way
// to know what rate the borrower deserved, so it settled for "at least 3%". The
// engine now prices loans itself (packages/engine/src/data/credit.js) and
// ignores whatever rate the client sends, which means there is nothing left here
// to bound generously: the guard's only job is to fail a bad decision loudly at
// the API boundary instead of silently inside the reducer.

function guardTakeLoan(payload, state) {
  const product = getLoanProduct(payload.productId)
    ?? (payload.termWeeks != null ? loanProductForTerm(payload.termWeeks) : null);
  if (!product) {
    throw new GuardError('That loan product is not on offer.');
  }
  const principal = Math.floor(Number(payload.principal) || 0);
  if (!(principal >= LOAN_MIN_PRINCIPAL)) {
    throw new GuardError('Invalid loan amount.');
  }
  if (product.secured && unencumberedOwnedFleet(state).length === 0) {
    throw new GuardError('You have no unpledged aircraft to secure this against.');
  }
  if (principal > borrowingCapacity(state, product.id)) {
    throw new GuardError('Loan amount exceeds your borrowing capacity.');
  }
  // Only the product and the amount survive. The rate and term are the engine's
  // to decide, so forwarding the client's would be theatre at best.
  return { productId: product.id, principal };
}

// ── Cabin layout (mirror src/components/FleetConfig.jsx) ──────────────────────
// The solo UI enforces that the floor space used by all cabins never exceeds the
// airframe's seat count, and computes the reconfigure cost. Re-derive both here:
// a layout that overflows the airframe is rejected, and the reconfigure cost is
// recomputed from the aircraft's CURRENT config so a client can't send reconfCost:0.
function floorUnits(config) {
  const f = Math.max(0, Math.round(Number(config?.firstClass)     || 0));
  const b = Math.max(0, Math.round(Number(config?.businessClass)  || 0));
  const p = Math.max(0, Math.round(Number(config?.premiumEconomy) || 0));
  const e = Math.max(0, Math.round(Number(config?.economy)        || 0));
  // Floor per seat is product-aware (a 28" pitch fits more, a suite fewer):
  // the engine's helper reads config.products, so pass the config through.
  return f * classSpaceUnits(config, 'firstClass')
       + b * classSpaceUnits(config, 'businessClass')
       + p * classSpaceUnits(config, 'premiumEconomy')
       + e * classSpaceUnits(config, 'economy');
}

function assertConfigFitsAirframe(config, type) {
  const maxSeats = type?.seats ?? 0;
  // +0.001 tolerance for the fractional space multipliers.
  if (floorUnits(config) > maxSeats + 0.001) {
    throw new GuardError('Cabin layout exceeds the aircraft capacity.');
  }
}

function guardConfigureAircraft(payload, state) {
  const target = (state.fleet ?? []).find(a => a.id === payload.aircraftId);
  if (!target) throw new GuardError('Unknown aircraft.');
  const type = getAircraftType(target.typeId);
  const nextConfig = payload.config;
  if (!nextConfig || typeof nextConfig !== 'object') {
    throw new GuardError('Invalid cabin configuration.');
  }
  assertConfigFitsAirframe(nextConfig, type);
  const current = target.config ?? defaultConfig(type?.seats ?? 100);
  // Re-derive the cost server-side; never trust the client's number.
  payload.reconfCost = calcReconfCost(current, nextConfig);
  return payload;
}

function guardConfigureAircraftBulk(payload, state) {
  // One layout applied to N owned tails. Validate the ids (own fleet, ≤200,
  // deduped), fit the shared layout to EACH airframe, and re-derive the TOTAL
  // cost server-side by summing each tail's own refit — never trust the client's
  // number (the reducer charges it once, atomically).
  const ids = guardAircraftIds(payload, state);
  const nextConfig = payload.config;
  if (!nextConfig || typeof nextConfig !== 'object') throw new GuardError('Invalid cabin configuration.');
  const own = state.fleet ?? [];
  let reconfCost = 0;
  for (const id of ids) {
    const target = own.find((a) => a.id === id);
    if (!target) continue;
    const type = getAircraftType(target.typeId);
    assertConfigFitsAirframe(nextConfig, type);
    reconfCost += calcReconfCost(target.config ?? defaultConfig(type?.seats ?? 100), nextConfig);
  }
  return { aircraftIds: ids, config: nextConfig, reconfCost };
}

// Change the cabin of orders still on the queue (one, or every order of a
// type). Only the airline's own undelivered, factory-new orders of ONE type;
// the layout must fit that airframe. The price is the reducer's
// (orderCabinChangeCost against each order's own cabin), never the client's.
function guardSetOrderCabin(payload, state) {
  const raw = Array.isArray(payload.orderIds) ? payload.orderIds : [];
  if (raw.length === 0) throw new GuardError('No orders selected.');
  if (raw.length > 500) throw new GuardError('Too many orders in one batch.');
  const own = new Map((state.pendingOrders ?? []).filter((o) => o && !o.used).map((o) => [o.id, o]));
  const ids = [...new Set(raw.map(String))].filter((id) => own.has(id));
  if (ids.length === 0) throw new GuardError('Unknown order.');
  const typeIds = new Set(ids.map((id) => own.get(id).typeId));
  if (typeIds.size !== 1) throw new GuardError('Orders of one aircraft type only.');
  const config = payload.config;
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new GuardError('Invalid cabin configuration.');
  assertConfigFitsAirframe(config, getAircraftType([...typeIds][0]));
  return { orderIds: ids, config };
}

// Cancel one order or several (bulk cancel). Ids only: the refund is the
// reducer's, worked out from the server's own order book.
function guardCancelOrder(payload) {
  if (Array.isArray(payload.orderIds)) {
    if (payload.orderIds.length > 500) throw new GuardError('Too many orders in one batch.');
    const ids = [...new Set(payload.orderIds.filter(isShortId))];
    if (ids.length === 0) throw new GuardError('No orders selected.');
    return { orderIds: ids };
  }
  if (!isShortId(payload.orderId)) throw new GuardError('Invalid order.');
  return { orderId: payload.orderId };
}

function guardOrderAircraft(payload) {
  // Bound the order size (the reducer also clamps to 100) — reject absurd values early.
  if (payload.quantity != null) {
    const q = Number(payload.quantity);
    if (!Number.isFinite(q) || q < 1) throw new GuardError('Invalid order quantity.');
    payload.quantity = Math.min(100, Math.floor(q));
  }
  // Orders may carry an initial cabin layout; bound it to the airframe.
  if (payload.config && typeof payload.config === 'object') {
    assertConfigFitsAirframe(payload.config, getAircraftType(payload.typeId));
  }
  // Line-fit Wi-Fi is a flag, not a price: the reducer adds wifiInstallCost()
  // itself. Coerce to a real boolean so nothing truthy-but-odd reaches the blob.
  if (payload.hasWifi !== undefined) payload.hasWifi = payload.hasWifi === true;
  // Production lines: the only slot input a client may send is WHERE to start
  // looking. The week, price, premium, line and launch terms are all derived by
  // the reducer — strip anything that looks like an attempt to set them.
  if (payload.slotFromWeek !== undefined) {
    const w = Number(payload.slotFromWeek);
    if (Number.isInteger(w) && w >= 0 && w <= 52 * 1000) payload.slotFromWeek = w;
    else delete payload.slotFromWeek;
  }
  // Priority delivery is a choice, not a price: the reducer works out the fee.
  if (payload.priority !== undefined) payload.priority = payload.priority === true;
  // Preorder terms (deposit, balance, slip) are the reducer's too.
  for (const k of ['deliverAbsWeek', 'lineId', 'slotPremium', 'launch', 'totalPrice',
    'preorder', 'balanceDue', 'delayedWeeks']) delete payload[k];
  // Fleet renewal: the tails these frames replace, one id per frame. The
  // reducer checks each against the airline's own fleet; here, shape only.
  if (payload.replaces !== undefined) {
    const ids = Array.isArray(payload.replaces)
      ? payload.replaces.filter(isShortId).slice(0, 100)
      : [];
    if (ids.length) payload.replaces = ids; else delete payload.replaces;
  }
  if (payload.replaceDisposal !== undefined) payload.replaceDisposal = payload.replaceDisposal === 'keep' ? 'keep' : 'dispose';
  for (const k of ['replacesAircraftId', 'replacesName', 'replacing']) delete payload[k];
  return payload;
}

const isShortId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 80;

// Fleet renewal from the order queue. Whitelisted: nothing but the order, the
// tail (or null to clear) and what happens to it.
function guardSetOrderReplacement(payload) {
  if (!isShortId(payload.orderId)) throw new GuardError('Invalid order.');
  const aircraftId = payload.aircraftId == null ? null : payload.aircraftId;
  if (aircraftId !== null && !isShortId(aircraftId)) throw new GuardError('Invalid aircraft.');
  return { orderId: payload.orderId, aircraftId, disposal: payload.disposal === 'keep' ? 'keep' : 'dispose' };
}

// Two aircraft type ids and a disposal. The pairing is the reducer's
// (planTypeReplacement against the server's own state), so no order or tail
// id from the client is ever trusted here.
function guardSetTypeReplacement(payload) {
  if (!isShortId(payload.orderTypeId)) throw new GuardError('Invalid aircraft type.');
  const fromTypeId = payload.fromTypeId == null ? null : payload.fromTypeId;
  if (fromTypeId !== null && !isShortId(fromTypeId)) throw new GuardError('Invalid aircraft type.');
  return { orderTypeId: payload.orderTypeId, fromTypeId, disposal: payload.disposal === 'keep' ? 'keep' : 'dispose' };
}

// Dispatch. Mutates/returns the payload; throws GuardError (400) on violation.
// ── Stock trades ─────────────────────────────────────────────────────────────
// The economics are already server-authoritative: the reducer prices every
// trade from the server-injected rival view and ignores any price field in the
// payload. The guard's job is shape hygiene — sane ids, integer share counts —
// and stripping fields a crafted client might add hoping a future reducer
// version trusts them.
const STOCK_MAX_SHARES = 100_000_000; // TOTAL_SHARES — one full float

function guardStockTrade(payload) {
  const targetId = payload.targetId;
  if (typeof targetId !== 'string' || targetId.length === 0 || targetId.length > 80) {
    throw new GuardError('Invalid trade target.');
  }
  const shares = Number(payload.shares);
  if (!Number.isFinite(shares) || !Number.isInteger(shares) || shares <= 0 || shares > STOCK_MAX_SHARES) {
    throw new GuardError('Invalid share count.');
  }
  // Whitelist the payload — anything else (pricePerShare, spread overrides,
  // ...) is dropped before the reducer ever sees it.
  return { targetId, shares };
}

// ── Capital actions ──────────────────────────────────────────────────────────
// Shape hygiene only. The price of an issue or a buyback is derived by the reducer
// from the airline's own server-computed share price, and the settlement is
// re-checked against the world float pool inside the decision transaction, so the
// only thing a client may state is HOW MANY shares.
function guardShareCount(payload) {
  const shares = Number(payload.shares);
  if (!Number.isFinite(shares) || !Number.isInteger(shares) || shares <= 0 || shares > STOCK_MAX_SHARES) {
    throw new GuardError('Invalid share count.');
  }
  return { shares };
}

// An IPO carries TWO share counts: newly issued shares and existing founder
// shares sold alongside them. Either may legitimately be zero — a pure sell-down
// issues nothing, a plain listing sells nothing — so this cannot reuse
// guardShareCount, which insists on a positive count. The reducer owns every
// other rule (the 10-35% band on the combined float, whether the founder block
// is big enough, what the pool can absorb); this is shape hygiene only.
function guardIpo(payload) {
  const ok = (n) => Number.isFinite(n) && Number.isInteger(n) && n >= 0 && n <= STOCK_MAX_SHARES;
  const shares          = Number(payload.shares ?? 0);
  const secondaryShares = Number(payload.secondaryShares ?? 0);
  if (!ok(shares) || !ok(secondaryShares) || shares + secondaryShares <= 0) {
    throw new GuardError('Invalid share count.');
  }
  return { shares, secondaryShares };
}

// A payout ratio is a fraction of trailing profit; the reducer clamps it to
// CAPITAL.DIVIDEND_MAX_PAYOUT. Reject nonsense outright so the UI gets a message
// rather than a silent no-op.
function guardDividendPolicy(payload) {
  const payoutRatio = Number(payload.payoutRatio);
  if (!Number.isFinite(payoutRatio) || payoutRatio < 0 || payoutRatio > 1) {
    throw new GuardError('Payout ratio must be between 0 and 1.');
  }
  return { payoutRatio };
}

// ── Gates ────────────────────────────────────────────────────────────────────
// Shape hygiene only: the airport code is the sole legitimate field. The real
// scarcity rules (capacity, 60%/80% caps, lockouts) are enforced against the
// WorldGate ledger inside the decision transaction (see routes/decisions.mjs).
function guardGate(payload) {
  const code = payload.airportCode;
  if (typeof code !== 'string' || code.length < 3 || code.length > 4) {
    throw new GuardError('Invalid airport code.');
  }
  return { airportCode: code.toUpperCase() };
}

function guardScheduleCheck(payload, state) {
  return guardScheduleCheckInner(payload, state);
}

/**
 * A batch's aircraft id list. Bounded because the reducer folds one full pass
 * per id and the whole decision runs inside the write transaction — an
 * unbounded list is a cheap way to hold row locks for a very long time.
 */
function guardAircraftIds(payload, state) {
  const ids = Array.isArray(payload.aircraftIds) ? payload.aircraftIds : [];
  if (ids.length === 0) throw new GuardError('No aircraft selected.');
  // 500, not 200: fleets of 180+ leased tails exist (Discord, 2026-10-01), and
  // "extend every expiring lease" must fit one decision.
  if (ids.length > 500) throw new GuardError('Too many aircraft in one batch.');
  const own = new Set((state.fleet ?? []).map((a) => a.id));
  const clean = [...new Set(ids.map(String))].filter((id) => own.has(id));
  if (clean.length === 0) throw new GuardError('Unknown aircraft.');
  return clean;
}

// Bulk frequency (Routes ▸ select ▸ Flights/wk). Every step is re-checked by
// the reducer through frequencyChangeBlockReason, so this only bounds the
// payload: the airline's own route ids (the reducer folds one guard pass per
// id inside the write transaction — same reason guardAircraftIds caps), a
// known mode, and a value inside the stepper's range. The cap is the engine's
// batch size: the client splits a bigger selection into that many per action
// (bulkFrequencyBatches), so only a forged payload ever meets this refusal.
function guardBulkFrequency(payload, state) {
  const ids = Array.isArray(payload?.routeIds) ? payload.routeIds : [];
  if (ids.length === 0) throw new GuardError('No routes selected.');
  if (ids.length > BULK_FREQUENCY_BATCH) throw new GuardError('Too many routes in one batch.');
  // Passenger and freight alike: Fleet's "Flights/wk" changes a freighter's
  // routes through the same action (the reducer guards each by its own stepper).
  const own = new Set([...(state.routes ?? []), ...(state.cargoRoutes ?? [])].map((r) => r.id));
  const routeIds = [...new Set(ids.map(String))].filter((id) => own.has(id));
  if (routeIds.length === 0) throw new GuardError('Unknown routes.');
  const mode = ['delta', 'set', 'max'].includes(payload?.mode) ? payload.mode : null;
  if (!mode) throw new GuardError('Unknown frequency change.');
  const value = Math.max(-98, Math.min(99, Math.round(Number(payload?.value) || 0)));
  return { routeIds, mode, value };
}

// A programme id from the catalogue and a boolean. Eligibility, the one-off
// cost and the hub requirement are the reducer's (canActivateProgramme).
function guardSetFuelProgramme(payload) {
  const id = payload?.id;
  if (typeof id !== 'string' || !FUEL_PROGRAMME_MAP[id]) {
    throw new GuardError('That fuel programme is not on offer.');
  }
  return { id, active: payload?.active === true };
}

// Tankering mode on one of the airline's own routes. Two values; the sims
// decide week by week whether 'auto' actually carries anything.
function guardSetRouteTankering(payload, state) {
  const id = payload?.routeId;
  const own = [...(state.routes ?? []), ...(state.cargoRoutes ?? [])].some((r) => r?.id === id);
  if (typeof id !== 'string' || !own) throw new GuardError('Unknown route.');
  const mode = payload?.mode === 'auto' ? 'auto' : payload?.mode === 'off' ? 'off' : null;
  if (!mode) throw new GuardError('Tankering is either auto or off.');
  return { routeId: id, mode };
}

// Timetable pins: only this airline's routes, each a clean list of minutes
// into the week (the reducer also clamps to the route's frequency).
function guardSetRouteSchedules(payload, state) {
  const want = payload?.schedules;
  if (!want || typeof want !== 'object' || Array.isArray(want)) throw new GuardError('No schedules.');
  const own = new Map([...(state.routes ?? []), ...(state.cargoRoutes ?? [])].map((r) => [r?.id, r]));
  const ids = Object.keys(want);
  // "Reset all to automatic" names every route at once; a big airline has
  // well over 500. Capped so a forged payload can't be unbounded.
  if (ids.length === 0 || ids.length > 5000) throw new GuardError('Too many routes in one schedule change.');
  const schedules = {};
  for (const id of ids) {
    const v = want[id];
    if (v != null && !Array.isArray(v)) throw new GuardError('A schedule is a list of departure minutes.');
    // A route closed a moment ago (another tab, a poll in flight) is skipped,
    // not a reason to throw away the rest of the change.
    const r = own.get(id);
    if (!r) continue;
    schedules[id] = v == null ? null : normalizeStarts(v.slice(0, 200), r.weeklyFrequency ?? 0);
  }
  if (Object.keys(schedules).length === 0) throw new GuardError('Unknown route.');
  return { schedules };
}

// Holds (peak-hour worlds): only this airline's routes, each time cleaned to a
// 5-minute local time of day (or null for the minimum turnaround). Charters
// don't exist here; the reducer ignores other worlds.
function guardSetRouteHolds(payload, state) {
  if (state?.peakHours !== true) throw new GuardError('Peak hours are not part of this world.');
  const want = payload?.holds;
  if (!want || typeof want !== 'object' || Array.isArray(want)) throw new GuardError('No holds.');
  const own = new Set([...(state.routes ?? []), ...(state.cargoRoutes ?? [])].map((r) => r?.id));
  const ids = Object.keys(want);
  if (ids.length === 0 || ids.length > 5000) throw new GuardError('Too many routes in one change.');
  const holds = {};
  for (const id of ids) {
    if (!own.has(id)) continue;
    const v = want[id];
    if (v != null && typeof v !== 'number') throw new GuardError('A hold is a time of day in minutes.');
    holds[id] = normalizeHold(v);
  }
  if (Object.keys(holds).length === 0) throw new GuardError('Unknown route.');
  return { holds };
}

// Turn times (models/turnTimes.js): known classes only, each a number of
// minutes or null (standard). The reducer steps, clamps and refuses a change
// that would push a tail past its block-hour cap.
const TURN_CLASS_KEYS = new Set(TURN_CLASSES.map((c) => c.key));
function guardSetTurnTimes(payload) {
  const want = payload?.byClass;
  if (!want || typeof want !== 'object' || Array.isArray(want)) throw new GuardError('No turn times.');
  const byClass = {};
  for (const [k, v] of Object.entries(want)) {
    if (!TURN_CLASS_KEYS.has(k)) continue;
    if (v != null && (typeof v !== 'number' || !Number.isFinite(v))) throw new GuardError('A turn time is a number of minutes.');
    byClass[k] = v == null ? null : v;
  }
  if (Object.keys(byClass).length === 0) throw new GuardError('Unknown aircraft class.');
  return { byClass };
}

// One route's own turn: the route must be this airline's.
function guardSetRouteTurn(payload, state) {
  const routeId = payload?.routeId;
  const own = [...(state?.routes ?? []), ...(state?.cargoRoutes ?? [])].some((r) => r?.id === routeId);
  if (typeof routeId !== 'string' || !own) throw new GuardError('Unknown route.');
  const v = payload?.turnMin;
  if (v != null && (typeof v !== 'number' || !Number.isFinite(v))) throw new GuardError('A turn time is a number of minutes.');
  return { routeId, turnMin: v == null ? null : v };
}

// Seasonal fares (models/seasonalFares.js): percentages are numbers (the
// reducer steps and clamps them); pair overrides only for this airline's routes.
const pctOrUndef = (v, what) => {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new GuardError(`The ${what} change is a percentage.`);
  return v;
};
function guardSetSeasonalFares(payload) {
  const peakPct = pctOrUndef(payload?.peakPct, 'peak');
  const offPeakPct = pctOrUndef(payload?.offPeakPct, 'off-peak');
  if (peakPct === undefined && offPeakPct === undefined) throw new GuardError('No seasonal fares.');
  return { ...(peakPct !== undefined ? { peakPct } : {}), ...(offPeakPct !== undefined ? { offPeakPct } : {}) };
}
function guardSetPairSeasonalFares(payload, state) {
  const ids = payload?.routeIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 5000) throw new GuardError('No routes.');
  const own = new Set((state?.routes ?? []).map((r) => r?.id));
  const routeIds = ids.filter((id) => typeof id === 'string' && own.has(id));
  if (routeIds.length === 0) throw new GuardError('Unknown route.');
  const s = payload?.setting;
  if (s == null) return { routeIds, setting: null };
  if (typeof s !== 'object' || Array.isArray(s)) throw new GuardError('A seasonal fare setting is { peakPct, offPeakPct }.');
  return { routeIds, setting: { peakPct: pctOrUndef(s.peakPct, 'peak') ?? 0, offPeakPct: pctOrUndef(s.offPeakPct, 'off-peak') ?? 0 } };
}

// Hub banks: only this airline's designated hubs, each setting cleaned (an
// unusable one means Automatic). Rejected outside a hub-bank world.
function guardSetHubBanks(payload, state) {
  if (state?.hubBanksWorld !== true) throw new GuardError('Hub banks are not part of this world.');
  const want = payload?.banks;
  if (!want || typeof want !== 'object' || Array.isArray(want)) throw new GuardError('No hub banks.');
  const codes = Object.keys(want);
  if (codes.length === 0 || codes.length > 200) throw new GuardError('Too many hubs in one change.');
  const banks = {};
  for (const code of codes) {
    if (state.hubs?.[code]?.tier == null) continue;
    banks[code] = normalizeHubBankSetting(want[code]);
  }
  if (Object.keys(banks).length === 0) throw new GuardError('Not one of your hubs.');
  return { banks };
}

// A real airport code; everything else about a fuel farm is the reducer's.
function guardFarmCode(payload) {
  const code = payload?.code;
  if (typeof code !== 'string' || !getAirport(code)) throw new GuardError('Unknown airport.');
  return { code };
}

function guardScheduleCheckInner(payload, state) {
  const a = (state.fleet ?? []).find((x) => x.id === payload.aircraftId);
  if (!a) throw new GuardError('Unknown aircraft.');
  const checkType = payload.checkType === 'D' ? 'D' : 'C';
  const out = { aircraftId: payload.aircraftId, checkType };
  if (payload.startNow) {
    out.startNow = true;
  } else if (payload.startWeek != null) {
    const w = Number(payload.startWeek);
    if (!Number.isFinite(w) || w < 0) throw new GuardError('Invalid check start week.');
    out.startWeek = Math.floor(w);
  }
  return out;
}

// ── Reserve aircraft (mirror src/components/Fleet.jsx station picker) ────────
// The reducer re-validates idle/in-service and hub ownership; the guard's job
// is payload hygiene: the aircraft must be the airline's own, the base one of
// its own hubs/focus cities, and the payload sanitized to exactly two fields
// (costs are computed server-side from type data — nothing here is priceable).
function guardSetReserve(payload, state) {
  const a = (state.fleet ?? []).find((x) => x.id === payload.aircraftId);
  if (!a) throw new GuardError('Unknown aircraft.');
  const code = String(payload.baseCode ?? '');
  if ((state.hubs ?? {})[code] == null) throw new GuardError('Reserve base must be one of your hubs or focus cities.');
  return { aircraftId: payload.aircraftId, baseCode: code };
}

// ── Jet bases (mirror src/components/Maintenance.jsx build form) ────────────
// The reducer re-validates gates, cash, level progression and certification
// capacity. The guard's job is payload hygiene: a plausible airport code, a
// legal level, and a families array of sane strings — nothing here is priceable
// by the client.
function guardMroBase(payload, { needLevel = false, needFamilies = false } = {}) {
  const code = String(payload.code ?? '').toUpperCase();
  if (code.length < 3 || code.length > 4) throw new GuardError('Invalid airport code.');
  const out = { code };
  if (needLevel) {
    const lvl = Number(payload.level);
    if (!Number.isInteger(lvl) || lvl < 1 || lvl > 3) throw new GuardError('Invalid base level.');
    out.level = lvl;
  }
  if (needFamilies) {
    const fams = Array.isArray(payload.families) ? payload.families : [];
    const clean = [...new Set(fams.filter((f) => typeof f === 'string' && f.length > 0 && f.length <= 40))];
    if (clean.length === 0) throw new GuardError('Certify at least one aircraft family.');
    // The ceiling comes from the engine, not a literal: the build form can now
    // legitimately buy every certification a base can hold, so a guard that
    // drifted below MRO_MAX_CERTS_PER_BASE would reject a legal build.
    if (clean.length > MRO_MAX_CERTS_PER_BASE) throw new GuardError('Too many certifications.');
    out.families = clean;
  }
  return out;
}

// ── Lounges (mirror src/components/Airports.jsx build form) ────────────────
// Nothing here is priceable by the client: LOUNGE_BUILD_COST, the gate
// requirement and the refund all live in the engine and are re-checked by the
// reducer. This is payload hygiene — a plausible airport code and two booleans.
function guardLounge(payload) {
  const code = String(payload.code ?? payload.airportCode ?? '').toUpperCase();
  if (code.length < 3 || code.length > 4) throw new GuardError('Invalid airport code.');
  // Both spellings go through: the reducer reads `code`, and the public news
  // scrubber reads `airportCode` for the feed line.
  return { code, airportCode: code };
}

// ── Ground handling stations ─────────────────────────────────────────────────
// Payload hygiene only: a plausible airport code and a legal level. The capex,
// the gate requirement and the close refund all live in the engine and are
// re-checked by the reducer through canBuildStation/stationCloseRefund, so
// nothing here is priceable by the client.
function guardGroundStation(payload, { needLevel = false } = {}) {
  const code = String(payload.code ?? payload.airportCode ?? '').toUpperCase();
  if (code.length < 3 || code.length > 4) throw new GuardError('Invalid airport code.');
  const out = { code };
  if (needLevel) {
    const lvl = Number(payload.level);
    if (!Number.isInteger(lvl) || lvl < 1 || lvl > GROUND_STATION_MAX_LEVEL) {
      throw new GuardError('Invalid station level.');
    }
    out.level = lvl;
  }
  return out;
}

// ── Catering contracts ───────────────────────────────────────────────────────
// A contract costs no cash to sign, and the rate comes from the world book the
// reducer reads off the calendar — never from the payload. The guard checks the
// supplier and term exist; the reducer enforces the one-per-coverage rule.
// Service plans: only in a custom-catering world. The plan is cleaned to the
// engine's own shape here (unknown items dropped, prices clamped), so nothing
// a client invents reaches the airline's state; routeIds must be its own.
function guardSaveCateringPlan(payload, state) {
  if (state?.cateringPlansWorld !== true) throw new GuardError('Service plans are not part of this world.');
  const plan = sanitizeCateringPlan(payload?.plan);
  if (!plan) throw new GuardError('That plan is not valid.');
  const own = new Set((state?.routes ?? []).map(r => r.id));
  const routeIds = Array.isArray(payload?.routeIds)
    ? payload.routeIds.slice(0, 5000).map(String).filter(id => own.has(id)) : [];
  return routeIds.length ? { plan, routeIds } : { plan };
}

function guardDeleteCateringPlan(payload, state) {
  if (state?.cateringPlansWorld !== true) throw new GuardError('Service plans are not part of this world.');
  const id = String(payload?.id ?? '');
  if (!state?.cateringPlans?.[id]) throw new GuardError('Unknown service plan.');
  return { id };
}

function guardSignCatering(payload) {
  const supplierId = String(payload.supplierId ?? '');
  if (!CATERING_SUPPLIER_MAP[supplierId]) throw new GuardError('Unknown catering supplier.');
  const years = Number(payload.years);
  if (!CATERING_TERM_MAP[years]) throw new GuardError('Pick a 1, 3 or 5 year term.');
  return { supplierId, years };
}

function guardBreakCatering(payload) {
  const id = String(payload.id ?? '');
  if (!id || id.length > 80) throw new GuardError('Invalid contract.');
  return { id };
}

// ── Travel partnerships ──────────────────────────────────────────────────────
// Only the partner id comes from the client. The fee comes from the world book
// the reducer reads off the calendar, and the reducer (canSignTravelPartner)
// enforces the world flag, the reputation gate, the 5-year cooldown and cash.
function guardTravelPartnerId(payload, { allowAll = false } = {}) {
  const partnerId = String(payload.partnerId ?? '');
  if (allowAll && partnerId === 'all') return partnerId;
  if (!TRAVEL_PARTNER_MAP[partnerId]) throw new GuardError('Unknown travel partner.');
  return partnerId;
}

function guardLoungePolicy(payload) {
  const out = {};
  if (payload.loyaltyAccess  !== undefined) out.loyaltyAccess  = !!payload.loyaltyAccess;
  if (payload.allianceAccess !== undefined) out.allianceAccess = !!payload.allianceAccess;
  if (Object.keys(out).length === 0) throw new GuardError('Nothing to change.');
  return out;
}

// Shared by ADD_BASE_CERTIFICATION and REMOVE_BASE_CERTIFICATION — identical
// payload shape, and the reducer prices (or does not price) each one itself.
function guardBaseCertification(payload) {
  const out = guardMroBase(payload);
  const fam = String(payload.familyId ?? '');
  if (!fam || fam.length > 40) throw new GuardError('Invalid aircraft family.');
  out.familyId = fam;
  return out;
}

function guardPartsPool(payload) {
  const out = guardMroBase(payload);
  const pool = Number(payload.pool);
  if (!Number.isFinite(pool)) throw new GuardError('Invalid parts pool.');
  out.pool = pool;   // the reducer clamps to the legal band
  return out;
}

// ── Fuel hedging ─────────────────────────────────────────────────────────────
// A hedge costs no cash, so the only thing standing between a forged payload and
// the airline's fuel bill is this guard and the reducer's own bounds check. Both
// exist: coverage is a fraction of the fuel bill and a negative one used to make
// the whole bill negative (see the note in utils/fuel.js).
function guardBuyHedge(payload) {
  const opt = HEDGE_DURATIONS.find(o => o.id === payload?.durationId);
  if (!opt) throw new GuardError('That hedge term is not on offer.');
  const coverage = Number(payload?.coverage);
  if (!HEDGE_COVERAGES.includes(coverage)) {
    throw new GuardError('That hedge coverage is not on offer.');
  }
  return { durationId: opt.id, coverage };
}

// Early close of a live hedge. The reducer prices the settlement itself from
// the airline's own state (hedgeUnwindDollars — the desk's curve, the stored
// lock, this week's bill) and refuses unknown, expired or unaffordable exits;
// the guard's only job is to make sure the id is a plain string, so a payload
// object can never reach `.find(h => h.id === action.id)` and match by
// reference tricks or coerce to something odd.
function guardUnwindHedge(payload) {
  const id = payload?.id;
  if (typeof id !== 'string' || !id || id.length > 64) {
    throw new GuardError('That hedge contract could not be found.');
  }
  return { id };
}

// ── Freight rates ────────────────────────────────────────────────────────────
// The cargo yield is a $/tonne-km price the client states, and the reducer used
// to store `Math.max(0.01, Number(action.yieldPrice))` — which NaN sails
// straight through, because Math.max(0.01, NaN) is NaN. A yieldPrice of 'abc'
// therefore put NaN on the lane, and the first weekly tick multiplied it through
// revenue and left the airline's cash at NaN: a one-request bank wipe, and
// (since NaN spreads) an unrecoverable blob. The reducer now refuses a
// non-numeric rate outright; this is the boundary half, so a malformed request
// gets a 400 with a sentence instead of a silent refusal.
//
// The frequency gets the same treatment where it is present: the reducer floors
// it at 1, so a forged 1e9 would otherwise be accepted and then clamped by slot
// and block-hour maths that were never meant to police a hostile input.
const CARGO_YIELD_MAX = 1_000;      // $/tonne-km; reference yields are < $1
const CARGO_FREQ_MAX  = 1_000;      // departures/wk; slot caps bite far below this

function assertCargoYield(v) {
  const y = Number(v);
  if (!Number.isFinite(y) || y <= 0 || y > CARGO_YIELD_MAX) {
    throw new GuardError('Freight rate must be a positive $/tonne-km figure.');
  }
  return y;
}

function guardAddCargoRoute(payload) {
  const out = { ...payload };
  // The rate is OPTIONAL — omitted, the reducer prices the lane at its reference
  // yield, which is the documented contract for the field. Supplied, it must be
  // a real price.
  if (payload.yieldPrice !== undefined) out.yieldPrice = assertCargoYield(payload.yieldPrice);
  if (payload.weeklyFrequency !== undefined) {
    const f = Number(payload.weeklyFrequency);
    if (!Number.isFinite(f) || f <= 0 || f > CARGO_FREQ_MAX) {
      throw new GuardError('Invalid weekly frequency.');
    }
    out.weeklyFrequency = Math.floor(f);
  }
  return out;
}

function guardUpdateCargoYield(payload) {
  return {
    routeId: String(payload.routeId ?? ''),
    yieldPrice: assertCargoYield(payload.yieldPrice),
  };
}

// Freight mass pricing. The airline's own freight routes only, one batch at a
// time, and a change the reducer can store: a % or $ step inside its clamp
// band, a real rate for 'set', nothing for 'reference' (the reducer reads the
// lane's own rate).
function guardBulkCargoYield(payload, state) {
  const ids = Array.isArray(payload?.routeIds) ? payload.routeIds : [];
  if (ids.length === 0) throw new GuardError('No freight routes selected.');
  if (ids.length > CARGO_BULK_YIELD_BATCH) throw new GuardError('Too many routes in one batch.');
  const own = new Set((state.cargoRoutes ?? []).map((r) => r.id));
  const routeIds = [...new Set(ids.map(String))].filter((id) => own.has(id));
  if (routeIds.length === 0) throw new GuardError('Unknown freight routes.');
  const mode = CARGO_BULK_YIELD_MODES.includes(payload?.mode) ? payload.mode : null;
  if (!mode) throw new GuardError('Unknown freight rate change.');
  if (mode === 'reference') return { routeIds, mode, value: 0 };
  if (mode === 'set') return { routeIds, mode, value: assertCargoYield(payload.value) };
  if (mode === 'delta') {
    const d = Number(payload?.value);
    if (!Number.isFinite(d)) throw new GuardError('Freight rate step must be a $/tonne-km figure.');
    return { routeIds, mode, value: Math.max(-CARGO_BULK_DELTA_MAX, Math.min(CARGO_BULK_DELTA_MAX, d)) };
  }
  const pct = Number(payload?.value);
  if (!Number.isFinite(pct)) throw new GuardError('Freight rate change must be a percentage.');
  return { routeIds, mode, value: Math.max(CARGO_BULK_PCT_MIN, Math.min(CARGO_BULK_PCT_MAX, pct)) };
}

// ── Branding ────────────────────────────────────────────────────────────────
// The solo client downscales every uploaded logo to a 128×128 PNG data URL
// (src/utils/logoImage.js) — a few tens of kB. The multiplayer client is
// untrusted, and until this guard existed anything up to Fastify's 1 MB body
// limit could be smuggled in as `customLogo`. Since 2026-08-24 the logo lands
// in its own Airline column (lib/logoColumn.mjs) rather than being re-written
// with the blob every tick, but a megabyte of forged "logo" is still a
// megabyte on every full state read — bound it here at the API boundary.
// 192 kB of data-URL is ~144 kB of image: several times the largest legitimate
// 128×128 PNG, so a real upload is never rejected.
const LOGO_DATAURL_MAX_CHARS = 196_608;
function guardAutoReplace(payload) {
  // "Replace leavers automatically" toggle. The rehiring itself runs in the
  // engine after each tick through HIRE_CREW's own cost and cash checks, so the
  // payload is only a real group id and a boolean.
  const group = String(payload.group ?? '');
  if (!LABOR_GROUP_MAP[group]) throw new GuardError('Unknown crew group.');
  return { group, enabled: payload.enabled === true };
}

function guardAutoStaff(payload) {
  // "Keep me fully staffed": one boolean for the whole airline. The hiring runs
  // in the engine through HIRE_CREW's own cost and cash checks.
  return { enabled: payload.enabled === true };
}

function guardAutoRelease(payload) {
  // "Release staff above my reserve level": one boolean. The releases run in
  // the engine after each tick through RELEASE_CREW, which pays the severance.
  return { enabled: payload.enabled === true };
}

function guardReserveTarget(payload) {
  // A group's reserve level, as a fraction of its requirement. The reducer
  // clamps to its own maximum; this only keeps a non-number out of the blob.
  const group = String(payload.group ?? '');
  if (!LABOR_GROUP_MAP[group]) throw new GuardError('Unknown crew group.');
  const target = Number(payload.target);
  if (!Number.isFinite(target) || target < 0 || target > 1) throw new GuardError('Invalid reserve level.');
  return { group, target };
}

function guardReleaseCrew(payload) {
  // Let spare staff go. The reducer releases only people above the requirement
  // and computes the severance itself, so the payload is a group and a count
  // of people, bounded like a hire.
  const group = String(payload.group ?? '');
  if (!LABOR_GROUP_MAP[group]) throw new GuardError('Unknown crew group.');
  const bodies = Math.floor(Number(payload.bodies));
  if (!Number.isFinite(bodies) || bodies < 1) throw new GuardError('Invalid number of staff to release.');
  return { group, bodies: Math.min(5000 * (CREW_PER_UNIT[group] ?? 1), bodies) };
}

function guardPayIndexed(payload) {
  // Wage lock: a real group id and a boolean. Anything but literal true unlocks.
  const group = String(payload.group ?? '');
  if (!LABOR_GROUP_MAP[group]) throw new GuardError('Unknown crew group.');
  return { group, indexed: payload.indexed === true };
}

function guardCancelRecruiting(payload) {
  // Refund the recruiting queue. The reducer computes the refund from the queue
  // it holds, so the payload is only the group id.
  const group = String(payload.group ?? '');
  if (!LABOR_GROUP_MAP[group]) throw new GuardError('Unknown crew group.');
  return { group };
}

function guardHireCrew(payload) {
  // Crew pipeline (A7). The reducer re-derives the training cost itself and
  // refuses an unaffordable or unknown-group hire, so this is a boundary bound:
  // a real group id and a sane batch size. 500 narrowbody-equivalents is far
  // past any legitimate one-click hire and keeps a forged number out of the blob.
  const group = String(payload.group ?? '');
  if (!LABOR_GROUP_MAP[group]) throw new GuardError('Unknown crew group.');
  // TWO wire formats, exactly as the reducer documents them: `bodies` is PEOPLE
  // (what the staffing card sends and what a player typing a number means) and
  // `count` is the engine's narrowbody-equivalent unit (playbot, older clients,
  // tests). This guard read only `count`, so every hire the screen sent arrived
  // as NaN and came back "Invalid number of crew to hire" — hiring was impossible
  // in multiplayer. Forward whichever key the client used; never synthesise the
  // other, or a pre-`bodies` client's count:5 would change meaning.
  if (payload.bodies != null) {
    const bodies = Math.floor(Number(payload.bodies));
    if (!Number.isFinite(bodies) || bodies < 1) throw new GuardError('Invalid number of crew to hire.');
    // Same ceiling as `count`, expressed in people: 500 narrowbody-equivalents.
    return { group, bodies: Math.min(500 * (CREW_PER_UNIT[group] ?? 1), bodies) };
  }
  const count = Math.floor(Number(payload.count));
  if (!Number.isFinite(count) || count < 1) throw new GuardError('Invalid number of crew to hire.');
  return { group, count: Math.min(500, count) };
}

// Uploaded livery (engine data/customLivery.js): one template's painted side
// view, or null to remove it. Lands in its own column (lib/logoColumn.mjs)
// and is served to every player in the world as /liveries/<id>/<template>,
// so refuse anything that is not a raster within budget — an SVG would be a
// document on the API origin. The six-type limit is the reducer's (it needs
// the stored map); here only the shape.
function guardCustomLivery(payload) {
  const templateId = payload?.templateId;
  if (typeof templateId !== 'string' || !Object.hasOwn(LIVERY_TEMPLATES, templateId)) {
    throw new GuardError('That aircraft has no livery template.');
  }
  const image = payload.image ?? null;
  if (image !== null && !isLiveryImage(image)) {
    throw new GuardError('That livery image could not be used — please upload a PNG, JPG or WebP under 256 KB.');
  }
  return { templateId, image };
}

function guardBranding(payload) {
  const out = {};
  if (typeof payload.airlineName === 'string') {
    const name = payload.airlineName.trim();
    // The reserved ✈ OG / 🛠 DEV / ♥ SUPPORTER badges are filtered at join (worldService's
    // OG_NAME_PATTERN). Enforce the SAME filter on the in-game rename path — a
    // clean join could otherwise SET_BRANDING itself to "[DEV] Official Support"
    // and that name reaches every rival view, the news feed and the DM directory.
    // Also cap the length: the DB column is 40 chars, but the state blob would
    // otherwise persist any length up to the body limit and echo it back.
    if (OG_NAME_PATTERN.test(name)) {
      throw new GuardError('That airline name imitates a reserved ✈ OG / 🛠 DEV / ♥ SUPPORTER badge — please choose another.');
    }
    out.airlineName = name.slice(0, 40);
  }
  if (typeof payload.logoId === 'string')      out.logoId = payload.logoId.slice(0, 40);
  if (typeof payload.logoColor === 'string')   out.logoColor = payload.logoColor.slice(0, 32);
  // Tile colour and airline code: forwarded only when sent (same contract as
  // customLogo). null clears; anything that isn't a hex colour / a valid
  // two-character code is a malformed request rather than something to store.
  // Whether ANOTHER PLAYER already has the look or the code is checked in
  // routes/decisions.mjs, which has the rival view this guard does not.
  if ('logoBg' in payload) {
    if (payload.logoBg == null) out.logoBg = null;
    else if (cleanHex(payload.logoBg)) out.logoBg = cleanHex(payload.logoBg);
    else throw new GuardError('That tile colour could not be read — please pick it again.');
  }
  if ('airlineCode' in payload) {
    if (payload.airlineCode == null || payload.airlineCode === '') out.airlineCode = null;
    else if (normalizeAirlineCode(payload.airlineCode)) out.airlineCode = normalizeAirlineCode(payload.airlineCode);
    else throw new GuardError('An airline code is two characters: letters, or a letter and a digit (like QF or 9W).');
  }
  // `'customLogo' in action` is the reducer's contract: only forward the key
  // when the client sent one, so a name-only rebrand never touches the logo.
  if ('customLogo' in payload) {
    const logo = payload.customLogo;
    if (logo == null) {
      out.customLogo = null;
    } else {
      if (typeof logo !== 'string' || !logo.startsWith('data:image/')) {
        throw new GuardError('The uploaded logo could not be used — please re-upload it.');
      }
      if (logo.length > LOGO_DATAURL_MAX_CHARS) {
        throw new GuardError('That logo image is too large — please re-upload it.');
      }
      out.customLogo = logo;
    }
  }
  // Uploaded tail (TailPicker): same contract and the same column treatment
  // (lib/logoColumn.mjs). The client sends a fin-shaped raster no bigger
  // than the logo's budget; an SVG is refused at serve time, so refuse it here.
  if ('customTail' in payload) {
    const tail = payload.customTail;
    if (tail == null) {
      out.customTail = null;
    } else {
      if (typeof tail !== 'string' || !/^data:image\/(png|jpeg|webp);base64,/i.test(tail)) {
        throw new GuardError('The uploaded tail could not be used — please re-upload it.');
      }
      if (tail.length > LOGO_DATAURL_MAX_CHARS) {
        throw new GuardError('That tail image is too large — please re-upload it.');
      }
      out.customTail = tail;
    }
  }
  // Livery: same contract as customLogo — forwarded only when the client sent
  // the key. null clears; an object is normalised here (valid hex colours and a
  // known style, nothing else survives) so a forged livery can neither smuggle
  // bytes into the blob nor reach rival views unvalidated. Anything else is a
  // malformed request, not a livery.
  if ('livery' in payload) {
    const l = payload.livery;
    if (l === null) out.livery = null;
    else if (isLiveryShaped(l)) out.livery = normalizeLivery(l, typeof payload.logoColor === 'string' ? payload.logoColor : undefined);
    else throw new GuardError('That livery could not be read — please try again.');
  }
  return out;
}

export function guardDecision(type, payload, state) {
  // The engine prices aircraft through module knobs that only the reducer sets,
  // from the state it is reducing. Guards run BEFORE the reducer in a process
  // shared by every world, so without this they priced this airline's fleet at
  // the last airline's calendar year: the loan guard refused draws inside the
  // ceiling Finance showed (Read2Much, Discord, Nov 2026). Set them from THIS
  // state, exactly as the reducer is about to.
  setEraPriceYear(calendarYear(state));
  setLeaseCycleMult(cycleLeaseMult(state));
  switch (type) {
    case 'BUY_HEDGE':          return guardBuyHedge(payload);
    case 'UNWIND_HEDGE':       return guardUnwindHedge(payload);
    case 'ADD_CARGO_ROUTE':    return guardAddCargoRoute(payload);
    case 'UPDATE_CARGO_YIELD': return guardUpdateCargoYield(payload);
    case 'BULK_SET_CARGO_YIELD': return guardBulkCargoYield(payload, state);
    // Single-aircraft lease extension. EXTEND_LEASES (the batch) has been
    // clamped to 1..520 weeks since it was written; this — the one the Fleet
    // page actually dispatches — had no case at all, so a forged
    // `addWeeks: 10_000_000` reached a reducer that only floored it at 0. The
    // reducer now carries the same 520-week ceiling; this is the boundary half.
    case 'EXTEND_LEASE':       return {
      aircraftId: payload.aircraftId,
      addWeeks: Math.max(1, Math.min(520, Math.round(Number(payload.addWeeks) || 52))),
    };
    case 'SCHEDULE_CHECK':     return guardScheduleCheck(payload, state);
    case 'SELL_AIRCRAFT_BULK':
    case 'BUY_OUT_LEASES':
    case 'RETIRE_AIRCRAFT_BULK': return { aircraftIds: guardAircraftIds(payload, state) };
    case 'SCHEDULE_CHECKS':    return {
      aircraftIds: guardAircraftIds(payload, state),
      checkType: payload.checkType === 'D' ? 'D' : 'C',
      startNow: true,
    };
    case 'EXTEND_LEASES':      return {
      aircraftIds: guardAircraftIds(payload, state),
      // The reducer clamps, but keep a forged 10,000-year lease out of the blob.
      addWeeks: Math.max(1, Math.min(520, Math.round(Number(payload.addWeeks) || 52))),
    };
    case 'SET_LEASE_AUTO_RENEW': return {
      enabled: !!payload.enabled,
      // 1, 2 or 5 years — anything else is a year (models/leaseRenewal.js).
      addWeeks: [52, 104, 260].includes(Number(payload.addWeeks)) ? Number(payload.addWeeks) : 52,
    };
    case 'SET_LEASE_AUTO_RENEW_OPT_OUT': return {
      aircraftIds: guardAircraftIds(payload, state),
      optOut: !!payload.optOut,
    };
    case 'BULK_ADJUST_FREQUENCY': return guardBulkFrequency(payload, state);
    case 'REASSIGN_ROUTE':     return {
      routeId: String(payload.routeId ?? ''),
      toAircraftId: String(payload.toAircraftId ?? ''),
    };
    case 'CANCEL_SCHEDULED_CHECK': return { aircraftId: payload.aircraftId };
    case 'SET_RESERVE':        return guardSetReserve(payload, state);
    case 'BUILD_MRO_BASE':     return guardMroBase(payload, { needLevel: true, needFamilies: true });
    case 'UPGRADE_MRO_BASE':   return guardMroBase(payload, { needLevel: true });
    case 'ADD_BASE_CERTIFICATION': return guardBaseCertification(payload);
    case 'REMOVE_BASE_CERTIFICATION': return guardBaseCertification(payload);
    case 'SET_BASE_PARTS_POOL': return guardPartsPool(payload);
    case 'CLOSE_MRO_BASE':     return guardMroBase(payload);
    case 'INSTALL_WIFI':       return { aircraftIds: guardAircraftIds(payload, state) };
    case 'RETROFIT_WINGTIPS':  return { aircraftIds: guardAircraftIds(payload, state) };
    case 'CONVERT_TO_FREIGHTER':
      return { aircraftIds: guardAircraftIds(payload, state), closeRoutes: payload.closeRoutes === true };
    case 'SET_FUEL_PROGRAMME': return guardSetFuelProgramme(payload);
    case 'SET_ROUTE_TANKERING': return guardSetRouteTankering(payload, state);
    case 'SET_ROUTE_SCHEDULES': return guardSetRouteSchedules(payload, state);
    case 'SET_HUB_BANKS': return guardSetHubBanks(payload, state);
    case 'SET_ROUTE_HOLDS': return guardSetRouteHolds(payload, state);
    case 'SET_TURN_TIMES': return guardSetTurnTimes(payload);
    case 'SET_ROUTE_TURN': return guardSetRouteTurn(payload, state);
    case 'SET_SEASONAL_FARES': return guardSetSeasonalFares(payload);
    case 'SET_PAIR_SEASONAL_FARES': return guardSetPairSeasonalFares(payload, state);
    case 'BUY_FUEL_STAKE':
    case 'BUILD_FUEL_FARM':
    case 'CLOSE_FUEL_FARM':     return guardFarmCode(payload);
    // The refinery carries no client-supplied anything: capex, capacity and
    // eligibility are all the reducer's, from the airline's own state.
    case 'BUY_REFINERY':
    case 'SELL_REFINERY':       return {};
    case 'BUILD_LOUNGE':
    case 'CLOSE_LOUNGE':       return guardLounge(payload);
    case 'SET_LOUNGE_POLICY':  return guardLoungePolicy(payload);
    case 'BUILD_GROUND_STATION':   return guardGroundStation(payload, { needLevel: true });
    case 'UPGRADE_GROUND_STATION': return guardGroundStation(payload, { needLevel: true });
    case 'CLOSE_GROUND_STATION':   return guardGroundStation(payload);
    case 'SAVE_CATERING_PLAN':      return guardSaveCateringPlan(payload, state);
    case 'DELETE_CATERING_PLAN':    return guardDeleteCateringPlan(payload, state);
    case 'SIGN_CATERING_CONTRACT':  return guardSignCatering(payload);
    case 'BREAK_CATERING_CONTRACT': return guardBreakCatering(payload);
    case 'SIGN_TRAVEL_PARTNER':
    case 'RENEW_TRAVEL_PARTNER':
    case 'BREAK_TRAVEL_PARTNER':    return { partnerId: guardTravelPartnerId(payload) };
    case 'SET_TRAVEL_PARTNER_AUTORENEW':
      return { partnerId: guardTravelPartnerId(payload, { allowAll: true }), on: payload.on !== false };
    case 'CLEAR_RESERVE':      return { aircraftId: payload.aircraftId };
    case 'TAKE_LOAN':          return guardTakeLoan(payload, state);
    case 'CONFIGURE_AIRCRAFT': return guardConfigureAircraft(payload, state);
    case 'CONFIGURE_AIRCRAFT_BULK': return guardConfigureAircraftBulk(payload, state);
    case 'ORDER_AIRCRAFT':     return guardOrderAircraft(payload);
    case 'CANCEL_ORDER':          return guardCancelOrder(payload);
    case 'SET_ORDER_REPLACEMENT': return guardSetOrderReplacement(payload);
    case 'SET_ORDER_CABIN':       return guardSetOrderCabin(payload, state);
    case 'SET_TYPE_REPLACEMENT':  return guardSetTypeReplacement(payload);
    case 'CLEAR_FLEET_REPLACEMENT': {
      if (!isShortId(payload.aircraftId)) throw new GuardError('Invalid aircraft.');
      return { aircraftId: payload.aircraftId };
    }
    case 'BUY_STOCK':
    case 'SELL_STOCK':         return guardStockTrade(payload);
    case 'GO_PUBLIC':          return guardIpo(payload);
    case 'ISSUE_SHARES':
    case 'BUY_BACK_SHARES':    return guardShareCount(payload);
    case 'SET_DIVIDEND_POLICY': return guardDividendPolicy(payload);
    case 'ADD_GATE':
    case 'REMOVE_GATE':        return guardGate(payload);
    case 'HIRE_CREW':         return guardHireCrew(payload);
    case 'SET_AUTO_REPLACE':  return guardAutoReplace(payload);
    case 'SET_AUTO_STAFF':    return guardAutoStaff(payload);
    case 'SET_AUTO_RELEASE':  return guardAutoRelease(payload);
    case 'SET_RESERVE_TARGET': return guardReserveTarget(payload);
    case 'RELEASE_CREW':      return guardReleaseCrew(payload);
    case 'SET_PAY_INDEXED':   return guardPayIndexed(payload);
    case 'CANCEL_RECRUITING': return guardCancelRecruiting(payload);
    case 'SET_BRANDING':       return guardBranding(payload);
    case 'SET_CUSTOM_LIVERY':  return guardCustomLivery(payload);
    default:                   return payload;
  }
}
