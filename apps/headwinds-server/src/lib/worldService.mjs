// World service: create a world, join a world. One code path for world creation
// (the admin-only POST /worlds — the auto-spawner is gone). All gameplay
// state is produced by the SHARED engine — never reinvented here.
import { gameReducer, freshState } from '@tailwinds/engine/reducer';
import { NWR_FARE_INDEX, isDemandModel, DEMAND_MODEL_LATEST } from '@tailwinds/engine/utils/market.js';
import { eraJoinCapital } from '@tailwinds/engine/data/era.js';
import { seedCrewFor, DEFAULT_LABOR_STATE } from '@tailwinds/engine/data/labor.js';
import { getAircraftType } from '@tailwinds/engine/data/aircraft.js';
import { capacityScale, normalizeLineRates } from '@tailwinds/engine/data/productionLines.js';
import {
  validateWorldConfig, deriveWorldEndsAt, genJoinCode, weeksBetween, MIN_TIMED_WEEKS, WEEKS_PER_YEAR, genWorldSeed, genWorldName,
  DEFAULT_STARTING_CAPITAL, DEFAULT_DEMAND_MULT, DEFAULT_WORLD_STAGE, rivalItinerariesOf,
  MAX_SUPPORTER_WORLD_MEMBERSHIPS, validatePassword, joinCodeMatches,
  FUEL_OPS_VERSION, fuelOpsVOf, normalizeEventInput, eventRulesOfWorld,
} from './worldConfig.mjs';
import { isSupporterWorld, mayUseSupporterWorld } from './access.mjs';
import { eventHubDenial } from '@tailwinds/engine/data/eventRules.js';
import { rebaseStateCalendar } from './calendar.mjs';
import { splitLogo } from './logoColumn.mjs';
import { liveStatColumns, weeksFlownOf } from './liveStats.mjs';
import { seedWorldMarket } from './marketService.mjs';
import { aiPresetOf, AI_ACCOUNT_WHERE, AI_PRESET_VERSION } from './aiAirlines.mjs';
import { worldEconomyAt } from './worldEconomy.mjs';

function httpError(statusCode, message) {
  const e = new Error(message);
  e.statusCode = statusCode;
  return e;
}

// ── Supporter worlds: the membership cap ─────────────────────────────────────
// How many LIVE supporter worlds this account is in — owner or member, each
// world counted once. One indexed count; no blobs. ENDED/ARCHIVED worlds and
// operator-created private worlds are outside the rule.
export async function supporterWorldMemberships(prisma, accountId) {
  if (!accountId) return 0;
  return prisma.world.count({
    where: {
      ownerAccountId: { not: null },
      status: { in: ['LOBBY', 'RUNNING'] },
      OR: [
        { ownerAccountId: accountId },
        { airlines: { some: { accountId } } },
      ],
    },
  });
}

// Pure: would taking one more supporter-world slot break the cap?
export function supporterSlotProblem(memberships, max = MAX_SUPPORTER_WORLD_MEMBERSHIPS) {
  if (memberships < max) return null;
  return `You can be in at most ${max} supporter worlds at a time — leave one, or wait for one to end.`;
}

