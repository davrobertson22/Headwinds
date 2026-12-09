/**
 * labor.js — Employee group definitions and morale model.
 *
 * Four groups each have a pay multiplier (controlled by the player) and a
 * morale score (computed each week as a lagged response to pay vs. market).
 *
 * Pay effects:
 *   pilots         → main driver of onTimeRate in qualityScore (affects demand)
 *   cabinCrew      → customerRating in qualityScore + minor onTimeRate share
 *   groundStaff    → onTimeRate share (turnarounds) + small quality-score bonus/penalty
 *   maintenanceTeam → maintenance cost multiplier
 *
 * On-time rate is a weighted morale blend (pilots 50%, ground staff 30%,
 * cabin crew 20%) minus a schedule-pressure penalty when the fleet is flown
 * close to the weekly block-hour cap (see utilizationOnTimePenalty).
 *
 * Maintenance budget (separate slider) controls:
 *   → direct maintenance cost scaling
 *   → aircraft aging rate (low budget → faster aging → higher future maint costs)
 */

// scaleBySeats lives in overhead.js next to the median-seat calibration that
// justifies its anchor points. Both modules are dependency-free leaves and
// overhead.js does not import this file, so this direction adds no cycle.
import { scaleBySeats } from './overhead.js';
// talentMarket.js is a dependency-free leaf, so this adds no cycle either.
import { weeklyIntakeUnits, weeksToRecruit } from '../models/talentMarket.js';

export const LABOR_GROUPS = [
  {
    id:   'pilots',
    name: 'Pilots',
    emoji: '🧑‍✈️',
    // NOTE: flight duty pay (hourly pay while flying) is charged separately as crewCostPerKm.
    // This group covers FIXED overhead: base salary guarantees, sim training, type ratings,
    // standby pay, scheduling staff, chief pilots office.
    description: 'Fixed pilot overhead (base pay, training, standby). Variable flight duty pay is charged separately via Crew Operating Costs. Biggest single driver of your on-time rate.',
    baseWeeklyPerAircraft: 38_000,
    effectDescription: (morale) =>
      `On-time rate (50% share) · ${moraleBand(morale)}`,
  },
  {
    id:   'cabinCrew',
    name: 'Cabin Crew',
    emoji: '🛎️',
    // NOTE: same split as pilots — variable flight costs are in crewCostPerKm.
    // This covers fixed overhead: base pay guarantees, training, uniforms, scheduling.
    description: 'Fixed cabin crew overhead (base pay, training, uniforms). Variable flight duty pay is charged separately via Crew Operating Costs. Service delivery feeds passenger satisfaction (which drives your customer rating over time) plus a small share of on-time rate.',
    baseWeeklyPerAircraft: 10_000,
    effectDescription: (morale) =>
      `Service delivery ${(morale / 100 * 5).toFixed(1)} / 5 · on-time 20% share · ${moraleBand(morale)}`,
  },
  {
    id:   'groundStaff',
    name: 'Ground Staff',
    emoji: '🔧',
    description: 'Check-in, boarding and ramp agents. Fast turnarounds keep flights on time (30% of on-time rate), plus a small bonus or penalty to your overall quality score.',
    baseWeeklyPerAircraft: 4_000,
    effectDescription: (morale) => {
      const bonus = ((morale - 80) / 10).toFixed(1);
      return `On-time 30% share · quality ${bonus >= 0 ? '+' : ''}${bonus} pts · ${moraleBand(morale)}`;
    },
  },
  {
    id:   'maintenanceTeam',
    name: 'Maintenance Team',
    emoji: '🔩',
    description: 'Engineers and technicians. Morale multiplies all maintenance costs. Unhappy mechanics cost more. Pay them ≥1.30× (with a ≥1.30× maintenance budget) and they auto-schedule heavy C/D checks as they come due.',
    baseWeeklyPerAircraft: 6_000,
    effectDescription: (morale) => {
      const mult = (1.4 - morale / 200).toFixed(2);
      return `Maintenance ×${mult} · ${moraleBand(morale)}`;
    },
  },
];

function moraleBand(m) {
  if (m >= 90) return 'Excellent';
  if (m >= 70) return 'Good';
  if (m >= 50) return 'Neutral';
  if (m >= 30) return 'Poor';
  return 'Crisis';
}

// ─── Seniority (New World Restrictions worlds only) ──────────────────────────
//
// Every wage above is a STARTING scale. In reality an airline's unit labour cost
// climbs relentlessly as it ages: seniority steps, pensions, union scale. It is
// the classic structural weight of a legacy carrier and the main reason a mature
// airline cannot hold the margins a startup can.
//
// The engine had none of it — `baseWeeklyPerAircraft x fleet.length`, flat, so a
// twenty-year-old major paid a week-old startup's rates. Measured against two
// real airlines in this game, labour ran 9.6% of revenue at maturity against a
// real 25-35%, and it FELL as a share of revenue with scale (23.0% -> 15.7%)
// because yields rise while the wage bill does not.
//
// So the scale itself inflates: +5% per year the airline has existed. The player's
// payMultiplier slider is unchanged and still means "relative to the market rate"
// — the market rate is simply no longer frozen at founding.
//
// CAPPED, and the cap matters. Uncapped 5% is x125 over a 100-year world: not a
// difficulty curve, a countdown, because referencePrice carries no matching fare
// inflation. The cap is also the realistic part — real unit labour cost converges
// rather than compounding forever, as senior crew retire and juniors are hired
// beneath them. A workforce reaches a steady-state seniority mix.
//
//   year  1 -> x1.00     year 10 -> x1.55     year 20 -> x2.50 (cap)
//   year  5 -> x1.22     year 15 -> x1.98     year 30 -> x2.50
export const SENIORITY_ANNUAL_RISE = 0.05;
export const SENIORITY_CAP         = 2.5;   // reached ~year 20

/**
 * Wage-scale multiplier for an airline that has been operating `weeksOperating`
 * weeks. Restricted worlds only — callers pass 1 elsewhere.
 *
 * Keyed off the airline's OWN age, never the world calendar: a player joining a
 * year-17 world founded their airline that morning and must start at x1.00.
 */
/** The wage-scale multiplier for THIS airline today: seniority in a restricted
 *  world, 1 anywhere else. One helper so the tick, severance and every screen
 *  that quotes a wage agree. */
export function seniorityFor(state, absWeek) {
  if (!state?.newWorldRestrictions) return 1;
  const now = Number(absWeek) || 0;
  return seniorityMultiplier(Math.max(0, now - (state.foundedAbsWeek ?? now)));
}

export function seniorityMultiplier(weeksOperating) {
  const w = Math.max(0, Math.floor(Number(weeksOperating) || 0));
  const years = w / 52;
  return Math.min(SENIORITY_CAP, Math.pow(1 + SENIORITY_ANNUAL_RISE, years));
}

export const LABOR_GROUP_MAP = Object.fromEntries(LABOR_GROUPS.map(g => [g.id, g]));

// ─── Crew cost scales with the aeroplane ─────────────────────────────────────
//
// `baseWeeklyPerAircraft × fleet.length` charged every airframe the same $58k a
// week, so a Dash 8 carried an A380's crew bill. That is not a rounding error:
// a turboprop's whole weekly revenue is around $49k on the calibration table in
// overhead.js, so the labour line ALONE more than consumed it and regional
// flying could not be made to work at any fare. At the other end a widebody
// paid about half a percent of revenue for its crews.
//
// The four groups scale differently, because they are different jobs:
//
//   pilots         two on the flight deck almost regardless of size, so this
//                  scales LEAST. Widebodies carry augmented crews on long
//                  sectors, hence >1 but nothing like seat-proportional.
//   cabinCrew      roughly one per fifty seats by regulation everywhere, so
//                  this scales almost linearly with the cabin. A freighter has
//                  no cabin at all.
//   groundStaff    turn size: bags, catering trucks, cleaners, loaders.
//                  Freighters are ground-labour HEAVY — palletising and loading
//                  is most of what a freight operation does.
//   maintenanceTeam line and base labour, roughly with airframe size.
//
// Narrow Body is 1.00 by construction, so an airline flying the game's most
// common category sees no change at all. This is a re-shape, not a rise.
//
// Same precedent as LIABILITY_INSURANCE_WEEKLY_BY_CATEGORY in overhead.js —
// including the freighter problem, since all 23 freighters share one category
// and an ATR-72F cannot cost the same to crew as an An-124. They step by
// payload instead.
export const CREW_SCALE_BY_CATEGORY = {
  pilots: {
    // Single-pilot certified at 9 seats, and a 19-seater carries none of the
    // type-rating, sim and standby infrastructure a jet fleet needs.
    'Air Taxi': 0.25, 'Commuter': 0.38,
    'Turboprop': 0.55, 'Regional Jet': 0.70, 'Narrow Body': 1.00,
    'Wide Body':  1.55, 'Double Deck':  1.85, 'Supersonic': 1.60,
  },
  cabinCrew: {
    // No cabin crew is required below 20 seats, so this all but vanishes — but
    // not to zero: somebody still boards and briefs the passengers.
    'Air Taxi': 0.02, 'Commuter': 0.10,
    'Turboprop': 0.30, 'Regional Jet': 0.45, 'Narrow Body': 1.00,
    'Wide Body':  2.60, 'Double Deck':  3.60, 'Supersonic': 1.20,
  },
  groundStaff: {
    // Turn size: nine bags and a hand-loaded hold is not a ramp operation.
    'Air Taxi': 0.08, 'Commuter': 0.20,
    'Turboprop': 0.45, 'Regional Jet': 0.60, 'Narrow Body': 1.00,
    'Wide Body':  2.10, 'Double Deck':  2.80, 'Supersonic': 1.10,
  },
  maintenanceTeam: {
    // Line and base labour, roughly with airframe size.
    'Air Taxi': 0.12, 'Commuter': 0.24,
    'Turboprop': 0.50, 'Regional Jet': 0.65, 'Narrow Body': 1.00,
    'Wide Body':  2.00, 'Double Deck':  2.70, 'Supersonic': 2.00,
  },
};

