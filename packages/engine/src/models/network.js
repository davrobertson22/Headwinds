/**
 * network.js — O&D routing, cannibalization detection, and partner revenue model
 *
 * CORE CONCEPTS
 * ─────────────
 * 1. NetworkGraph       — adjacency index of player + partner routes keyed by airport
 * 2. Connection         — a (A→hub→C) itinerary sharing a hub airport
 * 3. Diversion          — when a direct A→C exists, demand shifts away from A→hub→C
 * 4. CannibalizationMap — per-routeKey multiplier on connecting demand (0–1)
 * 5. PartnerODRevenue   — actual O&D revenue from player+partner leg combos,
 *                         replacing the old flat interline rate model
 *
 * CANNIBALIZATION MECHANIC
 * ─────────────────────────
 * For each hub airport H the player operates, we look at every (A→H, H→C) pairing
 * (one or both legs may be partner metal). If the player also flies A→C direct, a
 * logit utility model splits the A→C demand pool between the direct and the connecting
 * option. The connection's share is returned as a multiplier applied to that route's
 * connecting demand in simulation.js.
 *
 * PARTNER REVENUE
 * ────────────────
 * For connections where one leg is a partner's (alliance or codeshare), the player
 * earns a prorate fraction of the ticket price proportional to the mileage they fly.
 * This replaces the old flat INTERLINE_RATE_BY_TIER model with something that scales
 * with the actual network.
 *
 * RELATIONSHIP HEALTH
 * ────────────────────
 * Each week, if the player operates a direct route that competes with a Joint Venture
 * partner's connecting traffic, the partnership health decays. This creates a real
 * trade-off between launching profitable direct routes and preserving alliance revenue.
 */

import { baseCityPairDemand, routeDistance, referencePrice, getDemandModel, distanceKm, pairDemandMemoToken } from '../utils/market.js';
import { getAirport } from '../data/airports.js';
import { marketDevForOD, marketDevActive, marketDevPairs, marketDevConnectLevel } from './marketDev.js';
import { metroPrimary } from '../data/metros.js';
import {
  buildRouteMarket,
  buildCompetitorOffer,
  computeMarketShare,
  BUSINESS_PRICE_MULTIPLIER,
  HUB_TIERS,
  hubCongestionFactor,
  TIER_SEAT_TARGET,
} from './demand.js';
import { getAircraftType } from '../data/aircraft.js';
import { allianceMembers } from '../data/alliances.js';

// ─── Constants ────────────────────────────────────────────────────────────────

/**
 * Utility penalty applied to a connecting itinerary vs a direct flight.
 * Higher value = passengers strongly prefer direct; connection loses more demand.
 * Scaled by partnership type: own metal is least punishing, bare interline most.
 */
export const CONNECTION_PENALTY = {
  ownMetal:      0.38,   // both legs on player aircraft — DEFAULT; overridden per hub
                         // tier via HUB_TIERS[tier].connPenalty when the hub is designated
  jointVenture:  0.38,   // JV: coordinated schedules, shared revenue pool
  alliance:      0.50,   // alliance: coordinated but separate revenue
  codeshare:     0.60,   // codeshare: one ticket, different metal
  interline:     0.75,   // basic interline: separate tickets, minimal cooperation
};

/**
 * Own-metal connection penalty at a hub, by designation tier.
 * Undesignated airports return null — own-metal connections there are not
 * monetized (no transfer product exists), though they still count for
 * cannibalization detection.
 */
export function ownMetalPenaltyAt(hubs, hubCode) {
  const tier = hubs?.[hubCode]?.tier;
  if (tier == null) return null;
  return HUB_TIERS[tier]?.connPenalty ?? CONNECTION_PENALTY.ownMetal;
}

/**
 * Prorate fraction the player earns on their leg of a codeshare/alliance itinerary.
 * These supplement the mileage-based prorate with a minimum floor.
 * (Actual prorate = max(mileage_fraction, floor below))
 */
export const PRORATE_FLOOR = {
  jointVenture:  0.50,   // revenue pooled — effective 50% on both legs
  alliance:      0.42,
  codeshare:     0.48,
  interline:     0.38,
};

/** Maximum connection layover for a valid itinerary (minutes). */
const MAX_LAYOVER_MINUTES  = 4 * 60;

/** Minimum connection time (minutes) — below this the connection is impossible. */
const MIN_LAYOVER_MINUTES  = 45;

/** Weekly demand ceiling beyond which we stop enumerating O&D pairs (performance). */
const MIN_OD_DEMAND_PAX    = 5;

/** Utility weight: how much price matters in the direct vs connect choice. */
const PRICE_WEIGHT         = 1.2;

/** Utility weight: how much frequency matters (log scale). */
const FREQ_WEIGHT          = 0.35;

// ─── Partner O&D revenue model ────────────────────────────────────────────────
// The player's connecting itinerary competes for each O&D market against any
// competitor nonstops AND a synthetic "outside option" that represents every
// other way to make the trip (other carriers' nonstops, connections over other
// hubs, rail/road, or simply not travelling). The outside option is what stops a
// single connecting itinerary from ever capturing 100% of a city-pair market.

/**
 * Utility bonus applied to the outside option, representing the breadth of
 * alternative itineraries a traveller always has. ~1.4 ≈ ln(4), i.e. all-else-
 * equal the field of alternatives is favoured ~4:1 over a single connecting
 * itinerary. This is the single biggest lever on partner-feed size: raise it to
 * shrink partner O&D revenue, lower it to grow it.
 */
const OUTSIDE_OPTION_CONN_BONUS = 1.4;

/** Quality score (0–100) assigned to the outside option (a generic nonstop alt). */
const OUTSIDE_OPTION_QUALITY    = 70;

/** Weekly frequency assumed for the aggregate outside option. */
const OUTSIDE_OPTION_FREQUENCY  = 35;

/** Quality score assigned to the player's connecting itinerary (partner-metal blend). */
const CONNECTION_QUALITY_SCORE  = 58;

/** Seats per flight assumed when sizing connecting-leg capacity. */
const ASSUMED_SEATS_PER_FLIGHT  = 180;

/**
 * Fraction of a leg's seats realistically available to *this* connecting O&D.
 * A spoke flight carries mostly local pax plus connections spread over many
 * onward markets, so any single O&D can only claim a small slice of the metal.
 */
const CONNECTING_SEAT_FRACTION  = 0.18;

/** Share of captured seat-intent that actually boards (no-show / spill buffer). */
const CONNECTION_LOAD_FACTOR    = 0.85;

// ─── Types (JSDoc) ────────────────────────────────────────────────────────────

/**
 * @typedef {object} NetworkRoute
 * A normalised route, covering both player and partner entries.
 * @property {string}  origin
 * @property {string}  destination
 * @property {string}  routeKey           - alphabetically sorted 'A-B'
 * @property {number}  weeklyFrequency    - one-way flights per week
 * @property {number}  price              - economy price ($), estimated for partner routes
 * @property {'player'|'partner'} owner
 * @property {string}  [partnerId]        - competitor id if owner === 'partner'
 * @property {string}  [partnershipType]  - 'jointVenture'|'alliance'|'codeshare'|'interline'
 */

/**
 * @typedef {object} Connection
 * A 1-stop itinerary through a hub airport.
 * @property {string}  hub
 * @property {string}  legOneOrigin       - O of leg 1
 * @property {string}  legOneDest         - hub
 * @property {string}  legTwoDest         - C (final destination)
 * @property {'player'|'partner'} leg1Owner
 * @property {'player'|'partner'} leg2Owner
 * @property {string}  [leg1PartnerId]
 * @property {string}  [leg2PartnerId]
 * @property {string}  partnershipType    - best applicable type for utility penalty
 * @property {number}  leg1Freq
 * @property {number}  leg2Freq
 * @property {number}  leg1Price
 * @property {number}  leg2Price
 * @property {number}  totalPrice         - combined fare estimate
 * @property {number}  odDemand           - gravity-model demand for origin→finalDest
 * @property {boolean} directExists       - does the player operate a direct on this O&D?
 * @property {number}  connectionShare    - 0–1 logit share that stays on the connection
 * @property {number}  directShare        - 1 - connectionShare
 */

/**
 * @typedef {object} CannibalizationMap
 * Maps routeKey → multiplier (0–1) to apply to that route's connecting demand.
 * A route can be a connecting leg in multiple O&D pairs, so multipliers compound.
 */

/**
 * @typedef {object} PartnerODEntry
 * Revenue earned by the player from one partner-leg O&D connection.
 * @property {string}  odKey              - 'origin-destination' sorted
 * @property {string}  hub
 * @property {string}  partnerLeg         - 'leg1'|'leg2' — which leg is partner metal
 * @property {number}  pax                - estimated connecting passengers
 * @property {number}  playerRevenue      - prorate revenue for the player's leg ($)
 * @property {number}  playerLegMileage
 * @property {number}  totalMileage
 * @property {string}  partnershipType
 */

// ─── Graph construction ───────────────────────────────────────────────────────

// The sorted O&D key, `[a, b].sort().join('-')`, without building the array:
// the same string for every pair of strings (sort() and < both compare UTF-16
// code units). Anything else goes the old way, so an odd value keys as it did.
export function odKeyOf(a, b) {
  if (typeof a === 'string' && typeof b === 'string') return a < b ? `${a}-${b}` : `${b}-${a}`;
  return [a, b].sort().join('-');
}

/**
 * Expand player routes into individual flown LEGS so the network model sees every
 * airport a multi-stop (tag) flight touches — not just its endpoints.
 *
 * A single-leg route passes through unchanged. A tag route A→B→C becomes two leg
 * routes (A→B, B→C), each priced from the route's per-segment economy fare and
 * tagged with `_tagParentId` so the connection enumerator can recognise (and skip)
 * a tag's OWN through service — that O&D is already sold directly by
 * simulateTagRoute, so re-counting it here would double-book the through market.
 *
 * Inline stop/leg derivation (no import from simulation.js) avoids a circular
 * dependency, since simulation.js imports runNetworkTick from this module.
 *
 * @param {Array} routes - game state passenger routes (single-leg and/or tag)
 * @returns {Array} leg-level pseudo-routes: { origin, destination, weeklyFrequency, ticketPrice, _tagParentId? }
 */
export function expandRoutesToLegs(routes = []) {
  const out = [];
  for (const r of routes) {
    const stops = Array.isArray(r.stops) && r.stops.length >= 2 ? r.stops : [r.origin, r.destination];
    if (stops.length <= 2) { out.push(r); continue; }   // single leg — unchanged
    for (let i = 0; i < stops.length - 1; i++) {
      const from = stops[i], to = stops[i + 1];
      const segPrice = r.segmentPrices?.[`${from}>${to}`]?.economy;
      out.push({
        origin:          from,
        destination:     to,
        weeklyFrequency: r.weeklyFrequency ?? 7,
        ticketPrice:     segPrice ?? referencePrice(from, to),
        _tagParentId:    r.id ?? `${stops.join('>')}`,
      });
    }
  }
  return out;
}

/**
 * Build an airport-keyed adjacency index from player routes + partner routes.
 *
 * @param {Array}  playerRoutes      - leg-level player routes (see expandRoutesToLegs)
 * @param {Array}  partnerRoutes     - partner NetworkRoute entries (built by buildPartnerRoutes)
 * @returns {Map<string, NetworkRoute[]>}  airport → all NetworkRoutes that touch it
 */
function buildAdjacencyIndex(playerRoutes, partnerRoutes) {
  const index = new Map();

  const addToIndex = (airport, route) => {
    if (!index.has(airport)) index.set(airport, []);
    index.get(airport).push(route);
  };

  for (const r of playerRoutes) {
    const nr = {
      origin:          r.origin,
      destination:     r.destination,
      routeKey:        [r.origin, r.destination].sort().join('-'),
      weeklyFrequency: r.weeklyFrequency ?? 7,
      price:           r.ticketPrice ?? referencePrice(r.origin, r.destination),
      owner:           'player',
      tagParentId:     r._tagParentId,   // present only for legs of a tag flight
    };
    addToIndex(r.origin,      nr);
    addToIndex(r.destination, nr);
  }

  for (const r of partnerRoutes) {
    addToIndex(r.origin,      r);
    addToIndex(r.destination, r);
  }

  return index;
}

/**
 * Convert competitor route data + partnership context into NetworkRoute objects.
 *
 * @param {Array}  competitors        - state.competitors
 * @param {object} partnershipMap     - { [competitorId]: 'jointVenture'|'alliance'|'codeshare'|'interline' }
 * @returns {NetworkRoute[]}
 */
export function buildPartnerRoutes(competitors, partnershipMap) {
  const routes = [];
  for (const comp of competitors) {
    const pType = partnershipMap[comp.id];
    if (!pType) continue;  // not a partner — skip

    for (const [routeKey, cfg] of Object.entries(comp.routes)) {
      const [a, b] = routeKey.split('-');
      const refP   = referencePrice(a, b) ?? 300;
      const price  = Math.round(refP * (cfg.priceMultiplier ?? 1.0));

      // Forward direction
      routes.push({
        origin:          a,
        destination:     b,
        routeKey,
        weeklyFrequency: cfg.frequency ?? 7,
        price,
        owner:           'partner',
        partnerId:       comp.id,
        partnershipType: pType,
      });
      // Reverse direction (bidirectional service)
      routes.push({
        origin:          b,
        destination:     a,
        routeKey,
        weeklyFrequency: cfg.frequency ?? 7,
        price,
        owner:           'partner',
        partnerId:       comp.id,
        partnershipType: pType,
      });
    }
  }
  return routes;
}

/**
 * Build a Map<competitorId, partnershipType> from game state.
 * Codeshare agreements take precedence over alliance membership for tier.
 * If a competitor is in a JV (joint venture) agreement, mark them specially.
 *
 * @param {object|null} allianceMembership   - state.allianceMembership
 * @param {Array}       codeshareAgreements  - state.codeshareAgreements
 * @param {object|null} allianceDef          - ALLIANCES entry or null
 * @param {object}      [jvRoutes]           - { [competitorId]: true } for JV partners
 * @returns {Map<string, string>}
 */
