// Human rivals — the multiplayer competition model.
// ----------------------------------------------------------------------------
// In Headwinds there are NO AI airlines: every player's market rivals are the
// OTHER HUMAN PLAYERS in the world. Before each weekly tick (and on state
// reads), the server derives two views of "everyone else" and injects them
// into each airline's state:
//
//   state.competitors  — competitor-shaped objects (same shape the solo engine
//                        uses for AI carriers) so the Competition/Rivals tab,
//                        marketing share-of-voice, alliances and codeshares all
//                        work unchanged — but showing real people.
//   state.humanRivals  — { [pairKey]: [spec] } route-level offers, in the same
//                        spec shape as encroachment entrants, so the demand
//                        model splits every contested city pair between the
//                        humans actually flying it (see engine weeklyTick).
//   state.multiplayer  — true; tells the engine to skip AI competitor
//                        evolution, AI startups, and AI route encroachment.
//
// Injection is idempotent and rebuilt from scratch every time — a rival's
// view is never trusted from the stored blob.
import { setPlayerTurnTimes } from '@tailwinds/engine/models/turnTimes.js';
import { setSeasonalFares } from '@tailwinds/engine/models/seasonalFares.js';
import { createHash } from 'node:crypto';
import { referencePrice, cargoReferenceYield, TOTAL_SHARES, setFareIndex, setNwrYieldChoke, setEraStartYear, setDemandModel } from '@tailwinds/engine/utils/market.js';
import { eraFareIndex } from '@tailwinds/engine/data/era.js';
import { getAircraftType } from '@tailwinds/engine/data/aircraft.js';
import { calcPositioning } from '@tailwinds/engine/models/positioning.js';
import { stateBrandReach, stateLoungeFields, stateTravelPartnerFields, stateLoyaltyFields, statePricingFields, loyaltyPresence, stateDevaluationNotice, calendarYear, calendarYearFrac, routeDistanceKm, isRouteActive, weekToGameDate, routeRangeShortfall, routeStops, seasonalFareMultiplier, clampClassPrice } from '@tailwinds/engine/utils/simulation.js';
import { isOutOfService } from '@tailwinds/engine/data/maintenance.js';
import { unstaffedAircraftIds } from '@tailwinds/engine/data/labor.js';
import { HUB_TIERS } from '@tailwinds/engine/models/demand.js';
import { blendJetAgeAppeal } from '@tailwinds/engine/models/jetAge.js';
import { buildPlayerPairOffer } from '@tailwinds/engine/models/pairShare.js';
import { competitorMarketingSpend } from '@tailwinds/engine/models/competitorAI.js';
import { setFuelStationsEnabled, setFuelStationDiscounts, fuelStationsOn } from '@tailwinds/engine/data/fuelStations.js';
import { publicFarmsOf } from '@tailwinds/engine/data/fuelFarm.js';
import { goingRateFromRivals } from '@tailwinds/engine/models/talentMarket.js';
import { fleetCounts, bookingsFromStates, sumBookings, minusBookings } from '@tailwinds/engine/data/productionLines.js';
import { netProfitOf } from '@tailwinds/engine/utils/standings.js';
import { MARKET_DEV_VERSION } from '@tailwinds/engine/models/marketDev.js';
import { isGateScarcity, buildGateMarketViews } from './gateService.mjs';
import { logoHashOf, logoPathOf, tailPathOf, liveryHashesOf, liveryPathsOf } from './logoColumn.mjs';
import { poolSharesFor, poolSummary, poolKeyOf } from './marketService.mjs';
import { joinReport } from './reportColumn.mjs';

// ── Rival-facing identity, per GENERATION ────────────────────────────────────
// The id every other player sees this airline as, and the key their portfolio
// holdings, codeshare agreements and trades are filed under.
//
// A re-founded airline (see restartAirline) reuses its database row, so a bare
// `human:<dbId>` would make the new company indistinguishable from the one that
// just went under — rivals holding stock in the bankrupt carrier would silently
// wake up owning a stake in a brand-new, fully-funded airline, and a codeshare
// signed with the dead one would keep paying out.
//
// Appending the generation fixes that with no new settlement code, because the
// engine ALREADY force-liquidates any holding whose competitor id vanishes from
// the rival set: reducer.mjs's delisting sweep pays the holder out at
// STOCK_MARKET.DELIST_HAIRCUT and drops the position. Changing the id makes the
// old company delist exactly as if it had left the world, on the holder's very
// next tick, and closes the race where a player who restarts before their
// rivals tick would otherwise never delist at all.
//
// Generation 0 is spelled bare so that every airline that has never restarted —
// i.e. all of them, before this ship — keeps byte-identical ids and no stored
// holding, agreement or pool entry has to be migrated.
//
// The raw database id is recovered by marketService.poolKeyOf, which strips both
// the prefix and this suffix. Any new parser of a competitor id MUST go through
// it (or the client-side twin in Competition.jsx) rather than slicing 'human:'.
export function rivalIdOf(airlineRow) {
  const gen = Number(airlineRow?.restarts ?? 0) || 0;
  return gen > 0 ? `human:${airlineRow.id}~g${gen}` : `human:${airlineRow.id}`;
}


export const pairKeyOf = (a, b) => [a, b].sort().join('-');

