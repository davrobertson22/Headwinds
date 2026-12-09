/**
 * market.js — Pure market utility functions shared by simulation.js and demand.js.
 *
 * Extracted here to break the circular dependency that would arise if both
 * simulation.js and demand.js imported from each other.
 *
 * Import chain:
 *   market.js        ← airports.js only
 *   demand.js        ← market.js
 *   simulation.js    ← market.js, demand.js
 */

import { AIRPORTS, getAirport, getAirportScores, getAirportCargoScore, setGateRentV4 } from '../data/airports.js';
import { AIRPORT_FACTORS as V2_AIRPORT_FACTORS, CORRIDOR_FACTORS as V2_CORRIDOR_FACTORS } from '../data/demandV2Factors.js';
import { ROAD_ALPHA, ROAD_BETA, ROAD_FACTORS } from '../data/demandV2Roads.js';
import { AIRPORT_FACTORS as V3_AIRPORT_FACTORS, LINK_FACTORS as V3_LINK_FACTORS } from '../data/demandV3Factors.js';
import { eraDemandGrowthFactor } from '../data/era.js';
import {
  METROS,
  metroOf,
  metroPrimary,
  sameMetroCodes,
} from '../data/metros.js';

// Re-exported so every consumer of the metro model imports it through the same
// market/demand surface they already use (the registry itself lives in data/).
export {
  metroOf,
  metroPrimary,
  metroPairKeyOf,
  isMetroPair,
  memberPairKeysOf,
  airportAppeal,
  pairAppeal,
} from '../data/metros.js';

// ─── Distance ─────────────────────────────────────────────────────────────────