/** Freighter crew scale by payload — one category cannot hold a 9t to 250t range. */
export const CREW_SCALE_FREIGHTER = [
  { maxTonnes:  20, pilots: 0.55, cabinCrew: 0, groundStaff: 0.70, maintenanceTeam: 0.55 },
  { maxTonnes:  45, pilots: 0.75, cabinCrew: 0, groundStaff: 1.00, maintenanceTeam: 0.80 },
  { maxTonnes:  80, pilots: 1.00, cabinCrew: 0, groundStaff: 1.50, maintenanceTeam: 1.30 },
  { maxTonnes: 130, pilots: 1.35, cabinCrew: 0, groundStaff: 2.00, maintenanceTeam: 1.90 },
  { maxTonnes: Infinity, pilots: 1.70, cabinCrew: 0, groundStaff: 2.60, maintenanceTeam: 2.50 },
];

/**
 * How many "narrowbody-equivalents" of one labour group an airframe costs.
 * Unknown categories fall back to 1.00 — a new aircraft type is charged the
 * common rate rather than accidentally flying its crews for free.
 */
export function crewScaleFor(groupId, aircraftType) {
  if (!aircraftType) return 1;
  // A type's crew scale never changes, and every fleet-growing action re-sums
  // it over the whole fleet for every group (~50 ms per order at 300 aircraft
  // in the 29 Nov 2026 profile). Remember it per type object.
  if (typeof aircraftType !== 'object') return crewScaleUncached(groupId, aircraftType);
  let byGroup = CREW_SCALE_CACHE.get(aircraftType);
  if (!byGroup) CREW_SCALE_CACHE.set(aircraftType, (byGroup = new Map()));
  let v = byGroup.get(groupId);
  if (v === undefined) byGroup.set(groupId, (v = crewScaleUncached(groupId, aircraftType)));
  return v;
}
const CREW_SCALE_CACHE = new WeakMap();

/** crewScaleFor without the cache (exported for its test). */
export function crewScaleUncached(groupId, aircraftType) {
  if (!aircraftType) return 1;
  if (aircraftType.freighter) {
    const t = aircraftType.payloadTonnes ?? 0;
    const band = CREW_SCALE_FREIGHTER.find(s => t <= s.maxTonnes);
    return band?.[groupId] ?? 1;
  }
  // The table above is a set of ANCHORS on a seat curve, not a step function —
  // see scaleBySeats in overhead.js for why (a 290-seat widebody was paying 72%
  // more fixed cost than a 295-seat narrowbody). Supersonic keeps its override:
  // Concorde's 128 seats say nothing about what it takes to crew.
  const byCat = CREW_SCALE_BY_CATEGORY[groupId];
  if (!byCat) return 1;
  if (aircraftType.category === 'Supersonic') return byCat['Supersonic'] ?? 1;
  if (aircraftType.doubleDeck) return byCat['Double Deck'] ?? 1;
  // No seat count => fall back to the category, never to the smallest anchor.
  return scaleBySeats(byCat, aircraftType.seats) ?? byCat[aircraftType.category] ?? 1;
}

/**
 * The fleet's total scale for one group, in narrowbody-equivalents. This is
 * what replaces `fleet.length` in the weekly labour bill — an all-narrowbody
 * fleet returns exactly its aircraft count, so nothing moves for it.
 */
export function fleetCrewScale(groupId, fleet, typeOf) {
  return (fleet ?? []).reduce((s, a) => s + crewScaleFor(groupId, typeOf(a)), 0);
}

export const DEFAULT_LABOR_STATE = {
  pilots:          { payMultiplier: 1.0, morale: 80 },
  cabinCrew:       { payMultiplier: 1.0, morale: 80 },
  groundStaff:     { payMultiplier: 1.0, morale: 80 },
  maintenanceTeam: { payMultiplier: 1.0, morale: 80 },
};

export const DEFAULT_MAINTENANCE_BUDGET = 1.0;

// ─── Crew pipeline (A7) ───────────────────────────────────────────────────────
// Everything below is INERT unless a world/save sets `crewPipeline: true`.
//
// WHY THIS EXISTS
// ---------------
// Without it, crew is infinitely elastic and instantaneous: the weekly bill is
// `baseWeeklyPerAircraft × fleetCrewScale(...)`, so an airline that takes
// delivery of ten aircraft on Monday pays for ten crews and flies all ten at
/**
 * Reserve cover. The requirement (CREW_PER_UNIT) already carries standby and
 * reserve crews on top of the people needed to fly the schedule, so a gap this
 * small — as a fraction of the requirement — is flown by reserves: no on-time
 * penalty and no warning. Before this, an airline 9 short of 3,474 cabin crew
 * (0.26%) was told "on-time performance is suffering" every week of a 27-year
 * game. A small airline still feels a missing person: the band is a fraction,
 * so one of twenty is 5% and well outside it.
 */
export const CREW_RESERVE_BAND = 0.01;

// full capability the same week. Headcount was never state — `estimateHeadcount`
// existed only as a display number on the Operations page and had zero engine
// references. Hiring was the one input to an airline that had no lead time.
//
// The pipeline makes crew a resource you plan for:
//   1. Every group has a REQUIREMENT derived from the fleet, in the same
//      narrowbody-equivalents the wage bill already uses (fleetCrewScale) —
//      so the sizing needs no new calibration.
//   2. Hiring enters a PIPELINE with a lead time, not the headcount directly.
//      A pilot needs a type rating and line training; a ramp agent does not.
//   3. Being short degrades the operation before it stops it (see the
//      graduated band below).
//   4. Crew LEAVE, faster when underpaid — so payMultiplier stops being purely
//      "cost vs morale" and becomes your retention rate too.

/** Weeks between hiring a group and them being usable on the line. */
export const CREW_LEAD_WEEKS = {
  pilots: 10,          // type rating + line training
  cabinCrew: 5,        // safety + service training
  groundStaff: 2,      // ramp/check-in induction
  maintenanceTeam: 6,  // type-specific certification
};

/** One-off training/recruitment cost per narrowbody-equivalent crew unit ($). */
export const CREW_TRAINING_COST = {
  pilots: 45_000,
  cabinCrew: 12_000,
  groundStaff: 4_000,
  maintenanceTeam: 18_000,
};

/**
 * Graduated shortfall. Below CREW_SEVERE_SHORTFALL the operation just degrades
 * (on-time rate, and satisfaction through it); at or beyond it, aircraft start
 * going unstaffed and cannot be flown. The soft band is deliberately wide so a
 * player gets a visible warning long before anything is grounded.
 */
export const CREW_SEVERE_SHORTFALL = 0.15;
/** Max on-time penalty from understaffing alone, reached at the severe line. */
export const CREW_MAX_OTP_PENALTY = 0.15;

/** Baseline weekly attrition at market pay (1.0×), as a fraction of headcount. */
export const CREW_ATTRITION_BASE = 0.004;

