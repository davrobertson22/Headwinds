/**
 * demand.js — Rich demand model scaffold
 *
 * This module defines the data shapes and core calculations for the
 * market demand system. It sits on top of simulation.js and is designed
 * so that competition, service quality, fare classes, and network effects
 * can be implemented incrementally without breaking existing code.
 *
 * KEY CONCEPTS
 * ─────────────
 * 1. RouteMarket     – total passenger pool for a city pair this week
 * 2. AirlineOffer    – what one airline offers on that route (price, quality, freq)
 * 3. MarketShare     – how demand splits across competing airlines
 * 4. DemandResult    – passengers & revenue for one airline on one route
 *
 * PASSENGER SEGMENTS
 * ───────────────────
 * Leisure  – price-sensitive, elasticity ~1.5. Cares little about frequency.
 * Business – quality/time-sensitive, elasticity ~0.6. Pays premium, wants freq.
 *
 * HOW SHARE IS CALCULATED
 * ────────────────────────
 * Each airline gets a utility score per segment. Share = softmax over utilities.
 * Utility = qualityWeight * qualityScore - priceWeight * (price / refPrice)
 *         + frequencyWeight * log(frequency + 1)
 *         + connectivityBonus
 *
 * If the player is the ONLY airline on a route, no competitive softmax is
 * needed — they capture min(adjustedDemand, capacity).
 */

import { baseCityPairDemand, referencePrice, routeDistance, nwrYieldChokeFactor, pairDemandGrowth, getEraCalendarYear, getDemandModel, metroPrimary, sectorCostKm, scheduleConvenience, scheduleDemandOn } from '../utils/market.js';
import { cabinProductPoints } from '../data/seatProducts.js';
import { rivalTurnScale } from './turnTimes.js';
import { SEASONS as V2_SEASONS } from '../data/demandV2Seasons.js';
import { SEASONS as V3_SEASONS, CLASS_SEASONS as V3_CLASS_SEASONS } from '../data/demandV3Seasons.js';
import { pairAppeal, metroPairKeyOf } from '../data/metros.js';
import { marketDevFor, marketDevActive } from './marketDev.js';
import { offersJetAgeCapture } from './jetAge.js';
import { AIRPORTS, getAirport, getAirportScores } from '../data/airports.js';
import { sameSovereign, sovereignCountry, hubCountryAllowed, hubAreaName } from '../data/territories.js';
import { eventHubDenial } from '../data/eventRules.js';
import { AIRCRAFT_TYPES, getAircraftType, fuelCostPerKm, aircraftAvailability, aircraftOrderable, typicalSeatsOf, maxSeatsForRange } from '../data/aircraft.js';

// ─── Constants ───────────────────────────────────────────────────────────────

/** Business class share of total route demand — now route-specific via getRouteClassDemandShares(). */
export const BUSINESS_DEMAND_SHARE = 0.15; // kept for any external references; prefer the function below

/** Business class price is this multiple of economy reference price. */
export const BUSINESS_PRICE_MULTIPLIER = 3.5;

/**
 * Maximum fare any class may charge, as a multiple of that class's own
 * reference price. Two jobs:
 *   1. Input cap — reducers clamp player/AI prices to this ceiling so a fare
 *      can never be set absurdly high (see clampClassPrice in simulation.js).
 *   2. Demand choke — demand tapers to ~0 as price approaches this ceiling
 *      (see priceChokeFactor below), so pricing at the cap is not a free lunch.
 * Both use the same multiple so the choke reaches zero exactly at the input cap.
 */
export const PRICE_CAP_MULTIPLE = 3;

/**
 * Competitive fare compression: each rival on a city pair drags the effective
 * reference fare down (competition compresses yields, not just passenger
 * splits). Applied inside computeMarketShare's competitive branch — symmetric
 * for player and AI carriers.
 */
export const COMPETITIVE_FARE_COMPRESSION_PER_RIVAL = 0.05; // −5% per extra carrier
export const COMPETITIVE_FARE_COMPRESSION_FLOOR    = 0.90;  // max −10%

/**
 * Demand multiplier (0–1) that forces demand toward zero as a fare climbs from
 * its reference price up to the cap (PRICE_CAP_MULTIPLE × reference).
 *
 *   price ≤ reference        → 1   (no extra penalty; elasticity already applies)
 *   price ≥ cap × reference  → 0   (nobody buys at the ceiling)
 *   in between               → convex falloff (1 - t²)
 *
 * This sits on TOP of the existing elasticity power-curve. Elasticity alone
 * flattens to a small but non-zero asymptote (the bug that made a $1M fare still
 * sell ~8 seats); the choke guarantees the curve actually reaches zero.
 *
 * @param {number} price        the fare being charged ($)
 * @param {number} refForClass  the reference fare for this class ($)
 * @returns {number} 0–1
 */
export function priceChokeFactor(price, refForClass, quality = 50, headroom = 0) {
  const ref = Math.max(refForClass, 1);
  const ratio = price / ref;
  if (ratio <= 1) return 1;
  if (ratio >= PRICE_CAP_MULTIPLE) return 0;
  const t = (ratio - 1) / (PRICE_CAP_MULTIPLE - 1); // 0 at ref, 1 at cap
  // Restricted worlds: an extra exp-falloff above a quality-scaled threshold
  // (see nwrYieldChokeFactor in utils/market.js). Exactly 1 in classic worlds,
  // so the curve below is bit-identical when the flag is off. `headroom`
  // (offer.pricingHeadroom) moves the threshold in demand model v4 only.
  return Math.max(0, 1 - t * t) * nwrYieldChokeFactor(ratio, quality, headroom);
}

/**
 * Cargo's analogue of PRICE_CAP_MULTIPLE — the multiple of reference yield at
 * which freight demand reaches exactly zero. Held at the passenger value so the
 * two markets tell one story: nobody buys at three times the going rate.
 */
export const CARGO_PRICE_CAP_MULTIPLE = 3;

/**
 * Demand multiplier (0-1) for a cargo yield above its reference rate — the
 * freight twin of priceChokeFactor().
 *
 * WHY THIS EXISTS: the cargo path used to discipline pricing with nothing but
 * its power-law elasticity, `min(1.6, (ref/yield)^CARGO_YIELD_ELASTICITY)`.
 * That has no floor, and a trunk lane's gravity pool runs 3-7x one freighter's
 * weekly payload — so shrinking the pool to a third still left the aeroplane
 * oversubscribed and the inflated rate was banked on every tonne. Profit rose
 * monotonically with yield out past 4x reference. Measured across five lanes,
 * the profit-maximising yield sat at 2.6x-4.0x reference, worth 2.3x-3.8x the
 * profit of pricing at the going rate, and 32% of live cargo routes had found
 * it. See docs/cargo-yield-choke-audit-2026-08-27.md.
 *
 * Passengers never had this hole: priceChokeFactor has always forced fares to
 * zero demand at the cap, and restricted worlds add nwrYieldChokeFactor's
 * exponential penalty above ~1.10x reference. Freight simply never called
 * either one. This is that call, with the same two terms:
 *
 *   1. a convex cap — 1 - t^2, reaching zero at CARGO_PRICE_CAP_MULTIPLE.
 *   2. nwrYieldChokeFactor — restricted worlds only, and exactly 1 elsewhere,
 *      so classic worlds keep the arcade economy they were built with.
 *
 * Freighters carry no cabin, so there is no quality score to earn pricing
 * headroom with: v1 passes the default 50 (threshold 1.10x). Reliability is
 * what forwarders actually buy on, so the natural future input is the on-time
 * rate laborEffects() already computes on the passenger side.
 *
 * At or below reference this returns exactly 1, leaving every sanely-priced
 * route bit-identical to its pre-choke behaviour.
 *
 * @param {number} yieldPrice  the rate being charged ($/tonne-km)
 * @param {number} refYield    the lane's reference yield ($/tonne-km)
 * @param {number} quality     0-100; headroom scales with it, as for fares
 * @returns {number} 0-1
 */
export function cargoPriceChokeFactor(yieldPrice, refYield, quality = 50) {
  const ref = Math.max(Number(refYield) || 0, 0.01);
  const ratio = (Number(yieldPrice) || 0) / ref;
  if (ratio <= 1) return 1;
  if (ratio >= CARGO_PRICE_CAP_MULTIPLE) return 0;
  const t = (ratio - 1) / (CARGO_PRICE_CAP_MULTIPLE - 1);
  return Math.max(0, 1 - t * t) * nwrYieldChokeFactor(ratio, quality);
}

/**
 * Price elasticity per segment.
 * A ratio of (refPrice / yourPrice) is raised to this power.
 */
export const ELASTICITY = {
  // Firm end of empirical airline elasticities. Leisure/economy demand runs
  // ~-1.5 to -2.1 in the literature (short-haul leisure is the most elastic —
  // travelers substitute driving, rail, or simply not going). At 2.0, pricing
  // a monopoly route 25% over reference cuts leisure demand ~36%, so gouging
  // costs revenue rather than printing it.
  leisure: 2.2,    // was 1.8 (originally 1.5)
  business: 0.7,   // was 0.6 — business is inelastic, but not immune (~-0.7)
  connecting: 1.2, // was 1.0 — connecting pax have hub alternatives; less captive
};

/**
 * Price-response multiplier (0–1) for CONNECTING passengers.
 *
 * Connecting pax used to ignore price entirely — they paid whatever fare was set,
 * so an overpriced route still earned full feed revenue. They should be *less*
 * price-sensitive than pure origin–destination leisure travelers (they've committed
 * to your network for the connection and have fewer one-hop alternatives), but they
 * are not captive: as the fare climbs toward the cap, connecting demand tapers and
 * reaches zero at PRICE_CAP_MULTIPLE × reference — exactly like direct demand.
 *
 *   price ≤ reference        → 1
 *   price ≥ cap × reference  → 0
 *   in between               → (ref/price)^ELASTICITY.connecting × priceChokeFactor
 *
 * @param {number} price     the fare being charged ($)
 * @param {number} refPrice  the route economy reference fare ($)
 * @returns {number} 0–1
 */
export function connectingPriceFactor(price, refPrice, quality = 50) {
  const ref = Math.max(refPrice, 1);
  if (price <= ref) return 1;
  return Math.pow(ref / price, ELASTICITY.connecting) * priceChokeFactor(price, ref, quality);
}

/**
 * Utility weights used in competitive market-share model.
 * Tune these to change how much price vs quality vs frequency matter.
 */
export const UTILITY_WEIGHTS = {
  leisure:  { price: 1.8, quality: 0.5, frequency: 0.4, marketing: 2.0, brand: 1.0, lounge: 0,   appeal: 1.0, travelLeisure: 1.0, travelBusiness: 0,   loyalty: 0.5, timetableLeisure: 1.0, timetableBusiness: 0 },
  business: { price: 0.8, quality: 1.4, frequency: 0.9, marketing: 1.0, brand: 1.0, lounge: 1.0, appeal: 1.0, travelLeisure: 0,   travelBusiness: 1.0, loyalty: 1.0, timetableLeisure: 0,   timetableBusiness: 1.0 },
};

/**
 * `loyalty` is the loyalty-pools share term (models/loyaltyPools.js), and it is
 * the one term in this table that has NO pool twin: _monopolyResult,
 * _soloCeiling and offersBrandCapture never read offer.loyaltyAppeal or
 * offer.loyaltySensReduction. Loyalty decides who travellers fly with, never
 * whether they fly — so on a pair nobody contests it does nothing, and on a
 * contested one it only moves passengers between the carriers there. Frequent
 * flyers are mostly business travellers, so it bites half as hard on leisure.
 */

/**
 * `travelLeisure` / `travelBusiness` are the travel-partnership terms
 * (data/travelPartners.js): cruise lines and tour operators lift the LEISURE
 * segment, hotels and ride share the BUSINESS segment. Each is the lounge
 * identity again — weight 1.0 on its own segment so log(appeal) multiplies the
 * offer's softmax weight by exactly `appeal`, and 0 on the other so that
 * segment's softmax is byte-identical. _monopolyResult and _soloCeiling apply
 * the same multiplier to the matching POOL.
 */

/**
 * `brand` weight 1.0 is the FAITHFUL translation of a multiplicative demand
 * factor into utility space and should stay there unless you deliberately want
 * brand to bite harder or softer than it does on a monopoly pool — see the
 * brandUtil note in computeUtility for why 1.0 is the identity setting.
 *
 * `lounge` is the ONLY genuinely segment-specific weight in the table, and it is
 * zero on leisure by design rather than by omission. An airport lounge is a
 * product a leisure passenger on the cheapest fare in the market cannot enter,
 * so it must not move their choice at all — a weight of 0 makes log(appeal) × 0
 * exactly 0 and keeps the leisure softmax byte-identical to what it was before
 * lounges existed. On business it is 1.0 for the same identity reason as brand:
 * adding log(appeal) multiplies this offer's softmax weight by exactly `appeal`,
 * which is the magnitude the monopoly path applies to the business POOL.
 */

/**
 * Targeted advertising used to be a flat multiplier bolted onto route REVENUE
 * after the share fight was already over — so a player could outspend every
 * rival at both endpoints and watch their market share sit still, because the
 * campaign never entered the model that allocates passengers. It is a utility
 * term now: on a contested pair, advertising takes passengers OFF the carrier
 * that isn't advertising, which is what buying awareness in a market actually
 * does.
 *
 * Calibration: `marketingBoost` is the net campaign lift (0 → CAMPAIGN_MAX_BOOST
 * = 0.15). At the leisure weight of 2.0 a sustained ~7.5% campaign is worth
 * +0.15 utility — a shade under a hub connectivity bonus (0.20), and in a
 * two-carrier market it moves a 50/50 split to about 54/46. Business travelers
 * are half as swayed (weight 1.0): corporate travel policy and schedule beat
 * advertising.
 *
 * In a MONOPOLY there is no share to take, so the same boost is applied to the
 * demand pool instead (see _monopolyResult) — the old magnitude, preserved.
 */

/**
 * Seasonality multipliers by month (1-indexed).
 * Route-specific seasonal profiles (index 1–12 = Jan–Dec).
 * Each value is a demand multiplier for that month.
 */

// ── Seasonal profiles ──────────────────────────────────────────────────────
export const SEASONAL_PROFILES = {
  // Northern summer + December holiday peak. Default for most N-hemisphere routes.
  generic:     [null, 0.82, 0.80, 0.90, 0.95, 1.05, 1.15, 1.25, 1.22, 1.00, 0.92, 0.88, 1.10],

  // Business hub routes (long-haul between financial centres). Stable, Aug dip.
  business:    [null, 0.96, 0.97, 1.02, 1.06, 1.08, 1.04, 0.87, 0.82, 1.06, 1.08, 1.02, 0.97],

  // Leisure/beach destinations — very strong summer, quiet shoulder seasons.
  beach:       [null, 0.70, 0.68, 0.78, 0.88, 0.98, 1.28, 1.48, 1.42, 1.05, 0.84, 0.76, 1.10],

  // Ski/winter-sport destinations — peaks Dec–Mar, deep summer trough.
  ski:         [null, 1.22, 1.30, 1.14, 0.70, 0.58, 0.62, 0.85, 0.88, 0.78, 0.84, 1.10, 1.30],

  // ── Southern-hemisphere twins ───────────────────────────────────────────
  // Not a six-month rotation of the curve above. The CLIMATE flips across the
  // equator; the CALENDAR does not. Christmas and New Year stay in December,
  // where in the south they land on the summer peak instead of the winter
  // trough — which is why these curves are more lopsided than their northern
  // counterparts rather than merely shifted. Each twin carries the same annual
  // mean as the profile it mirrors, so crossing the equator moves demand
  // between months without creating or destroying any.
  southern:    [null, 1.25, 1.28, 1.08, 0.90, 0.80, 0.74, 0.76, 0.80, 0.94, 1.02, 1.12, 1.20],

  // Asia–Pacific: Chinese New Year Jan/Feb, Golden Week May, steady.
  asia:        [null, 1.14, 1.22, 0.95, 1.02, 1.12, 1.00, 0.96, 0.97, 1.03, 1.05, 1.00, 0.96],

  // Middle East: cool-season peak Oct–Apr, summer too hot for leisure.
  middleEast:  [null, 1.10, 1.08, 0.96, 0.88, 0.84, 0.78, 0.76, 0.78, 0.90, 1.04, 1.14, 1.18],

  // Caribbean / tropical — dry-season winter peak, hurricane-season summer trough.
  caribbean:   [null, 1.14, 1.18, 1.10, 0.97, 0.84, 0.76, 0.73, 0.70, 0.78, 0.88, 1.00, 1.20],

  // Sub-Saharan Africa — safari dry-season Jul–Oct peak; otherwise fairly stable.
  africa:      [null, 0.90, 0.88, 0.86, 0.90, 0.92, 0.96, 1.10, 1.12, 1.10, 1.06, 0.96, 0.92],

  // Southern beach — Bondi, Copacabana, Camps Bay. The northern beach curve
  // reflected, with the December holidays reinforcing the summer peak.
  southernBeach:    [null, 1.48, 1.40, 1.12, 0.90, 0.78, 0.68, 0.70, 0.72, 0.82, 0.94, 1.12, 1.34],

  // Southern alpine — Queenstown, Bariloche, Perisher. Snow falls Jul–Sep; the
  // December holidays are a mild summer-trade bump, not the peak.
  southernSki:      [null, 0.64, 0.62, 0.74, 0.86, 1.10, 1.26, 1.34, 1.30, 1.18, 0.80, 0.68, 0.78],

  // Southern business — the long summer-holiday lull is Jan–Feb, and December
  // dips for Christmas the same way it does everywhere.
  southernBusiness: [null, 0.82, 0.90, 1.06, 1.08, 1.06, 1.02, 1.02, 1.04, 1.06, 1.08, 1.04, 0.84],
};

/**
 * Which profile a climate archetype becomes in the southern hemisphere.
 *
 * The regional archetypes are absent on purpose: `asia`, `middleEast`,
 * `caribbean` and `africa` are authored for a specific part of the world and
 * are already right for the latitudes that use them — their shape is monsoon,
 * Chinese New Year, hurricane season and safari, none of which mirror.
 */
const SOUTHERN_TWIN = {
  generic:  'southern',
  beach:    'southernBeach',
  ski:      'southernSki',
  business: 'southernBusiness',
};

// ── Country → profile mapping ─────────────────────────────────────────────
// Which CLIMATE archetype a country follows. Hemisphere is NOT decided here —
// it comes from each airport's latitude (see seasonalProfileForAirport), because
// a country is not a hemisphere: Brazil, Indonesia, Ecuador, Kenya and Colombia
// all straddle the equator, and 44 of the 51 countries with southern airports
// were never on this list at all, so Montevideo, Windhoek, Harare, Suva and
// Papeete all used to peak in July — the middle of their winter.
const COUNTRY_PROFILE = {
  // Middle East
  AE: 'middleEast', QA: 'middleEast', SA: 'middleEast', IL: 'middleEast',

  // Asia
  JP: 'asia', KR: 'asia', CN: 'asia', TW: 'asia', HK: 'asia', IN: 'asia',
  SG: 'asia', MY: 'asia', TH: 'asia', ID: 'asia', PH: 'asia',

  // Africa
  KE: 'africa', NG: 'africa', ET: 'africa', EG: 'africa', MA: 'africa',

  // Caribbean / tropical
  MX: 'caribbean', PA: 'caribbean',

  // Beach Mediterranean — leisure-driven even though geographically Europe
  ES: 'beach', IT: 'beach', GR: 'beach', PT: 'beach',

  // Ski / alpine — winter sport dominant (short routes; blends with partner airport)
  CH: 'ski', AT: 'ski', NO: 'ski', FI: 'ski',
  // SE: actually mixed but leave generic for now (ski in winter, Midsommar peak)
};

/**
 * Which CLIMATE archetype an airport follows, from its country.
 *
 * This is only half the answer: the archetypes are authored for the northern
 * hemisphere, and seasonalProfileForAirport turns one into the curve the
 * airport actually flies by looking at its latitude. Kept separate because the
 * directional-skew model below asks about ONE endpoint, and because the
 * archetype is the thing worth naming in a test.
 */
export function seasonalProfileIdFor(code) {
  const country = getAirport(code)?.country ?? 'US';
  return COUNTRY_PROFILE[country] ?? 'generic';
}

// ── Hemisphere ─────────────────────────────────────────────────────────────
// Seasons are a function of latitude, not of a country list. Two thresholds
// describe the whole model:
//
//   • outside ±TROPIC_OUTER the local hemisphere governs completely, so every
//     northern temperate airport keeps the authored curve unchanged, to the
//     digit — this is not a rebalance of the northern world;
//   • inside ±TROPIC_INNER no hemisphere's summer is asserted at all. An
//     airport at 3°S has no thermal season to speak of, and handing it either
//     hemisphere's July is equally wrong; what it has is a wet and a dry
//     season, which the regional archetypes model where we have them.
//
// Between the two the curves cross over smoothly, so there is no cliff down
// the middle of a country: Rio at 22.8°S and São Paulo at 23.4°S are a hundred
// kilometres and one tenth of a weighting apart, not two hemispheres.
const TROPIC_INNER = 15;
const TROPIC_OUTER = 25;

const MONTH_INDEX = Array.from({ length: 12 }, (_, i) => i + 1);

const clamp01 = v => (v < 0 ? 0 : v > 1 ? 1 : v);

/**
 * How strongly each hemisphere's seasons apply at `lat`, and how much of the
 * year is left flat. The three always sum to 1.
 */
export function hemisphereMix(lat) {
  const n = clamp01((lat - TROPIC_INNER) / (TROPIC_OUTER - TROPIC_INNER));
  const s = clamp01((-lat - TROPIC_INNER) / (TROPIC_OUTER - TROPIC_INNER));
  return { north: n, south: s, flat: 1 - n - s };
}

const _profileCache = new Map();

/**
 * The seasonal multiplier profile (index 1–12) a single airport flies.
 *
 * Cached on archetype + hemisphere weighting rather than on the airport code,
 * so every northern temperate airport on the same archetype shares ONE array
 * object. getSeasonalProfile and directionalSeasonalSkew both lean on that:
 * identical seasons compare by reference, and a domestic route costs no
 * arithmetic and no allocation, exactly as before.
 */
export function seasonalProfileForAirport(code) {
  const model = getDemandModel();
  if (model >= 3) {
    const v3 = v3SeasonalProfile(code);
    if (v3) return v3;
  }
  if (model >= 2) {
    const v2 = v2SeasonalProfile(code);
    if (v2) return v2;
  }
  return classicSeasonalProfileForAirport(code);
}

// ── Demand model v3: fitted seasons, blended as a product ───────────────────
// A v3 game flies every airport in a country with published monthly route
// traffic on a profile fitted to it (data/demandV3Seasons.js —
// tools/demand-audit/v3/fit-v3-seasons.mjs). Those profiles were fitted for a
// PRODUCT blend (getSeasonalProfile), so a summer-only island route from a
// year-round hub is quiet in winter rather than half-full.
const _v3Profiles = new Map();
function v3SeasonalProfile(code) {
  const node = metroPrimary(code);
  let p = _v3Profiles.get(node);
  if (p === undefined) {
    const v = V3_SEASONS[node];
    p = v ? [null, ...v] : null;
    _v3Profiles.set(node, p);
  }
  return p;
}
const hasV3Profile = (code) => v3SeasonalProfile(code) != null;

// ── Demand model v2: fitted seasons ─────────────────────────────────────────
// A v2 game (utils/market.js "Demand model v2") flies each US / Australian
// airport on a profile fitted to real traffic (data/demandV2Seasons.js —
// tools/demand-audit/fit-seasons.mjs): Florida and the desert Southwest peak in
// winter, the Northeast and Northwest in summer, ski towns in Q1, Darwin and
// Cairns in the dry season. Keyed on the metro primary, like demand. Airports
// without a fitted profile (and every classic game) keep the archetype curve.
const _v2Profiles = new Map();
function v2SeasonalProfile(code) {
  const node = metroPrimary(code);
  let p = _v2Profiles.get(node);
  if (p === undefined) {
    const v = V2_SEASONS[node];
    p = v ? [null, ...v] : null;
    _v2Profiles.set(node, p);
  }
  return p;
}

/** The archetype curve an airport flies in a classic game (and in v2 where no profile was fitted). */
export function classicSeasonalProfileForAirport(code) {
  const id   = seasonalProfileIdFor(code);
  const base = SEASONAL_PROFILES[id] ?? SEASONAL_PROFILES.generic;
  const twin = SEASONAL_PROFILES[SOUTHERN_TWIN[id]];

  const lat = Number(getAirport(code)?.lat);
  // A regional archetype is already authored for its own latitudes, and an
  // airport with no coordinates has nothing to reason from: both keep the
  // archetype untouched.
  if (!twin || !Number.isFinite(lat)) return base;

  const { north, south, flat } = hemisphereMix(lat);
  if (north >= 1) return base;

  const key = `${id}|${north.toFixed(3)}|${south.toFixed(3)}`;
  const hit = _profileCache.get(key);
  if (hit) return hit;

  // The flat share is the profile's own annual mean, so damping toward the
  // equator flattens the year without changing what it adds up to.
  const mean = MONTH_INDEX.reduce((sum, m) => sum + base[m], 0) / 12;
  const out = [null, ...MONTH_INDEX.map(m =>
    Math.round((north * base[m] + south * twin[m] + flat * mean) * 1000) / 1000
  )];
  _profileCache.set(key, out);
  return out;
}

/**
 * Return the seasonal multiplier profile (index 1–12) for a route.
 * See getSeasonalProfile's contract above.
 */
export function getSeasonalProfile(originCode, destCode) {
  const oP = seasonalProfileForAirport(originCode);
  const dP = seasonalProfileForAirport(destCode);

  if (oP === dP) return oP;

  // v2 gives nearly every domestic pair two distinct fitted curves, so the
  // blend — once rare — is now the common case: memoise it (pure in the pair).
  const model = getDemandModel();
  const v2 = model >= 2;
  // Keyed on the model too: one process can price v2 and v3 games (a server
  // ticking several worlds, a page that loads a v2 save after a v3 one).
  const key = v2 ? model + '|' + originCode + '|' + destCode : null;
  if (v2) { const hit = _v2Blends.get(key); if (hit) return hit; }

  // v3: a pair with a v3-fitted endpoint blends as the normalised PRODUCT of
  // the two profiles — what those profiles were fitted for.
  let out;
  if (model >= 3 && (hasV3Profile(originCode) || hasV3Profile(destCode))) {
    // …times the profile every route of its class shares (domestic routes
    // run flatter than international ones, which peak in the northern summer).
    const cls = V3_CLASS_SEASONS[getAirport(originCode)?.country === getAirport(destCode)?.country ? 'dom' : 'intl'];
    const prod = MONTH_INDEX.map(m => oP[m] * dP[m] * cls[m - 1]);
    const mean = prod.reduce((a, x) => a + x, 0) / 12;
    out = [null, ...prod.map(x => Math.round((x / mean) * 1000) / 1000)];
  } else {
    // Blend origin + destination profiles
    out = [null, ...MONTH_INDEX.map(m =>
      Math.round(((oP[m] + dP[m]) / 2) * 1000) / 1000
    )];
  }
  if (v2) { if (_v2Blends.size > 100_000) _v2Blends.clear(); _v2Blends.set(key, out); }
  return out;
}
const _v2Blends = new Map();

// ── Directional seasonal skew ──────────────────────────────────────────────
// getSeasonalProfile averages the two endpoints, and that average is what the
// demand pool has always used — for BOTH directions. But the average is the
// mean of two genuinely different numbers: in January a London–Geneva aeroplane
// flies to the snow full and comes back light, and in July it does the reverse.
// Seats are symmetric; the traffic is not. So the peak direction spills while
// the off-peak direction flies with empty rows, and the route earns less than
// its average seasonality suggests.
//
// The skew is not a new dial — it falls straight out of the two profiles the
// model already carries, and it is exactly 0 when both ends share a profile
// (nearly every domestic route), which is why most of the world is untouched.

/** Cap on how lopsided one week may get, either way. */
export const SEASONAL_SKEW_CAP = 0.35;

/**
 * How lopsided this pair is in `month`: +1 = everything travels outbound,
 * −1 = everything inbound, 0 = balanced. Averages to the blended profile that
 * buildRouteMarket already uses, so the POOL is unchanged — only its split.
 *
 * @returns {number} −SEASONAL_SKEW_CAP … +SEASONAL_SKEW_CAP
 */
export function directionalSeasonalSkew(originCode, destCode, month) {
  // Always the archetype curves: v2's fitted profiles measure how much an
  // airport's TOTAL traffic swings, not which way people are travelling, so
  // they say nothing about directional imbalance.
  const oP = classicSeasonalProfileForAirport(originCode);
  const dP = classicSeasonalProfileForAirport(destCode);
  if (oP === dP) return 0;
  const m = Math.round(Number(month));
  if (!Number.isFinite(m) || m < 1 || m > 12) return 0;
  const o = oP?.[m] ?? 1;
  const d = dP?.[m] ?? 1;
  const sum = o + d;
  if (!(sum > 0)) return 0;
  return Math.max(-SEASONAL_SKEW_CAP, Math.min(SEASONAL_SKEW_CAP, (o - d) / sum));
}

/**
 * What a skewed week actually carries, as a fraction of what a perfectly
 * balanced one would.
 *
 *   balanced :  2 × min(demand, capacity)
 *   skewed   :  min(demand × (1+s), capacity) + min(demand × (1−s), capacity)
 *
 * Below capacity the two are identical (an empty aeroplane doesn't care which
 * way the passengers are pointing) — the haircut only appears once the peak
 * direction runs out of seats, which is precisely when it should.
 *
 * @returns {number} 0…1, exactly 1 when the week is balanced or uncapped
 */
export function directionalLoadMultiplier(demandOneWay, capacityOneWay, skew) {
  if (!(demandOneWay > 0) || !(capacityOneWay > 0)) return 1;
  const s = Math.max(-0.95, Math.min(0.95, Number(skew) || 0));
  if (s === 0) return 1;
  const balanced = 2 * Math.min(demandOneWay, capacityOneWay);
  if (!(balanced > 0)) return 1;
  const heavy = Math.min(demandOneWay * (1 + s), capacityOneWay);
  const light = Math.min(demandOneWay * (1 - s), capacityOneWay);
  return Math.min(1, (heavy + light) / balanced);
}

// ─── Data Shapes (JSDoc typedefs) ─────────────────────────────────────────────

/**
 * @typedef {object} RouteMarket
 * Total demand pool for a city pair in the current game week.
 *
 * @property {string}  origin
 * @property {string}  destination
 * @property {number}  baseWeeklyDemand   - raw gravity model output (one-way pax/week)
 * @property {number}  leisureDemand      - price-sensitive segment (pax/week)
 * @property {number}  businessDemand     - quality/freq-sensitive segment (pax/week)
 * @property {number}  seasonalityFactor  - 0.8–1.3 multiplier for current month
 * @property {number}  maturityFactor     - 0–1, ramps to 1 over 26 weeks on a new route
 * @property {number}  referencePrice     - market equilibrium economy price ($)
 * @property {number}  distanceKm
 */

/**
 * @typedef {object} AirlineOffer
 * What a single airline offers on a route this week.
 * Both player and AI competitors use this shape.
 *
 * @property {string}       airlineId         - 'player' or competitor id
 * @property {string}       origin
 * @property {string}       destination
 * @property {number}       economyPrice      - one-way economy fare ($)
 * @property {number|null}  businessPrice     - one-way business fare ($), null = no business cabin
 * @property {number}       weeklyFrequency   - one-way departures per week
 * @property {number}       seatsPerFlight    - economy seats (business is separate allocation)
 * @property {number}       economySeats      - total weekly economy capacity (seatsPerFlight * freq)
 * @property {number}       businessSeats     - total weekly business capacity
 * @property {number}       qualityScore      - 0–100 (see computeQualityScore)
 * @property {number}       connectivityBonus - 0–0.3, hub network bonus (see computeConnectivityBonus)
 * @property {number}      [brandReach]       - ~0.45–1.35 combined brand-demand
 *   multiplier (awareness × reputation × loyalty × alliance, net of rival ad
 *   pressure), attached by weeklyTick. Omitted = 1 = parity.
 * @property {number}      [marketingBoost]   - 0–0.15 net targeted-campaign lift.
 * @property {number}      [priceSensitivityReduction] - −0.2…+0.35, blunts elasticity.
 */

/**
 * @typedef {object} QualityInputs
 * Raw inputs used to compute an airline's qualityScore on a route.
 *
 * @property {number} onTimeRate         - 0–1 (1 = always on time). Starts at 0.85.
 * @property {number} [cabinPoints]      - hard+soft product points from the cabin
 *   config (see cabinQualityPoints). Preferred over legacy serviceLevel.
 * @property {'economy'|'premium'|'business'} [serviceLevel] - legacy cabin tier,
 *   used only when cabinPoints is not provided.
 * @property {number} fleetAgeYears      - average age of aircraft on route
 * @property {number} customerRating     - 0–5 stars (player-facing display metric)
 */