// ── DEV badge ─────────────────────────────────────────────────────────────────
// The game's operators — accounts in ADMIN_EMAILS — wear a teal "🛠 DEV" chip so
// players can see when a dev is flying in their world. Parsed straight from
// process.env (lazily) rather than env.mjs, so this module stays importable with
// no env at all (the engine test harnesses run it that way). Emails are only
// ever compared server-side; payloads carry the boolean, never the address.
const devEmails = () => (process.env.ADMIN_EMAILS ?? '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
/** An AI airline's account, by its address (aiAirlines.AI_EMAIL_DOMAIN — repeated here because aiAirlines.mjs imports this file). */
export const isAiEmail = (email) => typeof email === 'string' && email.endsWith('@ai.headwinds.invalid');
export const isDevEmail = (email) => devEmails().includes((email ?? '').trim().toLowerCase());

const DEFAULT_QUALITY = 62;
const DEFAULT_SEATS = 170;

// ── Only what flies counts ───────────────────────────────────────────────────
// A rival's routes become capacity on every other player's pairs (the specs
// below, and competitor.routes / .cargoRoutes, which the tick also reads). A
// route that will not fly in the week about to be ticked must not be in either:
// otherwise a rival whose only jet is in a four-week AOG repair, whose seasonal
// route is dormant, or whose aircraft can no longer reach the route still takes
// its full share of your passengers and freight for seats that never leave the
// ground (tools/rival-capacity-flying-test.mjs).
//
// The rule mirrors the tick's own. The month is the rival's own calendar, as
// tickPrep derives it. An aircraft out of service at the top of the week stays
// out for all of it, its last week of downtime included — the countdown runs
// after the week is flown (finishDowntimeWeek) — so it does not count. A route
// covered by a reserve already names the reserve as its aircraft, so it is
// judged on the tail actually flying it.
function flyingThisWeek(state) {
  const month = weekToGameDate(state.week ?? 1).monthIndex;
  const fleet = new Map((state.fleet ?? []).map((a) => [a.id, a]));
  // Tails the tick parks for want of pilots or cabin crew ("No crew" on the
  // Fleet page) — computed exactly as tickPrep computes crewGroundedIds, from
  // the same fleet, labor and assigned-route set, so the tail a rival sees
  // parked is the tail its owner's tick parks (Discord, Nilla_wafer 2026-11-13).
  const crewParked = state.crewPipeline
    ? new Set(unstaffedAircraftIds(state.labor, state.fleet ?? [], (a) => getAircraftType(a.typeId),
        new Set([...(state.routes ?? []), ...(state.cargoRoutes ?? [])].map((r) => r.aircraftId))))
    : null;
  return (route) => {
    if (!((route?.weeklyFrequency ?? 0) > 0)) return false;
    if (!isRouteActive(route, month)) return false;
    const aircraft = fleet.get(route.aircraftId);
    if (!aircraft || aircraft.status === 'retired') return false;
    if (isOutOfService(aircraft)) return false;
    if (crewParked?.has(aircraft.id)) return false;
    // A rival state not yet through the payload-range migration (it runs on that
    // player's next action or tick): every route it has is a pre-model route.
    const r = state.payloadRangeV2 ? route
      : { ...route, legacyRangeAircraftIds: [route.aircraftId, route.coverForAircraftId].filter(Boolean) };
    return !routeRangeShortfall(r, aircraft);
  };
}

// Seats on the specific tail assigned to a route; falls back to a sane default.
// NOTE: a city pair can be flown by several aircraft of different sizes, so
// callers must weight this by each route's frequency rather than applying one
// tail's seat count to the pair's whole schedule.
function seatsForRoute(state, route) {
  return cabinForRoute(state, route).bodies;
}

// The real cabin flown on a route: total bodies and how many of them are premium
// seats. Rivals used to be modelled with the aircraft TYPE's max seat count and a
// business cabin invented from their tier — so a rival flying a premium-heavy
// config looked bigger than it is, and an all-economy rival was credited with a
// business cabin it doesn't sell. Both now come from the actual config.
function cabinForRoute(state, route) {
  const aircraft = (state.fleet ?? []).find((a) => a.id === route.aircraftId);
  const type = aircraft ? getAircraftType(aircraft.typeId) : null;
  const cfg = aircraft?.config ?? null;
  if (!cfg) return { bodies: type?.seats ?? DEFAULT_SEATS, business: 0, hasCabinData: false };
  const bodies = (cfg.firstClass ?? 0) + (cfg.businessClass ?? 0)
               + (cfg.premiumEconomy ?? 0) + (cfg.economy ?? 0);
  // "Business" for the demand model = every premium seat above economy, matching
  // how the engine builds the player's own businessSeats on a pair.
  const business = (cfg.firstClass ?? 0) + (cfg.businessClass ?? 0) + (cfg.premiumEconomy ?? 0);
  return {
    bodies: bodies > 0 ? bodies : (type?.seats ?? DEFAULT_SEATS),
    business,
    hasCabinData: bodies > 0,
  };
}

// The premium fare a rival actually charges on a pair, or null when they sell no
// premium cabin. Mirrors the player's own classPrices lookup. This month's fare:
// the rival's own seasonal fares apply (see seasonalFareFor).
function businessFareFor(state, key, route) {
  const p = state.routePricing?.[key];
  const base = p?.businessClass ?? p?.firstClass ?? p?.premiumEconomy ?? route?.classPrices?.businessClass ?? null;
  return seasonalFareFor(state, route, base, 'businessClass');
}

// What a rival charges THIS month (engine models/seasonalFares.js): their pair
// fare moved by THEIR seasonal setting — read off their own state, never the
// module table, which on a server belongs to whichever airline ticked last.
// Exactly the stored fare when they have none set, or in a shoulder month.
function seasonalFareFor(state, route, fare, cls = 'economy') {
  if (fare == null || !state?.seasonalFares || !route) return fare;
  const month = weekToGameDate(state.week ?? 1).monthIndex;
  const mult = seasonalFareMultiplier(route.origin, route.destination, month, state.seasonalFares);
  return mult === 1 ? fare : clampClassPrice(fare * mult, referencePrice(route.origin, route.destination), cls);
}

// ── Cargo network (public) ────────────────────────────────────────────────────
// A rival's freight lanes, folded to one entry per city pair — the same shape as
// the passenger `routes` map so the Rivals map/table can render both from one
// loop. Public under the same rule as passenger schedules: a freighter on the
// ramp and its published rate card are visible to anyone standing at the
// airport. What is NOT here (deliberately): tonnes actually carried, load
// factor, and per-lane P&L — those are the rival's own performance, not their
// published offer.
//
// Keyed by pairKeyOf() exactly like `routes`, so a consumer can ask "does this
// rival touch the pair I fly?" with one key format across both networks.
function cargoRoutesOf(state) {
  const out = {};
  const flies = flyingThisWeek(state);
  for (const r of state.cargoRoutes ?? []) {
    if (!r?.origin || !r?.destination) continue;
    if (!flies(r)) continue;
    const key = pairKeyOf(r.origin, r.destination);
    const freq = r.weeklyFrequency ?? 0;
    const typeId = (state.fleet ?? []).find((a) => a.id === r.aircraftId)?.typeId ?? null;
    const type = typeId ? getAircraftType(typeId) : null;
    const prev = out[key];
    const frequency = (prev?.frequency ?? 0) + freq;
    // Capacity summed PER FREIGHTER for the same reason passenger seats are: one
    // lane can be flown by a 747F and an ATR 72F, and payload × totalFrequency
    // would be wrong for both.
    const tonnesPerWeek = (prev?.tonnesPerWeek ?? 0) + (type?.payloadTonnes ?? 0) * freq;
    // Frequency-weighted yield — a lane flown twice at different rates publishes
    // a blended rate, not whichever row happened to be last.
    const yieldFreq = (prev?._yieldFreq ?? 0) + (r.yieldPrice ?? 0) * freq;
    const aircraftTypes = prev?.aircraftTypes ? [...prev.aircraftTypes] : [];
    if (typeId && !aircraftTypes.includes(typeId)) aircraftTypes.push(typeId);
    const refYield = cargoReferenceYield(r.origin, r.destination);
    const blended = frequency > 0 ? yieldFreq / frequency : (r.yieldPrice ?? 0);
    out[key] = {
      frequency,
      tonnesPerWeek,
      // $/tonne-km, and the same figure as a share of the lane's reference yield
      // so the client can colour "undercutting" vs "premium" without re-deriving
      // the world's fare index.
      yieldPrice: blended > 0 ? +blended.toFixed(3) : null,
      yieldMultiplier: blended > 0 && refYield ? +(blended / refYield).toFixed(3) : null,
      aircraftTypes,
      aircraftType: aircraftTypes[0] ?? null,
      _yieldFreq: yieldFreq,
    };
  }
  // The running accumulator never leaves this function.
  for (const v of Object.values(out)) delete v._yieldFreq;
  return out;
}

// Best-effort quality score for a human airline (used for demand share and the
// Rivals tab). Prefers the engine's own last-computed report figures.
//
// `lastReport.reputationScore` FIRST, because it is the only one of the three
// the current engine actually writes: weeklyTick returns a number
// `reputationScore` (utils/simulation.js) and ADVANCE_WEEK stores it on
// lastReport. The other two shapes were the only ones read here, and neither
// exists in any blob this engine produces — so every human rival in every world
// was scored at DEFAULT_QUALITY, and the demand model could not tell a
// well-run carrier from a shambles. (The rival projection has been carrying
// reputationScore through for exactly this reason; see RIVAL_* below.)
//
// The legacy shapes stay as fallbacks: an old blob that has one is still worth
// more than the default.
function qualityOf(state) {
  const rep = state.lastReport?.reputationScore
    ?? state.lastReport?.reputation?.overall
    ?? state.reputation?.overall
    ?? null;
  // `rep != null` FIRST: Number(null) is 0, so testing finiteness alone would
  // turn "no report at all" into a score of 30 instead of the default.
  if (rep != null && Number.isFinite(Number(rep))) {
    return Math.max(30, Math.min(95, Math.round(Number(rep))));
  }
  return DEFAULT_QUALITY;
}

// ── Player alliances ──────────────────────────────────────────────────────────
// Headwinds has no static AI blocs: alliances are founded and governed by
// players (rows in the Alliance/AllianceMember tables — the DB is the ONLY
// authority on membership; whatever a state blob says is overwritten here).
// Every player alliance grants the same standard benefits, mirroring the solo
// game's alliance economics.

export const PLAYER_ALLIANCE_WEEKLY_FEE = 60_000;
export const PLAYER_ALLIANCE_MAX_MEMBERS = 8;

// Engine-shaped alliance definition for a player alliance. The `hw:` id
// namespace never collides with the solo game's static alliance ids.
export function playerAllianceDef(alliance, activeMemberCount = 0) {
  return {
    id: `hw:${alliance.id}`,
    name: alliance.name,
    color: '#38c9b4',
    icon: '🤝',
    tagline: 'Player alliance',
    description: `A player-founded alliance (${activeMemberCount} member${activeMemberCount === 1 ? '' : 's'}). Members feed each other connecting traffic and share demand on contested routes.`,
    memberIds: [],                     // membership is dynamic — never seeded
    initiationFee: 0,                  // joining is governed by the founder, not cash
    weeklyFee: PLAYER_ALLIANCE_WEEKLY_FEE,
    demandBoostPct: 0.06,
    qualityBonus: 4,
    interlineFraction: 0.65,
    requirements: { minRoutes: 0, minQuality: 0, allowedTiers: ['budget', 'legacy', 'premium'] },
  };
}

// Load a world's alliance graph once: Map<airlineId, { membership, def }> for
// ACTIVE members only (pending requests grant nothing).
export async function loadAllianceMap(prisma, worldId) {
  const alliances = await prisma.alliance.findMany({
    where: { worldId },
    include: { members: true },
  });
  const byAirline = new Map();
  for (const alliance of alliances) {
    const active = alliance.members.filter((m) => m.status === 'ACTIVE');
    const def = playerAllianceDef(alliance, active.length);
    for (const m of active) {
      byAirline.set(m.airlineId, {
        membership: { allianceId: def.id, weeklyFee: def.weeklyFee, role: m.role },
        def,
      });
    }
  }
  return byAirline;
}

/** `{ [code]: { tier } }` for every hub the blob has designated (tier != null). */
function designatedHubsOf(s) {
  const out = {};
  for (const [code, h] of Object.entries(s?.hubs ?? {})) {
    if (h && h.tier != null) out[code] = { tier: h.tier };
  }
  return out;
}

export const FUEL_PAID_WEEKS = 13;

/**
 * `{ weeks, avgPaid, avgMarket, vsMarket }` over the airline's last 13 flown
 * weeks, or null before it has flown one. `vsMarket` is relative: −0.06 reads
 * "6% below market". A never-hedged airline reads exactly 0 (paid == market),
 * which is the honest baseline, not "no data".
 */
export function fuelPaidOf(s) {
  const rows = (s?.financialHistory ?? []).slice(-FUEL_PAID_WEEKS)
    .map((h) => ({
      market: Number(h?.fuelIndex),
      // The projection (projectRivalState / the SQL twin) yields an explicit
      // null for the key on unhedged weeks, and Number(null) is 0 — so test
      // presence before parsing, or every unhedged week would read as free.
      paid: h?.fuelMultiplier != null && Number.isFinite(Number(h.fuelMultiplier))
        ? Number(h.fuelMultiplier) : Number(h?.fuelIndex),
    }))
    .filter((r) => Number.isFinite(r.market) && r.market > 0 && Number.isFinite(r.paid) && r.paid > 0);
  if (!rows.length) return null;
  const avgPaid   = rows.reduce((a, r) => a + r.paid, 0) / rows.length;
  const avgMarket = rows.reduce((a, r) => a + r.market, 0) / rows.length;
  return {
    weeks: rows.length,
    avgPaid:   +avgPaid.toFixed(4),
    avgMarket: +avgMarket.toFixed(4),
    vsMarket:  +((avgPaid - avgMarket) / avgMarket).toFixed(4),
  };
}

// One competitor-shaped object for a human rival (consumed by the Competition
// tab, marketing voice, alliances, codeshares — everywhere state.competitors
// flows in the engine).
// An airline row's live standings columns (lib/liveStats.mjs) as plain numbers.
// BigInt columns would not survive JSON; null stays null (not yet ticked).
export function standingOfRow(row) {
  const n = (v) => (v == null ? null : Number(v));
  return {
    rankScore: n(row?.rankScore),
    weeklyProfit: n(row?.weeklyProfit),
    netAssets: n(row?.netAssets),
    paxWeek: n(row?.paxWeek),
    flightsWeek: n(row?.flightsWeek),
    fleetSize: n(row?.fleetSize),
  };
}

export function toHumanCompetitor(airlineRow, { allianceId = null, allianceName = null } = {}) {
  const s = airlineRow.state ?? {};
  const routes = {};
  const flies = flyingThisWeek(s);
  for (const r of s.routes ?? []) {
    if (!flies(r)) continue;
    const key = pairKeyOf(r.origin, r.destination);
    const econ = seasonalFareFor(s, r, s.routePricing?.[key]?.economy ?? r.ticketPrice ?? null);
    const ref = referencePrice(r.origin, r.destination);
    const freq = r.weeklyFrequency ?? 0;
    const typeId = (s.fleet ?? []).find((a) => a.id === r.aircraftId)?.typeId ?? null;
    const prev = routes[key];
    const frequency = (prev?.frequency ?? 0) + freq;
    const cabin = cabinForRoute(s, r);
    // Capacity has to be summed PER AIRCRAFT — one pair can be flown by a
    // widebody and a turboprop, and `seats × totalFrequency` is wrong for both.
    const seatsPerWeek = (prev?.seatsPerWeek ?? 0) + cabin.bodies * freq;
    const businessSeatsPerWeek = (prev?.businessSeatsPerWeek ?? 0) + cabin.business * freq;
    const bizFare = businessFareFor(s, key, r);
    const aircraftTypes = prev?.aircraftTypes ? [...prev.aircraftTypes] : [];
    if (typeId && !aircraftTypes.includes(typeId)) aircraftTypes.push(typeId);
    // Tag (multi-stop) rotations flown on this pair, in flying order. The pair
    // key is origin–destination only, so without this a rival's JFK–KEF–LHR
    // reached every client as a JFK–LHR nonstop: drawn as a direct line on the
    // map and missing from KEF's departure board (Discord, 2026-09-26). Absent
    // when the pair is flown nonstop only, so the payload is unchanged for the
    // common case. Display only — nothing in the sim reads it.
    const stops = routeStops(r);
    const rotations = prev?.rotations ? prev.rotations.map((x) => ({ ...x })) : [];
    if (stops.length > 2) {
      const same = rotations.find((x) => x.stops.join('-') === stops.join('-'));
      if (same) same.frequency += freq;
      else rotations.push({ stops, frequency: freq });
    }
    routes[key] = {
      frequency,
      priceMultiplier: econ && ref ? +(econ / ref).toFixed(3) : (prev?.priceMultiplier ?? 1),
      // Open book: rivals see the ACTUAL fare, not a reverse-engineered multiple.
      economyFare: econ != null ? Math.round(econ) : (prev?.economyFare ?? null),
      // Total weekly capacity on the pair, plus the blended seats-per-flight
      // (`seats`) kept for older clients that still do seats × frequency.
      seatsPerWeek,
      seats: frequency > 0 ? Math.round(seatsPerWeek / frequency) : (prev?.seats ?? DEFAULT_SEATS),
      // The REAL premium cabin — 0 when this rival sells none. Consumers must
      // treat `businessSeatsPerWeek: 0` as "no business class", not as missing
      // data to be filled in from the carrier's tier.
      businessSeatsPerWeek,
      businessFare: bizFare != null ? Math.round(bizFare) : (prev?.businessFare ?? null),
      aircraftTypes,
      aircraftType: aircraftTypes[0] ?? null,
      ...(rotations.length ? { rotations } : {}),
    };
  }
  const history = (s.financialHistory ?? []).slice(-12);
  // `profitHistory` is the weekly CASH change and is an engine input (rival
  // valuation and AI heuristics read it), so it stays exactly as it was.
  // `netProfitHistory` is what the screens chart and call profit — accrual
  // net profit, the figure the standings rank on (engine utils/standings.js).
  const profitHistory = history.map((w) => w.profit ?? 0);
  const netProfitHistory = history.map((w) => netProfitOf(w));
  const lastWeek = history.length ? history[history.length - 1] : null;
  return {
    id: rivalIdOf(airlineRow),
    human: true,                     // marker — never treated as an AI carrier
    // OG veteran badge (playing since the original Tailwinds) — account-level,
    // present only when the airline row was loaded with its account included.
    og: airlineRow.account?.isOG === true,
    // Ko-fi supporter badge — cosmetic, never read by the sim.
    sup: airlineRow.account?.isSupporter === true,
    // DEV badge — this rival is one of the game's operators (ADMIN_EMAILS).
    dev: isDevEmail(airlineRow.account?.email),
    // Run by the game's bot (lib/aiAirlines.mjs). Its name carries the tag; this is for screens that want to say more.
    ai: isAiEmail(airlineRow.account?.email),
    name: airlineRow.name ?? s.airlineName ?? 'Rival Airline',
    homeHub: airlineRow.hub ?? s.hub ?? null,
    // DESIGNATED hubs, code → { tier } (HUB_CONNECTIVITY_PLAN.md Phase 5). The
    // engine sells this rival's one-stop connections over exactly these, at
    // the tier it actually holds — a focus city is a tier-0 connection point,
    // as it is for you. Always an object: an empty map means "connects
    // nowhere", never "fall back to the home base" — the rule you live under
    // (own-metal only over designated hubs) is theirs too. A hub still under
    // construction lives in hubConstruction and is not here.
    hubs: designatedHubsOf(s),
    tier: 'legacy',                  // humans set real prices; tier only styles fallbacks
    logoId: s.logoId ?? 'compass',
    // Accent colour of a preset mark — without it every rival's preset
    // rendered in the default blue, whatever they picked.
    ...(typeof s.logoColor === 'string' ? { logoColor: s.logoColor } : {}),
    // Tile colour behind the mark, and the two-character airline code — both
    // the player's own choice, so every rival view shows them as chosen (and
    // brandingClash can refuse a second player picking the same).
    ...(typeof s.logoBg === 'string' ? { logoBg: s.logoBg } : {}),
    ...(typeof s.airlineCode === 'string' ? { airlineCode: s.airlineCode } : {}),
    // Paint scheme (engine data/livery.js) — a handful of colour strings, so
    // it rides in the view; the client derives a default from logoColor when
    // a rival has never opened the livery editor.
    ...(s.livery && typeof s.livery === 'object' && !Array.isArray(s.livery) ? { livery: s.livery } : {}),
    // Uploaded logo, as a URL to routes/logos.mjs — never the bytes (see
    // lib/logoColumn.mjs RIVALS). `logoHash` comes from the SQL projection;
    // a full row (worker, tests) hashes its column here. Same value either way.
    ...((() => {
      const path = logoPathOf(airlineRow.id, airlineRow.logoHash ?? logoHashOf(airlineRow.customLogo));
      return path ? { customLogo: path } : {};
    })()),
    // Uploaded tail, the same way (routes/logos.mjs /tails).
    ...((() => {
      const path = tailPathOf(airlineRow.id, airlineRow.tailHash ?? logoHashOf(airlineRow.customTail));
      return path ? { customTail: path } : {};
    })()),
    // Uploaded liveries: one URL per template (routes/logos.mjs /liveries),
    // from the per-image hashes — the SQL projection's `liveryHashes`, or a
    // full row's column hashed here. Never the bytes.
    ...((() => {
      const paths = liveryPathsOf(airlineRow.id, airlineRow.liveryHashes ?? liveryHashesOf(airlineRow.customLiveries));
      return paths ? { customLiveries: paths } : {};
    })()),
    baseQualityScore: qualityOf(s),
    cash: Math.round(s.cash ?? 0),
    marketCap: Math.round(s.marketCap ?? 0),
    sharePrice: s.sharePrice ?? null,
    // Shares outstanding — per-airline since the capital-markets rework, so the
    // client's ownership caps and mark-to-market must read it rather than assume
    // a fixed float. Falls back to the founder count for pre-rework blobs.
    shares: Number(s.equity?.shares ?? TOTAL_SHARES),
    // Real equity structure, when the blob has one. Without these the engine's
    // freeFloatOf() falls back to assuming a 30% float — which invented a
    // tradeable float for PRIVATE airlines and misstated it for listed ones.
    ...(Number.isFinite(Number(s.equity?.founderShares))
      ? { founderShares: Number(s.equity.founderShares) } : {}),
    ...(s.equity ? { isPublic: s.equity.isPublic !== false } : {}),
    // Markets tab: last 26 weekly share prices (tiny — ~26 floats per rival) so
    // clients can chart every listed airline without extra reads.
    sharePriceHistory: (s.statsHistory ?? [])
      .slice(-26)
      .map((e) => (typeof e.sharePrice === 'number' ? e.sharePrice : null)),
    profitHistory,
    netProfitHistory,
    // Live standings stats from the airline ROW (written by the tick — see
    // lib/liveStats.mjs), so the in-game leaderboard ranks exactly like the
    // world page. Null fields until the airline's first post-rework tick.
    standing: standingOfRow(airlineRow),
    // What this airline actually paid per unit of fuel over the last 13 weeks
    // (FUEL_OPERATIONS_PLAN.md §5.4): the blended multiplier when a hedge made
    // it differ from the market, the market index otherwise. Everyone in a
    // world shares one fuel walk, so "avg paid vs spot" is the public outcome
    // of a private decision — the contracts themselves stay private
    // (Competition's rule: loans, hedges, marketing never appear).
    fuelPaid: fuelPaidOf(s),
    // Fuel farms this rival holds, { [code]: level } (FUEL_OPERATIONS_PLAN.md
    // §8). Public like gates: the reducer's one-owner-per-airport rule and the
    // airport view read it. Only present when they hold any.
    ...((() => { const f = publicFarmsOf(s); return Object.keys(f).length ? { fuelFarms: f } : {}; })()),
    weeklyStats: lastWeek
      ? {
          weeklyProfit: lastWeek.profit ?? 0,
          // Accrual net profit — what the UI labels "Net profit".
          netProfit: netProfitOf(lastWeek),
          ...(lastWeek.revenue != null ? { weeklyRevenue: lastWeek.revenue } : {}),
        }
      : null,
    // DB-authoritative (player alliances); a stale blob value never leaks in.
    allianceId,
    allianceName, // display name — 'hw:' ids never resolve in the static bank
    // Market-positioning coordinates (Leisure↔Business, Budget↔Premium), computed
    // with the SAME shared engine formula the player sees for itself, so the
    // Reputation positioning chart can plot this human rival as a real dot.
    positioning: calcPositioning(s),
    routes,
    // Freight lanes, same pair-key shape as `routes`. Always an object (never
    // undefined) so consumers can iterate without a guard; solo AI carriers have
    // no cargo network at all, so client code must still tolerate its absence
    // there.
    cargoRoutes: cargoRoutesOf(s),
    // Loyalty pools (engine models/loyaltyPools.js): the cities this rival's
    // program pulls on, as { [pool]: [seats, value‰, members, elites] }. Every
    // other airline's member step weighs it against its own program, and the
    // Loyalty page shows who holds a city's flyers. Only in pools worlds with
    // the program on (or members still lapsing).
    ...((() => { const lp = loyaltyPresence(s, { allianceMember: !!allianceId }); return lp ? { loyaltyPools: lp } : {}; })()),
    // A devaluation in the last few weeks: { cut, absWeek }. Public — the
    // outcry is — and it is what opens a status match for everyone else.
    ...((() => { const d = stateDevaluationNotice(s); return d ? { loyaltyDevaluation: d } : {}; })()),
  };
}

// Route-level offer specs per city pair (encroachment-spec shape) for the
// demand model. One spec per rival per pair they fly.
//
// ONE AIRLINE, ONE PRODUCT, WHOEVER IS LOOKING. Every term the share fight
// scores — quality (per segment), connectivity, the reputation/loyalty price
// shield, targeted campaigns, brand reach — comes from buildPlayerPairOffer run
// on THIS rival's own state: the builder that scores them on their own screen
// and agrees with their own tick. This spec used to approximate those terms
// instead (reputation for route quality, no campaigns, no price shield, a flat
// home-hub connectivity bonus, brand reach with no rival ad drag), so the same
// airline was a different product on every other player's screen and in every
// other player's tick. Two players on one pair each saw themselves ahead —
// 59% and 53% of one market (Discord, 2026-11-07); see
// tools/rival-share-symmetry-test.mjs.
//
// `competitors` is THIS rival's view of everyone else (buildRivalViews passes
// it). Their own tick drags their brand by those carriers' advertising, so the
// copy everyone else scores has to be dragged by the same voices. Omitted (old
// callers, tests), brand reach is undragged — as before.
export function toRivalSpecs(airlineRow, { competitors = null } = {}) {
  const s = airlineRow.state ?? {};
  const quality = qualityOf(s);
  const selfView = competitors ? { ...s, competitors } : s;
  const routesByPair = {};
  // The rival's hub. Carried on the spec so the demand model can grant them the
  // same connecting-feed bonus the player gets on their own hub routes — without
  // it, a rival flying out of its fortress was scored as if the route were an
  // outstation, and the client's share preview (which DID apply the bonus)
  // disagreed with the weekly tick.
  const homeHub = airlineRow.hub ?? s.hub ?? null;
  // Brand reach — awareness x reputation x loyalty, through the SAME helper the
  // weekly tick uses on the player. Computed ONCE per rival (calcReputation walks
  // their whole fleet, so this must not run per pair) as a hub and an off-hub
  // variant, since the loyalty term concentrates on hub-touching routes; the
  // right one is picked per pair below.
  // NOTE: the alliance term is deliberately omitted (false). partnerContestedKeys
  // is built from the VIEWER's alliance, not this rival's, and player alliances
  // ('hw:' ids) do not resolve in the static bank. An allied rival is therefore
  // rated a few points low rather than wrongly.
  const rivalHubs  = s.hubs ?? (s.hub ? { [s.hub]: { tier: 1 } } : {});
  const rivalHubQ  = (code) => {
    const t = rivalHubs[code]?.tier;
    return t != null ? (HUB_TIERS[t]?.qualityBonus ?? 0) : 0;
  };
  const reachOnHub  = stateBrandReach(s, 1, false);
  const reachOffHub = stateBrandReach(s, 0, false);
  const byPair = {};
  // The jet age (engine models/jetAge.js): what metal flies each pair, blended
  // by frequency with the helper the rival's own tick uses. Their calendar year
  // is read off THEIR state — never the module-global the last tick published,
  // which on a server that ticks many worlds belongs to someone else's world.
  const jetItems = {};
  const calYear = calendarYear(s);
  const flies = flyingThisWeek(s);
  for (const r of s.routes ?? []) {
    if (!flies(r)) continue;
    const key = pairKeyOf(r.origin, r.destination);
    const econ = seasonalFareFor(s, r, s.routePricing?.[key]?.economy ?? r.ticketPrice ?? null);
    const ref = referencePrice(r.origin, r.destination);
    const spec = byPair[key] ?? {
      competitorId: rivalIdOf(airlineRow),
      name: airlineRow.name ?? s.airlineName ?? 'Rival Airline',
      tier: 'legacy',
      qualityScore: quality,
      brandReach: (rivalHubQ(r.origin) > 0 || rivalHubQ(r.destination) > 0)
        ? reachOnHub : reachOffHub,
      // The rival's lounge network on THIS pair, resolved through the same
      // helper the tick runs on the player. Per pair, not per airline: a lounge
      // only counts on routes that touch it.
      loungeAppeal: stateLoungeFields(s, r.origin, r.destination).loungeAppeal,
      // Their travel partners on THIS pair (cruise / tours → leisure, hotels /
      // ride share → business), resolved by the helper the tick runs on the
      // player. Empty — and so absent from the spec — without partners.
      ...stateTravelPartnerFields(s, r.origin, r.destination),
      // Their loyalty-pools standing on THIS pair (share term only), through
      // the helper their own tick runs. Absent outside pools worlds.
      ...stateLoyaltyFields(s, r.origin, r.destination),
      // Their earned pricing headroom (demand model v4): a rival offer only
      // exists on a pair someone else flies, so it is the hub term alone.
      ...statePricingFields(s, r.origin, r.destination, { contested: true }),
      homeHub,
      frequency: 0,
      priceMultiplier: econ && ref ? +(econ / ref).toFixed(3) : 1,
      // Open book: the fare they actually charge, not a reference multiple.
      economyFare: econ != null ? Math.round(econ) : null,
      businessFare: null,
      businessSeatsPerWeek: 0,
      seatsPerFlight: 0,
      _seatsPerWeek: 0,
    };
    (routesByPair[key] ??= []).push(r);
    const freq = r.weeklyFrequency ?? 0;
    const cabin = cabinForRoute(s, r);
    const rAircraft = (s.fleet ?? []).find((a) => a.id === r.aircraftId);
    (jetItems[key] ??= []).push({ type: rAircraft ? getAircraftType(rAircraft.typeId) : null, freq });
    spec.frequency += freq;
    // Mixed fleets: blend seats-per-flight by frequency instead of letting the
    // first aircraft found stand in for every flight on the pair.
    spec._seatsPerWeek += cabin.bodies * freq;
    // Their REAL premium cabin. Stays 0 for an all-economy rival, which is the
    // whole point: they must not compete for business travelers they can't carry.
    spec.businessSeatsPerWeek += cabin.business * freq;
    if (spec.businessFare == null) {
      const bizFare = businessFareFor(s, key, r);
      if (bizFare != null) spec.businessFare = Math.round(bizFare);
    }
    byPair[key] = spec;
  }
  for (const spec of Object.values(byPair)) {
    spec.seatsPerFlight = spec.frequency > 0
      ? Math.round(spec._seatsPerWeek / spec.frequency)
      : DEFAULT_SEATS;
    delete spec._seatsPerWeek;
    // No premium seats → no premium fare, however their pricing table reads.
    if (!(spec.businessSeatsPerWeek > 0)) spec.businessFare = null;
  }
  for (const [key, spec] of Object.entries(byPair)) {
    const [a, b] = key.split('-');
    const appeal = blendJetAgeAppeal(jetItems[key], routeDistanceKm(a, b), calYear);
    if (appeal < 1) spec.jetAgeAppeal = appeal;
    Object.assign(spec, selfScoredTerms(selfView, routesByPair[key]));
  }
  return byPair;
}

// The share-fight terms of a rival's pair offer, exactly as their own screen and
// tick score them (see toRivalSpecs). Fares, capacity, lounges, partners,
// loyalty, pricing headroom and the jet age stay on the spec as built above —
// they already come from the same helpers, and pricing headroom and the jet age
// need the spec's own handling (a rival offer is contested by definition; the
// calendar year is read off the rival's state, not the module global).
//
// Returns {} when no flown tail resolves, leaving the reputation-based fallback.
function selfScoredTerms(selfView, pairRoutes) {
  const offer = pairRoutes?.length ? buildPlayerPairOffer(selfView, pairRoutes) : null;
  if (!offer) return {};
  return {
    qualityScore:              offer.qualityScore,
    qualityScoreLeisure:       offer.qualityScoreLeisure,
    qualityScoreBusiness:      offer.qualityScoreBusiness,
    connectivityBonus:         offer.connectivityBonus ?? 0,
    priceSensitivityReduction: offer.priceSensitivityReduction ?? 0,
    marketingBoost:            offer.marketingBoost ?? 0,
    brandReach:                offer.brandReach ?? 1,
    // Peak hours (peak-hour worlds): the rival's own timetable factors, so both
    // ticks score the pair alike. Only carried when off par.
    ...(offer.timetableLeisure  != null && offer.timetableLeisure  !== 1 ? { timetableLeisure:  offer.timetableLeisure }  : {}),
    ...(offer.timetableBusiness != null && offer.timetableBusiness !== 1 ? { timetableBusiness: offer.timetableBusiness } : {}),
  };
}

// ── Deriving an airline once per write, not once per build ───────────────────
// buildRivalViews derives two things per airline — its competitor entry
// (toHumanCompetitor) and its scored specs (toRivalSpecs) — and those two are
// nearly all of its cost: 1.2–1.7 s for Scarce Assets, 0.4–0.6 s for Lunar
// Gateway (measured 2026-11-10/11). The rows are re-read once a minute, and on
// the first decision or poll after that every airline in the world was derived
// again, though in a typical minute one or two of them have been written.
//
// A memo keeps each airline's two results with a fingerprint of their inputs:
//
//   competitor entry  the airline's own row, and its alliance id and name.
//   specs             the airline's own row, and what the others spend on
//                     advertising at the airports THIS airline flies: the only
//                     thing the scoring reads from anyone else is that spend
//                     (engine competitorMarketingSpend: hubs, tier, the
//                     airports of their routes, health, blitzes), which drags
//                     this airline's brand there (adVoiceKeyFor).
//                     tools/rival-view-incremental-test.mjs holds the fields
//                     and the airports to what the engine really reads.
//
// The row fingerprint is every column of the row except the state blob, which
// `version` stands for: every write of an airline's state increments it (the
// world stamp the clients poll is the sum of them, for the same reason).
//
// A memo belongs to one world under one set of engine knobs (fare index, era,
// demand model …): rivalViewMemo hands back a fresh one when those change.
const ROW_BLOB_KEYS = new Set(['state', 'rivalState']);
function rowFingerprint(row) {
  const parts = [];
  for (const k of Object.keys(row).sort()) {
    if (ROW_BLOB_KEYS.has(k)) continue;
    const v = row[k];
    parts.push(k, typeof v === 'bigint' ? `${v}n` : v instanceof Date ? String(v.getTime()) : JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `${x}n` : x)));
  }
  return parts.join('\u0002');
}