/**
 * Starter crew, the exact counterpart of the Starter Fleet delivery perk.
 *
 * Multiplayer already hands a new airline its first two aircraft INSTANTLY —
 * "so a new competitor can start flying immediately instead of idling for real
 * hours waiting on their first plane" (see ORDER_AIRCRAFT). A ten-week pilot
 * course would have re-introduced exactly the wait that perk exists to remove,
 * so crew for those first aircraft is instant too.
 *
 * It waives the WAIT, not the cost — same as the delivery perk, which still
 * charges the full purchase price. You hire and you pay; the training queue is
 * skipped until you are crewed for CREW_INSTANT_AIRCRAFT aircraft, after which
 * every hire trains normally.
 *
 * Expressed pro-rata against the group's own requirement rather than as a flat
 * number of crew units, so it means "your first two aircraft" whatever they are —
 * two widebodies count exactly as two turboprops would.
 */
export const CREW_INSTANT_AIRCRAFT = 2;

/** Headcount, per group, below which hiring completes instantly. */
export function starterCrewFloor(groupId, fleet, typeOf) {
  const n = (fleet ?? []).length;
  if (n <= 0) return 0;
  return crewRequired(groupId, fleet, typeOf) * Math.min(1, CREW_INSTANT_AIRCRAFT / n);
}

/**
 * Split a hire into the part that starts work immediately (still inside the
 * starter allowance) and the part that has to be trained.
 */
export function splitStarterHire(groupId, count, headcount, fleet, typeOf) {
  const floor = starterCrewFloor(groupId, fleet, typeOf);
  const room  = Math.max(0, floor - (Number(headcount) || 0));
  // Round the allowance UP, not down. Since crew scale became a seat curve the
  // requirement is rarely a whole number — two 160-seat narrowbodies need 1.89
  // pilot-equivalents, and flooring that left one pilot in training on week one,
  // which is exactly the wait this perk exists to waive. Ceiling costs at most a
  // fraction of one crew unit and keeps the promise the doc comment makes:
  // your first two aircraft fly the same week, whatever they are.
  // Math.max pins negative zero to 0: Math.ceil(-1e-9) is -0, and assert.strict
  // treats Object.is(-0, 0) as unequal.
  const instant = Math.min(count, Math.max(0, Math.ceil(room - 1e-9)));
  return { instant, trained: Math.max(0, count - instant) };
}

/** Crew REQUIRED for a group, in narrowbody-equivalents. */
export function crewRequired(groupId, fleet, typeOf) {
  return fleetCrewScale(groupId, fleet, typeOf);
}

/** Crew AVAILABLE now (excludes anyone still in training). */
export function crewAvailable(labor, groupId) {
  return Math.max(0, Number(labor?.[groupId]?.headcount) || 0);
}

/** Crew still in training for a group. */
export function crewInTraining(labor, groupId) {
  return (labor?.[groupId]?.pipeline ?? []).reduce((s, b) => s + (Number(b?.count) || 0), 0);
}

/** Crew hired and paid for but still waiting to be recruited (talent market,
 *  models/talentMarket.js) — they have not started training yet. */
export function crewRecruiting(labor, groupId) {
  return Math.max(0, Number(labor?.[groupId]?.recruiting) || 0);
}

/** Everyone already on the way: in training plus the recruiting queue. */
export function crewOnTheWay(labor, groupId) {
  return crewInTraining(labor, groupId) + crewRecruiting(labor, groupId);
}

/**
 * Shortfall per group and overall, as a FRACTION of the requirement (0 = fully
 * staffed, 1 = nobody). A group needing nobody is never short.
 */
export function crewShortfall(labor, fleet, typeOf) {
  const byGroup = {};
  let worst = 0;
  for (const g of LABOR_GROUPS) {
    // A group with NO headcount recorded has not been seeded yet (an existing
    // save or world that predates the pipeline, or one where the flag was just
    // switched on). Read that as fully staffed, never as "zero crew" — the
    // alternative would strand a live airline the instant the flag appears.
    if (labor?.[g.id]?.headcount == null) { byGroup[g.id] = 0; continue; }
    const need = crewRequired(g.id, fleet, typeOf);
    const have = crewAvailable(labor, g.id);
    const short = need > 0 ? Math.max(0, (need - have) / need) : 0;
    // A gap smaller than ONE PERSON is not a shortfall.
    //
    // Attrition takes a fraction of the workforce every week and the tick stores
    // headcount to two decimals, so a fully-crewed airline lands a hair under
    // its requirement within a week of being fully staffed and STAYS there. The
    // panel then reported "156 / 156 cabin crew · 0% short" and "⚠ Short-handed
    // — on-time performance is suffering" at the same time, which is exactly as
    // trustworthy as it sounds ("its just lying" / "It isn't understaffed at
    // all", Discord 2026-09-07). Neither number was wrong; 0.03 of a missing
    // cabin crew member is simply not a thing worth telling anyone about, and it
    // must not cost them on-time performance either.
    //
    // Expressed in people rather than units because that is the resolution the
    // game reports at, and a unit means a different number of people per group.
    //
    // And a gap inside the reserve band is covered by standby crews (see
    // CREW_RESERVE_BAND) — the same "not worth telling anyone" rule at scale.
    byGroup[g.id] = (crewBodies(g.id, need - have) < 1 || short <= CREW_RESERVE_BAND) ? 0 : short;
    if (byGroup[g.id] > worst) worst = byGroup[g.id];
  }
  return { byGroup, worst, severe: worst >= CREW_SEVERE_SHORTFALL };
}

/**
 * On-time penalty from understaffing, weighted by which groups actually fly the
 * schedule (the same OTP_MORALE_WEIGHTS the morale model uses), ramping to
 * CREW_MAX_OTP_PENALTY at the severe line and holding there.
 */
export function crewOtpPenalty(shortfall) {
  if (!shortfall) return 0;
  const w = OTP_MORALE_WEIGHTS;
  const byGroup = shortfall.byGroup ?? {};
  const weighted =
      (byGroup.pilots      ?? 0) * w.pilots
    + (byGroup.groundStaff ?? 0) * w.groundStaff
    + (byGroup.cabinCrew   ?? 0) * w.cabinCrew;
  const ramp = Math.min(1, weighted / CREW_SEVERE_SHORTFALL);
  return ramp * CREW_MAX_OTP_PENALTY;
}

/**
 * How many narrowbody-equivalents of the fleet cannot be staffed at all. Only
 * bites past the severe line; below it the operation degrades instead.
 * Driven by the flight-critical groups — a short ramp does not ground a jet.
 */
export function unstaffedCrewScale(labor, fleet, typeOf) {
  let worstGap = 0;
  for (const id of ['pilots', 'cabinCrew']) {
    if (labor?.[id]?.headcount == null) continue;   // unseeded → not grounded
    const need = crewRequired(id, fleet, typeOf);
    if (need <= 0) continue;
    const have = crewAvailable(labor, id);
    if ((need - have) / need < CREW_SEVERE_SHORTFALL) continue;
    const gapScale = (need - have) / need;
    if (gapScale > worstGap) worstGap = gapScale;
  }
  return worstGap;
}

/**
 * WHICH aircraft cannot be crewed at all this week.
 *
 * Only bites past the severe line — inside the soft band the operation degrades
 * instead (see crewOtpPenalty), which is the whole point of the graduated model.
 *
 * Parks the crew-HUNGRIEST aircraft first: standing down one widebody frees more
 * crew than standing down one turboprop, so the airline keeps the largest number
 * of aircraft flying. Among equally hungry tails, park the one that is NOT
 * earning: an aircraft with no route assigned goes first, then the newest tail
 * (lowest ageWeeks) — the 2026-08-31 era playtest leased a second aircraft
 * before its crew had trained and the id tie-break parked the one already
 * flying the trunk route while the fresh delivery sat idle with a crew. Ties
 * still break on id so the choice is deterministic — every client and the
 * server must park exactly the same tails.
 *
 * `assignedIds` (optional) is the set of aircraft ids currently on a route.
 *
 * Returns aircraft IDS. The caller applies them transiently for the week; nothing
 * here writes to the fleet, because a parked tail must fly again the moment its
 * crew arrive.
 */
export function unstaffedAircraftIds(labor, fleet, typeOf, assignedIds = null) {
  if (unstaffedCrewScale(labor, fleet, typeOf) <= 0) return [];
  const CRITICAL = ['pilots', 'cabinCrew'];
  const assigned = (a) => (assignedIds ? (assignedIds.has(a.id) ? 1 : 0) : 0);
  const sorted = [...(fleet ?? [])].sort((a, b) => {
    const d = crewScaleFor('pilots', typeOf(b)) - crewScaleFor('pilots', typeOf(a));
    if (d !== 0) return d;
    const r = assigned(a) - assigned(b);                       // idle tails park first
    if (r !== 0) return r;
    const age = (a.ageWeeks ?? 0) - (b.ageWeeks ?? 0);         // then the newest tail
    if (age !== 0) return age;
    return String(a.id ?? '').localeCompare(String(b.id ?? ''));
  });
  const flying = new Set(sorted.map((a) => a.id));
  const crewable = () => CRITICAL.every((id) => {
    const have = crewAvailable(labor, id);
    const need = sorted.reduce((sum, a) => flying.has(a.id) ? sum + crewScaleFor(id, typeOf(a)) : sum, 0);
    return need <= have + 1e-9;
  });
  const parked = [];
  for (const a of sorted) {
    if (crewable()) break;
    flying.delete(a.id);
    parked.push(a.id);
  }
  return parked;
}