// Create a world row — parked in LOBBY at Year 1, Week 1. The clock does NOT
// start at creation: startedAt/endsAt stay null and the tick scheduler skips
// non-RUNNING worlds, so a world waits (at year 1) however long it takes for
// its first player. The first join starts the clock (see joinWorld) — every
// fresh world is therefore joined at Y1W1, never mid-season.
export async function createWorld(prisma, {
  name,
  lengthYears,
  weeksPerDay,
  visibility = 'PUBLIC',
  maxPlayers = 50,
  startingCapital,
  demandMultiplier,
  scheduledStartAt,
  gateScarcity,
  newWorldRestrictions,
  crewPipeline,
  productionLines,
  // Travel partnerships (PARTNERSHIPS_PLAN.md): ON for new worlds unless the
  // creator passes false.
  partnerships,
  // Demand model (engine utils/market.js): the latest (3) for new worlds unless
  // the creator passes 1 (classic) or 2.
  demandModel,
  // Market development (engine models/marketDev.js): ON for new worlds unless
  // the creator passes false.
  marketDev,
  // Loyalty pools (engine models/loyaltyPools.js): ON for new worlds unless the
  // creator passes false.
  loyaltyPools,
  // Hub banks (engine models/schedule.js): ON for new worlds unless the
  // creator passes false.
  hubBanks,
  // Peak hours (engine models/peakHours.js): ON for new worlds unless the
  // creator passes false.
  peakHours,
  // Custom catering (engine data/cateringPlans.js): ON for new worlds unless
  // the creator passes false.
  customCatering,
  // { classes: { 'Wide Body': 3 }, lines: { a380: 1 } } — frames a week the
  // creator typed; blanks keep the default (engine data/productionLines.js).
  productionLineRates,
  aiAirlines,
  stage,
  startYear,
  // ── Supporter world ──────────────────────────────────────────────────────
  // `ownerAccountId` set = a ♥ SUPPORTER created this for their group. The
  // route decides WHO may pass it (routes/worlds.mjs: an admin never does,
  // a supporter always does); this function enforces what it means: the
  // world is PRIVATE whatever `visibility` said, and the owner's `password`
  // is the join code. An admin may also pass `password` on an ordinary world
  // to pick the code instead of taking a generated one.
  ownerAccountId = null,
  password,
  // ── Event world (admin only — the route never passes it for a supporter) ─
  // `true` or `{ name }`: a competition whose top three bank a trophy. See
  // eventOf in worldConfig.mjs. Refused on a supporter world here too, so a
  // future caller cannot hand out trophies from a privately-run world.
  event,
  // Timed event: the instant the world ends (ISO). Needs `scheduledStartAt`;
  // replaces lengthYears — the weeks that fit between the two at this pace
  // become tickConfig.totalWeeks (worldConfig worldTotalWeeks).
  endAt,
} = {}) {
  if (ownerAccountId) visibility = 'PRIVATE';
  // Generated up front so the event's double-profit draw is seeded from it.
  const worldSeed = genWorldSeed();
  const eventConfig = normalizeEventInput(event, { seed: worldSeed });
  if (eventConfig && ownerAccountId) throw httpError(403, 'Only an admin can run an event world');
  // AI airlines (claude/background-competitors-plan.md): admin worlds only
  // while the feature is on trial — every AI airline is server work each week.
  if (aiAirlines != null && aiAirlines !== 'off' && ownerAccountId) throw httpError(403, 'Only an admin can add AI airlines to a world');
  let timed = null;
  if (endAt != null) {
    if (!eventConfig) throw httpError(400, 'Only an event world can end at a set time');
    if (!scheduledStartAt) throw httpError(400, 'An event that ends at a set time needs a start time too');
    const end = new Date(endAt);
    if (Number.isNaN(end.getTime())) throw httpError(400, 'endAt must be a valid date/time');
    const weeks = weeksBetween(scheduledStartAt, end, weeksPerDay);
    if (!(weeks >= MIN_TIMED_WEEKS)) {
      throw httpError(400, `The event must run at least ${MIN_TIMED_WEEKS} game-weeks — move the end later or speed up the pace`);
    }
    timed = { endAt: end.toISOString(), totalWeeks: weeks };
    lengthYears = Math.ceil(weeks / WEEKS_PER_YEAR);
  }
  validateWorldConfig({ lengthYears, weeksPerDay, visibility, maxPlayers, startingCapital, demandMultiplier, scheduledStartAt, gateScarcity, newWorldRestrictions, crewPipeline, productionLines, productionLineRates, partnerships, demandModel, marketDev, loyaltyPools, hubBanks, peakHours, customCatering, aiAirlines, stage, startYear, event: eventConfig });
  const chosenPassword = (ownerAccountId || password != null) ? validatePassword(password) : null;
  if (ownerAccountId) {
    const problem = supporterSlotProblem(await supporterWorldMemberships(prisma, ownerAccountId));
    if (problem) throw httpError(409, problem);
  }

  // Admin-tunable per-world knobs ride in tickConfig (JSON) — no schema change.
  // Read back at join (starting capital) and every tick (demand multiplier, via
  // the airline's baked-in state.worldDemandMult).
  const tickConfig = {
    startingCapital: startingCapital ?? DEFAULT_STARTING_CAPITAL,
    demandMultiplier: demandMultiplier ?? DEFAULT_DEMAND_MULT,
    // Optional gate scarcity: finite airport gate capacity, ownership caps,
    // yearly auctions, use-it-or-lose-it, and the player gate market. Fixed at
    // creation — flipping it mid-world would strand everyone's holdings.
    ...(gateScarcity === true ? { gateScarcity: true } : {}),
    // New World Restrictions: lessors carry single-deck, previous-generation
    // aircraft only, and the lease order book is capped at max(5, 25%) of the
    // fleet in service. Fixed at creation — turning it on mid-world would
    // strand order books already placed.
    //
    // ON BY DEFAULT for every new world (A12). The classic model is what let a
    // mid-table airline lease 196 A380s in two clicks; NWR is the balanced rule
    // set and is now the baseline. Pass `newWorldRestrictions: false` explicitly
    // to create a classic world — omitting the field no longer means "off".
    // Worlds created before this flip keep whatever their stored tickConfig
    // says (the join path reads the persisted row), so nothing retro-changes.
    ...(newWorldRestrictions !== false ? { newWorldRestrictions: true } : {}),
    // Optional crew pipeline (A7): crew become a resource with a hiring lead
    // time, and understaffing degrades the operation. Opt-IN and independent of
    // newWorldRestrictions — omitting it leaves the world on the classic model
    // where crew is instantaneous. Fixed at creation like the other rule flags.
    ...(crewPipeline === true ? { crewPipeline: true } : {}),
    // Production lines (claude/aircraft-production-lines.md): one shared factory
    // line per family, one delivery slot per airline per line per week, early
    // slots at a premium, launch customers in era worlds. ON for every world
    // created from now on unless the creator unticks it; worlds without the
    // key keep the classic private delivery queues forever. Fixed at creation —
    // flipping it mid-world would re-time every order book already placed.
    // The line-rate scale is fixed HERE, from the player cap at creation, so
    // every airline in the world — early joiner or late — sees the same line.
    ...(productionLines !== false ? { productionLines: true, productionLineScale: capacityScale(maxPlayers) } : {}),
    // Per-world production rates, when the creator set any. Fixed at creation
    // like the scale: re-rating a live line would re-time order books.
    ...(productionLines !== false && normalizeLineRates(productionLineRates)
      ? { productionLineRates: normalizeLineRates(productionLineRates) } : {}),
    // Travel partnerships (cruise lines, tour operators, hotels, ride share —
    // engine data/travelPartners.js). New worlds only (Dave, 2026-10-29): ON
    // for every world created from now on unless the creator unticks it;
    // worlds without the key never get the feature. Fixed at creation.
    ...(partnerships !== false ? { partnerships: true } : {}),
    // Demand model (engine utils/market.js): passenger demand recalibrated
    // against real traffic — v2 (2026-10-29) the US and Australia, v3
    // (2026-10-30) Europe, the UK, Brazil, Mexico, India, Japan and every
    // international route touching the US or Australia. New worlds get the
    // latest unless the creator passes demandModel 1 (classic) or names an
    // older version; a world keeps its model for life. Fixed at creation —
    // every airline in a world fights over the same demand pools, so all of
    // them must price them the same way.
    ...(demandModel !== 1 ? { demandModel: isDemandModel(demandModel) ? demandModel : DEMAND_MODEL_LATEST } : {}),
    // Market development (Dave, 2026-10-30): a city pair's market grows with
    // the service every airline gives it and fades when that service leaves.
    // New worlds only: ON unless the creator unticks it; worlds without the key
    // keep fixed markets for life. No AI airlines to pre-warm from, so a new
    // world opens with every pair at the 70% floor and players build them.
    ...(marketDev !== false ? { marketDev: true } : {}),
    // Loyalty pools (Dave, 2026-10-30): frequent flyers in every city join the
    // best program there, and loyalty only moves passengers between airlines.
    // New worlds only: ON unless the creator unticks it; older worlds keep the
    // budget-and-tier program for life.
    ...(loyaltyPools !== false ? { loyaltyPools: true } : {}),
    // Hub banks (Dave, 2026-11-05): designated hubs run on waves and the tick
    // counts connections from the real timetable instead of assuming every
    // flight connects in 1.5 h. New worlds only: ON unless the creator unticks
    // it; older worlds keep the schedule cosmetic for life.
    ...(hubBanks !== false ? { hubBanks: true } : {}),
    // Peak hours (Dave, 2026-11-16): every flight is scored by when it leaves
    // and lands, against the automatic timetable, every landing at mega and
    // major airports is priced by its hour, and an airline may hold an
    // aircraft at a route's far end (parking by the hour). New worlds only:
    // ON unless the creator unticks it; older worlds keep the clock out.
    ...(peakHours !== false ? { peakHours: true } : {}),
    // Custom catering (Dave, 2026-11-11): airlines build their own service
    // plans from an item menu instead of picking one of five fixed levels.
    // New worlds only: ON unless the creator unticks it; older worlds keep
    // the classic levels for life.
    ...(customCatering !== false ? { customCatering: true } : {}),
    // Rival one-stop itineraries (HUB_CONNECTIVITY_PLAN.md Phase 1b): rivals
    // sell connections over their hubs in every passenger market. Part of the
    // game, not a setup option (Dave, 2026-10-17): every world created from
    // now on stores it ON, whatever the request body says. Existing worlds are
    // untouched — keyless ones predate the feature and resolve via
    // rivalItinerariesOf (alphas on, betas off); the admin route can still
    // switch a running world.
    rivalItineraries: true,
    // Connection seats (Dave, 2026-11-11): connections are seated as whole
    // itineraries, best fares first, and a full flight gives a local seat to a
    // connection worth more, up to the share the hub's tier holds (engine
    // network.js seatItineraries). Part of the game like rival itineraries,
    // not a setup option: every world created from now on stores it ON.
    // Worlds without the key keep nonstop-first seating for life.
    connectionSeats: true,
    // Station fuel pricing + tankering for every world created from now on
    // (FUEL_OPERATIONS_PLAN.md §7.4). Worlds without the key stay world-flat.
    fuelOpsV: FUEL_OPS_VERSION,
    // Era world (ERA_MODE_PLAN.md): week 1 of year 1 is January of this real
    // calendar year. Drives aircraft availability, the era demand/fare curves
    // and the historical fuel walk. Fixed at creation — the whole design keys
    // off "week 1 = startYear". Absent = classic world, all era code inert.
    ...(Number.isInteger(startYear) ? { startYear } : {}),
    // Cosmetic maturity label (alpha | beta | live) — see WORLD_STAGES. Only
    // written when it differs from the default, and affects no rules, so
    // POST /worlds/:id/stage can move it on a world that's already running.
    ...(stage && stage !== DEFAULT_WORLD_STAGE ? { stage } : {}),
    // Optional preset start instant (ISO). Present → the worker starts this world
    // at that time and joining does NOT start the clock (see joinWorld + tickService).
    ...(scheduledStartAt ? { scheduledStartAt: new Date(scheduledStartAt).toISOString() } : {}),
    // AI airlines (lib/aiAirlines.mjs): airlines run by the engine's bot, founded
    // when the world starts. Fixed at creation; the key is only written when
    // the creator asked for them, so every other world stays keyless.
    // aiPresetV says which version of the setting it was made with, so a later
    // change to a preset never changes a world already running (lib/aiAirlines.mjs).
    ...(aiAirlines != null && aiAirlines !== 'off' ? { aiAirlines, aiPresetV: AI_PRESET_VERSION } : {}),
    // Event world (see eventOf in worldConfig.mjs).
    ...(eventConfig ? { event: eventConfig } : {}),
    ...(timed ?? {}),
  };

  return prisma.world.create({
    data: {
      name: name?.trim() || genWorldName(),
      status: 'LOBBY',
      visibility,
      lengthYears,
      weeksPerDay,
      currentWeek: 1,
      currentYear: 1,
      maxPlayers,
      tickConfig,
      joinCode: visibility === 'PRIVATE' ? (chosenPassword ?? genJoinCode()) : null,
      ownerAccountId: ownerAccountId ?? null,
      worldSeed,
      startedAt: null,
      endsAt: null,
    },
  });
}