/** What competitorMarketingSpend reads from one competitor entry. */
export const AD_VOICE_FIELDS = Object.freeze(['homeHub', 'secondaryHub', 'tier', 'fireSale', '_distressWeeks', 'routes', '_mktBlitz']);
// What one competitor entry adds at each airport it advertises at, as a
// signature: the same signature means the same sequence of amounts added there
// by competitorMarketingSpend (engine models/competitorAI.js) — its hub spend
// if the airport is its hub or second hub, one station amount per route end
// there, and a blitz if it runs one. The amounts are set by its tier and
// health. tools/rival-view-incremental-test.mjs holds this to the engine: it
// fails when competitorMarketingSpend changes, or when two entries with the
// same signature at an airport add different amounts there.
const voiceSigsOf = new WeakMap();   // competitor entry -> Map(airport -> signature)
export function voiceSignatures(c) {
  let sigs = voiceSigsOf.get(c);
  if (sigs) return sigs;
  sigs = new Map();
  if (c) {
    const health = c.fireSale ? 'F' : (c._distressWeeks ?? 0) > 3 ? 'D' : 'H';
    const stations = new Map();
    for (const key of Object.keys(c.routes ?? {})) {
      const [a, b] = key.split('-');
      if (a !== c.homeHub && a) stations.set(a, (stations.get(a) ?? 0) + 1);
      if (b !== c.homeHub && b) stations.set(b, (stations.get(b) ?? 0) + 1);
    }
    const codes = new Set([...stations.keys(), ...Object.keys(c._mktBlitz ?? {})]);
    if (c.homeHub) codes.add(c.homeHub);
    if (c.secondaryHub) codes.add(c.secondaryHub);
    const live = competitorMarketingSpend([c]);   // only airports where something lands
    for (const code of codes) {
      if (!(live[code] > 0)) continue;
      sigs.set(code, [c.tier ?? '', health, code === c.homeHub ? 1 : 0, code === c.secondaryHub ? 1 : 0,
        stations.get(code) ?? 0, c._mktBlitz?.[code]?.spend ?? ''].join('/'));
    }
  }
  voiceSigsOf.set(c, sigs);
  return sigs;
}