/**
 * Weekly attrition rate for a group. Underpaying bleeds people: at 1.0× pay it
 * is the base rate, rising sharply below market and easing above it. Morale
 * (which lags pay) modulates it, so a recent pay cut hurts for several weeks.
 *
 * Above market the curve is (1/pay)^2, which reaches the 0.25 floor exactly at
 * the 2.0× cap. It used to share the below-market exponent (2.2) and hit the
 * floor at ~1.88×, so the top of the pay slider cost more and retained nobody
 * (2026-10-17). The floor itself — retirements and moves, ~3.4%/yr at full
 * morale — is unchanged, and so is everything below market.
 */
export const CREW_ATTRITION_PAY_EXP_BELOW = 2.2;
export const CREW_ATTRITION_PAY_EXP_ABOVE = 2.0;   // (1/2.0)^2 = 0.25, the floor

export function crewAttritionRate(payMultiplier = 1.0, morale = 80) {
  const pay = Math.max(0.1, Number(payMultiplier) || 1.0);
  const exp = pay < 1 ? CREW_ATTRITION_PAY_EXP_BELOW : CREW_ATTRITION_PAY_EXP_ABOVE;
  const payFactor = Math.max(0.25, Math.min(4, Math.pow(1 / pay, exp)));
  const moraleFactor = Math.max(0.5, Math.min(2.5, 1 + (80 - (Number(morale) || 80)) / 60));
  return CREW_ATTRITION_BASE * payFactor * moraleFactor;
}

// ─── Crew units → people ─────────────────────────────────────────────────────
//
// Everything above counts crew in NARROWBODY-EQUIVALENTS: 1.0 is the full crew
// establishment of one 160-seat narrowbody, whatever that is in bodies. It is a
// scale index, and it has to be — it also divides the wage bill, and a 124-seat
// A319 does not cost what a 189-seat 737-900 costs to crew.
//
// It is not, however, a number a player can read. Shown raw next to the word
// "pilots" it says an A319 requires 0.9 pilots, which is nonsense, and that is
// exactly what the Discord asked about (2026-09-07). So the requirement is
// converted to PEOPLE for display, and only for display: the engine keeps
// working in units and nothing below needs recalibrating.
//
// The multipliers are crews-per-tail, not seats-per-flight. One narrowbody does
// not need two pilots; it needs enough pilots to fly ~70 block hours a week with
// leave, sick cover, training days, standby and reserve on top — which is why
// the real figure is ~9-11 per tail and not 2. Anchored on a 160-seat narrowbody
// at typical utilisation:
//
//   pilots           2 on the deck x ~4.5 crews/tail          -> 9
//   cabinCrew        4 per flight x ~5 crews/tail             -> 20
//   groundStaff      in-house core only (gate leads, ops      -> 5
//                    control, supervisors); per-turn handling
//                    is outsourced and billed per departure
//   maintenanceTeam  line + base technicians across shifts    -> 13
//
// The old `estimateHeadcount` in the Operations screen derived a similar number
// from block hours and disagreed with the pipeline's own requirement — two
// headcounts on one page. This is the single source of truth; that helper is
// gone.
export const CREW_PER_UNIT = {
  pilots: 9,
  cabinCrew: 20,
  groundStaff: 5,
  maintenanceTeam: 13,
};

/** People represented by `units` narrowbody-equivalents of a group. */
export function crewBodies(groupId, units) {
  const per = CREW_PER_UNIT[groupId] ?? 1;
  return Math.round((Number(units) || 0) * per);
}

/** Inverse of crewBodies — how many units `bodies` people are. */
export function crewUnitsForBodies(groupId, bodies) {
  const per = CREW_PER_UNIT[groupId] ?? 1;
  return (Number(bodies) || 0) / per;
}

/** People one airframe requires from a group — the per-aircraft answer. */
export function crewBodiesForAircraft(groupId, aircraftType) {
  return crewBodies(groupId, crewScaleFor(groupId, aircraftType));
}

// ─── Forward requirement (aircraft already on order) ─────────────────────────
//
// `crewRequired` reads the fleet you HAVE. Pilots take ten weeks to train, so an
// airline that orders three aircraft is told it is fully staffed right up to the
// week they land — and then it is short, with no way to have known. ("i also
// don't know how many staff are required per aircraft, so im just guessing how
// many I need to train before it arrives" — Discord, 2026-09-07.)
//
// So: the requirement INCLUDING deliveries that land inside this group's own
// training lead time. A pilot hired today is usable in ten weeks, so aircraft
// arriving within ten weeks are aircraft you must hire for today; a ramp agent
// trains in two, so the ramp's horizon is two weeks and it is not asked to staff
// a delivery a quarter out.
//
// Display and hire sizing only. The shortfall penalty, the grounding rule and
// the wage bill all still read the CURRENT fleet — you are not punished for crew
// you have not needed yet, and you do not pay for aircraft you do not have.
export function crewRequiredAhead(groupId, fleet, pendingOrders, typeOf, absWeek) {
  const horizon = (Number(absWeek) || 0) + (CREW_LEAD_WEEKS[groupId] ?? 0);
  const arriving = (pendingOrders ?? []).filter(o => (Number(o?.deliverAbsWeek) || 0) <= horizon);
  return crewRequired(groupId, [...(fleet ?? []), ...arriving], typeOf);
}

/**
 * Aircraft arriving inside a group's training lead time — what makes
 * `crewRequiredAhead` bigger than `crewRequired`, so the UI can say why.
 */
export function deliveriesWithinLeadTime(groupId, pendingOrders, absWeek) {
  const horizon = (Number(absWeek) || 0) + (CREW_LEAD_WEEKS[groupId] ?? 0);
  return (pendingOrders ?? []).filter(o => (Number(o?.deliverAbsWeek) || 0) <= horizon);
}

/**
 * Requirement once EVERY aircraft on order has arrived, however far out.
 *
 * `crewRequiredAhead` deliberately stops at the group's own training horizon —
 * that is what you must hire for TODAY. This is the other half a player needs:
 * where the airline is heading, so a delivery outside the horizon is still
 * visible instead of the panel simply saying nothing. (2026-09-07, ASAS: the
 * indicator "only shows up for pilots and maintenance but not cabin crew and
 * ground staff" — a delivery 6-10 weeks out is inside the pilot and maintenance
 * windows and outside the shorter two, so those two rendered nothing at all.)
 */
export function crewRequiredForOrderBook(groupId, fleet, pendingOrders, typeOf) {
  return crewRequired(groupId, [...(fleet ?? []), ...(pendingOrders ?? [])], typeOf);
}

/**
 * Weeks until hiring for the next delivery should START, for this group.
 *
 * Zero (or negative) means hire now — the delivery is already inside the
 * training window. `null` means nothing is on order.
 */
export function weeksUntilHiringDue(groupId, pendingOrders, absWeek, recruitWeeks = 0) {
  const due = (pendingOrders ?? [])
    .map(o => Number(o?.deliverAbsWeek) || 0)
    .filter(w => w > 0)
    .sort((a, b) => a - b)[0];
  if (due == null) return null;
  // `recruitWeeks`: extra weeks the hire will sit in the recruiting queue before
  // training can start (talentMarket.js). A hire bigger than one week's intake
  // placed on the due date used to land a week or two AFTER the aircraft did
  // (Discord, 2026-10-21), so the due date moves earlier by that wait.
  const queue = Math.max(0, Math.ceil(Number(recruitWeeks) || 0));
  return Math.max(0, due - (CREW_LEAD_WEEKS[groupId] ?? 0) - queue - (Number(absWeek) || 0));
}