export function buildPartnershipMap(allianceMembership, codeshareAgreements, allianceDef, jvRoutes = {}, competitors = []) {
  const map = new Map();

  // Alliance members (weaker than codeshare). Membership is dynamic — read
  // from live competitor state, seeded by the founding memberIds list.
  if (allianceDef) {
    const liveIds = competitors.length
      ? allianceMembers(allianceDef.id, competitors).map(c => c.id)
      : (allianceDef.memberIds ?? []);
    for (const id of liveIds) {
      map.set(id, 'alliance');
    }
  }

  // Codeshare agreements override alliance (stronger cooperation)
  for (const ag of (codeshareAgreements ?? [])) {
    map.set(ag.competitorId, 'codeshare');
  }

  // Joint venture overrides everything (strongest)
  for (const id of Object.keys(jvRoutes)) {
    if (jvRoutes[id]) map.set(id, 'jointVenture');
  }

  return map;
}

/** Frequency assumed for a nonstop whose real schedule the caller didn't supply. */
const DIRECT_PROXY_FREQ = 7;

/**
 * Index the player's own nonstops by O&D pair, so the direct-vs-connect logit
 * can score the route that ACTUALLY exists.
 *
 * It used to score every direct with a hard-coded proxy — reference fare,
 * seven weekly departures — no matter what was really flying. A 1x/week
 * regional and a 4x-daily A320 diverted identical connecting traffic
 * (Discord 2026-09-10, wj: demand falling network-wide after an acquisition,
 * where every inherited nonstop arrives thin and still bites at full strength).
 *
 * @param {Array}  legs             - leg-level player routes (expandRoutesToLegs)
 * @param {object} seatsByRouteKey  - { [sorted O&D]: one-way weekly seats }; 0 or
 *                                    missing = unknown, and the capacity cap is
 *                                    then skipped rather than guessed.
 * @returns {Map<string, {freq: number, price: number, seats: number}>}
 */
export function buildDirectRouteIndex(legs = [], seatsByRouteKey = {}) {
  const index = new Map();
  for (const leg of legs) {
    const key   = [leg.origin, leg.destination].sort().join('-');
    const freq  = leg.weeklyFrequency ?? DIRECT_PROXY_FREQ;
    const price = leg.ticketPrice ?? referencePrice(leg.origin, leg.destination) ?? 0;
    const e = index.get(key) ?? { freq: 0, priceFreqSum: 0, price: 0, seats: 0 };
    e.freq         += freq;
    e.priceFreqSum += price * freq;
    index.set(key, e);
  }
  for (const [key, e] of index) {
    e.price = e.priceFreqSum / Math.max(e.freq, 1);
    e.seats = seatsByRouteKey?.[key] ?? 0;
  }
  return index;
}

/**
 * Share of an O&D market that stays on the 1-stop connection once the player's
 * own nonstop competes for it.
 *
 * Two rules, both of which the old proxy skipped:
 *   1. the nonstop is scored on its REAL frequency and fare;
 *   2. it can only take the passengers it has SEATS for — a thin nonstop wins
 *      its logit share up to its capacity and the spillover keeps connecting,
 *      instead of scaring traffic off the hub legs into thin air.
 *
 * @param {number} connectUtil  logit utility of the connecting itinerary
 * @param {object|undefined} direct  { freq, price, seats } from buildDirectRouteIndex
 * @param {number} refP         reference fare for the O&D
 * @param {number} odDemand     weekly one-way O&D pool (same units as `seats`)
 * @returns {{connectionShare: number, directShare: number}} each 0–1
 */
function connectionShareVsDirect(connectUtil, direct, refP, odDemand, legacy = false) {
  // Flag-off (beta) worlds keep the pre-package scoring exactly: reference fare,
  // seven weekly departures, no capacity cap. See tools/golden-master/beta-world.mjs.
  const spec  = legacy ? undefined : direct;
  const freq  = spec?.freq  ?? DIRECT_PROXY_FREQ;
  const price = spec?.price ?? refP;
  const directUtil = -PRICE_WEIGHT * (price / Math.max(refP, 1))
                     + FREQ_WEIGHT * Math.log1p(freq);
  const mx    = Math.max(connectUtil, directUtil);
  const eC    = Math.exp(connectUtil - mx);
  const eD    = Math.exp(directUtil  - mx);
  const total = eC + eD;
  // Both shares are read off the softmax (not one minus the other) so a flag-off
  // world reproduces the old arithmetic to the last bit.
  let connectionShare = eC / total;
  let directShare     = eD / total;

  // Capacity cap. Seats are one-way weekly, the same basis as odDemand.
  const seats = spec?.seats ?? 0;
  if (seats > 0 && odDemand > 0 && odDemand * directShare > seats) {
    directShare     = seats / odDemand;
    connectionShare = 1 - directShare;
  }
  return {
    connectionShare: Math.max(0, Math.min(1, connectionShare)),
    directShare:     Math.max(0, Math.min(1, directShare)),
  };
}

// ─── Connection enumeration ───────────────────────────────────────────────────

/**
 * Find all valid 1-stop connections through a hub airport.
 * A connection is valid when:
 *   - The player has AT LEAST ONE of the two legs (own metal or meaningful partner)
 *   - The O&D demand is above the minimum threshold
 *
 * @param {string}                hub
 * @param {Map}                   adjacencyIndex    - from buildAdjacencyIndex
 * @param {Set<string>}           playerRouteKeys   - set of route keys the player operates
 * @param {Set<string>}           directRouteKeys   - same set (for checking if direct exists)
 * @returns {Connection[]}
 */
function findConnectionsAtHub(hub, adjacencyIndex, playerRouteKeys, directRouteKeys, legacy = false) {
  const touchingRoutes = adjacencyIndex.get(hub) ?? [];

  // Split into routes that arrive at hub (i.e., destination === hub)
  // and routes that depart from hub (i.e., origin === hub)
  const inbound  = touchingRoutes.filter(r => r.destination === hub);
  const outbound = touchingRoutes.filter(r => r.origin      === hub);

  const connections = [];

  for (const leg1 of inbound) {
    for (const leg2 of outbound) {
      const origin = leg1.origin;
      const dest   = leg2.destination;

      // Skip trivial (same O&D as the legs themselves)
      if (origin === dest) continue;

      // Skip a tag flight's OWN internal through service: both legs belong to the
      // same multi-stop route, whose through O&D simulateTagRoute already sells.
      // Counting it here would double-book that market.
      if (leg1.tagParentId && leg1.tagParentId === leg2.tagParentId) continue;

      // Require player to own at least one leg (otherwise irrelevant)
      if (leg1.owner !== 'player' && leg2.owner !== 'player') continue;

      // O&D demand check. In a market-development world the O&D pool is the
      // developed market: the pair's own D when it has (or had) nonstop
      // service, else the stateless level its connecting frequency implies
      // (models/marketDev.js). Exactly the gravity pool otherwise.
      const minFreqOD = Math.min(leg1.weeklyFrequency ?? 0, leg2.weeklyFrequency ?? 0);
      const odDemand = Math.round(baseCityPairDemand(origin, dest) * marketDevForOD(origin, dest, minFreqOD));
      if (!odDemand || odDemand < MIN_OD_DEMAND_PAX) continue;

      // Determine best partnership type for penalty
      // If both legs are player metal → ownMetal
      // If one is partner → use the partner leg's type
      let partnershipType;
      if (leg1.owner === 'player' && leg2.owner === 'player') {
        partnershipType = 'ownMetal';
      } else {
        const partnerLeg = leg1.owner === 'partner' ? leg1 : leg2;
        partnershipType  = partnerLeg.partnershipType ?? 'interline';
      }

      const directKey    = [origin, dest].sort().join('-');
      const directExists = directRouteKeys.has(directKey);

      const totalPrice   = leg1.price + leg2.price;
      const refP         = referencePrice(origin, dest) ?? totalPrice;
      const minFreq      = Math.min(leg1.weeklyFrequency, leg2.weeklyFrequency);

      // Logit utility for connection vs direct
      const penalty        = CONNECTION_PENALTY[partnershipType] ?? CONNECTION_PENALTY.interline;
      const connectUtil    = -penalty
                             - PRICE_WEIGHT * (totalPrice / Math.max(refP, 1))
                             + FREQ_WEIGHT  * Math.log1p(minFreq);

      let connectionShare = 1.0;
      let directShare     = 0.0;

      if (directExists) {
        // The nonstop is scored on what it really flies (and can really seat) —
        // see connectionShareVsDirect. `directRouteKeys` is a Map when the caller
        // knows the schedule and a bare Set when it doesn't; .get?.() covers both.
        ({ connectionShare, directShare } = connectionShareVsDirect(
          connectUtil, directRouteKeys.get?.(directKey), refP, odDemand, legacy));
      }

      connections.push({
        hub,
        legOneOrigin:    origin,
        legOneDest:      hub,
        legTwoDest:      dest,
        leg1Owner:       leg1.owner,
        leg2Owner:       leg2.owner,
        leg1PartnerId:   leg1.partnerId,
        leg2PartnerId:   leg2.partnerId,
        partnershipType,
        leg1Freq:        leg1.weeklyFrequency,
        leg2Freq:        leg2.weeklyFrequency,
        leg1Price:       leg1.price,
        leg2Price:       leg2.price,
        totalPrice,
        odDemand,
        directExists,
        connectionShare,
        directShare,
      });
    }
  }

  return connections;
}

// ─── Primary exports ──────────────────────────────────────────────────────────

/**
 * Compute the full set of 1-stop connections in the player's network,
 * including partner route pairings.
 *
 * Returns all Connection objects for inspection / UI display.
 *
 * @param {Array}   playerRoutes       - state.routes
 * @param {Array}   competitors        - state.competitors
 * @param {Map}     partnershipMap     - from buildPartnershipMap
 * @returns {Connection[]}
 */
export function buildAllConnections(playerRoutes, competitors, partnershipMap, seatsByRouteKey = {}, legacy = false) {
  // Expand tag flights into their legs so every airport they touch (including
  // intermediate stops) is a real network node that can form/feed connections.
  const legRoutes        = expandRoutesToLegs(playerRoutes);
  // Feed onto the player's legs comes from PARTNERS only — alliance, codeshare,
  // joint venture — at their real partnership tier. A stranger's passengers do
  // not through-connect onto you; the residual self-connect and unmodeled-world
  // traffic is the gateway pool (demand.js connectingAtEndpoint). Decided
  // 2026-09-05 (HUB_CONNECTIVITY_PLAN.md Phase 2): feed is what agreements buy.
  const partnerRoutes    = buildPartnerRoutes(competitors, Object.fromEntries(partnershipMap));
  // Map, not Set: the direct-vs-connect logit needs the nonstop's real frequency
  // and fare, and its seat count for the capacity cap. Map.has() keeps every
  // existing "does a direct exist" check working unchanged.
  const playerRouteKeys  = buildDirectRouteIndex(legRoutes, seatsByRouteKey);
  const adjacencyIndex   = buildAdjacencyIndex(legRoutes, partnerRoutes);

  // Hub airports = every airport a player leg touches (intermediate stops included)
  const hubCandidates = new Set();
  for (const r of legRoutes) {
    hubCandidates.add(r.origin);
    hubCandidates.add(r.destination);
  }

  const allConnections = [];
  for (const hub of hubCandidates) {
    const conns = findConnectionsAtHub(hub, adjacencyIndex, playerRouteKeys, playerRouteKeys, legacy);
    allConnections.push(...conns);
  }

  return allConnections;
}

/**
 * Build a CannibalizationMap: for each player route, what fraction of its
 * connecting demand survives after the direct routes steal their share?
 *
 * A route may appear as leg 1 in multiple connections — the factors compound
 * multiplicatively (each direct route independently siphons a portion).
 * We cap compounding so a single route can't be reduced below 20% of connecting demand.
 *
 * @param {Connection[]} connections   - from buildAllConnections
 * @returns {Object}  { [routeKey]: number }  0.2–1.0
 */
export function buildCannibalizationMap(connections) {
  const factors = {};   // routeKey → accumulated factor

  for (const conn of connections) {
    if (!conn.directExists) continue;  // no direct competitor — no cannibalization

    const leg1Key = [conn.legOneOrigin, conn.legOneDest].sort().join('-');
    const leg2Key = [conn.legOneDest,   conn.legTwoDest].sort().join('-');
    const share   = conn.connectionShare;  // fraction that stays on the connection

    // Multiply into each leg's factor (compound across multiple competing directs)
    factors[leg1Key] = (factors[leg1Key] ?? 1.0) * share;
    factors[leg2Key] = (factors[leg2Key] ?? 1.0) * share;
  }

  // Enforce floor of 0.20 so a route always keeps at least 20% of connecting pax
  for (const key of Object.keys(factors)) {
    factors[key] = Math.max(0.20, factors[key]);
  }

  return factors;
}

/**
 * What a weekly tick actually reads of the connection set, worked out in ONE
 * pass: the cannibalisation factors (from every connection a nonstop competes
 * with) and the connections a partner flies a leg of (partner O&D revenue and
 * partner health decay). The rest of what buildAllConnections makes, a
 * connection over two of the player's own legs with no nonstop beside it, was
 * built and dropped: on a 4,000-route airline 200,000 objects a projection, plus
 * two sorted-and-joined keys each for the 150,000 the map does read
 * (2026-11-12).
 *
 * The same enumeration in the same order with the same arithmetic as
 * buildAllConnections → findConnectionsAtHub → buildCannibalizationMap, so the
 * factors are the same numbers to the last bit (each leg's factor is a running
 * product, and the products are taken in the order the old pass took them).
 * tools/network-tick-fused-test.mjs holds the two paths to equality.
 *
 * @returns {{ partnerConnections: Connection[], cannibalizationMap: object }}
 */