/** Haversine distance between two lat/lon points, in km */
export function distanceKm(a, b) {
  const R = 6371;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const x = sinLat * sinLat + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLon * sinLon;
  return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

function toRad(d) { return d * Math.PI / 180; }

// ─── Gravity model ────────────────────────────────────────────────────────────

/**
 * Demand attractiveness multiplier for one airport endpoint.
 * Combines business and leisure appeal so that corporate hubs and tourist
 * destinations generate more traffic than their raw population would suggest.
 *
 * Normalised so a neutral airport (businessScore=50, leisureScore=50) → 1.0.
 * Examples:
 *   JFK (biz 72, lei 65) → 1.37   LAS Vegas (biz 15, lei 90) → 1.05
 *   LHR (biz 82, lei 55) → 1.37   CUN Cancún (biz  8, lei 92) → 1.00
 *   DXB (biz 80, lei 65) → 1.45   IAD DC govt (biz 78, lei 28) → 1.06
 *
 * @param {string} code
 * @returns {number}
 */
function demandMultiplier(code) {
  const { businessScore, leisureScore } = getAirportScores(code);
  return (businessScore + leisureScore) / 100;
}

// ─── Demand mass ───────────────────────────────────────────────────────────────
// The gravity model keys off a "demand mass" (in millions). Historically this was
// just metro population (with `effectivePop` as a manual override for big connecting
// hubs). Two kinds of airport are badly under-rated by population alone:
//
//   • Tourism magnets   – e.g. Malé/Maldives: ~0.4M residents but millions of
//                          annual visitors. Demand comes from tourism, not population.
//   • National gateways  – e.g. Ulaanbaatar: traffic is driven by being the only
//                          international gateway for a whole country, not city size.
//
// So demand mass = population + tourism term + gateway term, with two optional,
// data-driven airport fields and two tunable coefficients below.

/** Each 1M annual inbound visitors contributes this much demand mass (in millions). */
export const TOURISM_VISITOR_WEIGHT = 1.5;
/** Fraction of an airport's declared national catchment that becomes demand mass. */
export const GATEWAY_WEIGHT = 1.0;

/**
 * Effective demand mass (millions) for one airport.
 *  - `effectivePop` (if set) stays authoritative — it already bakes in connecting/
 *    gateway traffic for the calibrated mega-hubs, so we don't double-count it.
 *  - otherwise: population + visitors*TOURISM_VISITOR_WEIGHT + gateway*GATEWAY_WEIGHT
 *
 * Airport fields (all optional, in millions):
 *   visitors         – annual inbound visitors/tourists per year (any origin)
 *   domesticVisitors – annual inbound visitors who are overwhelmingly SAME-COUNTRY
 *                      travelers (Jeju, Sapporo, Okinawa...). Counts toward demand
 *                      mass only on domestic pairs — foreign traffic to these
 *                      places is a trickle compared to the domestic firehose.
 *   gateway          – extra national catchment that routes through this airport
 *                      (rule of thumb: national pop − metro pop, for a country's
 *                       primary international gateway)
 *
 * @param {object}  ap  airport record
 * @param {boolean} [domesticPair=true]  whether the pair being priced is
 *   domestic; single-airport contexts (hub sizing etc.) should keep the default
 *   and see full mass.
 * @returns {number} demand mass in millions
 */
export function getDemandMass(ap, domesticPair = true) {
  if (ap == null) return 0;
  if (ap.effectivePop != null) return ap.effectivePop;
  return (ap.population ?? 0)
    + (ap.visitors ?? 0) * TOURISM_VISITOR_WEIGHT
    + (domesticPair ? (ap.domesticVisitors ?? 0) * TOURISM_VISITOR_WEIGHT : 0)
    + (ap.gateway ?? 0) * GATEWAY_WEIGHT;
}

// ─── Country travel factors (2026-07 demand recalibration) ────────────────────
// Audit vs real-world O&D data (docs/DEMAND_MODEL_AUDIT.md) showed a ~400x
// relative spread between over- and under-modeled pairs. Three factors below
// close most of it: propensity-to-fly, border friction, and air-captivity.

/**
 * Propensity-to-fly index by country (US = 1.0). Roughly annual air trips per
 * capita. Applied at FULL strength to international pairs and softened to
 * p^DOMESTIC_PROPENSITY_EXP for domestic pairs (domestic flying is far less
 * income-sensitive: LCC fares, no visas). Missing country → DEFAULT_PROPENSITY.
 */
export const COUNTRY_PROPENSITY = {
  // Americas
  US:1.0, CA:0.9, PR:1.0, GL:0.8, BM:1.2, PM:0.8,
  MX:0.55, GT:0.3, HN:0.3, SV:0.35, NI:0.25, CR:0.6, PA:0.7, BZ:0.5,
  CU:0.25, DO:0.5, HT:0.15, JM:0.6, TT:0.7, BS:1.0, BB:0.9, AW:1.1, KY:1.2,
  CW:0.9, SX:1.0, AG:0.9, GD:0.7, KN:0.8, LC:0.7, VC:0.6, DM:0.5, AI:0.9,
  VG:1.0, TC:0.9, GP:0.8, MQ:0.8, BQ:0.9, BL:1.2,
  BR:0.55, AR:0.6, CL:0.7, UY:0.7, PY:0.4, BO:0.4, PE:0.45, EC:0.45,
  CO:0.5, VE:0.3, GY:0.4, SR:0.4,
  // Europe
  GB:1.1, IE:1.2, FR:0.85, DE:0.85, NL:0.9, BE:0.85, LU:1.1, CH:1.1, AT:0.9,
  ES:1.05, PT:1.0, IT:0.9, GR:1.0, MT:1.2, CY:1.1, DK:1.0, NO:1.3, SE:1.1,
  FI:1.1, IS:1.5, PL:0.7, CZ:0.8, SK:0.7, HU:0.75, RO:0.6, BG:0.65, HR:0.85,
  RS:0.6, MK:0.55, BA:0.5, ME:0.7, XK:0.5, AL:0.6, SI:0.8, MD:0.4, UA:0.4,
  BY:0.4, RU:0.6, LV:0.8, LT:0.8, EE:0.9, TR:0.75, GE:0.6, AM:0.6, AZ:0.55,
  JE:1.2, IM:1.2, FO:1.3, GI:1.2,
  // Middle East / North Africa
  AE:1.5, QA:1.5, KW:1.2, BH:1.3, OM:1.0, SA:1.2, YE:0.1, IQ:0.3, IR:0.4,
  IL:1.1, JO:0.6, LB:0.6, SY:0.15,
  EG:0.3, LY:0.4, TN:0.55, DZ:0.4, MA:0.4, MR:0.2, SD:0.15,
  // Sub-Saharan Africa
  ZA:0.65, NA:0.5, BW:0.5, ZW:0.25, ZM:0.25, MW:0.15, MZ:0.2, AO:0.3, CD:0.15,
  CG:0.3, GA:0.5, CM:0.2, NG:0.1, GH:0.2, CI:0.25, SN:0.3, ML:0.15, BF:0.12,
  NE:0.1, TD:0.12, TG:0.15, BJ:0.15, GM:0.2, GW:0.15, GN:0.15, SL:0.15,
  LR:0.15, KE:0.25, TZ:0.2, UG:0.15, RW:0.25, BI:0.1, ET:0.08, SO:0.1,
  DJ:0.4, ER:0.1, SS:0.1, CF:0.1, MG:0.15, MU:0.9, SC:1.2, KM:0.2, RE:0.9,
  CV:0.6, ST:0.3, SH:0.5, SZ:0.3, LS:0.2,
  // Central / South Asia
  KZ:0.7, UZ:0.35, TM:0.3, TJ:0.25, KG:0.35, MN:0.6, AF:0.1,
  IN:0.35, PK:0.15, BD:0.08, LK:0.3, NP:0.25, BT:0.4, MV:1.2,
  // East / Southeast Asia
  CN:0.55, JP:1.3, KR:1.3, TW:1.1, HK:1.2, MO:1.0, KP:0.05,
  SG:1.4, MY:0.9, TH:0.75, VN:0.65, ID:0.5, PH:0.55, KH:0.35, LA:0.3,
  MM:0.2, BN:1.0, TL:0.25,
  // Oceania
  AU:1.6, NZ:1.5, FJ:0.8, PF:1.0, NC:0.9, PG:0.25, SB:0.3, VU:0.5, WS:0.6,
  TO:0.6, KI:0.4, TV:0.4, NR:0.6, CK:0.9, PW:0.8, FM:0.4, MH:0.4, NF:0.9,
  GU:1.2, AS:1.0, MP:1.0,
};
export const DEFAULT_PROPENSITY = 0.4;
export const DOMESTIC_PROPENSITY_EXP = 0.35;

// ─── Demand growth over game time (2026-08) ───────────────────────────────────
// Air travel demand GROWS as a world ages, and it grows fastest where incomes
// are climbing: India and Southeast Asia compound at 7–8% a year while the
// mature US/EU/Japan markets crawl at 1–2%. Strategically this rewards planting
// a flag early in an emerging market — the route that breaks even in year one
// is printing money by year five, and the propensity gap between rich and poor
// countries (COUNTRY_PROPENSITY) slowly narrows the way it does in reality.
//
// Annual rates, loosely IATA/Boeing 20-year CAGR forecasts. Missing country →
// DEFAULT_DEMAND_GROWTH. Applied by buildRouteMarket() as a multiplier on the
// pair's demand pool: sqrt of the two ends' compounded growth (each end
// contributes half, like every other endpoint factor under the gravity sqrt),
// capped at DEMAND_GROWTH_CAP so a decade-old world stays playable rather than
// drowning every emerging-market route in demand.
export const COUNTRY_DEMAND_GROWTH = {
  // South & Central Asia — the fastest-growing air markets on Earth
  IN: 0.080, BD: 0.070, PK: 0.060, LK: 0.050, NP: 0.055, KZ: 0.050, UZ: 0.055,
  // Southeast Asia
  VN: 0.075, ID: 0.070, PH: 0.070, KH: 0.065, LA: 0.060, MM: 0.055,
  TH: 0.045, MY: 0.045, SG: 0.030, BN: 0.030,
  // East Asia
  CN: 0.050, TW: 0.020, HK: 0.020, KR: 0.015, JP: 0.010, MO: 0.020, MN: 0.050,
  // Middle East
  SA: 0.055, AE: 0.045, QA: 0.040, OM: 0.045, KW: 0.035, BH: 0.035,
  IQ: 0.050, IR: 0.035, IL: 0.030, JO: 0.040, TR: 0.050,
  // Africa
  EG: 0.055, NG: 0.060, ET: 0.065, KE: 0.055, TZ: 0.055, UG: 0.055, GH: 0.050,
  CI: 0.050, SN: 0.050, RW: 0.060, ZA: 0.035, MA: 0.040, DZ: 0.040, TN: 0.040,
  AO: 0.045, MZ: 0.050, ZM: 0.045, CD: 0.050, CM: 0.045,
  // Latin America
  BR: 0.040, MX: 0.040, CO: 0.045, PE: 0.045, CL: 0.035, AR: 0.035,
  EC: 0.040, BO: 0.045, PY: 0.045, UY: 0.030, GT: 0.045, DO: 0.040, PA: 0.040,
  // Mature markets
  US: 0.020, CA: 0.020, GB: 0.015, IE: 0.020, FR: 0.015, DE: 0.015, NL: 0.015,
  BE: 0.015, CH: 0.015, AT: 0.015, IT: 0.015, ES: 0.020, PT: 0.020, GR: 0.025,
  DK: 0.015, NO: 0.015, SE: 0.015, FI: 0.015, IS: 0.020,
  PL: 0.030, CZ: 0.025, SK: 0.025, HU: 0.025, RO: 0.035, BG: 0.030, HR: 0.025,
  RS: 0.030, UA: 0.030, RU: 0.020,
  AU: 0.025, NZ: 0.020,
};
export const DEFAULT_DEMAND_GROWTH = 0.030;
/** Hard ceiling on the compounded growth factor (≈ year 25+ for an 8% market). */
export const DEMAND_GROWTH_CAP = 3.0;

/**
 * Compounded demand-growth factor for a pair, `absWeek` weeks into a world's
 * life (absWeek 1 = the world's first week → factor 1). Callers without a
 * calendar pass null/undefined and get exactly 1 — every historical fixture
 * and preview built from a bare { week, month } gameDate is unchanged.
 *
 * Metro members grow at their metro primary's country rate (identical country
 * in practice), so member pairs keep returning identical totals.
 *
 * @param {string} originCode
 * @param {string} destCode
 * @param {number|null} absWeek  absolute world week (year 1 week 1 → 1)
 * @returns {number} 1 … DEMAND_GROWTH_CAP
 */
export function pairDemandGrowth(originCode, destCode, absWeek) {
  // Era world: growth IS the era curve — the historical traffic index relative
  // to the world's own start year. It REPLACES the classic compounding (never
  // stacks — that would count growth twice).
  if (_eraStartYear != null) return eraDemandGrowthFactor(_eraStartYear, absWeek);
  if (absWeek == null || !(absWeek > 1)) return 1;
  const o = getAirport(metroPrimary(originCode));
  const d = getAirport(metroPrimary(destCode));
  if (!o || !d) return 1;
  const gO = COUNTRY_DEMAND_GROWTH[o.country] ?? DEFAULT_DEMAND_GROWTH;
  const gD = COUNTRY_DEMAND_GROWTH[d.country] ?? DEFAULT_DEMAND_GROWTH;
  const years = (absWeek - 1) / 52;
  const factor = Math.pow(Math.sqrt((1 + gO) * (1 + gD)), years);
  return Math.min(DEMAND_GROWTH_CAP, factor);
}

/** World regions for border-friction defaults. */
export const COUNTRY_REGION = {
  US:'NA', CA:'NA', GL:'NA', PM:'NA', BM:'NA', PR:'NA',
  MX:'CARIB', GT:'CARIB', HN:'CARIB', SV:'CARIB', NI:'CARIB', CR:'CARIB', PA:'CARIB',
  BZ:'CARIB', CU:'CARIB', DO:'CARIB', HT:'CARIB', JM:'CARIB', TT:'CARIB', BS:'CARIB',
  BB:'CARIB', AW:'CARIB', KY:'CARIB', CW:'CARIB', SX:'CARIB', AG:'CARIB', GD:'CARIB',
  KN:'CARIB', LC:'CARIB', VC:'CARIB', DM:'CARIB', AI:'CARIB', VG:'CARIB', TC:'CARIB',
  GP:'CARIB', MQ:'CARIB', BQ:'CARIB', BL:'CARIB',
  BR:'SAM', AR:'SAM', CL:'SAM', UY:'SAM', PY:'SAM', BO:'SAM', PE:'SAM', EC:'SAM',
  CO:'SAM', VE:'SAM', GY:'SAM', SR:'SAM', GF:'SAM',
  GB:'EUR', IE:'EUR', FR:'EUR', DE:'EUR', NL:'EUR', BE:'EUR', LU:'EUR', CH:'EUR',
  AT:'EUR', ES:'EUR', PT:'EUR', IT:'EUR', GR:'EUR', MT:'EUR', CY:'EUR', DK:'EUR',
  NO:'EUR', SE:'EUR', FI:'EUR', IS:'EUR', PL:'EUR', CZ:'EUR', SK:'EUR', HU:'EUR',
  RO:'EUR', BG:'EUR', HR:'EUR', RS:'EUR', MK:'EUR', BA:'EUR', ME:'EUR', XK:'EUR',
  AL:'EUR', SI:'EUR', MD:'EUR', UA:'EUR', BY:'EUR', RU:'EUR', LV:'EUR', LT:'EUR',
  EE:'EUR', TR:'EUR', GE:'EUR', AM:'EUR', AZ:'EUR', JE:'EUR', IM:'EUR', FO:'EUR', GI:'EUR',
  AE:'ME', QA:'ME', KW:'ME', BH:'ME', OM:'ME', SA:'ME', YE:'ME', IQ:'ME', IR:'ME',
  IL:'ME', JO:'ME', LB:'ME', SY:'ME',
  EG:'NAF', LY:'NAF', TN:'NAF', DZ:'NAF', MA:'NAF', MR:'NAF', SD:'NAF',
  ZA:'SSA', NA:'SSA', BW:'SSA', ZW:'SSA', ZM:'SSA', MW:'SSA', MZ:'SSA', AO:'SSA',
  CD:'SSA', CG:'SSA', GA:'SSA', CM:'SSA', NG:'SSA', GH:'SSA', CI:'SSA', SN:'SSA',
  ML:'SSA', BF:'SSA', NE:'SSA', TD:'SSA', TG:'SSA', BJ:'SSA', GM:'SSA', GW:'SSA',
  GN:'SSA', SL:'SSA', LR:'SSA', KE:'SSA', TZ:'SSA', UG:'SSA', RW:'SSA', BI:'SSA',
  ET:'SSA', SO:'SSA', DJ:'SSA', ER:'SSA', SS:'SSA', CF:'SSA', MG:'SSA', MU:'SSA',
  SC:'SSA', KM:'SSA', RE:'SSA', CV:'SSA', ST:'SSA', SH:'SSA', SZ:'SSA', LS:'SSA',
  GQ:'SSA',
  KZ:'CAS', UZ:'CAS', TM:'CAS', TJ:'CAS', KG:'CAS', MN:'CAS', AF:'CAS',
  IN:'SAS', PK:'SAS', BD:'SAS', LK:'SAS', NP:'SAS', BT:'SAS', MV:'SAS',
  CN:'EAS', JP:'EAS', KR:'EAS', TW:'EAS', HK:'EAS', MO:'EAS', KP:'EAS',
  SG:'SEA', MY:'SEA', TH:'SEA', VN:'SEA', ID:'SEA', PH:'SEA', KH:'SEA', LA:'SEA',
  MM:'SEA', BN:'SEA', TL:'SEA',
  AU:'OCE', NZ:'OCE', PG:'OCE', FJ:'OCE', NC:'OCE', VU:'OCE', SB:'OCE', WS:'OCE',
  TO:'OCE', KI:'OCE', TV:'OCE', NR:'OCE', CK:'OCE', PF:'OCE', GU:'OCE', AS:'OCE',
  MP:'OCE', NF:'OCE', PW:'OCE', FM:'OCE', MH:'OCE',
};

/**
 * The same regions, named and ordered for a player-facing filter.
 *
 * "can we pls add regions to the route finder" (ASAS, 9/11/26). The engine has
 * had a region for every country since border friction shipped — the finder
 * simply never showed it. Reading COUNTRY_REGION rather than inventing a second
 * geography is the point: a filter that put Morocco in "Africa" while
 * borderFactor scored it as Europe's neighbour would be a preview disagreeing
 * with the tick, which is the bug class this codebase keeps paying for.
 *
 * REGION_ORDER is west-to-east-ish rather than alphabetical, so a dropdown reads
 * like a map instead of a spreadsheet.
 */
export const REGION_LABELS = {
  NA:    'North America',
  CARIB: 'Central America & Caribbean',
  SAM:   'South America',
  EUR:   'Europe',
  NAF:   'North Africa',
  SSA:   'Sub-Saharan Africa',
  ME:    'Middle East',
  CAS:   'Central Asia',
  SAS:   'South Asia',
  EAS:   'East Asia',
  SEA:   'Southeast Asia',
  OCE:   'Oceania',
};

export const REGION_ORDER = ['NA', 'CARIB', 'SAM', 'EUR', 'NAF', 'SSA', 'ME', 'CAS', 'SAS', 'EAS', 'SEA', 'OCE'];

/**
 * Region code for an airport or a bare country code, or null if the country is
 * not in the table.
 *
 * Null is a real answer and callers must handle it: an airport whose country is
 * missing from COUNTRY_REGION is one borderFactor is already scoring on the
 * propensity fallback, and hiding it behind a made-up region would be worse than
 * listing it under no region at all.
 */
export function regionOf(airportOrCountry) {
  if (!airportOrCountry) return null;
  const country = typeof airportOrCountry === 'string'
    ? airportOrCountry
    : airportOrCountry.country;
  return COUNTRY_REGION[country] ?? null;
}

/** Display name for a region code. Unknown codes print as themselves. */
export function regionLabel(code) {
  return code ? (REGION_LABELS[code] ?? code) : 'Unlisted';
}

/**
 * Border friction. Domestic = 1.0. International defaults:
 *   same region                              → 0.70
 *   cross region, both propensity ≥ 0.8      → 0.70 (wealthy/open ties)
 *   cross region otherwise                   → 0.45
 * Country-pair overrides capture special corridors (VFR/diaspora/treaty).
 */
export const INTL_SAME_REGION = 0.70;
export const INTL_CROSS_HIGH  = 0.70;
export const INTL_CROSS_LOW   = 0.45;

export const COUNTRY_AFFINITY = {
  'GB-IE':1.0, 'AU-NZ':1.0, 'US-CA':0.65, 'US-MX':0.8, 'CA-MX':0.75,
  'US-GB':0.85, 'US-FR':0.8, 'US-DE':0.8, 'US-IT':0.8, 'US-IL':0.85,
  'US-JP':0.7, 'US-KR':0.8, 'US-CN':0.6, 'US-HK':0.75, 'US-TW':0.75,
  'US-IN':0.7, 'US-PH':0.75, 'US-VN':0.7, 'US-AU':0.8, 'US-BR':0.7,
  'US-CO':0.7, 'US-DO':0.9, 'US-JM':0.9, 'US-BS':0.9, 'US-CU':0.5,
  'CA-GB':0.8, 'CA-FR':0.75, 'CA-IN':0.7, 'CA-PH':0.75, 'CA-HK':0.75, 'CA-CN':0.6,
  'GB-ES':0.9, 'GB-PT':0.9, 'GB-AE':0.8, 'GB-SG':0.85, 'GB-IN':0.7, 'GB-PK':0.7,
  'GB-HK':0.85, 'GB-AU':0.85, 'GB-NZ':0.85, 'GB-ZA':0.75, 'GB-NG':0.6,
  'DE-TR':0.9, 'FR-MA':0.9, 'FR-DZ':0.9, 'FR-TN':0.9, 'ES-MA':0.8,
  'EG-SA':1.0, 'EG-AE':0.85, 'EG-KW':0.85,
  'IN-AE':0.9, 'IN-QA':0.85, 'IN-SA':0.8, 'IN-OM':0.85, 'IN-KW':0.85, 'IN-BH':0.85,
  'IN-BD':0.45, 'IN-SG':0.75, 'PK-AE':0.85, 'PK-SA':0.8, 'BD-AE':0.7, 'BD-SA':0.7,
  'PH-AE':0.85, 'PH-SA':0.8, 'LK-AE':0.8, 'NP-AE':0.7, 'NP-QA':0.7, 'ID-SA':0.75,
  'HK-TW':0.95, 'CN-HK':0.95, 'CN-TW':0.65, 'CN-MO':0.95, 'KR-JP':0.9, 'JP-TW':0.85,
  'TH-HK':0.7, 'JP-TH':0.8, 'KR-TH':0.8, 'KR-VN':0.8, 'CN-TH':0.75, 'CN-SG':0.8,
  'SG-MY':0.95, 'SG-ID':0.9, 'SG-TH':0.85, 'SG-PH':0.8, 'SG-VN':0.8, 'SG-AU':0.8,
  'MY-ID':0.85, 'NZ-FJ':0.95, 'AU-FJ':0.85, 'AU-ID':0.75,
};

/** Softer defaults for a few region pairs that behave like shared markets. */
export const REGION_PAIR_AFFINITY = {
  'EAS-SEA':0.70, 'CARIB-NA':0.70, 'EUR-NAF':0.70,
};

export function borderFactor(o, d) {
  if (!o || !d || o.country === d.country) return 1.0;
  const aff = COUNTRY_AFFINITY[`${o.country}-${d.country}`]
           ?? COUNTRY_AFFINITY[`${d.country}-${o.country}`];
  if (aff != null) return aff;
  const rO = COUNTRY_REGION[o.country], rD = COUNTRY_REGION[d.country];
  if (rO != null && rO === rD) return INTL_SAME_REGION;
  const rp = rO && rD
    ? (REGION_PAIR_AFFINITY[`${rO}-${rD}`] ?? REGION_PAIR_AFFINITY[`${rD}-${rO}`])
    : null;
  if (rp != null) return rp;
  const pO = COUNTRY_PROPENSITY[o.country] ?? DEFAULT_PROPENSITY;
  const pD = COUNTRY_PROPENSITY[d.country] ?? DEFAULT_PROPENSITY;
  return (pO >= 0.8 && pD >= 0.8) ? INTL_CROSS_HIGH : INTL_CROSS_LOW;
}

// ─── Air captivity ─────────────────────────────────────────────────────────────
// Routes where flying is the only practical option carry far more traffic than
// gravity alone predicts (Jeju, Sapporo, Sydney–Melbourne, Jeddah–Riyadh...).
// Two flavours, and we take the MAX (they proxy the same thing — never stack):
//   1. isolated endpoints (islands / no ground link)  → up to CAPTIVITY_BOOST,
//      fading to 1 beyond ~7,000 km where every mode is air anyway.
//   2. domestic pairs in air-reliant countries (no rail, vast distances).

export const CAPTIVITY_BOOST      = 2.8;
/**
 * International pairs get a smaller island boost. Domestic resort islands
 * (Jeju, Sapporo, Hawaii) are captive corridors for their OWN country's
 * travelers; foreign visitors mostly route via the national gateways, so a
 * full 2.8x on e.g. Tokyo–Jeju would invent traffic that doesn't exist.
 */
export const CAPTIVITY_BOOST_INTL = 1.6;
export const CAPTIVITY_FULL_KM = 3000;
export const CAPTIVITY_ZERO_KM = 7000;

/** Airports with no practical ground link to their wider market. */
export const ISOLATED_AIRPORTS = new Set([
  'CJU', 'CTS', 'OKA', 'DPS',                       // Jeju, Sapporo, Okinawa, Bali
  'FUK',                                            // Kyushu — air owns Tokyo-Fukuoka (~90% share)
  'HNL', 'OGG', 'KOA', 'LIH', 'ITO',                // Hawaii
  'JNU', 'SIT', 'KTN', 'WRG', 'PSG', 'YAK', 'CDV',  // SE Alaska (no roads)
  'PER',                                            // Perth (isolated by distance)
]);

/** Island nations / territories with no external ground links. */
export const ISLAND_COUNTRIES = new Set([
  'NZ','TW','IS','MV','LK','MG','MU','SC','RE','KM','CV','ST','SH','FO',
  'CU','DO','JM','HT','BS','BB','AW','KY','CW','SX','AG','GD','KN','LC','VC',
  'DM','AI','VG','TC','GP','MQ','BQ','BL','BM','TT','PR','MT','CY',
  'FJ','PF','NC','VU','SB','WS','TO','KI','TV','NR','CK','PW','FM','MH','GU','AS','MP',
]);

function isIsolated(ap) {
  return ISOLATED_AIRPORTS.has(ap.code) || ISLAND_COUNTRIES.has(ap.country);
}

/**
 * Domestic air-reliance by country: how much domestic intercity travel funnels
 * into aviation (no rail network, hostile driving distances, archipelagos).
 * Baseline 1.0 = US-style (interstates + some rail). Default for unlisted: 1.2.
 */
export const AIR_RELIANT_DOMESTIC = {
  SA:2.4, AU:2.2, PG:2.2, PF:2.2, BS:2.0, ZA:1.9, VN:1.9, ID:1.9, PH:1.9,
  NZ:1.8, CD:1.8, FJ:1.8, MG:1.6, RU:1.6, GR:1.5, NO:1.5, CO:1.5,
  PE:1.5, CL:1.5, KZ:1.5, MN:1.5, IN:1.5, BR:1.4, AR:1.4, BO:1.4, AO:1.4,
  MM:1.4, CA:1.3, EC:1.3, MZ:1.3, ET:1.3, LA:1.3, JP:1.3, MX:1.2, PK:1.2,
  TR:1.1, US:1.0, GB:0.9, KR:0.9, ES:0.9, IT:0.9, CN:0.85, FR:0.8, DE:0.8,
  DK:0.8, AT:0.7, CH:0.6, BE:0.6, NL:0.6,
  // JP is 1.3 (not higher) because Shinkansen owns the Honshu corridors; the
  // huge air markets (Sapporo, Okinawa, Fukuoka) get the island boost instead.
};
export const DEFAULT_AIR_RELIANCE = 1.2;

/**
 * Ground-competition ramp for very short hops (< 200 km): nobody flies 120 km
 * when driving takes two hours. Applies only in countries with contiguous
 * road/rail networks — archipelago and fjord countries (ID, PH, GR, NO, NZ...)
 * are excluded because their sub-200 km hops are genuine overwater routes, as
 * are pairs touching an isolated airport (Hawaii inter-island, Alaska milk run).
 */
export const GROUND_RAMP_KM = 200;
const CONTIGUOUS_GROUND = new Set([
  'US','CA','MX','BR','AR','CN','IN','PK','BD','TR','SA','EG','ZA','NG','ET',
  'KE','RU','KZ','UA','PL','DE','FR','ES','IT','CZ','SK','HU','AT','CH','BE',
  'NL','RO','BG','RS','LT','LV','EE','BY','MD','DK','SE','KR','JP','VN','TH',
  'MY','AU','GB','IE','PT','MA','DZ','TN','IQ','IR','UZ','TM','AF','MN',
]);
function groundRampFactor(o, d, dist) {
  if (dist >= GROUND_RAMP_KM) return 1;
  if (isIsolated(o) || isIsolated(d)) return 1;
  if (!CONTIGUOUS_GROUND.has(o.country) || !CONTIGUOUS_GROUND.has(d.country)) return 1;
  const t = Math.max(0, (dist - 80) / (GROUND_RAMP_KM - 80));
  return 0.2 + 0.8 * t * t;
}

/**
 * Combined captivity/air-reliance multiplier for a pair.
 * max(islandCaptivity, domesticAirReliance) — see note above.
 */
export function captivityFactor(o, d, dist) {
  const domestic = o.country === d.country;
  let island = 1;
  if (isIsolated(o) || isIsolated(d)) {
    const boost = domestic ? CAPTIVITY_BOOST : CAPTIVITY_BOOST_INTL;
    const t = Math.max(0, Math.min(1,
      (CAPTIVITY_ZERO_KM - dist) / (CAPTIVITY_ZERO_KM - CAPTIVITY_FULL_KM)));
    island = 1 + (boost - 1) * t;
  }
  const reliance = domestic
    ? (AIR_RELIANT_DOMESTIC[o.country] ?? DEFAULT_AIR_RELIANCE)
    : 1;
  return Math.max(island, reliance);
}

/**
 * Base weekly one-way demand for a city pair at the reference price.
 * Airport populations are in millions (metro area).
 */
/**
 * Same-metro airport groups, kept as a derived view of data/metros.js for any
 * external consumer that still wants the raw code lists. The registry is the
 * single source of truth — edit metros.js, not this.
 */
export const METRO_GROUPS = METROS.map((m) => Object.keys(m.members));

/**
 * Two airports serve the same metro area when the metro registry says so, or as
 * a backstop when they sit within a few km of each other. Same-metro pairs
 * carry no real origin–destination air demand — nobody flies across town — so
 * their demand is suppressed entirely. Examples: JFK–EWR–LGA, LHR–LGW–LCY.
 *
 * The old city-string rule ("same country + same city field") is deliberately
 * GONE: it zeroed demand between same-NAME different-CITY pairs — Columbus OH
 * vs Columbus GA (CMH–CSG), the Norfolks (ORF–OFK), the Albanys (ALB–ABY), the
 * Augustas (AGS–AUG), the Watertowns (ART–ATY) and the three Greenvilles
 * (GSP/PGV/GLH). Every genuine shared-city metro is in the registry instead.
 * The distance backstop is deliberately small so genuine short water/island
 * hops (which have no road alternative) keep their demand.
 */
export const SAME_METRO_MAX_KM = 35;
export function isSameMetro(o, d, dist) {
  if (!o || !d) return false;
  if (o.code && d.code && sameMetroCodes(o.code, d.code)) return true;
  const km = dist != null ? dist : distanceKm(o, d);
  if (km >= SAME_METRO_MAX_KM) return false;
  // A water hop on the allow-list below is a real flight even inside the
  // backstop — Connemara to the Aran Islands is 17-19 km of Atlantic, and the
  // islands are 5-11 km apart. Registry metros above are never spared.
  return !(o.code && d.code && WATER_HOP_PAIRS.has(pairKey2(o.code, d.code)));
}

// ─── Surface-connected city pairs (H18) ───────────────────────────────────────
// Two DIFFERENT cities close enough that road or rail is the real way between
// them carry no meaningful air O&D — nobody books a 45 km flight when a train or
// a 40-minute drive exists. These are NOT "same metro": they price and pool as
// distinct cities for every OTHER route they fly (HKG keeps all its long-haul,
// SZX keeps all of its) — only the DIRECT hop between the two is suppressed.
//
// The 35 km same-metro backstop above is deliberately too tight to catch them
// (HKG–SZX 38 km, SIN–JHB 47 km, BWI–DCA 48 km, AMS–RTM 45 km, EDI–GLA 67 km…),
// and simply widening that backstop would wrongly kill genuine short WATER and
// ISLAND hops in the same band (Nantucket–Hyannis, Saba–St Maarten, Vancouver–
// Nanaimo) which have no road alternative and ARE real flights. So the rule is:
// suppress a sub-60 km different-city pair UNLESS it is an explicit water-hop
// exception below.
export const SURFACE_CONNECTED_MAX_KM = 65;

function pairKey2(a, b) { return a < b ? `${a}|${b}` : `${b}|${a}`; }

// Sub-65 km different-city pairs that ARE real flights because water or terrain
// leaves no road/rail link between them. Keyed by the two IATA codes sorted and
// joined '|'. Add a pair here to spare it from surface suppression.
// data-integrity-test.mjs re-derives the in-band different-city set and fails if
// a NEW unclassified pair appears, so this list cannot silently fall out of date.
export const WATER_HOP_PAIRS = new Set([
  pairKey2('ACK', 'HYA'), pairKey2('ACK', 'MVY'), pairKey2('HYA', 'MVY'), // Nantucket / Martha's Vineyard / Cape Cod
  pairKey2('AXA', 'SBH'), pairKey2('SAB', 'SBH'), pairKey2('SAB', 'SXM'), // NE Caribbean islands: Anguilla / St Barth /
  pairKey2('SAB', 'SKB'), pairKey2('SAB', 'AXA'),                         //   Saba / St Maarten / St Kitts
  pairKey2('MCD', 'PLN'), pairKey2('CIU', 'MCD'),                         // Mackinac Island, MI
  pairKey2('PSG', 'WRG'),                                                 // Petersburg / Wrangell, AK inside passage
  pairKey2('YCD', 'YVR'), pairKey2('YVR', 'YYJ'),                         // Georgia Strait: Vancouver / Nanaimo / Victoria
  pairKey2('EFL', 'ZTH'),                                                 // Kefalonia / Zakynthos (Ionian)
  pairKey2('KOI', 'WIC'),                                                 // Orkney / Wick
  pairKey2('BCD', 'ILO'),                                                 // Bacolod (Negros) / Iloilo (Panay)
  pairKey2('IAO', 'SUG'),                                                 // Siargao / Surigao
  pairKey2('BTH', 'TNJ'),                                                 // Batam / Tanjung Pinang (Riau islands)
  pairKey2('KOS', 'PQC'),                                                 // Sihanoukville / Phu Quoc island
  pairKey2('CUN', 'CZM'),                                                 // Cancún / Cozumel island
  pairKey2('SJU', 'VQS'),                                                 // San Juan / Vieques island
  pairKey2('HKG', 'MFM'), pairKey2('MFM', 'SZX'), pairKey2('HKG', 'ZUH'), // Pearl River estuary crossings
  pairKey2('TJS', 'TRK'),                                                 // Tarakan island / Tanjung Selor, Borneo
  pairKey2('ACE', 'FUE'),                                                 // Lanzarote / Fuerteventura (Canaries)
  pairKey2('GIB', 'TTU'),                                                 // Gibraltar / Tetouan across the Strait
  pairKey2('CAB', 'SZA'),                                                 // Cabinda exclave / Soyo (Congo river mouth)
  // Aran Islands (Galway Bay). NNR/inter-island hops sit INSIDE the 35 km
  // same-metro backstop, which isSameMetro also waives for pairs listed here.
  pairKey2('NNR', 'IOR'), pairKey2('NNR', 'IIA'), pairKey2('NNR', 'INQ'), // Connemara / Inishmore / Inishmaan / Inisheer
  pairKey2('IIA', 'IOR'), pairKey2('IIA', 'INQ'), pairKey2('INQ', 'IOR'), //   inter-island
  pairKey2('GWY', 'IOR'), pairKey2('GWY', 'IIA'), pairKey2('GWY', 'INQ'), // Galway / Aran Islands (Aer Arann's 1970 route)
]);

// True when o and d are different-city airports whose real link is surface
// transport (see the note above). Same-airport-complex and same-metro-registry
// pairs are handled by isSameMetro; this covers only the 35–65 km band
// (sub-35 km allow-listed hops are spared inside isSameMetro instead).
export function isSurfaceConnected(o, d, dist) {
  if (!o || !d || !o.code || !d.code || o.code === d.code) return false;
  const km = dist != null ? dist : distanceKm(o, d);
  if (km < SAME_METRO_MAX_KM || km >= SURFACE_CONNECTED_MAX_KM) return false;
  if (WATER_HOP_PAIRS.has(pairKey2(o.code, d.code))) return false;
  return true;
}

// ─── Duplicate-location airports ──────────────────────────────────────────────
// Two DISTINCT codes at (near-)identical coordinates — a data duplicate. DKR/DSS
// were the one case (both "Blaise Diagne Intl", 14.67,-17.07) until DKR became
// the old Léopold Sédar Senghor airport at its real site (2026-11-06); the table
// has none now. The route guards still reject any such pair, and
// data-integrity-test.mjs keeps the table free of them.
export const SAME_LOCATION_MAX_KM = 2;
export function isSameLocation(o, d, dist) {
  if (!o || !d || !o.code || !d.code || o.code === d.code) return false;
  const km = dist != null ? dist : distanceKm(o, d);
  return km < SAME_LOCATION_MAX_KM;
}

// ─── Metro-level demand endpoints ─────────────────────────────────────────────
// A multi-airport metro is priced as ONE demand endpoint: the largest member
// mass and the strongest member attractiveness stand in for the whole metro.
// Priced at the members' shared data rather than any single field's, so
// baseCityPairDemand(EWR, LGW) === baseCityPairDemand(JFK, LHR): one member
// pair per metro pair, one market. The tick then runs ONE share fight over that
// market for all member pairs (see the metro pre-pass in simulation.js) —
// which is what kills the old N-airport-pairs × full-metro-demand duplication.

/** Cached member airport records per metro id (data never changes at runtime). */
const _metroMembersCache = new Map();
function metroMemberRecords(metro) {
  let recs = _metroMembersCache.get(metro.id);
  if (!recs) {
    recs = Object.keys(metro.members)
      .map((code) => getAirport(code))
      .filter(Boolean);
    _metroMembersCache.set(metro.id, recs);
  }
  return recs;
}

/** Demand mass of a metro: its heaviest member (masses are metro-wide already). */
function metroDemandMass(metro, domesticPair) {
  let best = 0;
  for (const ap of metroMemberRecords(metro)) {
    const m = getDemandMass(ap, domesticPair);
    if (m > best) best = m;
  }
  return best;
}

/** Attractiveness of a metro: its strongest member profile. */
function metroDemandMultiplier(metro) {
  let best = 0;
  for (const ap of metroMemberRecords(metro)) {
    const m = demandMultiplier(ap.code);
    if (m > best) best = m;
  }
  return best;
}

// ─── Demand model v2 (2026-10, new worlds only) ────────────────────────────────
// Benchmarked against real O&D (Tailwinds tools/demand-audit/ — us-od-bench.mjs: every
// contiguous-US city pair in the DOT Consumer Airfare Report, true O&D from the
// DB1B ticket sample; au-od-data.mjs: BITRE Australian city pairs), the classic
// gravity model made 4.4x the real US domestic market — small cities 7-15x too
// big, short hops worse — while Australia came out at about half its real size.
// Four mechanisms the classic model lacks, each fitted to that data
// (Tailwinds tools/demand-audit/fit-v2.mjs):
//
//   1. Driving. In car-centric countries (US, Australia) people drive trips of
//      several hours that the classic model only ceded below 200 km. Measured
//      in driving TIME (real road times, data/demandV2Roads.js), so a mountain
//      pass or a long way round counts for what it is.
//   2. Catchment leakage. A small US airport near a much bigger one loses a
//      share of its residents to it — Charlottesville flies from Dulles. The
//      share fades with distance and with how lopsided the two are.
//   3. City size. Below a reference size, US endpoints generate fewer trips
//      per head than the classic √mass implies (per-end exponent > 0.5).
//   4. Drive-to tourism. Visitors to a mainland US resort (Orlando, Las Vegas)
//      mostly arrive by car: their mass weighs less than an island resort's.
//   plus a domestic level per country, and population fixes for airports that
//   carried their whole metro's population twice (Tampa + St. Pete...).
//
// Everything outside those countries is untouched until there is data for it.
// The fitted correction C is applied as C^realism: realism 1 would match the
// data; the game uses 2/3 ("mostly realistic" — regional flying stays viable).
//
// The version is a property of the WORLD, set from state like the fare index:
// a world created with tickConfig.demandModel = 2 or 3 (3, "Demand model v3"
// below, is the default for new worlds — worldService.createWorld) bakes it
// into every airline at join and keeps it for life; worlds created before v2
// carry no flag and stay classic for life. All
// callers price through baseCityPairDemand, so one module-level switch (which
// clears the pair memo) moves every screen and the tick together. Ported from
// Tailwinds (same code, same fitted parameters and data files — see its
// tools/demand-audit/).

export const DEMAND_MODEL_CLASSIC = 1;
// v3 (2026-10-30): v2 plus the rest of the world — see "Demand model v3" below.
// A v2 game stays v2 for life; only a game started after v3 shipped runs it.
// v4 (2026-11-06, docs/game-audit-2026-11-06.md R1 + R2): v3's demand tables
// unchanged, plus two rules about how that demand is SOLD —
//   • schedule demand: frequency sells seats even on a route you fly alone
//     (scheduleConvenience below), and frequency share wins passengers
//     super-proportionally on a contested pair (the S-curve, demand.js);
//   • earned pricing headroom: the yield choke starts later for an airline
//     with a protected market or a strong hub at either end, and falls off
//     less steeply (nwrYieldChokeFactor).
// Every `>= 3` test in the engine treats v4 as v3, so pair demand, seasons and
// the airport-market table are v3's. Only a game started after v4 runs it.
export const DEMAND_MODEL_LATEST = 4;
let _demandModel = DEMAND_MODEL_CLASSIC;

/** Whether a state.demandModel value names a non-classic model this build knows. */
export function isDemandModel(v) { return v === 2 || v === 3 || v === 4; }

/** Demand model v4's selling rules (schedule demand, earned pricing headroom) are live. */
export function scheduleDemandOn() { return _demandModel >= 4; }

/** Set the live demand model from a game's state.demandModel (absent = classic). */
export function setDemandModel(v) {
  const next = isDemandModel(v) ? v : DEMAND_MODEL_CLASSIC;
  // v4 worlds rent gates flat with a volume discount (data/airports.js); the
  // knob rides the demand model so every caller that sets one sets both.
  setGateRentV4(next >= 4);
  if (next === _demandModel) return;
  _demandModel = next;
  // Pair demand differs by model, so each model keeps its own memo table.
  // (This used to CLEAR the one shared memo — and a server ticking a classic
  // world and a v3 world in turn threw the whole table away on every switch.)
  usePairDemandMemoFor(next);
}
export function getDemandModel() { return _demandModel; }

/** Fitted v2 parameters — fitted in the Tailwinds repo (tools/demand-audit/fit-v2.mjs). */
export const DEMAND_V2 = {
  realism: 2 / 3,
  // Car-centric countries: the drive ramp and domestic level apply to their
  // domestic pairs; size, leakage and visitor weight to their endpoints.
  driveCountries: ['US', 'AU'],
  endpointCountries: ['US'],
  // Fitted 2026-10-29 at realism 1 (fit-v2.mjs: DOT 2025Q2–2026Q1 + BITRE to
  // 2026-07, traffic-weighted Tobit). floor and radiusKm sit on their bounds.
  // Drive ramp on DRIVING TIME (OSRM car-profile hours — conservative, about
  // 20% slower than real traffic; the fit absorbs that), not distance.
  drive:  { startH: 1.0, fullH: 8.94, floor: 0.02, shape: 2.33 },
  size:   { refMass: 4.7, exp: 0.631 },
  leak:   { radiusKm: 300, strength: 0.631 },
  visitorWeight: 0.39,
  level:  { US: 1.07, AU: 1.87 },
  // Demand population for airports that carried a metro's population twice
  // (each half of a shared catchment gets its own share, summing to the metro).
  popOverride: {
    TPA: 2.3, PIE: 1.0,   // Tampa Bay 3.3M
    PHX: 4.0, AZA: 1.1,   // Phoenix 5.1M (Mesa Gateway serves the East Valley)
    MCO: 2.2, SFB: 0.5,   // Orlando 2.7M
    ORF: 1.3, PHF: 0.5,   // Hampton Roads 1.8M
    SEA: 3.2, PAE: 0.8,   // Seattle 4.0M (Everett = Snohomish County)
    APA: 0.2,             // Centennial — a Denver-metro GA field, not a second Denver
    DVN: 0.05,            // Davenport — Quad Cities is served by MLI
    HRL: 0.2,             // Harlingen shares the Rio Grande Valley with BRO
  },
  // Tasmania has no ground link to the mainland: no drive ramp across Bass Strait.
  extraIsolated: ['HBA', 'LST', 'DPO'],
  // Mountain resorts and national-park gateways: the road in is a winter pass
  // or a long mountain drive, so people fly even short hops (Denver–Aspen is
  // 160 km) and don't drive to the big airport instead. No drive ramp on their
  // pairs and no leakage. (DOT: Jackson Hole ran ~8x short of real without it.)
  mountainResorts: ['ASE', 'EGE', 'HDN', 'MTJ', 'JAC', 'SUN', 'TEX', 'MMH', 'BZN', 'FCA', 'DRO', 'CEZ', 'COD', 'WYS'],
  // Corridors: regions whose INTERNAL short-haul flying the drive ramp gets
  // wrong, for reasons no distance or driving time captures — California's
  // traffic and missing rail, the Northwest's mountain passes and dense
  // commuter network, the Texas Triangle shuttles; the Northeast Corridor's
  // trains and Florida's drive-everywhere culture the other way. A pair with
  // both ends in one corridor takes its fitted factor (data/demandV2Factors.js).
  // Listed by airport; metro members count as their metro.
  // ── Fares and flight costs (2026-10) ──────────────────────────────────────
  // Real US domestic economy fares (DOT Table 6, taxes and first class taken
  // out — tools/demand-audit/fit-fares.mjs) are nearly FLAT with distance:
  // ~$120 + $37 per 1,000 km, where the classic reference is $70 + $78. A v2
  // game prices every DOMESTIC pair (any country) on that curve, at realism;
  // international pairs keep the classic ladder.
  fares: { base: 119.8, perKm: 0.0372 },
  // Real flights pay a fixed chunk of fuel and crew time on every departure —
  // taxi, take-off, climb, approach — and spend it on the clock. The classic
  // per-km burn is an AVERAGE over a type's typical mission, so v2 splits it:
  // each sector costs as if it were (cruise share × km + takeoffKm) long, the
  // cruise share chosen so a pivotKm sector (the typical mission for that size
  // of aircraft) costs exactly what it does today. Short hops get dearer, long
  // stages a little cheaper, nothing at the typical mission moves. taxiH is
  // the extra gate-to-gate time per sector, on the block-hour clock.
  flight: {
    'Turboprop':    { pivotKm: 400,  takeoffKm: 200, taxiH: 0.30 },
    'Regional Jet': { pivotKm: 700,  takeoffKm: 280, taxiH: 0.35 },
    'Narrow Body':  { pivotKm: 1200, takeoffKm: 330, taxiH: 0.40 },
    'Wide Body':    { pivotKm: 6000, takeoffKm: 450, taxiH: 0.45 },
    'Double Deck':  { pivotKm: 8000, takeoffKm: 500, taxiH: 0.50 },
    'Supersonic':   { pivotKm: 5500, takeoffKm: 600, taxiH: 0.50 },
  },
  // Freighters share one category, so they step by payload like their turnarounds.
  freighterFlight: [
    { maxTonnes: 20,       pivotKm: 800,  takeoffKm: 250, taxiH: 0.35 },
    { maxTonnes: 50,       pivotKm: 1500, takeoffKm: 330, taxiH: 0.40 },
    { maxTonnes: 130,      pivotKm: 5000, takeoffKm: 450, taxiH: 0.45 },
    { maxTonnes: Infinity, pivotKm: 7000, takeoffKm: 500, taxiH: 0.50 },
  ],
  corridors: {
    california:   ['LAX', 'BUR', 'LGB', 'SNA', 'ONT', 'SFO', 'OAK', 'SJC', 'SMF', 'SAN', 'PSP', 'SBA', 'SBP', 'SMX', 'FAT', 'VIS', 'BFL', 'MRY', 'STS', 'MOD', 'CIC', 'RDD', 'ACV', 'CLD', 'IYK', 'MMH'],
    northwest:    ['SEA', 'PAE', 'BLI', 'PDX', 'EUG', 'MFR', 'RDM', 'OTH', 'LMT', 'PDT', 'GEG', 'PSC', 'YKM', 'EAT', 'PUW', 'ALW', 'LWS', 'BOI'],
    texas:        ['DFW', 'DAL', 'IAH', 'HOU', 'AUS', 'SAT'],
    // Rail-dominated New York–Philadelphia–Washington (Boston–New York stays a
    // strong air market despite Amtrak, so Boston is not in it).
    northeast:    ['JFK', 'LGA', 'EWR', 'HPN', 'ISP', 'PHL', 'BWI', 'DCA', 'IAD'],
    florida:      ['MIA', 'FLL', 'PBI', 'MCO', 'SFB', 'TPA', 'PIE', 'SRQ', 'RSW', 'PGD', 'APF', 'JAX', 'DAB', 'MLB', 'VRB', 'GNV'],
  },
};

const _v2Cache = { leak: new Map(), endpoint: new Map(), sets: null, corridor: null };
/** The v2 corridor a pricing node (metro primary or lone airport) belongs to, or null. */
export function v2CorridorOf(code) {
  if (!_v2Cache.corridor) {
    _v2Cache.corridor = new Map();
    for (const [name, codes] of Object.entries(DEMAND_V2.corridors)) {
      for (const c of codes) { const mt = metroOf(c); _v2Cache.corridor.set(mt ? mt.primary : c, name); }
    }
  }
  return _v2Cache.corridor.get(code) ?? null;
}
/** Test/fit seam: call after mutating DEMAND_V2. */
export function resetDemandV2Caches() { _v2Cache.leak.clear(); _v2Cache.endpoint.clear(); _v2Cache.sets = null; _v2Cache.corridor = null; clearPairDemandMemo(); }
function v2Sets() {
  if (!_v2Cache.sets) {
    _v2Cache.sets = {
      drive: new Set(DEMAND_V2.driveCountries),
      endpoint: new Set(DEMAND_V2.endpointCountries),
      isolated: new Set(DEMAND_V2.extraIsolated),
      mountain: new Set(DEMAND_V2.mountainResorts),
    };
  }
  return _v2Cache.sets;
}
function v2Isolated(ap) { return isIsolated(ap) || v2Sets().isolated.has(ap.code); }

/** v2 demand mass of one airport: population fixes + drive-to visitor weight. */
function v2AirportMass(ap, domesticPair) {
  if (ap.effectivePop != null) return ap.effectivePop;
  const pop = DEMAND_V2.popOverride[ap.code] ?? ap.population ?? 0;
  // The drive-to visitor weight was fitted on domestic trips (visitors who
  // came by car); v3 keeps it off international pairs, whose visitors flew.
  const vw = (v2Sets().endpoint.has(ap.country) && !v2Isolated(ap) && (domesticPair || _demandModel < 3))
    ? DEMAND_V2.visitorWeight : TOURISM_VISITOR_WEIGHT;
  return pop
    + (ap.visitors ?? 0) * vw
    + (domesticPair ? (ap.domesticVisitors ?? 0) * TOURISM_VISITOR_WEIGHT : 0)
    + (ap.gateway ?? 0) * GATEWAY_WEIGHT;
}
function v2EndpointMass(ap, metro, domesticPair) {
  if (!metro) return v2AirportMass(ap, domesticPair);
  let best = 0;
  for (const m of metroMemberRecords(metro)) { const x = v2AirportMass(m, domesticPair); if (x > best) best = x; }
  return best;
}
function v1EndpointMass(ap, metro, domesticPair) {
  return metro ? metroDemandMass(metro, domesticPair) : getDemandMass(ap, domesticPair);
}

let _leakNodes = null;
function leakNodes() {
  if (!_leakNodes) {
    const seen = new Set();
    _leakNodes = [];
    for (const ap of AIRPORTS) {
      const metro = metroOf(ap.code);
      const node = metro ? (getAirport(metro.primary) ?? ap) : ap;
      if (seen.has(node.code)) continue;
      seen.add(node.code);
      _leakNodes.push({ ap: node, metro });
    }
  }
  return _leakNodes;
}

/**
 * Share of a US endpoint's residents who fly from it rather than drive to a
 * bigger airport: 1 - strength x max over bigger same-country mainland airports
 * within radiusKm of (1 - mass_i/mass_j)(1 - km/radiusKm). Needs mass_j >= 2x.
 */
function v2Leak(ap, metro) {
  const hit = _v2Cache.leak.get(ap.code);
  if (hit !== undefined) return hit;
  let worst = 0;
  if (!v2Isolated(ap) && !v2Sets().mountain.has(ap.code)) {
    const R = DEMAND_V2.leak.radiusKm;
    const mi = v2EndpointMass(ap, metro, true);
    for (const { ap: b, metro: mb } of leakNodes()) {
      if (b.code === ap.code || b.country !== ap.country || v2Isolated(b)) continue;
      const km = distanceKm(ap, b);
      if (km >= R) continue;
      const mj = v2EndpointMass(b, mb, true);
      if (mj < 2 * mi) continue;
      const x = (1 - mi / mj) * (1 - km / R);
      if (x > worst) worst = x;
    }
  }
  const v = 1 - Math.min(0.95, DEMAND_V2.leak.strength) * worst;
  _v2Cache.leak.set(ap.code, v);
  return v;
}

/**
 * Estimated driving time in hours between two airports (data/demandV2Roads.js:
 * a fit to real OSRM drive times, ~12% error, one road factor per airport).
 */
export function v2DriveHours(po, pd, dist) {
  return ROAD_ALPHA * Math.pow(Math.max(dist, 1), ROAD_BETA) * (ROAD_FACTORS[po.code] ?? 1) * (ROAD_FACTORS[pd.code] ?? 1) / 60;
}

function v2FlightParams(type) {
  if (type?.freighter) {
    const t = type.payloadTonnes ?? 0;
    return DEMAND_V2.freighterFlight.find((b) => t <= b.maxTonnes);
  }
  return DEMAND_V2.flight[type?.category] ?? DEMAND_V2.flight['Narrow Body'];
}

/**
 * Distance one sector is BILLED at for fuel and crew (see DEMAND_V2.flight):
 * the flown km in a classic game; in v2, cruise share × km + the fixed
 * take-off-and-climb chunk. Every fuel/crew cost site multiplies by this
 * instead of the raw distance, so the planner, the tick, rivals and charters
 * all agree.
 */
export function sectorCostKm(type, km) {
  if (_demandModel < 2 || !(km > 0)) return km;
  const { pivotKm, takeoffKm } = v2FlightParams(type);
  return km * (pivotKm - takeoffKm) / pivotKm + takeoffKm;
}

/** Extra gate-to-gate hours per sector (taxi, climb, approach): 0 in a classic game. */
export function sectorTaxiHours(type) {
  return _demandModel >= 2 ? v2FlightParams(type).taxiH : 0;
}

/** Drive ramp (domestic pairs in drive countries): floor at startH hours of driving -> 1 at fullH. */
export function v2DriveRamp(po, pd, dist) {
  const { startH, fullH, floor, shape } = DEMAND_V2.drive;
  const h = v2DriveHours(po, pd, dist);
  if (h >= fullH) return 1;
  const t = Math.max(0, (h - startH) / (fullH - startH));
  return floor + (1 - floor) * Math.pow(t, shape);
}

/**
 * Full-strength v2 correction for a pair priced at metro primaries po/pd
 * (metros mO/mD or null). The caller raises it to DEMAND_V2.realism.
 */
/**
 * One endpoint's share of the correction: its mass fix (under the gravity sqrt,
 * like every endpoint term) times, in endpoint countries, its size and leakage
 * factors. Pure in (airport, domestic-or-not), so cached — the tick asks for
 * tens of thousands of pairs over a few hundred airports.
 */
function v2EndpointTerm(ap, metro, domestic) {
  const key = (domestic ? ap.code + '|d' : ap.code + '|i') + _demandModel;
  const hit = _v2Cache.endpoint.get(key);
  if (hit !== undefined) return hit;
  const m2 = v2EndpointMass(ap, metro, domestic), m1 = v1EndpointMass(ap, metro, domestic);
  let t = m1 > 0 && m2 > 0 ? Math.sqrt(m2 / m1) : 1;
  // City size and leakage were fitted on domestic trips; v3 applies them there
  // only (v2 also applied them to an endpoint's international pairs).
  if (v2Sets().endpoint.has(ap.country) && (domestic || _demandModel < 3)) {
    const { refMass, exp } = DEMAND_V2.size;
    if (m2 < refMass) t *= Math.pow(Math.max(m2, 0.005) / refMass, exp);
    t *= v2Leak(ap, metro);
  }
  _v2Cache.endpoint.set(key, t);
  return t;
}

export function demandV2Correction(po, pd, mO, mD, dist) {
  const sets = v2Sets();
  const domestic = po.country === pd.country;
  let c = v2EndpointTerm(po, mO, domestic) * v2EndpointTerm(pd, mD, domestic);
  if (domestic && sets.drive.has(po.country)) {
    const driveable = !v2Isolated(po) && !v2Isolated(pd) && !sets.mountain.has(po.code) && !sets.mountain.has(pd.code);
    if (driveable) c *= v2DriveRamp(po, pd, dist) / groundRampFactor(po, pd, dist);
    c *= DEMAND_V2.level[po.country] ?? 1;
  }
  // Per-airport calibration (data/demandV2Factors.js, fitted to real domestic
  // O&D by Tailwinds tools/demand-audit/fit-airports.mjs): what the gravity terms can't
  // see about one airport — a sprawling catchment, a big university, a thin
  // local economy. Domestic pairs only, because that is what it was fitted on.
  if (domestic) {
    c *= (V2_AIRPORT_FACTORS[po.code] ?? 1) * (V2_AIRPORT_FACTORS[pd.code] ?? 1);
    const corridor = v2CorridorOf(po.code);
    if (corridor && corridor === v2CorridorOf(pd.code)) c *= V2_CORRIDOR_FACTORS[corridor] ?? 1;
  }
  if (_demandModel >= 3) c *= demandV3Correction(po, pd, domestic);
  return c;
}

// ─── Demand model v3 (2026-10-30, new games/worlds only) ─────────────────────
// v2 calibrated the US and Australia. v3 extends the same idea to every region
// with published route traffic (tools/demand-audit/v3/: Eurostat airport pairs
// for the EU/EEA/CH/TR, UK CAA, US DOT T-100 international, BITRE international,
// and the domestic statistics of Brazil, Canada, Mexico, India and Japan), as a
// further correction on top of v2 — still C^realism, still the classic formula
// underneath:
//   * an airport factor for every airport in a newly covered region (all its
//     pairs), and for US / Australian airports on their INTERNATIONAL pairs
//     (v2's factors already calibrate their domestic ones);
//   * a link factor per country pair — the domestic level of a new country,
//     and the international pull between two countries, holiday flows above all
//     (northern Europe to the Mediterranean and the Canaries, North America to
//     the Caribbean and Mexico). Shrunk toward 1 where the data is thin; 1 for
//     any pair of countries with no data.
// Tables are generated (src/data/demandV3Factors.js). Also v3: v2's US
// size/leakage/visitor terms are domestic-only (see v2EndpointTerm).
const V2_FACTOR_COUNTRIES = new Set(['US', 'AU']);
export const linkKey = (a, b) => (a < b ? a + '|' + b : b + '|' + a);
// Countries whose data covers only DOMESTIC routes (Japan: MLIT publishes no
// international airport pairs) — their factors stay on domestic pairs.
const DOMESTIC_FACTOR_COUNTRIES = new Set(['JP']);
const v3FactorApplies = (ap, domestic) => (domestic
  ? !V2_FACTOR_COUNTRIES.has(ap.country)
  : !DOMESTIC_FACTOR_COUNTRIES.has(ap.country));
function demandV3Correction(po, pd, domestic) {
  // A US / Australian airport's v3 factor is for its INTERNATIONAL pairs (v2's
  // factors already calibrate its domestic ones); a Japanese airport's for its
  // domestic ones; everyone else's for all of them.
  const fo = V3_AIRPORT_FACTORS[po.code], fd = V3_AIRPORT_FACTORS[pd.code];
  let c = 1;
  if (fo != null && v3FactorApplies(po, domestic)) c *= fo;
  if (fd != null && v3FactorApplies(pd, domestic)) c *= fd;
  return c * (V3_LINK_FACTORS[linkKey(po.country, pd.country)] ?? 1);
}

// ── Memo for baseCityPairDemand ───────────────────────────────────────────────
// The function below is a pure function of two airport codes over static module
// data: airport records, metros, country tables, coefficients. Nothing about the
// game clock enters it — demand GROWTH over the years is applied separately, by
// pairDemandGrowth() at the call sites — so the answer for a pair never changes
// within a process, and caching it cannot freeze a growing market.
//
// It is also the single hottest function in the weekly tick. Profiled at 279
// routes (2026-09-08, the Discord report of a laggy 1991 Tailwinds save): 38% of
// tick self-time, because buildOwnMetalConnections asks it about every pair of
// spokes at every hub — ~38,000 calls a week for a single 279-spoke hub,
// re-deriving the same gravity model from the same constants every time. The
// server pays this for every world it ticks, so the memo is worth more here than
// in the single-player build, and it is shared across worlds on the same
// demand model.
//
// The store is a triangle of rows indexed by the airports' positions in the
// catalogue: row i holds the answer for every airport after i, as doubles, and
// is allocated the first time airport i is asked about. NaN = not computed yet.
//
// It used to be a Map keyed on the two codes, capped at 200,000 pairs and
// cleared wholesale at the cap. That was sized for the 279-spoke hub above
// (38,000 pairs). Live worlds grew past it: one 1,672-spoke hub is 1.4 MILLION
// pairs, so the memo emptied itself seven times inside a single tick and the
// gravity model was re-derived for every pair, every week and every click
// (measured 2026-11-10: two thirds of that airline's weekly projection). The
// triangle cannot thrash — its ceiling is the catalogue, ~2.3 million pairs,
// ~18 MB, and only an airline that really flies everywhere gets near it — and
// a read is two index lookups, with no key string to build.
//
// The answer does depend on ONE thing outside the two codes: the demand model
// (classic, v2, v3 … — set per world by setDemandModel). Each model has its own
// triangle, switched in when the model changes, so a server ticking worlds on
// different models keeps every table warm.
let _pairIndex = null;                    // Map(code -> position in AIRPORTS)
const _pairRowsByModel = new Map();       // demand model -> rows
let _pairRows = [];                       // the live model's: _pairRows[i][j - i - 1] for i < j
_pairRowsByModel.set(_demandModel, _pairRows);
function usePairDemandMemoFor(model) {
  let rows = _pairRowsByModel.get(model);
  if (!rows) { rows = []; _pairRowsByModel.set(model, rows); }
  _pairRows = rows;
}
function pairIndexOf(code) {
  if (_pairIndex === null) {
    _pairIndex = new Map();
    // First record wins, as getAirport's index and AIRPORTS.find agree on.
    AIRPORTS.forEach((a, i) => { if (!_pairIndex.has(a.code)) _pairIndex.set(a.code, i); });
  }
  return _pairIndex.get(code);
}

/** Identity of the live gravity-demand table: it changes whenever the demand
 *  model or the demand world does, so a cache built from baseCityPairDemand
 *  can key on it (network.js connections geometry). */
export function pairDemandMemoToken() { return _pairRows; }

/** Test seam — the suite asserts the memo does not change any answer. */
export function clearPairDemandMemo() { _pairRowsByModel.clear(); usePairDemandMemoFor(_demandModel); }

/** Test seam — how many pairs are held right now. */
export function pairDemandMemoSize() {
  let n = 0;
  for (const row of _pairRows) if (row) for (let k = 0; k < row.length; k++) if (row[k] === row[k]) n++;
  return n;
}

export function baseCityPairDemand(originCode, destCode) {
  // Symmetric: every endpoint term enters as a product under the same sqrt and
  // distance is symmetric, so one cell serves both directions.
  const io = pairIndexOf(originCode);
  const id = pairIndexOf(destCode);
  // An unknown code is 0 from the function itself; an airport paired with
  // itself is its own same-metro 0. Neither is worth a cell.
  if (io === undefined || id === undefined || io === id) return computeBaseCityPairDemand(originCode, destCode);
  const i = io < id ? io : id;
  const k = (io < id ? id : io) - i - 1;
  let row = _pairRows[i];
  if (row === undefined) {
    row = new Float64Array(AIRPORTS.length - i - 1).fill(NaN);
    _pairRows[i] = row;
  }
  const hit = row[k];
  if (hit === hit) return hit;
  const value = computeBaseCityPairDemand(originCode, destCode);
  row[k] = value;
  return value;
}

function computeBaseCityPairDemand(originCode, destCode) {
  const o = getAirport(originCode);
  const d = getAirport(destCode);
  if (!o || !d) return 0;
  // No real O&D demand between two airports serving the same metro area, or
  // between two different cities linked by road/rail (a sub-65 km surface hop).
  // (Checked on the REAL airports — the primaries of two different metros are
  // never same-metro, and same-metro members must short-circuit before pricing.)
  const odDist = distanceKm(o, d);
  if (isSameMetro(o, d, odDist) || isSurfaceConnected(o, d, odDist)) return 0;

  // Price the pair at the metro primaries: every member pair of the same metro
  // pair must return the SAME total market. Distance, country, captivity and
  // border all use the primaries so the total is exactly member-independent.
  const mO = metroOf(originCode);
  const mD = metroOf(destCode);
  const po = mO ? getAirport(mO.primary) ?? o : o;
  const pd = mD ? getAirport(mD.primary) ?? d : d;
  const dist = distanceKm(po, pd);

  // Demand mass generalises population: it adds tourism + national-gateway pull for
  // airports that population alone under-rates. `effectivePop` overrides stay intact,
  // and any airport without the new fields keeps mass === population (no change).
  // Metro endpoints take their heaviest member's mass (each member already
  // carried the metro-wide figure) and their strongest member's attractiveness.
  const domesticPair = po.country === pd.country;
  const popO = mO ? metroDemandMass(mO, domesticPair) : getDemandMass(o, domesticPair);
  const popD = mD ? metroDemandMass(mD, domesticPair) : getDemandMass(d, domesticPair);

  // Business/leisure attractiveness multiplier — cities that are strong corporate
  // or tourism destinations generate more demand than population alone implies.
  const multO = mO ? metroDemandMultiplier(mO) : demandMultiplier(originCode);
  const multD = mD ? metroDemandMultiplier(mD) : demandMultiplier(destCode);

  // Metro demand lift. Benchmarked against metro-AGGREGATED real O&D (sum over
  // member airport pairs — bench.mjs `metroX` column), pairs between big
  // multi-airport metros systematically undershot at 0.44–0.60: a metro that
  // needed five airports built generates more travel than even its largest
  // member's mass implies. Each side contributes sqrt(lift), like every other
  // endpoint factor under the gravity sqrt. Single-airport endpoints lift 1.

  // Country propensity-to-fly: full strength on international pairs, softened
  // on domestic ones (see COUNTRY_PROPENSITY). Enters under the sqrt so the
  // effective pair factor is sqrt(pO·pD).
  const domestic = domesticPair;
  let pO = COUNTRY_PROPENSITY[po.country] ?? DEFAULT_PROPENSITY;
  let pD = COUNTRY_PROPENSITY[pd.country] ?? DEFAULT_PROPENSITY;
  if (domestic) {
    pO = Math.pow(pO, DOMESTIC_PROPENSITY_EXP);
    pD = Math.pow(pD, DOMESTIC_PROPENSITY_EXP);
  }

  // Border friction (1.0 domestic), air-captivity boost, short-hop ground ramp —
  // all at the primaries, so member pairs cannot disagree about the total.
  const border  = borderFactor(po, pd);
  const captive = captivityFactor(po, pd, dist);
  const ground  = groundRampFactor(po, pd, dist);

  // Gravity model with softened distance decay (exponent 1.1 vs. the classic 1.5).
  // The gentler exponent reflects that above ~5,000 km there are no alternatives to
  // flying, so demand doesn't decay as steeply as in short-haul markets where trains
  // and driving compete. (Audited 2026-07 — the distance curve matched real long-haul
  // vs short-haul ratios well and was deliberately left unchanged.)
  //
  // Multiplier 1,900 calibrated against real-world 2025 O&D benchmarks
  // (docs/DEMAND_MODEL_AUDIT.md; 47 pairs, geometric-mean model/real ≈ 1.0).
  // Reference points (one-way pax/wk, total market across all carriers):
  //   GMP-CJU  (451 km, captive island + 13M visitors)   → ~104,000  (real ~111,000)
  //   HND-CTS  (819 km, captive island)                  → ~105,000  (real ~91,000)
  //   JED-RUH  (853 km, SA air-reliant domestic)         →  ~66,000  (real ~73,000)
  //   SGN-HAN  (1,160 km, VN air-reliant + gateway mass) →  ~84,000  (real ~75,000)
  //   ORD-LGA  (1,177 km)                                →  ~21,000  (real ~24,000)
  //   JFK-LAX  (3,975 km)                                →  ~16,600  (real ~23,000)
  //   JFK-LHR  (5,540 km, US-GB affinity 0.85)           →  ~15,400  (real ~21,000)
  //   SIN-LHR  (10,880 km)                               →  ~11,300  (real ~9,700)
  //   DAC-DEL  (1,426 km, low propensity + IN-BD 0.45)   →   ~3,500  (real ~2,400)
  const lift = Math.sqrt((mO?.lift ?? 1) * (mD?.lift ?? 1));

  const raw = (Math.sqrt(popO * multO * pO * popD * multD * pD) * 1900 * border * captive * ground * lift)
      / Math.pow(1 + dist / 3000, 1.1);
  // Demand model v2 (new worlds only — see "Demand model v2" above): a
  // correction on top of the classic figure, never a different formula, so a
  // classic world prices every pair exactly as it always has.
  if (_demandModel >= 2) return Math.round(raw * Math.pow(demandV2Correction(po, pd, mO, mD, dist), DEMAND_V2.realism));
  return Math.round(raw);
}

/** Distance in km between two airport codes. Returns 0 if either unknown. */
export function routeDistance(originCode, destCode) {
  const o = getAirport(originCode);
  const d = getAirport(destCode);
  return o && d ? Math.round(distanceKm(o, d)) : 0;
}

/**
 * Market reference price for a route ($ one-way, economy).
 * Players can price above or below this — demand adjusts via elasticity.
 */
// ── World fare index (New World Restrictions) ────────────────────────────────
// Scales the whole reference-fare ladder for a world. Restricted worlds run at
// 0.85 — same demand, 15% lower prices — which is the lever that moves margins,
// because the gap is in the fare-to-cost ratio rather than in any missing cost
// line (a leased 737-800 at 85% load runs 62.5% costs; real carriers run 92-97%).
//
// Scaling the REFERENCE rather than realised revenue matters: the demand model
// prices elasticity off playerPrice / referencePrice, so moving both together
// leaves demand untouched and simply lowers the whole ladder. Cutting revenue
// directly would show players a fare they don't actually receive.
//
// Module-scoped rather than threaded because referencePrice() is a pure
// (origin, dest) function called from ~12 sites across the demand model,
// competitor AI, encroachment, positioning and network layers — none of which
// carry world context. gameReducer sets this from state on EVERY action and the
// reducer is synchronous, so no two airlines can interleave.
//
// KNOWN LIMIT: server code that calls referencePrice OUTSIDE the reducer (rival
// view building) reads whatever the last reducer call set. Harmless while every
// world in a process shares an index; revisit if restricted and classic worlds
// are ever ticked in the same process without a reducer call in between.
// The index restricted worlds run at.
//
// CALIBRATION (learned the hard way, 2026-07-29). A fare cut does NOT lower
// margins by its own size — it multiplies the BREAK-EVEN LOAD FACTOR by 1/f,
// because costs don't fall with fares. Measured on a real Old Metal route
// (757-200, DFW-JFK, 2,235 km, no catering):
//
//   fareIndex   margin at full load   break-even load
//     1.00            16.5%                82.5%
//     0.95            12.1%                86.9%
//     0.90             7.3%                91.7%
//     0.85             1.8%                97.1%   <- shipped first, far too deep
//
// At 0.85 the player was flying 98.9% load with fares 30% over reference and
// clearing 2%: every route below 97% load lost money.
//
// SETTLED AT 0.95 — a flat 5% trim, identical for every airline in the world.
//
// It has to be flat. A fare index is a MARKET price: every airline flying
// JFK-LAX faces the same reference, so an index that varies by who is asking is
// incoherent. (A maturity ramp was tried and scrapped for exactly this.)
//
// Know what a flat revenue cut does, because it is not symmetric. At margin m,
// a cut of c leaves 1 - (1-m)/(1-c):
//
//   airline at   4% margin  ->   -1.1% after a 5% cut
//   airline at  10% margin  ->   +5.3%
//   airline at  15% margin  ->  +10.5%
//   airline at  33% margin  ->  +29.5%
//
// It is deliberately SMALL now. The trim used to carry the whole burden of
// pulling mature margins down, which it could never do without killing startups
// — it is flat, so it bites hardest exactly where margins are thinnest. The
// labour seniority scale (data/labor.js) does that job properly: it targets
// maturity by construction and cannot be dodged by re-pricing. The trim is now
// just a light thumb on the scale that says "this world is tighter", and the two
// together land a mature carrier near 15%:
//
//   airline age    seniority    mature margin (with this 5% trim)
//        0            x1.00          29.7%
//       10            x1.63          23.4%
//       20+           x2.50          14.6%
//
// So it bites hardest on thin operators and softest on fat ones. It lands softer
// still on a big airline because ~12.8% of a mature carrier's revenue is
// ANCILLARY (bags, seats, catering upsell), which no fare index touches — a
// "5% fare cut" is a 4.4% revenue cut for them.
//
// The practical read: this makes a restricted world unforgiving of a badly
// configured airline (four-class cabins and full catering on short-haul will not
// survive it) while a well-run one keeps a real, thinner margin. That is the
// intent. Watch a live world before moving it — and note it is SEEDED INTO
// AIRLINE STATE AT JOIN, so tickConfig alone will not move existing players.
// Use tools/rebase-world-fare-index.mjs to retune a live world.
//
// Tunable per world via tickConfig.fareIndex, but note it is SEEDED INTO AIRLINE
// STATE AT JOIN — changing tickConfig alone will not move existing players.
// Use tools/rebase-world-fare-index.mjs to retune a live world.
export const NWR_FARE_INDEX = 0.95;

let _fareIndex = 1;

// ── Era world epoch (ERA_MODE_PLAN.md §3.3) ──────────────────────────────────
// Module-scoped for the same reason as _fareIndex: pairDemandGrowth's ~12 call
// sites carry no world context. gameReducer sets it from state on EVERY action
// (and humanRivals re-derives it before building rival views), so the value in
// effect always belongs to the world being computed.
let _eraStartYear = null;

/** Set (or clear, with null) the active world's era start year. */
export function setEraStartYear(v) {
  _eraStartYear = Number.isInteger(v) ? v : null;
}

/** The era start year currently in effect (null = classic world). */
export function getEraStartYear() { return _eraStartYear; }

// The world's CALENDAR year (start year + years elapsed), or null in a classic
// world. Distinct from _eraStartYear: the AI aircraft pickers in models/demand.js
// need "what is on the market NOW", not "what year did this world begin".
let _eraCalendarYear = null;
export function setEraCalendarYear(v) { _eraCalendarYear = Number.isInteger(v) ? v : null; }
export function getEraCalendarYear() { return _eraCalendarYear; }

/** Set the active world's fare index (1 = classic). Clamped to a sane band. */
export function setFareIndex(v) {
  const n = Number(v);
  _fareIndex = (Number.isFinite(n) && n > 0.25 && n <= 2) ? n : 1;
}

/** The fare index currently in effect. */
export function getFareIndex() { return _fareIndex; }

// ─── NWR yield choke (monopoly pricing has a ceiling) ─────────────────────────
//
// WHY: Headwinds has no AI encroachment — competition is humans only — so on a
// lightly-populated world every route is a monopoly. Elasticity alone
// ((ref/price)^2 leisure) can't discipline pricing when the city-pair pool is
// 3-10x a small airline's seats: the fare equilibrium ("raise fares until the
// post-elasticity pool shrinks to my capacity") lands at 1.3-3x reference with
// the aircraft still full. Real airlines can't live there because a rival
// undercuts within a season; this choke stands in for that missing rival.
//
// Above a threshold ratio of reference, demand takes an extra exp(-k·overage)
// penalty on top of elasticity. The threshold scales with quality — a genuinely
// premium product (quality 100) earns pricing headroom to 1.25x reference,
// a mediocre one gets 1.10x. Below the threshold the factor is exactly 1, so
// startups pricing at or near reference feel literally nothing.
//
//   pool vs seats     old fare equilibrium     with choke
//        3x                 ~1.7x ref           ~1.18x ref
//       10x                 ~3.0x ref           ~1.23x ref
//
// Module-scoped like _fareIndex, set from state at the same choke points
// (reducer top, providers, humanRivals). Off (false) in classic worlds, where
// priceChokeFactor must return bit-identical values — asserted by test and by
// the golden master.
export const NWR_CHOKE_THRESHOLD_BASE = 1.10;  // quality <= 50
export const NWR_CHOKE_THRESHOLD_MAX  = 1.25;  // quality 100
export const NWR_CHOKE_STEEPNESS      = 15;
// Demand model v4: a softer fall-off past the threshold. With 15, a fare 20%
// past it kept 5% of its travellers and pricing was a wall; at 8 it keeps 20%,
// so an airline that has EARNED headroom (pricingHeadroom below) can live a
// little above it, and one that has not still cannot hold a monopoly premium.
export const NWR_CHOKE_STEEPNESS_V4   = 8;

let _nwrYieldChoke = false;

/** Enable/disable the restricted-world yield choke (set from state, like the fare index). */
export function setNwrYieldChoke(on) { _nwrYieldChoke = on === true; }
export function getNwrYieldChoke() { return _nwrYieldChoke; }

/**
 * Extra demand multiplier for pricing above the quality-scaled threshold.
 * Exactly 1 when the choke is off, or at/below the threshold.
 * @param {number} ratio    price / reference for the class being priced
 * @param {number} quality  offer quality score 0-100 (headroom scales with it)
 */
export function nwrYieldChokeFactor(ratio, quality = 50, headroom = 0) {
  if (!_nwrYieldChoke) return 1;
  const v4 = _demandModel >= 4;
  const thr = nwrChokeThreshold(quality) + (v4 ? Math.max(0, Number(headroom) || 0) : 0);
  return ratio > thr ? Math.exp(-(v4 ? NWR_CHOKE_STEEPNESS_V4 : NWR_CHOKE_STEEPNESS) * (ratio - thr)) : 1;
}

// ─── Schedule demand (demand model v4) ────────────────────────────────────────
//
// Before v4 a route flown alone sold the same seats at two flights a week as at
// three a day: frequency only entered the share fight between carriers. Real
// travellers do not work like that — a business traveller who cannot get there
// and back in a day drives, takes the train, calls instead, or does not go;
// leisure travellers care less, and long-haul travellers expect once a day at
// most. That is why airlines fight with frequency and why a 4-a-week A380 is
// the wrong answer on LAX–SFO.
//
// scheduleConvenience(f) is the share of a pair's travellers a timetable of f
// one-way departures a week can serve, NORMALISED TO DAILY: exactly 1.0 at 7 a
// week, below 1 for less than daily, above 1 (capped) for more — frequent
// shuttles stimulate demand. Shape: floor + (1 − floor)(1 − e^(−f/k)), with k
// (the frequency at which the schedule stops mattering) falling with distance:
// a short business hop wants several a day, a long-haul flight once a day.
//
//   business, 500 km  : 1/wk 0.69 · 4/wk 0.87 · 7/wk 1.00 · 14/wk 1.19 · 21+/wk 1.25
//   leisure,  500 km  : 1/wk 0.85 · 4/wk 0.95 · 7/wk 1.00 · 14/wk 1.06 · 21/wk 1.08
//   business, 10000 km: 1/wk 0.64 · 4/wk 0.90 · 7/wk 1.00 · 14/wk 1.05
export const SCHEDULE_DEMAND = {
  business: { floor: 0.45 },
  leisure:  { floor: 0.75 },
  // k by sector length (km → departures/week), interpolated linearly between.
  kBusiness: [[0, 10], [800, 10], [3000, 5], [8000, 3]],
  leisureKScale: 0.6,          // leisure's k as a fraction of business's
  cap: 1.25,
  dailyFrequency: 7,
};

function _scheduleK(distKm) {
  const pts = SCHEDULE_DEMAND.kBusiness;
  const d = Math.max(0, Number(distKm) || 0);
  if (d >= pts[pts.length - 1][0]) return pts[pts.length - 1][1];
  for (let i = 1; i < pts.length; i++) {
    if (d <= pts[i][0]) {
      const [d0, k0] = pts[i - 1], [d1, k1] = pts[i];
      return k0 + (k1 - k0) * ((d - d0) / Math.max(1, d1 - d0));
    }
  }
  return pts[pts.length - 1][1];
}

function _scheduleRaw(f, floor, k) {
  return floor + (1 - floor) * (1 - Math.exp(-Math.max(0, f) / k));
}

/**
 * Share of a pair's travellers (normalised to a daily service = 1) that a
 * timetable of `weeklyFrequency` one-way departures can serve. Exactly 1 when
 * demand model v4 is off, so every older world is untouched.
 * @param {number} weeklyFrequency  one-way departures a week (all carriers, or one)
 * @param {'business'|'leisure'} segment
 * @param {number} distKm  sector length
 */
export function scheduleConvenience(weeklyFrequency, segment, distKm) {
  if (_demandModel < 4) return 1;
  const kB = _scheduleK(distKm);
  const isBiz = segment === 'business';
  const k = isBiz ? kB : kB * SCHEDULE_DEMAND.leisureKScale;
  const floor = isBiz ? SCHEDULE_DEMAND.business.floor : SCHEDULE_DEMAND.leisure.floor;
  const f = Number(weeklyFrequency);
  const raw = _scheduleRaw(Number.isFinite(f) ? f : SCHEDULE_DEMAND.dailyFrequency, floor, k);
  const daily = _scheduleRaw(SCHEDULE_DEMAND.dailyFrequency, floor, k);
  return Math.min(SCHEDULE_DEMAND.cap, raw / daily);
}

/**
 * The price/reference ratio above which the NWR choke starts biting, for an
 * offer of the given quality (1.10x at quality ≤ 50, rising to 1.25x at 100).
 * Exported so pricing screens can warn BEFORE a fare lands past it — the choke
 * is exp(-15·overage), so +50% on a reference fare keeps ~0.25% of demand.
 */
export function nwrChokeThreshold(quality = 50) {
  const q = Math.max(0, Math.min(100, Number(quality) || 50));
  return NWR_CHOKE_THRESHOLD_BASE +
    (NWR_CHOKE_THRESHOLD_MAX - NWR_CHOKE_THRESHOLD_BASE) * Math.max(0, (q - 50) / 50);
}

// ─── NWR load-factor realism (spill + weekly variance) ────────────────────────
//
// WHY: every route simulator fills seats with a flat min(demand, capacity), so
// the moment weekly demand exceeds weekly seats the airline banks EVERY seat —
// 100.0% load factor, forever, in both directions. Real airlines sit at ~83%
// system LF *while* their best flights sell out, because demand arrives per
// departure / per day / per direction and you size for the peak: Friday is
// full, Tuesday is 60%. A weekly demand pool erases that entirely, and it is
// the single biggest term in mature margins running 3-4x reality (revenue per
// aircraft ~$122M/yr vs a real $25-40M). No cost rate fixes that — the per-unit
// costs are already right; the denominator is inflated.
//
// THE MODEL, applied only in restricted worlds:
//
//   1. A structural ceiling: only NWR_LF_CEILING of weekly seats are
//      *achievable*, representing day-of-week peaking and directional
//      imbalance that more demand never cures.
//   2. Spill against that ceiling: per-departure demand is treated as
//      Normal(D, NWR_DEMAND_CV·D) and the seats sold are E[min(N, C)] via the
//      standard normal loss function — closed form, no RNG, replay-safe.
//      Deep-oversubscribed routes asymptote to the ceiling; a route at
//      demand ≈ capacity lands ~87%; a 60%-LF route loses well under a point.
//      It only bites full aircraft — the progressive lever the flat fare trim
//      never was.
//   3. Weekly variance: a deterministic per-route-per-week jitter of up to
//      ±NWR_LF_JITTER in either direction, hashed from (route key, absolute
//      week). No Math.random() — the same state replays to the same bytes on
//      client, server and golden master. A sold-out route breathes between
//      ~92.6% and ~97.4% instead of pinning at a constant.
//
// Classic worlds never attach the jitter field, so their simulation path is
// byte-identical to before — asserted by test and by the golden master.
export const NWR_LF_CEILING = 0.95;
export const NWR_LF_JITTER  = 0.025;
// Per-departure demand spread (coefficient of variation). 0.30 put a
// demand-equals-capacity route at 85.4%, which read as too harsh; 0.25 lands
// parity at ~87% and leaves the oversubscribed asymptote (~95%) unchanged.
export const NWR_DEMAND_CV  = 0.25;

/** Standard normal pdf. */
const _phi = (z) => Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);