/**
 * @typedef {object} CompetitorAirline
 * An AI-controlled airline operating in the same market.
 * TODO: implement AI logic to adjust prices in response to player.
 *
 * @property {string}   id
 * @property {string}   name
 * @property {string}   homeHub           - IATA code of their hub airport
 * @property {string}   tier              - 'budget' | 'legacy' | 'premium'
 * @property {number}   baseQualityScore  - fixed quality for now (35–80)
 * @property {object}   routes            - map of routeKey → { frequency, priceMultiplier }
 */

/**
 * @typedef {object} MarketShareResult
 * How demand splits across all airlines on a route.
 *
 * @property {string} airlineId
 * @property {number} leisureShare    - 0–1 fraction of leisure segment
 * @property {number} businessShare   - 0–1 fraction of business segment
 * @property {number} leisurePax      - passengers carried (leisure)
 * @property {number} businessPax     - passengers carried (business)
 * @property {number} totalPax        - both segments combined
 * @property {number} economyRevenue
 * @property {number} businessRevenue
 * @property {number} totalRevenue
 * @property {boolean} capacityCapped - true if demand exceeded available seats
 */

// ─── Route demand character ───────────────────────────────────────────────────

/**
 * Compute demand class shares for a route using per-airport business/leisure scores.
 *
 * Each airport has a businessScore (0–100) and a leisureScore (0–100).
 * The route's premium share is determined by the ratio of the combined
 * business scores to the total combined scores — so FRA (b=88,l=28) + LHR
 * (b=82,l=55) gives ~35% premium, while CUN (b=8,l=92) + MCO (b=12,l=92)
 * gives ~5% premium. Long-haul adds a small bonus (passengers pay for comfort).
 *
 * Returns fractions that sum to 1.0.
 *
 * @param {string} origin
 * @param {string} destination
 * @returns {{ firstClass: number, businessClass: number, premiumEconomy: number, economy: number }}
 */
export function getRouteClassDemandShares(origin, destination) {
  const oScores = getAirportScores(origin);
  const dScores = getAirportScores(destination);

  const totalBusiness = oScores.businessScore + dScores.businessScore;
  const totalLeisure  = oScores.leisureScore  + dScores.leisureScore;

  // Premium share = business fraction of combined demand, scaled to max 0.45
  let premiumShare = (totalBusiness / (totalBusiness + totalLeisure)) * 0.45;

  // Long-haul adds premium demand: flat beds and extra legroom matter more on a 10h flight
  const dist = routeDistance(origin, destination);
  const distBonus = Math.min(0.08, dist / 50000); // +1% per 500 km, capped at +8%
  premiumShare = Math.min(0.45, premiumShare + distBonus);

  // First class is only meaningful on long-haul (>4 000 km)
  const firstShare   = dist > 4000 ? premiumShare * 0.10 : premiumShare * 0.03;
  const bizShare     = premiumShare * 0.60;
  const premEcoShare = premiumShare - firstShare - bizShare;
  const ecoShare     = 1 - premiumShare;

  return {
    firstClass:     +firstShare.toFixed(3),
    businessClass:  +bizShare.toFixed(3),
    premiumEconomy: +premEcoShare.toFixed(3),
    economy:        +ecoShare.toFixed(3),
  };
}

/**
 * A pair's weekly passenger market this week, as the Route Planner shows it:
 * base pool × the month's seasonality × the world's demand growth (the era
 * traffic index in an era world). buildRouteMarket's own formula with no
 * maturity ramp and no world-event shock — the number for LISTS of markets
 * (Route Finder, the airport screen's top pairs), which used to print the bare
 * modern-day base pool and so disagreed with the planner by up to 20× in a 1950
 * world (Discord, 2026-09-29). tools/route-finder-demand-test.mjs pins it to
 * buildRouteMarket. A gameDate without absWeek gets no growth, as there.
 */
export function pairDemandNow(origin, destination, gameDate, base = baseCityPairDemand(origin, destination)) {
  if (!(base > 0) || !gameDate) return base;
  const seasonal = getSeasonalProfile(origin, destination)[gameDate.month] ?? 1;
  const growth   = gameDate.absWeek != null
    ? pairDemandGrowth(origin, destination, gameDate.absWeek) : 1;
  // Market development (models/marketDev.js): exactly 1 outside a
  // market-development world, and the same factor buildRouteMarket applies.
  const dev = marketDevFor(origin, destination);
  return Math.round(base * seasonal * 1 * 1 * growth * dev);
}

// ─── Core calculations ────────────────────────────────────────────────────────

/**
 * Build a RouteMarket for a given city pair and game date.
 *
 * @param {string} origin
 * @param {string} destination
 * @param {object} gameDate   - { week: number, month: number }  (month 1-12)
 * @param {number} [maturityFactor=1]  - pass <1 if route was recently opened
 * @param {number} [demandMult=1]      - world-event demand multiplier (pandemic,
 *                                       recession, regional disruption...) — scales
 *                                       the passenger pool BEFORE the share fight,
 *                                       so load factors genuinely drop in a slump.
 * @returns {RouteMarket}
 */
export function buildRouteMarket(origin, destination, gameDate, maturityFactor = 1, demandMult = 1) {
  const base     = baseCityPairDemand(origin, destination);
  const refPrice = referencePrice(origin, destination);
  const seasonal = getSeasonalProfile(origin, destination)[gameDate.month] ?? 1;
  // Air travel grows as a world ages, fastest in emerging markets. Keyed on the
  // calendar's ABSOLUTE week, which prepareWeek and currentGameDate stamp; a
  // bare { week, month } gameDate (fixtures, legacy callers, previews built by
  // hand) gets exactly 1, so nothing that predates the growth model moves.
  const growth   = gameDate.absWeek != null
    ? pairDemandGrowth(origin, destination, gameDate.absWeek) : 1;
  // Market development world (models/marketDev.js): the pair's development
  // level D scales the pool, and the old per-route maturity ramp stops
  // shrinking the MARKET — D's own climb from the floor is the ramp on a new
  // pair, and on an established pair the market is already there. The ramp
  // survives as `awareness`: a utility term that lets a newcomer win share
  // gradually in a contested fight (computeMarketShare). Outside such a world
  // dev is exactly 1 and the pool is unchanged.
  const devOn        = marketDevActive();
  const dev          = marketDevFor(origin, destination);
  const poolMaturity = devOn ? 1 : maturityFactor;
  const adjusted = Math.round(base * seasonal * poolMaturity * demandMult * growth * dev);

  const shares        = getRouteClassDemandShares(origin, destination);
  const premiumShare  = shares.firstClass + shares.businessClass + shares.premiumEconomy;
  const businessDemand = Math.round(adjusted * premiumShare);
  const leisureDemand  = adjusted - businessDemand;

  return {
    origin,
    destination,
    baseWeeklyDemand: base,
    leisureDemand,
    businessDemand,
    seasonalityFactor: seasonal,
    demandGrowth: growth,
    maturityFactor: poolMaturity,
    eventDemandMult: demandMult,
    ...(devOn ? { marketDev: dev, awareness: maturityFactor } : {}),
    referencePrice: refPrice,
    distanceKm: routeDistance(origin, destination),
  };
}

/**
 * Compute a 0–100 quality score from raw inputs.
 * Used both by the player and AI competitors.
 *
 * @param {QualityInputs} inputs
 * @returns {number}
 */
// ─── Cabin product quality points ─────────────────────────────────────────────
// Hard product (seats) and soft product (service) each contribute their own
// points to the quality score. `basic` is a deliberate LCC tradeoff: it saves
// weekly cost (see *_QUALITY_COST_PER_ROUTE in simulation.js) at a quality
// penalty; `standard` is the neutral baseline.

export const SEAT_QUALITY_POINTS = {
  basic:    -6,
  standard:  0,
  premium:  12,
  luxury:   20,
};

export const SERVICE_QUALITY_POINTS = {
  basic:    -5,
  standard:  0,
  premium:   8,
  luxury:   14,
};

/**
 * Combined quality points from a cabin config: seat grade + service, plus the
 * seat-weighted points of the cabin PRODUCTS aboard (data/seatProducts.js:
 * pitch, lie-flats, suites…). A config with no products adds exactly 0 here.
 */
export function cabinQualityPoints(config) {
  return (SEAT_QUALITY_POINTS[config?.seatQuality ?? 'standard'] ?? 0)
       + (SERVICE_QUALITY_POINTS[config?.serviceQuality ?? 'standard'] ?? 0)
       + cabinProductPoints(config).blended;
}

/**
 * How far each segment's view of the cabin sits from the blended score: the
 * leisure passenger sits in economy and sees its pitch and screens; the
 * business passenger sits up front and sees the lie-flats. Both 0 with no
 * products, so an offer's segment scores equal its qualityScore exactly.
 */
export function cabinSegmentQualityDelta(config) {
  const p = cabinProductPoints(config);
  return { leisure: p.leisure - p.blended, business: p.business - p.blended };
}

/** An offer's quality as the LEISURE segment experiences it (falls back to qualityScore). */
export const leisureQ  = (o) => o.qualityScoreLeisure  ?? o.qualityScore;
/** An offer's quality as the BUSINESS segment experiences it (falls back to qualityScore). */
export const businessQ = (o) => o.qualityScoreBusiness ?? o.qualityScore;
const segmentQ = (o, segment) => (segment === 'business' ? businessQ(o) : leisureQ(o));

/**
 * Business travelers demand a credible product — even without airline
 * competition they have alternatives (rail, another hub, a video call, not
 * traveling). Capturable business demand scales with quality: ~0.88× at
 * quality 30, 1.0× at the 65 baseline, ~1.12× at 100.
 *
 * Applied per-offer in monopoly markets and share-weighted across the market
 * in competitive ones (an all-budget market shrinks its business pool), so
 * quality pays business demand twice: a bigger pool AND a bigger slice.
 */
export function businessQualityCapture(qualityScore) {
  const q = Math.max(0, Math.min(100, qualityScore ?? 65));
  return Math.max(0.6, Math.min(1.15, 1 + (q - 65) * 0.0035));
}

/**
 * High quality also stretches what business travelers consider a fair premium
 * fare: the effective business reference price used for elasticity and the
 * fare choke scales ~0.93× at quality 30 → 1.0× at 65 → ~1.07× at 100. A
 * flagship product can hold a fatter business fare before demand collapses;
 * a bare-bones one gets punished for premium pricing sooner.
 */
export function businessFareTolerance(qualityScore) {
  const q = Math.max(0, Math.min(100, qualityScore ?? 65));
  return Math.max(0.9, Math.min(1.1, 1 + (q - 65) * 0.002));
}

// ─── Design age (era games only) ─────────────────────────────────────────────
// fleetAgeYears above is AIRFRAME wear: it bottoms out at ~13 years and knows
// nothing about the design. So a 707 delivered in 2000 as a 7-year-old used
// frame scored nearly like a new A320 — and a 1950s propliner kept flying
// into the jet age cost the player nothing in the cabin. Passengers notice
// the generation of what they're sitting in (noise, cabin width, bins, pressurisation),
// so in an era world the TYPE's age — calendar year minus EIS — is its own
// quality term: nothing for DESIGN_AGE_GRACE_YEARS, then −1 point a year to
// −DESIGN_AGE_MAX_PENALTY at DESIGN_AGE_CAP_YEARS. Every era year has a
// zero-penalty type in every category (checked 1950–2030), so the push is
// always towards something you can actually buy. Pure years since EIS: a
// long-running line (A320ceo, 737 Classic) ages like any other design — that
// is the nudge towards the next generation.
//
// Classic worlds (calYear null) are frozen at 2026 and untouched: parity
// invariant, same as every other era branch. A type without an eis scores 0.
export const DESIGN_AGE_GRACE_YEARS  = 15;
export const DESIGN_AGE_CAP_YEARS    = 35;
export const DESIGN_AGE_MAX_PENALTY  = 20;

/**
 * Quality points (≤ 0) for flying a type whose design is `calYear − eis` years
 * old. Defaults to the era calendar the reducer publishes; null → 0.
 */
export function designAgeQualityPts(type, calYear = getEraCalendarYear()) {
  if (calYear == null || type?.eis == null) return 0;
  // Supersonic is exempt, as it is from the delivered-age bands in aircraft.js:
  // Concorde is the only type in its class (nothing newer to move to) and a
  // deliberate prestige money-loser — a vintage penalty would just retire it.
  if (type.category === 'Supersonic') return 0;
  const years = calYear - type.eis;
  if (years <= DESIGN_AGE_GRACE_YEARS) return 0;
  const slope = DESIGN_AGE_MAX_PENALTY / (DESIGN_AGE_CAP_YEARS - DESIGN_AGE_GRACE_YEARS);
  return -Math.min(DESIGN_AGE_MAX_PENALTY, (years - DESIGN_AGE_GRACE_YEARS) * slope);
}

export function computeQualityScore({ onTimeRate, cabinPoints, serviceLevel, fleetAgeYears, customerRating, designAgePts = 0 }) {
  const onTimePoints    = onTimeRate * 30;          // max 30
  // Prefer explicit cabin points (seat + service); legacy serviceLevel fallback.
  const productPts      = cabinPoints
    ?? ({ economy: 0, premium: 12, business: 22 }[serviceLevel] ?? 0);
  const agePts          = Math.max(0, 20 - fleetAgeYears * 1.5); // max 20 (new a/c), 0 at ~13yr
  const ratingPts       = (customerRating / 5) * 28; // max 28

  return Math.max(0, Math.min(100, Math.round(onTimePoints + productPts + agePts + ratingPts + (designAgePts ?? 0))));
}

/**
 * Hub connectivity bonus for an airline on a given route.
 * Rewards airlines whose hub matches origin or destination —
 * connecting traffic feeds demand to that flight.
 *
 * TODO: extend to count actual connections through the network.
 *
 * @param {string} airlineHub   - IATA code of airline's primary hub
 * @param {string} origin
 * @param {string} destination
 * @returns {number}  0.0–0.25
 */
// ── Hub connectivity ───────────────────────────────────────────────────────
// A hub is worth something to a passenger because of everywhere ELSE it goes.
// The model used to grant a flat 0.20 to any route touching your hub, so a
// single aeroplane flying one line out of JFK looked, to the demand model,
// exactly like a carrier with forty spokes there. That made "designate a hub"
// a free +0.20 on your first route and worth nothing thereafter — the reward
// for actually building a network was zero.
//
// The curve saturates: the first few spokes matter most (they are what turns a
// station into a connecting point at all), and the fiftieth adds almost
// nothing. Calibrated so a TWELVE-spoke hub scores exactly the old 0.20 —
// that is the network the flat number was implicitly describing.

/** Bonus for a station your airline connects nothing else to. */
export const CONNECTIVITY_MIN_BONUS = 0.05;
/** Asymptote — the biggest connecting complex in the world. */
export const CONNECTIVITY_MAX_BONUS = 0.275;
/** Spokes at which the curve reaches half its range. */
export const CONNECTIVITY_HALF_SPOKES = 6;
/**
 * The spoke count that reproduces the historical flat 0.20. Every caller that
 * doesn't know an airline's real network (AI competitors, human rivals whose
 * route list we never see) uses it, so their offers are unchanged.
 */
export const CONNECTIVITY_LEGACY_SPOKES = 12;

/**
 * Connectivity bonus for a hub with `spokes` distinct onward destinations.
 * 0 spokes is not a hub and scores nothing.
 *
 * @param {number} spokes
 * @returns {number} 0 … CONNECTIVITY_MAX_BONUS
 */
export function connectivityBonusForSpokes(spokes) {
  const s = Math.max(0, Number(spokes) || 0);
  if (s <= 0) return 0;
  return CONNECTIVITY_MIN_BONUS
    + (CONNECTIVITY_MAX_BONUS - CONNECTIVITY_MIN_BONUS) * (s / (s + CONNECTIVITY_HALF_SPOKES));
}

/**
 * @param {string} airlineHub
 * @param {string} origin
 * @param {string} destination
 * @param {number} [spokes=CONNECTIVITY_LEGACY_SPOKES] distinct onward destinations
 *                 this airline serves from that hub. Omit when unknown.
 */
export function computeConnectivityBonus(airlineHub, origin, destination, spokes = CONNECTIVITY_LEGACY_SPOKES) {
  if (!airlineHub) return 0;
  if (airlineHub !== origin && airlineHub !== destination) return 0;
  return connectivityBonusForSpokes(spokes);
}

/**
 * Compute utility score for one airline on one segment.
 * Higher = more attractive to passengers.
 *
 * @param {AirlineOffer} offer
 * @param {RouteMarket}  market
 * @param {'leisure'|'business'} segment
 * @returns {number}
 */
/** Frequency utility weights in demand model v4 (see computeUtility). */
export const FREQUENCY_WEIGHT_V4 = { leisure: 0.7, business: 1.4 };

export function computeUtility(offer, market, segment, out = null) {
  const w        = UTILITY_WEIGHTS[segment];
  const price    = segment === 'business' && offer.businessPrice != null
                   ? offer.businessPrice
                   : offer.economyPrice;
  const refPrice = segment === 'business'
                   ? market.referencePrice * BUSINESS_PRICE_MULTIPLIER
                   : market.referencePrice;

  // priceSensitivityReduction (−0.2…+0.35, from loyalty program + reputation)
  // scales how much price matters to THIS airline's passengers: loyal members
  // and a trusted brand blunt undercutting rivals; a poor reputation makes
  // passengers more price-driven.
  // Loyalty-pools members shrug off a rival's undercut too — but only here,
  // inside the share fight (loyaltySensReduction is never read by the pools).
  const sens        = 1 - (offer.priceSensitivityReduction ?? 0) - (offer.loyaltySensReduction ?? 0);
  const priceUtil   = -(price / refPrice) * w.price * sens;
  const qualityUtil = (segmentQ(offer, segment) / 100) * w.quality;
  // Demand model v4: the frequency S-curve. log1p(f)·w makes share ∝ (1+f)^w,
  // so a weight above 1 rewards frequency share MORE than proportionally —
  // three times a rival's departures wins ~80% of business travellers, not
  // ~70% — which is how real carriers win markets with frequency.
  //
  // The connection model's synthetic "outside option" (network.js, airlineId
  // '__outside__': every alternative a traveller has, at 35 a week) is a
  // calibration device, not a timetable. It keeps its v3 frequency term plus
  // the v4 increment a DAILY carrier would get, so a daily connection is
  // scored against it exactly as before and only a busier or thinner
  // connection moves.
  const fw = scheduleDemandOn() ? (FREQUENCY_WEIGHT_V4[segment] ?? w.frequency) : w.frequency;
  const freqUtil    = (offer.airlineId === '__outside__' && fw !== w.frequency)
    ? Math.log1p(offer.weeklyFrequency) * w.frequency + (fw - w.frequency) * Math.log1p(7)
    : Math.log1p(offer.weeklyFrequency) * fw;
  // ?? 0, or an offer built without the field NaN-poisons BOTH softmaxes and
  // every carrier on the pair books NaN passengers.
  const connUtil    = offer.connectivityBonus ?? 0;
  // Targeted campaigns at either endpoint (net of rival ad pressure). Offers
  // that carry no marketingBoost are unaffected — this term is 0 for every
  // caller that hasn't opted in.
  const mktUtil     = (offer.marketingBoost ?? 0) * w.marketing;
  // Brand reach — brand awareness × reputation × loyalty × alliance, net of
  // rival ad pressure, collapsed into ONE multiplier by weeklyTick (1 = an
  // established carrier at parity, <1 = a brand the market doesn't know yet).
  //
  // It enters as log(brandReach) because softmax share ∝ exp(utility): adding
  // log(b) multiplies this offer's exponential weight by exactly b, so the
  // contested path applies the same magnitude the monopoly path applies to the
  // demand pool. An unknown carrier therefore loses passengers TO ITS RIVALS
  // here, and loses them to "didn't fly at all" on a monopoly — which is what
  // an unknown brand actually does.
  //
  // This used to be a multiplier on route REVENUE applied after the share fight
  // and after the capacity cap, so it moved neither share nor passengers — it
  // silently changed the fare. See the brandReachFor note in simulation.js.
  //
  // Offers that don't carry the field (AI competitors, previews, tests) sit at
  // parity and are scored exactly as before. Floored at 0.01 so a pathological
  // 0 can't produce -Infinity and NaN out the far side.
  const brandUtil   = Math.log(Math.max(offer.brandReach ?? 1, 0.01)) * w.brand;
  // Airport lounges — a ground product, so it moves the BUSINESS segment and
  // nothing else (UTILITY_WEIGHTS.leisure.lounge is 0, which zeroes this term
  // outright rather than relying on a branch). Same log form and the same reason
  // as brandUtil above: softmax share ∝ exp(utility), so log(appeal) multiplies
  // this offer's weight by exactly `appeal` and the contested path applies the
  // same magnitude _monopolyResult applies to the business pool. Offers that
  // don't carry the field (AI rivals, previews, tests) sit at parity.
  const loungeUtil  = Math.log(Math.max(offer.loungeAppeal ?? 1, 0.01)) * (w.lounge ?? 0);

  // Airport appeal — the same log identity as brandUtil and loungeUtil, and for
  // the same reason: softmax share is proportional to exp(utility), so
  // log(appeal) multiplies this offer's weight by exactly `appeal`. Weight 1.0
  // on BOTH segments (an unusable airport is unusable whoever you are), which
  // makes the contested treatment the faithful translation of the multiplicative
  // factor the monopoly path applies to the pool. Offers that resolve to a
  // primary airport — or to no registry entry at all — get log(1) = 0 and are
  // scored exactly as before.
  const appealUtil  = Math.log(Math.max(offerAirportAppeal(offer), 0.001)) * (w.appeal ?? 0);

  // Travel partnerships — one segment each, the lounge identity again (see the
  // UTILITY_WEIGHTS note). Offers without the fields sit at log(1) = 0.
  const travelUtil  = Math.log(Math.max(offer.travelLeisureAppeal ?? 1, 0.01)) * (w.travelLeisure ?? 0)
                    + Math.log(Math.max(offer.travelBusinessAppeal ?? 1, 0.01)) * (w.travelBusiness ?? 0);

  // Peak hours (models/peakHours.js; peak-hour games only): when the
  // airline's flights on this pair leave and land. One segment each, the
  // travel-partner identity again. Offers without the fields sit at 0.
  const timetableUtil = Math.log(Math.max(offer.timetableLeisure ?? 1, 0.01)) * (w.timetableLeisure ?? 0)
                      + Math.log(Math.max(offer.timetableBusiness ?? 1, 0.01)) * (w.timetableBusiness ?? 0);

  // Loyalty pools: the airline's member standing on this pair. Share only.
  const loyaltyUtil = Math.log(Math.max(offer.loyaltyAppeal ?? 1, 0.01)) * (w.loyalty ?? 0);

  // The jet age (models/jetAge.js; era worlds only): a propeller airliner on a
  // longer sector once jets are flying. The airport-appeal identity again —
  // weight 1 on both segments, so log(appeal) multiplies the offer's softmax
  // weight by exactly the factor _monopolyResult applies to its pool. Offers
  // without the field (jets, classic worlds, AI, synthetic connections) are 0.
  const jetUtil     = Math.log(Math.max(offer.jetAgeAppeal ?? 1, 0.01));

  // The Brand page explains a carrier's pull term by term. Filling an optional
  // out-object (rather than returning one) keeps the hot path allocation-free
  // and makes this function the ONE place the terms are defined, so the page
  // can never describe a different sum from the one the share fight uses.
  if (out) {
    out.price = priceUtil; out.quality = qualityUtil; out.frequency = freqUtil;
    out.connectivity = connUtil; out.marketing = mktUtil; out.brand = brandUtil;
    out.lounge = loungeUtil; out.airport = appealUtil; out.travel = travelUtil;
    out.loyalty = loyaltyUtil; out.jetAge = jetUtil; out.timetable = timetableUtil;
  }
  return priceUtil + qualityUtil + freqUtil + connUtil + mktUtil + brandUtil + loungeUtil + appealUtil + travelUtil + loyaltyUtil + jetUtil + timetableUtil;
}

/**
 * The awareness ramp's share-fight term (market-development worlds only): a
 * player still new on a route wins share gradually. Added on top of
 * computeUtility by computeMarketShare; 0 for everyone else.
 */
export function awarenessRampUtil(market, offer) {
  return (market?.awareness != null && market.awareness < 1 && offer?.airlineId === 'player')
    ? Math.log(Math.max(market.awareness, 0.01)) : 0;
}

/** The terms of {@link computeUtility}, by name, plus their `total`. */
export const UTILITY_PARTS = ['price', 'quality', 'frequency', 'connectivity', 'marketing', 'brand',
  'lounge', 'airport', 'travel', 'loyalty', 'jetAge', 'timetable'];

/**
 * computeUtility, term by term: { price, quality, frequency, connectivity,
 * marketing, brand, lounge, airport, travel, loyalty, jetAge, total }. `total`
 * is computeUtility's own return value, so the parts always sum to exactly what
 * the share fight scores.
 */
export function computeUtilityParts(offer, market, segment) {
  const out = {};
  out.total = computeUtility(offer, market, segment, out);
  return out;
}

/**
 * Airport appeal for an offer — how much of a metro's travellers the airports it
 * actually uses can reach.
 *
 * `data/metros.js` prices every member pair of a metro pair at the SAME metro
 * total, which is right: New York↔London is one market however you fly it. What
 * stops a lone Newburgh–Stansted service from harvesting all of it is appeal —
 * per-member, haul-aware, with perimeter rules (LGA/DCA/LCY beyond their
 * perimeter collapse to a twentieth).
 *
 * The registry, the tables and the tests for this all shipped; the resolver did
 * not, so `airportAppeal`/`pairAppeal` sat imported-but-uncalled and every
 * secondary field scored at parity. Measured before this: SWF–LHR and JFK–LHR
 * both returned a pool of 27,510, ratio 1.000.
 *
 * Resolution order mirrors brandReach: an explicit `offer.airportAppeal` wins
 * (so a caller can pin it), otherwise it is derived from the offer's real
 * endpoint codes, and anything unresolvable sits at parity rather than
 * penalising an offer for missing metadata.
 *
 * @param {{origin?: string, destination?: string, airportAppeal?: number}} offer
 * @returns {number} 0…1 (1 = a primary airport, or not in the registry at all)
 */
export function offerAirportAppeal(offer) {
  if (offer?.airportAppeal != null) {
    const explicit = Number(offer.airportAppeal);
    return Number.isFinite(explicit) && explicit > 0 ? explicit : 1;
  }
  const o = offer?.origin, d = offer?.destination;
  if (!o || !d) return 1;
  const ao = getAirport(o), ad = getAirport(d);
  if (!ao || !ad) return 1;
  const domestic = ao.country === ad.country;
  return pairAppeal(o, d, domestic, routeDistance(o, d));
}

/**
 * How much of a metro pair's travellers the SET of offers serving it can reach
 * between them — `1 − ∏(1 − appeal_i)`.
 *
 * One primary airport anywhere in the fight and this is 1.0: the market is fully
 * served, and appeal then only decides who wins it (the utility term). A lane
 * flown solely out of weak secondary fields genuinely shrinks — those travellers
 * drive, connect elsewhere, or do not go. For a single offer it reduces to that
 * offer's own appeal, which is exactly the monopoly rule, so the contested and
 * monopoly paths agree at the boundary.
 */
export function offersAppealCapture(offers) {
  let unreached = 1;
  for (const o of offers ?? []) {
    unreached *= (1 - Math.min(1, Math.max(0, offerAirportAppeal(o))));
    if (unreached <= 0) return 1;
  }
  return 1 - unreached;
}

/**
 * How much of a pair's travellers the SET of offers can reach between them by
 * brand — `1 − ∏(1 − min(1, brandReach_i))`. The brand sibling of
 * offersAppealCapture, and the contested-path half of the monopoly rule that
 * multiplies the pool by brandReach.
 *
 * One known brand in the fight and this is 1.0: everyone considers someone,
 * and reach then only decides who wins (the ln(brandReach) utility term). Two
 * unknown brands do NOT between them reach the whole market — before this they
 * did: reach cancelled inside the softmax, so two start-ups splitting a pair
 * were handed 100% of it while either alone reached 45%. Spill recapture made
 * that visible (a capped start-up rival handed its half back, and the player
 * carried MORE than in a monopoly), but the duplication was always there. For
 * a single offer it reduces to that offer's own reach — the monopoly rule — so
 * the two paths agree at the boundary. Reach above 1 counts as 1 here; the
 * utility term still rewards it with share.
 */
export function offersBrandCapture(offers) {
  let unreached = 1;
  for (const o of offers ?? []) {
    unreached *= (1 - Math.min(1, Math.max(0, o?.brandReach ?? 1)));
    if (unreached <= 0) return 1;
  }
  return 1 - unreached;
}

/**
 * Softmax over an array of utility values.
 * Returns an array of market share fractions (sum = 1).
 *
 * @param {number[]} utilities
 * @returns {number[]}
 */
export function softmax(utilities) {
  const max  = Math.max(...utilities);          // numerical stability
  const exps = utilities.map(u => Math.exp(u - max));
  const sum  = exps.reduce((a, b) => a + b, 0);
  return exps.map(e => e / sum);
}

/**
 * Compute market share and revenue for ALL airlines on a route.
 *
 * @param {RouteMarket}    market
 * @param {AirlineOffer[]} offers   - one per airline serving this route
 * @returns {MarketShareResult[]}
 */
/** Id prefix of every rival one-stop offer (defined here so demand.js need not import network.js). */
export const RIVAL_CONN_PREFIX = '__rival_conn__';

// DEBUG_MS=1 dumps every contested share fight to stderr (node only; the
// engine also runs in the browser, where `process` does not exist).
const DEBUG_MS = typeof process !== 'undefined' && !!process.env?.DEBUG_MS;