// The airports an airline's own scoring can read rival advertising at. Its
// specs read the drag at the two ends of each pair it flies
// (buildPlayerPairOffer → stateBrandReach(…, [origin, destination])); every
// stop, its freight lanes and its hubs are taken too, so this is a superset.
function ownAirports(row) {
  const s = row?.state ?? {};
  const codes = new Set();
  for (const r of [...(s.routes ?? []), ...(s.cargoRoutes ?? [])]) {
    if (r?.origin) codes.add(r.origin);
    if (r?.destination) codes.add(r.destination);
    for (const c of r?.stops ?? []) codes.add(c);
  }
  if (s.hub) codes.add(s.hub);
  for (const h of Object.keys(s.hubs ?? {})) codes.add(h);
  return [...codes].sort();
}

/**
 * The part of everyone else's advertising one airline's specs can see.
 *
 * Rival drag at an airport is the running sum, in the order the competitors
 * are listed, of what each of them adds there (voiceSignatures). So the drag
 * at every airport this airline flies is fixed by: for each such airport, the
 * ordered list of the OTHER airlines that advertise there, with what they add.
 * That list is the key.
 * An airline that opens a route to an airport this one never touches changes
 * nobody's key but its own. (Until 2026-11-12 the key was every other
 * airline's digest, so any route opened anywhere re-scored the whole world.)
 */