export function connectionsForTick(playerRoutes, competitors, partnershipMap, seatsByRouteKey = {}, legacy = false) {
  const legRoutes       = expandRoutesToLegs(playerRoutes);
  const partnerRoutes   = buildPartnerRoutes(competitors, Object.fromEntries(partnershipMap));
  const directRouteKeys = buildDirectRouteIndex(legRoutes, seatsByRouteKey);
  const adjacencyIndex  = buildAdjacencyIndex(legRoutes, partnerRoutes);

  const hubCandidates = new Set();
  for (const r of legRoutes) {
    hubCandidates.add(r.origin);
    hubCandidates.add(r.destination);
  }

  const partnerConnections = [];
  const factors = {};
  for (const hub of hubCandidates) {
    const touchingRoutes = adjacencyIndex.get(hub) ?? [];
    const inbound  = touchingRoutes.filter(r => r.destination === hub);
    const outbound = touchingRoutes.filter(r => r.origin      === hub);
    for (const leg1 of inbound) {
      const origin  = leg1.origin;
      const leg1Key = odKeyOf(origin, hub);
      for (const leg2 of outbound) {
        const dest = leg2.destination;
        if (origin === dest) continue;
        if (leg1.tagParentId && leg1.tagParentId === leg2.tagParentId) continue;
        const ownLeg1 = leg1.owner === 'player', ownLeg2 = leg2.owner === 'player';
        if (!ownLeg1 && !ownLeg2) continue;
        const ownMetal     = ownLeg1 && ownLeg2;
        const directKey    = odKeyOf(origin, dest);
        const directExists = directRouteKeys.has(directKey);
        // Nothing reads an own-metal connection no nonstop competes with.
        if (ownMetal && !directExists) continue;

        const minFreqOD = Math.min(leg1.weeklyFrequency ?? 0, leg2.weeklyFrequency ?? 0);
        const odDemand = Math.round(baseCityPairDemand(origin, dest) * marketDevForOD(origin, dest, minFreqOD));
        if (!odDemand || odDemand < MIN_OD_DEMAND_PAX) continue;

        let partnershipType;
        if (ownMetal) {
          partnershipType = 'ownMetal';
        } else {
          const partnerLeg = leg1.owner === 'partner' ? leg1 : leg2;
          partnershipType  = partnerLeg.partnershipType ?? 'interline';
        }

        const totalPrice   = leg1.price + leg2.price;
        const refP         = referencePrice(origin, dest) ?? totalPrice;
        const minFreq      = Math.min(leg1.weeklyFrequency, leg2.weeklyFrequency);
        const penalty        = CONNECTION_PENALTY[partnershipType] ?? CONNECTION_PENALTY.interline;
        const connectUtil    = -penalty
                               - PRICE_WEIGHT * (totalPrice / Math.max(refP, 1))
                               + FREQ_WEIGHT  * Math.log1p(minFreq);

        let connectionShare = 1.0;
        let directShare     = 0.0;
        if (directExists) {
          ({ connectionShare, directShare } = connectionShareVsDirect(
            connectUtil, directRouteKeys.get?.(directKey), refP, odDemand, legacy));
          const leg2Key = odKeyOf(hub, dest);
          factors[leg1Key] = (factors[leg1Key] ?? 1.0) * connectionShare;
          factors[leg2Key] = (factors[leg2Key] ?? 1.0) * connectionShare;
        }
        if (ownMetal) continue;
        partnerConnections.push({
          hub,
          legOneOrigin:    origin,
          legOneDest:      hub,
          legTwoDest:      dest,
          leg1Owner:       leg1.owner,
          leg2Owner:       leg2.owner,
          leg1PartnerId:   leg1.partnerId,
          leg2PartnerId:   leg2.partnerId,
          partnershipType,
          leg1Freq:        leg1.weeklyFrequency,
          leg2Freq:        leg2.weeklyFrequency,
          leg1Price:       leg1.price,
          leg2Price:       leg2.price,
          totalPrice,
          odDemand,
          directExists,
          connectionShare,
          directShare,
        });
      }
    }
  }
  for (const key of Object.keys(factors)) {
    factors[key] = Math.max(0.20, factors[key]);
  }
  return { partnerConnections, cannibalizationMap: factors };
}

/**
 * Index competitors by the sorted O&D route-keys they operate nonstop.
 * Used by the partner-feed model to find head-to-head nonstop competition.
 *
 * @param {object[]} competitors  - live competitor airline objects (with .routes)
 * @returns {Map<string, object[]>}  sorted routeKey → competitors serving it
 */
// Memoised on the competitor array's identity — same contract as rivalIndexFor
// (see RIVAL_INDEX_CACHE below): a changed roster is always a new array.
// runNetworkTick builds this index once per call, and the preview path calls
// runNetworkTick once per CANDIDATE — 75 aircraft in the planner, 150 markets in
// the finder — so on a full Headwinds world every rival's route map was
// re-indexed hundreds of times to produce the identical Map. Read-only at every
// call site (partner-feed head-to-head lookup), so one shared index is safe.
const COMP_ROUTE_INDEX_CACHE = new WeakMap();

export function buildCompetitorRouteIndex(competitors = []) {
  const hit = competitors && COMP_ROUTE_INDEX_CACHE.get(competitors);
  if (hit) return hit;
  const index = new Map();
  for (const comp of competitors) {
    for (const routeKey of Object.keys(comp.routes ?? {})) {
      // competitor route keys are already sorted 'A-B', but normalise defensively
      const key = routeKey.split('-').sort().join('-');
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(comp);
    }
  }
  if (competitors) COMP_ROUTE_INDEX_CACHE.set(competitors, index);
  return index;
}

/**
 * Build the synthetic "outside option" offer for an O&D market: the aggregate of
 * every alternative itinerary a traveller can choose instead of the player's
 * connection (other carriers' nonstops, connections over other hubs, not flying).
 * Priced at the market reference fare, high frequency, effectively unlimited
 * capacity, plus a utility bonus so it dominates unless the connection is
 * genuinely attractive. This is what prevents a single connection from ever
 * capturing 100% of a city-pair market.
 *
 * @param {RouteMarket} market
 * @returns {AirlineOffer}
 */
function buildOutsideOptionOffer(market) {
  const economyPrice = market.referencePrice;
  return {
    airlineId:         '__outside__',
    origin:            market.origin,
    destination:       market.destination,
    economyPrice,
    businessPrice:     Math.round(economyPrice * BUSINESS_PRICE_MULTIPLIER),
    weeklyFrequency:   OUTSIDE_OPTION_FREQUENCY,
    seatsPerFlight:    1e9,
    economySeats:      1e12,   // never capacity-capped — absorbs all residual demand
    businessSeats:     1e12,
    qualityScore:      OUTSIDE_OPTION_QUALITY,
    connectivityBonus: OUTSIDE_OPTION_CONN_BONUS,
  };
}

/**
 * Build the player's connecting-itinerary offer for an O&D market.
 * Carries the connection penalty (as a negative connectivity bonus), the
 * combined two-leg fare, and a capacity ceiling derived from the thinner of the
 * two legs — a single O&D can only claim a small slice of each spoke flight.
 *
 * @param {Connection}  conn
 * @param {RouteMarket} market
 * @returns {AirlineOffer}
 */
function buildPlayerConnectionOffer(conn, market, legacy = false) {
  const basePenalty = CONNECTION_PENALTY[conn.partnershipType] ?? CONNECTION_PENALTY.interline;
  const penalty   = legacy ? basePenalty : connectionPenaltyFor(
    basePenalty, connectionTimeRatio(conn.legOneOrigin, conn.hub, conn.legTwoDest));
  const minFreq   = Math.min(conn.leg1Freq, conn.leg2Freq);
  // Seats this O&D can realistically claim on the thinner leg, over the week.
  const econSeats = Math.max(
    1,
    Math.round(minFreq * ASSUMED_SEATS_PER_FLIGHT * CONNECTING_SEAT_FRACTION),
  );
  const economyPrice = legacy ? conn.totalPrice : throughFare(conn.totalPrice, conn.legOneOrigin, conn.legTwoDest);
  return {
    airlineId:         '__player_conn__',
    origin:            market.origin,
    destination:       market.destination,
    economyPrice,
    businessPrice:     Math.round(economyPrice * BUSINESS_PRICE_MULTIPLIER),
    weeklyFrequency:   minFreq,
    seatsPerFlight:    ASSUMED_SEATS_PER_FLIGHT,
    economySeats:      econSeats,
    businessSeats:     Math.max(1, Math.round(econSeats * 0.13)),
    qualityScore:      CONNECTION_QUALITY_SCORE,
    connectivityBonus: -penalty,    // connections are less attractive than nonstops
  };
}

/**
 * Compute partner O&D revenue: the player's prorate share of the revenue from
 * connecting itineraries where exactly one leg is partner metal.
 *
 * Unlike the old model — which booked ~100% of every city-pair market onto the
 * player's connection — this runs each O&D through the same discrete-choice
 * market-share model the direct routes use. The player's connecting itinerary
 * competes against any competitor nonstops on that O&D plus an outside option
 * representing all other itineraries, so its captured share is realistically
 * bounded and further capped by the connecting capacity of the thinner leg.
 *
 * @param {Connection[]}  connections
 * @param {object}        [options]
 * @param {object}        [options.gameDate={month:6}]       - { month } for seasonality
 * @param {Map<string,object[]>} [options.competitorRouteIndex]
 *        sorted-routeKey → array of competitor airline objects serving that O&D nonstop
 * @returns {{ totalRevenue: number, totalPax: number, entries: PartnerODEntry[] }}
 */
export function computePartnerODRevenue(connections, options = {}) {
  const {
    gameDate = { month: 6 },
    competitorRouteIndex = null,
    demandMultFor = null,   // (origin, dest) → world-event demand multiplier
    rivalIndex = undefined, // rivalIndexFor(state): RIVALS_OFF = old rules, undefined = modern, no rivals
  } = options;
  const legacy = isLegacy(rivalIndex);

  const entries = [];
  let totalRevenue = 0;
  let totalPax     = 0;   // partner-fed (interline/codeshare/alliance) connecting pax

  // ── Group mixed-leg connections by directional O&D market ────────────────────
  // Every distinct routing that serves the same origin→destination direction
  // competes for ONE shared market. Scoring them together (rather than once per
  // routing) prevents the same demand being booked several times over. Grouping
  // is directional — matching how the rest of the sim treats each travel
  // direction as its own one-way market — so outbound and return don't cannibalise
  // each other.
  const byOD = new Map();   // dirKey → { origin, dest, routings: Map<sig, conn> }
  for (const conn of connections) {
    const mixedLegs = (conn.leg1Owner === 'player') !== (conn.leg2Owner === 'player');
    if (!mixedLegs) continue;

    const origin = conn.legOneOrigin;
    const dest   = conn.legTwoDest;
    const dirKey = `${origin}-${dest}`;            // directional

    if (!byOD.has(dirKey)) byOD.set(dirKey, { dirKey, origin, dest, routings: new Map() });
    // Collapse exact-duplicate enumerations of the same routing (same hub/metal).
    const sig = `${conn.hub}|${conn.leg1Owner}`;
    const group = byOD.get(dirKey);
    if (!group.routings.has(sig)) group.routings.set(sig, conn);
  }

  for (const { origin, dest, routings } of byOD.values()) {
    const odKey = [origin, dest].sort().join('-');   // display key (unordered)
    const market = buildRouteMarket(origin, dest, gameDate, 1,
      demandMultFor ? demandMultFor(origin, dest) : 1);
    if (!market.baseWeeklyDemand) continue;

    // One offer per distinct player routing, all competing in the same market.
    const offers   = [];
    const routingMeta = new Map();   // offerId → { conn, prorate, hub, playerLeg }
    let i = 0;
    for (const conn of routings.values()) {
      const playerLeg    = conn.leg1Owner === 'player' ? 'leg1' : 'leg2';
      const playerOrigin = playerLeg === 'leg1' ? conn.legOneOrigin : conn.hub;
      const playerDest   = playerLeg === 'leg1' ? conn.hub          : conn.legTwoDest;
      const playerMiles  = routeDistance(playerOrigin, playerDest);
      const totalMiles   = routeDistance(origin, dest);
      if (!playerMiles || !totalMiles) continue;
      // On the way, or not sold — the rule own-metal and rival connections
      // follow (ownMetalMarketScore, rivalOneStopOffersFor). A partner routing
      // that doubles back used to be offered like any other.
      if (routeDistance(origin, conn.hub) + routeDistance(conn.hub, dest) > MAX_CIRCUITY * totalMiles) continue;

      const partnerType = conn.partnershipType;
      const prorate = Math.max(
        playerMiles / totalMiles,
        PRORATE_FLOOR[partnerType] ?? PRORATE_FLOOR.interline,
      );

      const offer = buildPlayerConnectionOffer(conn, market, legacy);
      offer.airlineId = `__player_conn__${i++}`;
      offers.push(offer);
      routingMeta.set(offer.airlineId, {
        conn, prorate, playerMiles, totalMiles,
        hub: conn.hub, partnerType,
        partnerLeg: playerLeg === 'leg1' ? 'leg2' : 'leg1',
      });
    }
    if (offers.length === 0) continue;

    // Competitor nonstops on this O&D, rival one-stops over their hubs, and
    // the ever-present outside option.
    for (const competitor of (competitorRouteIndex?.get(odKey) ?? [])) {
      const offer = buildCompetitorOffer(competitor, market);
      if (offer) offers.push(offer);
    }
    if (rivalsOn(rivalIndex)) offers.push(...rivalOneStopOffersFor(rivalIndex, market));
    offers.push(buildOutsideOptionOffer(market));

    // Score the whole market once; sum the player's routings.
    const results = computeMarketShare(market, offers, { legacy });
    for (const r of results) {
      const meta = routingMeta.get(r.airlineId);
      if (!meta) continue;   // competitor / outside option

      const pax = Math.round(r.totalPax * CONNECTION_LOAD_FACTOR);
      if (pax <= 0) continue;

      const grossItinRevenue = r.totalRevenue * CONNECTION_LOAD_FACTOR;
      const playerRevenue    = Math.round(grossItinRevenue * meta.prorate);

      totalRevenue += playerRevenue;
      totalPax     += pax;
      entries.push({
        odKey,
        ...(legacy ? {} : { origin, dest }),   // direction — the tick seats feed on the player leg
        hub:               meta.hub,
        partnerLeg:        meta.partnerLeg,
        pax,
        playerRevenue,
        capturedShare:     +(r.leisureShare ?? 0).toFixed(4),
        playerLegMileage:  Math.round(meta.playerMiles),
        totalMileage:      Math.round(meta.totalMiles),
        partnershipType:   meta.partnerType,
      });
    }
  }

  return { totalRevenue, totalPax, entries };
}