// "OG", "DEV" and "SUPPORTER" are reserved markers — account-level badges the
// game renders itself (gold "✈ OG" veteran chip; teal "🛠 DEV" operator chip;
// Ko-fi-blue "♥ SUPPORTER" chip). Nobody gets to fake them in plain text, so
// airline names may not contain bracketed look-alikes: [OG], (og), {0G},
// [ O.G ], [DEV], (d3v), <dev>, [SUP], (supporter), {S.U.P}, etc. Applies to
// EVERYONE (real OGs/devs/supporters get the rendered chip; it never lives in a
// name). The constant keeps its original name because it is imported in four
// places and in the test suite — it has covered more than OG since DEV landed.
export const OG_NAME_PATTERN = /[[({<][\s._\-]*(?:[O0][\s._\-]*G|A[\s._\-]*[I1]|D[\s._\-]*[E3][\s._\-]*V|S[\s._\-]*U[\s._\-]*P(?:[\s._\-]*P[\s._\-]*[O0][\s._\-]*R[\s._\-]*T[\s._\-]*[E3][\s._\-]*R)?)[\s._\-]*[\])}>]/i;

// ── Seeding an opening position ──────────────────────────────────────────────
// The exact solo-game opening, rebased onto a live world's calendar and economy.
//
// Extracted from joinWorld because a RESTART needs byte-identical seeding: a
// re-founded airline must land on the same fuel index, the same 52-week price
// history, the same demand multiplier and the same fare ladder as the rivals it
// is about to compete with. Duplicating any part of this would silently hand
// (or deny) an advantage — the fuel backfill alone was worth a free hedge at
// 1.0x, see the "One world, one economy" note below.
//
// PURE: no database access, no reads of world.status, no assumption about
// whether the airline row exists yet. Everything it needs is on `world`.
//
// `fareIndexOverride` exists for the restart path only. The index is seeded from
// tickConfig at join, but a live world's real ladder is read back off an
// existing airline's blob (humanRivals.mjs setFareIndex). If a world was ever
// retuned, re-seeding from tickConfig would give the re-founded airline a
// different ladder from everyone else, so restart carries the old blob's value
// forward instead.
export function seedAirlineState(world, { airlineName, hub, fareIndexOverride } = {}) {
  // Per-world admin knobs (default when the world predates them / tickConfig empty).
  const tc = world.tickConfig ?? {};
  // Era worlds: the admin knob is the LITERAL founding amount ($4M typed = $4M
  // in 1950). A mid-era joiner is scaled from it by how far the era's capital
  // scale has moved since the world opened (see eraJoinCapital).
  const startingCapital = eraJoinCapital(tc.startingCapital ?? DEFAULT_STARTING_CAPITAL,
    Number.isInteger(tc.startYear) ? tc.startYear : null,
    Number.isInteger(tc.startYear) ? tc.startYear + (world.currentYear ?? 1) - 1 : null);
  const demandMultiplier = tc.demandMultiplier ?? DEFAULT_DEMAND_MULT;

  // Seed the airline from the SHARED engine — identical to the solo opening,
  // EXCEPT: no AI competitors. In Headwinds your rivals are the other humans;
  // the tick injects them fresh every week (see humanRivals.mjs).
  const seeded = gameReducer(freshState(), {
    type: 'START_GAME',
    airlineName: airlineName?.trim() || 'New Airline',
    hub,
    // Multiplayer starter board: 10 objectives with cash bonuses (see
    // MULTIPLAYER_OBJECTIVE_TEMPLATES in the engine's data/objectives.js).
    enableObjectives: true,
    objectiveSet: 'multiplayer',
  });

  // Scale the seeded opening balances to this world's starting capital. The engine
  // seeds cash=STARTING_CASH with marketCap/sharePrice at fixed multiples of it, so scaling
  // marketCap/sharePrice by the same factor keeps them internally consistent.
  const capitalScale = seeded.cash > 0 ? startingCapital / seeded.cash : 1;
  // START_GAME stamps the solo fuel-ops version; in a world the WORLD decides
  // (tickConfig.fuelOpsV, below), so the seeded key is dropped first — a
  // classic world's airline must carry no key at all.
  const { fuelOpsV: _seededFuelOpsV, ...seededForWorld } = seeded;
  const state = {
    ...seededForWorld,
    cash: startingCapital,
    paidInCapital: startingCapital,
    marketCap: (seeded.marketCap ?? 0) * capitalScale,
    sharePrice: (seeded.sharePrice ?? 0) * capitalScale,
    multiplayer: true,
    competitors: [],
    humanRivals: {},
    encroachments: {},
    // World-level demand multiplier, baked in at join (fixed at creation).
    worldDemandMult: demandMultiplier,
    // Gate scarcity flag, baked in at join — the engine's capacity/cap/lockout
    // checks and use-it-or-lose-it only run when this is true.
    ...(tc.gateScarcity === true ? { gateScarcityWorld: true } : {}),
    // New World Restrictions flag, baked in at join — the engine's lease
    // eligibility and order-book checks only run when this is true.
    // Founding week: the airline's OWN age clock, set to the world's current week
    // at join. Drives the labour seniority scale — a player joining a year-17
    // world founded their airline today and must start on starting wages.
    foundedAbsWeek: (world.currentYear - 1) * 52 + world.currentWeek,
    // Era world: bake the epoch into the blob like every other rule flag, so
    // the engine (display, aircraft gate, era curves) reads it from state.
    ...(Number.isInteger(tc.startYear) ? { startYear: tc.startYear } : {}),
    // Fuel-ops version, baked at join like the other rule flags (and refreshed
    // live by the tick, so an admin flip reaches airlines that joined earlier).
    ...(fuelOpsVOf(tc) >= 2 ? { fuelOpsV: fuelOpsVOf(tc) } : {}),
    ...(tc.newWorldRestrictions === true ? {
      newWorldRestrictions: true,
      // Trims the whole reference-fare ladder (passenger + cargo). Same demand,
      // lower prices — the fare-to-cost ratio is where the margin gap lives.
      // SEEDED AT JOIN: retuning a live world needs tools/rebase-world-fare-index.mjs.
      fareIndex: tc.fareIndex ?? NWR_FARE_INDEX,
    } : {}),
    // Crew pipeline flag, baked in at join. Crew are SEEDED to the starting
    // fleet, so a joining airline is never born understaffed — it only goes
    // short once it grows faster than it hires.
    ...(tc.crewPipeline === true ? {
      crewPipeline: true,
      // "Keep me fully staffed" (engine labor.js autoStaffPlan) starts ON for an
      // airline that joins from now on. Airlines already in a world keep hiring
      // by hand until their owner switches it on.
      crewAutoStaff: true,
      labor: seedCrewFor(seeded.labor ?? DEFAULT_LABOR_STATE, seeded.fleet ?? [], (a) => getAircraftType(a.typeId)),
    } : {}),
    // Production lines, baked at join like the other rule flags. The line rate
    // scales with the world's player cap (capacityScale), fixed at join.
    // Travel partnerships, baked at join like the other rule flags.
    ...(tc.partnerships === true ? { partnershipsWorld: true } : {}),
    // Demand model, baked at join like the other rule flags (engine reads
    // state.demandModel at the reducer entry and in weeklyTick).
    ...(isDemandModel(tc.demandModel) ? { demandModel: tc.demandModel } : {}),
    // Market development, baked at join like the other rule flags. The table
    // itself is the world's (WorldMarketDev), injected by the rival overlay.
    ...(tc.marketDev === true ? { marketDevWorld: true } : {}),
    // Loyalty pools, baked at join like the other rule flags.
    ...(tc.loyaltyPools === true ? { loyaltyPoolsWorld: true } : {}),
    // Hub banks, baked at join like the other rule flags.
    ...(tc.hubBanks === true ? { hubBanksWorld: true } : {}),
    // Peak hours, baked at join like the other rule flags.
    ...(tc.peakHours === true ? { peakHours: true } : {}),
    // Custom catering, baked at join like the other rule flags.
    ...(tc.customCatering === true ? { cateringPlansWorld: true } : {}),
    // Connection seats, baked at join like the other rule flags.
    ...(tc.connectionSeats === true ? { connectionSeatsWorld: true } : {}),
    ...(tc.productionLines === true ? {
      productionLinesWorld: true,
      productionLineScale: tc.productionLineScale ?? capacityScale(world.maxPlayers),
      ...(tc.productionLineRates ? { productionLineRates: tc.productionLineRates } : {}),
    } : {}),
    // Programme slips (engine data/preorders.js): the world's revealed table,
    // so a joiner's preorders agree with its rivals' before its first tick.
    ...(Number.isInteger(tc.startYear) && tc.programmeDelays && typeof tc.programmeDelays === 'object'
      ? { programmeDelays: tc.programmeDelays } : {}),
    // Rival itineraries: baked at join so the client's projections agree with
    // the tick from the first render; the tick re-stamps it every week anyway.
    rivalItineraries: rivalItinerariesOf(tc),
    // Event worlds: the weird rules (engine data/eventRules.js), stamped like
    // every other rule flag and re-stamped by the tick and every decision.
    // "No hubs" also takes the founding airport's hub status away — it stays
    // the airline's base, but nothing connects over it.
    ...(eventRulesOfWorld(tc) ? {
      eventRules: eventRulesOfWorld(tc),
      ...(eventRulesOfWorld(tc).hubs?.mode === 'none' ? { hubs: {} } : {}),
    } : {}),
  };

  // ── One world, one calendar ─────────────────────────────────────────────────
  // Everyone in a world shares a date. A fresh blob is seeded at Year 1 Week 1
  // (the solo opening), so a player joining a world already at Y3W12 would
  // otherwise run their own private calendar for the rest of the season — the
  // top bar would read a different date to their rivals', and because the engine
  // derives seasonality from state.week, they would literally be flying a
  // different season in the same market. Rebase the seeded blob onto the world
  // clock instead: a late joiner starts in the world's here-and-now.
  //
  // rebaseStateCalendar also shifts anything scheduled in absolute weeks, which
  // costs nothing on a fresh blob (no orders, no hedges, no history yet) but
  // keeps this identical to the backfill path in tools/rebase-airline-calendars.mjs.
  const { state: rebasedState } = rebaseStateCalendar(state, {
    year: world.currentYear,
    week: world.currentWeek,
  });

  // ── One world, one economy ──────────────────────────────────────────────────
  // The fuel/market walks are world-level and deterministic (replayed from
  // worldSeed on every tick) but STORED per-airline, and a fresh blob is seeded
  // at fuel index 1.0 with no history. Without this backfill a late joiner saw
  // a fuel index of 1.000× and an empty price chart until their first tick —
  // and could lock hedges at 1.0× regardless of where world fuel actually was
  // (BUY_HEDGE prices off state.fuelPrice.index). Replay the walk up to the
  // world's current week so the joiner starts on exactly the economy their
  // rivals' blobs carry: same index, same 52-week history, same sentiment.
  const joinLinearWeek = (world.currentYear - 1) * 52 + world.currentWeek;
  const economy = worldEconomyAt(world.worldSeed ?? world.id, joinLinearWeek, { startYear: Number.isInteger(tc.startYear) ? tc.startYear : null });
  const worldDatedState = {
    ...rebasedState,
    fuelPrice:   economy.fuelPrice,
    marketIndex: economy.marketIndex,
    // Demand model v4 worlds share one business cycle (engine
    // models/economyCycle.js); a late joiner lands in the same economy.
    ...((Number(tc.demandModel) || 1) >= 4 ? { economyCycle: economy.economyCycle } : {}),
  };

  if (fareIndexOverride != null && worldDatedState.fareIndex != null) {
    worldDatedState.fareIndex = fareIndexOverride;
  }
  return worldDatedState;
}