function adVoiceKeyFor(row, contributorsAt) {
  const h = createHash('sha1');
  for (const code of ownAirports(row)) {
    const list = contributorsAt.get(code);
    if (!list) continue;
    h.update(code).update(':');
    for (const [id, sig] of list) if (id !== row.id) h.update(id).update('=').update(sig).update(',');
    h.update('|');
  }
  return h.digest('base64');
}

const MEMO_IDLE_MS = 10 * 60_000;
const viewMemos = new Map();   // worldId -> { knobs, at, comps, specs, derived }
/**
 * The memo for one world. `knobs` is any string that changes when the engine
 * settings the derivation runs under change; a different string starts over.
 */
export function rivalViewMemo(worldId, knobs = '') {
  const now = Date.now();
  for (const [id, m] of viewMemos) if (now - m.at > MEMO_IDLE_MS) viewMemos.delete(id);
  let m = viewMemos.get(worldId);
  if (!m || m.knobs !== knobs) {
    m = { knobs, at: now, comps: new Map(), specs: new Map(), derived: { comps: 0, specs: 0 } };
    viewMemos.set(worldId, m);
  }
  m.at = now;
  return m;
}
/** Test seam: the memo a world has now, if any (does not create one). */
export function peekRivalViewMemo(worldId) { return viewMemos.get(worldId) ?? null; }
/** Test seam: forget every world's memo. */
export function clearRivalViewMemos() { viewMemos.clear(); }

// Build, for EVERY active airline in a world, the pair of views of everyone
// else. Returns Map<airlineId, { competitors, humanRivals, alliance }>.
// `allianceMap` (from loadAllianceMap) makes rivals carry their alliance ids
// and each member's own view carry its membership + def.
export function buildRivalViews(airlines, allianceMap = new Map(), memo = null) {
  const active = airlines.filter((a) => a.status === 'ACTIVE');
  // `memo` (rivalViewMemo): what was derived last time for each airline, kept
  // with the fingerprint of what it was derived FROM. An airline whose row has
  // not been written since is not derived again — see the note above
  // rivalViewMemo. Without a memo every airline is derived, as before.
  const prints = memo ? new Map(active.map((a) => [a.id, rowFingerprint(a)])) : null;
  const comps = new Map(active.map((a) => {
    const allianceId = allianceMap.get(a.id)?.membership.allianceId ?? null;
    const allianceName = allianceMap.get(a.id)?.def?.name ?? null;
    const key = memo ? `${prints.get(a.id)}\u0001${allianceId}\u0001${allianceName}` : null;
    const kept = memo?.comps.get(a.id);
    if (kept && kept.key === key) return [a.id, kept.value];
    if (memo) memo.derived.comps++;
    const value = {
      ...toHumanCompetitor(a, { allianceId, allianceName }),
      // Order board (every world): { [typeId]: [inService, onOrder] }. The
      // market screen adds these up with your own fleet for world totals and
      // the customer list (engine data/productionLines.js worldFleetBoard).
      fleetMix: fleetCounts(a.state),
    };
    if (memo) memo.comps.set(a.id, { key, value: Object.freeze(value) });
    return [a.id, value];
  }));
  // Production lines: each airline's slot bookings once, so every view can be
  // "everyone but me" by subtraction instead of re-scanning every order book.
  const lineBookingsById = new Map(active
    .filter((a) => a.state?.productionLinesWorld === true)
    .map((a) => [a.id, bookingsFromStates([a.state])]));
  const allLineBookings = sumBookings([...lineBookingsById.values()]);
  // Each airline's view of everyone else, built once and shared: the same array
  // is the `competitors` of that airline's own view below AND the context its
  // spec is scored in (toRivalSpecs), so its brand is dragged by the same rival
  // advertising on every screen — and the engine's per-array memos hit.
  const othersOf = new Map(airlines.map((me) => [
    me.id, active.filter((o) => o.id !== me.id).map((o) => comps.get(o.id)),
  ]));
  // Who advertises where (for the spec keys below): airport -> [id, digest]
  // in competitor order. Only built when there is a memo to key.
  let contributorsAt = null;
  if (memo) {
    contributorsAt = new Map();
    for (const o of active) {
      for (const [code, sig] of voiceSignatures(comps.get(o.id))) {
        const list = contributorsAt.get(code);
        if (list) list.push([o.id, sig]); else contributorsAt.set(code, [[o.id, sig]]);
      }
    }
  }
  const specs = new Map(active.map((a) => {
    const others = othersOf.get(a.id);
    if (!memo) return [a.id, toRivalSpecs(a, { competitors: others })];
    // A spec is scored from the airline's own row and — through its brand,
    // which rival advertising drags — from what everyone else spends at the
    // airports it flies (adVoiceKeyFor).
    const key = `${prints.get(a.id)}\u0001${adVoiceKeyFor(a, contributorsAt)}`;
    const kept = memo.specs.get(a.id);
    if (kept && kept.key === key) return [a.id, kept.value];
    memo.derived.specs++;
    const value = toRivalSpecs(a, { competitors: others });
    memo.specs.set(a.id, { key, value });
    return [a.id, value];
  }));
  if (memo) {
    // An airline that has left the rows (retired, deleted) is forgotten.
    for (const id of memo.comps.keys()) if (!comps.has(id)) memo.comps.delete(id);
    for (const id of memo.specs.keys()) if (!specs.has(id)) memo.specs.delete(id);
  }
  // Talent market (models/talentMarket.js): what each rival pays per crew
  // group, weighted by its fleet. Only the two fields the going rate reads.
  const payrolls = new Map(active.map((a) => [a.id, {
    fleetSize: Array.isArray(a.state?.fleet) ? a.state.fleet.length : 0,
    labor: a.state?.labor ?? null,
  }]));

  const views = new Map();
  for (const me of airlines) {
    const competitors = othersOf.get(me.id);
    const humanRivals = {};
    const rivalPayrolls = [];
    for (const other of active) {
      if (other.id === me.id) continue;
      rivalPayrolls.push(payrolls.get(other.id));
      for (const [key, spec] of Object.entries(specs.get(other.id))) {
        (humanRivals[key] ??= []).push(spec);
      }
    }
    views.set(me.id, {
      competitors,
      humanRivals,
      // Production-line worlds: OTHER airlines' delivery slots per line per
      // week (+ this world's capacity scale). The reducer books against it and
      // the decision route re-checks it under a world lock.
      lineBook: me.state?.productionLinesWorld === true
        ? {
            scale: me.state?.productionLineScale ?? 1,
            rates: me.state?.productionLineRates ?? null,
            bookings: minusBookings(allLineBookings, lineBookingsById.get(me.id)),
          }
        : null,
      alliance: allianceMap.get(me.id) ?? null,
      // The going rate per crew group, from everyone ELSE's payroll. Crew-
      // pipeline worlds only — nothing else reads it.
      laborMarket: me.state?.crewPipeline === true ? goingRateFromRivals(rivalPayrolls) : null,
      stockPool: null,   // filled in by attachStockPool (worlds with a float pool)
      // The player's OWN standings row (in-game leaderboard), same source as
      // every rival's `standing` so the order agrees with the world page.
      selfStanding: standingOfRow(me),
      // The player's OWN badges (shown on their leaderboard row in-game).
      selfOG: me.account?.isOG === true,
      selfSupporter: me.account?.isSupporter === true,
      selfDev: isDevEmail(me.account?.email),
    });
  }
  return views;
}