/**
 * Compute how much partnership health decay to apply this week.
 * Decay fires when the player operates a direct route that competes with a
 * joint-venture partner's connecting traffic.
 *
 * @param {Connection[]}  connections
 * @param {Map}           partnershipMap   - { competitorId → type }
 * @returns {{ [competitorId]: number }}  health points to subtract (0–10 per route)
 */
export function computePartnerHealthDecay(connections, partnershipMap) {
  const decay = {};

  for (const conn of connections) {
    if (!conn.directExists) continue;

    // Only matters when a partner is involved
    const partnerIds = [conn.leg1PartnerId, conn.leg2PartnerId].filter(Boolean);
    if (partnerIds.length === 0) continue;

    for (const pid of partnerIds) {
      const pType = partnershipMap.get(pid);
      if (!pType) continue;

      // Stronger partnerships feel more betrayed by a competing direct
      const decayPerRoute = {
        jointVenture: 8,   // JV partners lose serious trust
        codeshare:    4,
        alliance:     2,
        interline:    1,
      }[pType] ?? 1;

      // Scale by how much demand the direct actually siphons
      const siphonedFraction = conn.directShare;
      const effectiveDecay   = Math.round(decayPerRoute * siphonedFraction);

      decay[pid] = (decay[pid] ?? 0) + effectiveDecay;
    }
  }

  return decay;
}

// ─── Preview helper (for RoutePlanner UI) ────────────────────────────────────

/**
 * getCannibalizationPreview
 *
 * Call this BEFORE the player commits to launching a new direct route.
 * Returns a summary of which existing connections would be affected, how much
 * connecting pax would shift to the direct, and the estimated revenue impact.
 *
 * @param {object}  prospectiveRoute   - { origin, destination, ticketPrice?, weeklyFrequency? }
 * @param {Array}   playerRoutes       - current state.routes
 * @param {Array}   competitors        - state.competitors
 * @param {Map}     partnershipMap     - from buildPartnershipMap
 * @returns {{
 *   affectedConnections: Connection[],
 *   totalStealPax:       number,
 *   totalStealRevenue:   number,
 *   partnerRisk:         { competitorId: string, type: string, decayPoints: number }[],
 *   summary:             string,
 * }}
 */
export function getCannibalizationPreview(
  prospectiveRoute,
  playerRoutes,
  competitors,
  partnershipMap
) {
  const { origin, destination } = prospectiveRoute;
  const directKey = [origin, destination].sort().join('-');

  // Temporarily add the prospective route to the player network
  const augmentedRoutes = [
    ...playerRoutes,
    {
      origin,
      destination,
      weeklyFrequency: prospectiveRoute.weeklyFrequency ?? 7,
      ticketPrice:     prospectiveRoute.ticketPrice ?? referencePrice(origin, destination),
    },
  ];

  // Build connections with the new route included
  const connections    = buildAllConnections(augmentedRoutes, competitors, partnershipMap);

  // Filter to only connections that are affected by THIS new direct route
  const affected = connections.filter(
    c => c.directExists && [c.legOneOrigin, c.legTwoDest].sort().join('-') === directKey
  );

  const LOAD_FACTOR = 0.72;
  let totalStealPax     = 0;
  let totalStealRevenue = 0;

  for (const c of affected) {
    const stolenPax = Math.round(c.odDemand * c.directShare * LOAD_FACTOR);
    const price     = prospectiveRoute.ticketPrice ?? referencePrice(origin, destination) ?? c.totalPrice;
    totalStealPax     += stolenPax;
    totalStealRevenue += stolenPax * price;
  }

  // Partner risk
  const partnerRisk = [];
  const decayMap    = computePartnerHealthDecay(affected, partnershipMap);
  for (const [pid, pts] of Object.entries(decayMap)) {
    const pType = partnershipMap.get(pid);
    partnerRisk.push({ competitorId: pid, type: pType, decayPoints: pts });
  }

  // Human-readable summary
  const hasPartnerRisk = partnerRisk.length > 0;
  const summary = affected.length === 0
    ? 'No existing connections compete with this route.'
    : `This route competes with ${affected.length} connection(s) through your hubs, `
      + `diverting ~${totalStealPax} pax/week to the direct. `
      + (hasPartnerRisk
        ? `⚠️ Strains relationship with ${partnerRisk.map(r => r.competitorId).join(', ')}.`
        : 'No partner relationships affected.');

  return {
    affectedConnections: affected,
    totalStealPax,
    totalStealRevenue,
    partnerRisk,
    summary,
  };
}

// ─── Hub competition ──────────────────────────────────────────────────────────

/** Competitor quality factor by carrier tier for presence weighting. */
const COMP_TIER_FACTOR = { budget: 0.7, legacy: 1.0, premium: 1.2 };

// One carrier's route count per airport, derived once per route map.
//
// The scan below is O(that carrier's whole network) for a single airport, and
// buildHubContestMap asks it for every designated hub, once per preview — which
// the planner and finder run per candidate. Keyed on `comp.routes` rather than
// on `comp`, so the count survives the `{...airline}` copy tickCompetitorAI
// makes each week (the route map itself is only replaced when the network
// actually changes) and is rebuilt the moment it isn't.
const ROUTES_AT_CACHE = new WeakMap();

/** Routes a competitor operates touching an airport. */
function competitorRoutesAt(comp, code) {
  const routes = comp?.routes;
  if (!routes) return 0;
  let counts = ROUTES_AT_CACHE.get(routes);
  if (!counts) {
    counts = new Map();
    for (const key of Object.keys(routes)) {
      const i = key.indexOf('-');
      const a = key.slice(0, i), b = key.slice(i + 1);
      counts.set(a, (counts.get(a) ?? 0) + 1);
      if (b !== a) counts.set(b, (counts.get(b) ?? 0) + 1);
    }
    ROUTES_AT_CACHE.set(routes, counts);
  }
  return counts.get(code) ?? 0;
}

/**
 * Build the hub contest map: for each player-designated airport, how contested
 * is the connecting-traffic pool? A competitor "hubs" at an airport when it's
 * their homeHub or they operate 6+ routes there.
 *
 *   playerWeight = playerRoutesAt × (1 + captureRate(tier))
 *   compWeight   = competitorRoutesAt × tierFactor (budget 0.7 / legacy 1.0 / premium 1.2)
 *   contestFactor = playerWeight / (playerWeight + Σ compWeights)
 *
 * @returns {{ [code]: { playerShare, contestFactor, compWeight, rivals: [{id,name,weight}] } }}
 */
export function buildHubContestMap(competitors = [], routeCountByAirport = {}, hubs = {}) {
  const map = {};
  for (const [code, hubData] of Object.entries(hubs)) {
    const tierDef      = HUB_TIERS[hubData?.tier] ?? HUB_TIERS[1];
    const playerRoutes = routeCountByAirport[code] ?? 0;
    const playerWeight = Math.max(0.5, playerRoutes) * (1 + (tierDef.captureRate ?? 0));

    let compSum = 0;
    const rivals = [];
    for (const comp of competitors) {
      const routesAt = competitorRoutesAt(comp, code);
      if (routesAt === 0) continue;
      const isHubbed = comp.homeHub === code || routesAt >= 6;
      if (!isHubbed) continue;
      const w = routesAt * (COMP_TIER_FACTOR[comp.tier] ?? 1.0);
      compSum += w;
      rivals.push({ id: comp.id, name: comp.name, weight: +w.toFixed(1) });
    }

    const share = playerWeight / (playerWeight + compSum);
    map[code] = {
      playerShare:   +share.toFixed(3),
      contestFactor: +share.toFixed(3),
      compWeight:    +compSum.toFixed(1),
      rivals:        rivals.sort((a, b) => b.weight - a.weight),
    };
  }
  return map;
}


// ─── Itinerary quality (HUB_CONNECTIVITY_PLAN.md Phase 3) ────────────────────
//
// What a stop costs the traveller, and what a connection sells for. Both
// apply to EVERY connecting offer — own-metal, partner-fed and rival one-stop —
// so no carrier's connection is scored by a different rule.

/** The trip-time ratio the per-tier connection penalties were calibrated for: a
 *  typical long-haul stop (JFK–AMS via FRA ≈ 1.37). */
export const CONNECTION_TIME_BASE = 1.35;
/** Hours a connection adds at the hub: minimum connect time plus the second leg's taxi and climb. */
export const CONNECT_TIME_HOURS = 1.5;
/** Clamp on the penalty scaling — an on-the-way stop earns a small discount, a doubling stop pays up to 2.5×. */
export const CONNECTION_TIME_FACTOR_MIN = 0.8;
export const CONNECTION_TIME_FACTOR_MAX = 2.5;
/** A connection sells at no more than this × the nonstop reference fare (decision 2, Phase 3). */
export const THROUGH_FARE_INDEX = 1.0;

const APPROX_CRUISE_KMH = 800, APPROX_LEG_OVERHEAD_H = 0.5;
/** Fleet-independent block time for pricing a stop — not the scheduling model. */
export function approxBlockHours(km) {
  return (km || 0) / APPROX_CRUISE_KMH + APPROX_LEG_OVERHEAD_H;
}

/**
 * (block A→H + connect time + block H→C) ÷ block A→C. Circuity lives inside
 * this: a longer path is a longer trip. MIA–ATL via MCO ≈ 2.2 (the stop doubles
 * a 90-minute sector); JFK–AMS via FRA ≈ 1.4.
 */
export function connectionTimeRatio(origin, hub, dest, connectHours = CONNECT_TIME_HOURS) {
  const direct = routeDistance(origin, dest);
  if (!(direct > 0)) return CONNECTION_TIME_BASE;
  const via = approxBlockHours(routeDistance(origin, hub)) + connectHours + approxBlockHours(routeDistance(hub, dest));
  return via / approxBlockHours(direct);
}

/** The tier / partnership penalty scaled by how much of the traveller's time the stop costs. */
/**
 * How much more a connection is disliked than the tier/partnership base
 * penalties say. Those bases date from when the only connections in the game
 * were the player's own, priced at the sum of their legs and so rarely
 * competitive; at equal fare they let a one-stop over a Major Hub take ~42%
 * of a pair against a nonstop. Airline QSI practice puts a one-stop at a
 * fifth to a third of a nonstop's preference. ×2 lands at ~35% for a typical
 * stop and ~15% for one that doubles the trip. Measured balance-neutral on a
 * dense network (connections there are seat-bound, not preference-bound —
 * HUB_CONNECTIVITY_PLAN.md §0); it bites where seats are not scarce, which is
 * where a connection beating a half-empty nonstop was visibly wrong.
 * Modern rule only — the legacy path never calls this.
 */
export const CONNECTION_PENALTY_SCALE = 2;

export function connectionPenaltyFor(basePenalty, timeRatio) {
  const f = Math.min(CONNECTION_TIME_FACTOR_MAX, Math.max(CONNECTION_TIME_FACTOR_MIN, timeRatio / CONNECTION_TIME_BASE));
  return basePenalty * f * CONNECTION_PENALTY_SCALE;
}

/**
 * A connection is priced against the NONSTOP market, not additively: the sum
 * of two leg fares on a triangle is structurally above the through reference,
 * and real carriers do not sell it that way. Never above the sum of legs.
 */
export function throughFare(sumOfLegs, origin, dest) {
  const ref = referencePrice(origin, dest);
  if (!(ref > 0)) return sumOfLegs;
  return Math.min(sumOfLegs, Math.round(ref * THROUGH_FARE_INDEX));
}

// ─── Rival one-stop itineraries (HUB_CONNECTIVITY_PLAN.md Phase 1b) ─────────
//
// Until this, the only airline in the game that sold a connection was the
// player. Rival hubs were three fudges (a connectivity bump on their nonstops,
// a contest factor on the player's external pool, a bump to the outside option
// in the player's connecting markets). Now a rival with a declared hub H flying
// A–H and H–C puts a real A→H→C offer into the A–C market — the player's
// nonstop market, their own-metal markets and their partner markets — through
// the same logit that books everyone else. On unless state.rivalItineraries === false.

/** Routings longer than this × the nonstop distance are not sold (DOH between JFK and CDG). */
export const MAX_CIRCUITY = 1.5;

/** The prefix every rival one-stop offer id carries; the UI attributes share by it. */
export const RIVAL_CONN_PREFIX = '__rival_conn__';

/**
 * A rival airport's hub tier from its spoke count, on the PLAYER's own
 * `HUB_TIERS[t].routesRequired` thresholds (4 / 20 / 50) — null below tier 1.
 * The rule you live under is the rule they live under.
 */
export function rivalHubTierForSpokes(spokes) {
  let tier = null;
  for (const t of [1, 2, 3]) {
    if (spokes >= (HUB_TIERS[t]?.routesRequired ?? Infinity)) tier = t;
  }
  return tier;
}

/**
 * Index every rival's declared hubs and the legs radiating from them.
 *
 *   Map<competitorId, {
 *     rival,
 *     legs:   Map<hub, Map<spoke, routeConfig>>,   // every hub the rival declares
 *     tierAt: Map<hub, tier>,                      // only hubs that qualify
 *   }>
 *
 * Declared hubs only (decision 1): an AI carrier's `homeHub` and earned
 * `secondaryHub`; a human rival's designated `hubs` map when the rival view
 * carries one (Phase 5), else its `homeHub`. A human hub keeps its real
 * designated tier (a focus city is a tier-0 connection point, as it is for you);
 * an AI hub is tiered by spoke count. Built once per tick; ~0.2 ms for a full
 * AI bank.
 */