/** Event worlds: refuse a founding airport the hub rule does not allow (join + restart). */
export function assertFoundingHubAllowed(world, hub) {
  const rules = eventRulesOfWorld(world?.tickConfig);
  const why = rules ? eventHubDenial(rules, String(hub ?? '').toUpperCase(), { founding: true }) : null;
  if (why) throw httpError(400, why);
}

/**
 * Create an airline's row in a world, seeded with the opening position, with
 * its starter hub gate in the world's ledger. Everything about founding an
 * airline that is not about WHO is founding it: joinWorld adds a player's
 * checks (password, badge, seats) and starts the clock; an AI airline
 * (lib/aiAirlines.mjs) is founded through here with none of them. Throws
 * Prisma's P2002 when the account already has an airline in the world.
 */
export async function createAirlineRow(prisma, { world, accountId, airlineName, hub }) {
  // Seed the opening position — see seedAirlineState. Shared verbatim with the
  // restart path so a re-founded airline lands on the same economy as its rivals.
  const worldDatedState = seedAirlineState(world, { airlineName, hub });
  const tc = world.tickConfig ?? {};

  const airline = await prisma.airline.create({
      data: {
        worldId: world.id,
        accountId,
        name: worldDatedState.airlineName,
        hub: worldDatedState.hub ?? hub,
        // splitLogo: the engine's fresh-state template carries customLogo: null —
        // the key never persists inside the blob (lib/logoColumn.mjs); the
        // column's default null is the same "no upload yet".
        state: splitLogo(worldDatedState).state,
        cash: BigInt(Math.round(worldDatedState.cash ?? 0)),
        marketCap: BigInt(Math.round(worldDatedState.marketCap ?? 0)),
        // Linear week index, matching what the tick writes (see tickService's
        // weekIndex) — NOT the week-of-year, which would read as week 1 for a
        // world in its first January of year 5.
        week: (world.currentYear - 1) * 52 + world.currentWeek,
        // Also the LINEAR index, so "joined at week 137 of a 520-week world" is
        // answerable. It used to store the week-of-year, which threw the year
        // away (a join in year 3 recorded as "week 12").
        joinedWeek: (world.currentYear - 1) * 52 + world.currentWeek,
        // Live standings columns, so a newcomer shows in the player list (at
        // $0 a week) before their first tick rather than as a row of dashes.
        ...liveStatColumns(worldDatedState, weeksFlownOf(world)),
        status: 'ACTIVE',
      },
  });

  // Gate scarcity: mirror the starter hub gate (seeded by START_GAME above)
  // into the world's gate ledger. Part of the home-hub guarantee, so it seeds
  // even at a full airport (the overshoot counts toward fullness).
  if (tc.gateScarcity === true) {
    const { seedHubGate } = await import('./gateService.mjs');
    await seedHubGate(prisma, world.id, worldDatedState.hub ?? hub, airline.id);
  }
  return airline;
}