// Inject a rival view into one airline's state blob (pure — returns a copy).
// Alliance membership is DB-authoritative: it's set OR CLEARED on every
// injection, so leaving an alliance takes effect next read/tick and the old
// solo-style JOIN_ALLIANCE state can never linger.
export function withRivals(state, view) {
  return {
    ...state,
    multiplayer: true,
    // Starter Fleet perk gating. Airlines created before the perk shipped (and
    // any other blob that never recorded the counter) arrive with
    // starterDeliveriesUsed === undefined. Seed it the SAME way the solo
    // reducer's reconcileState does — from the established fleet + pending
    // orders — so a mid-game airline that already has aircraft is NOT handed the
    // "first 2 aircraft deliver instantly" newbie perk. A brand-new airline
    // (empty fleet, no pending) still seeds to 0 and keeps the perk, and a
    // player who has already consumed it carries their real counter (?? keeps it).
    starterDeliveriesUsed: state.starterDeliveriesUsed
      ?? Math.min(2, (state.fleet?.length ?? 0) + (state.pendingOrders?.length ?? 0)),
    ...rivalOverlay(view),
  };
}

// The server-derived half of withRivals on its own: everything that depends on
// OTHER airlines rather than on this one's save blob.
//
// Split out so the airline read can ship it INDEPENDENTLY of the state blob. A
// rival's move changes exactly these fields and nothing else, and they weigh
// kilobytes against the blob's megabytes — so a player who is watching rather
// than acting (the common case between hourly ticks) no longer re-downloads
// their entire save because somebody else adjusted a fare.
//
// Keep this key set in lockstep with stripRivals: anything stripped before
// persistence because it is rebuilt from `view` belongs here.
export function rivalOverlay(view) {
  return {
    // Float-pool summary (investor cash left, liquidity state) so the Stocks tab
    // can explain sell-side liquidity BEFORE the server rejects a trade.
    stockPool: view?.stockPool ?? null,
    // Gate scarcity worlds only: the live gate-market view.
    ...(view?.gateMarket ? { gateMarket: view.gateMarket } : {}),
    // Alliance slot pool (scarcity worlds): per-airport grants/draws/money the
    // engine's slot checks, weekly fees and squeeze countdown consume. Injected
    // whenever the gate view exists — an EMPTY pool ({}) is meaningful: it is
    // how a departed member's grants read as withdrawn, which starts the
    // engine's wind-down countdown.
    ...(view?.gateMarket ? { allianceSlotPool: view.gateMarket.slotPool ?? {} } : {}),
    // Talent market: the going rate per crew group (crew-pipeline worlds).
    ...(view?.laborMarket ? { laborMarket: view.laborMarket } : {}),
    // Production lines: rivals' delivery slots (production-line worlds).
    ...(view?.lineBook ? { lineBook: view.lineBook } : {}),
    // Market development: the WORLD's development table (one per world, in
    // WorldMarketDev; market-development worlds only). The engine reads it at
    // the reducer entry and in weeklyTick, so the tick, decisions and the
    // client's previews all price the same developed markets.
    ...(view?.marketDev ? { marketDev: view.marketDev } : {}),
    competitors: view?.competitors ?? [],
    humanRivals: view?.humanRivals ?? {},
    encroachments: {},               // AI encroachment never exists in Headwinds
    allianceMembership: view?.alliance?.membership ?? null,
    allianceDef: view?.alliance?.def ?? null,
    // The player's own account badges — rebuilt on every injection (like the
    // views above), so a grant/revoke shows up on the next read/tick.
    accountOG: view?.selfOG === true,
    accountSupporter: view?.selfSupporter === true,
    accountDev: view?.selfDev === true,
    // The player's own live standings row (rankings rework, 2026-10-15).
    selfStanding: view?.selfStanding ?? null,
  };
}

// Inverse of withRivals for PERSISTENCE. The competitor/alliance/badge fields
// injected above are rebuilt from scratch on every read and tick, so persisting
// them bloats each airline's stored blob with a full copy of all its rivals'
// state — O(P^2) storage and egress that grows with the player count. Strip them
// before writing to the DB. withRivals always runs again before the reducer next
// touches this blob, so the stripped fields are always re-injected in time.
// Real gameplay fields that withRivals seeds (multiplayer, starterDeliveriesUsed)
// are intentionally preserved.
export function stripRivals(state) {
  if (!state || typeof state !== 'object') return state;
  const {
    competitors, humanRivals, encroachments,
    allianceMembership, allianceDef, accountOG, accountDev, accountSupporter,
    gateMarket, worldMarket, stockPool, allianceSlotPool, laborMarket, selfStanding, lineBook, marketDev,
    ...rest
  } = state;
  return rest;
}

// ── Rival-view row projection (Supabase egress) ───────────────────────────────
// The rival view is derived from every ACTIVE airline's save blob, so a plain
// `findMany` ships EVERY player's whole save on every rebuild — and a rebuild is
// triggered by ANY player's action. Measured against PRODUCTION on 2026-08-04:
// the average stored blob is 523 kB (max 5.9 MB), and this one query was 90% of
// the project's Supabase egress bill AND 89% of all database execution time.
//
// What a real blob is made of (jsonb_each over all ACTIVE airlines, 2026-08-04):
//
//   lastReport        291 kB avg (56%!)  — the full weekly debrief, per-route
//   financialHistory   99 kB             — 52 weekly entries, ~1.9 kB each
//   statsHistory       81 kB             — up to 260 compact KPI entries
//   fleet              26 kB             — entries carry maintenance/mods/value
//   everything else   ~26 kB combined
//
// The projection trims in Postgres, at two depths, so only what the rival path
// actually reads crosses the wire (~25–30 kB/row instead of 523 kB):
//
//   whole keys   lastReport → its three read fields; customLogo dropped
//   inside keys  fleet / financialHistory / statsHistory entries reduced to the
//                fields below, with the histories also bounded to their tails
//
// Every retained field is pinned to a consumer:
//
//   fleet.id/typeId/config   cabinForRoute, cargoRoutesOf, calcPositioning,
//                            calcReputation (service score, assigned filter)
//   fleet.ageWeeks           calcReputation fleet-freshness score
//   fleet.status             fleetAvgUtilization's isOutOfService filter
//   fleet.hasWifi            routeQualityBreakdown's Wi-Fi coverage — the rival's
//                            route quality (toRivalSpecs → selfScoredTerms)
//   fin.profit               toHumanCompetitor profitHistory (slice(-12)),
//                            calcReputation slice(-4)
//   fin.revenue              toHumanCompetitor weeklyStats
//   fin.passengers           loyaltyPaxBase slice(-8)
//   fin.fuelIndex            fuelPaidOf (slice(-13), the deepest read)
//   fin.fuelMultiplier       fuelPaidOf — present only on hedged weeks
//   stats.sharePrice         toHumanCompetitor sharePriceHistory (slice(-26))
//   lastReport.reputation    qualityOf's preferred (legacy) shape
//   lastReport.reputationScore  what the CURRENT engine writes — kept so a
//                            future qualityOf that reads it is never starved
//   lastReport.totalPassengers  loyaltyPaxBase
//
// This started life as a pure deny-list (pass through everything unrecognised,
// so a new engine field cannot silently arrive `undefined`). Top-level keys
// still work that way — only the five named ones are touched. The named keys
// switch to allow-lists because production taught us the deny-list failure
// mode: it faithfully ships 291 kB nobody reads. The safety net for both is
// tools/rival-projection-test.mjs, which proves the derived views are
// byte-identical with and without the projection, and that each trim has teeth.
export const RIVAL_FIN_KEEP = 13;    // deepest read: fuelPaidOf slice(-13) (FUEL_PAID_WEEKS)
export const RIVAL_STATS_KEEP = 26;  // sharePriceHistory slice(-26)
export const RIVAL_FLEET_FIELDS = ['id', 'typeId', 'config', 'ageWeeks', 'status', 'hasWifi'];
// depreciation / loanPayments / loanInterest / leaseDepositReturned: netProfitOf
// (engine utils/standings.js) — the accrual net profit the screens show.
export const RIVAL_FIN_FIELDS = ['profit', 'revenue', 'passengers', 'fuelIndex', 'fuelMultiplier',
  'depreciation', 'loanPayments', 'loanInterest', 'leaseDepositReturned'];
export const RIVAL_STATS_FIELDS = ['sharePrice'];
// Keys the rival path provably never reads, removed outright. customLogo is the
// player's uploaded logo payload — rivals get a URL to it (logoHash below,
// lib/logoColumn.mjs RIVALS), never the bytes.
export const RIVAL_DROPPED_KEYS = ['customLogo', 'customTail', 'customLiveries'];

// Element projector shared by the twin's three array trims. Mirrors the SQL's
// jsonb_build_object over jsonb_array_elements: any non-object element (scalar,
// array, null) yields the same field set with explicit nulls, because
// `e->'field'` is SQL NULL for all of them.
const pickFields = (fields) => (e) =>
  Object.fromEntries(fields.map((f) => [f, (e?.[f] ?? null)]));