export function buildRivalHubIndex(competitors = []) {
  const idx = new Map();
  for (const c of competitors ?? []) {
    if (!c?.id || !c.routes) continue;
    const declared = c.hubs && typeof c.hubs === 'object'
      ? Object.keys(c.hubs)
      : [c.homeHub, c.secondaryHub].filter(Boolean);
    if (declared.length === 0) continue;
    const hubSet = new Set(declared);
    const legs = new Map();
    for (const [key, cfg] of Object.entries(c.routes)) {
      if (!cfg) continue;
      const [a, b] = key.split('-');
      for (const h of [a, b]) {
        if (!hubSet.has(h)) continue;
        const spoke = h === a ? b : a;
        if (!legs.has(h)) legs.set(h, new Map());
        // Leg fare resolved ONCE here, not per market lookup: a 75-carrier
        // world asks for ~1,500 O&Ds a tick and referencePrice is the cost.
        legs.get(h).set(spoke, { ...cfg, legPrice: rivalLegPrice(cfg, h, spoke) });
      }
    }
    const tierAt = new Map();
    for (const [h, m] of legs) {
      const designated = c.hubs?.[h]?.tier;
      const tier = designated != null ? designated : rivalHubTierForSpokes(m.size);
      if (tier != null && m.size >= 2) tierAt.set(h, tier);
    }
    idx.set(c.id, { rival: c, legs, tierAt });
  }
  // Second key: spoke → the (rival, hub) pairs that fly it. A market lookup then
  // walks only the hubs its ORIGIN is a spoke of, not every hub in the world.
  const bySpoke = new Map();
  for (const entry of idx.values()) {
    for (const [h] of entry.tierAt) {
      for (const spoke of entry.legs.get(h).keys()) {
        if (!bySpoke.has(spoke)) bySpoke.set(spoke, []);
        bySpoke.get(spoke).push({ entry, hub: h });
      }
    }
  }
  idx.bySpoke = bySpoke;
  return idx;
}

// One index per competitors array per tick / render. The array's identity is
// stable within a tick and changes on every new state, which is exactly the
// cache lifetime we want.
const RIVAL_INDEX_CACHE = new WeakMap();

/**
 * The hub-connectivity package (HUB_CONNECTIVITY_PLAN.md) is ONE switch,
 * `state.rivalItineraries`, and it is part of the engine: ON unless a state
 * says `false` (Dave, 2026-10-17 — no longer a world-setup option). Off means
 * the whole package is off — rival one-stops, through-fares, the time-scaled
 * connection penalty, partner feed in real seats, AND the spill/choke rewrite
 * of computeMarketShare — and a world ticks byte-for-byte as it did before the
 * package existed (tools/golden-master/beta-world.mjs locks that). Only the
 * pre-package beta worlds run that way: the Headwinds server stamps them an
 * explicit `false` every tick (worldConfig.rivalItinerariesOf).
 */
export function hubPackageOn(state) {
  return state?.rivalItineraries !== false;
}

/**
 * The value rivalIndexFor hands out when the package is OFF. A real object,
 * not null, so "the caller passed nothing" (tests, tools: modern rules, no
 * rivals) and "the world is off" (legacy rules) can never be confused.
 */
export const RIVALS_OFF = Object.freeze({ off: true, size: 0, bySpoke: new Map() });
const EMPTY_RIVAL_INDEX = Object.freeze({ off: false, size: 0, bySpoke: new Map() });

/** True when `rivalIndex` says the world runs the OLD rules (came from an off world). */
export function isLegacy(rivalIndex) { return rivalIndex?.off === true; }
/** True when the package is on and a rival index (possibly empty) was supplied. */
export function rivalsOn(rivalIndex) { return rivalIndex != null && rivalIndex.off !== true; }

/**
 * The rival hub index for this state: RIVALS_OFF when the package is off, an
 * empty index when it is on but nobody else is in the world yet (still the
 * modern rules), else the built index. Every call site that can put a rival
 * offer into a market takes this.
 */
export function rivalIndexFor(state) {
  if (!hubPackageOn(state)) return RIVALS_OFF;
  const comps = state.competitors;
  if (!Array.isArray(comps) || comps.length === 0) return EMPTY_RIVAL_INDEX;
  let idx = RIVAL_INDEX_CACHE.get(comps);
  if (!idx) { idx = buildRivalHubIndex(comps); RIVAL_INDEX_CACHE.set(comps, idx); }
  return idx;
}

/** Seats per flight a rival leg carries, from whatever its config publishes. */
function rivalLegSeats(rival, cfg) {
  if (cfg.seatsPerWeek != null && cfg.frequency > 0) return Math.round(cfg.seatsPerWeek / cfg.frequency);
  if (cfg.seats != null) return cfg.seats;
  const t = cfg.aircraftType ? getAircraftType(cfg.aircraftType) : null;
  return t?.seats ?? TIER_SEAT_TARGET[rival.tier] ?? 180;
}

/** A rival leg's economy fare: the published fare for a human, ref × multiplier for an AI. */
function rivalLegPrice(cfg, a, b) {
  if (cfg.economyFare != null) return Math.max(1, Math.round(cfg.economyFare));
  return Math.round(referencePrice(a, b) * (cfg.priceMultiplier ?? 1));
}

/**
 * The rival one-stop offer for one routing — §3.3 of the plan. Mirrors the
 * player's own `__own_conn__` offer line for line: sum-of-legs fare (decision 2;
 * through-fares are Phase 3), the thinner leg's frequency, the tier's
 * connecting seat fraction of the thinner leg's seats, the rival's own quality
 * plus half the tier bonus, and the tier's connection penalty as the
 * connectivity term. `via` carries what the UI needs to name the routing.
 */
export function buildRivalConnectionOffer(rival, hub, tier, legIn, legOut, market, circuity) {
  const tierDef = HUB_TIERS[tier] ?? HUB_TIERS[1];
  const pIn  = legIn.legPrice  ?? rivalLegPrice(legIn,  market.origin, hub);
  const pOut = legOut.legPrice ?? rivalLegPrice(legOut, hub, market.destination);
  const economyPrice = throughFare(pIn + pOut, market.origin, market.destination);
  const timeRatio = connectionTimeRatio(market.origin, hub, market.destination);
  const freq = Math.min(legIn.frequency ?? 0, legOut.frequency ?? 0);
  if (!(freq > 0)) return null;
  const seatFraction = ({ 0: 0.10, 1: 0.15, 2: 0.18, 3: 0.22 })[tier] ?? CONNECTING_SEAT_FRACTION;
  const thinnerSeats = Math.min(
    (legIn.frequency ?? 0)  * rivalLegSeats(rival, legIn),
    (legOut.frequency ?? 0) * rivalLegSeats(rival, legOut));
  const econSeats = Math.max(1, Math.round(thinnerSeats * seatFraction));
  const bizSeats  = Math.max(1, Math.round(econSeats * 0.13));
  return {
    airlineId:         `${RIVAL_CONN_PREFIX}${rival.id}__${hub}`,
    origin:            market.origin,
    destination:       market.destination,
    economyPrice,
    businessPrice:     Math.round(economyPrice * BUSINESS_PRICE_MULTIPLIER),
    weeklyFrequency:   freq,
    seatsPerFlight:    ASSUMED_SEATS_PER_FLIGHT,
    economySeats:      econSeats,
    businessSeats:     bizSeats,
    totalSeats:        econSeats + bizSeats,
    qualityScore:      (rival.baseQualityScore ?? 60) + Math.round((tierDef.qualityBonus ?? 0) / 2) + (rival.allianceId ? 3 : 0),
    connectivityBonus: -connectionPenaltyFor(tierDef.connPenalty ?? CONNECTION_PENALTY.ownMetal, timeRatio),
    via: { competitorId: rival.id, name: rival.name, hub, tier, circuity, timeRatio, legInPrice: pIn, legOutPrice: pOut },
  };
}

/**
 * Every rival one-stop routing sold in this market. For each rival, for each
 * qualifying hub H not at either end: it must fly both A–H and H–C, must NOT fly
 * A–C nonstop (its nonstop already speaks for it), and the routing must not
 * exceed MAX_CIRCUITY. ~140 set probes per market against a full AI bank.
 */
export function rivalOneStopOffersFor(rivalIndex, market) {
  if (!rivalIndex || rivalIndex.size === 0) return [];
  const A = market.origin, C = market.destination;
  const key = [A, C].sort().join('-');
  const direct = routeDistance(A, C) || 0;
  const out = [];
  for (const { entry, hub: h } of (rivalIndex.bySpoke?.get(A) ?? [])) {
    const { rival, legs, tierAt } = entry;
    if (h === A || h === C) continue;
    if (rival.routes?.[key]) continue;                // their nonstop speaks
    const m = legs.get(h);
    const legIn = m.get(A), legOut = m.get(C);
    if (!legIn || !legOut) continue;
    const tier = tierAt.get(h);
    const circuity = direct > 0
      ? ((routeDistance(A, h) || 0) + (routeDistance(h, C) || 0)) / direct
      : Infinity;
    if (!(circuity <= MAX_CIRCUITY)) continue;
    const offer = buildRivalConnectionOffer(rival, h, tier, legIn, legOut, market, circuity);
    if (offer) out.push(offer);
  }
  return out;
}

// ─── Own-metal itinerary revenue ─────────────────────────────────────────────

/**
 * Own-metal O&D markets a hub scores per tick, whatever its size: its best
 * `MAX_OWN_METAL_ODS_PER_HUB` by ownMetalMarketScore. Every pair of spokes is
 * a market and each scored market is a full share fight, so the list has to be
 * cut — the question is which markets survive it.
 */
export const MAX_OWN_METAL_ODS_PER_HUB = 150;
/**
 * ...plus each spoke's own best few partners over the hub, so the cut grows
 * with the hub (a 150-spoke focus city scores a few hundred markets, not the
 * 150 a 20-spoke one does) and no route is left without connecting feed
 * because bigger cities filled the list.
 */
export const OWN_METAL_MARKETS_PER_SPOKE = 2;

/**
 * What an A–hub–C market is worth to the cut: its O&D demand, weighted by how
 * a traveller rates the stop (the same time-scaled penalty the share fight
 * applies, at the default own-metal base so the ranking is the hub's geometry
 * and nothing else). 0 = not sold at all: a routing longer than MAX_CIRCUITY ×
 * the nonstop distance, the rule rival one-stops already follow.
 *
 * The cut used to rank on raw demand. The biggest city pairs among a hub's
 * spokes are neighbours of each other (Tokyo–Osaka, Seoul–Tokyo, Dubai–London),
 * so a 147-spoke JFK spent all 150 places on markets nobody would fly through
 * New York and sold one passenger a week (Discord, Matthijs 2026-11-10), while
 * 4,000 sensible pairs were never scored.
 */
export function ownMetalMarketScore(odDemand, kmIn, kmOut, kmDirect) {
  if (!(odDemand > 0)) return 0;
  if (kmDirect > 0 && (kmIn + kmOut) > MAX_CIRCUITY * kmDirect) return 0;
  const timeRatio = kmDirect > 0
    ? (approxBlockHours(kmIn) + CONNECT_TIME_HOURS + approxBlockHours(kmOut)) / approxBlockHours(kmDirect)
    : CONNECTION_TIME_BASE;
  return odDemand * Math.exp(-connectionPenaltyFor(CONNECTION_PENALTY.ownMetal, timeRatio));
}

/**
 * The cut, stated plainly: from one hub's sellable markets in enumeration
 * order (`{ score, sa, sb }`, sa/sb the two spokes), keep the best `limit` by
 * score and every spoke's best `perSpoke`; ties to the earlier market; result
 * in enumeration order. selectOwnMetalMarkets makes the same choice in one
 * pass without holding a million candidates; computeOwnMetalODRevenue applies
 * this to whatever it is handed, so a list cut once is not cut differently.
 */
export function cutOwnMetalMarkets(items, limit = Infinity, perSpoke = 0) {
  if (!Number.isFinite(limit) || items.length <= limit) return items;
  const byScore = (x, y) => items[y].score - items[x].score;   // stable: ties keep enumeration order
  const all = items.map((_, k) => k);
  const keep = new Set([...all].sort(byScore).slice(0, Math.max(0, limit)));
  if (perSpoke > 0) {
    const per = new Map();
    for (const k of all) {
      for (const s of [items[k].sa, items[k].sb]) {
        let l = per.get(s); if (!l) per.set(s, (l = []));
        l.push(k);
      }
    }
    for (const l of per.values()) for (const k of l.sort(byScore).slice(0, perSpoke)) keep.add(k);
  }
  return items.filter((_, k) => keep.has(k));
}

/**
 * How many own-metal itineraries the weekly report keeps for the UI, per hub and
 * in total. The full list is far too big to persist inside lastReport.
 */
export const OWN_METAL_ENTRIES_PER_HUB = 15;
export const OWN_METAL_ENTRIES_CAP     = 120;

/**
 * Trim ownMetalOD.entries for storage WITHOUT starving a hub.
 *
 * A flat global top-N sorted by revenue is what the report used to do, and it
 * silently emptied secondary hubs: one long-haul market out-earns a dozen
 * regional ones, so a mega-hub's markets fill the whole quota and a domestic hub
 * carrying thousands of connecting pax keeps ZERO entries. Every UI that lists
 * itineraries (AirportDetail's transit card, the HubManagement hub card) reads
 * this array, so those hubs were told "no passengers connected here last week"
 * while byHub reported thousands.
 *
 * Round-robin instead: every hub gets its best market before any hub gets its
 * second, so the cap costs a hub depth, never presence. Output stays sorted by
 * revenue — callers filter by hub and slice.
 */
export function trimOwnMetalEntries(entries = [], perHub = OWN_METAL_ENTRIES_PER_HUB, cap = OWN_METAL_ENTRIES_CAP) {
  const byHub = new Map();
  for (const e of entries) {                 // input is already revenue-sorted
    const list = byHub.get(e?.hub) ?? [];
    if (list.length < perHub) { list.push(e); byHub.set(e?.hub, list); }
  }
  const kept = [];
  for (let round = 0; round < perHub && kept.length < cap; round++) {
    for (const list of byHub.values()) {
      if (round < list.length && kept.length < cap) kept.push(list[round]);
    }
  }
  return kept.sort((a, b) => (b?.revenue ?? 0) - (a?.revenue ?? 0));
}

// ─── Seating connections (connection-seat worlds) ───────────────────────────
//
// What a market WON (computeOwnMetalODRevenue) still has to find seats. The old
// rule, which every world before 2026-11-11 keeps, seats nonstop passengers
// first and hands each leg's leftovers to connections, one leg at a time: a
// passenger could be boarded on one flight of a two-flight trip, and a full
// short-haul flight turned away a long-haul fare worth ten of its own.
//
// Connection-seat worlds (state.connectionSeatsWorld) seat ITINERARIES:
//   * a connection boards on both of its flights or on neither;
//   * the highest fares board first;
//   * on a flight with no seats left, a connection takes a local passenger's
//     seat when its whole fare is worth more than the local passengers it
//     displaces (on one leg or both) — up to the share of the flight the hub's
//     tier will hold for connections (CONNECTION_SEAT_SHARE).
// Revenue can only rise against the old rule on the same loads: a local is
// displaced only for a fare that beats what they paid.