export function computeMarketShare(market, offers, { legacy = false } = {}) {
  // The hub-connectivity package is one switch (network.js hubPackageOn):
  // callers on an OFF world pass { legacy: true } and get the pre-package
  // allocation, unchanged. Nothing passed = the modern rules.
  if (legacy) return _computeMarketShareLegacy(market, offers);
  if (offers.length === 0) return [];

  // Single airline: monopoly, no softmax needed
  if (offers.length === 1) {
    return [_monopolyResult(market, offers[0])];
  }

  // Competitive market: softmax share allocation with price elasticity on market size.
  // Elasticity compresses the total market based on the share-weighted average price
  // across all carriers, so pricing above the reference price shrinks the pie rather
  // than just redistributing share.  Each airline's effective demand is:
  //   market.demand × elasticityFactor × softmaxShare
  //
  // Competitive fare compression: rivals lower what travelers consider a "normal"
  // fare on the pair (real-world yields compress when a second carrier enters, on
  // top of the passenger split). The elasticity/choke reference drifts down 5% per
  // additional carrier, floored at −10% — so holding monopoly-era fares in a
  // contested market shrinks demand instead of merely splitting it.
  // Distinct CARRIERS, not offers. Since the share fight pools a whole metro
  // pair, one airline can now bring several offers to it (JFK–LHR and EWR–LHR
  // are different products) — counting offers would have an airline compressing
  // the market's fares against itself simply for serving two of its own
  // airports. Offers with no airlineId are treated as distinct, which is what
  // every pre-metro caller gets and keeps their arithmetic identical.
  // Rival ONE-STOP itineraries are not extra carriers for this purpose
  // (HUB_CONNECTIVITY_PLAN.md §3.4): a connection over someone's hub does not
  // compress the pair's nonstop fare ladder the way a second nonstop does.
  const distinctCarriers = new Set(
    offers.filter(o => !String(o.airlineId ?? '').startsWith(RIVAL_CONN_PREFIX))
      .map((o, i) => o.airlineId ?? `__offer${i}`)).size;
  const fareCompression = Math.max(
    COMPETITIVE_FARE_COMPRESSION_FLOOR,
    1 - COMPETITIVE_FARE_COMPRESSION_PER_RIVAL * (distinctCarriers - 1)
  );
  const compressedRef    = market.referencePrice * fareCompression;
  const compressedBizRef = compressedRef * BUSINESS_PRICE_MULTIPLIER;

  // Awareness ramp (market-development worlds only): the player's route
  // maturity, moved out of the pool and into utility. log(ramp) multiplies the
  // offer's softmax weight by exactly the ramp, so a newcomer wins share
  // gradually — but it is deliberately NOT in offersBrandCapture below: it moves
  // passengers between carriers, never out of the market. Absent everywhere
  // else (market.awareness undefined → 0).
  const awareUtil = (o) => awarenessRampUtil(market, o);
  const leisureUtils  = offers.map(o => computeUtility(o, market, 'leisure') + awareUtil(o));
  // Business softmax EXCLUDES economy-only offers (no business cabin). Otherwise a
  // cheap all-economy carrier captures business-segment share it cannot sell —
  // phantom pax that earn $0, inflate its load factor, and (for player configs with
  // totalSeats) eat its own leisure capacity, while starving full-service rivals of
  // J demand. Zeroing their share renormalises the pool over business-capable
  // carriers and propagates through avgBusinessPrice, marketBizCapture and the pax
  // allocation below (all multiply by businessShares[i]). If NO carrier offers
  // business, the whole segment is unserved here (shares all 0).
  const bizCapable = offers.map(o => o.businessPrice != null && (o.businessSeats ?? 0) > 0);
  const anyBiz = bizCapable.some(Boolean);
  const businessUtils = offers.map((o, i) =>
    anyBiz && !bizCapable[i] ? -Infinity : computeUtility(o, market, 'business') + awareUtil(o));
  const leisureShares  = softmax(leisureUtils);
  const businessShares = anyBiz ? softmax(businessUtils) : offers.map(() => 0);

  // Weighted-average prices across the market — weighted by the share each
  // offer would actually SELL (softmax share × its fare choke), not by softmax
  // share alone. An offer priced past the choke cap sells nothing, and letting
  // it drag the "market price" up shrank the whole pool for everyone else: three
  // $650 one-stops on a $478 pair took the pool down 15% while carrying nobody.
  const bizPriceOf = (o) => (o.businessPrice != null ? o.businessPrice : o.economyPrice * BUSINESS_PRICE_MULTIPLIER);
  const weightedAvg = (priceOf, shares, refForChoke, qualityOf) => {
    let num = 0, den = 0;
    offers.forEach((o, i) => {
      const w = shares[i] * priceChokeFactor(priceOf(o), refForChoke(o), qualityOf(o), o.pricingHeadroom);
      num += priceOf(o) * w; den += w;
    });
    // Everyone choked: fall back to the plain share-weighted mean.
    return den > 0 ? num / den : offers.reduce((s, o, i) => s + priceOf(o) * shares[i], 0);
  };
  const avgLeisurePrice  = weightedAvg(o => o.economyPrice, leisureShares, () => compressedRef, leisureQ);
  const avgBusinessPrice = weightedAvg(bizPriceOf, businessShares,
    o => compressedBizRef * businessFareTolerance(businessQ(o)), businessQ);

  // Elasticity factors: demand shrinks when average market price is above the
  // (competition-compressed) reference
  const leisureElasticityFactor  = Math.pow(compressedRef / Math.max(avgLeisurePrice,  1), ELASTICITY.leisure);
  const businessElasticityFactor = Math.pow(
    compressedBizRef / Math.max(avgBusinessPrice, 1),
    ELASTICITY.business
  );
  // When NO carrier on the pair sells a business cabin, the business travellers
  // do not stop existing — they buy economy tickets, exactly as the monopoly
  // path has always folded them (_monopolyResult's `noBusiness` branch). This
  // used to zero the shares AND drop the pool, so the moment a second
  // all-economy carrier appeared on a pair the whole J segment vanished from
  // the market: two identical LCCs together carried ~38% less than one of them
  // alone, and the contested and monopoly paths described two different worlds.
  // Schedule demand (demand model v4; exactly 1 otherwise): how much of the
  // pair the COMBINED timetable can serve — two carriers at 7 a week give the
  // market a 14-a-week schedule. For one offer this is its own frequency, so
  // the contested and monopoly paths agree where they meet.
  // The connection model's synthetic outside option is not a timetable.
  const pairFrequency = offers.reduce((s, o) =>
    s + (o.airlineId === '__outside__' ? 0 : Math.max(0, o.weeklyFrequency ?? 0)), 0);
  const schedL = scheduleConvenience(pairFrequency, 'leisure',  market.distanceKm);
  const schedB = scheduleConvenience(pairFrequency, 'business', market.distanceKm);
  const leisurePool = anyBiz
    ? market.leisureDemand * schedL
    : market.leisureDemand * schedL + market.businessDemand * schedB;
  // How much of the metro pair these offers can reach BETWEEN them. One primary
  // airport in the fight and this is 1.0 — the market is fully served and appeal
  // only decides who wins it, via the utility term. A lane flown solely out of
  // weak secondary fields shrinks. For a single offer it equals that offer's own
  // appeal, i.e. exactly the monopoly rule, so the two paths agree where they
  // meet.
  // The jet age (models/jetAge.js): a pair flown only by propellers on a long
  // sector reaches fewer travellers; one jet in the fight and it is 1.0. For a
  // single offer it is that offer's own appeal — the monopoly rule.
  const appealCapture = offersAppealCapture(offers) * offersJetAgeCapture(offers);
  // Business pool scales with the market's share-weighted quality: an
  // all-budget pair loses business travelers to other modes entirely, while a
  // premium-served market attracts extra (see businessQualityCapture).
  const marketBizCapture = offers.reduce(
    (s, o, i) => s + businessQualityCapture(businessQ(o)) * businessShares[i], 0);
  // The pool BEFORE brand: everyone these airports and fares could carry.
  const leisureBase  = Math.round(leisurePool * appealCapture * Math.min(1.5, leisureElasticityFactor));
  const businessBase = Math.round(
    market.businessDemand * schedB * appealCapture * Math.min(1.5, businessElasticityFactor) * marketBizCapture);
  // …of whom this many consider at least one of the carriers (offersBrandCapture).
  const brandCapture = offersBrandCapture(offers);
  const adjustedLeisureDemand  = Math.round(leisureBase  * brandCapture);
  const adjustedBusinessDemand = Math.round(businessBase * brandCapture);
  // …and no single carrier can ever carry more than it would ALONE on the pair
  // at its own fare — the monopoly rule (_monopolyResult's pool: brand reach,
  // appeal, own-price elasticity and choke), applied per offer as a ceiling on
  // raw + spill. Without it a full rival's spill flowed to a pricey or unknown
  // carrier until it carried more than a monopoly would have, because the
  // contested pool is sized on the share-weighted AVERAGE fare, not on the fare
  // those spilled passengers would actually have to pay.
  // When NO carrier sells business, the business travellers are in the leisure
  // pool above (leisurePool), so each economy-only ceiling must count them too.
  const soloCeil   = offers.map(o => _soloCeiling(market, o, compressedRef, { foldBusiness: !anyBiz }));
  const reachCeilL = soloCeil.map(c => c.leisure);
  const reachCeilB = soloCeil.map(c => c.business);

  // ── Raw allocation: elastic pool × softmax share × per-fare choke ──────────
  // The choke drives an individual carrier's demand to ~0 as its own fare
  // approaches the cap, even though the share softmax alone would still hand it
  // a sliver of the market.
  //
  // The choke is a LIMIT, not a deletion: the share the softmax hands an
  // over-priced offer minus what its fare can sell is demand that goes to the
  // other carriers (through the same spill machinery as a full cabin), not
  // demand that ceases to exist. Before this, an offer priced past the cap was
  // a sink — it won share and sold nothing, and the passengers vanished.
  const chokeB = offers.map(offer =>
    priceChokeFactor(bizPriceOf(offer), compressedBizRef * businessFareTolerance(businessQ(offer)), businessQ(offer), offer.pricingHeadroom));
  const chokeL = offers.map(offer =>
    priceChokeFactor(offer.economyPrice, compressedRef, leisureQ(offer), offer.pricingHeadroom));
  const rawBusinessFull = offers.map((offer, i) => adjustedBusinessDemand * businessShares[i]);
  const rawLeisureFull  = offers.map((offer, i) => adjustedLeisureDemand  * leisureShares[i]);
  const rawBusiness = rawBusinessFull.map((v, i) => v * chokeB[i]);
  const rawLeisure  = rawLeisureFull.map((v, i)  => v * chokeL[i]);

  // ── Capacity, with spill recapture ─────────────────────────────────────────
  // Business is capped at its own cabin; leisure may then use ALL remaining
  // physical seats (premium + economy), so excess leisure demand fills spare
  // seats instead of being discarded.
  //
  // A capped offer's unserved demand is NOT discarded: it is re-allocated among
  // the offers that still have room, pro rata to their raw allocation, until
  // nothing spills or nobody has room (allocateWithSpill). Before this, a rival
  // with 10 seats and a good fare could "take" thousands of passengers it could
  // not carry, and they vanished from the market — a connecting itinerary,
  // seat-thin by construction, did it on every pair it touched. Demand is now
  // lost only when every carrier on the pair is full.
  // What each offer cannot sell of its own allocation at its fare is handed to
  // the others pro rata to what THEY sell (choked raw), choked again at the
  // receiver's fare; the second-order remainder stays home. Then seats.
  const startB = chokeRedistribute(rawBusinessFull, chokeB);
  const startL = chokeRedistribute(rawLeisureFull,  chokeL);
  const bizCap = offers.map(o => (o.businessPrice != null && Number.isFinite(o.businessSeats)) ? Math.max(0, o.businessSeats) : Infinity);
  const businessPaxArr = allocateWithSpill(startB, bizCap, reachCeilB, rawBusiness);
  const leisureCap = offers.map((o, i) => {
    // Prefer true total capacity; fall back to economy-seat cap (never below it).
    const bizPax = Math.min(businessPaxArr.demand[i], bizCap[i]);
    const cap = o.totalSeats != null ? o.totalSeats - bizPax : o.economySeats;
    return Number.isFinite(cap) ? Math.max(0, cap) : Infinity;
  });
  const leisurePaxArr = allocateWithSpill(startL, leisureCap, reachCeilL, rawLeisure);

  if (DEBUG_MS) {
    console.error(`[ms] ${market.origin}-${market.destination} ref ${market.referencePrice} pool L ${market.leisureDemand} B ${market.businessDemand} → base L ${leisureBase} B ${businessBase} capture ${brandCapture.toFixed(3)} avgL ${avgLeisurePrice.toFixed(0)}`);
    offers.forEach((o, i) => console.error(`   ${String(o.airlineId).padEnd(14)} $${o.economyPrice} seats ${o.totalSeats ?? o.economySeats} reach ${o.brandReach ?? 1} share ${leisureShares[i].toFixed(3)} rawL ${rawLeisure[i].toFixed(0)} → L ${leisurePaxArr.demand[i].toFixed(0)} cap ${leisureCap[i]} ceil ${reachCeilL[i].toFixed(0)} ${leisurePaxArr.capped[i] ? 'CAPPED' : ''}`));
  }
  return offers.map((offer, i) => {
    const lShare = leisureShares[i];
    const bShare = businessShares[i];
    // The demand the market GENERATED for this offer — its own raw allocation
    // plus any spill it received — before its seat count is consulted. The load
    // models downstream (nwrDemandScale, directionalLoadMultiplier) apply
    // min(demand, capacity) themselves, so feeding them the capped figure locked
    // them permanently into the demand<=capacity regime.
    const leisurePaxUncapped  = Math.round(leisurePaxArr.demand[i]);
    const businessPaxUncapped = Math.round(businessPaxArr.demand[i]);
    const leisurePax  = Math.round(Math.min(leisurePaxArr.demand[i],  leisureCap[i]));
    const businessPax = Math.round(Math.min(businessPaxArr.demand[i], bizCap[i]));
    const leisureCapped  = leisurePaxArr.capped[i];
    const businessCapped = businessPaxArr.capped[i];

    const economyRevenue  = leisurePax  * offer.economyPrice;
    const businessRevenue = offer.businessPrice != null ? businessPax * offer.businessPrice : 0;

    return {
      airlineId:       offer.airlineId,
      leisureShare:    lShare,
      businessShare:   bShare,
      leisurePax,
      businessPax,
      leisurePaxUncapped,
      businessPaxUncapped,
      totalPax:        leisurePax + businessPax,
      economyRevenue:  Math.round(economyRevenue),
      businessRevenue: Math.round(businessRevenue),
      totalRevenue:    Math.round(economyRevenue + businessRevenue),
      capacityCapped:  leisureCapped || businessCapped,
    };
  });
}

/**
 * Allocate demand against per-offer limits with spill recapture.
 *
 * Each offer has two limits: `cap` (seats) and `ceil` (what it would carry
 * alone at its own fare — _soloCeiling; Infinity when unbounded). Each round,
 * every open offer whose demand exceeds min(cap, ceil) is pinned there and its
 * excess pooled; the pool is handed to the offers still open, pro rata to their
 * RAW allocation (share × fare choke — an offer the choke drove to zero attracts
 * no spill either). Repeats until a round spills nothing or nobody is open, so
 * it terminates in at most `raw.length` rounds. Demand nobody open can take is
 * lost — every seat full, or nobody left whose fare and brand the rest of the
 * market would accept.
 *
 * @param {number[]} raw   demand generated for each offer
 * @param {number[]} cap   seats available to each offer (Infinity = unlimited)
 * @param {number[]} [ceil]    solo ceiling per offer (Infinity = none)
 * @param {number[]} [weights] how spill is shared among open offers (default:
 *                             their current demand). The caller passes the
 *                             CHOKED raw allocation, so an offer its fare drove
 *                             to zero attracts no spill either.
 * @returns {{ demand: number[], capped: boolean[] }}  demand = min(raw + spill
 *          received, ceil) — may exceed cap (caller applies min); capped marks
 *          the offers pinned by SEATS (an offer at its solo ceiling is not
 *          "capped": it has room, just nobody left who would buy from it).
 */
export function allocateWithSpill(raw, cap, ceil = null, weights = null) {
  const demand = raw.map(v => Math.max(0, v || 0));
  const capped = raw.map(() => false);
  const closed = raw.map(() => false);
  const lim = (i) => Math.min(cap[i], ceil ? ceil[i] : Infinity);
  for (let round = 0; round <= raw.length; round++) {
    let spill = 0;
    for (let i = 0; i < demand.length; i++) {
      if (closed[i]) continue;
      const l = lim(i);
      if (demand[i] > l) {
        spill += demand[i] - l;
        if (demand[i] > cap[i]) capped[i] = true;
        demand[i] = l;
        closed[i] = true;
      }
    }
    if (spill <= 0) break;
    const w = (i) => Math.max(0, weights ? (weights[i] || 0) : demand[i]);
    let openWeight = 0;
    for (let i = 0; i < demand.length; i++) if (!closed[i]) openWeight += w(i);
    if (openWeight <= 0) break;                  // nobody open → demand is lost
    for (let i = 0; i < demand.length; i++) {
      if (!closed[i]) demand[i] += spill * w(i) / openWeight;
    }
  }
  return { demand, capped };
}

/**
 * The fare choke as a REDISTRIBUTION rather than a deletion.
 *
 * Read the choke as a willingness-to-pay curve: choke(p) is the share of the
 * travellers allocated to an offer who will actually pay p. The (1 − choke_j)
 * who refuse offer j's fare are not gone — they are handed to the other
 * offers, pro rata to what those offers sell, and each receiver i keeps only
 * the buyers its LOWER fare unlocks: (choke_i − choke_j) / (1 − choke_j).
 * Someone who refused $X at carrier A refuses $X at carrier B, so an offer at
 * the same or a higher fare receives nothing; the passengers a $650 one-stop
 * cannot sell on a $478 pair all go to the carriers priced at the reference.
 * What no receiver's fare unlocks stays home.
 */
export function chokeRedistribute(rawFull, choke) {
  const n = rawFull.length;
  const sold = rawFull.map((v, i) => Math.max(0, v || 0) * choke[i]);
  const W = sold.reduce((s, v) => s + v, 0);
  if (!(W > 0)) return sold;
  const out = sold.slice();
  for (let j = 0; j < n; j++) {
    const residual = Math.max(0, rawFull[j] || 0) * (1 - choke[j]);
    if (!(residual > 0) || choke[j] >= 1) continue;
    // Receivers: everyone but j, weighted by what they sell.
    let wSum = 0;
    for (let i = 0; i < n; i++) if (i !== j) wSum += sold[i];
    if (!(wSum > 0)) continue;
    for (let i = 0; i < n; i++) {
      if (i === j) continue;
      const unlocked = Math.max(0, choke[i] - choke[j]) / (1 - choke[j]);
      if (unlocked <= 0) continue;
      out[i] += residual * (sold[i] / wSum) * unlocked;
    }
  }
  return out;
}

/**
 * computeMarketShare as it was before HUB_CONNECTIVITY_PLAN.md — verbatim from
 * 818c2ff, the last commit before the package's first engine change. A world
 * with the package off (the existing Headwinds beta worlds) books every
 * passenger through this, byte-for-byte as before; the alphas and every new
 * world use the rewrite above. Do not "improve" this function: its only job is
 * to be identical to what those worlds have always run. Retire it with the
 * beta worlds.
 */
function _computeMarketShareLegacy(market, offers) {
  if (offers.length === 0) return [];

  // Single airline: monopoly, no softmax needed
  if (offers.length === 1) {
    return [_monopolyResult(market, offers[0])];
  }

  // Competitive market: softmax share allocation with price elasticity on market size.
  // Elasticity compresses the total market based on the share-weighted average price
  // across all carriers, so pricing above the reference price shrinks the pie rather
  // than just redistributing share.  Each airline's effective demand is:
  //   market.demand × elasticityFactor × softmaxShare
  //
  // Competitive fare compression: rivals lower what travelers consider a "normal"
  // fare on the pair (real-world yields compress when a second carrier enters, on
  // top of the passenger split). The elasticity/choke reference drifts down 5% per
  // additional carrier, floored at −10% — so holding monopoly-era fares in a
  // contested market shrinks demand instead of merely splitting it.
  // Distinct CARRIERS, not offers. Since the share fight pools a whole metro
  // pair, one airline can now bring several offers to it (JFK–LHR and EWR–LHR
  // are different products) — counting offers would have an airline compressing
  // the market's fares against itself simply for serving two of its own
  // airports. Offers with no airlineId are treated as distinct, which is what
  // every pre-metro caller gets and keeps their arithmetic identical.
  const distinctCarriers = new Set(
    offers.map((o, i) => o.airlineId ?? `__offer${i}`)).size;
  const fareCompression = Math.max(
    COMPETITIVE_FARE_COMPRESSION_FLOOR,
    1 - COMPETITIVE_FARE_COMPRESSION_PER_RIVAL * (distinctCarriers - 1)
  );
  const compressedRef    = market.referencePrice * fareCompression;
  const compressedBizRef = compressedRef * BUSINESS_PRICE_MULTIPLIER;

  const leisureUtils  = offers.map(o => computeUtility(o, market, 'leisure'));
  // Business softmax EXCLUDES economy-only offers (no business cabin). Otherwise a
  // cheap all-economy carrier captures business-segment share it cannot sell —
  // phantom pax that earn $0, inflate its load factor, and (for player configs with
  // totalSeats) eat its own leisure capacity, while starving full-service rivals of
  // J demand. Zeroing their share renormalises the pool over business-capable
  // carriers and propagates through avgBusinessPrice, marketBizCapture and the pax
  // allocation below (all multiply by businessShares[i]). If NO carrier offers
  // business, the whole segment is unserved here (shares all 0).
  const bizCapable = offers.map(o => o.businessPrice != null && (o.businessSeats ?? 0) > 0);
  const anyBiz = bizCapable.some(Boolean);
  const businessUtils = offers.map((o, i) =>
    anyBiz && !bizCapable[i] ? -Infinity : computeUtility(o, market, 'business'));
  const leisureShares  = softmax(leisureUtils);
  const businessShares = anyBiz ? softmax(businessUtils) : offers.map(() => 0);

  // Weighted-average prices across the market (share-weighted)
  const avgLeisurePrice  = offers.reduce((s, o, i) => s + o.economyPrice  * leisureShares[i],  0);
  const avgBusinessPrice = offers.reduce((s, o, i) => {
    const p = (o.businessPrice != null ? o.businessPrice : o.economyPrice * BUSINESS_PRICE_MULTIPLIER);
    return s + p * businessShares[i];
  }, 0);

  // Elasticity factors: demand shrinks when average market price is above the
  // (competition-compressed) reference
  const leisureElasticityFactor  = Math.pow(compressedRef / Math.max(avgLeisurePrice,  1), ELASTICITY.leisure);
  const businessElasticityFactor = Math.pow(
    compressedBizRef / Math.max(avgBusinessPrice, 1),
    ELASTICITY.business
  );
  // When NO carrier on the pair sells a business cabin, the business travellers
  // do not stop existing — they buy economy tickets, exactly as the monopoly
  // path has always folded them (_monopolyResult's `noBusiness` branch). This
  // used to zero the shares AND drop the pool, so the moment a second
  // all-economy carrier appeared on a pair the whole J segment vanished from
  // the market: two identical LCCs together carried ~38% less than one of them
  // alone, and the contested and monopoly paths described two different worlds.
  const leisurePool = anyBiz
    ? market.leisureDemand
    : market.leisureDemand + market.businessDemand;
  // How much of the metro pair these offers can reach BETWEEN them. One primary
  // airport in the fight and this is 1.0 — the market is fully served and appeal
  // only decides who wins it, via the utility term. A lane flown solely out of
  // weak secondary fields shrinks. For a single offer it equals that offer's own
  // appeal, i.e. exactly the monopoly rule, so the two paths agree where they
  // meet.
  const appealCapture = offersAppealCapture(offers) * offersJetAgeCapture(offers);   // + the jet age, as above
  const adjustedLeisureDemand  = Math.round(leisurePool * appealCapture * Math.min(1.5, leisureElasticityFactor));
  // Business pool scales with the market's share-weighted quality: an
  // all-budget pair loses business travelers to other modes entirely, while a
  // premium-served market attracts extra (see businessQualityCapture).
  const marketBizCapture = offers.reduce(
    (s, o, i) => s + businessQualityCapture(businessQ(o)) * businessShares[i], 0);
  const adjustedBusinessDemand = Math.round(
    market.businessDemand * appealCapture * Math.min(1.5, businessElasticityFactor) * marketBizCapture);

  return offers.map((offer, i) => {
    const lShare = leisureShares[i];
    const bShare = businessShares[i];

    // Raw demand allocation (elastic total × softmax share × per-fare choke).
    // The choke drives an individual carrier's demand to ~0 as its own fare
    // approaches the cap, even though the share softmax alone would still hand it
    // a sliver of the market.
    const bizPrice = offer.businessPrice != null
      ? offer.businessPrice
      : offer.economyPrice * BUSINESS_PRICE_MULTIPLIER;
    let leisurePax  = Math.round(
      adjustedLeisureDemand  * lShare * priceChokeFactor(offer.economyPrice, compressedRef, leisureQ(offer))
    );
    // High quality stretches the tolerable business fare before the choke bites.
    let businessPax = Math.round(
      adjustedBusinessDemand * bShare
      * priceChokeFactor(bizPrice, compressedBizRef * businessFareTolerance(businessQ(offer)), businessQ(offer))
    );

    // The demand the market GENERATED for this offer, before any seat count is
    // consulted. The load models downstream (nwrDemandScale,
    // directionalLoadMultiplier) apply min(demand, capacity) themselves, so
    // feeding them the capped figure locked them permanently into the
    // demand<=capacity regime — a route drowning in demand was docked the same
    // haircuts as one scraping parity.
    const leisurePaxUncapped  = leisurePax;
    const businessPaxUncapped = businessPax;

    // Cap at capacity. Business is capped at its own cabin; leisure may then use
    // ALL remaining physical seats (premium + economy), not just the economy cabin,
    // so excess leisure demand fills spare seats instead of being discarded.
    const businessCapped = offer.businessPrice != null && businessPax > offer.businessSeats;
    if (businessCapped) businessPax = offer.businessSeats;
    // Prefer true total capacity; fall back to economy-seat cap (never below it).
    const leisureCapacity = offer.totalSeats != null
      ? Math.max(0, offer.totalSeats - businessPax)
      : offer.economySeats;
    const leisureCapped  = leisurePax  > leisureCapacity;
    if (leisureCapped)  leisurePax  = leisureCapacity;

    const economyRevenue  = leisurePax  * offer.economyPrice;
    const businessRevenue = offer.businessPrice != null ? businessPax * offer.businessPrice : 0;

    return {
      airlineId:       offer.airlineId,
      leisureShare:    lShare,
      businessShare:   bShare,
      leisurePax,
      businessPax,
      leisurePaxUncapped,
      businessPaxUncapped,
      totalPax:        leisurePax + businessPax,
      economyRevenue:  Math.round(economyRevenue),
      businessRevenue: Math.round(businessRevenue),
      totalRevenue:    Math.round(economyRevenue + businessRevenue),
      capacityCapped:  leisureCapped || businessCapped,
    };
  });
}


// ─── Internal helpers ─────────────────────────────────────────────────────────

/**
 * What ONE offer would carry alone on the pair at its own fare — the demand half
 * of _monopolyResult, before seats: pool × marketing × brand × appeal × lounge
 * (business) × own-price elasticity × fare choke. Used as the per-offer ceiling
 * on raw + spilled demand in the contested path, so a full rival can never make
 * a carrier better off than a monopoly would. `ref` is the (competition-
 * compressed) reference fare the contested market is being priced against.
 */
function _soloCeiling(market, offer, ref, { foldBusiness = false } = {}) {
  const sens       = 1 - (offer.priceSensitivityReduction ?? 0);
  const poolMult   = (1 + (offer.marketingBoost ?? 0))
    * Math.min(1, Math.max(0, offer.brandReach ?? 1))
    * Math.min(1, Math.max(0, offerAirportAppeal(offer)))
    * Math.min(1, Math.max(0, offer.jetAgeAppeal ?? 1));   // jet age, as _monopolyResult
  // `foldBusiness`: the contested fight has put the business travellers in the
  // leisure pool because nobody on the pair sells a business cabin (its
  // `anyBiz` test). Then an economy-only carrier alone would carry them in
  // economy — exactly as _monopolyResult folds them — so its ceiling counts
  // them. Sizing it on leisureDemand alone left every all-economy pair's
  // ceilings at ~1/(1 + B/L) of the real figure: on JFK–MCO an established
  // carrier lost a quarter of its traffic to one 150-seat weekly rival, and a
  // full rival's spill stopped ~19% short of what the recipient would fly alone
  // (Discord, 2026-10-21; tools/solo-ceiling-business-fold-test.mjs).
  // When someone DOES sell business, those travellers stay in the business
  // segment, which an economy-only offer never draws from, so its leisure
  // ceiling is the leisure-only figure, as before.
  const noBusiness = offer.businessPrice == null || !((offer.businessSeats ?? 0) > 0);
  // Travel partners scale their own segment's pool, as in _monopolyResult —
  // folded business travellers keep the business appeal.
  // Peak hours scale their own segment's pool the same way (1 elsewhere).
  const tpL = Math.max(0, offer.travelLeisureAppeal ?? 1) * Math.max(0, offer.timetableLeisure ?? 1);
  const tpB = Math.max(0, offer.travelBusinessAppeal ?? 1) * Math.max(0, offer.timetableBusiness ?? 1);
  // Demand model v4: what this offer's own timetable could serve alone — the
  // same schedule term _monopolyResult applies (1 everywhere else).
  const sL = scheduleConvenience(offer.weeklyFrequency, 'leisure', market.distanceKm);
  const sB = scheduleConvenience(offer.weeklyFrequency, 'business', market.distanceKm);
  const leisurePool = foldBusiness && noBusiness
    ? market.leisureDemand * tpL * sL + market.businessDemand * tpB * sB
    : market.leisureDemand * tpL * sL;
  const leisure = leisurePool * poolMult
    * Math.min(1.5, Math.pow(ref / Math.max(offer.economyPrice, 1), ELASTICITY.leisure * sens))
    * priceChokeFactor(offer.economyPrice, ref, leisureQ(offer), offer.pricingHeadroom);
  const bizRef     = ref * BUSINESS_PRICE_MULTIPLIER * businessFareTolerance(businessQ(offer));
  const business = noBusiness ? 0 : market.businessDemand * poolMult
    * Math.max(0, offer.loungeAppeal ?? 1)
    * tpB * sB
    * businessQualityCapture(businessQ(offer))
    * Math.min(1.5, Math.pow(bizRef / Math.max(offer.businessPrice, 1), ELASTICITY.business * sens))
    * priceChokeFactor(offer.businessPrice, bizRef, businessQ(offer), offer.pricingHeadroom);
  return { leisure: Math.max(0, leisure), business: Math.max(0, business) };
}

function _monopolyResult(market, offer) {
  // A business fare with ZERO business seats is not a real business cabin: treat it
  // as economy-only, else unservable business demand spills into the leisure pool and
  // inflates load to ~100% regardless of price/demand (phantom-demand bug).
  const noBusiness = offer.businessPrice == null || !((offer.businessSeats ?? 0) > 0);

  // Loyalty/reputation blunt the elasticity exponent: less-price-sensitive
  // passengers punish above-reference fares less (and reward discounts less).
  const sens = 1 - (offer.priceSensitivityReduction ?? 0);

  // Compute business demand first so we can detect overflow before sizing leisure.
  // Quality gates how much of the business pool is capturable at all — a shoddy
  // product loses business travelers to other modes even without a rival airline —
  // and stretches the fare business travelers will tolerate (businessFareTolerance).
  const businessRef = market.referencePrice * BUSINESS_PRICE_MULTIPLIER
    * businessFareTolerance(businessQ(offer));
  // Targeted advertising on an UNCONTESTED pair has no rival to take passengers
  // from, so it grows the pool instead — the same magnitude the old post-hoc
  // revenue multiplier applied. In competitive markets it is a utility term
  // (see computeUtility); it must never be both, or a campaign counts twice.
  const mktPool = 1 + (offer.marketingBoost ?? 0);
  // Brand reach on an UNCONTESTED pair: there is no rival to lose share to, so
  // a brand the market doesn't know simply doesn't get considered by part of it
  // — those travellers drive, connect on someone else, or don't go. It shrinks
  // the pool, before elasticity and before the capacity cap, which is why a
  // high-demand trunk route can still fill an unknown carrier's aircraft while
  // a thin one cannot. In competitive markets the utility term decides who
  // wins among the travellers who consider anyone, and offersBrandCapture
  // decides how many that is — for one offer it reduces to exactly this line.
  const brandPool = Math.max(0, offer.brandReach ?? 1);
  // Airport appeal on an UNCONTESTED pair: a metro pair prices at its metro
  // total however you fly it, so a lone service from a weak secondary field
  // would otherwise harvest the whole of New York↔London out of Newburgh. It
  // reaches only the travellers that field can serve; the rest drive, connect
  // elsewhere, or do not go. Same shape and the same stage as brandReach —
  // before elasticity, before the capacity cap — so a full aircraft is
  // unaffected and only a demand-limited route feels it. Capped at 1 so a
  // registry entry can never manufacture demand.
  const appealPool = Math.min(1, Math.max(0, offerAirportAppeal(offer)));
  // The jet age (models/jetAge.js; era worlds only) on an UNCONTESTED pair:
  // the travellers who will only fly a jet are not served by a propeller on a
  // long sector — they drive, take the train, connect on someone else, or do
  // not go. Same stage as airport appeal: both segments, before elasticity and
  // the capacity cap. 1 for jets and every classic world.
  const jetAgePool = Math.min(1, Math.max(0, offer.jetAgeAppeal ?? 1));
  const poolMult  = mktPool * brandPool * appealPool * jetAgePool;
  // Lounges on an UNCONTESTED pair: with no rival to take share from, a lounge
  // network instead brings business travellers into the market who would
  // otherwise drive, connect on someone else, or send one person instead of
  // three. It scales the BUSINESS pool only — before elasticity and before the
  // capacity cap, so a full aircraft gains nothing, which is correct and is
  // precisely the inversion brandReach used to have. Never applied to the
  // leisure pool, and never to revenue.
  const loungePool = Math.max(0, offer.loungeAppeal ?? 1);
  // Travel partners on an UNCONTESTED pair: the package brings travellers who
  // would not otherwise have flown. Each scales its own segment's pool only —
  // before elasticity and the capacity cap, like loungePool — and business
  // travellers folded into economy keep the business appeal.
  // Peak hours (peak-hour games): a timetable at awkward hours loses
  // travellers to not flying, one that leaves and lands when they want gains
  // a few — each segment's own pool, like the travel partners (1 elsewhere).
  const travelLeisurePool  = Math.max(0, offer.travelLeisureAppeal ?? 1) * Math.max(0, offer.timetableLeisure ?? 1);
  const travelBusinessPool = Math.max(0, offer.travelBusinessAppeal ?? 1) * Math.max(0, offer.timetableBusiness ?? 1);
  // Schedule demand (demand model v4; exactly 1 otherwise): the share of the
  // pair's travellers this timetable can serve, normalised to a daily service
  // (utils/market.js scheduleConvenience). A traveller the schedule cannot
  // serve drives, takes the train, or does not go — so, like brandReach, it
  // shrinks the pool before elasticity and the capacity cap: a full aircraft
  // on a deep market is unaffected, a thin timetable on a thin one is not.
  const schedLeisure  = scheduleConvenience(offer.weeklyFrequency, 'leisure',  market.distanceKm);
  const schedBusiness = scheduleConvenience(offer.weeklyFrequency, 'business', market.distanceKm);

  const businessAdj = noBusiness
    ? 0
    : Math.round(market.businessDemand
        * poolMult
        * loungePool
        * travelBusinessPool
        * schedBusiness
        * businessQualityCapture(businessQ(offer))
        * Math.pow(businessRef / offer.businessPrice, ELASTICITY.business * sens)
        * priceChokeFactor(offer.businessPrice, businessRef, businessQ(offer), offer.pricingHeadroom));
  const businessPax = noBusiness ? 0 : Math.min(businessAdj, offer.businessSeats);

  // Business travelers who can't get a premium seat downgrade to economy rather
  // than not fly — fold overflow into the leisure / economy pool.
  const businessOverflow = noBusiness ? 0 : Math.max(0, businessAdj - businessPax);

  // When there's no business cabin, all business travelers fold into the leisure pool.
  // When business is offered but full, overflow also folds into the leisure pool.
  // The campaign and brand reach multiply the RAW pools only. `businessOverflow`
  // has already been through poolMult on its way out of the business cabin, so
  // boosting it again here would compound them against themselves (a 10%
  // campaign read as 13% before this was split out).
  const leisurePool = noBusiness
    ? (market.leisureDemand * travelLeisurePool * schedLeisure
       + market.businessDemand * travelBusinessPool * schedBusiness) * poolMult
    : market.leisureDemand * travelLeisurePool * schedLeisure * poolMult + businessOverflow;

  // Demand with price elasticity applied
  const leisureAdj  = Math.round(
    leisurePool
      * Math.pow(market.referencePrice / offer.economyPrice, ELASTICITY.leisure * sens)
      * priceChokeFactor(offer.economyPrice, market.referencePrice, leisureQ(offer), offer.pricingHeadroom)
  );

  // Cap leisure at TOTAL physical capacity (minus business pax), not just the
  // economy cabin. Leisure travelers also fill premium-economy/business seats via
  // the cabin fan-out, and any excess should fill spare seats anywhere on the
  // aircraft. Capping at economySeats alone froze load below 100% and made it
  // insensitive to price whenever demand exceeded the economy cabin.
  // If a caller didn't supply totalSeats, fall back to the economy-seat cap
  // (the original pre-fix behavior) — never subtract business pax from it, or we'd
  // cap BELOW the economy cabin and make load worse than before.
  const leisureCapacity = offer.totalSeats != null
    ? Math.max(0, offer.totalSeats - businessPax)
    : offer.economySeats;
  const leisurePax  = Math.min(leisureAdj, leisureCapacity);

  const economyRevenue  = leisurePax  * offer.economyPrice;
  const businessRevenue = businessPax * (offer.businessPrice ?? 0);

  return {
    airlineId:       offer.airlineId,
    leisureShare:    1,
    businessShare:   offer.businessPrice != null ? 1 : 0,
    leisurePax,
    businessPax,
    // Pre-capacity demand — see the note in the contested path. leisureAdj /
    // businessAdj are post-elasticity, post-choke, pre-cap: the same stage the
    // contested path exposes.
    leisurePaxUncapped:  leisureAdj,
    businessPaxUncapped: businessAdj,
    totalPax:        leisurePax + businessPax,
    economyRevenue:  Math.round(economyRevenue),
    businessRevenue: Math.round(businessRevenue),
    totalRevenue:    Math.round(economyRevenue + businessRevenue),
    capacityCapped:  leisurePax < leisureAdj || businessPax < businessAdj,
  };
}