/** Standard normal cdf (Abramowitz–Stegun 7.1.26, |err| < 1.5e-7). */
function _Phi(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 +
               t * (-1.821255978 + t * 1.330274429))));
  const p = 1 - _phi(Math.abs(z)) * poly;
  return z >= 0 ? p : 1 - p;
}

/**
 * Expected seats sold when demand ~ Normal(demand, cv·demand) meets a hard
 * capacity `cap`: E[min(X, cap)] = D − σ·L(z), L(z) = φ(z) − z·(1 − Φ(z)).
 * Always ≤ min(demand, cap); ≈ demand when demand ≪ cap.
 */
export function expectedCarried(demand, cap, cv = NWR_DEMAND_CV) {
  const D = Math.max(0, Number(demand) || 0);
  const C = Math.max(0, Number(cap) || 0);
  if (D <= 0 || C <= 0) return 0;
  const sigma = cv * D;
  if (sigma <= 0) return Math.min(D, C);
  const z = (C - D) / sigma;
  const loss = _phi(z) - z * (1 - _Phi(z));
  return Math.max(0, Math.min(C, D - sigma * loss));
}

/**
 * Deterministic weekly jitter in [1 − NWR_LF_JITTER, 1 + NWR_LF_JITTER],
 * keyed on (route key, absolute week) via FNV-1a. Same inputs → same factor
 * on every machine, so optimistic client apply, server replay and the golden
 * master all agree.
 */