/** Share of a flight's seats a hub will hold for connections that out-earn the local passenger, by tier. */
export const CONNECTION_SEAT_SHARE = { 0: 0.10, 1: 0.15, 2: 0.18, 3: 0.22 };

/**
 * One leg as the seating sees it, pooled over every tail that flies the pair
 * (one-way units throughout, as the tick counts passengers):
 *   free       — seats nonstop passengers left (95% of seats is a full flight);
 *   hold       — local economy passengers who may give up a seat: whatever
 *                takes connections up to the hub's share of the flight once
 *                the free seats are gone, never more than there are locals;
 *   localYield — what one of them brings in (both directions, as booked).
 * `tier` is the best designation at either end (null: no hub — nothing held).
 */
export function connectionLegState({ seats = 0, room = 0, ecoPax = 0, ecoRev = 0, tier = null }) {
  const free = Math.max(0, Math.floor(room));
  const share = tier != null ? (CONNECTION_SEAT_SHARE[tier] ?? 0) : 0;
  const hold = Math.max(0, Math.min(Math.floor(ecoPax), Math.round(share * seats * 0.95) - free));
  return { free, hold, localYield: ecoPax > 0 ? ecoRev / ecoPax : Infinity };
}

/**
 * Seat the week's own-metal itineraries on the legs they need.
 *
 * @param {{od:string, hub:string, pax:number, revenue:number}[]} entries  computeOwnMetalODRevenue().entries (what each market won)
 * @param {{[pairKey:string]: {free:number, hold:number, localYield:number}}} legs  connectionLegState per flown pair; a pair missing here flew nothing this week
 * @returns {{
 *   byPair:  {[pairKey:string]: {pax:number, revenue:number, displaced:number}},  // boarded on the pair, its mileage share of their fares, locals who gave up seats
 *   entries: object[],   // the markets that boarded anyone: pax and revenue carried, `wanted` when fewer than won,
 *                        // `displacedRevenue` when local passengers gave up seats for them (what those locals paid)
 * }}
 */
export function seatItineraries(entries = [], legs = {}) {
  const left = {};
  for (const [k, l] of Object.entries(legs)) left[k] = { free: l.free, hold: l.hold, y: l.localYield };
  const order = [];
  entries.forEach((e, i) => { if (e?.pax > 0 && e.revenue > 0) order.push({ e, i, fare: e.revenue / e.pax }); });
  order.sort((a, b) => b.fare - a.fare || a.i - b.i);

  const byPair = {}, seated = [];
  const board = (k, pax, revenue, displaced) => {
    const p = (byPair[k] ??= { pax: 0, revenue: 0, displaced: 0 });
    p.pax += pax; p.revenue += revenue; p.displaced += displaced;
  };
  for (const { e, fare } of order) {
    const [o, d] = String(e.od).split('→');
    const k1 = [o, e.hub].sort().join('-'), k2 = [e.hub, d].sort().join('-');
    const l1 = left[k1], l2 = left[k2];
    if (!l1 || !l2) continue;
    let want = e.pax, got = 0, d1 = 0, d2 = 0, lost1 = 0, lost2 = 0;
    // At most three rounds: both legs free, one free, neither.
    while (want > 0) {
      const x = Math.min(want, l1.free > 0 ? l1.free : l1.hold, l2.free > 0 ? l2.free : l2.hold);
      if (x <= 0) break;
      const displaces = (l1.free > 0 ? 0 : l1.y) + (l2.free > 0 ? 0 : l2.y);
      if (!(fare > displaces)) break;
      if (l1.free > 0) l1.free -= x; else { l1.hold -= x; d1 += x; lost1 += x * l1.y; }
      if (l2.free > 0) l2.free -= x; else { l2.hold -= x; d2 += x; lost2 += x * l2.y; }
      got += x; want -= x;
    }
    if (got <= 0) continue;
    // Each leg is first made whole for the locals it gave up; what the fares
    // bring in beyond that is split by mileage. So no route is left earning
    // less than its own passengers would have paid it.
    const revenue = Math.round(fare * got);
    const lost = lost1 + lost2;
    const km1 = routeDistance(o, e.hub) || 1, km2 = routeDistance(e.hub, d) || 1;
    const rev1 = Math.round(lost1 + (revenue - lost) * km1 / (km1 + km2));
    board(k1, got, rev1, d1);
    board(k2, got, revenue - rev1, d2);
    seated.push({ ...e, pax: got, revenue, ...(got < e.pax ? { wanted: e.pax } : {}), ...(lost > 0 ? { displacedRevenue: Math.round(lost) } : {}) });
  }
  return { byPair, entries: seated };
}

/** Split `total` whole passengers over parts in proportion to `weights`, no part above its weight. */
export function apportion(total, weights) {
  const sum = weights.reduce((s, w) => s + Math.max(0, w), 0);
  const parts = weights.map(() => 0);
  if (!(total > 0) || !(sum > 0)) return parts;
  const want = Math.min(total, Math.floor(sum));
  const frac = [];
  let given = 0;
  weights.forEach((w, i) => {
    const exact = want * Math.max(0, w) / sum;
    parts[i] = Math.min(Math.floor(exact), Math.floor(Math.max(0, w)));
    given += parts[i];
    frac.push([exact - Math.floor(exact), i]);
  });
  frac.sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let moved = true; given < want && moved;) {
    moved = false;
    for (const [, i] of frac) {
      if (given >= want) break;
      if (parts[i] + 1 <= Math.floor(Math.max(0, weights[i]))) { parts[i]++; given++; moved = true; }
    }
  }
  return parts;
}

/**
 * Compute own-metal connecting revenue from real A→hub→C itineraries.
 *
 * Replaces the old abstract "internal feed" pool: each own-metal connection
 * (both legs player metal) over a DESIGNATED hub/focus city competes for its
 * O&D market against competitor nonstops and the outside option, through the
 * same discrete-choice model the partner-feed path uses. Captured revenue is
 * split across the two legs by mileage; captured pax occupy seats on BOTH legs
 * (simulation.js applies per-leg capacity coupling).
 *
 * Tier effects: connection penalty (HUB_TIERS[tier].connPenalty), a quality
 * nudge from the tier bonus, gate congestion at the hub, and competitor hub
 * contest (stronger outside option at contested hubs).
 *
 * @param {Connection[]} connections     - from buildAllConnections
 * @param {object}   options
 * @param {object}   options.hubs                  - { [code]: { tier } } designated only
 * @param {object}   [options.gameDate]
 * @param {Map}      [options.competitorRouteIndex]
 * @param {object}   [options.contestMap]          - from buildHubContestMap
 * @param {object}   [options.routeCountByAirport]
 * @param {object}   [options.gates]               - { [code]: gateCount }
 * @returns {{
 *   totalRevenue: number,
 *   totalPax:     number,
 *   byRouteKey:   { [routeKey]: { pax, revenue, feeds: [{od, viaHub, pax, revenue}] } },
 *   byHub:        { [hub]: { pax, revenue, markets: number } },
 *   entries:      [{ od, hub, pax, revenue, share }],
 * }}
 */
/**
 * Bi-directional own-metal connection enumeration.
 *
 * A player route is a ROUND TRIP: the aircraft flies origin→dest AND dest→origin
 * every week, and simulateRoute already sells both directions (revenue ×2,
 * flights = weeklyFrequency × 2). The direct-passenger model therefore treats
 * every route as bidirectional — but buildAllConnections / findConnectionsAtHub
 * classify a leg as inbound- OR outbound-only by its STORED origin/destination.
 * That makes own-metal connecting itineraries vanish whenever a player's spokes
 * are stored with a consistent orientation (e.g. every route as hub→spoke): the
 * hub then has zero "inbound" legs, so no A→hub→C markets are formed and the
 * connecting-pax KPI collapses to the tiny external-gateway feed alone.
 *
 * This helper lets every player route serve as EITHER leg at a hub, aggregates
 * frequency/price per (hub, spoke), and emits each unordered A↔hub↔C market once
 * (demand + price are symmetric between two airports), keeping the connecting
 * count one-way-consistent with the direct model. It feeds computeOwnMetalODRevenue
 * only; partner/interline feed is unchanged and still flows through buildAllConnections.
 */
//
// `opts.hubs` / `opts.perHubLimit` (runNetworkTick passes both) skip work whose
// result computeOwnMetalODRevenue throws away: it keeps only designated hubs and
// only each hub's cut (cutOwnMetalMarkets: its best MAX_OWN_METAL_ODS_PER_HUB
// markets by ownMetalMarketScore plus each spoke's best few). A 90-spoke hub
// enumerates ~4,000 spoke pairs to keep a few hundred, and the Route Finder's
// forecasts run one network tick per row (Discord, 2026-10-16) — so the
// ranking is done here on distances and the cheap demand figure first, and
// only the survivors are priced. The survivors, their fields and their order are exactly what the
// unfiltered call followed by computeOwnMetalODRevenue's own cut would keep
// (network-own-metal-prefilter-test.mjs holds the two equal).
// ── Own-metal candidate cut ───────────────────────────────────────────────────
// Remembered per (demand model, cut rule, limit, hub, ordered spoke list). Only hubs big
// enough for the pair loop to matter are kept, and the store is cleared
// wholesale at the cap: an entry is a key of the spoke codes plus at most
// `perHubLimit` small tuples, and a miss costs one honest recomputation.
const OWN_METAL_CUT_MEMO = new Map();
const OWN_METAL_CUT_MEMO_CAP = 512;
const OWN_METAL_CUT_MEMO_MIN_SPOKES = 24;
let ownMetalCutMemoOn = true;
/** Test seams — the suite asserts the memo and the selection change no answer. */
export function setOwnMetalCutMemo(on) { ownMetalCutMemoOn = on !== false; OWN_METAL_CUT_MEMO.clear(); freshCuts = recordingCuts ? [] : null; }
export function ownMetalCutMemoSize() { return OWN_METAL_CUT_MEMO.size; }

// ── Handing cuts from one thread to another ──────────────────────────────────
// The Headwinds client projects an incoming state in a Web Worker, which has
// its own copy of this module — and so its own memo. The page's copy starts
// empty, and the first projection the PAGE runs (the player's first click)
// would enumerate every hub from scratch: 0.6 s for a 1,672-spoke hub that the
// worker had already cut a moment earlier. So the worker records the cuts it
// makes and sends them along with the projection, and the page files them.
// A cut is fully named by its key (demand model, limit, hub, ordered spokes),
// so a filed cut is exactly the one this thread would have computed.
let recordingCuts = false;
let freshCuts = null;
/** Start (or stop) keeping the cuts made from now on for takeOwnMetalCuts. */
export function recordOwnMetalCuts(on = true) { recordingCuts = on === true; freshCuts = recordingCuts ? [] : null; }
/** The cuts made since the last call, as [key, tuples] pairs; empties the list. */
export function takeOwnMetalCuts() {
  if (!freshCuts || freshCuts.length === 0) return [];
  const out = freshCuts; freshCuts = [];
  return out;
}
/** File cuts another thread made. Never replaces one already held. Returns how many were filed. */
export function primeOwnMetalCuts(list) {
  if (!ownMetalCutMemoOn || !Array.isArray(list)) return 0;
  let filed = 0;
  for (const pair of list) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !Array.isArray(pair[1]) || OWN_METAL_CUT_MEMO.has(pair[0])) continue;
    if (OWN_METAL_CUT_MEMO.size >= OWN_METAL_CUT_MEMO_CAP) OWN_METAL_CUT_MEMO.clear();
    OWN_METAL_CUT_MEMO.set(pair[0], pair[1]);
    filed++;
  }
  return filed;
}

/**
 * One hub's markets (see ownMetalMarketScore and cutOwnMetalMarkets, whose
 * answer this reproduces): the pairs of spokes worth selling over `hub`, cut
 * to the best `limit` plus each spoke's best `perSpoke`, in enumeration order.
 * Chosen as it goes — collecting every candidate and sorting them built and
 * sorted a million objects at a 1,672-spoke hub to keep a few hundred — and
 * the distance test runs before the demand lookup, so a pair that doubles
 * back never costs one.
 */