// Join a world: create the caller's Airline, seeded from the shared engine's
// starting position (the exact solo-game opening). Enforces capacity, join codes,
// world lifecycle, and one-airline-per-account-per-world.
export async function joinWorld(prisma, { account, world, airlineName, hub, joinCode }) {
  if (OG_NAME_PATTERN.test(airlineName ?? '')) {
    throw httpError(400, 'OG, DEV, SUPPORTER and AI tags are reserved — the game adds them itself; they cannot go in an airline name.');
  }
  if (world.status === 'ENDED' || world.status === 'ARCHIVED') {
    throw httpError(409, 'This world has ended');
  }
  if (world.visibility === 'PRIVATE' && world.joinCode && !joinCodeMatches(joinCode, world.joinCode)) {
    throw httpError(403, isSupporterWorld(world)
      ? 'Wrong password for this world'
      : 'Invalid join code for this private world');
  }
  // Supporter worlds: every member holds the badge, and nobody is in more than
  // MAX_SUPPORTER_WORLD_MEMBERSHIPS live ones. The owner is already counted
  // (owning is being in), so their own join takes no new slot.
  if (isSupporterWorld(world)) {
    if (!mayUseSupporterWorld(world, account)) {
      throw httpError(403, 'This is a supporter world — only ♥ SUPPORTER accounts can join it. Support the game on Ko-fi to get the badge.');
    }
    if (world.ownerAccountId !== account.id) {
      const problem = supporterSlotProblem(await supporterWorldMemberships(prisma, account.id));
      if (problem) throw httpError(409, problem);
    }
  }

  // Event worlds: regional-only or set-city bases (engine data/eventRules.js).
  assertFoundingHubAllowed(world, hub);

  const existing = await prisma.airline.findUnique({
    where: { worldId_accountId: { worldId: world.id, accountId: account.id } },
  });
  if (existing) throw httpError(409, 'You already have an airline in this world');

  // Only living airlines hold a seat: a world with 25 active carriers and 25
  // bankruptcies is half empty, not full. Re-foundings stay exempt from this
  // check (they resurrect a row that was admitted when it was created), so a
  // full world can briefly exceed maxPlayers if the dead rise — accepted:
  // maxPlayers exists to bound how many airlines FLY, and it still does.
  // AI airlines (lib/aiAirlines.mjs) do not take a player's seat: maxPlayers
  // is how many PEOPLE a world holds. Only a world that has the option asks
  // the second question; every other world asks exactly what it always did.
  const count = aiPresetOf(world)
    ? await prisma.airline.count({ where: { worldId: world.id, status: 'ACTIVE', account: { NOT: AI_ACCOUNT_WHERE } } })
    : await prisma.airline.count({ where: { worldId: world.id, status: 'ACTIVE' } });
  if (count >= world.maxPlayers) throw httpError(409, 'This world is full');

  let airline;
  try {
    airline = await createAirlineRow(prisma, { world, accountId: account.id, airlineName, hub });
  } catch (e) {
    // A same-account double-submit races the (worldId, accountId) unique index —
    // return the clean 409 the pre-check would have, not a raw 500.
    if (e?.code === 'P2002') throw httpError(409, 'You already have an airline in this world');
    throw e;
  }

  // First player starts the clock: LOBBY → RUNNING, startedAt = now. The
  // compare-and-set on status makes a race between two simultaneous first
  // joiners harmless — exactly one sets the clock, both airlines are in.
  // A scheduled world (tickConfig.scheduledStartAt) is NOT started by joining — the
  // worker flips it LOBBY→RUNNING at the preset time. Only classic "starts on first
  // join" worlds start their clock here.
  if (world.status === 'LOBBY' && !world.tickConfig?.scheduledStartAt) {
    const startedAt = new Date();
    await prisma.world.updateMany({
      where: { id: world.id, status: 'LOBBY' },
      data: {
        status: 'RUNNING',
        startedAt,
        endsAt: deriveWorldEndsAt(startedAt, world),
      },
    });
    // Seed the world's float pool — the finite counterparty for share trading —
    // for the world's FULL capacity. This runs on the first join that starts the
    // clock, AFTER the joiner's row exists but before anyone else has joined, so
    // count(ACTIVE) here is 1: a 50-player world was seeding ~1/50th of the
    // intended liquidity and `poolCash`-short refusals then dominated stock and
    // capital actions all season. maxPlayers is the intended counterparty size
    // (scheduled-start worlds already seed lazily at real count in ensureWorldMarket).
    await seedWorldMarket(prisma, world.id, world.maxPlayers);
  }

  return airline;
}