export function weeklyLoadJitter(routeKey, absWeek) {
  const s = `${routeKey}|${Math.floor(Number(absWeek) || 0)}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // FNV-1a alone clusters: for near-identical keys ("r|31" vs "r|32") the
  // difference never leaves the low bits, and the division below reads the
  // HIGH bits — every week lands at ~0.5 and nothing varies. A murmur3-style
  // finalizer avalanches the low bits across the whole word.
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  const u = (h >>> 0) / 0xffffffff;          // [0, 1]
  return 1 - NWR_LF_JITTER + 2 * NWR_LF_JITTER * u;
}

/**
 * The factor a route's demand should be scaled by under the NWR load model:
 * spill against the achievable ceiling, times this week's jitter, never
 * exceeding physical capacity. Returns 1 when the model is off (no jitter
 * attached) so classic worlds are untouched.
 */
export function nwrDemandScale(demand, capacity, jitter) {
  if (jitter == null) return 1;               // model off — classic world
  const D = Math.max(0, Number(demand) || 0);
  const C = Math.max(0, Number(capacity) || 0);
  if (D <= 0 || C <= 0) return 1;
  const carried = expectedCarried(D, C * NWR_LF_CEILING) * jitter;
  return Math.min(carried, C) / D;
}

export function referencePrice(originCode, destCode) {
  const o = getAirport(originCode);
  const d = getAirport(destCode);
  if (!o || !d) return Math.round(200 * _fareIndex);
  const dist = distanceKm(o, d);
  // Reference fares trimmed 8% below baseline to tighten yields and make
  // sustained profitability harder (was −5%, originally +10%).
  // Demand model v2: domestic pairs move toward the real fare curve (see
  // DEMAND_V2.fares), by the same realism as demand. A classic world, and every
  // international pair, keep the classic ladder to the dollar.
  if (_demandModel >= 2 && o.country === d.country) {
    const classic = (80 + dist * 0.09) * 0.87;
    const real = DEMAND_V2.fares.base + DEMAND_V2.fares.perKm * dist;
    return Math.round(classic * Math.pow(real / classic, DEMAND_V2.realism) * _fareIndex);
  }
  return Math.round((80 + dist * 0.09) * 0.87 * _fareIndex);
}

// ─── Market capitalisation ─────────────────────────────────────────────────────

/**
 * Founder share count every airline is incorporated with.
 *
 * This is no longer "the" share count — since the capital-markets rework each
 * airline carries its OWN count in `state.equity.shares`, which share issuance
 * and buybacks move. TOTAL_SHARES remains the universal starting value (and the
 * migration default for saves written before `state.equity` existed), so it is
 * still the right fallback wherever a share count is missing.
 *
 * Deliberately kept at 100M for every airline, new and migrated: a uniform
 * founder count means share prices are directly comparable inside a world with
 * no per-world configuration, no reverse-split migration, and no need for stock
 * splits later (a $12.75M startup opens near $0.13 and a mature $2.7B carrier
 * lands near $27 — a realistic range for a whole airline's life).
 */
export const TOTAL_SHARES = 100_000_000;

/** Scale factor for packing a per-share dollar figure into an integer score. */
export const SVPS_SCALE = 10_000;

/**
 * Equity block for a NEWLY INCORPORATED airline: private, and entirely closely
 * held. There is no tradable float until it lists — GO_PUBLIC creates one by
 * issuing new shares on top of the founder block — and a private airline has no
 * traded share price, so it takes no place in the standings until it does.
 */
export function emptyEquity() {
  return {
    shares:               TOTAL_SHARES,  // shares outstanding
    // Founder block — the part NOT publicly traded. All of it, to begin with.
    founderShares:        TOTAL_SHARES,
    isPublic:             false,
    cumDividendsPerShare: 0,             // lifetime dividends per share ($)
    ipoWeek:              null,          // absolute week of listing
    offeringsThisYear:    0,             // secondary-offering throttle (per game year)
    buybacksThisYear:     0,             // buyback throttle (per game year)
    buybacksEver:         0,             // ever returned capital? (better offering price)
    dividendPolicy:       0,             // payout ratio of trailing-quarter profit
  };
}

/**
 * Equity block for an airline that PREDATES the capital-markets rework.
 *
 * Those airlines were already trading against a fixed 100M-share float, so they
 * migrate as listed, with the default free float already in public hands. That is
 * what keeps a live world's market working through the deploy and keeps the
 * standings order unchanged at migration time — see tools/backfill-equity.mjs.
 */
export function migratedEquity() {
  return {
    ...emptyEquity(),
    isPublic:      true,
    founderShares: Math.round(TOTAL_SHARES * (1 - STOCK_MARKET.DEFAULT_FREE_FLOAT_PCT)),
  };
}

/** Shares outstanding for an airline state / rival payload, with safe fallback. */
export function sharesOf(x) {
  const n = Number(x?.equity?.shares ?? x?.shares);
  return Number.isFinite(n) && n > 0 ? n : TOTAL_SHARES;
}

/**
 * Shareholder Value Per Share — the world leaderboard metric.
 *
 * SVPS = share price + lifetime dividends per share.
 *
 * Market cap measures how BIG an airline got, which is why it rewarded raising
 * capital and punished ever returning it (a dividend or a buyback spends cash,
 * so it shrinks the cap and therefore the old score). SVPS measures value
 * created per unit of ownership instead, so issuing shares only wins if the
 * capital out-earns the dilution, buybacks win when the stock is cheap, and
 * dividends are rank-neutral by construction via the add-back term.
 *
 * Because every airline is incorporated with the same founder share count and
 * the same starting capital, SVPS is equivalent to a total-return index on a
 * common base — a late joiner starts where everyone started and simply has less
 * time to compound.
 */
export function svpsOf(x) {
  const price = Number(x?.sharePrice);
  const divs  = Number(x?.equity?.cumDividendsPerShare ?? x?.cumDividendsPerShare ?? 0);
  return (Number.isFinite(price) ? price : 0) + (Number.isFinite(divs) ? divs : 0);
}

/** SVPS packed as an integer for the standings table (ten-thousandths of $1). */
export function svpsScore(svps) {
  const n = Math.round((Number.isFinite(svps) ? svps : 0) * SVPS_SCALE);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Valuation model v2 — tunable constants (single source of truth; the stock
 * market plan and any balance work reference these names).
 */
export const VALUATION = {
  BOOK_WEIGHT:       0.85,     // fraction of net book value the market credits
  FLEET_NAV_WEIGHT:  0.90,     // owned-fleet NAV haircut (illiquid asset)
  BOOK_FLOOR:        0.40,     // fair value never drops below 40% of net book
  // Earnings multiple band. Real airlines are the lowest-multiple, most cyclical
  // sector there is (P/E 6-10, EV/Sales well under 1.5). The old 12 + (-5..+15)
  // + (0..+5) band topped out at 32x, which meant every extra $100k/week of
  // profit added ~$166M of market cap — one good route was worth a quarter
  // billion. Band is now 5..13.
  PE_BASE:           8,
  PE_GROWTH_SPAN:    3,        // growth contributes -3..+3
  PE_REP_SPAN:       2,        // reputation contributes 0..+2
  // Hard backstop: the earnings term can never exceed this multiple of
  // annualized revenue, so a valuation cannot run away from the actual
  // business however implausible the margin. This is the single change that
  // kills the money printer (a 53%-net-margin carrier re-rates ~8x down).
  EARNINGS_SALES_CAP: 1.20,
  // Lazy-balance-sheet penalty: cash beyond what an airline of this size would
  // sensibly hold is credited at a fraction of face value. Idle cash stops
  // being free market cap, which is what gives buybacks and dividends a reason
  // to exist. Never applied to cold valuations (revenueHint 0) or below the
  // floor, so startup capital is never treated as idle.
  IDLE_CASH_REV_FRAC: 0.20,    // "sensible" = 20% of annualized revenue...
  IDLE_CASH_FLOOR:   25_000_000,  // ...but never less than $25M
  IDLE_CASH_WEIGHT:  0.25,     // excess credited at 25c on the dollar
  MIN_EARNINGS_WEEKS: 4,       // earnings ignored entirely below this much history
  EARNINGS_CONF_POW: 2,        // quadratic confidence ramp — short records barely count
  LOSS_MULTIPLE:     4,        // distressed multiple on annualized losses
  CONVERGENCE:       0.30,     // weekly convergence toward fair value
  // Weekly move band, applied to the published market cap before noise. 8% is
  // the RESTING band — enough to stop a single-week windfall or a loan draw from
  // teleporting the price. It is deliberately NOT a hard governor: a flat 8%
  // meant an airline whose fair value had genuinely re-rated (a startup that
  // compounds 100x in three game years is normal here) could never catch up —
  // the print stayed pinned to the ramp, sometimes two orders of magnitude below
  // fair value, which made the share price carry no information about the
  // business and let rivals buy a stake for a rounding error. The band now
  // WIDENS with the size of the gap (see moveClampFor), so ordinary weeks are
  // unchanged and a real re-rating converges in weeks instead of years.
  WEEKLY_MOVE_CLAMP: 0.08,     // resting band: max ±move per week (before noise)
  MOVE_CLAMP_MAX:    0.35,     // widest catch-up band, however far off the print is
  MOVE_CLAMP_GAP_POW: 0.5,     // band scales with gap^this (sqrt: gentle, unbounded input)
  NOISE_PCT:         0.035,    // ±3.5% weekly noise band
  MIN_MARKET_CAP:    500_000,  // absolute floor ($), regardless of size
  // Asset-proportional equity floor. A flat $500k floor is meaningless for an
  // airline that owns aircraft: a leveraged startup whose debt exceeds its
  // credited assets has a NEGATIVE net book for its first weeks, so both
  // fair-value terms go negative and it pins at $500k — which, against the 100M
  // founder share count, is a $0.0050 share price. It then teleports by two
  // orders of magnitude the week the earnings term switches on. Floor the
  // valuation at a fraction of GROSS assets instead (what the airline owns,
  // before what it owes), so a real balance sheet keeps a real, if distressed,
  // equity value and the price never has to climb out of a hole it should never
  // have been in. Distressed equity is cheap, not free.
  ASSET_FLOOR_FRAC:  0.08,     // equity floor = 8% of gross assets
};

/**
 * Weekly move band for the published market cap, given how far the print sits
 * from fair value.
 *
 *   gap  1x  ->  8.0%   (an ordinary week — behaviour is unchanged)
 *   gap  2x  -> 11.3%
 *   gap  4x  -> 16.0%
 *   gap 10x  -> 25.3%
 *   gap 19x+ -> 35.0%   (MOVE_CLAMP_MAX)
 *
 * The gap is measured symmetrically (a print 10x too HIGH widens the band just
 * as much as one 10x too low) so a collapse reprices as fast as a re-rating.
 *
 * @param {number} prevMarketCap  last week's published cap
 * @param {number} fairValue      this week's fair value
 * @returns {number} max fractional move for the week, before noise
 */
export function moveClampFor(prevMarketCap, fairValue) {
  const V = VALUATION;
  const p = Number(prevMarketCap), f = Number(fairValue);
  if (!(p > 0) || !(f > 0)) return V.WEEKLY_MOVE_CLAMP;
  const gap = Math.max(f / p, p / f);
  return Math.min(V.MOVE_CLAMP_MAX,
                  V.WEEKLY_MOVE_CLAMP * Math.pow(gap, V.MOVE_CLAMP_GAP_POW));
}

/**
 * Republish price and cap after the SHARE COUNT changes (IPO, secondary
 * offering, buyback).
 *
 * Why this exists: the published market cap is a smoothed, path-dependent series
 * (converge + clamp + noise), but a share issue changes the divisor INSTANTLY.
 * Without rebasing the cap in the same step, selling 25% of the company divided
 * the price by 1.333 while the cap could only climb its weekly band, so a raise
 * cost ~17% of the share price on the spot — and, since the leaderboard ranks on
 * value per share, cost the player rank for doing something value-neutral. The
 * cash the market just handed over is added to the cap at face value at the same
 * instant the shares appear, so a raise moves the price only by its discount
 * (and a buyback only by its premium), which is the honest per-share result.
 *
 * @param {object} prev              airline state (reads marketCap)
 * @param {object} p
 * @param {number} p.shares          share count AFTER the action
 * @param {number} [p.cashDelta]     cash the company received (+) or paid out (−)
 * @returns {{ marketCap: number, sharePrice: number }}
 */
export function repriceForShareChange(prev, { shares, cashDelta = 0 }) {
  const base = Number(prev?.marketCap);
  const cap  = Math.max(
    VALUATION.MIN_MARKET_CAP,
    (Number.isFinite(base) && base > 0 ? base : 0) + (Number(cashDelta) || 0),
  );
  const n = Number(shares) > 0 ? Number(shares) : TOTAL_SHARES;
  return { marketCap: cap, sharePrice: cap / n };
}

/**
 * Outstanding balance of a loan book (present-value of remaining payments —
 * the same math REPAY_LOAN and the weekly tick use). Pure over the engine's
 * loan shape: { interestRate (annual), weeklyPayment, weeksRemaining }.
 */
export function loanOutstanding(loans) {
  let total = 0;
  for (const loan of loans ?? []) {
    const n = loan.weeksRemaining ?? 0;
    if (n <= 0) continue;
    const weeklyRate = (loan.interestRate ?? 0) / 52;
    total += weeklyRate > 0
      ? Math.round(loan.weeklyPayment * (1 - Math.pow(1 + weeklyRate, -n)) / weeklyRate)
      : Math.round((loan.weeklyPayment ?? 0) * n);
  }
  return total;
}

/**
 * Compute market capitalisation and share price for an airline (valuation v2).
 *
 * Fundamentals: net book value (cash + discounted fleet NAV + stock portfolio
 * − outstanding debt) plus an earnings component (annualized trailing profit ×
 * a growth/quality P/E, scaled by a history-confidence ramp). The published
 * price then CONVERGES toward that fair value — clamped to ±20% a week, with a
 * small noise term — instead of teleporting, so single-week windfalls, loan
 * draws, and asset shuffles can't spike the price (or the leaderboard, or the
 * stock market) in one tick.
 *
 * Backward compatible: called with only (profitHistory, cash, qualityScore) it
 * returns the pure fair value (no smoothing) — used for cold valuations such
 * as save-load fallbacks and acquisition pricing.
 *
 * @param {number[]} profitHistory  Weekly profit figures, most-recent last (up to last 12 used).
 * @param {number}   cash           Current cash balance.
 * @param {number}   [qualityScore] 0–100 quality/reputation score; defaults to 50.
 * @param {object}   [extras]
 * @param {number}   [extras.fleetNAV]       Depreciated value of OWNED aircraft ($).
 * @param {number}   [extras.debt]           Outstanding loan balance ($) — see loanOutstanding().
 * @param {number}   [extras.portfolioValue] Mark-to-market value of stock held in rivals ($).
 * @param {number}   [extras.prevMarketCap]  Last week's market cap — enables convergence/clamp.
 * @param {number}   [extras.noise]          Pre-rolled noise fraction (e.g. ±0.015). Multiplayer
 *                                           passes a server-seeded value; solo rolls locally.
 * @param {number}   [extras.revenueHint]    Recent avg weekly revenue ($) — stabilises the growth
 *                                           denominator and the loss-cliff interpolation width, and
 *                                           sets the idle-cash threshold + earnings sales cap.
 * @param {number}   [extras.marketFactor]   World market overlay (see marketValuationFactor);
 *                                           1 = neutral. Defaults to 1 for cold valuations.
 * @param {number}   [extras.shares]         Shares outstanding, for the share-price divisor.
 *                                           Defaults to TOTAL_SHARES (the founder count).
 * @returns {{ marketCap: number, sharePrice: number, peMultiple: number|null,
 *             annualizedProfit: number|null, growthRate: number|null,
 *             fairValue: number, netBook: number }}
 */
export function computeMarketCap(profitHistory, cash, qualityScore = 50, extras = {}) {
  const {
    fleetNAV = 0, debt = 0, portfolioValue = 0,
    prevMarketCap = null, noise = 0, revenueHint = 0, marketFactor = 1,
    shares = TOTAL_SHARES,
  } = extras;
  const V = VALUATION;

  // ── Net book value: what the airline is worth if it stopped flying ──────────
  // Cash counts at face value up to a sensible working balance; anything beyond
  // that is idle and credited at IDLE_CASH_WEIGHT. Skipped entirely when there's
  // no revenue signal (cold valuations, brand-new airlines) so the 3-argument
  // call path and fresh saves are unaffected.
  const rawCash    = cash ?? 0;
  const annualRev  = Math.max(0, revenueHint) * 52;
  const idleFloor  = annualRev > 0
    ? Math.max(V.IDLE_CASH_REV_FRAC * annualRev, V.IDLE_CASH_FLOOR)
    : Infinity;
  const creditedCash = rawCash > idleFloor
    ? idleFloor + V.IDLE_CASH_WEIGHT * (rawCash - idleFloor)
    : rawCash;

  // Gross assets — everything the airline OWNS, before what it owes. This is the
  // base for the asset-proportional floor below; net book (which subtracts debt)
  // is what the valuation itself is built on.
  const grossAssets = Math.max(0, creditedCash)
                    + V.FLEET_NAV_WEIGHT * Math.max(0, fleetNAV)
                    + Math.max(0, portfolioValue);

  const netBook = creditedCash
                + V.FLEET_NAV_WEIGHT * Math.max(0, fleetNAV)
                + Math.max(0, portfolioValue)
                - Math.max(0, debt);

  // The floor this airline's equity cannot print below: the absolute minimum, or
  // a fraction of its gross assets, whichever is larger (see ASSET_FLOOR_FRAC).
  const valueFloor = Math.max(V.MIN_MARKET_CAP, V.ASSET_FLOOR_FRAC * grossAssets);

  const weeks = (profitHistory ?? []).slice(-12);

  let peMultiple = null, annualizedProfit = null, growthRate = null, earningsValue = 0;
  if (weeks.length >= V.MIN_EARNINGS_WEEKS) {
    const trailingAvg = weeks.reduce((s, p) => s + p, 0) / weeks.length;
    annualizedProfit  = Math.round(trailingAvg * 52);

    // Confidence ramp (quadratic, min 4 weeks): a young airline is valued on
    // book, not on (a few good weeks) × 52 × P/E — earnings only dominate once
    // there's a real record. 4wks → 0.11, 6wks → 0.25, 12wks → 1.0.
    const confidence = Math.pow(weeks.length / 12, V.EARNINGS_CONF_POW);

    // Growth: recent 6 weeks vs the prior window, with the denominator floored
    // (5% of weekly revenue, min $50k) so a near-zero prior can't explode it.
    const recentSlice = weeks.slice(-6);
    const priorSlice  = weeks.slice(0, Math.max(0, weeks.length - 6));
    const recentAvg   = recentSlice.reduce((s, p) => s + p, 0) / recentSlice.length;
    const priorAvg    = priorSlice.length > 0
      ? priorSlice.reduce((s, p) => s + p, 0) / priorSlice.length
      : 0;
    const growthDenom = Math.max(Math.abs(priorAvg), 0.05 * Math.max(0, revenueHint), 50_000);
    growthRate = Math.max(-1, Math.min(1, (recentAvg - priorAvg) / growthDenom));

    // P/E multiple: base 8, growth bonus (−3..+3), quality bonus (0..+2) → 5..13.
    const growthBonus     = Math.max(-V.PE_GROWTH_SPAN,
                                     Math.min(V.PE_GROWTH_SPAN, growthRate * V.PE_GROWTH_SPAN));
    const reputationBonus = (Math.max(0, Math.min(100, qualityScore)) / 100) * V.PE_REP_SPAN;
    peMultiple            = V.PE_BASE + growthBonus + reputationBonus;

    // Smooth the profitable↔loss cliff: the effective multiple interpolates
    // from LOSS_MULTIPLE (deep loss) to full P/E (solid profit) across a band
    // of ±4 weeks' revenue, so crossing zero re-rates over several weeks
    // instead of stepping 5× → 30× in one tick. Continuous at zero by
    // construction (earnings term is 0 there regardless of multiple).
    const band = Math.max(4 * Math.max(0, revenueHint), 1_000_000);
    const t    = Math.max(0, Math.min(1, (annualizedProfit + band) / (2 * band)));
    const mult = V.LOSS_MULTIPLE + (peMultiple - V.LOSS_MULTIPLE) * t;

    earningsValue = annualizedProfit * mult * confidence;

    // Sales backstop: however good the margin, the earnings term is capped at a
    // multiple of actual revenue. Only bites on the upside — a loss-making
    // carrier keeps its full (negative) earnings term.
    if (earningsValue > 0 && annualRev > 0) {
      earningsValue = Math.min(earningsValue, V.EARNINGS_SALES_CAP * annualRev);
    }
  }

  // ── Fair value, market-adjusted and floored ────────────────────────────────
  // marketFactor is the world's shared sentiment/fuel overlay (see
  // marketValuationFactor) — one number every airline in the world is multiplied
  // by, so sector-wide drawdowns exist and a rising price can mean the market
  // rose rather than that you did well.
  const fairValue = Math.max(
    Math.max(0, marketFactor) * Math.max(
      V.BOOK_WEIGHT * netBook + earningsValue,
      V.BOOK_FLOOR * netBook,
    ),
    valueFloor,
  );

  // ── Path-dependent price: converge, clamp, noise ───────────────────────────
  // Without a previous cap (cold valuation) the fair value is published as-is.
  let marketCap;
  if (Number.isFinite(prevMarketCap) && prevMarketCap > 0) {
    const target  = prevMarketCap + V.CONVERGENCE * (fairValue - prevMarketCap);
    const band    = moveClampFor(prevMarketCap, fairValue);
    const clamped = Math.min(
      prevMarketCap * (1 + band),
      Math.max(prevMarketCap * (1 - band), target),
    );
    const n = Math.max(-V.NOISE_PCT, Math.min(V.NOISE_PCT, Number.isFinite(noise) ? noise : 0));
    // NOTE the floor here is the ABSOLUTE one, not the asset-aware valueFloor.
    // The asset floor belongs to fair value — it says what the business is worth.
    // Applying it to the PUBLISHED cap as well would let it jump the move clamp
    // (buy a fleet, gross assets leap, the floor drags the print past its band in
    // one tick), which is the same class of defect as the one this file fixes. The
    // print converges up to a floored fair value inside the band like anything else.
    marketCap = Math.max(clamped * (1 + n), V.MIN_MARKET_CAP);
  } else {
    marketCap = fairValue;
  }

  return {
    marketCap,
    sharePrice: marketCap / (Number.isFinite(shares) && shares > 0 ? shares : TOTAL_SHARES),
    peMultiple: peMultiple != null ? Math.round(peMultiple * 10) / 10 : null,
    annualizedProfit,
    growthRate,
    fairValue,
    netBook,
    grossAssets,
    valueFloor,
  };
}

// ─── World market index ────────────────────────────────────────────────────────
// A single sentiment number per world, shared by every airline, so the stock
// market has correlated risk instead of being N uncorrelated savings accounts.
// Deliberately zero-drift: over a long world it neither creates nor destroys
// value, it just makes timing matter.
//
// Structured exactly like the fuel index (utils/fuel.js): an Ornstein-Uhlenbeck
// walk the caller can seed. Multiplayer replays it per world-week from the world
// seed in tickService so every player sees the same market; solo ticks its own.

export const MARKET_BASE_INDEX     = 1.00;   // long-run equilibrium
export const MARKET_MIN_INDEX      = 0.70;   // deep bear market
export const MARKET_MAX_INDEX      = 1.30;   // frothy bull market
export const MARKET_MEAN_REVERSION = 0.05;   // θ: weekly pull toward base
export const MARKET_VOLATILITY     = 0.025;  // σ: weekly shock magnitude

/**
 * Sensitivity of airline valuations to the fuel price. Airline equities are
 * famously fuel-levered: every 10% that fuel sits above baseline knocks ~4% off
 * sector valuations. This is an overlay rather than part of the walk, so a
 * sustained fuel crisis keeps depressing prices instead of being mean-reverted
 * away after a few weeks.
 */
export const MARKET_FUEL_BETA = 0.40;

/** Combined overlay is clamped to this band so no scenario zeroes a company out. */
export const MARKET_FACTOR_MIN = 0.55;
export const MARKET_FACTOR_MAX = 1.45;

/**
 * Advance the world market index by one week.
 *
 * @param {number} currentIndex  this week's index
 * @param {number} [rand]        uniform [0,1); pass a seeded value in multiplayer
 * @returns {number}             next week's index, clamped to [MIN, MAX]
 */
export function tickMarketIndex(currentIndex, rand = Math.random()) {
  const base  = Number.isFinite(currentIndex) ? currentIndex : MARKET_BASE_INDEX;
  const drift = MARKET_MEAN_REVERSION * (MARKET_BASE_INDEX - base);
  const shock = (rand * 2 - 1) * MARKET_VOLATILITY * 2.5;
  const next  = base + drift + shock;
  return parseFloat(Math.max(MARKET_MIN_INDEX, Math.min(MARKET_MAX_INDEX, next)).toFixed(4));
}

/**
 * The number every airline's fair value is multiplied by: market sentiment,
 * levered by how far fuel sits from baseline.
 *
 * @param {number} marketIndex  world market index (MARKET_BASE_INDEX if unknown)
 * @param {number} fuelIndex    world fuel index (FUEL_BASE_INDEX 1.0 = baseline)
 * @returns {number}            multiplier in [MARKET_FACTOR_MIN, MARKET_FACTOR_MAX]
 */
export function marketValuationFactor(marketIndex, fuelIndex = 1) {
  const m = Number.isFinite(marketIndex) ? marketIndex : MARKET_BASE_INDEX;
  const f = Number.isFinite(fuelIndex)   ? fuelIndex   : 1;
  const raw = m * (1 - MARKET_FUEL_BETA * (f - 1));
  return parseFloat(Math.max(MARKET_FACTOR_MIN, Math.min(MARKET_FACTOR_MAX, raw)).toFixed(4));
}

/** Human-readable label for the market index (UI). */
export function marketIndexStatus(index) {
  const i = Number.isFinite(index) ? index : MARKET_BASE_INDEX;
  if (i >= 1.18) return { label: 'Bull market',   tone: 'good' };
  if (i >= 1.06) return { label: 'Optimistic',    tone: 'good' };
  if (i >  0.94) return { label: 'Steady',        tone: 'neutral' };
  if (i >  0.82) return { label: 'Cautious',      tone: 'warn' };
  return { label: 'Bear market', tone: 'bad' };
}

// ─── Stock market (trading rivals' shares) ─────────────────────────────────────
// Constants shared by the engine reducer (BUY_STOCK / SELL_STOCK), the server
// decision guard, and the trading UI. Round trip ≈ 3% (spread + commission both
// ways) so churn and wash-trading are lossy by construction.
export const STOCK_MARKET = {
  SPREAD_HALF:              0.01,      // buy at price×1.01, sell at price×0.99
  COMMISSION:               0.005,     // 0.5% of gross, each way
  MAX_OWNERSHIP_PCT:        0.20,      // max fraction of one rival's shares you may own
  // Fraction of an airline's shares that are publicly held (and therefore
  // buyable) at incorporation. The rest is the founder block. Set above
  // MAX_OWNERSHIP_PCT so one player taking their full 20% still leaves float
  // for everybody else.
  DEFAULT_FREE_FLOAT_PCT:   0.30,
  // Price impact: an order's own weight moves the price against it, in
  // proportion to how much of the free float it represents. Buying two thirds
  // of a carrier's float costs ~23% in slippage on top of the spread, which is
  // what stops large stakes from being accumulated at the marked price.
  IMPACT_K:                 0.35,
  IMPACT_MAX:               0.25,      // slippage is capped so a fat order can't price absurdly
  // Tax on REALIZED gains. Money leaves the world entirely — the sink that
  // offsets the float pool. Losses are untaxed and carry no credit.
  CAPITAL_GAINS_TAX:        0.25,
  MAX_PORTFOLIO_PCT_OF_CAP: 0.40,      // portfolio cost basis ≤ 40% of your own market cap
  MIN_TICKET:               100_000,   // minimum gross per trade ($)
  DELIST_HAIRCUT:           0.75,      // forced-liquidation payout when a held carrier delists
  // ── Float pool (the money loop) ──────────────────────────────────────────
  // Trades no longer face an infinite off-world counterparty. Each world has ONE
  // pool with finite cash and a finite share inventory: your buys pay cash INTO
  // it, your sells draw cash OUT of it. Net exogenous cash entering a world is
  // therefore bounded by the pool's seed forever, which is the whole fix for
  // "the cash comes from outside the game".
  POOL_SEED_MULT:           5,         // seed = 5 x (players x starting capital)
  // Heals this share of the seed per game year, capped at the seed. Was 0.02: a
  // pool the first big IPO had emptied took 50 game years to come back, so in
  // practice only the first airline to list ever raised real money.
  POOL_REFILL_PER_YEAR:     0.35,
  // One offering (IPO or follow-on) may take at most this share of the investor
  // cash in the pool at the time. Without it the first big listing in a world
  // took the whole pool and everyone after found the equity window shut
  // (Kadicuss, Discord, Nov 2026). The first lister still gets the deepest
  // book; it just can't take all of it.
  POOL_OFFERING_SHARE_MAX:  0.25,
  // Investor money grows with the industry. Each week the seed moves toward this
  // share of the total value of the world's airlines — at most
  // POOL_SEED_GROWTH_MAX_WEEKLY of itself per week, and never below where it
  // already is — and the new investors' cash arrives in the pool with it. Net
  // outside money is still bounded, now by the size of the world rather than
  // by its size on day one.
  POOL_WORLD_VALUE_SHARE:   0.15,
  POOL_SEED_GROWTH_MAX_WEEKLY: 0.10,
  // As the pool's cash runs down, sellers get worse fills — a market that has
  // run out of buyers. At a fully drained pool this is the whole discount.
  POOL_LIQUIDITY_K:         0.20,
  SHARE_PRICE_HISTORY_WEEKS: 26,       // rival price history exposed to clients
};

// ─── Capital actions ───────────────────────────────────────────────────────────
// The company side of the market: raising equity, returning it, and paying it out.
// This is what makes the issuer a real participant rather than a scoreboard entry —
// and under the SVPS leaderboard each of these is a genuine trade-off rather than
// the free score (issue) or self-harm (return) that market-cap ranking made them.

export const CAPITAL = {
  // ── IPO ──────────────────────────────────────────────────────────────────
  // You have to have a business before the market will price one.
  IPO_MIN_ABS_WEEK:        26,
  IPO_MIN_HISTORY_WEEKS:   12,
  IPO_MIN_FRACTION:        0.10,   // of post-issue shares
  IPO_MAX_FRACTION:        0.35,
  // Real IPOs are underpriced, and more so for a short or shaky track record.
  IPO_DISCOUNT_MIN:        0.05,
  IPO_DISCOUNT_MAX:        0.15,
  IPO_CONFIDENCE_WEEKS:    52,     // history length at which you get the best price

  // ── Selling shareholders (secondary tranche) ────────────────────────────
  // An IPO may sell EXISTING founder shares alongside newly issued ones. Those
  // shares are not new capital: the founder is cashing out part of their own
  // holding, so the company's share count never moves and nobody is diluted.
  //
  // The catch is that it IS a realised gain, taxed at the same rate and into the
  // same off-world sink as a gain on a rival's stock. That tax is the whole
  // reason a non-dilutive raise does not simply dominate a dilutive one: you
  // keep your per-share value intact and pay for it in cash raised.
  //
  // Cost basis is what the founders subscribed at incorporation — STARTING_CASH
  // (reducer.mjs) spread over TOTAL_SHARES. Held as a literal because market.js
  // is imported BY the reducer and must never import back; capital-test.mjs
  // asserts the two stay in step. This is only the DEFAULT: the IPO passes the
  // airline's own paidInCapital / TOTAL_SHARES, since worlds set their own knob.
  FOUNDER_BASIS_PER_SHARE: 0.10,

  // ── Secondary offerings ─────────────────────────────────────────────────
  OFFERING_MAX_PCT_PER_YEAR: 0.15, // of shares outstanding, per game year
  OFFERING_DISCOUNT_BASE:    0.04,
  // The discount WIDENS the more you have already tapped the market this year:
  // going back repeatedly is progressively more expensive.
  OFFERING_DISCOUNT_SLOPE:   0.50,
  // ...and NARROWS with a record of returning capital. Dividends and buybacks buy
  // you cheaper equity later, which is the long-game reason to bother with them.
  OFFERING_LOYALTY_CREDIT:   0.03,

  // ── Buybacks ────────────────────────────────────────────────────────────
  BUYBACK_MAX_PCT_PER_YEAR:  0.15,
  BUYBACK_PREMIUM:           0.01, // you cross the spread to retire stock
  // Never buy back (or pay a dividend) down to the point of insolvency.
  MIN_CASH_WEEKS_COVER:      4,

  // ── Dividends ───────────────────────────────────────────────────────────
  DIVIDEND_MAX_PAYOUT:       0.60, // of trailing-quarter net profit
  DIVIDEND_PERIOD_WEEKS:     13,
  DIVIDEND_TRAILING_WEEKS:   13,
};

// ── Buyback limits (one rule set) ───────────────────────────────────────────
// A buyback is refused for any of five reasons, and the reducer, the server's
// refusal message and the Stocks card all read them from here — so the card
// never offers a size the engine will turn down, and a refusal always says why.
// Before this the card capped only at the annual allowance and the free float,
// the server explained only an EMPTY pool, and a buyback larger than what the
// pool still held (other players own the rest) reverted with no word at all
// (Discord, Kat the Fox 2026-11-12: Caldoren, Timely Takeoff — 10,000 of a
// 1.47M float left on the market).

/** The pool's inventory of the acting airline's own stock, or null if unknown.
 *  Server decisions carry `worldMarket.selfSharesHeld`; the client reads the
 *  rival overlay's `stockPool.selfShares`. Single-player has neither. */
export function buybackPoolShares(state) {
  const mk = state?.worldMarket;
  if (mk && Number.isFinite(Number(mk.selfSharesHeld))) return Math.max(0, Number(mk.selfSharesHeld));
  const sp = state?.stockPool;
  if (sp && Number.isFinite(Number(sp.selfShares))) return Math.max(0, Number(sp.selfShares));
  return null;
}

/** Everything that bounds a buyback, and the largest one that would execute. */
export function buybackLimits(state) {
  const C = CAPITAL;
  const equity = state?.equity ?? {};
  const shares = sharesOf(state);
  const founder = Number(equity.founderShares ?? 0);
  const float = Math.max(0, shares - founder);
  const allowance = Math.max(0, Math.floor(C.BUYBACK_MAX_PCT_PER_YEAR * shares - Number(equity.buybacksThisYear ?? 0)));
  const pool = buybackPoolShares(state);
  const basePrice = state?.sharePrice ?? ((state?.marketCap ?? 0) / shares);
  const price = basePrice * (1 + C.BUYBACK_PREMIUM);
  const recent = (state?.financialHistory ?? []).slice(-4);
  const weeklyCost = recent.length ? recent.reduce((sum, h) => sum + (h.totalCost ?? 0), 0) / recent.length : 0;
  const cover = weeklyCost * C.MIN_CASH_WEEKS_COVER;
  let affordable = price > 0 ? Math.max(0, Math.floor(((state?.cash ?? 0) - cover) / price)) : 0;
  // Rounding: the cost is Math.round(n * price), so step down until it fits.
  while (affordable > 0 && (state?.cash ?? 0) - Math.round(affordable * price) < cover) affordable--;
  const max = Math.max(0, Math.min(float, allowance, pool ?? Infinity, affordable));
  return { shares, float, allowance, pool, price, cover, affordable, max };
}

/** Why a buyback of `n` shares would be refused ({ code, message }), or null. */
export function buybackRefusal(state, n) {
  const fmt = (x) => Math.max(0, Math.floor(x)).toLocaleString('en-US');
  if (!(state?.equity ?? {}).isPublic) {
    return { code: 'private', message: 'List the airline before buying back stock.' };
  }
  if (!(n > 0)) return { code: 'size', message: 'Enter how many shares to retire.' };
  const L = buybackLimits(state);
  if (n > L.float) {
    return { code: 'founder', message: `Only ${fmt(L.float)} of your shares are in public hands — the rest is your founder block.` };
  }
  if (n > L.allowance) {
    return { code: 'allowance', message: `You can retire ${fmt(L.allowance)} more shares this year (${Math.round(CAPITAL.BUYBACK_MAX_PCT_PER_YEAR * 100)}% of your share count a year).` };
  }
  if (L.pool != null && n > L.pool) {
    return {
      code: 'pool',
      message: L.pool <= 0
        ? 'None of your shares are on the market right now — other investors hold your whole public float.'
        : `Only ${fmt(L.pool)} of your shares are on the market right now — other investors hold the other ${fmt(L.float - L.pool)}.`,
    };
  }
  if (!(L.price > 0)) return { code: 'price', message: 'Your stock has no price to buy back at yet.' };
  if ((state.cash ?? 0) - Math.round(n * L.price) < L.cover) {
    return { code: 'cover', message: `That would leave less than ${CAPITAL.MIN_CASH_WEEKS_COVER} weeks of costs in the bank — the most you can retire is ${fmt(L.affordable)}.` };
  }
  return null;
}

/**
 * IPO discount for an airline: worst case for a raw startup, best for a carrier
 * with a year of trading behind it.
 *
 * @param {number} historyWeeks  weeks of financial history
 * @param {number} profitable    fraction of recent weeks that were profitable (0..1)
 */
export function ipoDiscount(historyWeeks, profitable = 0.5) {
  const C = CAPITAL;
  const tenure = Math.max(0, Math.min(1, (Number(historyWeeks) || 0) / C.IPO_CONFIDENCE_WEEKS));
  const record = Math.max(0, Math.min(1, Number(profitable) || 0));
  const confidence = 0.6 * tenure + 0.4 * record;
  return C.IPO_DISCOUNT_MAX - (C.IPO_DISCOUNT_MAX - C.IPO_DISCOUNT_MIN) * confidence;
}

/**
 * Size a listing.
 *
 * Returns the offering that leaves exactly `frac` of the POST-issue company in
 * outside hands, built from new shares and founder shares in the ratio `mix`
 * (0 = all newly issued, 1 = a pure founder sell-down):
 *
 *   O = fS / (1 - f(1 - m))
 *
 * Only the new half enlarges the register, so a sell-down reaches the same float
 * with a smaller offering. This lives here, not in the IPO card, because the size
 * the UI offers has to be a size the reducer accepts — a solver that lands a
 * rounding error outside the band produces a button that silently does nothing,
 * which is exactly what the 10% and 35% chips used to do.
 *
 * @param {number} shares  shares outstanding before the listing
 * @param {number} frac    target float, clamped to the IPO band
 * @param {number} [mix]   0..1 — how much of the offering comes out of the founder block
 */
export function ipoOffering(shares, frac, mix = 0) {
  const S = Number(shares) > 0 ? Number(shares) : TOTAL_SHARES;
  const f = Math.min(CAPITAL.IPO_MAX_FRACTION,
                     Math.max(CAPITAL.IPO_MIN_FRACTION, Number(frac) || 0));
  const m = Math.max(0, Math.min(1, Number(mix) || 0));
  const total = Math.round((S * f) / (1 - f * (1 - m)));
  const secondaryShares = Math.round(total * m);
  return { total, newShares: total - secondaryShares, secondaryShares };
}

/**
 * Split the proceeds of a SELLING-SHAREHOLDER tranche — founder shares sold at
 * an IPO rather than new shares issued.
 *
 * The company banks the cash (the player is the founder and the company both),
 * but the gain over the incorporation basis is taxed at
 * STOCK_MARKET.CAPITAL_GAINS_TAX and that money leaves the world entirely,
 * exactly as it does on a realised trading gain. A sale at or below basis is
 * untaxed — there is no gain, and losses carry no credit.
 *
 * @param {number} shares          founder shares sold
 * @param {number} pricePerShare   the offer price (the pool pays this in full)
 * @param {number} [basisPerShare] incorporation cost basis
 * @returns {{gross:number, tax:number, net:number}} what the pool pays, what the
 *          taxman takes, and what actually reaches the treasury
 */
export function founderSaleProceeds(shares, pricePerShare, basisPerShare = CAPITAL.FOUNDER_BASIS_PER_SHARE) {
  const n     = Math.max(0, Math.floor(Number(shares) || 0));
  const p     = Math.max(0, Number(pricePerShare) || 0);
  const basis = Math.max(0, Number(basisPerShare) || 0);
  // Floored, never rounded: a listing bills the float pool for the sum of its
  // tranches, and two rounded halves can add up to a dollar more than the pool
  // agreed to spend — which the server's re-check would reject as a 409.
  const gross = Math.floor(n * p);
  const gain  = Math.max(0, (p - basis) * n);
  const tax   = Math.round(gain * STOCK_MARKET.CAPITAL_GAINS_TAX);
  return { gross, tax, net: Math.max(0, gross - tax) };
}

/**
 * Discount on a secondary offering. Widens with how much of the annual allowance
 * you have already used, narrows with a record of returning capital.
 *
 * @param {number} issuedFracThisYear  shares issued this year / shares outstanding
 * @param {number} returnedCapital     1 if you have ever paid a dividend or bought
 *                                     back stock, else 0 (or a 0..1 blend)
 */
export function offeringDiscount(issuedFracThisYear, returnedCapital = 0) {
  const C = CAPITAL;
  const used = Math.max(0, Number(issuedFracThisYear) || 0);
  const loyal = Math.max(0, Math.min(1, Number(returnedCapital) || 0));
  const raw = C.OFFERING_DISCOUNT_BASE
            + C.OFFERING_DISCOUNT_SLOPE * used
            - C.OFFERING_LOYALTY_CREDIT * loyal;
  return Math.max(0, Math.min(0.30, raw));
}

/**
 * Dividend per share for a payout, given the trailing profit and who actually
 * gets paid.
 *
 * The founder block is NOT paid — paying yourself is a wash, and skipping it means
 * a dividend costs you in proportion to how much of yourself you have sold. So the
 * total cash leaving the company is `perShare x (shares - founderShares)`.
 *
 * @param {number} trailingProfit  net profit over the trailing quarter
 * @param {number} payoutRatio     0..DIVIDEND_MAX_PAYOUT
 * @param {number} shares          shares outstanding
 * @returns {number} dividend per share ($)
 */
export function dividendPerShare(trailingProfit, payoutRatio, shares) {
  const profit = Number(trailingProfit) || 0;
  const ratio = Math.max(0, Math.min(CAPITAL.DIVIDEND_MAX_PAYOUT, Number(payoutRatio) || 0));
  const n = Number(shares);
  if (profit <= 0 || ratio <= 0 || !(n > 0)) return 0;
  return (profit * ratio) / n;
}

/** Fresh empty portfolio (also the migration default for old saves). */
export function emptyPortfolio() {
  return { holdings: {}, realizedPnL: 0, lastValuation: 0, taxPaid: 0 };
}

/**
 * Publicly held (buyable) shares of an airline — everything outside the founder
 * block. Reads a player state or a rival payload.
 */
export function freeFloatOf(x) {
  const shares  = sharesOf(x);
  const founder = Number(x?.equity?.founderShares ?? x?.founderShares);
  const held    = Number.isFinite(founder) && founder >= 0 && founder <= shares
    ? founder
    : shares * (1 - STOCK_MARKET.DEFAULT_FREE_FLOAT_PCT);
  return Math.max(0, shares - held);
}

/**
 * Slippage fraction for an order of `shares` against a free float of `float`.
 * Zero for a zero-size order, capped at IMPACT_MAX.
 */
export function priceImpact(shares, float) {
  const n = Number(shares), f = Number(float);
  if (!(n > 0) || !(f > 0)) return 0;
  return Math.min(STOCK_MARKET.IMPACT_MAX, STOCK_MARKET.IMPACT_K * (n / f));
}

/**
 * Execution price for a trade, including half-spread and the order's own impact.
 *
 * @param {number}  price   last published price
 * @param {number}  shares  order size
 * @param {number}  float   the carrier's free float
 * @param {boolean} isBuy   true to pay up, false to sell down
 */
export function executionPrice(price, shares, float, isBuy) {
  const edge = STOCK_MARKET.SPREAD_HALF + priceImpact(shares, float);
  return price * (isBuy ? 1 + edge : Math.max(0, 1 - edge));
}

/**
 * Extra discount a SELLER eats because the pool is short of cash — a market with
 * no buyers left. 0 when the pool is full, POOL_LIQUIDITY_K when fully drained.
 *
 * Buys are unaffected: putting money in never needs the pool to have any.
 *
 * @param {number} poolCash  cash the pool has left
 * @param {number} seedCash  the pool's seed (its full-strength level)
 */
export function poolLiquidityDiscount(poolCash, seedCash) {
  const cash = Number(poolCash), seed = Number(seedCash);
  if (!(seed > 0)) return 0;                      // no pool configured → no discount
  const drawn = Math.max(0, Math.min(1, 1 - Math.max(0, cash) / seed));
  return STOCK_MARKET.POOL_LIQUIDITY_K * drawn;
}

/**
 * The world's float pool as injected onto state by the server (never persisted,
 * never client-supplied). Absent in solo, where trading keeps its legacy
 * unbounded counterparty.
 *
 * @typedef {{ poolCash: number, seedCash: number, sharesAvailable: number }} WorldMarketView
 */

/** Pool seed for a world: POOL_SEED_MULT x players x starting capital. */
export function poolSeedFor(playerCount, startingCash) {
  const n = Math.max(1, Number(playerCount) || 1);
  const c = Math.max(0, Number(startingCash) || 0);
  return Math.round(STOCK_MARKET.POOL_SEED_MULT * n * c);
}

/**
 * The most one offering may raise from a pool holding `poolCash`. Infinity when
 * there is no pool (solo), where offerings keep their unbounded counterparty.
 */
export function offeringPoolLimit(poolCash) {
  const c = Number(poolCash);
  if (poolCash == null || !Number.isFinite(c)) return Infinity;
  return Math.max(0, Math.floor(c * STOCK_MARKET.POOL_OFFERING_SHARE_MAX));
}

/**
 * How much a pool's seed grows this week in a world whose airlines are worth
 * `worldValue` in total: toward POOL_WORLD_VALUE_SHARE of it, by at most
 * POOL_SEED_GROWTH_MAX_WEEKLY of the current seed. Never negative — a world
 * that shrinks keeps the investors it had.
 */
export function poolSeedGrowth(seedCash, worldValue) {
  const seed = Math.max(0, Number(seedCash) || 0);
  const value = Math.max(0, Number(worldValue) || 0);
  if (!(seed > 0)) return 0;
  const target = value * STOCK_MARKET.POOL_WORLD_VALUE_SHARE;
  if (!(target > seed)) return 0;
  return Math.round(Math.min(target - seed, seed * STOCK_MARKET.POOL_SEED_GROWTH_MAX_WEEKLY));
}

/** Weekly refill amount for a pool, capped so it can never exceed its seed. */
export function poolRefill(poolCash, seedCash) {
  const cash = Math.max(0, Number(poolCash) || 0);
  const seed = Math.max(0, Number(seedCash) || 0);
  if (!(seed > 0) || cash >= seed) return 0;
  const weekly = (seed * STOCK_MARKET.POOL_REFILL_PER_YEAR) / 52;
  return Math.round(Math.min(weekly, seed - cash));
}

/**
 * Capital gains tax on a realized gain. Gains only — a loss is untaxed and earns
 * no credit against future gains (deliberately simple, and it means churning a
 * position is never a tax strategy).
 */
export function capitalGainsTax(grossRealized) {
  const g = Number(grossRealized);
  return g > 0 ? Math.round(g * STOCK_MARKET.CAPITAL_GAINS_TAX) : 0;
}

// ─── Cargo demand ───────────────────────────────────────────────────────────────
//
// A parallel gravity model for air freight, deliberately structured like the
// passenger model above but with three differences (see docs/cargo-design.md):
//
//   1. Mass driver is TRADE, not population/tourism — keyed off cargoScore.
//   2. Distance behaves differently: short-haul air freight is SUPPRESSED (trucks
//      compete under ~1,500 km), while long-haul decays only gently (a box doesn't
//      care about a 14-hour flight). So demand peaks in the medium-to-long range.
//   3. Output unit is tonnes/week, not passengers.
//
// Demand is computed symmetrically for v1 but the function is DIRECTIONAL by
// signature (o,d are not sorted) so headhaul/backhaul imbalance can be layered in
// later without changing call sites or storage.

/** Gravity constant — calibrated so HKG–LAX ≈ 1,500 tonnes/week one-way. */
export const CARGO_GRAVITY_K = 23;

/** Short-haul half-saturation (km): trucking competition halves air demand here. */
export const CARGO_TRUCK_HALF_KM = 1500;

/** Long-haul decay scale (km) and exponent — gentle, freight is time-insensitive. */
export const CARGO_DECAY_KM  = 6000;
export const CARGO_DECAY_EXP = 0.5;

/**
 * Cargo "mass" for one airport: how much air freight it generates/attracts.
 * Primarily its cargoScore (0–100), modestly scaled by the size of the surrounding
 * economy (a high-score airport in a huge metro ships more than the same score in a
 * small one). Pure-freight hubs with tiny populations (ANC, MEM) keep most of their
 * weight via the 0.5 floor.
 *
 * @param {string} code
 * @returns {number}
 */
export function getCargoMass(code) {
  const ap    = getAirport(code);
  if (!ap) return 0;
  const score = getAirportCargoScore(code);
  // Economy factor uses RESIDENT mass only (population / effectivePop) — the
  // tourism `visitors` terms in getDemandMass drive passenger demand, not
  // freight. Tourists don't ship cargo (Las Vegas is not a freight hub).
  const residentMass = Math.max(ap.population ?? 0, ap.effectivePop ?? 0);
  const econ  = Math.max(0.5, Math.min(1.8, Math.sqrt(residentMass / 8)));
  return score * econ;
}

// ─── Cargo seasonality ──────────────────────────────────────────────────────
// Air freight has a season, and it is not the passenger one. Peak is Q4 — the
// retail build for Christmas moves by air from roughly September, tops out in
// November and tails off once the shelves are full. The deep trough is
// February: Asian factories shut for New Year and the biggest single source of
// airfreight in the world stops for a fortnight. Summer, when passenger demand
// is at its highest, is a quiet month on the freight deck.
//
// Multipliers average to exactly 1.0 across the year, so the annual tonnage a
// lane produces is unchanged — only its distribution.

/** Freight seasonality by month (1-indexed). Mean = 1.000. */
export const CARGO_SEASONAL_PROFILE =
  [null, 0.86, 0.78, 0.93, 0.97, 1.00, 0.96, 0.90, 0.92, 1.08, 1.20, 1.30, 1.10];

/**
 * Freight seasonal multiplier for a month. Out-of-range or missing → 1 (the
 * annual average), so a caller that has no calendar isn't punished for it.
 *
 * @param {number} month 1–12
 * @returns {number}
 */
export function cargoSeasonalFactor(month) {
  const m = Math.round(Number(month));
  if (!Number.isFinite(m) || m < 1 || m > 12) return 1;
  return CARGO_SEASONAL_PROFILE[m];
}

// ─── Backhaul imbalance ─────────────────────────────────────────────────────
// Freight is directional in a way passengers are not: a passenger who flies out
// flies home, a television does not. Lanes out of a manufacturing centre into a
// consuming one run full one way and hunt for anything at all on the return —
// which is why belly rates on the headhaul and the backhaul of the same lane
// can differ by a factor of three. A lane between two comparable freight
// economies is close to balanced.
//
// The imbalance falls out of the same cargo masses that generate the demand:
// the closer the two ends are in freight weight, the fuller the return leg.

/** Return-leg revenue fraction on the most lopsided lane in the world. */
export const CARGO_BACKHAUL_MIN = 0.30;
/** …and on a perfectly matched pair. */
export const CARGO_BACKHAUL_MAX = 0.80;

/**
 * Return-leg revenue fraction for one lane. Symmetric (a lane is as imbalanced
 * viewed from either end), and falls back to CARGO_BACKHAUL_FACTOR's historical
 * 0.65 when either end's freight mass is unknown.
 *
 * @param {string} originCode
 * @param {string} destCode
 * @returns {number} CARGO_BACKHAUL_MIN … CARGO_BACKHAUL_MAX
 */
export function cargoBackhaulFactor(originCode, destCode) {
  const mo = getCargoMass(originCode);
  const md = getCargoMass(destCode);
  if (!(mo > 0) || !(md > 0)) return 0.65;
  const ratio = Math.min(mo, md) / Math.max(mo, md);   // 1 = perfectly matched
  return Math.round(
    (CARGO_BACKHAUL_MIN + (CARGO_BACKHAUL_MAX - CARGO_BACKHAUL_MIN) * ratio) * 1000) / 1000;
}

/**
 * Base weekly one-way cargo demand for a city pair, in tonnes, at reference yield.
 * Symmetric (o,d order does not change the result) — the DIRECTIONAL half of
 * freight lives in cargoBackhaulFactor, not here.
 *
 * @param {string} originCode
 * @param {string} destCode
 * @param {number} [month]  game month 1–12 for freight seasonality. Omit for the
 *                          annual average (route-finder scans, unit tests).
 * @returns {number} tonnes/week (one-way)
 */
export function cargoCityPairDemand(originCode, destCode, month = null) {
  const o = getAirport(originCode);
  const d = getAirport(destCode);
  if (!o || !d) return 0;

  const dist = distanceKm(o, d);
  // No air-cargo demand within a single metro area, or between two cities a
  // truck run apart (trucked, not flown).
  if (isSameMetro(o, d, dist) || isSurfaceConnected(o, d, dist)) return 0;
  const massO = getCargoMass(originCode);
  const massD = getCargoMass(destCode);

  // Short-haul suppression (trucks compete) × gentle long-haul gravity decay.
  const truckFactor = dist / (dist + CARGO_TRUCK_HALF_KM);
  const decay       = Math.pow(1 + dist / CARGO_DECAY_KM, CARGO_DECAY_EXP);
  const distFactor  = truckFactor / decay;

  const seasonal = month == null ? 1 : cargoSeasonalFactor(month);
  return Math.round(Math.sqrt(massO * massD) * CARGO_GRAVITY_K * distFactor * seasonal);
}

// ─── Cargo pricing ──────────────────────────────────────────────────────────────

/** Reference yield bounds and curve ($ per tonne-km). */
export const CARGO_YIELD_BASE  = 1.19;     // intercept of the linear curve
export const CARGO_YIELD_SLOPE = 6.8e-5;   // $/tonne-km lost per km of stage length
export const CARGO_YIELD_CAP   = 1.10;     // short-haul ceiling
export const CARGO_YIELD_FLOOR = 0.40;     // long-haul floor

/**
 * Market reference yield for a route, in $ per tonne-km (one-way).
 * Yield is HIGHER on short routes (fixed handling cost amortised over fewer km) and
 * lower on long-haul — the inverse of the passenger fare curve. Total reference
 * revenue per tonne = cargoReferenceYield(o,d) × distanceKm.
 *
 *   e.g.  ~1,300 km → ~$1.10/tonne-km → ~$1,430/tonne (~$1.43/kg)
 *        ~11,640 km → ~$0.40/tonne-km → ~$4,656/tonne (~$4.66/kg)
 *
 * @param {string} originCode
 * @param {string} destCode
 * @returns {number} $/tonne-km
 */
export function cargoReferenceYield(originCode, destCode) {
  const dist = routeDistance(originCode, destCode);
  const raw  = CARGO_YIELD_BASE - CARGO_YIELD_SLOPE * dist;
  // Same world fare index as passenger fares — otherwise a restricted world would
  // leave freight yields untouched and hand cargo an easy margin advantage.
  const clamped = Math.max(CARGO_YIELD_FLOOR, Math.min(CARGO_YIELD_CAP, raw));
  return Math.round(clamped * _fareIndex * 1000) / 1000;
}

/** Convenience: reference revenue per tonne ($, one-way) on a route. */
export function cargoReferenceRevenuePerTonne(originCode, destCode) {
  return Math.round(cargoReferenceYield(originCode, destCode) * routeDistance(originCode, destCode));
}