export function selectOwnMetalMarkets(hub, spokes, limit = Infinity, perSpoke = 0) {
  const capped = Number.isFinite(limit);
  // Lowest score; among equals the LATEST seen, which a stable sort ranks last.
  const worstOf = (list) => {
    let w = 0;
    for (let k = 1; k < list.length; k++) {
      const c = list[k], cw = list[w];
      if (c.score < cw.score || (c.score === cw.score && c.n > cw.n)) w = k;
    }
    return w;
  };
  // A list that keeps its best `size`: a later candidate displaces the worst
  // only on a strictly higher score.
  const offer = (holder, size, c) => {
    const list = holder.list;
    if (list.length < size) {
      list.push(c);
      if (list.length === size) holder.worst = worstOf(list);
      return;
    }
    if (size <= 0 || c.score <= list[holder.worst].score) return;
    list[holder.worst] = c;
    holder.worst = worstOf(list);
  };
  const wouldTake = (holder, size, score) =>
    holder.list.length < size || (size > 0 && score > holder.list[holder.worst].score);

  const top = { list: [], worst: -1 };
  const per = capped && perSpoke > 0 ? spokes.map(() => ({ list: [], worst: -1 })) : null;
  let n = 0;                 // candidates seen (the enumeration rank)
  // Everything after the geometry: the demand at this week's market level, the
  // score and the cut. `dev` is D for the pair (1 outside a market-development
  // world).
  const consider = (i, j, kmHubI, kmHubJ, kmDirect, base, dev) => {
    const a = spokes[i], b = spokes[j];
    // A pair too thin to pass even at twice its gravity (D never leaves
    // 0.70–1.30) needs no D.
    if (!(Math.round(base * 2) >= MIN_OD_DEMAND_PAX)) return;
    const aFirst = a.spoke < b.spoke;
    const origin = aFirst ? a.spoke : b.spoke;
    const dest   = aFirst ? b.spoke : a.spoke;
    const odDemand = Math.round(base * dev(i, j, origin, dest));
    if (!odDemand || odDemand < MIN_OD_DEMAND_PAX) return;
    const score = ownMetalMarketScore(odDemand, kmHubI, kmHubJ, kmDirect);
    if (!(score > 0)) return;
    const rank = n++;
    if (capped && !wouldTake(top, limit, score)
        && !(per && (wouldTake(per[i], perSpoke, score) || wouldTake(per[j], perSpoke, score)))) return;
    const c = { a, b, origin, dest, odDemand, score, n: rank, i, j };
    if (!capped) { top.list.push(c); return; }
    offer(top, limit, c);
    if (per) { offer(per[i], perSpoke, c); offer(per[j], perSpoke, c); }
  };

  const geo = ownMetalGeometry(hub, spokes);
  if (geo) {
    // The remembered geometry, with this week's D from the stored table.
    const dev = ownMetalDevLookup(spokes);
    const { ci, cj, km, base, kmHub } = geo;
    for (let k = 0; k < ci.length; k++) {
      const i = ci[k], j = cj[k];
      consider(i, j, kmHub[i], kmHub[j], km[k], base[k], dev);
    }
  } else {
    const hubAp = getAirport(hub);
    const aps   = spokes.map((x) => getAirport(x.spoke));
    const kmHub = aps.map((ap) => (ap && hubAp ? Math.round(distanceKm(hubAp, ap)) : 0));
    const dev = (i, j, origin, dest) => marketDevForOD(origin, dest, Math.min(spokes[i].freq ?? 0, spokes[j].freq ?? 0));
    for (let i = 0; i < spokes.length; i++) {
      const a = spokes[i];
      for (let j = i + 1; j < spokes.length; j++) {
        const b = spokes[j];
        if (a.spoke === b.spoke) continue;
        const kmDirect = aps[i] && aps[j] ? Math.round(distanceKm(aps[i], aps[j])) : 0;
        if (kmDirect > 0 && (kmHub[i] + kmHub[j]) > MAX_CIRCUITY * kmDirect) continue;
        // A through tag service already sells this O&D — don't double-book it.
        if (a.tagParents.size > 0 && b.tagParents.size > 0) {
          let sharedTag = false;
          for (const t of a.tagParents) { if (b.tagParents.has(t)) { sharedTag = true; break; } }
          if (sharedTag) continue;
        }
        const base = baseCityPairDemand(a.spoke < b.spoke ? a.spoke : b.spoke, a.spoke < b.spoke ? b.spoke : a.spoke);
        consider(i, j, kmHub[i], kmHub[j], kmDirect, base, dev);
      }
    }
  }
  if (!per) return capped ? top.list.sort((x, y) => x.n - y.n) : top.list;
  const kept = new Set(top.list);
  for (const h of per) for (const c of h.list) kept.add(c);
  return [...kept].sort((x, y) => x.n - y.n);
}

// ── Connections geometry memo (market-development worlds) ───────────────────
// The pass above is quadratic in a hub's spokes, and in a market-development
// world (every new game) its answer moves with each pair's D, so the cut memo
// cannot be used (perf profile 29 Nov 2026: ~1 s a call at a 1,672-spoke hub,
// paid every tick and every planner projection). What does NOT move is the
// geometry: which pairs pass the circuity test, their distance and their
// gravity demand. That is remembered here per (gravity table, hub, spoke list)
// in typed arrays — 16 bytes a surviving pair, ~12 MB at 1,672 spokes — and D
// is applied each call from the stored table, mapped onto spoke indices so the
// loop builds no pair keys. Same candidates in the same order as the direct
// loop (tools/own-metal-geometry-memo-test.mjs). Spoke lists with tag services
// take the direct loop: tags change which pairs are skipped.
const OWN_METAL_GEO_MEMO = new WeakMap();   // gravity table → Map(key → geometry)
// Headwinds: the server ticks every airline in a world in one process, so this
// memo holds every qualifying hub of every airline, not one player's. A count
// cap (Tailwinds keeps 6) would evict on every tick in a world with more hubs
// than that and never hit. Kept instead up to a memory budget (16 bytes a
// surviving pair: a 1,000-spoke hub is ~5 MB), least recently used out first.
export const OWN_METAL_GEO_BUDGET_BYTES = 160 * 1024 * 1024;
const geoBytes = new WeakMap();             // gravity table → bytes held
const geoStats = { builds: 0, hits: 0 };
export function ownMetalGeometryStats() { return { ...geoStats }; }
/** Spoke lists remembered under the live gravity table (test seam). */
export function ownMetalGeometryCount() { return OWN_METAL_GEO_MEMO.get(pairDemandMemoToken())?.size ?? 0; }

function ownMetalGeometry(hub, spokes) {
  if (!ownMetalCutMemoOn || !marketDevActive() || spokes.length < OWN_METAL_CUT_MEMO_MIN_SPOKES
      || spokes.length > 65535 || !spokes.every((x) => x.tagParents.size === 0)) return null;
  const token = pairDemandMemoToken();
  let byKey = OWN_METAL_GEO_MEMO.get(token);
  if (!byKey) OWN_METAL_GEO_MEMO.set(token, (byKey = new Map()));
  const key = getDemandModel() + '|' + hub + '|' + spokes.map((x) => x.spoke).join(',');
  const hit = byKey.get(key);
  if (hit) {
    byKey.delete(key); byKey.set(key, hit);   // most recent last
    geoStats.hits++;
    return hit;
  }
  const hubAp = getAirport(hub);
  const aps   = spokes.map((x) => getAirport(x.spoke));
  const kmHub = aps.map((ap) => (ap && hubAp ? Math.round(distanceKm(hubAp, ap)) : 0));
  let cap = 1024, len = 0;
  let ci = new Uint16Array(cap), cj = new Uint16Array(cap), km = new Int32Array(cap), base = new Float64Array(cap);
  for (let i = 0; i < spokes.length; i++) {
    const a = spokes[i].spoke;
    for (let j = i + 1; j < spokes.length; j++) {
      const b = spokes[j].spoke;
      if (a === b) continue;
      const kmDirect = aps[i] && aps[j] ? Math.round(distanceKm(aps[i], aps[j])) : 0;
      if (kmDirect > 0 && (kmHub[i] + kmHub[j]) > MAX_CIRCUITY * kmDirect) continue;
      if (len === cap) {
        cap *= 2;
        const grow = (A, T) => { const x = new T(cap); x.set(A); return x; };
        ci = grow(ci, Uint16Array); cj = grow(cj, Uint16Array); km = grow(km, Int32Array); base = grow(base, Float64Array);
      }
      ci[len] = i; cj[len] = j; km[len] = kmDirect;
      base[len] = baseCityPairDemand(a < b ? a : b, a < b ? b : a);
      len++;
    }
  }
  const geo = { ci: ci.slice(0, len), cj: cj.slice(0, len), km: km.slice(0, len), base: base.slice(0, len), kmHub };
  const size = (geo.ci.length * 16) + 256;
  let held = geoBytes.get(token) ?? 0;
  for (const [k, g] of byKey) {
    if (held + size <= OWN_METAL_GEO_BUDGET_BYTES) break;
    byKey.delete(k); held -= (g.ci.length * 16) + 256;
  }
  byKey.set(key, geo);
  geoBytes.set(token, held + size);
  geoStats.builds++;
  return geo;
}

/** D for spoke pair (i, j): the stored level where the table has the pair
 *  (keyed by metro primaries, as marketDevKey), else the level its
 *  connecting frequency implies. Equal to marketDevForOD for every pair. */
function ownMetalDevLookup(spokes) {
  const pairs = marketDevPairs();
  if (pairs == null) return () => 1;
  const N = spokes.length;
  const byPrimary = new Map();   // metro primary → spoke indices
  spokes.forEach((x, i) => {
    const p = metroPrimary(x.spoke);
    const list = byPrimary.get(p);
    if (list) list.push(i); else byPrimary.set(p, [i]);
  });
  const stored = new Map();      // i * N + j (i < j) → d
  for (const k in pairs) {
    const dash = k.indexOf('-');
    if (dash < 0) continue;
    const A = byPrimary.get(k.slice(0, dash)), B = byPrimary.get(k.slice(dash + 1));
    if (!A || !B) continue;
    const d = pairs[k].d;
    for (const i of A) for (const j of B) {
      if (i === j) continue;
      stored.set(i < j ? i * N + j : j * N + i, d);
    }
  }
  const levelAt = new Map();     // connecting frequency → level
  return (i, j) => {
    const d = stored.get(i * N + j);
    if (d !== undefined) return d;
    const f = Math.min(spokes[i].freq ?? 0, spokes[j].freq ?? 0);
    let v = levelAt.get(f);
    if (v === undefined) levelAt.set(f, (v = marketDevConnectLevel(f)));
    return v;
  };
}

export function buildOwnMetalConnections(playerRoutes = [], seatsByRouteKey = {}, legacy = false, opts = {}) {
  const onlyHubs    = opts.hubs ?? null;
  const perHubLimit = opts.perHubLimit ?? Infinity;
  // Each spoke's best partners ride on top of the per-hub cut.
  const perSpoke    = Number.isFinite(perHubLimit) ? OWN_METAL_MARKETS_PER_SPOKE : 0;
  const legs = expandRoutesToLegs(playerRoutes);
  const directRouteKeys = buildDirectRouteIndex(legs, seatsByRouteKey);

  // Aggregate hub-adjacent frequency/price per (airport, spoke). Each round-trip
  // leg contributes to BOTH of its endpoints' spoke lists.
  const atAirport = new Map(); // airport -> Map(spoke -> { freq, priceFreqSum, tagParents:Set })
  const add = (airport, spoke, freq, price, tagId) => {
    if (!atAirport.has(airport)) atAirport.set(airport, new Map());
    const m = atAirport.get(airport);
    const e = m.get(spoke) ?? { freq: 0, priceFreqSum: 0, tagParents: new Set() };
    e.freq += freq;
    e.priceFreqSum += price * freq;
    if (tagId) e.tagParents.add(tagId);
    m.set(spoke, e);
  };
  for (const leg of legs) {
    const f = leg.weeklyFrequency ?? 7;
    const p = leg.ticketPrice ?? referencePrice(leg.origin, leg.destination);
    add(leg.origin,      leg.destination, f, p, leg._tagParentId);
    add(leg.destination, leg.origin,      f, p, leg._tagParentId);
  }

  const connections = [];
  for (const [hub, spokeMap] of atAirport) {
    if (onlyHubs && onlyHubs[hub]?.tier == null) continue;
    const spokes = [...spokeMap.entries()].map(([spoke, e]) => ({
      spoke, freq: e.freq, price: e.priceFreqSum / Math.max(e.freq, 1), tagParents: e.tagParents,
    }));
    if (spokes.length < 2) continue;

    // Pass 1 — the cheap filters, the on-the-way test and the gravity demand,
    // in enumeration order, keeping the per-hub cut computeOwnMetalODRevenue
    // makes: best score first, ties in enumeration order, each spoke's best
    // added, then back to enumeration order.
    //
    // This is every PAIR of spokes, so it is the one quadratic step in the
    // tick: 1,672 spokes at one hub (a live airline, 2026-11) is 1.4 million
    // pairs. Two things keep that from being paid every week and every click:
    //   * the cut is selected as it goes (selectOwnMetalMarkets) instead of
    //     collecting a million candidates and sorting them to keep a few hundred;
    //   * while the hub's spoke list is unchanged the answer is the same, so
    //     it is remembered (OWN_METAL_CUT_MEMO). Fares and frequencies do not
    //     enter pass 1 outside a market-development world, and a tag parent
    //     changes which pairs are skipped, so both of those opt out.
    let kept = null, cutKey = null;
    if (ownMetalCutMemoOn && spokes.length >= OWN_METAL_CUT_MEMO_MIN_SPOKES
        && Number.isFinite(perHubLimit) && !marketDevActive()
        && spokes.every((x) => x.tagParents.size === 0)) {
      cutKey = getDemandModel() + '|' + 'score+' + perSpoke + '|' + perHubLimit + '|' + hub + '|' + spokes.map((x) => x.spoke).join(',');
      const hit = OWN_METAL_CUT_MEMO.get(cutKey);
      if (hit) kept = hit.map(([i, j, origin, dest, odDemand]) => ({ a: spokes[i], b: spokes[j], origin, dest, odDemand }));
    }
    if (!kept) {
      kept = selectOwnMetalMarkets(hub, spokes, perHubLimit, perSpoke);
      if (cutKey) {
        if (OWN_METAL_CUT_MEMO.size >= OWN_METAL_CUT_MEMO_CAP) OWN_METAL_CUT_MEMO.clear();
        const tuples = kept.map((c) => [c.i, c.j, c.origin, c.dest, c.odDemand]);
        OWN_METAL_CUT_MEMO.set(cutKey, tuples);
        // Bounded: a thread that records is one whose list is taken every projection.
        if (freshCuts && freshCuts.length < OWN_METAL_CUT_MEMO_CAP) freshCuts.push([cutKey, tuples]);
      }
    }

    // Pass 2 — price the survivors.
    for (const { a, b, origin, dest, odDemand } of kept) {
      const legO = origin === a.spoke ? a : b;
      const legD = dest   === a.spoke ? a : b;

      const directKey    = [origin, dest].sort().join('-');
      const directExists = directRouteKeys.has(directKey);
      const totalPrice   = legO.price + legD.price;
      const refP         = referencePrice(origin, dest) || totalPrice;
      const minFreq      = Math.min(legO.freq, legD.freq);

      const penalty     = CONNECTION_PENALTY.ownMetal;
      const connectUtil = -penalty
                          - PRICE_WEIGHT * (totalPrice / Math.max(refP, 1))
                          + FREQ_WEIGHT  * Math.log1p(minFreq);
      let connectionShare = 1.0;
      if (directExists) {
        ({ connectionShare } = connectionShareVsDirect(
          connectUtil, directRouteKeys.get(directKey), refP, odDemand, legacy));
      }

      connections.push({
        hub,
        legOneOrigin: origin, legOneDest: hub, legTwoDest: dest,
        leg1Owner: 'player', leg2Owner: 'player', partnershipType: 'ownMetal',
        leg1Freq: legO.freq, leg2Freq: legD.freq,
        leg1Price: legO.price, leg2Price: legD.price,
        totalPrice, odDemand, directExists,
        connectionShare, directShare: 1 - connectionShare,
      });
    }
  }
  return connections;
}

