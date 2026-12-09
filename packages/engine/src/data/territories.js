/**
 * territories.js — which country codes belong to the same STATE.
 *
 * The airport table stores a territory's own ISO code, so San Juan is `PR` and
 * Papeete is `PF`. That is right for labelling a city, and wrong for every rule
 * phrased as "your home country": a US player based at MIA was refused a hub at
 * SJU because Puerto Rico read as a foreign country (Discord, Knightmare
 * 2026-08-25), and the same refusal waits for a French player at PTP and a
 * Danish one at Nuuk.
 *
 * SOVEREIGN_OF maps a dependent territory to the state whose flag, registry and
 * domestic air services it belongs to. The bar for an entry is deliberately
 * high: flights between the territory and the mainland are DOMESTIC and the
 * aircraft carry the mainland's registration prefix. Constituent countries with
 * their own registry and their own air-services agreements — Aruba, Curaçao,
 * Sint Maarten, Hong Kong, Macau, the British Overseas Territories — are NOT
 * here: for an airline they behave like separate countries, which is what the
 * airport table already says.
 *
 * Scope: this is a SOVEREIGNTY reading, used by the rules that ask "is this
 * mine / at home" — hub eligibility, the foreign focus-city cap, registration
 * prefixes. Demand, affinity and the domestic/international split in market.js
 * deliberately keep reading `airport.country`, because a SJU–MIA passenger mix
 * is a balance question, not a legal one. Changing those is a balance decision.
 */

/** territory ISO code → sovereign state ISO code. */
export const SOVEREIGN_OF = {
  // United States — unincorporated territories, N-registered, domestic services.
  PR: 'US',   // Puerto Rico
  VI: 'US',   // US Virgin Islands
  GU: 'US',   // Guam
  MP: 'US',   // Northern Mariana Islands
  AS: 'US',   // American Samoa
  UM: 'US',   // US Minor Outlying Islands

  // France — overseas departments and collectivities, F-registered.
  GP: 'FR',   // Guadeloupe
  MQ: 'FR',   // Martinique
  GF: 'FR',   // French Guiana
  RE: 'FR',   // Réunion
  YT: 'FR',   // Mayotte
  BL: 'FR',   // Saint Barthélemy
  MF: 'FR',   // Saint Martin
  PM: 'FR',   // Saint Pierre & Miquelon
  PF: 'FR',   // French Polynesia
  NC: 'FR',   // New Caledonia
  WF: 'FR',   // Wallis & Futuna

  // Kingdom of Denmark — OY-registered, Copenhagen services are domestic.
  GL: 'DK',   // Greenland
  FO: 'DK',   // Faroe Islands

  // Netherlands proper — the Caribbean special municipalities (Bonaire, Saba,
  // Sint Eustatius). Aruba/Curaçao/Sint Maarten are NOT here: separate
  // constituent countries with their own registries.
  BQ: 'NL',

  // United Kingdom — Crown dependencies only (G-registered, domestic services).
  // The Overseas Territories (BM, KY, TC, AI, VG, GI, SH…) are not.
  IM: 'GB',   // Isle of Man
  JE: 'GB',   // Jersey
  GG: 'GB',   // Guernsey

  // Norway, Finland, Australia, New Zealand outliers.
  SJ: 'NO',   // Svalbard & Jan Mayen
  AX: 'FI',   // Åland
  CX: 'AU',   // Christmas Island
  CC: 'AU',   // Cocos (Keeling) Islands
  NF: 'AU',   // Norfolk Island
};

/**
 * The state a country code belongs to. Unknown or already-sovereign codes come
 * back unchanged, so this is safe to wrap around any `airport.country`.
 * @param {string|null|undefined} code
 * @returns {string|null}
 */
export function sovereignCountry(code) {
  if (!code) return code ?? null;
  return SOVEREIGN_OF[code] ?? code;
}

/**
 * True when two country codes belong to the same state — the question every
 * "home country" rule is actually asking. Null/undefined on either side is
 * false, never a silent match.
 */
export function sameSovereign(a, b) {
  if (!a || !b) return false;
  return sovereignCountry(a) === sovereignCountry(b);
}

// ─── Single aviation markets ─────────────────────────────────────────────────
//
// A few blocs let an airline from one member base aircraft and run a hub in
// another, and for HUB rules the whole bloc counts as home:
//
//  • Europe: the EU's single aviation market (Ryanair at Bergamo, easyJet
//    Europe at Vienna, Wizz Air at Rome), which Norway, Iceland and
//    Liechtenstein join through the EEA and Switzerland through its air
//    transport agreement with the EU. The UK left with Brexit.
//  • Australia–New Zealand: the trans-Tasman Single Aviation Market, under
//    which carriers of either country may fly domestic services in the other.
//
// Nowhere else does this. ASEAN, SAATM and the rest open routes between
// members but never let a foreign carrier base aircraft. Only hub eligibility
// reads this: registrations and the domestic/international split stay per
// country.
//
// Europe is read on raw airport codes, not sovereignCountry(): the outermost
// regions are EU territory (Guadeloupe, Réunion, Åland…) while other
// dependencies of member states (Greenland, the Faroes, French Polynesia,
// Bonaire, Svalbard) are not. Australia's external territories are Australian
// soil and count through sovereignCountry().

export const EU_MEMBERS = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU',
  'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
]);

/** Outside the EU but inside its aviation market: the EEA states and Switzerland. */
const EUROPE_ASSOCIATES = new Set(['NO', 'IS', 'LI', 'CH']);

/** Territories with their own ISO code that are nonetheless inside the EU. */
const EU_TERRITORIES = new Set(['GP', 'MQ', 'GF', 'RE', 'YT', 'MF', 'AX']);

const ANZ = new Set(['AU', 'NZ']);

/** True when an airport country code is EU soil (members and outermost regions). */
export function inEU(code) {
  return !!code && (EU_MEMBERS.has(code) || EU_TERRITORIES.has(code));
}

/**
 * The single aviation market a country code belongs to — 'EUROPE', 'ANZ' —
 * or null.
 */
export function aviationBloc(code) {
  if (!code) return null;
  if (inEU(code) || EUROPE_ASSOCIATES.has(code)) return 'EUROPE';
  if (ANZ.has(sovereignCountry(code))) return 'ANZ';
  return null;
}

const BLOC_NAMES = {
  EUROPE: "Europe's single aviation market",
  ANZ: 'Australia and New Zealand',
};

/**
 * May an airline based in `homeCountry` run a full hub at an airport in
 * `airportCountry`? Same sovereign state anywhere in the world, or two
 * members of the same single aviation market.
 */
export function hubCountryAllowed(airportCountry, homeCountry) {
  if (sameSovereign(airportCountry, homeCountry)) return true;
  const bloc = aviationBloc(homeCountry);
  return !!bloc && aviationBloc(airportCountry) === bloc;
}

/** How to name the area a home country may hub in: its bloc, or the state. */
export function hubAreaName(homeCountry) {
  const bloc = aviationBloc(homeCountry);
  return bloc ? BLOC_NAMES[bloc] : sovereignCountry(homeCountry);
}