// ─── Competitor definitions ────────────────────────────────────────────────────
// TODO: move to src/data/competitors.js once AI logic is added

/**
 * Starter set of AI competitors.
 * priceMultiplier is relative to referencePrice().
 * routes: { [routeKey]: { frequency, priceMultiplier } }
 *   routeKey = `${origin}-${destination}` (always alphabetical)
 */
export const COMPETITOR_AIRLINES = [
  // ── Legacy ────────────────────────────────────────────────────────────────
  { id: 'globalair',     name: 'Global Air',          homeHub: 'LHR', tier: 'legacy',  logoId: 'compass', baseQualityScore: 68, cash: 50_000_000, weeklyStats: null, routes: {} },
  { id: 'continentalx',  name: 'Continental Express', homeHub: 'JFK', tier: 'legacy',  logoId: 'eagle',   baseQualityScore: 70, cash: 45_000_000, weeklyStats: null, routes: {} },
  { id: 'eaglewings',    name: 'Eagle Wings',          homeHub: 'ATL', tier: 'legacy',  logoId: 'horizon', baseQualityScore: 65, cash: 35_000_000, weeklyStats: null, routes: {} },
  { id: 'pacificrim',    name: 'Pacific Rim Airlines', homeHub: 'NRT', tier: 'legacy',  logoId: 'jade',    baseQualityScore: 72, cash: 55_000_000, weeklyStats: null, routes: {} },
  { id: 'euroconnect',   name: 'Euro Connect',         homeHub: 'CDG', tier: 'legacy',  logoId: 'sapphire',baseQualityScore: 66, cash: 40_000_000, weeklyStats: null, routes: {} },
  { id: 'southerncross', name: 'Southern Cross',       homeHub: 'SYD', tier: 'legacy',  logoId: 'comet',   baseQualityScore: 64, cash: 30_000_000, weeklyStats: null, routes: {} },
  { id: 'iberoair',      name: 'Ibero Air',            homeHub: 'MAD', tier: 'legacy',  logoId: 'phoenix', baseQualityScore: 62, cash: 32_000_000, weeklyStats: null, routes: {} },
  { id: 'rhineair',      name: 'Rhine Air',            homeHub: 'FRA', tier: 'legacy',  logoId: 'summit',  baseQualityScore: 69, cash: 48_000_000, weeklyStats: null, routes: {} },

  // ── Budget ────────────────────────────────────────────────────────────────
  { id: 'zoomjet',       name: 'ZoomJet',              homeHub: 'ORD', tier: 'budget',  logoId: 'bolt',    baseQualityScore: 38, cash: 15_000_000, weeklyStats: null, routes: {} },
  { id: 'fastfly',       name: 'FastFly',              homeHub: 'LAX', tier: 'budget',  logoId: 'prism',   baseQualityScore: 40, cash: 12_000_000, weeklyStats: null, routes: {} },
  { id: 'nofrills',      name: 'NoFrills',             homeHub: 'AMS', tier: 'budget',  logoId: 'bolt',    baseQualityScore: 35, cash:  8_000_000, weeklyStats: null, routes: {} },
  { id: 'sunroute',      name: 'Sunroute',             homeHub: 'MIA', tier: 'budget',  logoId: 'phoenix', baseQualityScore: 42, cash: 10_000_000, weeklyStats: null, routes: {} },
  { id: 'asiaexpress',   name: 'Asia Express',         homeHub: 'BKK', tier: 'budget',  logoId: 'jade',    baseQualityScore: 36, cash:  9_000_000, weeklyStats: null, routes: {} },
  { id: 'vivasud',       name: 'Viva Sud',             homeHub: 'BOG', tier: 'budget',  logoId: 'prism',   baseQualityScore: 38, cash:  8_000_000, weeklyStats: null, routes: {} },

  // ── Premium ───────────────────────────────────────────────────────────────
  { id: 'apexair',       name: 'Apex Air',             homeHub: 'DXB', tier: 'premium', logoId: 'crown',   baseQualityScore: 85, cash: 80_000_000, weeklyStats: null, routes: {} },
  { id: 'gulfpearl',     name: 'Gulf Pearl',           homeHub: 'DOH', tier: 'premium', logoId: 'sapphire',baseQualityScore: 88, cash: 75_000_000, weeklyStats: null, routes: {} },
  { id: 'silkroute',     name: 'Silk Route',           homeHub: 'SIN', tier: 'premium', logoId: 'jade',    baseQualityScore: 82, cash: 70_000_000, weeklyStats: null, routes: {} },
  { id: 'orientprestige',name: 'Orient Prestige',      homeHub: 'HKG', tier: 'premium', logoId: 'compass', baseQualityScore: 80, cash: 65_000_000, weeklyStats: null, routes: {} },
  { id: 'nordicelite',   name: 'Nordic Elite',         homeHub: 'ARN', tier: 'premium', logoId: 'arctic',  baseQualityScore: 78, cash: 35_000_000, weeklyStats: null, routes: {} },
  { id: 'pampapremium',  name: 'Pampa Premium',        homeHub: 'GRU', tier: 'premium', logoId: 'summit',  baseQualityScore: 76, cash: 42_000_000, weeklyStats: null, routes: {} },

  // ── Legacy (new) ──────────────────────────────────────────────────────────
  { id: 'transafrica',      name: 'TransAfrica Airways', homeHub: 'NBO', tier: 'legacy',  logoId: 'comet',   baseQualityScore: 63, cash: 28_000_000, weeklyStats: null, routes: {} },
  { id: 'indiastar',        name: 'India Star',           homeHub: 'BOM', tier: 'legacy',  logoId: 'horizon', baseQualityScore: 67, cash: 42_000_000, weeklyStats: null, routes: {} },
  { id: 'canadianpride',    name: 'Canadian Pride',       homeHub: 'YYZ', tier: 'legacy',  logoId: 'eagle',   baseQualityScore: 66, cash: 38_000_000, weeklyStats: null, routes: {} },
  { id: 'bosphorusair',     name: 'Bosphorus Air',        homeHub: 'IST', tier: 'legacy',  logoId: 'compass', baseQualityScore: 65, cash: 36_000_000, weeklyStats: null, routes: {} },
  { id: 'dragoneast',       name: 'Dragon East',          homeHub: 'PVG', tier: 'legacy',  logoId: 'jade',    baseQualityScore: 68, cash: 44_000_000, weeklyStats: null, routes: {} },
  { id: 'aztecair',         name: 'Aztec Air',            homeHub: 'MEX', tier: 'legacy',  logoId: 'phoenix', baseQualityScore: 62, cash: 30_000_000, weeklyStats: null, routes: {} },
  { id: 'norseman',         name: 'Norseman Airlines',    homeHub: 'CPH', tier: 'legacy',  logoId: 'arctic',  baseQualityScore: 67, cash: 40_000_000, weeklyStats: null, routes: {} },
  { id: 'romaair',          name: 'Roma Air',             homeHub: 'FCO', tier: 'legacy',  logoId: 'summit',  baseQualityScore: 63, cash: 32_000_000, weeklyStats: null, routes: {} },
  { id: 'savannahair',      name: 'Savannah Air',         homeHub: 'JNB', tier: 'legacy',  logoId: 'horizon', baseQualityScore: 61, cash: 26_000_000, weeklyStats: null, routes: {} },
  { id: 'hellenicair',      name: 'Hellenic Air',         homeHub: 'ATH', tier: 'legacy',  logoId: 'compass', baseQualityScore: 60, cash: 24_000_000, weeklyStats: null, routes: {} },
  { id: 'maplecross',       name: 'Maple Cross Air',      homeHub: 'YVR', tier: 'legacy',  logoId: 'comet',   baseQualityScore: 64, cash: 34_000_000, weeklyStats: null, routes: {} },
  { id: 'cariocaair',       name: 'Carioca Air',          homeHub: 'GIG', tier: 'legacy',  logoId: 'phoenix', baseQualityScore: 61, cash: 28_000_000, weeklyStats: null, routes: {} },

  // ── Budget (new) ───────────────────────────────────────────────────────────
  { id: 'wingit',           name: 'WingIt',               homeHub: 'DUB', tier: 'budget',  logoId: 'bolt',    baseQualityScore: 37, cash:  9_000_000, weeklyStats: null, routes: {} },
  { id: 'frugalfly',        name: 'FrugalFly',            homeHub: 'BER', tier: 'budget',  logoId: 'prism',   baseQualityScore: 36, cash:  7_000_000, weeklyStats: null, routes: {} },
  { id: 'bargainbird',      name: 'BargainBird',          homeHub: 'PHX', tier: 'budget',  logoId: 'bolt',    baseQualityScore: 39, cash: 11_000_000, weeklyStats: null, routes: {} },
  { id: 'bahtjet',          name: 'BahtJet',              homeHub: 'KUL', tier: 'budget',  logoId: 'prism',   baseQualityScore: 37, cash:  8_000_000, weeklyStats: null, routes: {} },
  { id: 'rupeefly',         name: 'RupeeFly',             homeHub: 'DEL', tier: 'budget',  logoId: 'bolt',    baseQualityScore: 35, cash:  7_000_000, weeklyStats: null, routes: {} },
  { id: 'pesojet',          name: 'PesoJet',              homeHub: 'MEX', tier: 'budget',  logoId: 'prism',   baseQualityScore: 38, cash:  9_000_000, weeklyStats: null, routes: {} },
  { id: 'suncoast',         name: 'Suncoast Air',         homeHub: 'MCO', tier: 'budget',  logoId: 'phoenix', baseQualityScore: 40, cash: 10_000_000, weeklyStats: null, routes: {} },
  { id: 'pampalow',         name: 'Pampa Low',            homeHub: 'EZE', tier: 'budget',  logoId: 'bolt',    baseQualityScore: 36, cash:  8_000_000, weeklyStats: null, routes: {} },
  { id: 'saharafly',        name: 'SaharaFly',            homeHub: 'CAI', tier: 'budget',  logoId: 'prism',   baseQualityScore: 35, cash:  6_000_000, weeklyStats: null, routes: {} },
  { id: 'balticjet',        name: 'Baltic Jet',           homeHub: 'RIX', tier: 'budget',  logoId: 'bolt',    baseQualityScore: 34, cash:  6_000_000, weeklyStats: null, routes: {} },

  // ── Premium (new) ──────────────────────────────────────────────────────────
  { id: 'tokyoprestige',    name: 'Tokyo Prestige',       homeHub: 'NRT', tier: 'premium', logoId: 'crown',   baseQualityScore: 87, cash: 72_000_000, weeklyStats: null, routes: {} },
  { id: 'zuerichfirst',     name: 'Zürich First',         homeHub: 'ZRH', tier: 'premium', logoId: 'sapphire',baseQualityScore: 84, cash: 68_000_000, weeklyStats: null, routes: {} },
  { id: 'mumbaiselect',     name: 'Mumbai Select',        homeHub: 'BOM', tier: 'premium', logoId: 'crown',   baseQualityScore: 80, cash: 62_000_000, weeklyStats: null, routes: {} },
  { id: 'shanghailux',      name: 'Shanghai Lux',         homeHub: 'PVG', tier: 'premium', logoId: 'jade',    baseQualityScore: 82, cash: 66_000_000, weeklyStats: null, routes: {} },
  { id: 'istanbulprestige', name: 'Istanbul Prestige',    homeHub: 'IST', tier: 'premium', logoId: 'sapphire',baseQualityScore: 79, cash: 58_000_000, weeklyStats: null, routes: {} },
  { id: 'patagoniafirst',   name: 'Patagonia First',      homeHub: 'SCL', tier: 'premium', logoId: 'crown',   baseQualityScore: 76, cash: 48_000_000, weeklyStats: null, routes: {} },
  { id: 'oceaniaprestige',  name: 'Oceania Prestige',     homeHub: 'AKL', tier: 'premium', logoId: 'compass', baseQualityScore: 78, cash: 52_000_000, weeklyStats: null, routes: {} },
  { id: 'capediamonds',     name: 'Cape Diamonds',        homeHub: 'CPT', tier: 'premium', logoId: 'sapphire',baseQualityScore: 77, cash: 50_000_000, weeklyStats: null, routes: {} },

  // ── Legacy (wave 3 — procedural starter networks) ─────────────────────────
  { id: 'cascadia',         name: 'Cascadia Airways',     homeHub: 'SEA', tier: 'legacy',  logoId: 'arctic',  baseQualityScore: 66, cash: 36_000_000, weeklyStats: null, routes: {} },
  { id: 'rockymountain',    name: 'Rocky Mountain Air',   homeHub: 'DEN', tier: 'legacy',  logoId: 'summit',  baseQualityScore: 64, cash: 34_000_000, weeklyStats: null, routes: {} },
  { id: 'lonestar',         name: 'Lone Star Airlines',   homeHub: 'DFW', tier: 'legacy',  logoId: 'horizon', baseQualityScore: 65, cash: 38_000_000, weeklyStats: null, routes: {} },
  { id: 'morningcalm',      name: 'Morning Calm Air',     homeHub: 'ICN', tier: 'legacy',  logoId: 'jade',    baseQualityScore: 70, cash: 46_000_000, weeklyStats: null, routes: {} },
  { id: 'mandarinwings',    name: 'Mandarin Wings',       homeHub: 'PEK', tier: 'legacy',  logoId: 'compass', baseQualityScore: 66, cash: 44_000_000, weeklyStats: null, routes: {} },
  { id: 'nusantara',        name: 'Nusantara Air',        homeHub: 'CGK', tier: 'legacy',  logoId: 'comet',   baseQualityScore: 62, cash: 30_000_000, weeklyStats: null, routes: {} },
  { id: 'volgaair',         name: 'Volga Air',            homeHub: 'SVO', tier: 'legacy',  logoId: 'eagle',   baseQualityScore: 60, cash: 28_000_000, weeklyStats: null, routes: {} },
  { id: 'pennine',          name: 'Pennine Airways',      homeHub: 'MAN', tier: 'legacy',  logoId: 'phoenix', baseQualityScore: 63, cash: 30_000_000, weeklyStats: null, routes: {} },

  // ── Budget (wave 3) ────────────────────────────────────────────────────────
  { id: 'fjordlow',         name: 'Fjord Low',            homeHub: 'OSL', tier: 'budget',  logoId: 'arctic',  baseQualityScore: 38, cash:  9_000_000, weeklyStats: null, routes: {} },
  { id: 'vistulajet',       name: 'VistulaJet',           homeHub: 'WAW', tier: 'budget',  logoId: 'bolt',    baseQualityScore: 36, cash:  8_000_000, weeklyStats: null, routes: {} },
  { id: 'tagusjet',         name: 'TagusJet',             homeHub: 'LIS', tier: 'budget',  logoId: 'prism',   baseQualityScore: 37, cash:  8_000_000, weeklyStats: null, routes: {} },
  { id: 'redseaexpress',    name: 'Red Sea Express',      homeHub: 'JED', tier: 'budget',  logoId: 'phoenix', baseQualityScore: 35, cash:  9_000_000, weeklyStats: null, routes: {} },
  { id: 'naijajet',         name: 'NaijaJet',             homeHub: 'LOS', tier: 'budget',  logoId: 'bolt',    baseQualityScore: 34, cash:  7_000_000, weeklyStats: null, routes: {} },
  { id: 'saigonsky',        name: 'Saigon Sky',           homeHub: 'SGN', tier: 'budget',  logoId: 'prism',   baseQualityScore: 37, cash:  8_000_000, weeklyStats: null, routes: {} },
  { id: 'islasol',          name: 'Isla Sol',             homeHub: 'CUN', tier: 'budget',  logoId: 'phoenix', baseQualityScore: 39, cash: 10_000_000, weeklyStats: null, routes: {} },

  // ── Premium (wave 3) ───────────────────────────────────────────────────────
  { id: 'kansairoyal',      name: 'Kansai Royal',         homeHub: 'KIX', tier: 'premium', logoId: 'crown',   baseQualityScore: 83, cash: 64_000_000, weeklyStats: null, routes: {} },
  { id: 'bavariaprestige',  name: 'Bavaria Prestige',     homeHub: 'MUC', tier: 'premium', logoId: 'sapphire',baseQualityScore: 82, cash: 62_000_000, weeklyStats: null, routes: {} },
  { id: 'levantluxe',       name: 'Levant Luxe',          homeHub: 'TLV', tier: 'premium', logoId: 'crown',   baseQualityScore: 78, cash: 50_000_000, weeklyStats: null, routes: {} },
  { id: 'andesgold',        name: 'Andes Gold',           homeHub: 'LIM', tier: 'premium', logoId: 'summit',  baseQualityScore: 75, cash: 44_000_000, weeklyStats: null, routes: {} },
  { id: 'abyssiniancrown',  name: 'Abyssinian Crown',     homeHub: 'ADD', tier: 'premium', logoId: 'crown',   baseQualityScore: 74, cash: 40_000_000, weeklyStats: null, routes: {} },
];

// ─── Hub tiers ────────────────────────────────────────────────────────────────

/**
 * Hub designation system: Focus City (tier 0) + three hub tiers.
 *
 * captureRate:      fraction of the gateway pool the player captures (before network bonus)
 * qualityBonus:     quality-score points added to routes through this hub
 * weeklyInvestment: ongoing weekly cost in $ on top of gate fees
 * minGates:         gate requirement to reach this tier
 * capex:            one-time construction cost to reach this tier
 * buildWeeks:       construction time before the tier activates (0 = instant)
 * routesRequired:   player routes touching the airport required to START the upgrade
 * intlRequired:     international destinations served from the airport required
 * tenureWeeks:      minimum weeks at the PREVIOUS tier before upgrading
 * throughputRequired: min connecting pax/wk (4-week avg over this hub) — T3 only
 * connPenalty:      logit utility penalty for own-metal connections over this hub
 *                   (lower = better transfer product; undesignated airports don't
 *                   monetize own-metal connections at all)
 * stationDiscount:  discount on ground handling + catering cost at this endpoint
 * layoverDiscount:  discount on crew layover cost (crews based here sleep at home)
 * maintFactor:      multiplier on weekly aircraft maintenance for routes touching it
 * gateSlotsPerWeek: weekly departures per gate the hub absorbs before congestion
 *                   sets in. Expressed as a share of GATE_SLOT_CAP (the hard
 *                   physical slot limit) — better hubs use their gates more
 *                   efficiently, so congestion bites closer to the wall.
 */
/**
 * Physical slot capacity of one gate per week — the HARD cap the reducer
 * enforces when adding routes. Must stay in sync with SLOTS_PER_GATE in
 * utils/simulation.js; that module imports from this one, so importing it back
 * here would create a cycle. Congestion thresholds below are shares of this.
 */
export const GATE_SLOT_CAP = 50;

export const HUB_TIERS = {
  0: {
    name: 'Focus City',
    captureRate:      0.025,      // 10% of a Hub's external capture
    qualityBonus:     3,
    weeklyInvestment: 10_000,     // small dedicated team, priority gate block
    minGates:         5,
    capex:            1_000_000,
    buildWeeks:       0,          // instant
    routesRequired:   0,
    intlRequired:     0,
    tenureWeeks:      0,
    throughputRequired: 0,
    connPenalty:      0.48,       // self-connect-ish: long MCT, no transfer desk
    stationDiscount:  0.04,
    layoverDiscount:  0.08,
    maintFactor:      1.0,
    gateSlotsPerWeek:   30,   // 60% of GATE_SLOT_CAP — smallest hubs clog first
    color:            '#4cc38a',   // var(--green)
  },
  1: {
    name: 'Hub',
    captureRate:      0.25,
    qualityBonus:     5,
    weeklyInvestment: 25_000,     // dedicated agents, connection management, basic lounge
    minGates:         10,
    capex:            5_000_000,
    buildWeeks:       4,
    routesRequired:   4,
    intlRequired:     0,
    tenureWeeks:      0,
    throughputRequired: 0,
    connPenalty:      0.38,
    stationDiscount:  0.08,
    layoverDiscount:  0.15,
    maintFactor:      1.0,
    gateSlotsPerWeek:   35,   // 70% of GATE_SLOT_CAP
    color:            '#3ea6ff',   // var(--accent)
  },
  2: {
    name: 'Major Hub',
    captureRate:      0.38,
    qualityBonus:     12,
    weeklyInvestment: 150_000,    // full lounge, fast-connect baggage, connection desk staff
    minGates:         15,         // requires 5 more gates than tier-1 designation
    capex:            25_000_000,
    buildWeeks:       8,
    routesRequired:   20,
    intlRequired:     2,
    tenureWeeks:      0,
    throughputRequired: 0,
    connPenalty:      0.32,
    stationDiscount:  0.12,
    layoverDiscount:  0.25,
    maintFactor:      0.95,
    gateSlotsPerWeek:   40,   // 80% of GATE_SLOT_CAP
    color:            '#ffb43d',   // var(--yellow)
  },
  3: {
    name: 'International Gateway',
    captureRate:      0.55,
    qualityBonus:     20,
    weeklyInvestment: 500_000,    // premium lounges, dedicated transfer facilities, customs staff
    minGates:         20,
    capex:            100_000_000,
    buildWeeks:       16,
    routesRequired:   50,
    intlRequired:     6,
    tenureWeeks:      26,         // must have been a Major Hub for half a year
    throughputRequired: 1000,     // connecting pax/wk, 4-week average
    connPenalty:      0.26,
    stationDiscount:  0.16,
    layoverDiscount:  0.35,
    maintFactor:      0.92,
    gateSlotsPerWeek:   45,   // 90% of GATE_SLOT_CAP — gateways absorb the most
    color:            '#a98bff',   // var(--purple)
  },
};

export const HUB_TIER_COUNT  = 3;
export const HUB_MIN_GATES   = 10;   // minimum gates to designate a full hub
export const FOCUS_MIN_GATES = 5;    // minimum gates to designate a focus city

/**
 * Gate-slot hub congestion. Driven by SLOT UTILISATION — weekly aircraft
 * departures relative to gate capacity — not raw route count, so a handful of
 * low-frequency spokes no longer congest a hub the way a wall of daily flights
 * does. Each gate absorbs a tier-defined number of weekly departures
 * (gateSlotsPerWeek); at/under 100% utilisation there is no penalty, above it
 * connecting capture declines smoothly, floored at CONGESTION_FLOOR. Applies to
 * CONNECTING capture only — direct O&D demand is unaffected. Buying gates (or
 * trimming frequency) relieves it.
 *
 * @param {number} slotsAt  - player weekly departures touching the airport
 * @param {number} gatesAt  - player gates at the airport
 * @param {number} tier     - hub tier 0–3
 * @returns {number} CONGESTION_FLOOR–1.0
 */
/** Player routes touching an airport (tag-route stops included). */
export function playerRoutesAtAirport(routes, code) {
  let n = 0;
  for (const r of routes ?? []) {
    const stops = Array.isArray(r.stops) && r.stops.length >= 2 ? r.stops : [r.origin, r.destination];
    if (stops.includes(code)) n++;
  }
  return n;
}

/** Player weekly departures (slots) touching an airport (tag-route stops included). */
export function playerSlotsAtAirport(routes, code) {
  let slots = 0;
  for (const r of routes ?? []) {
    const stops = Array.isArray(r.stops) && r.stops.length >= 2 ? r.stops : [r.origin, r.destination];
    if (stops.includes(code)) slots += (r.weeklyFrequency ?? 7);
  }
  return slots;
}

/**
 * Distinct international destinations served nonstop-or-tag from an airport.
 * "International" is read against the SOVEREIGN state (data/territories.js), so
 * SJU→MIA is domestic for a US network exactly as it is in real life.
 */
export function intlDestinationsFrom(routes, code) {
  const homeCountry = getAirport(code)?.country;
  const dests = new Set();
  for (const r of routes ?? []) {
    const stops = Array.isArray(r.stops) && r.stops.length >= 2 ? r.stops : [r.origin, r.destination];
    if (!stops.includes(code)) continue;
    for (const s of stops) {
      if (s === code) continue;
      const c = getAirport(s)?.country;
      if (c && !sameSovereign(c, homeCountry)) dests.add(s);
    }
  }
  return dests.size;
}

/**
 * Prerequisite checklist for designating/upgrading to a hub tier.
 * Shared by the GameContext reducers (enforcement) and HubManagement (display),
 * so the player always sees exactly what the reducer will check.
 *
 * @param {object} snap  - { routes, gates, homeCountry, hubs, hubThroughput, cash, absWeek }
 *                         hubThroughput: { [code]: number[] } — last weeks' connecting pax
 * @param {string} code  - airport
 * @param {number} targetTier - 0–3
 * @returns {{ ok: boolean, checks: [{ id, label, met, current, required }] }}
 */
export function hubUpgradeChecklist(snap, code, targetTier) {
  const tierDef = HUB_TIERS[targetTier];
  if (!tierDef) return { ok: false, checks: [] };
  const {
    routes = [], gates = {}, homeCountry = null, hubs = {},
    hubThroughput = {}, cash = 0, absWeek = 0, eventRules = null,
  } = snap;

  const checks = [];
  const add = (id, label, current, required, met) =>
    checks.push({ id, label, current, required, met });

  // Event worlds (data/eventRules.js): no hubs / regional only / set cities.
  // Listed first so the hub screen leads with the reason it can't be done.
  const evHub = eventRules ? eventHubDenial(eventRules, code) : null;
  if (evHub) add('event', evHub, '—', '—', false);

  const gateCount = gates[code] ?? 0;
  add('gates', `${tierDef.minGates} gates at ${code}`, gateCount, tierDef.minGates, gateCount >= tierDef.minGates);

  add('capex', `${(tierDef.capex / 1e6).toFixed(0)}M construction budget`, cash, tierDef.capex, cash >= tierDef.capex);

  if (tierDef.routesRequired > 0) {
    const routesAt = playerRoutesAtAirport(routes, code);
    add('routes', `${tierDef.routesRequired} routes at ${code}`, routesAt, tierDef.routesRequired, routesAt >= tierDef.routesRequired);
  }

  if (tierDef.intlRequired > 0) {
    const intl = intlDestinationsFrom(routes, code);
    add('intl', `${tierDef.intlRequired} international destinations from ${code}`, intl, tierDef.intlRequired, intl >= tierDef.intlRequired);
  }

  if (tierDef.tenureWeeks > 0) {
    const since  = hubs[code]?.tierSince ?? absWeek;
    const tenure = Math.max(0, absWeek - since);
    add('tenure', `${tierDef.tenureWeeks} weeks as ${HUB_TIERS[targetTier - 1]?.name ?? 'previous tier'}`, tenure, tierDef.tenureWeeks, tenure >= tierDef.tenureWeeks);
  }

  if (tierDef.throughputRequired > 0) {
    const hist = hubThroughput[code] ?? [];
    const recent = hist.slice(-4);
    const avg = recent.length >= 4
      ? Math.round(recent.reduce((s, v) => s + v, 0) / recent.length)
      : null;   // need 4 weeks of data
    add('throughput', `${tierDef.throughputRequired} connecting pax/wk (4-wk avg)`, avg ?? 0, tierDef.throughputRequired, avg != null && avg >= tierDef.throughputRequired);
  }

  // Country rules: full hubs (tier ≥ 1) are home-country only; focus cities are
  // allowed anywhere but max ONE per country outside the home country.
  //
  // "Home country" means the same SOVEREIGN state, not the same ISO code on the
  // airport row (data/territories.js). A US airline may hub at San Juan — it is
  // US soil, N-registered, and the flight from Miami is domestic — but the
  // airport table quite correctly files SJU under 'PR', and this check used to
  // read that as a foreign country and refuse (Discord, Knightmare 2026-08-25).
  const apCountry = getAirport(code)?.country ?? null;
  const homeState = sovereignCountry(homeCountry);
  const apState   = sovereignCountry(apCountry);
  //
  // The exception is a single aviation market (Europe, Australia–New Zealand):
  // an airline may hub anywhere in its bloc (data/territories.js), and a focus
  // city elsewhere in the bloc is not capped as "foreign".
  if (targetTier >= 1 && homeCountry) {
    const ok = hubCountryAllowed(apCountry, homeCountry);
    add('country', `Hub must be in ${hubAreaName(homeCountry)}`, apState ?? '—', homeState, ok);
  }
  if (targetTier === 0 && homeCountry && apCountry && !hubCountryAllowed(apCountry, homeCountry)) {
    // The cap is per foreign STATE too: Guadeloupe and Martinique are one
    // country's worth of focus city, not two.
    const taken = Object.entries(hubs).some(([c, h]) =>
      c !== code && h?.tier === 0 && sameSovereign(getAirport(c)?.country, apCountry)
    );
    add('foreignCap', `Max 1 focus city per foreign country (${apState})`, taken ? 1 : 0, 1, !taken);
  }

  return { ok: checks.every(c => c.met), checks };
}

// Congestion curve tuning knobs (kept gentle — the debuff is a nudge to spread
// frequency across gates, not a wall). FLOOR = worst-case connecting retention;
// EXP = how fast the penalty ramps once a hub is over capacity.
export const CONGESTION_FLOOR = 0.80;
export const CONGESTION_EXP   = 0.5;

export function hubCongestionFactor(slotsAt, gatesAt, tier) {
  if (!gatesAt || gatesAt <= 0) return 1.0;   // gates unknown (e.g. UI preview) — no penalty
  const tierDef  = HUB_TIERS[tier] ?? HUB_TIERS[1];
  const perGate  = tierDef.gateSlotsPerWeek ?? 35;   // Hub-tier default
  const capacity = gatesAt * perGate;
  if (capacity <= 0) return 1.0;
  const util = (slotsAt ?? 0) / capacity;      // weekly departures ÷ slot capacity
  if (util <= 1.0) return 1.0;                  // at/under capacity → no penalty
  return Math.max(CONGESTION_FLOOR, Math.pow(1 / util, CONGESTION_EXP));
}

// ─── Connecting passengers ────────────────────────────────────────────────────

/**
 * Gateway score for each airport: how transit-heavy it is (0–1).
 * High scores = lots of passengers connecting through, low = mostly O&D.
 * Airports not listed default to 0.20.
 *
 * Sources: approximate real-world transfer shares (reviewed December 2026).
 * 0.50+ marks a major gateway: a doubled interline feed and the ★ label.
 */