export function computeOwnMetalODRevenue(connections, options = {}) {
  const {
    hubs = {},
    gameDate = { month: 6 },
    competitorRouteIndex = null,
    contestMap = {},
    routeCountByAirport = {},
    slotsByAirport = {},
    gates = {},
    demandMultFor = null,   // (origin, dest) → world-event demand multiplier
    rivalIndex = undefined, // rivalIndexFor(state): RIVALS_OFF = old rules, undefined = modern, no rivals
    // Hub-bank worlds: schedule.js hubTimetable — how often each A–hub–C
    // connection really works and how long it waits. Absent: every flight on
    // the thinner leg connects in CONNECT_TIME_HOURS (the old assumption).
    timetable = null,
  } = options;
  const legacy = isLegacy(rivalIndex);

  const byRouteKey = {};
  const byHub      = {};
  const entries    = [];
  let totalRevenue = 0;
  let totalPax     = 0;

  // Own-metal connections over designated hubs only.
  const eligible = connections.filter(c =>
    c.leg1Owner === 'player' && c.leg2Owner === 'player' && hubs[c.hub]?.tier != null
  );
  if (eligible.length === 0) {
    return { totalRevenue, totalPax, byRouteKey, byHub, entries };
  }

  // Every scored market is a share fight, so each hub's list is cut: routings
  // that double back are not sold, and the hub keeps its best N by what a
  // connection can win plus each spoke's best few (cutOwnMetalMarkets — the
  // same choice buildOwnMetalConnections makes, so a list it already cut
  // passes through whole). Old-rule worlds too: which markets a hub sells is
  // not part of the hub-connectivity package, and the old ranking is the bug.
  const kept = [];
  const marketsAt = new Map();
  for (const c of eligible) {
    const score = ownMetalMarketScore(c.odDemand,
      routeDistance(c.legOneOrigin, c.hub), routeDistance(c.hub, c.legTwoDest),
      routeDistance(c.legOneOrigin, c.legTwoDest));
    if (!(score > 0)) continue;
    let l = marketsAt.get(c.hub); if (!l) marketsAt.set(c.hub, (l = []));
    l.push({ score, sa: c.legOneOrigin, sb: c.legTwoDest, conn: c });
  }
  for (const l of marketsAt.values()) {
    for (const it of cutOwnMetalMarkets(l, MAX_OWN_METAL_ODS_PER_HUB, OWN_METAL_MARKETS_PER_SPOKE)) kept.push(it.conn);
  }
  kept.sort((x, y) => y.odDemand - x.odDemand);   // stable: the order markets were always scored in

  // Group by directional O&D so multiple routings (different hubs) share one market.
  const byOD = new Map();
  for (const conn of kept) {
    const dirKey = `${conn.legOneOrigin}-${conn.legTwoDest}`;
    if (!byOD.has(dirKey)) byOD.set(dirKey, []);
    // Dedupe same hub+OD enumerations
    const group = byOD.get(dirKey);
    if (!group.some(c => c.hub === conn.hub)) group.push(conn);
  }

  for (const [dirKey, conns] of byOD) {
    const [origin, dest] = dirKey.split('-');
    const odKey  = [origin, dest].sort().join('-');
    const market = buildRouteMarket(origin, dest, gameDate, 1,
      demandMultFor ? demandMultFor(origin, dest) : 1);
    if (!market.baseWeeklyDemand) continue;

    // One offer per routing (per hub), all competing in the same market.
    const offers = [];
    const meta   = new Map();
    const economyPriceOf = new Map();
    let i = 0;
    // Contest raises the outside option once per market: use the strongest
    // rival presence among the hubs involved.
    let maxCompWeight = 0;

    for (const conn of conns) {
      const tier    = hubs[conn.hub].tier;
      const tierDef = HUB_TIERS[tier] ?? HUB_TIERS[1];
      const basePenalty = tierDef.connPenalty ?? CONNECTION_PENALTY.ownMetal;
      const legFreq = Math.min(conn.leg1Freq, conn.leg2Freq);
      // What a traveller sees: how many times a week this connection works and
      // how long it waits. Without a timetable, every flight on the thinner
      // leg, in CONNECT_TIME_HOURS. The seats it can sell on stay the legs'
      // (legFreq): a missed bank makes a connection worse, not smaller.
      let minFreq = legFreq;
      let connectHours = CONNECT_TIME_HOURS;
      if (timetable && !legacy) {
        const st = timetable.stats(conn.hub, conn.legOneOrigin, conn.legTwoDest);
        if (st?.known) {
          minFreq = legFreq * st.ratio;
          connectHours = st.waitH;
        }
        if (!(minFreq > 0)) continue;   // the timetable never connects them
      }
      const penalty = legacy ? basePenalty : connectionPenaltyFor(basePenalty,
        connectionTimeRatio(conn.legOneOrigin, conn.hub, conn.legTwoDest, connectHours));

      // Better transfer products reserve more of each leg's inventory for
      // connections (banked schedules, protected connect blocks) — this keeps
      // tiers differentiated even in capacity-capped markets.
      const seatFraction = ({ 0: 0.10, 1: 0.15, 2: 0.18, 3: 0.22 })[tier] ?? CONNECTING_SEAT_FRACTION;
      const econSeats = Math.max(1, Math.round(legFreq * ASSUMED_SEATS_PER_FLIGHT * seatFraction));
      const economyPrice = legacy ? conn.totalPrice : throughFare(conn.totalPrice, conn.legOneOrigin, conn.legTwoDest);

      const offer = {
        airlineId:         `__own_conn__${i++}`,
        origin:            market.origin,
        destination:       market.destination,
        economyPrice,
        businessPrice:     Math.round(economyPrice * BUSINESS_PRICE_MULTIPLIER),
        weeklyFrequency:   minFreq,
        seatsPerFlight:    ASSUMED_SEATS_PER_FLIGHT,
        economySeats:      econSeats,
        businessSeats:     Math.max(1, Math.round(econSeats * 0.13)),
        qualityScore:      CONNECTION_QUALITY_SCORE + Math.round((tierDef.qualityBonus ?? 0) / 2),
        connectivityBonus: -penalty,
      };
      offers.push(offer);
      meta.set(offer.airlineId, { conn, tier });
      economyPriceOf.set(offer.airlineId, economyPrice);

      maxCompWeight = Math.max(maxCompWeight, contestMap[conn.hub]?.compWeight ?? 0);
    }
    if (offers.length === 0) continue;

    // Competitor nonstops, rival one-stops over THEIR hubs, and the outside
    // option. Without rival itineraries the outside option is bumped at
    // contested hubs to stand in for the rival connections it cannot see; with
    // them, those connections are real offers and the bump would count twice.
    for (const competitor of (competitorRouteIndex?.get(odKey) ?? [])) {
      const compOffer = buildCompetitorOffer(competitor, market);
      if (compOffer) offers.push(compOffer);
    }
    if (rivalsOn(rivalIndex)) offers.push(...rivalOneStopOffersFor(rivalIndex, market));
    const outside = buildOutsideOptionOffer(market);
    if (!rivalsOn(rivalIndex)) outside.connectivityBonus += 0.15 * Math.log1p(maxCompWeight / 10);
    offers.push(outside);

    const results = computeMarketShare(market, offers, { legacy });
    for (const r of results) {
      const m = meta.get(r.airlineId);
      if (!m) continue;
      const { conn, tier } = m;

      // Player's own direct on this O&D steals per the logit split (this replaces
      // the blunt per-routeKey cannibalization multiplier for own-metal flows).
      const directFactor = conn.directExists ? conn.connectionShare : 1.0;
      // Gate congestion at the hub throttles transfer capacity (slot-based:
      // weekly departures vs gate slot capacity, not raw route count).
      const congestion = hubCongestionFactor(
        slotsByAirport[conn.hub] ?? 0, gates[conn.hub] ?? 0, tier
      );

      const pax = Math.round(r.totalPax * CONNECTION_LOAD_FACTOR * directFactor * congestion);
      if (pax <= 0) continue;
      const revenue = Math.round(r.totalRevenue * CONNECTION_LOAD_FACTOR * directFactor * congestion);

      // Split revenue across legs by mileage; pax occupy BOTH legs.
      const leg1Miles = routeDistance(conn.legOneOrigin, conn.hub) || 1;
      const leg2Miles = routeDistance(conn.hub, conn.legTwoDest)   || 1;
      const leg1Share = leg1Miles / (leg1Miles + leg2Miles);
      const leg1Key   = [conn.legOneOrigin, conn.hub].sort().join('-');
      const leg2Key   = [conn.hub, conn.legTwoDest].sort().join('-');
      const od        = `${conn.legOneOrigin}→${conn.legTwoDest}`;

      const addLeg = (key, legRevenue) => {
        if (!byRouteKey[key]) byRouteKey[key] = { pax: 0, revenue: 0, feeds: [] };
        byRouteKey[key].pax     += pax;
        byRouteKey[key].revenue += legRevenue;
        byRouteKey[key].feeds.push({ od, viaHub: conn.hub, pax, revenue: legRevenue });
      };
      addLeg(leg1Key, Math.round(revenue * leg1Share));
      addLeg(leg2Key, Math.round(revenue * (1 - leg1Share)));

      if (!byHub[conn.hub]) byHub[conn.hub] = { pax: 0, revenue: 0, markets: 0 };
      byHub[conn.hub].pax     += pax;
      byHub[conn.hub].revenue += revenue;
      byHub[conn.hub].markets += 1;

      totalRevenue += revenue;
      totalPax     += pax;
      entries.push({ od, hub: conn.hub, pax, revenue, ...(legacy ? {} : { fare: economyPriceOf.get(r.airlineId) ?? null }), share: +(r.leisureShare ?? 0).toFixed(4) });
    }
  }

  // Trim + sort feeds for UI friendliness
  for (const key of Object.keys(byRouteKey)) {
    byRouteKey[key].feeds.sort((a, b) => b.pax - a.pax);
    byRouteKey[key].feeds = byRouteKey[key].feeds.slice(0, 8);
  }
  entries.sort((a, b) => b.revenue - a.revenue);

  return { totalRevenue, totalPax, byRouteKey, byHub, entries };
}

// ─── Convenience: run all network calculations for a weekly tick ──────────────

/**
 * runNetworkTick
 *
 * Single entry point called by simulation.js once per ADVANCE_WEEK.
 * Returns everything the simulation needs to:
 *   1. Apply cannibalization to connecting demand (cannibalizationMap)
 *   2. Add partner O&D revenue (partnerODRevenue)
 *   3. Decay partnership health (partnerHealthDecay)
 *
 * @param {object}  state   - subset: { routes, competitors, allianceMembership,
 *                                      codeshareAgreements, allianceDef, jointVentures,
 *                                      gameDate }
 * @returns {{
 *   connections:        Connection[],
 *   cannibalizationMap: object,
 *   partnerODRevenue:   { totalRevenue: number, entries: PartnerODEntry[] },
 *   partnerHealthDecay: object,
 * }}
 */
export function runNetworkTick(state) {
  const {
    routes               = [],
    competitors          = [],
    allianceMembership   = null,
    codeshareAgreements  = [],
    allianceDef          = null,
    jointVentures        = {},
    gameDate             = { month: 6 },
    hubs                 = {},   // { [code]: { tier } } — designated hubs/focus cities
    gates                = {},   // { [code]: gateCount } — for congestion
    routeCountByAirport  = {},   // player routes per airport (contest / hub feed)
    slotsByAirport       = {},   // player weekly departures per airport (congestion)
    demandMultFor        = null, // (origin, dest) → world-event demand multiplier
    rivalIndex           = undefined, // rivalIndexFor(state): RIVALS_OFF = old rules, undefined = modern, no rivals
    seatsByRouteKey      = {},   // { [sorted O&D]: one-way weekly seats } — capacity cap on nonstop diversion
    timetable            = null, // hub-bank worlds: schedule.js hubTimetableOf — real connection times
  } = state;

  // Flag-off beta worlds tick as they did before the hub-connectivity package:
  // the nonstop-vs-connection scoring below stays on the old proxy for them.
  const legacyWorld = isLegacy(rivalIndex);

  const partnershipMap = buildPartnershipMap(
    allianceMembership,
    codeshareAgreements,
    allianceDef,
    jointVentures,
    competitors,
  );

  // Index every competitor by the O&D pairs they fly nonstop, so the partner-feed
  // model can pit the player's connections against real head-to-head competition.
  const competitorRouteIndex = buildCompetitorRouteIndex(competitors);

  // Only the connections something below reads (connectionsForTick). The whole
  // set is still there on request, as `connections`, for a caller that wants it.
  const { partnerConnections, cannibalizationMap } =
    connectionsForTick(routes, competitors, partnershipMap, seatsByRouteKey, legacyWorld);
  const partnerODRevenue   = computePartnerODRevenue(partnerConnections, {
    gameDate,
    competitorRouteIndex,
    demandMultFor,
    rivalIndex,
  });
  const partnerHealthDecay = computePartnerHealthDecay(partnerConnections, partnershipMap);

  // Hub competition: contested connecting pools at player-designated airports.
  const hubContestMap = buildHubContestMap(competitors, routeCountByAirport, hubs);

  // Own-metal itinerary revenue: real A→hub→C markets over designated hubs.
  // Enumerated bidirectionally (routes are round trips) so hub connectivity does
  // NOT depend on the stored origin/destination orientation of each spoke route.
  const ownMetalConnections = buildOwnMetalConnections(routes, seatsByRouteKey, legacyWorld,
    { hubs, perHubLimit: MAX_OWN_METAL_ODS_PER_HUB });
  const ownMetalOD = computeOwnMetalODRevenue(ownMetalConnections, {
    hubs,
    gameDate,
    competitorRouteIndex,
    contestMap: hubContestMap,
    routeCountByAirport,
    slotsByAirport,
    gates,
    demandMultFor,
    rivalIndex,
    timetable,
  });

  const out = {
    cannibalizationMap,
    partnerODRevenue,
    partnerHealthDecay,
    hubContestMap,
    ownMetalOD,
  };
  // Built when read, never by the tick itself (nothing in it reads the set).
  let all = null;
  Object.defineProperty(out, 'connections', {
    enumerable: false,
    get: () => (all ??= buildAllConnections(routes, competitors, partnershipMap, seatsByRouteKey, legacyWorld)),
  });
  return out;
}