// ─── Attrition-aware hiring ──────────────────────────────────────────────────
//
// "does staff required scale with age — because sometimes i order staff for my
// whole orderbook and it ends up needing more by the time my order finishes"
// (Discord, 2026-09-07). The requirement does NOT scale with age: crewScaleFor
// reads seats and category and nothing else, and an airline's age moves its WAGE
// scale (seniorityMultiplier), never its headcount.
//
// What actually happens is attrition. Every week a fraction of the people on the
// line leave, faster when they are underpaid — 0.4% a week at market pay, up to
// four times that below it. Hire exactly enough for the order book today and ten
// weeks of wait will have quietly eaten a few percent of them, so the aircraft
// lands short. The player was not wrong and the panel was not lying to them on
// purpose; it just answered "how many are missing right now" to a question about
// a delivery ten weeks out.
//
// So the recommendation is grossed up for the people who will leave before the
// aircraft arrives.

/** Fraction of a group still on the line after `weeks`, at this pay and morale. */
export function crewSurvival(payMultiplier, morale, weeks) {
  const w = Math.max(0, Number(weeks) || 0);
  return Math.pow(1 - crewAttritionRate(payMultiplier, morale), w);
}

/** People expected to leave a group over `weeks`, given `onLine` today. */
export function crewExpectedLeavers(onLine, payMultiplier, morale, weeks) {
  const have = Math.max(0, Number(onLine) || 0);
  return have * (1 - crewSurvival(payMultiplier, morale, weeks));
}

/**
 * How many to hire NOW to be at `need` in `weeksToTarget` weeks' time.
 *
 * Three cohorts decay at different times: people already on the line decay for
 * the whole wait; anyone in training decays from the week they graduate; and a
 * hire made today cannot decay before it exists, so it decays from this group's
 * training lead time. Solving for the hire:
 *
 *   need = onLine·s(W) + inTraining·s(W−L) + X·s(W−L)
 *
 * with s(t) the survival factor and L the lead time, both clamped at zero. At
 * W = 0 every factor is 1 and this is exactly the old "need − have − training".
 *
 * Returned in the engine's units, like everything else here.
 */
export function crewHiresNeeded(groupId, {
  need, onLine = 0, inTraining = 0, payMultiplier = 1.0, morale = 80, weeksToTarget = 0,
}) {
  const lead = CREW_LEAD_WEEKS[groupId] ?? 0;
  const w = Math.max(0, Number(weeksToTarget) || 0);
  const sAll  = crewSurvival(payMultiplier, morale, w);
  const sHire = crewSurvival(payMultiplier, morale, Math.max(0, w - lead));
  const covered = (Number(onLine) || 0) * sAll + (Number(inTraining) || 0) * sHire;
  if (sHire <= 0) return Math.max(0, (Number(need) || 0) - covered);
  return Math.max(0, ((Number(need) || 0) - covered) / sHire);
}

/**
 * Weeks the crew for the NEXT delivery would wait in the recruiting queue if
 * hired now, behind anyone already queued (0 when it all fits in this week's
 * intake). Feeds `weeksUntilHiringDue`, so the due date leaves room for it.
 */
export function nextDeliveryQueueWeeks(groupId, {
  fleet, pendingOrders, typeOf, absWeek, onLine = 0, onTheWay = 0, recruiting = 0,
  relPay = 1.0, morale = 80, intakePerWeek,
}) {
  const due = (pendingOrders ?? [])
    .map(o => Number(o?.deliverAbsWeek) || 0)
    .filter(w => w > 0)
    .sort((a, b) => a - b)[0];
  if (due == null) return 0;
  const landing = (pendingOrders ?? []).filter(o => (Number(o?.deliverAbsWeek) || 0) <= due);
  const hire = crewHiresNeeded(groupId, {
    need: crewRequired(groupId, [...(fleet ?? []), ...landing], typeOf),
    onLine, inTraining: onTheWay, payMultiplier: relPay, morale,
    weeksToTarget: Math.max(0, due - (Number(absWeek) || 0)),
  });
  const intake = Number(intakePerWeek) > 0
    ? Number(intakePerWeek) : weeklyIntakeUnits(crewRequired(groupId, fleet, typeOf), relPay);
  const queued = Math.max(0, Number(recruiting) || 0);
  return weeksToRecruit(Math.max(0, queued + hire - intake), intake);
}

/** Weeks until the LAST aircraft on order arrives (0 when nothing is on order). */
export function weeksToOrderBookComplete(pendingOrders, absWeek) {
  const weeks = (pendingOrders ?? [])
    .map(o => (Number(o?.deliverAbsWeek) || 0) - (Number(absWeek) || 0));
  return weeks.length ? Math.max(0, Math.max(...weeks)) : 0;
}

/**
 * Training cost for hiring `count` narrowbody-equivalents into a group.
 *
 * NOT rounded: a player hiring a custom number of PEOPLE lands on a fractional
 * number of units (15 pilots at 9 per unit is 1.67), and rounding the unit count
 * would charge them for crew they did not ask for. Whole-unit callers are
 * unaffected — rounding an integer is the integer.
 */
export function crewHireCost(groupId, count) {
  const n = Math.max(0, Number(count) || 0);
  return Math.round(n * (CREW_TRAINING_COST[groupId] ?? 0));
}

/**
 * MIGRATION: bring an airline that predates the pipeline onto it, fully staffed
 * for the fleet it already operates.
 *
 * A live airline must never wake up understaffed for aircraft it has been flying
 * for months — switching the rule on cannot retroactively fire its whole
 * workforce. So any group with no headcount recorded is seeded to exactly what
 * its current fleet needs; groups already tracked are left completely alone,
 * which makes this safe to run on every load and every tick.
 *
 * Returns the SAME object when there is nothing to do, so callers can cheaply
 * detect whether a migration actually happened.
 */
export function ensureCrewSeeded(labor, fleet, typeOf) {
  const base = labor ?? {};
  let changed = false;
  const next = { ...base };
  for (const g of LABOR_GROUPS) {
    const cur = base[g.id];
    if (cur && cur.headcount != null) continue;
    next[g.id] = {
      ...(cur ?? { payMultiplier: 1.0, morale: 80 }),
      headcount: Math.ceil(crewRequired(g.id, fleet, typeOf)),
      pipeline: cur?.pipeline ?? [],
    };
    changed = true;
  }
  return changed ? next : labor;
}

/**
 * Crew that come with an acquired airline.
 *
 * Buying a carrier buys its people (Discord 2026-09-02, four4forfore). Before
 * this, an acquisition handed you their fleet, routes, gates and cash and left
 * their workforce behind: the merged airline needed roughly twice the crew it
 * had, aircraft went unstaffed, and the only cure was a ten-week pilot course
 * you had to pay for on top of the acquisition premium.
 *
 * Adds the DELTA in requirement between the two fleets, so:
 *   - a shortfall you were already carrying comes through the deal unchanged
 *     (the acquisition is not a way to fix your own understaffing), and
 *   - inherited crew are available immediately — they are already trained and
 *     already flying these aircraft; they were on the target's payroll last week.
 *
 * A group with no headcount recorded is left alone for ensureCrewSeeded, which
 * sizes an untracked save to whatever fleet it is holding at the time.
 */
export function absorbCrewFor(labor, fleetBefore, fleetAfter, typeOf) {
  if (!labor) return labor;
  const next = { ...labor };
  let changed = false;
  for (const g of LABOR_GROUPS) {
    const cur = labor[g.id];
    if (!cur || cur.headcount == null) continue;
    const delta = Math.ceil(crewRequired(g.id, fleetAfter, typeOf)
                          - crewRequired(g.id, fleetBefore, typeOf));
    if (delta <= 0) continue;
    next[g.id] = { ...cur, headcount: cur.headcount + delta };
    changed = true;
  }
  return changed ? next : labor;
}

/** Fully-staffed labor state for a fleet — used when seeding a new save/world. */
export function seedCrewFor(labor, fleet, typeOf) {
  const next = { ...labor };
  for (const g of LABOR_GROUPS) {
    const need = Math.ceil(crewRequired(g.id, fleet, typeOf));
    next[g.id] = { ...(labor?.[g.id] ?? {}), headcount: need, pipeline: [] };
  }
  return next;
}



// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * The morale score a group will converge toward given a pay multiplier.
 * Market rate (1.0×) → 80; premium (1.25×) → 100; below-market (0.7×) → 56.
 */
export function moraleTarget(payMultiplier) {
  return Math.min(100, Math.max(10, Math.round(payMultiplier * 80)));
}

// ─── On-time performance model ────────────────────────────────────────────────

/** Morale weights feeding the on-time rate: pilots fly the schedule,
 *  ground staff turn the aircraft, cabin crew close the doors. */
export const OTP_MORALE_WEIGHTS = { pilots: 0.5, groundStaff: 0.3, cabinCrew: 0.2 };

/** Fleet utilization (fraction of the weekly block-hour cap, averaged across
 *  active aircraft) below which schedules have enough slack to absorb delays. */
export const OTP_UTILIZATION_FREE = 0.6;