export const AIRPORT_GATEWAY_SCORES = {
  // Top tier: built around transfer traffic.
  DXB: 0.85,  // Dubai: ~75% of traffic is transit
  DOH: 0.85,  // Doha: Qatar Airways' Hamad hub, most traffic connects
  SIN: 0.80,  // Changi: major Asia-Pacific hub
  AMS: 0.75,  // Schiphol: ~40% transit, punches above its weight
  FRA: 0.70,  // Frankfurt: major European hub-of-hubs
  HKG: 0.70,  // Hong Kong: key Asia gateway
  ADD: 0.70,  // Addis Ababa: Ethiopian's Africa hub, mostly transfer
  PTY: 0.70,  // Panama City: Copa's Americas hub, mostly transfer
  LHR: 0.65,  // Heathrow: busiest European O&D, still ~35% transit
  IST: 0.65,  // Istanbul: growing hub, links East–West
  AUH: 0.65,  // Abu Dhabi: Etihad's hub, heavy transfer share
  ICN: 0.60,  // Incheon: Asia's most-connected single airport

  // Big connecting hubs.
  CDG: 0.55,  // Paris: significant but more O&D than FRA/AMS
  NRT: 0.55,  // Tokyo Narita: gateway to Japan
  ATL: 0.55,  // Atlanta: Delta's fortress, most passengers connect
  CLT: 0.55,  // Charlotte: American's connecting hub, ~70% transfer
  DFW: 0.55,  // Dallas/Fort Worth: American's main hub
  TPE: 0.55,  // Taipei: Asia–North America transfer point
  KEF: 0.55,  // Reykjavík: Icelandair's transatlantic stopover hub
  MUC: 0.50,  // Munich: Lufthansa's second hub
  ZRH: 0.50,  // Zurich: Swiss hub, strong transfer share
  MIA: 0.50,  // Miami: gateway to Latin America
  ORD: 0.48,  // Chicago: US hub-of-hubs

  // Moderate connecting traffic.
  HEL: 0.45,  // Helsinki: Finnair's Europe–Asia transfer
  VIE: 0.45,  // Vienna: Austrian's Eastern Europe hub
  MAD: 0.45,  // Madrid: Iberia's Latin America link
  LIS: 0.45,  // Lisbon: TAP's Brazil and Africa link
  IAH: 0.45,  // Houston: United's Latin America hub
  DEN: 0.45,  // Denver: United's mountain hub
  YYZ: 0.45,  // Toronto: Air Canada's main hub
  BKK: 0.45,  // Bangkok: Southeast Asia gateway
  KUL: 0.45,  // Kuala Lumpur: Malaysia and AirAsia hub
  BOG: 0.45,  // Bogotá: Avianca's hub
  LIM: 0.45,  // Lima: LATAM's South America hub
  NBO: 0.45,  // Nairobi: Kenya Airways' East Africa hub
  PEK: 0.40,  // Beijing Capital: Air China's hub
  PVG: 0.40,  // Shanghai Pudong: China Eastern's international hub
  CAN: 0.40,  // Guangzhou: China Southern's hub
  HND: 0.40,  // Tokyo Haneda: mostly domestic and local, growing international transfer
  GRU: 0.40,  // São Paulo: LATAM's Brazil hub
  JNB: 0.40,  // Johannesburg: southern Africa gateway
  CAI: 0.40,  // Cairo: EgyptAir's hub
  CPH: 0.40,  // Copenhagen: SAS hub
  MCT: 0.40,  // Muscat: Oman Air's hub
  BAH: 0.40,  // Bahrain: Gulf Air's hub
  JFK: 0.40,  // New York: global gateway, mostly local traffic
  EWR: 0.40,  // Newark: United's New York hub, solid connecting share
  SFO: 0.40,  // San Francisco: United's transpacific hub
  JED: 0.35,  // Jeddah: Saudia's hub, pilgrim traffic is mostly O&D
  LAX: 0.35,  // LA: large but terminal-fragmented, mostly local
  SYD: 0.30,  // Sydney: Qantas' international gateway, mostly local traffic
  SEA: 0.30,  // Seattle: Alaska and Delta's Asia gateway, mostly local traffic
  MEL: 0.25,  // Melbourne: mostly local traffic, some domestic-to-international transfer
  // All others: 0.20 (default)
};

/**
 * Weekly transit passenger pool at an airport (one-directional through-pax).
 * Calibrated so DXB yields ~680 base connecting pax available to capture.
 */
const BASE_GATEWAY_POOL = 800;


/**
 * Compute connecting passenger demand for one endpoint of a route.
 *
 * @param {string}   airportCode       - the airport to evaluate
 * @param {object}   hubs              - player's hub map: { [code]: { tier: 1|2|3 } }
 * @param {number}   playerSlotsHere   - player weekly departures touching this airport
 * @param {number}   ticketPrice       - one-way ticket price on the route ($)
 * @param {object}   [opts]
 * @param {number}   [opts.weeklyFrequency=7]  - one-way departures per week on this route
 * @param {number}   [opts.distKm=0]           - great-circle distance of the route (km)
 * @param {string[]} [opts.partnerHubCodes=[]] - homeHub codes of alliance/codeshare partners
 *                                               (one entry per partner; duplicates allowed)
 * @returns {{ pax, revenue, yield, source, tier?, externalPax?, internalPax?, freqMult?, factors? }}
 */
function connectingAtEndpoint(airportCode, hubs, playerSlotsHere, ticketPrice, {
  weeklyFrequency = 7,
  distKm = 0,
  partnerHubCodes = [],
  gatesHere = 0,
  contestFactor = 1.0,
} = {}) {
  const gwScore = AIRPORT_GATEWAY_SCORES[airportCode] ?? 0.20;
  const pool    = gwScore * BASE_GATEWAY_POOL;

  const hubInfo = hubs[airportCode]; // { tier } or undefined

  if (hubInfo && hubInfo.tier != null) {
    // EXTERNAL feed only: gateway/partner airlines routing pax through your hub
    // onto this route. Boosted by long-haul (higher connecting fraction) and
    // alliance/codeshare partners hubbing here.
    //
    // The old "internal feed" term (abstract pool × spoke count) is GONE —
    // own-metal connecting revenue is now computed from real A→hub→C itineraries
    // in network.js (computeOwnMetalODRevenue) and added by simulation.js.
    // The external base rate is halved accordingly (0.15 → 0.075) so the
    // residual pool only represents feed the itinerary model can't see.
    //
    // Congestion is slot-based (weekly departures per gate vs the tier's capacity) and
    // relieved by buying gates. Contest: competitors hubbing at the same
    // airport siphon the external pool (contestFactor from network.js).

    const tierDef = HUB_TIERS[hubInfo.tier] ?? HUB_TIERS[1];

    // Distance bonus: long-haul routes have a higher connecting fraction.
    const distBonus = Math.min(0.35, distKm / 25000) / 2;

    // Partner boost: each alliance/codeshare partner hubbing here adds 20%.
    const partnerCount  = partnerHubCodes.filter(c => c === airportCode).length;
    const partnerBoost  = Math.min(0.60, partnerCount * 0.20);

    // Frequency multiplier: more departures = more usable connection windows
    // for feed arriving from partners/gateway traffic.
    const freqMult = Math.min(1.5, 0.4 + (Math.log1p(weeklyFrequency) / Math.log1p(7)) * 0.6);

    const congestion = hubCongestionFactor(playerSlotsHere, gatesHere, hubInfo.tier);

    const externalPax = Math.round(
      pool * tierDef.captureRate * (0.075 + distBonus) * (1 + partnerBoost)
      * freqMult * congestion * Math.max(0, Math.min(1, contestFactor))
    );

    const pax = externalPax;
    return {
      pax,
      revenue:      Math.round(pax * ticketPrice),
      yield:        1.0,
      source:       'own-hub',
      tier:         hubInfo.tier,
      // ── breakdown for UI display ──
      externalPax,
      internalPax:  0,   // internal feed now comes from real itineraries (network.js)
      freqMult:     +freqMult.toFixed(2),
      distBonus:    +distBonus.toFixed(2),
      partnerBoost: +partnerBoost.toFixed(2),
      congestion:   +congestion.toFixed(2),
      contestFactor: +Math.max(0, Math.min(1, contestFactor)).toFixed(2),
    };
  }

  if (gwScore >= 0.50) {
    // Major partner hub: interline/codeshare agreement → 80% yield
    const pax = Math.round(pool * 0.06);
    return { pax, revenue: Math.round(pax * ticketPrice * 0.8), yield: 0.8, source: 'partner-hub' };
  }

  // Minor gateway: light transit traffic, 80% yield
  const pax = Math.round(pool * 0.03);
  return { pax, revenue: Math.round(pax * ticketPrice * 0.8), yield: 0.8, source: 'gateway' };
}

/**
 * Total connecting demand for a route (both endpoints combined).
 *
 * @param {string}   origin
 * @param {string}   destination
 * @param {object}   hubs                   - { [airportCode]: { tier: 1|2|3 } }
 * @param {number}   playerSlotsAtOrigin    - player weekly departures at origin
 * @param {number}   playerSlotsAtDest      - player weekly departures at destination
 * @param {number}   ticketPrice
 * @param {object}   [options]
 * @param {number}   [options.weeklyFrequency=7]  - one-way departures/week on this route
 * @param {string[]} [options.partnerHubCodes=[]] - homeHub codes of alliance/codeshare partners
 * @returns {{
 *   totalPax:     number,
 *   totalRevenue: number,
 *   origin:       object,
 *   destination:  object,
 * }}
 */
export function computeConnectingDemand(
  origin, destination, hubs,
  playerSlotsAtOrigin, playerSlotsAtDest,
  ticketPrice,
  options = {}
) {
  // Accept legacy string hub for backward compat
  const hubsMap = typeof hubs === 'string'
    ? (hubs ? { [hubs]: { tier: 1 } } : {})
    : (hubs ?? {});

  const {
    weeklyFrequency = 7,
    partnerHubCodes = [],
    gates = {},            // { [code]: gateCount } — for gate-based congestion
    contestFactors = {},   // { [code]: 0–1 } — competitor hub contest (network.js)
  } = options;
  // Compute distance once here and pass to both endpoints
  const distKm = routeDistance(origin, destination);

  // Connecting passengers now respond to price. They are less elastic than pure O&D
  // leisure travelers (see connectingPriceFactor), but an overpriced route still
  // bleeds its feed: the factor tapers demand as the fare rises and hits zero at the
  // price cap, mirroring direct demand. This replaces the old crude "cap the fare at
  // 4× reference" revenue hack — the elasticity + choke do that job smoothly now, and
  // pax counts (not just revenue) fall with price the way real connecting traffic does.
  const refPrice    = referencePrice(origin, destination);
  const priceFactor = connectingPriceFactor(ticketPrice, refPrice);

  const originSide = _scaleConnecting(
    connectingAtEndpoint(origin, hubsMap, playerSlotsAtOrigin, ticketPrice, {
      weeklyFrequency, distKm, partnerHubCodes,
      gatesHere: gates[origin] ?? 0, contestFactor: contestFactors[origin] ?? 1.0,
    }),
    priceFactor
  );
  const destSide = _scaleConnecting(
    connectingAtEndpoint(destination, hubsMap, playerSlotsAtDest, ticketPrice, {
      weeklyFrequency, distKm, partnerHubCodes,
      gatesHere: gates[destination] ?? 0, contestFactor: contestFactors[destination] ?? 1.0,
    }),
    priceFactor
  );
  return {
    totalPax:     originSide.pax + destSide.pax,
    totalRevenue: originSide.revenue + destSide.revenue,
    origin:       originSide,
    destination:  destSide,
    priceFactor:  +priceFactor.toFixed(3),
  };
}

/**
 * Scale a connecting-endpoint result by a 0–1 price-response factor, keeping the
 * UI breakdown fields (external/internal pax) consistent with the scaled totals.
 * @param {object} side    result from connectingAtEndpoint
 * @param {number} factor  0–1 price response
 * @returns {object}
 */
function _scaleConnecting(side, factor) {
  if (factor >= 1) return side;
  const scaled = { ...side };
  scaled.pax     = Math.round(side.pax     * factor);
  scaled.revenue = Math.round(side.revenue * factor);
  if (side.externalPax != null) scaled.externalPax = Math.round(side.externalPax * factor);
  if (side.internalPax != null) scaled.internalPax = Math.round(side.internalPax * factor);
  return scaled;
}

/**
 * Default routes for each AI competitor, keyed by airline id.
 * routeKey = two IATA codes joined by '-', sorted alphabetically.
 * frequency = one-way departures per week.
 * priceMultiplier = multiplier applied to referencePrice() for this route.
 *
 * Design rationale per carrier:
 *   globalair (LHR, legacy)  — transatlantic + European corridors + long-haul hubs
 *   zoomjet   (ORD, budget)  — domestic US hub-and-spoke from Chicago, high frequency
 *   apexair   (DXB, premium) — Gulf-hub ultra-long-haul to Europe/Americas/Asia
 */
const COMPETITOR_DEFAULT_ROUTES = {
  globalair: {
    'AMS-LHR': { frequency: 14, priceMultiplier: 1.05 }, // London–Amsterdam short-haul workhorse
    'CDG-LHR': { frequency: 14, priceMultiplier: 1.05 }, // London–Paris flagship
    'FRA-LHR': { frequency: 10, priceMultiplier: 1.05 }, // London–Frankfurt business corridor
    'JFK-LHR': { frequency:  7, priceMultiplier: 1.08 }, // Transatlantic flagship
    'LHR-YYZ': { frequency:  7, priceMultiplier: 1.05 }, // London–Toronto
    'DXB-LHR': { frequency:  7, priceMultiplier: 1.06 }, // London–Dubai (contested with apexair)
    'LHR-SIN': { frequency:  5, priceMultiplier: 1.07 }, // London–Singapore ultra-long-haul
  },
  zoomjet: {
    'ATL-ORD': { frequency: 21, priceMultiplier: 0.78 }, // Chicago–Atlanta high-density
    'DEN-ORD': { frequency: 14, priceMultiplier: 0.76 }, // Chicago–Denver
    'DFW-ORD': { frequency: 14, priceMultiplier: 0.76 }, // Chicago–Dallas
    'JFK-ORD': { frequency: 21, priceMultiplier: 0.80 }, // Chicago–New York shuttle
    'LAX-ORD': { frequency: 21, priceMultiplier: 0.79 }, // Chicago–LA budget flagship
    'LAS-ORD': { frequency: 14, priceMultiplier: 0.74 }, // Chicago–Vegas leisure route
    'MIA-ORD': { frequency: 14, priceMultiplier: 0.77 }, // Chicago–Miami
    'MSP-ORD': { frequency: 10, priceMultiplier: 0.75 }, // Chicago–Minneapolis regional
  },
  apexair: {
    'BOM-DXB': { frequency:  7, priceMultiplier: 1.45 }, // Dubai–Mumbai premium
    'CDG-DXB': { frequency:  7, priceMultiplier: 1.50 }, // Dubai–Paris premium
    'DEL-DXB': { frequency:  7, priceMultiplier: 1.42 }, // Dubai–Delhi premium
    'DXB-JFK': { frequency:  7, priceMultiplier: 1.55 }, // Dubai–New York ultra-premium
    'DXB-JNB': { frequency:  5, priceMultiplier: 1.40 }, // Dubai–Johannesburg
    'DXB-LHR': { frequency:  7, priceMultiplier: 1.48 }, // Dubai–London (contested with globalair)
    'DXB-SIN': { frequency:  7, priceMultiplier: 1.45 }, // Dubai–Singapore
  },

  // ── Legacy ────────────────────────────────────────────────────────────────
  continentalx: {
    'BOS-JFK': { frequency: 21, priceMultiplier: 1.04 }, // NY–Boston shuttle
    'CDG-JFK': { frequency:  5, priceMultiplier: 1.06 }, // NY–Paris
    'JFK-LAX': { frequency: 14, priceMultiplier: 1.06 }, // NY–LA flagship
    'JFK-LHR': { frequency:  7, priceMultiplier: 1.07 }, // Transatlantic (vs Global Air)
    'JFK-MIA': { frequency: 14, priceMultiplier: 1.04 }, // NY–Miami
    'JFK-ORD': { frequency: 14, priceMultiplier: 1.05 }, // NY–Chicago
    'JFK-SFO': { frequency:  7, priceMultiplier: 1.05 }, // NY–San Francisco
  },
  eaglewings: {
    'ATL-CUN': { frequency:  7, priceMultiplier: 0.98 }, // Atlanta–Cancún leisure
    'ATL-DFW': { frequency: 14, priceMultiplier: 1.04 }, // Atlanta–Dallas
    'ATL-GRU': { frequency:  5, priceMultiplier: 1.07 }, // Atlanta–São Paulo
    'ATL-JFK': { frequency: 14, priceMultiplier: 1.04 }, // Atlanta–New York
    'ATL-LAX': { frequency: 10, priceMultiplier: 1.05 }, // Atlanta–LA
    'ATL-MIA': { frequency: 14, priceMultiplier: 1.03 }, // Atlanta–Miami
    'ATL-ORD': { frequency: 14, priceMultiplier: 1.04 }, // Atlanta–Chicago (vs ZoomJet)
  },
  pacificrim: {
    'HKG-NRT': { frequency:  7, priceMultiplier: 1.05 }, // Tokyo–Hong Kong
    'ICN-NRT': { frequency: 14, priceMultiplier: 1.04 }, // Tokyo–Seoul
    'LAX-NRT': { frequency:  7, priceMultiplier: 1.08 }, // Transpacific flagship
    'NRT-PEK': { frequency: 10, priceMultiplier: 1.05 }, // Tokyo–Beijing
    'NRT-SFO': { frequency:  5, priceMultiplier: 1.08 }, // Tokyo–San Francisco
    'NRT-SIN': { frequency:  7, priceMultiplier: 1.06 }, // Tokyo–Singapore
  },
  euroconnect: {
    'BCN-CDG': { frequency:  7, priceMultiplier: 1.03 }, // Paris–Barcelona
    'CDG-DXB': { frequency:  7, priceMultiplier: 1.06 }, // Paris–Dubai (vs Apex)
    'CDG-FRA': { frequency: 14, priceMultiplier: 1.03 }, // Paris–Frankfurt
    'CDG-JFK': { frequency:  7, priceMultiplier: 1.06 }, // Paris–NY (vs Continental)
    'CDG-LHR': { frequency: 14, priceMultiplier: 1.04 }, // Paris–London (vs Global Air)
    'CDG-MAD': { frequency: 10, priceMultiplier: 1.03 }, // Paris–Madrid
    'CDG-NRT': { frequency:  5, priceMultiplier: 1.07 }, // Paris–Tokyo
  },
  southerncross: {
    'AKL-SYD': { frequency: 10, priceMultiplier: 1.05 }, // Sydney–Auckland
    'BNE-SYD': { frequency: 21, priceMultiplier: 1.02 }, // Sydney–Brisbane domestic
    'HKG-SYD': { frequency:  7, priceMultiplier: 1.07 }, // Sydney–Hong Kong
    'LAX-SYD': { frequency:  4, priceMultiplier: 1.09 }, // Sydney–LA transpacific
    'MEL-SYD': { frequency: 28, priceMultiplier: 1.03 }, // Sydney–Melbourne (busiest domestic)
    'NRT-SYD': { frequency:  5, priceMultiplier: 1.08 }, // Sydney–Tokyo
    'SIN-SYD': { frequency:  7, priceMultiplier: 1.07 }, // Sydney–Singapore
  },
  iberoair: {
    'BCN-MAD': { frequency: 28, priceMultiplier: 1.02 }, // Madrid–Barcelona shuttle
    'EZE-MAD': { frequency:  4, priceMultiplier: 1.07 }, // Madrid–Buenos Aires
    'GRU-MAD': { frequency:  5, priceMultiplier: 1.07 }, // Madrid–São Paulo
    'LHR-MAD': { frequency:  7, priceMultiplier: 1.04 }, // Madrid–London (vs Global Air)
    'MAD-MEX': { frequency:  5, priceMultiplier: 1.06 }, // Madrid–Mexico City
    'MAD-MIA': { frequency:  5, priceMultiplier: 1.06 }, // Madrid–Miami
    'MAD-SCL': { frequency:  4, priceMultiplier: 1.07 }, // Madrid–Santiago
  },
  rhineair: {
    'AMS-FRA': { frequency: 14, priceMultiplier: 1.03 }, // Frankfurt–Amsterdam
    'FRA-JFK': { frequency:  7, priceMultiplier: 1.07 }, // Frankfurt–New York
    'FRA-LHR': { frequency: 10, priceMultiplier: 1.04 }, // Frankfurt–London (vs Global Air)
    'FRA-MUC': { frequency: 14, priceMultiplier: 1.02 }, // Frankfurt–Munich
    'FRA-NRT': { frequency:  5, priceMultiplier: 1.07 }, // Frankfurt–Tokyo
    'FRA-PEK': { frequency:  5, priceMultiplier: 1.08 }, // Frankfurt–Beijing
    'FRA-SIN': { frequency:  5, priceMultiplier: 1.08 }, // Frankfurt–Singapore
  },

  // ── Budget ────────────────────────────────────────────────────────────────
  fastfly: {
    'DEN-LAX': { frequency: 14, priceMultiplier: 0.76 }, // LA–Denver
    'JFK-LAX': { frequency: 14, priceMultiplier: 0.80 }, // LA–NY (vs Continental)
    'LAS-LAX': { frequency: 28, priceMultiplier: 0.72 }, // LA–Vegas leisure
    'LAX-ORD': { frequency: 21, priceMultiplier: 0.79 }, // LA–Chicago (vs ZoomJet)
    'LAX-PHX': { frequency: 21, priceMultiplier: 0.75 }, // LA–Phoenix
    'LAX-SEA': { frequency: 14, priceMultiplier: 0.77 }, // LA–Seattle
    'LAX-SFO': { frequency: 21, priceMultiplier: 0.73 }, // LA–SF short-haul
  },
  nofrills: {
    'AMS-ATH': { frequency:  7, priceMultiplier: 0.73 }, // Amsterdam–Athens
    'AMS-BCN': { frequency: 14, priceMultiplier: 0.76 }, // Amsterdam–Barcelona
    'AMS-DUB': { frequency:  7, priceMultiplier: 0.74 }, // Amsterdam–Dublin
    'AMS-FCO': { frequency: 10, priceMultiplier: 0.74 }, // Amsterdam–Rome
    'AMS-IST': { frequency: 10, priceMultiplier: 0.74 }, // Amsterdam–Istanbul
    'AMS-LHR': { frequency: 14, priceMultiplier: 0.72 }, // Amsterdam–London (vs Global Air)
    'AMS-MAD': { frequency: 10, priceMultiplier: 0.75 }, // Amsterdam–Madrid
  },
  sunroute: {
    'ATL-MIA': { frequency: 10, priceMultiplier: 0.77 }, // Miami–Atlanta
    'BOG-MIA': { frequency:  7, priceMultiplier: 0.80 }, // Miami–Bogotá
    'CUN-MIA': { frequency: 14, priceMultiplier: 0.76 }, // Miami–Cancún
    'GRU-MIA': { frequency:  5, priceMultiplier: 0.82 }, // Miami–São Paulo
    'JFK-MIA': { frequency: 14, priceMultiplier: 0.78 }, // Miami–NY (vs Continental)
    'LIM-MIA': { frequency:  7, priceMultiplier: 0.80 }, // Miami–Lima
    'MIA-ORD': { frequency: 14, priceMultiplier: 0.77 }, // Miami–Chicago (vs ZoomJet)
  },
  asiaexpress: {
    'BKK-CGK': { frequency: 10, priceMultiplier: 0.74 }, // Bangkok–Jakarta
    'BKK-DEL': { frequency:  7, priceMultiplier: 0.77 }, // Bangkok–Delhi
    'BKK-HKG': { frequency: 10, priceMultiplier: 0.75 }, // Bangkok–Hong Kong
    'BKK-ICN': { frequency:  7, priceMultiplier: 0.76 }, // Bangkok–Seoul
    'BKK-KUL': { frequency: 21, priceMultiplier: 0.72 }, // Bangkok–KL (busiest SE Asia)
    'BKK-MNL': { frequency:  7, priceMultiplier: 0.74 }, // Bangkok–Manila
    'BKK-SIN': { frequency: 14, priceMultiplier: 0.73 }, // Bangkok–Singapore
  },
  vivasud: {
    'BOG-EZE': { frequency:  5, priceMultiplier: 0.80 }, // Bogotá–Buenos Aires
    'BOG-GRU': { frequency:  7, priceMultiplier: 0.80 }, // Bogotá–São Paulo
    'BOG-LIM': { frequency: 10, priceMultiplier: 0.77 }, // Bogotá–Lima
    'BOG-MEX': { frequency:  7, priceMultiplier: 0.79 }, // Bogotá–Mexico City
    'BOG-MIA': { frequency:  7, priceMultiplier: 0.80 }, // Bogotá–Miami (vs Sunroute)
    'BOG-PTY': { frequency:  7, priceMultiplier: 0.75 }, // Bogotá–Panama City
    'BOG-SCL': { frequency:  5, priceMultiplier: 0.78 }, // Bogotá–Santiago
  },

  // ── Premium ───────────────────────────────────────────────────────────────
  gulfpearl: {
    'BOM-DOH': { frequency:  7, priceMultiplier: 1.42 }, // Doha–Mumbai (vs Apex)
    'CDG-DOH': { frequency:  7, priceMultiplier: 1.48 }, // Doha–Paris
    'DEL-DOH': { frequency:  7, priceMultiplier: 1.38 }, // Doha–Delhi
    'DOH-JFK': { frequency:  7, priceMultiplier: 1.52 }, // Doha–New York
    'DOH-LHR': { frequency:  7, priceMultiplier: 1.45 }, // Doha–London
    'DOH-NRT': { frequency:  5, priceMultiplier: 1.48 }, // Doha–Tokyo
    'DOH-SIN': { frequency:  7, priceMultiplier: 1.45 }, // Doha–Singapore
  },
  silkroute: {
    'CDG-SIN': { frequency:  5, priceMultiplier: 1.48 }, // Singapore–Paris
    'DEL-SIN': { frequency:  7, priceMultiplier: 1.38 }, // Singapore–Delhi
    'HKG-SIN': { frequency:  7, priceMultiplier: 1.42 }, // Singapore–Hong Kong
    'LHR-SIN': { frequency:  5, priceMultiplier: 1.48 }, // Singapore–London (vs Global Air)
    'NRT-SIN': { frequency:  7, priceMultiplier: 1.45 }, // Singapore–Tokyo
    'SIN-SYD': { frequency:  7, priceMultiplier: 1.40 }, // Singapore–Sydney
    'SIN-ZRH': { frequency:  4, priceMultiplier: 1.50 }, // Singapore–Zurich
  },
  orientprestige: {
    'CDG-HKG': { frequency:  5, priceMultiplier: 1.48 }, // HK–Paris
    'HKG-JFK': { frequency:  5, priceMultiplier: 1.52 }, // HK–New York
    'HKG-LAX': { frequency:  5, priceMultiplier: 1.50 }, // HK–LA
    'HKG-LHR': { frequency:  7, priceMultiplier: 1.45 }, // HK–London
    'HKG-NRT': { frequency:  7, priceMultiplier: 1.42 }, // HK–Tokyo (vs Pacific Rim)
    'HKG-SIN': { frequency:  7, priceMultiplier: 1.40 }, // HK–Singapore (vs Silk Route)
    'HKG-SYD': { frequency:  5, priceMultiplier: 1.42 }, // HK–Sydney
  },
  nordicelite: {
    'AMS-ARN': { frequency:  7, priceMultiplier: 1.30 }, // Stockholm–Amsterdam
    'ARN-CDG': { frequency:  7, priceMultiplier: 1.32 }, // Stockholm–Paris
    'ARN-DXB': { frequency:  5, priceMultiplier: 1.42 }, // Stockholm–Dubai
    'ARN-HEL': { frequency:  7, priceMultiplier: 1.28 }, // Stockholm–Helsinki
    'ARN-JFK': { frequency:  5, priceMultiplier: 1.45 }, // Stockholm–New York
    'ARN-LHR': { frequency:  7, priceMultiplier: 1.35 }, // Stockholm–London
    'ARN-NRT': { frequency:  4, priceMultiplier: 1.48 }, // Stockholm–Tokyo
  },
  pampapremium: {
    'BOG-GRU': { frequency:  5, priceMultiplier: 1.38 }, // São Paulo–Bogotá
    'CDG-GRU': { frequency:  4, priceMultiplier: 1.48 }, // São Paulo–Paris
    'EZE-GRU': { frequency: 14, priceMultiplier: 1.30 }, // São Paulo–Buenos Aires
    'GRU-JFK': { frequency:  5, priceMultiplier: 1.45 }, // São Paulo–New York
    'GRU-LHR': { frequency:  5, priceMultiplier: 1.45 }, // São Paulo–London
    'GRU-MIA': { frequency:  5, priceMultiplier: 1.40 }, // São Paulo–Miami
    'GRU-SCL': { frequency:  7, priceMultiplier: 1.32 }, // São Paulo–Santiago
  },
  // ── Legacy (new) ──────────────────────────────────────────────────────────
  transafrica: {
    'JNB-NBO': { frequency:  7, priceMultiplier: 1.02 }, // Nairobi–Johannesburg
    'DXB-NBO': { frequency:  7, priceMultiplier: 1.04 }, // Nairobi–Dubai
    'LHR-NBO': { frequency:  5, priceMultiplier: 1.07 }, // Nairobi–London
    'CDG-NBO': { frequency:  3, priceMultiplier: 1.06 }, // Nairobi–Paris
    'BOM-NBO': { frequency:  4, priceMultiplier: 1.05 }, // Nairobi–Mumbai
    'NBO-SIN': { frequency:  4, priceMultiplier: 1.06 }, // Nairobi–Singapore
  },
  indiastar: {
    'BOM-DEL': { frequency: 21, priceMultiplier: 1.02 }, // Mumbai–Delhi domestic
    'BOM-DXB': { frequency: 14, priceMultiplier: 1.04 }, // Mumbai–Dubai
    'BOM-LHR': { frequency:  7, priceMultiplier: 1.07 }, // Mumbai–London
    'BOM-SIN': { frequency:  7, priceMultiplier: 1.05 }, // Mumbai–Singapore
    'BOM-CDG': { frequency:  4, priceMultiplier: 1.06 }, // Mumbai–Paris
    'BOM-NRT': { frequency:  4, priceMultiplier: 1.07 }, // Mumbai–Tokyo
  },
  canadianpride: {
    'JFK-YYZ': { frequency: 14, priceMultiplier: 1.04 }, // Toronto–New York
    'LHR-YYZ': { frequency:  7, priceMultiplier: 1.06 }, // Toronto–London
    'LAX-YYZ': { frequency:  7, priceMultiplier: 1.05 }, // Toronto–LA
    'CDG-YYZ': { frequency:  4, priceMultiplier: 1.06 }, // Toronto–Paris
    'NRT-YYZ': { frequency:  4, priceMultiplier: 1.07 }, // Toronto–Tokyo
    'YVR-YYZ': { frequency: 14, priceMultiplier: 1.03 }, // Toronto–Vancouver
  },
  bosphorusair: {
    'IST-LHR': { frequency: 10, priceMultiplier: 1.04 }, // Istanbul–London
    'FRA-IST': { frequency:  7, priceMultiplier: 1.03 }, // Istanbul–Frankfurt
    'CDG-IST': { frequency:  7, priceMultiplier: 1.04 }, // Istanbul–Paris
    'IST-JFK': { frequency:  5, priceMultiplier: 1.07 }, // Istanbul–New York
    'DXB-IST': { frequency:  7, priceMultiplier: 1.05 }, // Istanbul–Dubai
    'DEL-IST': { frequency:  5, priceMultiplier: 1.05 }, // Istanbul–Delhi
    'BKK-IST': { frequency:  4, priceMultiplier: 1.06 }, // Istanbul–Bangkok
  },
  dragoneast: {
    'NRT-PVG': { frequency: 14, priceMultiplier: 1.05 }, // Shanghai–Tokyo
    'HKG-PVG': { frequency: 14, priceMultiplier: 1.04 }, // Shanghai–Hong Kong
    'PVG-SIN': { frequency:  7, priceMultiplier: 1.05 }, // Shanghai–Singapore
    'LHR-PVG': { frequency:  5, priceMultiplier: 1.08 }, // Shanghai–London
    'FRA-PVG': { frequency:  4, priceMultiplier: 1.07 }, // Shanghai–Frankfurt
    'LAX-PVG': { frequency:  5, priceMultiplier: 1.08 }, // Shanghai–LA
  },
  aztecair: {
    'JFK-MEX': { frequency: 10, priceMultiplier: 1.05 }, // Mexico City–New York
    'LAX-MEX': { frequency: 14, priceMultiplier: 1.04 }, // Mexico City–LA
    'MEX-MIA': { frequency: 10, priceMultiplier: 1.04 }, // Mexico City–Miami
    'MAD-MEX': { frequency:  5, priceMultiplier: 1.06 }, // Mexico City–Madrid
    'BOG-MEX': { frequency:  7, priceMultiplier: 1.05 }, // Mexico City–Bogotá
    'MEX-ORD': { frequency:  7, priceMultiplier: 1.04 }, // Mexico City–Chicago
  },
  norseman: {
    'CPH-LHR': { frequency:  7, priceMultiplier: 1.04 }, // Copenhagen–London
    'CPH-FRA': { frequency:  7, priceMultiplier: 1.03 }, // Copenhagen–Frankfurt
    'CDG-CPH': { frequency:  7, priceMultiplier: 1.04 }, // Copenhagen–Paris
    'CPH-JFK': { frequency:  5, priceMultiplier: 1.07 }, // Copenhagen–New York
    'CPH-DXB': { frequency:  5, priceMultiplier: 1.06 }, // Copenhagen–Dubai
    'ARN-CPH': { frequency: 10, priceMultiplier: 1.02 }, // Copenhagen–Stockholm
  },
  romaair: {
    'FCO-LHR': { frequency:  7, priceMultiplier: 1.04 }, // Rome–London
    'CDG-FCO': { frequency: 10, priceMultiplier: 1.03 }, // Rome–Paris
    'FCO-FRA': { frequency:  7, priceMultiplier: 1.03 }, // Rome–Frankfurt
    'FCO-JFK': { frequency:  5, priceMultiplier: 1.07 }, // Rome–New York
    'DXB-FCO': { frequency:  5, priceMultiplier: 1.06 }, // Rome–Dubai
    'FCO-MAD': { frequency:  7, priceMultiplier: 1.03 }, // Rome–Madrid
  },
  savannahair: {
    'JNB-LHR': { frequency:  5, priceMultiplier: 1.06 }, // Johannesburg–London
    'DXB-JNB': { frequency:  7, priceMultiplier: 1.05 }, // Johannesburg–Dubai
    'JNB-NBO': { frequency:  7, priceMultiplier: 1.02 }, // Johannesburg–Nairobi
    'CDG-JNB': { frequency:  3, priceMultiplier: 1.06 }, // Johannesburg–Paris
    'GRU-JNB': { frequency:  3, priceMultiplier: 1.06 }, // Johannesburg–São Paulo
    'JNB-SIN': { frequency:  4, priceMultiplier: 1.07 }, // Johannesburg–Singapore
  },
  hellenicair: {
    'ATH-LHR': { frequency:  7, priceMultiplier: 1.04 }, // Athens–London
    'ATH-CDG': { frequency:  7, priceMultiplier: 1.03 }, // Athens–Paris
    'ATH-FRA': { frequency:  7, priceMultiplier: 1.03 }, // Athens–Frankfurt
    'ATH-DXB': { frequency:  5, priceMultiplier: 1.05 }, // Athens–Dubai
    'ATH-JFK': { frequency:  4, priceMultiplier: 1.07 }, // Athens–New York
    'AMS-ATH': { frequency: 10, priceMultiplier: 1.02 }, // Athens–Amsterdam
  },
  maplecross: {
    'LAX-YVR': { frequency: 14, priceMultiplier: 1.04 }, // Vancouver–LA
    'NRT-YVR': { frequency:  5, priceMultiplier: 1.07 }, // Vancouver–Tokyo
    'LHR-YVR': { frequency:  5, priceMultiplier: 1.06 }, // Vancouver–London
    'SFO-YVR': { frequency: 10, priceMultiplier: 1.03 }, // Vancouver–San Francisco
    'YVR-YYZ': { frequency: 10, priceMultiplier: 1.04 }, // Vancouver–Toronto
    'HKG-YVR': { frequency:  4, priceMultiplier: 1.07 }, // Vancouver–Hong Kong
  },
  cariocaair: {
    'EZE-GIG': { frequency:  7, priceMultiplier: 1.03 }, // Rio–Buenos Aires
    'GIG-GRU': { frequency: 14, priceMultiplier: 1.02 }, // Rio–São Paulo
    'GIG-LHR': { frequency:  4, priceMultiplier: 1.07 }, // Rio–London
    'CDG-GIG': { frequency:  3, priceMultiplier: 1.07 }, // Rio–Paris
    'GIG-MIA': { frequency:  5, priceMultiplier: 1.05 }, // Rio–Miami
    'GIG-LAX': { frequency:  3, priceMultiplier: 1.08 }, // Rio–LA
  },

  // ── Budget (new) ───────────────────────────────────────────────────────────
  wingit: {
    'DUB-LHR': { frequency: 21, priceMultiplier: 0.72 }, // Dublin–London
    'BCN-DUB': { frequency: 10, priceMultiplier: 0.74 }, // Dublin–Barcelona
    'CDG-DUB': { frequency: 14, priceMultiplier: 0.73 }, // Dublin–Paris
    'DUB-FCO': { frequency:  7, priceMultiplier: 0.75 }, // Dublin–Rome
    'AMS-DUB': { frequency: 10, priceMultiplier: 0.73 }, // Dublin–Amsterdam
    'DUB-MAD': { frequency:  7, priceMultiplier: 0.74 }, // Dublin–Madrid
    'DUB-LIS': { frequency:  7, priceMultiplier: 0.73 }, // Dublin–Lisbon
  },
  frugalfly: {
    'BER-LHR': { frequency: 14, priceMultiplier: 0.73 }, // Berlin–London
    'BCN-BER': { frequency: 10, priceMultiplier: 0.74 }, // Berlin–Barcelona
    'BER-FCO': { frequency:  7, priceMultiplier: 0.74 }, // Berlin–Rome
    'BER-MAD': { frequency:  7, priceMultiplier: 0.74 }, // Berlin–Madrid
    'AMS-BER': { frequency: 14, priceMultiplier: 0.72 }, // Berlin–Amsterdam
    'ATH-BER': { frequency:  7, priceMultiplier: 0.75 }, // Berlin–Athens
    'BER-DUB': { frequency:  7, priceMultiplier: 0.73 }, // Berlin–Dublin
  },
  bargainbird: {
    'LAX-PHX': { frequency: 28, priceMultiplier: 0.74 }, // Phoenix–LA
    'LAS-PHX': { frequency: 14, priceMultiplier: 0.73 }, // Phoenix–Vegas
    'DEN-PHX': { frequency: 14, priceMultiplier: 0.74 }, // Phoenix–Denver
    'ORD-PHX': { frequency: 14, priceMultiplier: 0.76 }, // Phoenix–Chicago
    'DFW-PHX': { frequency: 10, priceMultiplier: 0.75 }, // Phoenix–Dallas
    'PHX-SFO': { frequency: 14, priceMultiplier: 0.75 }, // Phoenix–San Francisco
    'PHX-SEA': { frequency:  7, priceMultiplier: 0.76 }, // Phoenix–Seattle
  },
  bahtjet: {
    'KUL-SIN': { frequency: 28, priceMultiplier: 0.72 }, // KL–Singapore
    'BKK-KUL': { frequency: 21, priceMultiplier: 0.73 }, // KL–Bangkok
    'CGK-KUL': { frequency: 14, priceMultiplier: 0.73 }, // KL–Jakarta
    'KUL-MNL': { frequency: 10, priceMultiplier: 0.74 }, // KL–Manila
    'HKG-KUL': { frequency:  7, priceMultiplier: 0.75 }, // KL–Hong Kong
    'DEL-KUL': { frequency:  7, priceMultiplier: 0.76 }, // KL–Delhi
    'BOM-KUL': { frequency:  7, priceMultiplier: 0.76 }, // KL–Mumbai
  },
  rupeefly: {
    'BOM-DEL': { frequency: 28, priceMultiplier: 0.72 }, // Delhi–Mumbai
    'DEL-DXB': { frequency: 21, priceMultiplier: 0.74 }, // Delhi–Dubai
    'DEL-SIN': { frequency: 14, priceMultiplier: 0.74 }, // Delhi–Singapore
    'BKK-DEL': { frequency:  7, priceMultiplier: 0.75 }, // Delhi–Bangkok
    'DEL-KUL': { frequency:  7, priceMultiplier: 0.75 }, // Delhi–KL
    'DEL-LHR': { frequency:  7, priceMultiplier: 0.78 }, // Delhi–London
    'DEL-ICN': { frequency:  5, priceMultiplier: 0.77 }, // Delhi–Seoul
  },
  pesojet: {
    'LAX-MEX': { frequency: 21, priceMultiplier: 0.76 }, // Mexico City–LA
    'MEX-ORD': { frequency: 14, priceMultiplier: 0.77 }, // Mexico City–Chicago
    'MEX-MIA': { frequency: 14, priceMultiplier: 0.76 }, // Mexico City–Miami
    'DFW-MEX': { frequency: 10, priceMultiplier: 0.76 }, // Mexico City–Dallas
    'BOG-MEX': { frequency:  7, priceMultiplier: 0.80 }, // Mexico City–Bogotá
    'LIM-MEX': { frequency:  5, priceMultiplier: 0.79 }, // Mexico City–Lima
    'JFK-MEX': { frequency:  7, priceMultiplier: 0.79 }, // Mexico City–New York
  },
  suncoast: {
    'JFK-MCO': { frequency: 21, priceMultiplier: 0.76 }, // Orlando–New York
    'MCO-ORD': { frequency: 14, priceMultiplier: 0.77 }, // Orlando–Chicago
    'LAX-MCO': { frequency:  7, priceMultiplier: 0.79 }, // Orlando–LA
    'MCO-MIA': { frequency: 21, priceMultiplier: 0.74 }, // Orlando–Miami
    'ATL-MCO': { frequency: 14, priceMultiplier: 0.76 }, // Orlando–Atlanta
    'BOS-MCO': { frequency: 10, priceMultiplier: 0.77 }, // Orlando–Boston
    'DFW-MCO': { frequency:  7, priceMultiplier: 0.77 }, // Orlando–Dallas
  },
  pampalow: {
    'EZE-GRU': { frequency: 14, priceMultiplier: 0.76 }, // Buenos Aires–São Paulo
    'EZE-SCL': { frequency: 21, priceMultiplier: 0.73 }, // Buenos Aires–Santiago
    'BOG-EZE': { frequency:  7, priceMultiplier: 0.78 }, // Buenos Aires–Bogotá
    'EZE-LIM': { frequency:  7, priceMultiplier: 0.76 }, // Buenos Aires–Lima
    'EZE-MIA': { frequency:  5, priceMultiplier: 0.81 }, // Buenos Aires–Miami
    'EZE-MAD': { frequency:  4, priceMultiplier: 0.82 }, // Buenos Aires–Madrid
    'EZE-GIG': { frequency:  7, priceMultiplier: 0.76 }, // Buenos Aires–Rio
  },
  saharafly: {
    'AMS-CAI': { frequency: 10, priceMultiplier: 0.74 }, // Cairo–Amsterdam
    'CAI-CDG': { frequency:  7, priceMultiplier: 0.75 }, // Cairo–Paris
    'CAI-FRA': { frequency:  7, priceMultiplier: 0.74 }, // Cairo–Frankfurt
    'CAI-LHR': { frequency:  7, priceMultiplier: 0.75 }, // Cairo–London
    'CAI-IST': { frequency: 10, priceMultiplier: 0.73 }, // Cairo–Istanbul
    'CAI-DXB': { frequency: 14, priceMultiplier: 0.74 }, // Cairo–Dubai
    'CAI-NBO': { frequency:  5, priceMultiplier: 0.76 }, // Cairo–Nairobi
  },
  balticjet: {
    'LHR-RIX': { frequency:  7, priceMultiplier: 0.73 }, // Riga–London
    'AMS-RIX': { frequency:  7, priceMultiplier: 0.72 }, // Riga–Amsterdam
    'CDG-RIX': { frequency:  7, priceMultiplier: 0.73 }, // Riga–Paris
    'BCN-RIX': { frequency:  5, priceMultiplier: 0.74 }, // Riga–Barcelona
    'FCO-RIX': { frequency:  5, priceMultiplier: 0.74 }, // Riga–Rome
    'DUB-RIX': { frequency:  5, priceMultiplier: 0.73 }, // Riga–Dublin
    'FRA-RIX': { frequency:  7, priceMultiplier: 0.73 }, // Riga–Frankfurt
  },

  // ── Premium (new) ──────────────────────────────────────────────────────────
  tokyoprestige: {
    'HKG-NRT': { frequency:  7, priceMultiplier: 1.42 }, // Tokyo–Hong Kong
    'NRT-SIN': { frequency:  7, priceMultiplier: 1.45 }, // Tokyo–Singapore
    'LHR-NRT': { frequency:  5, priceMultiplier: 1.48 }, // Tokyo–London
    'JFK-NRT': { frequency:  5, priceMultiplier: 1.52 }, // Tokyo–New York
    'CDG-NRT': { frequency:  4, priceMultiplier: 1.48 }, // Tokyo–Paris
    'NRT-SYD': { frequency:  5, priceMultiplier: 1.40 }, // Tokyo–Sydney
  },
  zuerichfirst: {
    'LHR-ZRH': { frequency:  7, priceMultiplier: 1.38 }, // Zurich–London
    'JFK-ZRH': { frequency:  5, priceMultiplier: 1.50 }, // Zurich–New York
    'DXB-ZRH': { frequency:  5, priceMultiplier: 1.42 }, // Zurich–Dubai
    'SIN-ZRH': { frequency:  4, priceMultiplier: 1.48 }, // Zurich–Singapore
    'HKG-ZRH': { frequency:  4, priceMultiplier: 1.48 }, // Zurich–Hong Kong
    'NRT-ZRH': { frequency:  3, priceMultiplier: 1.50 }, // Zurich–Tokyo
  },
  mumbaiselect: {
    'BOM-DXB': { frequency: 10, priceMultiplier: 1.38 }, // Mumbai–Dubai premium
    'BOM-LHR': { frequency:  5, priceMultiplier: 1.45 }, // Mumbai–London
    'BOM-SIN': { frequency:  7, priceMultiplier: 1.40 }, // Mumbai–Singapore
    'BOM-HKG': { frequency:  5, priceMultiplier: 1.40 }, // Mumbai–Hong Kong
    'BOM-JFK': { frequency:  3, priceMultiplier: 1.52 }, // Mumbai–New York
    'BOM-NRT': { frequency:  4, priceMultiplier: 1.45 }, // Mumbai–Tokyo
  },
  shanghailux: {
    'HKG-PVG': { frequency:  7, priceMultiplier: 1.38 }, // Shanghai–Hong Kong
    'NRT-PVG': { frequency:  7, priceMultiplier: 1.40 }, // Shanghai–Tokyo
    'PVG-SIN': { frequency:  5, priceMultiplier: 1.42 }, // Shanghai–Singapore
    'LHR-PVG': { frequency:  4, priceMultiplier: 1.50 }, // Shanghai–London
    'JFK-PVG': { frequency:  3, priceMultiplier: 1.55 }, // Shanghai–New York
    'DXB-PVG': { frequency:  4, priceMultiplier: 1.45 }, // Shanghai–Dubai
  },
  istanbulprestige: {
    'IST-LHR': { frequency:  7, priceMultiplier: 1.38 }, // Istanbul–London
    'IST-JFK': { frequency:  5, priceMultiplier: 1.48 }, // Istanbul–New York
    'DXB-IST': { frequency:  7, priceMultiplier: 1.40 }, // Istanbul–Dubai
    'IST-SIN': { frequency:  4, priceMultiplier: 1.45 }, // Istanbul–Singapore
    'HKG-IST': { frequency:  4, priceMultiplier: 1.45 }, // Istanbul–Hong Kong
    'IST-NRT': { frequency:  3, priceMultiplier: 1.48 }, // Istanbul–Tokyo
  },
  patagoniafirst: {
    'LHR-SCL': { frequency:  4, priceMultiplier: 1.45 }, // Santiago–London
    'JFK-SCL': { frequency:  4, priceMultiplier: 1.48 }, // Santiago–New York
    'MIA-SCL': { frequency:  5, priceMultiplier: 1.40 }, // Santiago–Miami
    'GRU-SCL': { frequency:  7, priceMultiplier: 1.30 }, // Santiago–São Paulo
    'MAD-SCL': { frequency:  4, priceMultiplier: 1.42 }, // Santiago–Madrid
    'BOG-SCL': { frequency:  5, priceMultiplier: 1.35 }, // Santiago–Bogotá
  },
  oceaniaprestige: {
    'AKL-SYD': { frequency:  7, priceMultiplier: 1.38 }, // Auckland–Sydney
    'AKL-HKG': { frequency:  5, priceMultiplier: 1.42 }, // Auckland–Hong Kong
    'AKL-SIN': { frequency:  5, priceMultiplier: 1.40 }, // Auckland–Singapore
    'AKL-NRT': { frequency:  4, priceMultiplier: 1.45 }, // Auckland–Tokyo
    'AKL-LAX': { frequency:  4, priceMultiplier: 1.48 }, // Auckland–LA
    'AKL-LHR': { frequency:  3, priceMultiplier: 1.55 }, // Auckland–London
  },
  capediamonds: {
    'CPT-JNB': { frequency:  7, priceMultiplier: 1.30 }, // Cape Town–Johannesburg
    'CPT-LHR': { frequency:  4, priceMultiplier: 1.48 }, // Cape Town–London
    'CPT-DXB': { frequency:  5, priceMultiplier: 1.42 }, // Cape Town–Dubai
    'CDG-CPT': { frequency:  3, priceMultiplier: 1.45 }, // Cape Town–Paris
    'CPT-SIN': { frequency:  3, priceMultiplier: 1.48 }, // Cape Town–Singapore
    'AMS-CPT': { frequency:  3, priceMultiplier: 1.45 }, // Cape Town–Amsterdam
  },
};