// JS twin of the SQL projection rival_state_of() (prisma/migrations/
// 20261022000000_airline_rival_state), which fills Airline."rivalState" and
// which loadRivalRows() reads. Two jobs: it IS the
// implementation for callers that hand us a prisma double with no $queryRaw
// (the test harnesses), and it is what tools/rival-projection-test.mjs drives to
// prove that trimming changes no rival view. Keep the two in lockstep — each
// branch here mirrors a jsonb_typeof guard in the SQL.
export function projectRivalState(state) {
  if (!state || typeof state !== 'object') return state;
  const out = { ...state };
  out.financialHistory = Array.isArray(state.financialHistory)
    ? state.financialHistory.slice(-RIVAL_FIN_KEEP).map(pickFields(RIVAL_FIN_FIELDS)) : [];
  out.statsHistory = Array.isArray(state.statsHistory)
    ? state.statsHistory.slice(-RIVAL_STATS_KEEP).map(pickFields(RIVAL_STATS_FIELDS)) : [];
  out.fleet = Array.isArray(state.fleet)
    ? state.fleet.map(pickFields(RIVAL_FLEET_FIELDS)) : [];
  const lr = state.lastReport;
  out.lastReport = (lr && typeof lr === 'object' && !Array.isArray(lr))
    ? {
        reputation: lr.reputation ?? null,
        reputationScore: lr.reputationScore ?? null,
        totalPassengers: lr.totalPassengers ?? null,
      }
    : null;
  for (const k of RIVAL_DROPPED_KEYS) delete out[k];
  return out;
}

// Columns the rival path reads off the ROW (as opposed to the blob):
// rivalIdOf → id/restarts; toHumanCompetitor → name/hub/account; buildRivalViews
// → status; buildGateMarketViews → id/name. `version` rides along because the
// caller's stamp arithmetic is derived from it and a future call site will want
// it. Anything else is deliberately not fetched.
export async function loadRivalRows(prisma, worldId) {
  if (typeof prisma.$queryRaw !== 'function') {
    // Test double (tools/headwinds-rivals-test.mjs). Take the ORM path and trim
    // in JS so both branches yield byte-identical rows.
    const rows = await prisma.airline.findMany({
      where: { worldId, status: 'ACTIVE' },
      // OG + DEV badges. The email never leaves the server — it's only compared
      // against ADMIN_EMAILS here; payloads carry booleans.
      include: { account: { select: { isOG: true, isSupporter: true, email: true } } },
    });
    return rows.map(({ customLogo, customTail, customLiveries, report, ...r }) => ({
      ...r, logoHash: logoHashOf(customLogo), tailHash: logoHashOf(customTail), liveryHashes: liveryHashesOf(customLiveries),
      state: projectRivalState(joinReport(r.state, report)),
    }));
  }
  // The trimmed blob is a COLUMN now (migration 20261022000000_airline_rival_state):
  // a trigger writes rival_state_of(state) into "rivalState" whenever `state`
  // is written — except in the weekly tick, which writes the same value from
  // projectRivalState() in JS (lib/rivalStateWrite.mjs, migration
  // 20261023000000_rival_state_app_writer). Trimming in the query meant detoasting every rival's WHOLE blob
  // inside Postgres on every rebuild (~70 MB for Scarce Assets), and that is
  // what kept running Postgres out of memory (crashes 2026-10-03, 10-18,
  // 10-21). COALESCE only evaluates the fallback for a row the backfill
  // (tools/backfill-rival-state.mjs) has not reached yet, so a filled row never
  // touches `state`. rival_state_of() is the SQL twin of projectRivalState()
  // above; tools/rival-state-column-test.mjs runs the migration in PGlite and
  // proves they agree.
  const rows = await prisma.$queryRaw`
    SELECT a.id, a."worldId", a.name, a.hub, a.status, a.restarts, a.version,
           a."rankScore", a."weeklyProfit", a."netAssets", a."paxWeek", a."flightsWeek", a."fleetSize",
           acc."isOG" AS "accountIsOG", acc."isSupporter" AS "accountIsSupporter",
           acc.email AS "accountEmail",
           left(md5(a."customLogo"), 12) AS "logoHash",  -- = LOGO_HASH_LEN (lib/logoColumn.mjs); a literal, since a bound JS number may arrive as int8 and left() takes int4
           left(md5(a."customTail"), 12) AS "tailHash",
           (SELECT jsonb_object_agg(e.key, left(md5(e.value), 12))
              FROM jsonb_each_text(a."customLiveries"::jsonb) e) AS "liveryHashes",
           COALESCE(a."rivalState", public.rival_state_of(a.state)) AS state
      FROM "Airline" a
      JOIN "Account" acc ON acc.id = a."accountId"
     WHERE a."worldId" = ${worldId} AND a.status = 'ACTIVE'
  `;
  return rows.map((r) => ({
    id: r.id,
    worldId: r.worldId,
    name: r.name,
    hub: r.hub,
    status: r.status,
    restarts: r.restarts,
    version: r.version,
    rankScore: r.rankScore, weeklyProfit: r.weeklyProfit, netAssets: r.netAssets,
    paxWeek: r.paxWeek, flightsWeek: r.flightsWeek, fleetSize: r.fleetSize,
    logoHash: r.logoHash ?? null,
    tailHash: r.tailHash ?? null,
    state: r.state,
    account: { isOG: r.accountIsOG === true, isSupporter: r.accountIsSupporter === true,
               email: r.accountEmail },
  }));
}

// ── Rival-view cache (API process) ────────────────────────────────────────────
// Every open game polls its airline read, and each uncached build loads a row
// per ACTIVE airline (projected — see loadRivalRows; the blobs used to be sent
// whole, and were the single biggest Supabase egress driver).
// A world's rival views are identical for all its players, so build once and
// share. Entries are validated by `stamp` (the caller's cheap sum-of-versions
// aggregate — any decision, tick, join or abandon changes it) plus a short TTL
// fallback for changes that don't bump an airline version (alliance moves).
// The worker bypasses the cache entirely by passing preloaded `airlines`, and
// runs in its own process anyway.
export const RIVAL_VIEW_CACHE_TTL_MS = 30_000;

// ── Rebuild FLOOR, for callers that opt in via `maxStaleMs` ──────────────────
// The stamp is the sum of every active airline's version, so ANY player's
// action invalidates it. Production, 2026-08-04: decisions land about every
// 22s across the deployment, so the cache rebuilt about every 26s, all day —
// the frequency half of the egress bill (the projection above is the size
// half). The poll read opts into serving a view up to this old.
//
// The dangerous way to do this is to serve a stale overlay while echoing the
// CURRENT stamp: the client would record itself as up to date on a view it was
// never given, and the rival move that moved the stamp would go undelivered
// until the next tick. So a served view carries `builtFromStamp` — the stamp it
// actually reflects — and the read path echoes THAT. The client keeps polling
// (its next poll still sees a stamp difference) and picks up the fresh overlay
// as soon as the floor expires.
//
// 60s: rivals' fares/frequencies landing up to a minute late is invisible in a
// game whose real cadence is the 30-minute tick, and the player's OWN state is
// unaffected (a tick bumps self-version, and the self-changed path always
// ships the blob). Call sites that must observe their OWN just-committed
// write — gate bids, aircraft trades, the decision POST — pass nothing and
// keep the strict stamp check.
export const RIVAL_VIEW_POLL_MAX_STALE_MS = 60_000;
const viewCache = new Map(); // worldId → { stamp, at, promise }

// One-stop world view builder for API/tick call sites: loads active airlines
// and the alliance graph, returns the per-airline view map.
// ── Rival-ROW cache: the expensive half, reusable by the write paths ─────────
// The view cache above is keyed on the world stamp, which ANY player's action
// moves, and the decision POST insists on a strict match. So in practice the
// API re-ran loadRivalRows on almost every decision. That query detoasts every
// active airline's whole state blob inside Postgres to trim it: 2026-10-18,
// 153 runs in the 13 minutes after a restart, ~950 ms and ~40 MB of buffers
// each. Postgres had been over its commit limit all afternoon on Small compute
// (~2 GB) and was killed at 4:04 PM PT.
//
// The rows are only the OTHER airlines' trimmed blobs. Everything in a view
// that depends on our own write or on an authoritative table is rebuilt fresh
// on every call regardless: the alliance graph, gate market and alliance slot
// pool (WorldGate tables), the float pool, and the per-airline derivation over
// the rows. A caller opting in via `rowsMaxStaleMs` therefore sees rivals'
// blobs up to that old and nothing else stale. Write paths are re-checked
// authoritatively anyway: gate leases in applyGateDecisionTx, production-line
// slots under a world lock, stock trades by the pool compare-and-set.
//
// A view built from cached rows is NEVER put in the view cache (it does not
// reflect the stamp it was asked for), and it reports `builtFromStamp` = the
// stamp its rows were loaded at, or ROWS_STAMP_UNKNOWN, so a caller handing a
// stamp to the client can tell the truth and the client's next poll fetches
// the current overlay.
export const RIVAL_ROWS_MAX_STALE_MS = 60_000;
export const ROWS_STAMP_UNKNOWN = 'cached';
const rowCache = new Map(); // worldId → { at, stamp, promise }

function cachedRivalRows(worldId, maxStaleMs) {
  if (!(maxStaleMs > 0)) return null;
  const hit = rowCache.get(worldId);
  return hit && Date.now() - hit.at < maxStaleMs ? hit : null;
}

function loadAndCacheRivalRows(prisma, worldId, stamp) {
  const now = Date.now();
  // Nothing may be served past RIVAL_ROWS_MAX_STALE_MS, so anything older is
  // dead weight in the API heap (a big world's projected rows run to MBs).
  for (const [id, e] of rowCache) if (now - e.at >= RIVAL_ROWS_MAX_STALE_MS) rowCache.delete(id);
  const promise = loadRivalRows(prisma, worldId);
  const entry = { at: now, stamp, promise };
  rowCache.set(worldId, entry);
  promise.catch(() => { if (rowCache.get(worldId) === entry) rowCache.delete(worldId); });
  return promise;
}