/** Max on-time rate penalty when the whole fleet is flown at 100% of the cap. */
export const OTP_UTILIZATION_MAX_PENALTY = 0.12;

/**
 * Schedule-pressure penalty to the on-time rate from average fleet utilization
 * (0–1, fraction of MAX_WEEKLY_BLOCK_HOURS averaged over active aircraft —
 * idle spares count as 0 and act as an operational buffer).
 * Free below OTP_UTILIZATION_FREE, scaling linearly to the max penalty at 1.0.
 */
export function utilizationOnTimePenalty(avgUtilization) {
  if (avgUtilization == null) return 0;
  const over = Math.max(0, Math.min(1, avgUtilization) - OTP_UTILIZATION_FREE);
  return (over / (1 - OTP_UTILIZATION_FREE)) * OTP_UTILIZATION_MAX_PENALTY;
}

/**
 * Derive operational effects from the full labor state object.
 * Used by simulateRoute and weeklyTick.
 *
 * @param {object} labor            - labor state (per-group morale)
 * @param {number|null} avgUtilization - average fleet block-hour utilization
 *   (0–1); null → no schedule-pressure penalty (legacy/preview callers).
 * @param {number|null} satisfaction - persistent passenger-satisfaction stat
 *   (0–100, see deliveredExperience/nextSatisfaction in simulation.js). When
 *   present, customer rating is EARNED from it; when null (old saves,
 *   previews), rating falls back to the legacy cabin-morale mapping.
 */
export function laborEffects(labor, avgUtilization = null, satisfaction = null) {
  // `eventOtpDelta` is a TRANSIENT field the weekly tick attaches to its own
  // copy of the labor object — never persisted, never set by the player. It is
  // how a disruption event reaches the on-time rate.
  //
  // Before this, an event could only move demand: during a volcanic ash cloud
  // an airline ran a flawless schedule to 30% fewer passengers. On-time rate
  // was a pure function of morale and utilisation and did not vary week to
  // week, so the compensation cost line never moved either and the whole
  // irregular-operations texture of the industry — the part passengers
  // actually experience — was a demand scalar.
  const otpDelta = Math.max(0, Number(labor?.eventOtpDelta) || 0);
  // `crewShortfall` is the same kind of TRANSIENT field: the weekly tick attaches
  // the shortfall report to its own copy of the labor object when the crew
  // pipeline is active. Never persisted, never set by the player. Absent (every
  // classic world, every preview caller) → zero, so nothing moves.
  const crewDelta = crewOtpPenalty(labor?.crewShortfall);
  // `stationOtpBonus` is the third TRANSIENT field: the weekly tick attaches
  // the self-handling bonus (data/groundStation.js) when the airline runs a
  // ground station. Your own ramp crews turn your own aircraft first. Absent
  // (no stations, every preview caller, every old save) → zero, nothing moves.
  const stationBonus = Math.max(0, Number(labor?.stationOtpBonus) || 0);
  // `reserveOtpBonus` is the fourth: reserve staff covering sick calls and
  // misconnecting crews (see "Reserve staff" below). Attached by the weekly
  // tick in crew-pipeline saves; absent everywhere else → zero.
  const reserveBonus = Math.max(0, Number(labor?.reserveOtpBonus) || 0);
  // `turnOtpDelta` is the fifth, and the only SIGNED one: the player's turn
  // times (models/turnTimes.js) — quick turns cost on-time rate, padded turns
  // buy a little. Attached by the weekly tick only when a turn is set off
  // standard; absent everywhere else → zero.
  const turnDelta = Number(labor?.turnOtpDelta) || 0;
  const pilots  = labor?.pilots?.morale          ?? 80;
  const cabin   = labor?.cabinCrew?.morale        ?? 80;
  const ground  = labor?.groundStaff?.morale      ?? 80;
  const maint   = labor?.maintenanceTeam?.morale  ?? 80;
  const w = OTP_MORALE_WEIGHTS;
  const otpMorale = pilots * w.pilots + ground * w.groundStaff + cabin * w.cabinCrew;
  return {
    // 0.55 at zero blended morale → 1.00 at full, minus schedule pressure
    onTimeRate: Math.max(0.35, Math.min(1,
      0.55 + (otpMorale / 100) * 0.45 - utilizationOnTimePenalty(avgUtilization) - otpDelta - crewDelta + stationBonus + reserveBonus + turnDelta)),
    // 0–5 stars: earned from the satisfaction track record when available,
    // otherwise (legacy) directly from cabin crew morale
    customerRating:           satisfaction != null
      ? Math.max(0, Math.min(5, (satisfaction / 100) * 5))
      : (cabin / 100) * 5,
    // small ±pts bonus/penalty applied after computeQualityScore
    groundQualityBonus:       (ground - 80) / 10,
    // multiplier on base maintenance cost (high morale = cheaper)
    maintenanceCostMultiplier: 1.4 - maint / 200,
  };
}

/**
 * Color to use for a morale value.
 */
export function moraleColor(morale) {
  if (morale >= 70) return 'var(--green)';
  if (morale >= 45) return 'var(--yellow)';
  return 'var(--red)';
}

// ─── Crew status for the UI (Discord, 2026-09-29) ───────────────────────────
//
// "Why am I not getting the full revenue from my routes?" — the answer was crew,
// and nothing outside the Operations page said so. In the severe band the tick
// parks whole aircraft (unstaffedAircraftIds); their routes earn nothing while
// lease and maintenance still bill, and the only clue was a P&L that did not add
// up. This is the one summary every surface reads — the dashboard alert, the
// fleet row badge, the Operations banner — built from EXACTLY the inputs
// tickPrep hands the tick, so the screen and the week can never disagree about
// which tails are parked.
//
// Returns null when the save/world does not run the crew pipeline.
export function crewStatus(state, typeOf) {
  if (state?.crewPipeline !== true) return null;
  const fleet = state.fleet ?? [];
  const short = crewShortfall(state.labor, fleet, typeOf);
  const assigned = new Set([...(state.routes ?? []), ...(state.cargoRoutes ?? [])].map(r => r.aircraftId));
  const parkedIds = unstaffedAircraftIds(state.labor, fleet, typeOf, assigned);
  const groups = [];
  for (const g of LABOR_GROUPS) {
    if (!(short.byGroup[g.id] > 0)) continue;
    const need = crewRequired(g.id, fleet, typeOf);
    const have = crewAvailable(state.labor, g.id);
    groups.push({
      id: g.id, name: g.name,
      missing: crewBodies(g.id, Math.max(0, need - have)),
      // Training AND the recruiting queue: both are hires already made.
      inTraining: crewBodies(g.id, crewOnTheWay(state.labor, g.id)),
      shortPct: short.byGroup[g.id],
    });
  }
  return {
    worst: short.worst,
    severe: short.severe,
    parkedIds,
    // Parked tails that were actually flying routes — the revenue that is lost.
    parkedOnRoutes: parkedIds.filter(id => assigned.has(id)).length,
    groups,
    level: parkedIds.length > 0 ? 'grounding' : short.worst > 0 ? 'short' : 'ok',
  };
}

/**
 * One line for the dashboard, or null when there is nothing to say. Exported so
 * the wording is tested once and every surface says the same thing.
 */
export function crewParkedAlertText(status) {
  if (!status || status.level === 'ok' || status.groups.length === 0) return null;
  const list = status.groups.map(g => `${g.name} ${g.missing.toLocaleString()} short`).join(', ');
  if (status.level === 'grounding') {
    const n = status.parkedIds.length;
    return `${n} aircraft can't fly this week — not enough crew (${list}). `
      + `Their routes earn nothing while lease and maintenance still bill · hire crew`;
  }
  const covered = status.groups.every(g => g.inTraining >= g.missing);
  return covered
    ? `Crew on the way (${list} until they are recruited and qualify) — on-time and satisfaction suffer meanwhile`
    : `Short-handed (${list}) — on-time and satisfaction suffer; at ${Math.round(CREW_SEVERE_SHORTFALL * 100)}% short, aircraft are parked · hire crew`;
}

// ─── The market catches up (Discord, 2026-09-30) ────────────────────────────
//
// 1.0× is always TODAY's market rate. Union rounds raise pay 10-23% every two
// to three years, but nothing ever brought it back down, so over a long era
// game every group compounded to the 2.0× cap and stayed there — maximum cost,
// and the union with nothing left to ask for (VodkaOnFire: "now they've gone to
// 2x again and don't reset"). Real raises are eaten by wage growth everywhere
// else: a premium over market erodes ~6%/yr, roughly what a union round wins
// back, so pay hovers around 1.0-1.3× instead of ratcheting to the ceiling.
// Never erodes below 1.0× — under-market pay is the union's problem, not the
// market's.
export const PAY_MARKET_CATCHUP_PER_YEAR = 0.06;