// ─── Competitor fleets ───────────────────────────────────────────────────────
//
// Competitors own real aircraft. Each route is flown by a concrete aircraft TYPE
// (range-constrained, sized to the carrier's tier) operated by a number of tails
// derived from the route's distance and weekly frequency. The fleet array is the
// inventory you can inspect before buying the carrier and inherit when you do.

/** Seat size a carrier of each tier prefers when choosing aircraft for a route. */
export const TIER_SEAT_TARGET = { budget: 160, legacy: 250, premium: 330 };

/** Approx one-way block time (hours): ~820 km/h cruise + 0.5h taxi/turn. */
function blockTimeOneWay(distKm) { return distKm / 820 + 0.5; }
/** A rival's sector block time with its tier's turn: budget carriers run quick
 *  turns (models/turnTimes.js rivalTurnScale). Exactly blockTimeOneWay otherwise. */
function rivalBlockTimeOneWay(tier) {
  const scale = rivalTurnScale(tier);
  return scale === 1 ? blockTimeOneWay : (distKm) => distKm / 820 + 0.5 * scale;
}

/**
 * Pick the aircraft type a `tier` carrier would fly on a route of `distKm`.
 * Only types with enough range qualify; among those we take the one whose seat
 * count is closest to the tier's preferred size. Returns null if nothing fits
 * (the route is then simply not served — the range constraint in action).
 */
export function pickCompetitorAircraftType(distKm, tier) {
  const target  = TIER_SEAT_TARGET[tier] ?? 200;
  // AI carriers shop the same market as the player: a line 30+ years out of
  // production has no airworthy frames left to buy (aircraft.js
  // AIRFRAME_MARKET_LIFETIME_YEARS). Classic worlds evaluate at 2026 — without
  // this, adding the propliner-era catalogue (era worlds phase 4) had modern
  // AI airlines founding on DC-6Bs. Deliberate behaviour change; the golden
  // master was re-baselined with it.
  // Era worlds: only types in service and still on the market this calendar
  // year (a 1950 rival flies DC-6Bs, not A350s).
  const eraYear = getEraCalendarYear();
  const capable = AIRCRAFT_TYPES.filter(t => !t.aiSkip && (t.range ?? 0) >= distKm
    && (eraYear != null ? aircraftOrderable(t, eraYear) : aircraftAvailability(t, 2026) !== 'expired'));
  if (capable.length === 0) return null;

  // Score each capable aircraft: seat misfit vs the tier's preferred size, plus a
  // mild penalty for range far in excess of the mission. This favours a properly
  // sized airframe for the stage length — a widebody on transatlantic routes, a
  // narrowbody on short hops — instead of an ultra-long-range jet flown short or a
  // marginal small jet stretched across an ocean.
  const need = distKm * 1.25;   // reserve allowance
  // The choice of type is unchanged by the payload-range model: it is sized on the
  // airframe. What the route then flies is maxSeatsForRange (every seat on short
  // haul, fewer near the type's range) — stored on the route by the caller.
  const score = (t) =>
    Math.abs((t.seats ?? 0) - target) + Math.max(0, (t.range ?? 0) - need) * 0.005;
  return capable.slice().sort((a, b) => score(a) - score(b))[0];
}

/**
 * The next size up for an AI carrier up-gauging a route it keeps filling: the
 * smallest capable, still-in-production type with at least `minSeats` seats
 * (same range and market-lifetime rules as pickCompetitorAircraftType, and the
 * same mild penalty for range far beyond the mission). Null when nothing bigger
 * exists — a carrier already on the largest frame simply stops growing.
 *
 * `prefer(type)` (higher is better) overrides the size-step default: the AI
 * passes its projected route profit, so an ageing gas-guzzler that happens to
 * be the next size up never beats a modern frame that would earn more.
 * `maxSeats` bounds the search — the AI keeps a 400 km shuttle off widebodies.
 */
export function pickLargerCompetitorAircraftType(distKm, minSeats, { prefer = null, maxSeats = Infinity } = {}) {
  // Same era gate as pickCompetitorAircraftType — the up-gauge shops the market
  // of the world's calendar year, not 2026. Without this a 1962 rival that
  // filled a Vanguard stepped straight onto an A321neo (Discord 2026-09-08).
  const eraYear = getEraCalendarYear();
  const capable = AIRCRAFT_TYPES.filter(t => !t.aiSkip && (t.range ?? 0) >= distKm
    && (t.seats ?? 0) >= minSeats && (t.seats ?? 0) <= maxSeats
    // A step up must actually add seats on THIS lane, not just on paper.
    && maxSeatsForRange(t, distKm) >= minSeats
    && (eraYear != null ? aircraftOrderable(t, eraYear) : aircraftAvailability(t, 2026) !== 'expired'));
  if (capable.length === 0) return null;
  const need  = distKm * 1.25;
  const score = prefer
    ? (t) => -prefer(t)
    : (t) => ((t.seats ?? 0) - minSeats) + Math.max(0, (t.range ?? 0) - need) * 0.005;
  return capable.slice().sort((a, b) => score(a) - score(b))[0];
}

/** Tails needed to fly `frequency` weekly departures over `distKm`, assuming ~98 utilisable block-h/tail/wk. */
/** `tier` (optional): the carrier's tier — budget rivals turn faster, so need fewer tails. */
export function tailsForRoute(distKm, frequency, tier = null) {
  const WEEKLY_BLOCK_PER_TAIL = 14 * 7;   // 98h
  const blockPerWeek = rivalBlockTimeOneWay(tier)(distKm) * frequency * 2;  // round trips
  return Math.max(1, Math.ceil(blockPerWeek / WEEKLY_BLOCK_PER_TAIL));
}

let _tailSeq = 0;
function newTailId(airlineId) { return `${airlineId}-t${(++_tailSeq).toString(36)}`; }

/**
 * Build a tail for a competitor route. `aged` true gives a used airframe (start
 * of game); false gives a fresh delivery (mid-game expansion).
 */
export function makeCompetitorTail(airlineId, typeId, routeKey, aged) {
  return {
    id:       newTailId(airlineId),
    typeId,
    routeKey,
    ageWeeks: aged ? 40 + Math.floor(Math.random() * 260) : 0,
  };
}

/**
 * Annotate a carrier's routes with their assigned aircraft type + tail count and
 * build the matching `fleet` inventory. Returns a NEW carrier object.
 */
export function buildCompetitorFleet(airline) {
  const routes = {};
  const fleet  = [];
  for (const [routeKey, cfg] of Object.entries(airline.routes ?? {})) {
    const [a, b] = routeKey.split('-');
    const dist   = routeDistance(a, b);
    const type   = pickCompetitorAircraftType(dist, airline.tier);
    if (!type) { routes[routeKey] = cfg; continue; }   // no in-range type — leave unflown
    const tails  = tailsForRoute(dist, cfg.frequency ?? 7, airline.tier);
    routes[routeKey] = { ...cfg, aircraftType: type.id, seats: maxSeatsForRange(type, dist), tails };
    for (let i = 0; i < tails; i++) fleet.push(makeCompetitorTail(airline.id, type.id, routeKey, true));
  }
  return { ...airline, routes, fleet };
}

/**
 * Retire anachronistic AI metal (Discord 2026-09-08, wj: A321neos in 1962).
 *
 * The up-gauge picker used to shop the 2026 market in era worlds, so rivals in
 * saved games are already flying types that had not been designed yet. Gating
 * the picker stops it happening again; this heals the worlds it already
 * happened to, on load and on every tick. A route whose type is not yet in
 * service (or whose certificate has been pulled) is re-equipped with the era
 * pick for its distance and tier, capped at the seat count it was flying so a
 * heal never up-gauges by the back door; its tails are re-typed in place,
 * keeping their ages. Types that are merely OLD are left alone — a 1962
 * carrier flying a 1950 DC-6B is the point.
 *
 * Classic worlds (calYear null) are a no-op and return the same array.
 */
export function healAnachronisticCompetitorFleets(competitors, calYear) {
  if (calYear == null || !Array.isArray(competitors)) return competitors;
  const legal = (typeId) => {
    const t = getAircraftType(typeId);
    return t == null || ((t.eis ?? 0) <= calYear && (t.withdrawnYear == null || calYear < t.withdrawnYear));
  };
  let touched = false;
  const healed = competitors.map(c => {
    const bad = Object.entries(c.routes ?? {})
      .filter(([, cfg]) => cfg?.aircraftType && !legal(cfg.aircraftType));
    if (bad.length === 0) return c;
    touched = true;
    const routes  = { ...(c.routes ?? {}) };
    const swapped = new Map();   // routeKey → replacement typeId
    // Deliberately NOT pickCompetitorAircraftType: that reads the module-global
    // era year, and the heal must work off the year it was handed (loads,
    // tests, and any caller outside a reducer tick).
    const target = TIER_SEAT_TARGET[c.tier] ?? 200;
    for (const [routeKey, cfg] of bad) {
      const [a, b]  = routeKey.split('-');
      const dist    = routeDistance(a, b);
      // Never let the heal hand out MORE seats than the illegal frame carried:
      // this is a downgrade to period metal, not a free up-gauge.
      const wasSeats = cfg.seats ?? getAircraftType(cfg.aircraftType)?.seats ?? Infinity;
      const type = AIRCRAFT_TYPES
        .filter(t => !t.aiSkip && (t.range ?? 0) >= dist && maxSeatsForRange(t, dist) <= wasSeats && aircraftOrderable(t, calYear))
        .sort((x, y) => Math.abs(maxSeatsForRange(x, dist) - target) - Math.abs(maxSeatsForRange(y, dist) - target))[0];
      if (!type) { delete routes[routeKey]; continue; }   // nothing of the era can fly it — drop the route
      routes[routeKey] = { ...cfg, aircraftType: type.id, seats: maxSeatsForRange(type, dist), tails: tailsForRoute(dist, cfg.frequency ?? 7, c.tier) };
      swapped.set(routeKey, type.id);
    }
    const fleet = (c.fleet ?? [])
      .filter(tail => routes[tail.routeKey] != null || tail.routeKey == null)
      .map(tail => swapped.has(tail.routeKey) ? { ...tail, typeId: swapped.get(tail.routeKey) } : tail);
    return { ...c, routes, fleet };
  });
  return touched ? healed : competitors;
}

// ─── Procedural starter networks ─────────────────────────────────────────────

/** Per-tier default price multiplier (jittered per route in generateStarterRoutes). */
export const TIER_PRICE_MULT = { budget: 0.76, legacy: 1.04, premium: 1.45 };

/** Starting network size by tier for procedurally generated carriers. */
const TIER_STARTER_ROUTES = { budget: 7, legacy: 6, premium: 5 };

let _bigAirportCache = null;
/** Mega + major airports — the candidate destination pool for AI route planning. */
export function bigAirports() {
  if (!_bigAirportCache) {
    _bigAirportCache = AIRPORTS.filter(a => a.tier === 'mega' || a.tier === 'major');
  }
  return _bigAirportCache;
}

/**
 * Generate a plausible starting network for a carrier with no scripted routes:
 * the top-demand city pairs from its home hub that its tier's aircraft can fly,
 * with distance-appropriate frequency and tier pricing. Short/medium routes are
 * mildly preferred so young networks look regional-first, like real carriers.
 *
 * @param {CompetitorAirline} airline
 * @param {number} [count]  routes to open (defaults by tier)
 * @returns {object} routes map { routeKey: { frequency, priceMultiplier } }
 */