// ── The derivation over the rows, once per loaded row set ────────────────────
// buildRivalViews turns every active airline's trimmed blob into every other
// airline's view of it: a competitor entry and a scored spec per pair, for the
// whole world. It is a pure function of the rows and the alliance graph, and it
// is the expensive part of a rival view — measured 2026-11-10 on live-sized
// worlds: 0.4 s for Lunar Gateway (49 airlines), 1.0–1.2 s for Scarce Assets
// (33 airlines, 13,000 tails), synchronous, in the one API process that serves
// every world.
//
// The decision path reuses the ROWS for up to RIVAL_ROWS_MAX_STALE_MS (above),
// but it re-ran this derivation over those same rows on every decision: the
// view cache is keyed on the world stamp, and the previous decision has always
// just moved it. A player working down a list of routes held the API for a
// second per edit, for everyone.
//
// So the result is remembered against the rows ARRAY itself (a WeakMap: it is
// collected with the rows) and the alliance graph it was built with. A new row
// load is a new array; an alliance change is a different key; nothing else
// enters the derivation.
//
// What comes back is a per-call COPY of each view and of each competitor
// entry, because the callers go on to write on them — the gate market, the
// stock-pool summary, the market-development table, `poolShares` — from tables
// that are read fresh every time. Everything deeper is shared and read-only.
const pricedViews = new WeakMap();   // rows array -> { allianceKey, views }
let pricedViewBuilds = 0;
/** Test seam: how many times the derivation has actually run. */
export function rivalViewDerivations() { return pricedViewBuilds; }

function allianceKeyOf(allianceMap) {
  if (!allianceMap || allianceMap.size === 0) return '';
  return JSON.stringify([...allianceMap.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
}

function pricedViewsFor(rows, allianceMap, knobs = null) {
  const allianceKey = allianceKeyOf(allianceMap);
  let hit = Array.isArray(rows) ? pricedViews.get(rows) : null;
  if (!hit || hit.allianceKey !== allianceKey) {
    pricedViewBuilds++;
    // A new row load: only the airlines written since the last one are derived.
    // (`knobs` null: the caller's rows are not the trimmed rival rows — the
    // tick hands in whole airlines it is about to rewrite — so nothing is
    // kept or reused for them.)
    const worldId = rows?.[0]?.worldId ?? null;
    const memo = worldId && knobs != null ? rivalViewMemo(worldId, knobs) : null;
    hit = { allianceKey, views: buildRivalViews(rows, allianceMap, memo) };
    if (Array.isArray(rows)) pricedViews.set(rows, hit);
  }
  const competitorCopies = new Map();
  const out = new Map();
  for (const [id, view] of hit.views) {
    out.set(id, {
      ...view,
      competitors: view.competitors.map((c) => {
        let copy = competitorCopies.get(c);
        if (!copy) { copy = { ...c }; competitorCopies.set(c, copy); }
        return copy;
      }),
    });
  }
  return out;
}

export async function buildWorldRivalViews(prisma, worldId, { airlines = null, stamp = null, world = null, maxStaleMs = 0, rowsMaxStaleMs = 0, forAirlineId = null } = {}) {
  // The world row, read at most once per build (when the caller didn't pass it).
  let worldRead = null;
  const worldRow = () => (worldRead ??= world
    ? Promise.resolve(world)
    : prisma.world.findUnique({ where: { id: worldId } }));

  // Attach per-airline gate-market views on scarcity worlds (one extra world
  // read when the caller didn't pass the row; non-scarcity worlds skip the
  // gate tables entirely).
  const attachGates = async (rows, allianceMap, views) => {
    const w = await worldRow();
    if (!isGateScarcity(w)) return views;
    const gateViews = await buildGateMarketViews(prisma, worldId, { airlines: rows, allianceMap, world: w });
    for (const [id, view] of views) view.gateMarket = gateViews.get(id) ?? null;
    return views;
  };

  // Float pool visibility: every competitor entry carries `poolShares` (how many
  // of its shares the pool can still sell to a buyer) and each view carries a
  // `stockPool` summary. Without this the CLIENT had no idea what was buyable —
  // the trade ticket happily submitted orders for shares other investors already
  // held, which came back as a confusing 409 and a reverted purchase. Competitor
  // objects are shared across views, so one pass over the map covers everyone.
  // No pool row yet (no trade ever happened) → poolShares falls back to the free
  // float, which is exactly what the settle path assumes too.
  const attachStockPool = async (views) => {
    const market = await prisma.worldMarket.findUnique({ where: { worldId } }).catch(() => null);
    const summary = poolSummary(market);
    const seen = new Set();
    // Each airline's OWN inventory in the pool, keyed by DB id — what a buyback
    // can retire. Read off the competitor entries other views carry (they hold
    // the share count and founder block the free-float fallback needs), so the
    // Stocks card can cap a buyback BEFORE the click instead of reverting it.
    const selfShares = new Map();
    for (const view of views.values()) {
      for (const c of view.competitors) {
        if (!c || seen.has(c.id)) continue;
        seen.add(c.id);
        c.poolShares = poolSharesFor(market, c.id, c);
        selfShares.set(poolKeyOf(c.id), c.poolShares);
      }
    }
    for (const [id, view] of views) {
      const own = selfShares.get(poolKeyOf(id));
      view.stockPool = summary && Number.isFinite(own) ? { ...summary, selfShares: own } : summary;
    }
    return views;
  };

  // Market development worlds: the world's D table, one shared object in every
  // view (rivalOverlay injects it; stripRivals keeps it out of the blobs). No
  // row yet = a world that has not ticked, every pair at the floor. It changes
  // only at the tick, which bumps every airline's version, so the stamp-keyed
  // cache above never serves last week's table past the first rebuild.
  const attachMarketDev = async (views) => {
    const w = await worldRow();
    if (w?.tickConfig?.marketDev !== true) return views;
    const row = typeof prisma.worldMarketDev?.findUnique === 'function'
      ? await prisma.worldMarketDev.findUnique({ where: { worldId } }).catch(() => null)
      : null;
    const marketDev = { v: MARKET_DEV_VERSION, pairs: row?.pairs ?? {} };
    for (const view of views.values()) view.marketDev = marketDev;
    return views;
  };

  // ── World fare index, set from the rows we are about to price ───────────────
  // buildRivalViews() prices rival fares via referencePrice() and calcPositioning(),
  // both of which read the module-scoped fare index the engine reducer normally
  // sets. This function runs BEFORE the reducer on every decision request, so
  // without this a rival view would be priced with whatever index the PREVIOUS
  // request left behind — a restricted world read on the classic ladder, or vice
  // versa, feeding a 15%-wrong price ratio into the contested-route demand split.
  // Set immediately before pricing, from the rows themselves: every airline in a
  // world shares the index, and on the cache-miss path the rows do not exist until
  // after the findMany below.
  const priced = (rows, allianceMap, { keep = true } = {}) => {
    // Era worlds: the fare ladder is derived from the calendar, exactly as the
    // reducer entry derives it — a stored fareIndex alone would go stale as the
    // era yield curve declines (ERA_MODE_PLAN.md §3.3).
    const _st = rows?.[0]?.state;
    const _eraFi = eraFareIndex(calendarYearFrac(_st));
    const _fi = _eraFi != null ? _eraFi * (_st?.fareIndex ?? 1) : (_st?.fareIndex ?? 1);
    setFareIndex(_fi);
    setEraStartYear(_st?.startYear ?? null);
    setNwrYieldChoke(_st?.newWorldRestrictions === true);
    setDemandModel(_st?.demandModel);   // one world, one demand model
    setFuelStationsEnabled(fuelStationsOn(_st));
    // Everything set here shapes the derivation, so it is part of what a kept
    // result was derived under (rivalViewMemo starts over when it changes).
    const knobs = JSON.stringify([_fi, _st?.startYear ?? null, _st?.newWorldRestrictions === true, _st?.demandModel ?? null, fuelStationsOn(_st)]);
    setFuelStationDiscounts(null);   // rival views carry no airline's farms
    setPlayerTurnTimes(null);        // …nor any airline's turn times (models/turnTimes.js)
    setSeasonalFares(null);          // …nor any airline's seasonal fares (models/seasonalFares.js)
    // The knobs above are set on every call (the request that follows may read
    // them before its reducer does). The derivation itself is remembered for
    // as long as these exact rows are — see pricedViewsFor.
    return pricedViewsFor(rows, allianceMap, keep ? knobs : null);
  };

  if (airlines) {
    const allianceMap = await loadAllianceMap(prisma, worldId);
    return attachMarketDev(await attachStockPool(await attachGates(airlines, allianceMap, priced(airlines, allianceMap, { keep: false }))));
  }
  const hit = viewCache.get(worldId);
  if (hit && stamp != null) {
    const age = Date.now() - hit.at;
    // Nothing moved: serve until the TTL fallback expires.
    if (hit.stamp === stamp && age < RIVAL_VIEW_CACHE_TTL_MS) return hit.promise;
    // Something moved, but this caller tolerates staleness and will echo the
    // served view's own stamp. Never fires with the default maxStaleMs of 0.
    if (age < maxStaleMs) return hit.promise;
  }
  // Opt-in reuse of recently loaded rows (see RIVAL_ROWS_MAX_STALE_MS). Skipped
  // when the caller's own airline is not in them — a player who joined after
  // the load would otherwise be handed an empty rival view.
  const cachedRows = cachedRivalRows(worldId, rowsMaxStaleMs);
  if (cachedRows) {
    const rows = await cachedRows.promise;
    if (forAirlineId == null || rows.some((r) => r.id === forAirlineId)) {
      const allianceMap = await loadAllianceMap(prisma, worldId);
      const views = await attachMarketDev(await attachStockPool(await attachGates(rows, allianceMap, priced(rows, allianceMap))));
      const rowsStamp = cachedRows.stamp ?? ROWS_STAMP_UNKNOWN;
      Object.defineProperty(views, 'builtFromStamp', { value: rowsStamp, configurable: true });
      Object.defineProperty(views, 'fromCachedRows', { value: true, configurable: true });
      return views;
    }
  }
  const promise = (async () => {
    const rows = await loadAndCacheRivalRows(prisma, worldId, stamp);
    const allianceMap = await loadAllianceMap(prisma, worldId);
    const views = await attachMarketDev(await attachStockPool(await attachGates(rows, allianceMap, priced(rows, allianceMap))));
    // Which world stamp this view actually reflects. Non-enumerable so it can
    // never leak into iteration or a JSON payload — it exists purely so a caller
    // serving a stale view can tell the client the truth about what it holds.
    Object.defineProperty(views, 'builtFromStamp', { value: stamp, configurable: true });
    return views;
  })();
  viewCache.set(worldId, { stamp, at: Date.now(), promise });
  promise.catch(() => viewCache.delete(worldId)); // never cache a failed read
  return promise;
}