export function erodePayPremium(payMultiplier, weeks = 1) {
  const pay = Number(payMultiplier);
  if (!(pay > 1)) return payMultiplier;
  const eroded = pay * Math.pow(1 - PAY_MARKET_CATCHUP_PER_YEAR / 52, weeks);
  return Math.max(1, Math.round(eroded * 10000) / 10000);
}

// ─── Replace leavers automatically ──────────────────────────────────────────
//
// Even at top pay a few people leave every week (retirement, relocation) —
// CREW_ATTRITION_BASE is floored, not zero. With the crew pipeline that meant
// rehiring by hand every week forever. A group with `autoReplace` on rehires
// its leavers at the normal training cost and lead time, but only up to what
// the fleet (incl. aircraft already training crew) needs — a shrinking airline
// is not made to replace people it no longer needs, and a GROWING one still
// hires for its new aircraft itself.
//
// It HIRES AHEAD (2026-10-17). Rehiring a leaver only after they had gone meant
// the replacement arrived a week of recruiting plus the full training lead time
// later, so the line ran (lead + 1) weeks of leavers short forever — 4% of
// pilots at 1.0× pay, still 0.8% at the 2.0× cap — with an on-time penalty and
// a "Short-handed" warning that never cleared ("2-3 staff leave every week at
// maximum wages"). So once the leavers are replaced, it also keeps COVER in the
// pipeline: the people expected to leave over that wait, at this group's pay
// and morale. Each of them graduates as someone else walks out, and the line
// sits at the requirement. Cover is topped up only while nothing else is
// missing — an open growth gap is the player's hire, exactly as before.
//
// Leavers arrive in fractions of a person (the engine works in narrowbody
// units), so they accumulate in `replaceOwed` until at least one whole person
// is owed.
//
// `relPayOf(groupId)` is pay RELATIVE to the going rate (what attrition reads).
// Solo has no going rate, so it defaults to the group's own pay.
//
// It counts aircraft whose crews are ALREADY TRAINING (2026-10-30). The gap
// used to be measured against the fleet on the ramp only, so crew hired for a
// delivery read as a SURPLUS: "already covered", nothing to replace. For the
// whole of that training wait it stopped replacing leavers and stopped topping
// up its cover, the cover drained out of the pipeline, and a few weeks after
// the new aircraft landed the line ran short until one big catch-up batch
// graduated ("auto-hiring staff does not always guarantee the staff will appear
// before leavers. I regularly see 1-2 weeks where I am short" — Discord,
// 2026-10-21). A growing airline nearly always has crew in training for
// something, so it hit this over and over. With `ahead` ({ pendingOrders,
// absWeek }) the requirement includes the deliveries landing before anyone it
// hires today could graduate (plus the recruiting queue's wait), so those
// trainees are matched to their aircraft instead of read as spare. It still
// never hires FOR those aircraft — if the player has not hired their crew the
// gap is open, and an open gap only ever gets its leavers replaced.
//
// @returns {{ group: string, bodies: number, owedAfter: number }[]} hires to make
/** Weeks between a leaver going and an auto-replacement reaching the line. */
export function crewReplaceLagWeeks(groupId) {
  return (CREW_LEAD_WEEKS[groupId] ?? 0) + 1;   // a week in the recruiting queue, then training
}

/** Cover auto-replace keeps in the pipeline: expected leavers over the lag. */
export function crewReplaceCover(groupId, need, payMultiplier, morale) {
  return Math.max(0, Number(need) || 0)
    * (1 - crewSurvival(payMultiplier, morale, crewReplaceLagWeeks(groupId)));
}

/** How far ahead auto-replace looks for deliveries whose crews are in training:
 *  the replacement lag plus however long the recruiting queue still has to run. */
export function crewReplaceHorizonWeeks(groupId, groupState, needUnits, relPay) {
  const queued = Math.max(0, Number(groupState?.recruiting) || 0);
  return crewReplaceLagWeeks(groupId) + weeksToRecruit(queued, weeklyIntakeUnits(needUnits, relPay));
}

export function autoReplacePlan(labor, fleet, typeOf, relPayOf = null, ahead = null) {
  const out = [];
  for (const g of LABOR_GROUPS) {
    const s = labor?.[g.id];
    if (!s?.autoReplace) continue;
    const per = CREW_PER_UNIT[g.id] ?? 1;
    const need = crewRequired(g.id, fleet, typeOf);
    const pay = relPayOf ? relPayOf(g.id) : (s.payMultiplier ?? 1.0);
    // Aircraft landing before a hire made today could graduate: crew already
    // training for them are THEIR crew, not a surplus (see header).
    let needAhead = need;
    if (ahead?.pendingOrders?.length) {
      const horizon = (Number(ahead.absWeek) || 0) + crewReplaceHorizonWeeks(g.id, s, need, pay);
      const landing = ahead.pendingOrders.filter(o => (Number(o?.deliverAbsWeek) || 0) <= horizon);
      if (landing.length) needAhead = crewRequired(g.id, [...(fleet ?? []), ...landing], typeOf);
    }
    // The recruiting queue is a hire already made — replacing it again would
    // pay for the same people twice.
    const gap = needAhead - crewAvailable(labor, g.id) - crewOnTheWay(labor, g.id);
    const owed = Math.min(Math.max(0, gap), (Number(s.replaceOwed) || 0) + (Number(s.lastLeavers) || 0));
    // Cover: only once the gap is closed (gap − owed ≤ 0), and only the part of
    // it not already sitting in the pipeline as a surplus over the need.
    const after = gap - owed;
    const cover = after <= 1e-9
      ? Math.max(0, crewReplaceCover(g.id, needAhead, pay, s.morale ?? 80) - Math.max(0, -after))
      : 0;
    // Whole people. While a growth gap is open, round DOWN — rounding up there
    // would slip a fraction of a person into the player's gap every week. With
    // no gap, round the cover UP: rounding it down left the line up to one
    // person under the requirement for good, and on a small airline one pilot
    // in eighty is past the reserve band ("Short-handed" for a single person).
    const bodies = after <= 1e-9 && cover > 0
      ? Math.ceil((owed + cover) * per - 1e-6)
      : Math.floor((owed + cover) * per + 1e-9);
    out.push({ group: g.id, bodies, owedAfter: Math.max(0, owed - bodies / per) });
  }
  return out;
}

// ─── Reserve staff (2026-11-11) ──────────────────────────────────────────────
//
// "I've now got a ton of crew just sitting around" (Discord, 2026-11-10, after
// buying an airline and selling its aircraft). Headcount above the requirement
// used to be invisible — the card said "fully staffed" — and FREE: the wage
// bill read the fleet, never the payroll. Spare people now have a name, a
// price and a point:
//
//   • They are RESERVE staff, paid RESERVE_PAY_RATE of a line wage.
//   • Each group has a RESERVE LEVEL the player chooses (`reserveTarget`, a
//     fraction of the requirement). "Keep me fully staffed" hires to it.
//   • Reserves lift morale (rosters with slack, leave that gets granted) and
//     on-time performance (a sick call is covered), and take the edge off
//     meltdown risk. The benefit is full at RESERVE_FULL_BENEFIT; holding more
//     than that only buys headroom for growth — a reserve is a trained crew
//     that can fly a new aircraft the week it arrives.
//   • Spare staff can be RELEASED for severance instead of carried.
//
// Applies wherever the crew pipeline runs. All of it reads the same
// requirement the wage bill and the shortfall use, so nothing is recalibrated.

/** Share of a line wage paid to staff held above the requirement. */
export const RESERVE_PAY_RATE = 0.5;
/** Highest reserve level a group can be set to (fraction of the requirement). */
export const RESERVE_TARGET_MAX = 0.20;
/** Reserve level at which the morale and reliability benefit is complete. */
export const RESERVE_FULL_BENEFIT = 0.10;
/** Morale points a full reserve adds to what pay alone buys. */
export const RESERVE_MORALE_MAX = 4;
/** On-time rate a full reserve in every flying group adds. */
export const RESERVE_OTP_MAX = 0.02;
/** Weeks of full line pay owed to each person released. */
export const RELEASE_SEVERANCE_WEEKS = 4;
/** The levels the screen offers. */
export const RESERVE_LEVELS = [0, 0.02, 0.05, 0.10, 0.15, 0.20];

/** A group's chosen reserve level, as a fraction of its requirement. */
export function reserveTarget(labor, groupId) {
  const t = Number(labor?.[groupId]?.reserveTarget);
  return Number.isFinite(t) ? Math.max(0, Math.min(RESERVE_TARGET_MAX, t)) : 0;
}