export function generateStarterRoutes(airline, count) {
  const n   = count ?? TIER_STARTER_ROUTES[airline.tier] ?? 6;
  const hub = airline.homeHub;
  const priceBase = TIER_PRICE_MULT[airline.tier] ?? 1.0;

  const scored = [];
  for (const ap of bigAirports()) {
    if (ap.code === hub) continue;
    const dist = routeDistance(hub, ap.code);
    if (!dist || dist < 300) continue;
    if (!pickCompetitorAircraftType(dist, airline.tier)) continue;   // out of range
    const demand = baseCityPairDemand(hub, ap.code);
    if (!demand) continue;
    // Prefer dense pairs; mild haircut for very long stage lengths.
    scored.push({ code: ap.code, dist, demand, score: demand / (1 + dist / 9000) });
  }
  scored.sort((a, b) => b.score - a.score);

  // Sample from the top of the list with light randomness so two carriers
  // sharing a hub don't build identical networks.
  const pool = scored.slice(0, Math.max(n * 2, 12));
  for (let i = pool.length - 1; i > 0; i--) {
    if (Math.random() < 0.35) {
      const j = Math.floor(Math.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
  }

  const routes = {};
  for (const cand of pool.slice(0, n)) {
    const key   = [hub, cand.code].sort().join('-');
    const seats = TIER_SEAT_TARGET[airline.tier] ?? 200;
    const freq  = Math.max(3, Math.min(21, Math.round(cand.demand / (seats * 0.75))));
    const priceMultiplier = +(priceBase * (0.97 + Math.random() * 0.06)).toFixed(3);
    routes[key] = { frequency: freq, priceMultiplier };
  }
  return routes;
}

/**
 * Populate each competitor's `routes` map with their starting network, then
 * build their owned fleet. Mutates routes in place and attaches `fleet`.
 * Carriers without a scripted default network get a procedural one.
 *
 * @param {CompetitorAirline[]} [competitors]  defaults to COMPETITOR_AIRLINES
 * @returns {CompetitorAirline[]}  carriers with routes + fleet populated
 */
export function initializeCompetitorRoutes(competitors = COMPETITOR_AIRLINES) {
  return competitors.map(airline => {
    const defaults = COMPETITOR_DEFAULT_ROUTES[airline.id] ?? generateStarterRoutes(airline);
    Object.assign(airline.routes, defaults);
    return buildCompetitorFleet(airline);
  });
}

/**
 * Scheduled route expansions for AI competitors.
 *
 * weeksAfterStart: total game-weeks elapsed when the expansion fires
 *   (week 1 = first week of game; fires as that week completes).
 * Re-using an existing routeKey upgrades frequency/price on that route.
 *
 * Growth philosophy per carrier:
 *   globalair — deepens European frequency early, then adds long-haul spokes year 1–2
 *   zoomjet   — saturates Chicago–East corridor fast, then spreads West and into Canada
 *   apexair   — methodically adds one premium Asia-Pacific spoke per quarter
 */
export const COMPETITOR_EXPANSION_SCHEDULE = [
  // ── Global Air (LHR, legacy) ──────────────────────────────────────────────
  { airlineId: 'globalair', weeksAfterStart:  8, routeKey: 'CDG-LHR', frequency: 21, priceMultiplier: 1.05 }, // Paris → 3×/day
  { airlineId: 'globalair', weeksAfterStart: 13, routeKey: 'LHR-MAD', frequency:  7, priceMultiplier: 1.04 }, // London–Madrid launch
  { airlineId: 'globalair', weeksAfterStart: 26, routeKey: 'JFK-LHR', frequency: 10, priceMultiplier: 1.08 }, // Transatlantic frequency boost
  { airlineId: 'globalair', weeksAfterStart: 26, routeKey: 'LHR-NRT', frequency:  5, priceMultiplier: 1.08 }, // London–Tokyo launch
  { airlineId: 'globalair', weeksAfterStart: 39, routeKey: 'GRU-LHR', frequency:  4, priceMultiplier: 1.06 }, // London–São Paulo launch
  { airlineId: 'globalair', weeksAfterStart: 52, routeKey: 'ICN-LHR', frequency:  5, priceMultiplier: 1.07 }, // London–Seoul launch
  { airlineId: 'globalair', weeksAfterStart: 78, routeKey: 'LHR-SYD', frequency:  3, priceMultiplier: 1.09 }, // London–Sydney launch

  // ── ZoomJet (ORD, budget) ─────────────────────────────────────────────────
  { airlineId: 'zoomjet',   weeksAfterStart:  8, routeKey: 'JFK-ORD',  frequency: 28, priceMultiplier: 0.80 }, // NY shuttle → 4×/day
  { airlineId: 'zoomjet',   weeksAfterStart: 13, routeKey: 'BOS-ORD',  frequency:  7, priceMultiplier: 0.78 }, // Chicago–Boston launch
  { airlineId: 'zoomjet',   weeksAfterStart: 26, routeKey: 'ORD-PHX',  frequency: 14, priceMultiplier: 0.76 }, // Chicago–Phoenix launch
  { airlineId: 'zoomjet',   weeksAfterStart: 39, routeKey: 'ORD-SEA',  frequency: 10, priceMultiplier: 0.77 }, // Chicago–Seattle launch
  { airlineId: 'zoomjet',   weeksAfterStart: 52, routeKey: 'ORD-YYZ',  frequency:  7, priceMultiplier: 0.82 }, // Chicago–Toronto launch
  { airlineId: 'zoomjet',   weeksAfterStart: 78, routeKey: 'ORD-SFO',  frequency: 14, priceMultiplier: 0.79 }, // Chicago–San Francisco launch

  // ── Apex Air (DXB, premium) ───────────────────────────────────────────────
  { airlineId: 'apexair',   weeksAfterStart: 13, routeKey: 'DXB-NRT',  frequency:  5, priceMultiplier: 1.48 }, // Dubai–Tokyo launch
  { airlineId: 'apexair',   weeksAfterStart: 26, routeKey: 'DXB-HKG',  frequency:  7, priceMultiplier: 1.42 }, // Dubai–Hong Kong launch
  { airlineId: 'apexair',   weeksAfterStart: 39, routeKey: 'DXB-ICN',  frequency:  5, priceMultiplier: 1.45 }, // Dubai–Seoul launch
  { airlineId: 'apexair',   weeksAfterStart: 39, routeKey: 'DXB-JFK',  frequency: 10, priceMultiplier: 1.55 }, // NY frequency boost
  { airlineId: 'apexair',   weeksAfterStart: 52, routeKey: 'DXB-SYD',  frequency:  4, priceMultiplier: 1.40 }, // Dubai–Sydney launch
  { airlineId: 'apexair',   weeksAfterStart: 78, routeKey: 'DXB-LAX',  frequency:  5, priceMultiplier: 1.52 }, // Dubai–LA launch

  // ── Continental Express (JFK, legacy) ─────────────────────────────────────
  { airlineId: 'continentalx', weeksAfterStart:  8, routeKey: 'JFK-ORD',  frequency: 21, priceMultiplier: 1.05 }, // NY–Chicago freq boost
  { airlineId: 'continentalx', weeksAfterStart: 13, routeKey: 'JFK-DFW',  frequency:  7, priceMultiplier: 1.05 }, // NY–Dallas launch
  { airlineId: 'continentalx', weeksAfterStart: 26, routeKey: 'JFK-YYZ',  frequency:  7, priceMultiplier: 1.04 }, // NY–Toronto launch
  { airlineId: 'continentalx', weeksAfterStart: 39, routeKey: 'JFK-NRT',  frequency:  5, priceMultiplier: 1.08 }, // NY–Tokyo launch
  { airlineId: 'continentalx', weeksAfterStart: 52, routeKey: 'JFK-GRU',  frequency:  4, priceMultiplier: 1.07 }, // NY–São Paulo launch

  // ── Eagle Wings (ATL, legacy) ─────────────────────────────────────────────
  { airlineId: 'eaglewings', weeksAfterStart: 10, routeKey: 'ATL-MIA',  frequency: 21, priceMultiplier: 1.03 }, // Atlanta–Miami freq boost
  { airlineId: 'eaglewings', weeksAfterStart: 18, routeKey: 'ATL-DEN',  frequency:  7, priceMultiplier: 1.04 }, // Atlanta–Denver launch
  { airlineId: 'eaglewings', weeksAfterStart: 30, routeKey: 'ATL-SFO',  frequency:  7, priceMultiplier: 1.05 }, // Atlanta–SF launch
  { airlineId: 'eaglewings', weeksAfterStart: 44, routeKey: 'ATL-LHR',  frequency:  4, priceMultiplier: 1.07 }, // Atlanta–London launch
  { airlineId: 'eaglewings', weeksAfterStart: 60, routeKey: 'ATL-MEX',  frequency:  5, priceMultiplier: 1.05 }, // Atlanta–Mexico City launch

  // ── Pacific Rim (NRT, legacy) ─────────────────────────────────────────────
  { airlineId: 'pacificrim', weeksAfterStart:  8, routeKey: 'ICN-NRT',  frequency: 21, priceMultiplier: 1.04 }, // Seoul–Tokyo freq boost
  { airlineId: 'pacificrim', weeksAfterStart: 20, routeKey: 'NRT-PVG',  frequency:  7, priceMultiplier: 1.05 }, // Tokyo–Shanghai launch
  { airlineId: 'pacificrim', weeksAfterStart: 35, routeKey: 'NRT-SYD',  frequency:  5, priceMultiplier: 1.08 }, // Tokyo–Sydney launch
  { airlineId: 'pacificrim', weeksAfterStart: 52, routeKey: 'LAX-NRT',  frequency: 10, priceMultiplier: 1.08 }, // Transpacific freq boost
  { airlineId: 'pacificrim', weeksAfterStart: 70, routeKey: 'NRT-LHR',  frequency:  4, priceMultiplier: 1.09 }, // Tokyo–London launch

  // ── Euro Connect (CDG, legacy) ────────────────────────────────────────────
  { airlineId: 'euroconnect', weeksAfterStart:  8, routeKey: 'CDG-FRA',  frequency: 21, priceMultiplier: 1.03 }, // Paris–Frankfurt freq boost
  { airlineId: 'euroconnect', weeksAfterStart: 16, routeKey: 'CDG-FCO',  frequency:  7, priceMultiplier: 1.03 }, // Paris–Rome launch
  { airlineId: 'euroconnect', weeksAfterStart: 26, routeKey: 'CDG-GRU',  frequency:  4, priceMultiplier: 1.07 }, // Paris–São Paulo launch
  { airlineId: 'euroconnect', weeksAfterStart: 39, routeKey: 'CDG-HKG',  frequency:  5, priceMultiplier: 1.08 }, // Paris–Hong Kong launch
  { airlineId: 'euroconnect', weeksAfterStart: 65, routeKey: 'CDG-LAX',  frequency:  4, priceMultiplier: 1.08 }, // Paris–LA launch

  // ── Southern Cross (SYD, legacy) ──────────────────────────────────────────
  { airlineId: 'southerncross', weeksAfterStart: 12, routeKey: 'BNE-SYD',  frequency: 28, priceMultiplier: 1.02 }, // Brisbane–Sydney freq boost
  { airlineId: 'southerncross', weeksAfterStart: 24, routeKey: 'MEL-NRT',  frequency:  5, priceMultiplier: 1.08 }, // Melbourne–Tokyo launch
  { airlineId: 'southerncross', weeksAfterStart: 44, routeKey: 'SYD-LHR',  frequency:  4, priceMultiplier: 1.09 }, // Sydney–London launch
  { airlineId: 'southerncross', weeksAfterStart: 65, routeKey: 'SYD-JFK',  frequency:  3, priceMultiplier: 1.10 }, // Sydney–New York ultra-long

  // ── Ibero Air (MAD, legacy) ───────────────────────────────────────────────
  { airlineId: 'iberoair', weeksAfterStart:  9, routeKey: 'BCN-MAD',  frequency: 35, priceMultiplier: 1.02 }, // Madrid–Barcelona freq boost
  { airlineId: 'iberoair', weeksAfterStart: 20, routeKey: 'MAD-CDG',  frequency: 14, priceMultiplier: 1.03 }, // Madrid–Paris freq boost
  { airlineId: 'iberoair', weeksAfterStart: 36, routeKey: 'MAD-BOG',  frequency:  5, priceMultiplier: 1.06 }, // Madrid–Bogotá launch
  { airlineId: 'iberoair', weeksAfterStart: 56, routeKey: 'MAD-NRT',  frequency:  3, priceMultiplier: 1.08 }, // Madrid–Tokyo launch

  // ── Rhine Air (FRA, legacy) ───────────────────────────────────────────────
  { airlineId: 'rhineair', weeksAfterStart:  8, routeKey: 'FRA-LHR',  frequency: 14, priceMultiplier: 1.04 }, // Frankfurt–London freq boost
  { airlineId: 'rhineair', weeksAfterStart: 18, routeKey: 'FRA-MAD',  frequency:  7, priceMultiplier: 1.04 }, // Frankfurt–Madrid launch
  { airlineId: 'rhineair', weeksAfterStart: 30, routeKey: 'FRA-DXB',  frequency:  7, priceMultiplier: 1.06 }, // Frankfurt–Dubai launch
  { airlineId: 'rhineair', weeksAfterStart: 52, routeKey: 'FRA-GRU',  frequency:  4, priceMultiplier: 1.07 }, // Frankfurt–São Paulo launch
  { airlineId: 'rhineair', weeksAfterStart: 70, routeKey: 'FRA-LAX',  frequency:  5, priceMultiplier: 1.08 }, // Frankfurt–LA launch

  // ── FastFly (LAX, budget) ─────────────────────────────────────────────────
  { airlineId: 'fastfly', weeksAfterStart:  6, routeKey: 'LAX-SFO',  frequency: 28, priceMultiplier: 0.73 }, // LA–SF freq boost
  { airlineId: 'fastfly', weeksAfterStart: 13, routeKey: 'LAX-MSP',  frequency:  7, priceMultiplier: 0.77 }, // LA–Minneapolis launch
  { airlineId: 'fastfly', weeksAfterStart: 26, routeKey: 'ATL-LAX',  frequency: 10, priceMultiplier: 0.79 }, // LA–Atlanta launch
  { airlineId: 'fastfly', weeksAfterStart: 45, routeKey: 'LAX-YVR',  frequency:  7, priceMultiplier: 0.80 }, // LA–Vancouver launch
  { airlineId: 'fastfly', weeksAfterStart: 65, routeKey: 'LAX-MEX',  frequency:  7, priceMultiplier: 0.82 }, // LA–Mexico City launch

  // ── NoFrills (AMS, budget) ────────────────────────────────────────────────
  { airlineId: 'nofrills', weeksAfterStart:  6, routeKey: 'AMS-BCN',  frequency: 21, priceMultiplier: 0.76 }, // Amsterdam–Barcelona freq boost
  { airlineId: 'nofrills', weeksAfterStart: 13, routeKey: 'AMS-WAW',  frequency:  7, priceMultiplier: 0.73 }, // Amsterdam–Warsaw launch
  { airlineId: 'nofrills', weeksAfterStart: 24, routeKey: 'AMS-VIE',  frequency:  7, priceMultiplier: 0.74 }, // Amsterdam–Vienna launch
  { airlineId: 'nofrills', weeksAfterStart: 39, routeKey: 'AMS-LIS',  frequency:  7, priceMultiplier: 0.73 }, // Amsterdam–Lisbon launch
  { airlineId: 'nofrills', weeksAfterStart: 60, routeKey: 'AMS-CMN',  frequency:  5, priceMultiplier: 0.74 }, // Amsterdam–Casablanca launch

  // ── Sunroute (MIA, budget) ────────────────────────────────────────────────
  { airlineId: 'sunroute', weeksAfterStart:  8, routeKey: 'JFK-MIA',  frequency: 21, priceMultiplier: 0.78 }, // Miami–NY freq boost
  { airlineId: 'sunroute', weeksAfterStart: 18, routeKey: 'MIA-PTY',  frequency:  7, priceMultiplier: 0.80 }, // Miami–Panama launch
  { airlineId: 'sunroute', weeksAfterStart: 35, routeKey: 'MIA-SCL',  frequency:  5, priceMultiplier: 0.82 }, // Miami–Santiago launch
  { airlineId: 'sunroute', weeksAfterStart: 52, routeKey: 'MIA-MEX',  frequency:  7, priceMultiplier: 0.80 }, // Miami–Mexico City launch

  // ── Asia Express (BKK, budget) ────────────────────────────────────────────
  { airlineId: 'asiaexpress', weeksAfterStart:  6, routeKey: 'BKK-SIN',  frequency: 21, priceMultiplier: 0.73 }, // Bangkok–Singapore freq boost
  { airlineId: 'asiaexpress', weeksAfterStart: 13, routeKey: 'BKK-NRT',  frequency:  7, priceMultiplier: 0.77 }, // Bangkok–Tokyo launch
  { airlineId: 'asiaexpress', weeksAfterStart: 26, routeKey: 'BKK-PEK',  frequency:  7, priceMultiplier: 0.75 }, // Bangkok–Beijing launch
  { airlineId: 'asiaexpress', weeksAfterStart: 44, routeKey: 'BKK-SYD',  frequency:  5, priceMultiplier: 0.79 }, // Bangkok–Sydney launch
  { airlineId: 'asiaexpress', weeksAfterStart: 65, routeKey: 'BKK-DXB',  frequency:  7, priceMultiplier: 0.80 }, // Bangkok–Dubai launch

  // ── Viva Sud (BOG, budget) ────────────────────────────────────────────────
  { airlineId: 'vivasud', weeksAfterStart: 10, routeKey: 'BOG-GRU',  frequency: 10, priceMultiplier: 0.80 }, // Bogotá–São Paulo freq boost
  { airlineId: 'vivasud', weeksAfterStart: 22, routeKey: 'BOG-CUN',  frequency:  7, priceMultiplier: 0.76 }, // Bogotá–Cancún launch
  { airlineId: 'vivasud', weeksAfterStart: 40, routeKey: 'BOG-GDL',  frequency:  7, priceMultiplier: 0.77 }, // Bogotá–Guadalajara launch
  { airlineId: 'vivasud', weeksAfterStart: 60, routeKey: 'BOG-JFK',  frequency:  5, priceMultiplier: 0.82 }, // Bogotá–New York launch

  // ── Gulf Pearl (DOH, premium) ─────────────────────────────────────────────
  { airlineId: 'gulfpearl', weeksAfterStart: 10, routeKey: 'DOH-LHR',  frequency: 10, priceMultiplier: 1.45 }, // Doha–London freq boost
  { airlineId: 'gulfpearl', weeksAfterStart: 20, routeKey: 'DOH-HKG',  frequency:  7, priceMultiplier: 1.42 }, // Doha–Hong Kong launch
  { airlineId: 'gulfpearl', weeksAfterStart: 35, routeKey: 'DOH-ICN',  frequency:  5, priceMultiplier: 1.45 }, // Doha–Seoul launch
  { airlineId: 'gulfpearl', weeksAfterStart: 52, routeKey: 'DOH-SYD',  frequency:  4, priceMultiplier: 1.40 }, // Doha–Sydney launch
  { airlineId: 'gulfpearl', weeksAfterStart: 70, routeKey: 'DOH-LAX',  frequency:  5, priceMultiplier: 1.52 }, // Doha–LA launch

  // ── Silk Route (SIN, premium) ─────────────────────────────────────────────
  { airlineId: 'silkroute', weeksAfterStart:  8, routeKey: 'NRT-SIN',  frequency: 10, priceMultiplier: 1.45 }, // Singapore–Tokyo freq boost
  { airlineId: 'silkroute', weeksAfterStart: 18, routeKey: 'ICN-SIN',  frequency:  7, priceMultiplier: 1.42 }, // Singapore–Seoul launch
  { airlineId: 'silkroute', weeksAfterStart: 35, routeKey: 'SIN-YYZ',  frequency:  3, priceMultiplier: 1.52 }, // Singapore–Toronto launch
  { airlineId: 'silkroute', weeksAfterStart: 56, routeKey: 'JFK-SIN',  frequency:  5, priceMultiplier: 1.55 }, // Singapore–NY launch

  // ── Orient Prestige (HKG, premium) ───────────────────────────────────────
  { airlineId: 'orientprestige', weeksAfterStart: 10, routeKey: 'HKG-SIN',  frequency: 10, priceMultiplier: 1.40 }, // HK–Singapore freq boost
  { airlineId: 'orientprestige', weeksAfterStart: 22, routeKey: 'HKG-ICN',  frequency:  7, priceMultiplier: 1.40 }, // HK–Seoul launch
  { airlineId: 'orientprestige', weeksAfterStart: 39, routeKey: 'HKG-FRA',  frequency:  5, priceMultiplier: 1.48 }, // HK–Frankfurt launch
  { airlineId: 'orientprestige', weeksAfterStart: 60, routeKey: 'HKG-SYD',  frequency:  7, priceMultiplier: 1.42 }, // HK–Sydney freq boost

  // ── Nordic Elite (ARN, premium) ───────────────────────────────────────────
  { airlineId: 'nordicelite', weeksAfterStart: 12, routeKey: 'ARN-LHR',  frequency: 10, priceMultiplier: 1.35 }, // Stockholm–London freq boost
  { airlineId: 'nordicelite', weeksAfterStart: 24, routeKey: 'ARN-SIN',  frequency:  4, priceMultiplier: 1.50 }, // Stockholm–Singapore launch
  { airlineId: 'nordicelite', weeksAfterStart: 44, routeKey: 'ARN-HKG',  frequency:  4, priceMultiplier: 1.48 }, // Stockholm–HK launch
  { airlineId: 'nordicelite', weeksAfterStart: 65, routeKey: 'ARN-ICN',  frequency:  4, priceMultiplier: 1.48 }, // Stockholm–Seoul launch

  // ── Pampa Premium (GRU, premium) ──────────────────────────────────────────
  { airlineId: 'pampapremium', weeksAfterStart: 10, routeKey: 'EZE-GRU',  frequency: 21, priceMultiplier: 1.30 }, // São Paulo–Buenos Aires freq boost
  { airlineId: 'pampapremium', weeksAfterStart: 24, routeKey: 'GRU-LIM',  frequency:  5, priceMultiplier: 1.35 }, // São Paulo–Lima launch
  { airlineId: 'pampapremium', weeksAfterStart: 40, routeKey: 'GRU-NRT',  frequency:  3, priceMultiplier: 1.50 }, // São Paulo–Tokyo launch
  { airlineId: 'pampapremium', weeksAfterStart: 60, routeKey: 'GRU-DXB',  frequency:  4, priceMultiplier: 1.48 }, // São Paulo–Dubai launch

  // ── TransAfrica (NBO, legacy) ─────────────────────────────────────────────
  { airlineId: 'transafrica', weeksAfterStart: 12, routeKey: 'JNB-NBO',  frequency: 10, priceMultiplier: 1.02 },
  { airlineId: 'transafrica', weeksAfterStart: 24, routeKey: 'CAI-NBO',  frequency:  5, priceMultiplier: 1.04 },
  { airlineId: 'transafrica', weeksAfterStart: 40, routeKey: 'LHR-NBO',  frequency:  7, priceMultiplier: 1.07 },
  { airlineId: 'transafrica', weeksAfterStart: 65, routeKey: 'NBO-SIN',  frequency:  4, priceMultiplier: 1.06 },

  // ── India Star (BOM, legacy) ──────────────────────────────────────────────
  { airlineId: 'indiastar', weeksAfterStart:  8, routeKey: 'BOM-DEL',  frequency: 28, priceMultiplier: 1.02 },
  { airlineId: 'indiastar', weeksAfterStart: 20, routeKey: 'BOM-DXB',  frequency: 21, priceMultiplier: 1.04 },
  { airlineId: 'indiastar', weeksAfterStart: 36, routeKey: 'BOM-SIN',  frequency: 10, priceMultiplier: 1.05 },
  { airlineId: 'indiastar', weeksAfterStart: 52, routeKey: 'BOM-LHR',  frequency: 10, priceMultiplier: 1.07 },
  { airlineId: 'indiastar', weeksAfterStart: 72, routeKey: 'BOM-JFK',  frequency:  5, priceMultiplier: 1.08 },

  // ── Canadian Pride (YYZ, legacy) ──────────────────────────────────────────
  { airlineId: 'canadianpride', weeksAfterStart:  8, routeKey: 'JFK-YYZ',  frequency: 21, priceMultiplier: 1.04 },
  { airlineId: 'canadianpride', weeksAfterStart: 20, routeKey: 'LAX-YYZ',  frequency: 10, priceMultiplier: 1.05 },
  { airlineId: 'canadianpride', weeksAfterStart: 36, routeKey: 'LHR-YYZ',  frequency: 10, priceMultiplier: 1.06 },
  { airlineId: 'canadianpride', weeksAfterStart: 56, routeKey: 'CDG-YYZ',  frequency:  5, priceMultiplier: 1.06 },
  { airlineId: 'canadianpride', weeksAfterStart: 78, routeKey: 'NRT-YYZ',  frequency:  4, priceMultiplier: 1.07 },

  // ── Bosphorus Air (IST, legacy) ───────────────────────────────────────────
  { airlineId: 'bosphorusair', weeksAfterStart: 10, routeKey: 'IST-LHR',  frequency: 14, priceMultiplier: 1.04 },
  { airlineId: 'bosphorusair', weeksAfterStart: 22, routeKey: 'IST-JFK',  frequency:  7, priceMultiplier: 1.07 },
  { airlineId: 'bosphorusair', weeksAfterStart: 38, routeKey: 'BKK-IST',  frequency:  7, priceMultiplier: 1.06 },
  { airlineId: 'bosphorusair', weeksAfterStart: 60, routeKey: 'DEL-IST',  frequency:  5, priceMultiplier: 1.06 },

  // ── Dragon East (PVG, legacy) ─────────────────────────────────────────────
  { airlineId: 'dragoneast', weeksAfterStart:  8, routeKey: 'HKG-PVG',  frequency: 21, priceMultiplier: 1.04 },
  { airlineId: 'dragoneast', weeksAfterStart: 18, routeKey: 'NRT-PVG',  frequency: 18, priceMultiplier: 1.05 },
  { airlineId: 'dragoneast', weeksAfterStart: 32, routeKey: 'LHR-PVG',  frequency:  7, priceMultiplier: 1.08 },
  { airlineId: 'dragoneast', weeksAfterStart: 52, routeKey: 'LAX-PVG',  frequency:  7, priceMultiplier: 1.08 },
  { airlineId: 'dragoneast', weeksAfterStart: 70, routeKey: 'JFK-PVG',  frequency:  5, priceMultiplier: 1.09 },

  // ── Aztec Air (MEX, legacy) ───────────────────────────────────────────────
  { airlineId: 'aztecair', weeksAfterStart:  8, routeKey: 'LAX-MEX',  frequency: 21, priceMultiplier: 1.04 },
  { airlineId: 'aztecair', weeksAfterStart: 20, routeKey: 'JFK-MEX',  frequency: 14, priceMultiplier: 1.05 },
  { airlineId: 'aztecair', weeksAfterStart: 36, routeKey: 'MAD-MEX',  frequency:  7, priceMultiplier: 1.06 },
  { airlineId: 'aztecair', weeksAfterStart: 56, routeKey: 'BOG-MEX',  frequency:  7, priceMultiplier: 1.05 },

  // ── Norseman Airlines (CPH, legacy) ──────────────────────────────────────
  { airlineId: 'norseman', weeksAfterStart: 10, routeKey: 'ARN-CPH',  frequency: 14, priceMultiplier: 1.02 },
  { airlineId: 'norseman', weeksAfterStart: 24, routeKey: 'CPH-JFK',  frequency:  7, priceMultiplier: 1.07 },
  { airlineId: 'norseman', weeksAfterStart: 42, routeKey: 'CPH-DXB',  frequency:  7, priceMultiplier: 1.06 },
  { airlineId: 'norseman', weeksAfterStart: 65, routeKey: 'CPH-NRT',  frequency:  4, priceMultiplier: 1.08 },

  // ── Roma Air (FCO, legacy) ────────────────────────────────────────────────
  { airlineId: 'romaair', weeksAfterStart: 10, routeKey: 'CDG-FCO',  frequency: 14, priceMultiplier: 1.03 },
  { airlineId: 'romaair', weeksAfterStart: 22, routeKey: 'FCO-JFK',  frequency:  7, priceMultiplier: 1.07 },
  { airlineId: 'romaair', weeksAfterStart: 38, routeKey: 'DXB-FCO',  frequency:  7, priceMultiplier: 1.06 },
  { airlineId: 'romaair', weeksAfterStart: 60, routeKey: 'FCO-NRT',  frequency:  4, priceMultiplier: 1.08 },

  // ── Savannah Air (JNB, legacy) ────────────────────────────────────────────
  { airlineId: 'savannahair', weeksAfterStart: 12, routeKey: 'DXB-JNB',  frequency: 10, priceMultiplier: 1.05 },
  { airlineId: 'savannahair', weeksAfterStart: 26, routeKey: 'JNB-SIN',  frequency:  5, priceMultiplier: 1.07 },
  { airlineId: 'savannahair', weeksAfterStart: 44, routeKey: 'GRU-JNB',  frequency:  4, priceMultiplier: 1.06 },
  { airlineId: 'savannahair', weeksAfterStart: 65, routeKey: 'JNB-NRT',  frequency:  3, priceMultiplier: 1.08 },

  // ── Hellenic Air (ATH, legacy) ────────────────────────────────────────────
  { airlineId: 'hellenicair', weeksAfterStart: 10, routeKey: 'AMS-ATH',  frequency: 14, priceMultiplier: 1.02 },
  { airlineId: 'hellenicair', weeksAfterStart: 24, routeKey: 'ATH-JFK',  frequency:  5, priceMultiplier: 1.07 },
  { airlineId: 'hellenicair', weeksAfterStart: 42, routeKey: 'ATH-DXB',  frequency:  7, priceMultiplier: 1.05 },
  { airlineId: 'hellenicair', weeksAfterStart: 65, routeKey: 'ATH-SIN',  frequency:  4, priceMultiplier: 1.07 },

  // ── Maple Cross Air (YVR, legacy) ─────────────────────────────────────────
  { airlineId: 'maplecross', weeksAfterStart:  8, routeKey: 'LAX-YVR',  frequency: 21, priceMultiplier: 1.04 },
  { airlineId: 'maplecross', weeksAfterStart: 22, routeKey: 'YVR-YYZ',  frequency: 14, priceMultiplier: 1.03 },
  { airlineId: 'maplecross', weeksAfterStart: 40, routeKey: 'LHR-YVR',  frequency:  7, priceMultiplier: 1.06 },
  { airlineId: 'maplecross', weeksAfterStart: 60, routeKey: 'NRT-YVR',  frequency:  7, priceMultiplier: 1.07 },

  // ── Carioca Air (GIG, legacy) ─────────────────────────────────────────────
  { airlineId: 'cariocaair', weeksAfterStart: 10, routeKey: 'GIG-GRU',  frequency: 21, priceMultiplier: 1.02 },
  { airlineId: 'cariocaair', weeksAfterStart: 24, routeKey: 'GIG-MIA',  frequency:  7, priceMultiplier: 1.05 },
  { airlineId: 'cariocaair', weeksAfterStart: 40, routeKey: 'GIG-LHR',  frequency:  5, priceMultiplier: 1.07 },
  { airlineId: 'cariocaair', weeksAfterStart: 60, routeKey: 'GIG-LAX',  frequency:  4, priceMultiplier: 1.08 },

  // ── WingIt (DUB, budget) ──────────────────────────────────────────────────
  { airlineId: 'wingit', weeksAfterStart:  6, routeKey: 'DUB-LHR',  frequency: 28, priceMultiplier: 0.72 },
  { airlineId: 'wingit', weeksAfterStart: 14, routeKey: 'CDG-DUB',  frequency: 14, priceMultiplier: 0.73 },
  { airlineId: 'wingit', weeksAfterStart: 28, routeKey: 'BCN-DUB',  frequency: 14, priceMultiplier: 0.74 },
  { airlineId: 'wingit', weeksAfterStart: 48, routeKey: 'DUB-FCO',  frequency: 10, priceMultiplier: 0.75 },

  // ── FrugalFly (BER, budget) ───────────────────────────────────────────────
  { airlineId: 'frugalfly', weeksAfterStart:  6, routeKey: 'AMS-BER',  frequency: 21, priceMultiplier: 0.72 },
  { airlineId: 'frugalfly', weeksAfterStart: 15, routeKey: 'BER-LHR',  frequency: 14, priceMultiplier: 0.73 },
  { airlineId: 'frugalfly', weeksAfterStart: 30, routeKey: 'BCN-BER',  frequency: 14, priceMultiplier: 0.74 },
  { airlineId: 'frugalfly', weeksAfterStart: 50, routeKey: 'BER-MAD',  frequency:  7, priceMultiplier: 0.74 },

  // ── BargainBird (PHX, budget) ─────────────────────────────────────────────
  { airlineId: 'bargainbird', weeksAfterStart:  6, routeKey: 'LAX-PHX',  frequency: 35, priceMultiplier: 0.74 },
  { airlineId: 'bargainbird', weeksAfterStart: 14, routeKey: 'DEN-PHX',  frequency: 21, priceMultiplier: 0.74 },
  { airlineId: 'bargainbird', weeksAfterStart: 26, routeKey: 'DFW-PHX',  frequency: 14, priceMultiplier: 0.75 },
  { airlineId: 'bargainbird', weeksAfterStart: 44, routeKey: 'PHX-SEA',  frequency: 14, priceMultiplier: 0.76 },
  { airlineId: 'bargainbird', weeksAfterStart: 65, routeKey: 'ORD-PHX',  frequency: 14, priceMultiplier: 0.77 },

  // ── BahtJet (KUL, budget) ─────────────────────────────────────────────────
  { airlineId: 'bahtjet', weeksAfterStart:  6, routeKey: 'KUL-SIN',  frequency: 35, priceMultiplier: 0.72 },
  { airlineId: 'bahtjet', weeksAfterStart: 14, routeKey: 'BKK-KUL',  frequency: 28, priceMultiplier: 0.73 },
  { airlineId: 'bahtjet', weeksAfterStart: 28, routeKey: 'CGK-KUL',  frequency: 21, priceMultiplier: 0.73 },
  { airlineId: 'bahtjet', weeksAfterStart: 48, routeKey: 'HKG-KUL',  frequency: 10, priceMultiplier: 0.75 },
  { airlineId: 'bahtjet', weeksAfterStart: 70, routeKey: 'DEL-KUL',  frequency:  7, priceMultiplier: 0.76 },

  // ── RupeeFly (DEL, budget) ────────────────────────────────────────────────
  { airlineId: 'rupeefly', weeksAfterStart:  6, routeKey: 'BOM-DEL',  frequency: 35, priceMultiplier: 0.72 },
  { airlineId: 'rupeefly', weeksAfterStart: 14, routeKey: 'DEL-DXB',  frequency: 28, priceMultiplier: 0.74 },
  { airlineId: 'rupeefly', weeksAfterStart: 28, routeKey: 'DEL-SIN',  frequency: 14, priceMultiplier: 0.74 },
  { airlineId: 'rupeefly', weeksAfterStart: 48, routeKey: 'BKK-DEL',  frequency:  7, priceMultiplier: 0.75 },
  { airlineId: 'rupeefly', weeksAfterStart: 70, routeKey: 'DEL-LHR',  frequency:  7, priceMultiplier: 0.78 },

  // ── PesoJet (MEX, budget) ─────────────────────────────────────────────────
  { airlineId: 'pesojet', weeksAfterStart:  6, routeKey: 'LAX-MEX',  frequency: 28, priceMultiplier: 0.76 },
  { airlineId: 'pesojet', weeksAfterStart: 14, routeKey: 'JFK-MEX',  frequency: 14, priceMultiplier: 0.79 },
  { airlineId: 'pesojet', weeksAfterStart: 28, routeKey: 'DFW-MEX',  frequency: 14, priceMultiplier: 0.76 },
  { airlineId: 'pesojet', weeksAfterStart: 48, routeKey: 'BOG-MEX',  frequency:  7, priceMultiplier: 0.80 },

  // ── Suncoast Air (MCO, budget) ────────────────────────────────────────────
  { airlineId: 'suncoast', weeksAfterStart:  6, routeKey: 'JFK-MCO',  frequency: 28, priceMultiplier: 0.76 },
  { airlineId: 'suncoast', weeksAfterStart: 14, routeKey: 'MCO-MIA',  frequency: 28, priceMultiplier: 0.74 },
  { airlineId: 'suncoast', weeksAfterStart: 26, routeKey: 'ATL-MCO',  frequency: 21, priceMultiplier: 0.76 },
  { airlineId: 'suncoast', weeksAfterStart: 44, routeKey: 'MCO-ORD',  frequency: 14, priceMultiplier: 0.77 },
  { airlineId: 'suncoast', weeksAfterStart: 65, routeKey: 'LAX-MCO',  frequency:  7, priceMultiplier: 0.79 },

  // ── Pampa Low (EZE, budget) ───────────────────────────────────────────────
  { airlineId: 'pampalow', weeksAfterStart:  6, routeKey: 'EZE-SCL',  frequency: 28, priceMultiplier: 0.73 },
  { airlineId: 'pampalow', weeksAfterStart: 16, routeKey: 'EZE-GRU',  frequency: 21, priceMultiplier: 0.76 },
  { airlineId: 'pampalow', weeksAfterStart: 32, routeKey: 'EZE-LIM',  frequency: 10, priceMultiplier: 0.76 },
  { airlineId: 'pampalow', weeksAfterStart: 52, routeKey: 'EZE-MIA',  frequency:  5, priceMultiplier: 0.81 },

  // ── SaharaFly (CAI, budget) ───────────────────────────────────────────────
  { airlineId: 'saharafly', weeksAfterStart:  8, routeKey: 'CAI-DXB',  frequency: 21, priceMultiplier: 0.74 },
  { airlineId: 'saharafly', weeksAfterStart: 18, routeKey: 'CAI-IST',  frequency: 14, priceMultiplier: 0.73 },
  { airlineId: 'saharafly', weeksAfterStart: 34, routeKey: 'CAI-LHR',  frequency:  7, priceMultiplier: 0.75 },
  { airlineId: 'saharafly', weeksAfterStart: 54, routeKey: 'AMS-CAI',  frequency: 10, priceMultiplier: 0.74 },

  // ── Baltic Jet (RIX, budget) ──────────────────────────────────────────────
  { airlineId: 'balticjet', weeksAfterStart:  8, routeKey: 'AMS-RIX',  frequency: 10, priceMultiplier: 0.72 },
  { airlineId: 'balticjet', weeksAfterStart: 18, routeKey: 'LHR-RIX',  frequency:  7, priceMultiplier: 0.73 },
  { airlineId: 'balticjet', weeksAfterStart: 32, routeKey: 'CDG-RIX',  frequency:  7, priceMultiplier: 0.73 },
  { airlineId: 'balticjet', weeksAfterStart: 50, routeKey: 'FRA-RIX',  frequency:  7, priceMultiplier: 0.73 },

  // ── Tokyo Prestige (NRT, premium) ─────────────────────────────────────────
  { airlineId: 'tokyoprestige', weeksAfterStart: 12, routeKey: 'NRT-SIN',  frequency: 10, priceMultiplier: 1.45 },
  { airlineId: 'tokyoprestige', weeksAfterStart: 26, routeKey: 'JFK-NRT',  frequency:  7, priceMultiplier: 1.52 },
  { airlineId: 'tokyoprestige', weeksAfterStart: 44, routeKey: 'LHR-NRT',  frequency:  7, priceMultiplier: 1.48 },
  { airlineId: 'tokyoprestige', weeksAfterStart: 65, routeKey: 'NRT-SYD',  frequency:  5, priceMultiplier: 1.40 },

  // ── Zürich First (ZRH, premium) ───────────────────────────────────────────
  { airlineId: 'zuerichfirst', weeksAfterStart: 12, routeKey: 'LHR-ZRH',  frequency: 10, priceMultiplier: 1.38 },
  { airlineId: 'zuerichfirst', weeksAfterStart: 26, routeKey: 'JFK-ZRH',  frequency:  7, priceMultiplier: 1.50 },
  { airlineId: 'zuerichfirst', weeksAfterStart: 44, routeKey: 'DXB-ZRH',  frequency:  5, priceMultiplier: 1.42 },
  { airlineId: 'zuerichfirst', weeksAfterStart: 65, routeKey: 'SIN-ZRH',  frequency:  4, priceMultiplier: 1.48 },

  // ── Mumbai Select (BOM, premium) ──────────────────────────────────────────
  { airlineId: 'mumbaiselect', weeksAfterStart: 10, routeKey: 'BOM-DXB',  frequency: 14, priceMultiplier: 1.38 },
  { airlineId: 'mumbaiselect', weeksAfterStart: 24, routeKey: 'BOM-LHR',  frequency:  7, priceMultiplier: 1.45 },
  { airlineId: 'mumbaiselect', weeksAfterStart: 40, routeKey: 'BOM-SIN',  frequency:  7, priceMultiplier: 1.40 },
  { airlineId: 'mumbaiselect', weeksAfterStart: 60, routeKey: 'BOM-JFK',  frequency:  4, priceMultiplier: 1.52 },

  // ── Shanghai Lux (PVG, premium) ───────────────────────────────────────────
  { airlineId: 'shanghailux', weeksAfterStart: 10, routeKey: 'HKG-PVG',  frequency: 10, priceMultiplier: 1.38 },
  { airlineId: 'shanghailux', weeksAfterStart: 24, routeKey: 'LHR-PVG',  frequency:  5, priceMultiplier: 1.50 },
  { airlineId: 'shanghailux', weeksAfterStart: 40, routeKey: 'JFK-PVG',  frequency:  4, priceMultiplier: 1.55 },
  { airlineId: 'shanghailux', weeksAfterStart: 60, routeKey: 'DXB-PVG',  frequency:  5, priceMultiplier: 1.45 },

  // ── Istanbul Prestige (IST, premium) ──────────────────────────────────────
  { airlineId: 'istanbulprestige', weeksAfterStart: 12, routeKey: 'IST-LHR',  frequency: 10, priceMultiplier: 1.38 },
  { airlineId: 'istanbulprestige', weeksAfterStart: 26, routeKey: 'IST-JFK',  frequency:  7, priceMultiplier: 1.48 },
  { airlineId: 'istanbulprestige', weeksAfterStart: 44, routeKey: 'IST-SIN',  frequency:  5, priceMultiplier: 1.45 },
  { airlineId: 'istanbulprestige', weeksAfterStart: 65, routeKey: 'IST-NRT',  frequency:  4, priceMultiplier: 1.48 },

  // ── Patagonia First (SCL, premium) ────────────────────────────────────────
  { airlineId: 'patagoniafirst', weeksAfterStart: 10, routeKey: 'GRU-SCL',  frequency: 10, priceMultiplier: 1.30 },
  { airlineId: 'patagoniafirst', weeksAfterStart: 24, routeKey: 'MIA-SCL',  frequency:  7, priceMultiplier: 1.40 },
  { airlineId: 'patagoniafirst', weeksAfterStart: 42, routeKey: 'MAD-SCL',  frequency:  5, priceMultiplier: 1.42 },
  { airlineId: 'patagoniafirst', weeksAfterStart: 65, routeKey: 'LHR-SCL',  frequency:  4, priceMultiplier: 1.45 },

  // ── Oceania Prestige (AKL, premium) ──────────────────────────────────────
  { airlineId: 'oceaniaprestige', weeksAfterStart: 12, routeKey: 'AKL-SYD',  frequency: 10, priceMultiplier: 1.38 },
  { airlineId: 'oceaniaprestige', weeksAfterStart: 26, routeKey: 'AKL-SIN',  frequency:  7, priceMultiplier: 1.40 },
  { airlineId: 'oceaniaprestige', weeksAfterStart: 44, routeKey: 'AKL-HKG',  frequency:  7, priceMultiplier: 1.42 },
  { airlineId: 'oceaniaprestige', weeksAfterStart: 65, routeKey: 'AKL-LHR',  frequency:  3, priceMultiplier: 1.55 },

  // ── Cape Diamonds (CPT, premium) ──────────────────────────────────────────
  { airlineId: 'capediamonds', weeksAfterStart: 10, routeKey: 'CPT-JNB',  frequency: 10, priceMultiplier: 1.30 },
  { airlineId: 'capediamonds', weeksAfterStart: 24, routeKey: 'CPT-LHR',  frequency:  5, priceMultiplier: 1.48 },
  { airlineId: 'capediamonds', weeksAfterStart: 42, routeKey: 'CPT-DXB',  frequency:  7, priceMultiplier: 1.42 },
  { airlineId: 'capediamonds', weeksAfterStart: 65, routeKey: 'CPT-SIN',  frequency:  4, priceMultiplier: 1.48 },
];

/**
 * Advance competitor networks by one week.
 * Pure function — returns new objects, safe for React state.
 *
 * @param {CompetitorAirline[]} competitors
 * @param {number} weekNumber  total game-weeks elapsed since start (1-based).
 *   Compute as: (year - startYear) * 52 + week
 * @returns {{ competitors: CompetitorAirline[], events: CompetitorEvent[] }}
 *
 * @typedef {{ airlineId: string, routeKey: string, isUpgrade: boolean }} CompetitorEvent
 */
export function tickCompetitorGrowth(competitors, weekNumber) {
  const events = [];
  const updated = competitors.map(airline => {
    const offset = airline._weekOffset ?? 0;
    const mine = COMPETITOR_EXPANSION_SCHEDULE.filter(
      e => e.airlineId === airline.id && e.weeksAfterStart + offset === weekNumber
    );
    if (mine.length === 0) return airline;

    const newRoutes = { ...airline.routes };
    let   newFleet  = [...(airline.fleet ?? [])];
    let   cashDelta = 0;

    for (const entry of mine) {
      const [a, b] = entry.routeKey.split('-');
      const dist   = routeDistance(a, b);
      const type   = pickCompetitorAircraftType(dist, airline.tier);
      if (!type) continue;   // no in-range aircraft → carrier can't open this route

      const isUpgrade = entry.routeKey in newRoutes;
      const tails     = tailsForRoute(dist, entry.frequency, airline.tier);

      // Replace this route's tails with the new requirement (fresh deliveries).
      const keptFleet = isUpgrade ? newFleet.filter(f => f.routeKey !== entry.routeKey) : newFleet;
      const addedTails = [];
      for (let i = 0; i < tails; i++) addedTails.push(makeCompetitorTail(airline.id, type.id, entry.routeKey, false));
      newFleet = [...keptFleet, ...addedTails];

      newRoutes[entry.routeKey] = {
        frequency:       entry.frequency,
        priceMultiplier: entry.priceMultiplier,
        aircraftType:    type.id,
        seats:           maxSeatsForRange(type, dist),
        tails,
      };

      // Capital outlay for fleet growth: a security deposit (~4 weeks lease) per
      // newly delivered tail. Drains cash, so aggressive expanders get cheaper to buy.
      cashDelta -= addedTails.length * (type.weeklyLease ?? 0) * 4;

      events.push({ airlineId: airline.id, routeKey: entry.routeKey, isUpgrade, aircraftType: type.id, tails });
    }

    return { ...airline, routes: newRoutes, fleet: newFleet, cash: (airline.cash ?? 0) + cashDelta };
  });

  return { competitors: updated, events };
}

/**
 * Adjust competitor pricing in response to the player's fares on shared routes.
 * Call once per ADVANCE_WEEK, after tickCompetitorGrowth.
 *
 * Each tier has different aggression and price bounds:
 *   budget  — cuts fast, can't price high (floor 0.65×, ceiling 0.90×)
 *   legacy  — moderate reactions        (floor 0.85×, ceiling 1.20×)
 *   premium — holds positioning firmly  (floor 1.25×, ceiling 1.70×)
 *
 * Pure function — returns new competitor objects safe for React state.
 *
 * @param {CompetitorAirline[]} competitors
 * @param {Array<{origin: string, destination: string, ticketPrice: number}>} playerRoutes
 * @returns {CompetitorAirline[]}
 */
export function tickCompetitorPricing(competitors, playerRoutes) {
  // Build routeKey → player ticket price
  const playerMap = {};
  for (const r of playerRoutes) {
    const key = [r.origin, r.destination].sort().join('-');
    playerMap[key] = r.ticketPrice;
  }

  const TIER_CONFIG = {
    budget:  { floor: 0.65, ceiling: 0.90, cutRate: 0.04,  raiseRate: 0.01  },
    legacy:  { floor: 0.85, ceiling: 1.20, cutRate: 0.025, raiseRate: 0.015 },
    premium: { floor: 1.25, ceiling: 1.70, cutRate: 0.015, raiseRate: 0.02  },
  };

  return competitors.map(airline => {
    const cfg = airline._pricing ?? TIER_CONFIG[airline.tier];
    if (!cfg) return airline;

    let anyChange = false;
    const newRoutes = { ...airline.routes };

    for (const routeKey of Object.keys(newRoutes)) {
      const playerPrice = playerMap[routeKey];
      if (playerPrice == null) continue; // player not on this route

      const [a, b] = routeKey.split('-');
      const refP = referencePrice(a, b);
      if (!refP) continue;

      const playerRatio = playerPrice / refP;
      const compRatio   = newRoutes[routeKey].priceMultiplier;
      let newMultiplier = compRatio;

      if (playerRatio < compRatio - 0.10) {
        // Player undercutting — competitor cuts price
        newMultiplier = Math.max(cfg.floor, compRatio - cfg.cutRate);
      } else if (playerRatio > compRatio + 0.15) {
        // Player pricing premium — competitor nudges price up
        newMultiplier = Math.min(cfg.ceiling, compRatio + cfg.raiseRate);
      }

      if (Math.abs(newMultiplier - compRatio) > 0.001) {
        newRoutes[routeKey] = { ...newRoutes[routeKey], priceMultiplier: +newMultiplier.toFixed(4) };
        anyChange = true;
      }
    }

    return anyChange ? { ...airline, routes: newRoutes } : airline;
  });
}

// ─── Competitor sampling & per-game personality jitter ───────────────────────

/**
 * Apply per-game personality jitter to a competitor so each run feels different.
 * Mutates a shallow copy — never touches the original COMPETITOR_AIRLINES entry.
 */
function jitterCompetitor(airline) {
  const c = { ...airline };

  // Quality perception: ±5 points
  c.baseQualityScore = Math.round(
    c.baseQualityScore + (Math.random() * 10 - 5)
  );

  // Expansion timing: ±3 weeks (stored on the airline; read by tickCompetitorGrowth)
  c._weekOffset = Math.round(Math.random() * 6 - 3);

  // Pricing personality: jitter tier defaults by small amounts
  const TIER_DEFAULTS = {
    budget:  { floor: 0.65, ceiling: 0.90, cutRate: 0.04,  raiseRate: 0.01  },
    legacy:  { floor: 0.85, ceiling: 1.20, cutRate: 0.025, raiseRate: 0.015 },
    premium: { floor: 1.25, ceiling: 1.70, cutRate: 0.015, raiseRate: 0.02  },
  };
  const base = TIER_DEFAULTS[c.tier] ?? TIER_DEFAULTS.legacy;
  const r = () => Math.random() * 0.12 - 0.06; // ±0.06
  c._pricing = {
    floor:     +(base.floor     + r()).toFixed(3),
    ceiling:   +(base.ceiling   + r()).toFixed(3),
    cutRate:   +(base.cutRate   + (Math.random() * 0.02 - 0.01)).toFixed(4),
    raiseRate: +(base.raiseRate + (Math.random() * 0.01 - 0.005)).toFixed(4),
  };

  return c;
}

/**
 * Stratified random sample of N competitors from the full bank.
 * Preserves roughly the same legacy/budget/premium ratio as the full bank.
 * Returns a new array of jittered competitor objects.
 */
function sampleCompetitors(n = 15) {
  const byTier = { legacy: [], budget: [], premium: [] };
  for (const c of COMPETITOR_AIRLINES) {
    (byTier[c.tier] ?? (byTier.other = byTier.other ?? [])).push(c);
  }
  const total = COMPETITOR_AIRLINES.length;
  const pick = (arr, k) => {
    const shuffled = [...arr].sort(() => Math.random() - 0.5);
    return shuffled.slice(0, k);
  };

  const counts = {};
  let remaining = n;
  const tiers = ['legacy', 'budget', 'premium'];
  for (const t of tiers) {
    const share = (byTier[t]?.length ?? 0) / total;
    counts[t] = Math.min(byTier[t]?.length ?? 0, Math.round(share * n));
    remaining -= counts[t];
  }
  // Assign any rounding remainder to the largest tier
  if (remaining !== 0) {
    const largest = tiers.reduce((a, b) =>
      (byTier[a]?.length ?? 0) >= (byTier[b]?.length ?? 0) ? a : b
    );
    counts[largest] = Math.min(byTier[largest]?.length ?? 0, counts[largest] + remaining);
  }

  return tiers.flatMap(t => pick(byTier[t] ?? [], counts[t]));
}

/**
 * Sample N competitors, jitter their personalities, and initialize their routes.
 * Drop-in replacement for the old `initializeCompetitorRoutes(COMPETITOR_AIRLINES.map(...))`.
 *
 * @param {number} [count=25]
 * @returns {CompetitorAirline[]}
 */
export function sampleAndInitializeCompetitors(count = 25) {
  const sampled = sampleCompetitors(count).map(c => jitterCompetitor({ ...c, routes: {} }));
  return initializeCompetitorRoutes(sampled);
}

/**
 * Virtual aircraft parameters by tier, calibrated from real aircraft in aircraft.js.
 *   budget  → B737-800 equivalent (162 seats, $6.54/km op cost)
 *   legacy  → B767-300ER / B777-200ER mix (250 seats, $10.15/km)
 *   premium → B777-200ER / A350-900 mix (335 seats, $12.78/km)
 */
const TIER_AIRCRAFT = {
  budget:  { seats: 162, costPerKm:  6.54 },
  legacy:  { seats: 250, costPerKm: 10.15 },
  premium: { seats: 335, costPerKm: 12.78 },
};

/**
 * Estimated weekly fixed cost per active route (lease amortised across network).
 * Based on ~1 aircraft per route at typical weekly lease rates.
 */
const TIER_FIXED_PER_ROUTE = {
  budget:   80_000,  // ~1 737-800 lease/wk
  legacy:  200_000,  // ~1 767/777 lease/wk
  premium: 290_000,  // ~1 777/A350 lease/wk
};

/**
 * Per-departure airport cost per seat ($): landing fees, gate usage, and
 * ground handling. Budget carriers use secondary airports and 25-minute
 * turns; premium carriers pay for prime slots and lounges.
 */
const AIRPORT_COST_PER_SEAT = { budget: 11, legacy: 16, premium: 18 };

/**
 * Per-passenger service cost ($): catering, distribution/booking fees,
 * loyalty accrual, compensation reserve. LCCs strip nearly all of it
 * (no meals, direct web sales); premium carriers spend heavily.
 */
const PAX_SERVICE_COST = { budget: 10, legacy: 28, premium: 42 };

/**
 * Ancillary revenue per passenger ($): bags, seat selection, onboard sales.
 * The LCC model earns a large chunk of its money here — it's what makes a
 * 0.76× fare viable, mirroring real low-cost economics.
 */
const PAX_ANCILLARY_REVENUE = { budget: 13, legacy: 4, premium: 2 };

/**
 * Uplift on the raw fuel+crew per-km cost covering maintenance consumables,
 * ownership/insurance, and dispatch — brings competitor unit costs in line
 * with what the player actually pays, so route margins are airline-realistic
 * (fat monopolies, thin contested lanes, losses on mistakes) instead of the
 * old ~50%+ margins that let every carrier bank cash forever. Budget fleets
 * fly one aircraft type at high utilisation → lower uplift.
 */
const OP_COST_UPLIFT = { budget: 1.42, legacy: 1.55, premium: 1.62 };

/**
 * Weekly corporate overhead: base + per-route admin (mildly super-linear, so
 * sprawling networks carry real HQ drag like the player's overhead ladder).
 */
function competitorOverhead(routeCount) {
  return 150_000 + 40_000 * Math.pow(routeCount, 1.15);
}

/** Identity for "the player" in the incumbent set — one carrier, many airports. */
const PLAYER_CARRIER = Symbol('player');

/**
 * Build a map of lane → number of DISTINCT carriers serving it (player included).
 * Feeds demand-splitting in competitor economics: carriers sharing a market
 * share its passenger pool instead of each pretending to fly a monopoly.
 *
 * The unit is the METRO LANE, not the airport pair (design point 5 of the metro
 * rework). baseCityPairDemand prices JFK–LHR, EWR–LHR and LGA–STN as ONE New
 * York↔London market, so two AI carriers at sibling airports are two incumbents
 * of that one market — before this they each counted a monopoly and booked the
 * full pool. Two consequences fall out of "distinct carriers per lane":
 *   · a player who serves the lane from JFK *and* Newark is still ONE carrier
 *     (its own second airport is not a rival — same rule the fare-compression
 *     count follows on the passenger side);
 *   · a carrier flying several member pairs itself counts once.
 *
 * Keys: every lane key (`metroPairKeyOf`), plus every SERVED airport-pair key
 * carrying that lane's count, so a caller holding an ordinary pair key reads the
 * same number. For a pair with no metro member the two are identical and this is
 * exactly the old per-pair map.
 *
 * @param {CompetitorAirline[]} competitors
 * @param {Array<{origin:string,destination:string}>} [playerRoutes]
 * @returns {Map<string, number>}
 */
export function buildPairIncumbents(competitors, playerRoutes = []) {
  const laneCarriers = new Map();   // laneKey  → Set of carrier identities
  const laneOfPair   = new Map();   // pairKey  → laneKey (served pairs only)
  const note = (o, d, carrier) => {
    if (!o || !d) return;
    const lane = metroPairKeyOf(o, d);
    if (!laneCarriers.has(lane)) laneCarriers.set(lane, new Set());
    laneCarriers.get(lane).add(carrier);
    laneOfPair.set([o, d].sort().join('-'), lane);
  };
  // The player is one carrier however many member airports it serves the lane from.
  for (const r of playerRoutes ?? []) note(r.origin, r.destination, PLAYER_CARRIER);
  for (const c of competitors ?? []) {
    for (const key of Object.keys(c.routes ?? {})) {
      const [o, d] = key.split('-');
      note(o, d, c.id ?? c);          // object identity backs an id-less carrier
    }
  }

  const counts = new Map();
  for (const [lane, carriers] of laneCarriers) counts.set(lane, carriers.size);
  for (const [pairKey, lane] of laneOfPair) counts.set(pairKey, laneCarriers.get(lane).size);
  return counts;
}

/**
 * Weekly P&L for ONE competitor route. Single source of truth for competitor
 * economics — used by the aggregate stats below and by the adaptive AI when
 * deciding which routes to cut or defend.
 *
 * Demand model: baseCityPairDemand × seasonality × price elasticity, SPLIT
 * across all carriers serving the pair (a duopoly grows the market a little,
 * but each carrier gets far less than the whole pool).
 * Cost model: per-km op cost + per-seat airport fees + lease/maintenance.
 *
 * @param {CompetitorAirline} competitor
 * @param {string} routeKey
 * @param {object} cfg              route config { frequency, priceMultiplier, aircraftType?, tails? }
 * @param {number} [month=1]
 * @param {Map<string,number>|null} [pairCounts]  from buildPairIncumbents (null = monopoly)
 * @returns {{ revenue, cost, profit, pax, flights, loadFactor, demandOneWay, capOneWay, seats }|null}
 *   demandOneWay is what the carrier COULD have sold one-way (before the 88%
 *   cap) and capOneWay the seats it flew — the adaptive AI reads the gap
 *   between them when right-sizing a route's capacity (competitorAI.js).
 */
export function computeCompetitorRoutePnL(competitor, routeKey, cfg, month = 1, pairCounts = null) {
  const ac      = TIER_AIRCRAFT[competitor.tier]        ?? TIER_AIRCRAFT.legacy;
  const fixedPR = TIER_FIXED_PER_ROUTE[competitor.tier] ?? 200_000;

  const [a, b] = routeKey.split('-');
  const dist  = routeDistance(a, b);
  const refP  = referencePrice(a, b);
  const baseRaw = baseCityPairDemand(a, b);
  if (!dist || !refP || !baseRaw) return null;
  // The same market the player's tick sees (models/marketDev.js; 1 when off).
  const baseD = baseRaw * marketDevFor(a, b);

  const type    = cfg.aircraftType ? getAircraftType(cfg.aircraftType) : null;
  // A route opened since the payload-range model carries the seats it flies (as
  // many as the lane allows, maxSeatsForRange); older AI routes keep the
  // exit-limit seats they always had.
  const seats   = cfg.seats ?? type?.seats ?? ac.seats;
  const opPerKm = type ? (fuelCostPerKm(type) + (type.crewCostPerKm ?? 0)) : ac.costPerKm;
  const tails   = cfg.tails ?? 1;

  const seasonal     = getSeasonalProfile(a, b)[month] ?? 1;
  const price        = Math.round(refP * cfg.priceMultiplier);
  const flightsPerWk = cfg.frequency * 2;                          // bidirectional
  const capOneWay    = seats * cfg.frequency;
  const priceRatio   = refP / Math.max(price, 1);

  // Competition split: n carriers share a pool that expands mildly with entry
  // (competition stimulates some demand), so each incumbent's slice shrinks
  // fast as a lane gets crowded: 1 → 100%, 2 → ~54%, 3 → ~37%, 4 → ~29%.
  // Counted on the METRO LANE (buildPairIncumbents keys both), because baseD is
  // the whole metro pair's market — a rival at the sibling airport is in this
  // carrier's market whether or not it is on this carrier's pair.
  const nCarriers = Math.max(1,
    pairCounts?.get(metroPairKeyOf(a, b)) ?? pairCounts?.get(routeKey) ?? 1);
  const shareOfPool = Math.pow(nCarriers, 0.15) / nCarriers;

  // Airport appeal, exactly as the player's monopoly path applies it (see the
  // appealPool term in computeDemandResult): baseD is the metro pair's total
  // however you fly it, so an AI carrier operating out of a weak secondary
  // field would otherwise book New York↔London out of Newburgh. It reaches only
  // the travellers its fields can serve. Capped at 1 — appeal never adds demand
  // — and a pair with no registry entry resolves to parity, so every non-metro
  // lane in the world is arithmetically untouched.
  const appeal = Math.min(1, Math.max(0, offerAirportAppeal({ origin: a, destination: b })));

  const demandOneWay = Math.round(baseD * Math.pow(priceRatio, 1.3) * seasonal * shareOfPool * appeal);
  const paxOneWay    = Math.min(demandOneWay, Math.round(capOneWay * 0.88)); // max 88% LF
  const weeklyPax    = paxOneWay * 2;

  const tier        = competitor.tier ?? 'legacy';
  const revenue     = weeklyPax * (price + (PAX_ANCILLARY_REVENUE[tier] ?? 4));
  // Billed per sector like the player's (market.js sectorCostKm; = dist classic).
  const opCost      = sectorCostKm(type ?? { category: 'Narrow Body' }, dist) * opPerKm * (OP_COST_UPLIFT[tier] ?? 1.55) * flightsPerWk;
  const airportCost = seats * (AIRPORT_COST_PER_SEAT[tier] ?? 16) * flightsPerWk;
  const paxCost     = weeklyPax * (PAX_SERVICE_COST[tier] ?? 28);
  const fixed       = type ? tails * ((type.weeklyLease ?? 0) + (type.baseMaintenancePerWk ?? 0)) : fixedPR;
  const cost        = Math.round(opCost + airportCost + paxCost + fixed);

  return {
    revenue:    Math.round(revenue),
    cost,
    profit:     Math.round(revenue) - cost,
    pax:        weeklyPax,
    flights:    flightsPerWk,
    loadFactor: capOneWay > 0 ? paxOneWay / capOneWay : 0,
    demandOneWay,
    capOneWay,
    seats,
  };
}

/**
 * Simulate one week of a competitor's entire network.
 * Returns aggregated flights, passengers, revenue, cost, and profit.
 * Includes corporate overhead on top of per-route costs.
 *
 * @param {CompetitorAirline} competitor
 * @param {number} [month=1]  current game month (1-12) for seasonality
 * @param {Map<string,number>|null} [pairCounts]  from buildPairIncumbents;
 *   when provided, demand splits across carriers sharing each pair.
 * @returns {{ weeklyFlights, weeklyPax, weeklyRevenue, weeklyCost, weeklyProfit }}
 */
export function computeCompetitorWeeklyStats(competitor, month = 1, pairCounts = null) {
  let totalFlights = 0;
  let totalPax     = 0;
  let totalRevenue = 0;
  let totalCost    = 0;
  let routeCount   = 0;

  for (const [routeKey, cfg] of Object.entries(competitor.routes)) {
    const p = computeCompetitorRoutePnL(competitor, routeKey, cfg, month, pairCounts);
    if (!p) continue;
    routeCount   += 1;
    totalFlights += p.flights;
    totalPax     += p.pax;
    totalRevenue += p.revenue;
    totalCost    += p.cost;
  }

  totalCost += Math.round(competitorOverhead(routeCount));
  const weeklyProfit = totalRevenue - totalCost;

  return {
    weeklyFlights: totalFlights,
    weeklyPax:     totalPax,
    weeklyRevenue: totalRevenue,
    weeklyCost:    totalCost,
    weeklyProfit,
  };
}

/**
 * Build an AirlineOffer for a competitor on a route.
 * Uses their fixed parameters + referencePrice multiplier.
 *
 * @param {CompetitorAirline} competitor
 * @param {RouteMarket}       market
 * @returns {AirlineOffer|null}  null if competitor doesn't serve this route
 */
/**
 * Fraction of a competitor's cabin configured as business class, by carrier
 * tier and stage length. Real carriers dedicate more floor to premium seats on
 * long-haul (lie-flat J cabins) and premium brands carry more than legacies:
 *   budget  → 0 everywhere
 *   legacy  → 8% short-haul → 15% at 6,000 km+
 *   premium → 12% short-haul → 22% at 6,000 km+
 * Deterministic (no RNG) so a route's competitive capacity is stable week to week.
 */
export function competitorBusinessFraction(tier, distanceKm = 0) {
  if (tier === 'budget') return 0;
  const longHaul = Math.min(1, Math.max(0, (distanceKm - 1500) / 4500)); // 0 → 1 at 6,000 km
  return tier === 'premium'
    ? 0.12 + 0.10 * longHaul
    : 0.08 + 0.07 * longHaul;
}

export function buildCompetitorOffer(competitor, market) {
  const routeKey = [market.origin, market.destination].sort().join('-');
  const config   = competitor.routes[routeKey];
  if (!config) return null;

  // Open book: a HUMAN rival publishes the fare it actually charges. Only fall
  // back to the reverse-engineered reference multiple for AI carriers (whose
  // priceMultiplier IS their pricing decision).
  const economyPrice = config.economyFare != null
    ? Math.max(1, Math.round(config.economyFare))
    : Math.round(market.referencePrice * config.priceMultiplier);

  // Capacity. A pair can be flown by a widebody AND a turboprop, so prefer the
  // blended seats-per-flight the caller computed over `aircraftType`, which only
  // ever names the FIRST type found and misstates a mixed schedule.
  const acType          = config.aircraftType ? getAircraftType(config.aircraftType) : null;
  const seatsPerFlight  = config.seatsPerWeek != null && config.frequency > 0
    ? Math.round(config.seatsPerWeek / config.frequency)
    : (config.seats ?? acType?.seats ?? 150);

  // Business cabin. When the caller supplies real cabin data (human rivals do),
  // trust it — including "they sell no business class at all". Only synthesize a
  // J cabin from the tier heuristic for AI carriers, which carry no cabin config.
  const explicitBiz     = config.businessSeatsPerWeek != null || config.businessFare != null;
  const businessSeats   = explicitBiz
    ? Math.max(0, Math.round(config.businessSeatsPerWeek ?? 0))
    : Math.round(seatsPerFlight * competitorBusinessFraction(competitor.tier, market.distanceKm))
      * config.frequency;
  const hasBusinessClass = businessSeats > 0;
  const businessPrice    = !hasBusinessClass ? null
    : config.businessFare != null
      ? Math.max(1, Math.round(config.businessFare))
      : Math.round(economyPrice * BUSINESS_PRICE_MULTIPLIER);
  // Economy capacity is what's left once the J cabin is carved out, so a rival
  // with a big premium cabin doesn't get counted as if every seat were economy.
  const economySeats    = explicitBiz
    ? Math.max(0, seatsPerFlight * config.frequency - businessSeats)
    : seatsPerFlight * config.frequency;

  return {
    airlineId:         competitor.id,
    origin:            market.origin,
    destination:       market.destination,
    economyPrice,
    businessPrice,
    weeklyFrequency:   config.frequency,
    seatsPerFlight,
    economySeats,
    businessSeats,
    totalSeats:        seatsPerFlight * config.frequency,
    // Alliance members' offers read slightly better to passengers (network
    // reach, lounges, miles) — keep in sync with ALLIANCE_OFFER_QUALITY_BONUS
    // in competitorAI.js.
    qualityScore:      competitor.baseQualityScore + (competitor.allianceId ? 3 : 0),
    connectivityBonus: computeConnectivityBonus(competitor.homeHub, market.origin, market.destination)
                       + (competitor.secondaryHub
                          ? computeConnectivityBonus(competitor.secondaryHub, market.origin, market.destination)
                          : 0),
  };
}

// ─── Route maturity tracker ───────────────────────────────────────────────────

/**
 * Ramp-up factor for a newly opened route.
 * Returns a 0–1 maturity multiplier based on weeks since route launch.
 *
 * Real-world route spool-up takes 6–18 months: schedules load into GDS,
 * corporate contracts get signed, connecting itineraries appear, and local
 * awareness builds. Modelled as a square-root ramp — fastest gains in the
 * first weeks (the route becomes bookable), then a long tail to full demand.
 *
 * Launch: 55% of demand · ~82% by week 6 · ~95% by week 13 · 100% at week 16.
 * New routes burn cash before they earn — opening one is an investment, not
 * an instant profit source.
 *
 * @param {number} weeksOpen
 * @returns {number}
 */
export function routeMaturityFactor(weeksOpen) {
  if (weeksOpen >= 16) return 1;
  return Math.min(1, 0.55 + 0.45 * Math.sqrt(weeksOpen / 16));
}