/** Trained staff above the requirement, in units. Untracked groups have none. */
export function crewSpare(labor, groupId, fleet, typeOf) {
  if (labor?.[groupId]?.headcount == null) return 0;
  return Math.max(0, crewAvailable(labor, groupId) - crewRequired(groupId, fleet, typeOf));
}

/** Spare staff as a fraction of the requirement (0 when nothing is required). */
export function crewReserveRatio(labor, groupId, fleet, typeOf) {
  const need = crewRequired(groupId, fleet, typeOf);
  return need > 0 ? crewSpare(labor, groupId, fleet, typeOf) / need : 0;
}

/** 0–1: how much of the reserve benefit a reserve of this size delivers. */
export function reserveBenefit(ratio) {
  return Math.max(0, Math.min(1, (Number(ratio) || 0) / RESERVE_FULL_BENEFIT));
}

/** Morale points a group's reserve adds to its pay-driven target. */
export function reserveMoraleBonus(labor, groupId, fleet, typeOf) {
  return RESERVE_MORALE_MAX * reserveBenefit(crewReserveRatio(labor, groupId, fleet, typeOf));
}

/** 0–1 reserve cover across the groups that fly the schedule, weighted as the
 *  on-time rate weighs them. */
export function opsReserveCover(labor, fleet, typeOf) {
  const w = OTP_MORALE_WEIGHTS;
  return Object.keys(w).reduce((s, id) =>
    s + w[id] * reserveBenefit(crewReserveRatio(labor, id, fleet, typeOf)), 0);
}

/** On-time rate added by reserve cover. */
export function reserveOtpBonus(labor, fleet, typeOf) {
  return RESERVE_OTP_MAX * opsReserveCover(labor, fleet, typeOf);
}

/**
 * What a group is billed for this week, in units: the requirement at full pay
 * plus reserves at the reserve rate. With `reserves` false (a save without the
 * crew pipeline) it is the requirement alone, exactly as before. The ONE place
 * the wage bill is sized — the tick, the crew page and Finance all read it.
 */
export function laborBillUnits(groupId, labor, fleet, typeOf, reserves = true) {
  const line = crewRequired(groupId, fleet, typeOf);
  const reserve = reserves ? crewSpare(labor, groupId, fleet, typeOf) : 0;
  return { line, reserve, billed: line + reserve * RESERVE_PAY_RATE };
}

/** Severance for releasing `units` of a group, before pay rate and era scale. */
export function releaseSeveranceBase(groupId, units) {
  const base = LABOR_GROUP_MAP[groupId]?.baseWeeklyPerAircraft ?? 0;
  return Math.max(0, Number(units) || 0) * base * RELEASE_SEVERANCE_WEEKS;
}

// ─── Keep me fully staffed ───────────────────────────────────────────────────
//
// One switch for the whole airline (state.crewAutoStaff) instead of four
// "replace leavers" boxes. Unlike auto-replace it DOES hire for growth: every
// week (and whenever the fleet or the order book grows) each group is brought
// to
//
//     requirement × (1 + reserve level)  +  cover for the people who will
//                                           leave while a hire trains
//
// where the requirement includes aircraft on order that land before a hire
// made today could reach the line: the training lead time, a week in
// recruiting, and however long the recruiting queue will take to swallow the
// hire itself — a bigger order means a bigger hire and a longer queue, so it
// has to start earlier.
//
// It never releases anyone: an airline over its level simply stops hiring and
// attrition brings it back. It spends cash at the normal training cost.
//
// @returns {{ group, bodies, replaceBodies, forDeliveries }[]} hires to make;
//   `replaceBodies` of them replace leavers and may jump the recruiting queue.
export function autoStaffPlan(labor, fleet, typeOf, relPayOf = null, ahead = null) {
  const out = [];
  const now = Number(ahead?.absWeek) || 0;
  const orders = ahead?.pendingOrders ?? [];
  for (const g of LABOR_GROUPS) {
    const s = labor?.[g.id];
    if (!s || s.headcount == null) continue;
    const per = CREW_PER_UNIT[g.id] ?? 1;
    const need = crewRequired(g.id, fleet, typeOf);
    const pay = relPayOf ? relPayOf(g.id) : (s.payMultiplier ?? 1.0);
    const intake = weeklyIntakeUnits(need, pay);
    const queued = Math.max(0, Number(s.recruiting) || 0);
    const have = crewAvailable(labor, g.id) + crewOnTheWay(labor, g.id);
    const level = 1 + reserveTarget(labor, g.id);
    const lag = crewReplaceLagWeeks(g.id);
    // Which deliveries to hire for today. Taking them a delivery week at a
    // time, soonest first: the aircraft landing by week d need a hire of some
    // size, that hire takes `lag` weeks plus its own time in the recruiting
    // queue, and if d is no further off than that, hiring for it cannot wait.
    // The furthest such d wins (and brings every earlier delivery with it).
    // Working outward from today instead would miss a big order just beyond
    // the training window until its queue time had already made it late.
    let needAhead = need;
    let landingCount = 0;
    const weeks = [...new Set(orders.map(o => Number(o?.deliverAbsWeek) || 0).filter(w => w > 0))].sort((x, y) => x - y);
    for (const d of weeks) {
      const landing = orders.filter(o => (Number(o?.deliverAbsWeek) || 0) <= d);
      const needAt = crewRequired(g.id, [...(fleet ?? []), ...landing], typeOf);
      const gap = Math.max(0, needAt * level - have);
      const reach = lag + weeksToRecruit(Math.max(0, queued + gap - intake), intake);
      if (d - now <= reach) { needAhead = needAt; landingCount = landing.length; }
    }
    const target = needAhead * level;
    const want = target + crewReplaceCover(g.id, target, pay, s.morale ?? 80) - have;
    const bodies = want > 1e-9 ? Math.ceil(want * per - 1e-6) : 0;
    if (bodies < 1) continue;
    const leavers = Math.ceil(Math.max(0, Number(s.lastLeavers) || 0) * per - 1e-6);
    out.push({
      group: g.id, bodies,
      replaceBodies: Math.min(bodies, leavers),
      // Hiring beyond today's level means an aircraft on order is the reason.
      forDeliveries: needAhead > need + 1e-9 && have < target ? landingCount : 0,
    });
  }
  return out;
}

/**
 * One-click hire for a player NOT using "Keep me fully staffed": what every
 * group needs to reach its level for the fleet and the aircraft arriving inside
 * its training window. Same sums as autoStaffPlan, so the button and the switch
 * can never disagree.
 */
export function crewHireAllPlan(labor, fleet, typeOf, relPayOf = null, ahead = null) {
  const plan = autoStaffPlan(labor, fleet, typeOf, relPayOf, ahead);
  const cost = plan.reduce((s, p) => s + crewHireCost(p.group, crewUnitsForBodies(p.group, p.bodies)), 0);
  return { hires: plan, cost };
}

// ─── Release staff above my reserve level automatically ──────────────────────
//
// The other half of "Keep me fully staffed" (2026-11-11). Attrition is ~0.4% a
// week, so an airline that cuts an aircraft carries its crews on reserve pay
// for years unless someone presses Release — in the bot lab, one retired
// aircraft in five was 16% of the wage bill. With `state.crewAutoRelease` on,
// the week's end releases each group down to
//
//     (fleet + every aircraft on order) × (1 + reserve level)
//       + the cover Keep me fully staffed keeps for leavers   + one person
//
// at the normal severance. The cover and the spare person mean the two
// switches can never fight: nothing it hires is ever over this line. Aircraft
// on order keep their crews however far out they are, and only trained staff
// on the line are released — never anyone in training or being recruited.
//
// @returns {{ group: string, bodies: number }[]}
export function autoReleasePlan(labor, fleet, typeOf, pendingOrders = [], relPayOf = null) {
  const out = [];
  for (const g of LABOR_GROUPS) {
    const s = labor?.[g.id];
    if (!s || s.headcount == null) continue;
    const per = CREW_PER_UNIT[g.id] ?? 1;
    const book = crewRequiredForOrderBook(g.id, fleet, pendingOrders ?? [], typeOf) * (1 + reserveTarget(labor, g.id));
    const pay = relPayOf ? relPayOf(g.id) : (s.payMultiplier ?? 1.0);
    const keep = book + crewReplaceCover(g.id, book, pay, s.morale ?? 80);
    const bodies = Math.floor((crewAvailable(labor, g.id) - keep) * per + 1e-9) - 1;
    if (bodies >= 1) out.push({ group: g.id, bodies });
  }
  return out;
}
