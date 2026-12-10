import { Glyph, GlyphLabel } from './Icons.jsx';
import OutOfRangeBadge from './OutOfRangeBadge.jsx';
import { useConfirm } from './ConfirmModal.jsx';
import { useState, useMemo, useEffect, useRef, Fragment } from 'react';
import { useGame, frequencyChangeBlockReason, peakSlotsUsedAt, slotCapAt, planBulkFrequencyBatched } from '../store/GameContext.jsx';
import RouteDetail from './RouteDetail.jsx';
import AirportLink from './AirportLink.jsx';
import CargoRoutesList, { FreightBadge, PassengerBadge } from './CargoRoutesList.jsx';
import CargoRoutePlanner from './CargoRoutePlanner.jsx';
import TagRoutePlanner from './TagRoutePlanner.jsx';
import { AIRPORTS, getAirport, getRegion, REGIONS } from '../data/airports.js';
import { checkRouteRestrictions } from '../data/airportRestrictions.js';
import { groundedTitle } from '../data/maintenance.js';
import { routeLaunchCost } from '../data/overhead.js';
import AddGateButton from './AddGateButton.jsx';
import AirportSelect from './AirportSelect.jsx';
import { getAircraftType } from '../data/aircraft.js';
import { isReserve } from '../data/reserve.js';
import ReserveNotice, { reserveOptionTag } from './ReserveNotice.jsx';
import { CATERING_LEVELS, CATERING_LEVEL_ORDER } from '../data/catering.js';
import { normalizeCateringRef, cateringRefName, planRef } from '../data/cateringPlans.js';
import CateringSelector from './CateringSelector.jsx';
import InfoTip from './InfoTip.jsx';
import Callout from './Callout.jsx';
import ReassignRouteButton from './ReassignRouteButton.jsx';
import {
  allocateFixedCosts, pairEconomics, routeProfit, breakEvenLoad,
  PROFIT_LABELS, PROFIT_SHORT, PROFIT_HELP,
  BASIS_CONTRIBUTION, BASIS_FULL, loadProfitBasis, saveProfitBasis,
} from '../utils/routeEconomics.js';
import { consumeNavFilter } from '../utils/navIntent.js';
import { useToast } from './ToastSystem.jsx';
import NumberStepper from './NumberStepper.jsx';
import RouteFrequencyControls, { FREQ_MODES, MAX_FREQ_UI, FrequencyPlanSummary } from './FrequencyControls.jsx';
import { projectWeek } from '../utils/financeProjection.js';
import { projectRouteAddition, rivalSpecsFor } from '../../packages/engine/src/models/pairShare.js';
import { skippedRouteForecast } from '../utils/skippedRouteForecast.js';
import FareEditor, { CLASS_ORDER, CLASS_LABELS, CLASS_COLORS, referenceClassPrices } from './FareEditor.jsx';
import {
  distanceKm, referencePrice, simulateRoute, formatMoney, formatPercent,
  weeklyBlockHours, blockTimeHours, maxFrequency, maxWeeklyBlockHoursFor, MIN_SPARE_BLOCK_HOURS,
  routeDistanceKm, currentGameDate, effectiveRangeKm,
  isMultiStop, simulateTagRoute, routeStops, routeBlockHours, routeLandingFee,
  maxClassPrice, isRouteActive, routeActiveMonths, fleetAvgUtilization,
  buildEventDemandModel, committedPeakBlockHours, committedPeakBlockHoursIn, blockHourFit,
  stateLoungeFields, stateGroundHandlingFields, stateCateringFields, stateCateringCapReport, stateCateringKitchenReport,
  routePairKey,
} from '../utils/simulation.js';
import { rivalIndexFor } from '../models/network.js';
import { peakHoursOf, peakLandingFee } from '../models/peakHours.js';
import { bulkFareCliffPreview, networkFareCliff, fareCliffRatio, fareCliffRatioMax, fareCliffDropPct, cliffFaresFor, faresTrimmedUnderCliff, FARE_CLIFF_TRIM_MARGIN } from '../models/fareCliff.js';
import { tailRoutesIn, tailCommitted } from '../utils/tailRoutes.js';

import { fmtFt, fmtKm } from '../utils/units.js';
import { SeasonalFaresModal, RouteSeasonControl } from './SeasonalFares.jsx';
// ─── Remembered view settings ────────────────────────────────────────────────
// How the player likes this page laid out: the card sort, the table's sort
// column + direction, and Table vs Cards when they've picked one. Kept in
// localStorage (per browser, like the profit basis) because component state
// doesn't survive leaving the tab — and advancing the week lands on the
// Dashboard, so the page was rebuilt every week back on "Profit" (Discord
// 2026-10-13). On a phone a backgrounded tab is often discarded too, which
// loses everything that isn't stored.
const ROUTES_VIEW_KEY  = 'routes_view_prefs_v1';
const CARD_SORTS       = ['profit', 'revenue', 'load', 'quality', 'distance', 'hours', 'runway'];
const TABLE_SORT_COLS  = ['route', 'dist', 'hours', 'runway', 'freq', 'load', 'quality', 'pax', 'rev', 'profit', 'margin'];

export function loadRoutesViewPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(ROUTES_VIEW_KEY) || '{}') || {};
    return {
      sortBy:   CARD_SORTS.includes(raw.sortBy) ? raw.sortBy : 'profit',
      tableCol: TABLE_SORT_COLS.includes(raw.tableCol) ? raw.tableCol : 'profit',
      tableDir: raw.tableDir === 'asc' ? 'asc' : 'desc',
      // null = never chosen: fall back to the screen-size default.
      viewMode: raw.viewMode === 'table' || raw.viewMode === 'cards' ? raw.viewMode : null,
    };
  } catch (_) {
    return { sortBy: 'profit', tableCol: 'profit', tableDir: 'desc', viewMode: null };
  }
}

export function saveRoutesViewPrefs(patch) {
  try {
    let cur = {};
    try { cur = JSON.parse(localStorage.getItem(ROUTES_VIEW_KEY) || '{}') || {}; } catch (_) {}
    localStorage.setItem(ROUTES_VIEW_KEY, JSON.stringify({ ...cur, ...patch }));
  } catch (_) {}
}

const SEASON_MONTH_ABBR = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Stable empty-hub reference so the airport-filter memo doesn't re-run every
// render on saves that predate hubs.
const EMPTY_HUBS = {};
const NO_CARGO = [];

// ── Tail lookup ──────────────────────────────────────────────────────────────
// `fleet.find(a => a.id === route.aircraftId)` is O(fleet), and this page ran it
// once per route inside groupsWithStats AND again inside every card and expanded
// row — ~60,000 linear scans per render at 250 routes, repeated on every poll.
// Keyed on the fleet array's identity, the same WeakMap contract rivalIndexFor
// and the projection cache already run on: a new fleet array rebuilds it, an
// unchanged one is free.
const FLEET_INDEX = new WeakMap();
function tailsById(fleet = []) {
  let m = FLEET_INDEX.get(fleet);
  if (!m) { m = new Map(fleet.map(a => [a.id, a])); FLEET_INDEX.set(fleet, m); }
  return m;
}

// 2.75 → "2h 45m" — the Hours column and its tooltip.
function formatHours(h) {
  const mins = Math.round((h ?? 0) * 60);
  const hh = Math.floor(mins / 60), mm = mins % 60;
  return hh > 0 ? `${hh}h ${String(mm).padStart(2, '0')}m` : `${mm}m`;
}

const SEASON_PRESETS = [
  { id: 'year',   label: 'Year-round', months: null },
  { id: 'summer', label: 'Summer', months: [6, 7, 8, 9] },
  { id: 'winter', label: 'Winter', months: [12, 1, 2, 3] },
];

// Month-window picker used in the add-route form (counter-seasonal reassignment path).
function FormSeasonPicker({ value, onChange, currentMonth }) {
  const selected = new Set(value?.months ?? []);
  const isYearRound = !value || selected.size === 0;
  const toggleMonth = (m) => {
    const next = new Set(selected);
    next.has(m) ? next.delete(m) : next.add(m);
    onChange(next.size === 0 ? null : { months: [...next].sort((a, b) => a - b) });
  };
  return (
    <div style={{ marginBottom: 14 }}>
      <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 5 }}>
        Operating window
        <InfoTip text="Restrict this route to certain months. Off-season it's dormant (no revenue or cost) and frees its aircraft and slots for a counter-seasonal route. Resuming each season costs 1/3 of launch; gate fees bill year-round." />
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
        {SEASON_PRESETS.map(p => {
          const active = (p.months === null && isYearRound) ||
            (p.months && !isYearRound && p.months.length === selected.size && p.months.every(m => selected.has(m)));
          return (
            <button key={p.id} type="button" className={`btn ${active ? 'btn-primary' : 'btn-ghost'}`}
              style={{ padding: '3px 10px', fontSize: 11 }}
              onClick={() => onChange(p.months ? { months: [...p.months] } : null)}>
              {p.label}
            </button>
          );
        })}
      </div>
      <div style={{ display: 'flex', gap: 3, flexWrap: 'wrap' }}>
        {Array.from({ length: 12 }, (_, i) => i + 1).map(m => {
          const on = !isYearRound && selected.has(m);
          return (
            <button key={m} type="button" onClick={() => toggleMonth(m)}
              style={{
                width: 30, height: 26, fontSize: 11, borderRadius: 5, cursor: 'pointer',
                border: m === currentMonth ? '2px solid var(--accent)' : '1px solid var(--border)',
                background: on ? 'var(--accent)' : 'transparent',
                color: on ? '#fff' : 'var(--text-muted)', fontWeight: on ? 700 : 400,
              }}>
              {SEASON_MONTH_ABBR[m].slice(0, 1)}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// Compact badge shown on seasonal routes: green "Seasonal" when operating this
// month, grey "Dormant" (with resume month) when out of season.
function SeasonBadge({ route, month }) {
  if (!route?.season) return null;
  const active = isRouteActive(route, month);
  const months = routeActiveMonths(route);
  // Next active month (for the dormant resume hint)
  let resume = months[0];
  for (let i = 0; i < 12; i++) {
    const m = ((month - 1 + i) % 12) + 1;
    if (months.includes(m)) { resume = m; break; }
  }
  const style = {
    fontSize: 9, fontWeight: 700, padding: '1px 5px', borderRadius: 3,
    textTransform: 'uppercase', letterSpacing: '.04em',
    background: active ? 'rgba(63,185,80,0.15)' : 'rgba(139,148,158,0.15)',
    color: active ? 'var(--green)' : 'var(--text-muted)',
    border: `1px solid ${active ? 'rgba(63,185,80,0.3)' : 'rgba(139,148,158,0.3)'}`,
  };
  return (
    <span style={style} title={`Operates: ${months.map(m => SEASON_MONTH_ABBR[m]).join(', ')}`}>
      <Glyph e="🗓" /> {active ? 'Seasonal' : `Dormant · ${SEASON_MONTH_ABBR[resume]}`}
    </span>
  );
}

// ─── Route grouping ───────────────────────────────────────────────────────────

/**
 * Group route records by city pair, direction-agnostic.
 * JFK→ORD and ORD→JFK are the same physical service (the sim already handles
 * both directions internally), so they collapse into one card.
 * The display uses the direction of the first route added.
 */
function groupRoutes(routes) {
  const map = {};
  for (const r of routes) {
    const [a, b] = [r.origin, r.destination].sort();
    const key = `${a}-${b}`;
    if (!map[key]) map[key] = { key, origin: r.origin, destination: r.destination, routes: [] };
    map[key].routes.push(r);
  }
  return Object.values(map);
}

// ─── Main page ────────────────────────────────────────────────────────────────

export default function Routes() {
  const { state, dispatch } = useGame();
  const confirm = useConfirm();
  const addToast = useToast();
  // NO_CARGO, not `= []`: a fresh empty array every render is a new dependency
  // every render, and fixedByRoute → groupsWithStats (every pair's economics)
  // used to recompute on every keystroke for any airline without freight.
  const { fleet, routes, hub, pendingOrders = [], cargoRoutes = NO_CARGO } = state;
  const bhCap = maxWeeklyBlockHoursFor(state);

  // Bulk pricing: explicit card selection + the occupancy-filter modal
  const [selectedKeys, setSelectedKeys] = useState(() => new Set());
  const [showBulkModal, setShowBulkModal] = useState(false);

  // Detail view: null = list, { origin, destination } = route detail page
  const [detailPair, setDetailPair] = useState(null);

  // Form mode: null = hidden; { origin, destination } = "add flights" to existing pair;
  // 'new' = open brand-new route
  const [formMode, setFormMode] = useState(null);

  // Search / filter / sort
  const [search,    setSearch]    = useState('');
  const [sortBy,    setSortByState] = useState(() => loadRoutesViewPrefs().sortBy);
  const setSortBy = (v) => { setSortByState(v); saveRoutesViewPrefs({ sortBy: v }); };

  // Which profit this screen means. Persisted and shared with the Dashboard via
  // utils/routeEconomics.js, so the alert that says "4 loss-making city pairs"
  // and the filter it links to are counting the same thing — they weren't.
  const [profitBasis, setProfitBasis] = useState(loadProfitBasis);
  const changeBasis = (b) => { setProfitBasis(b); saveProfitBasis(b); };
  const [filterTab, setFilterTab] = useState('all');

  // Arriving from a Dashboard alert ("3 loss-making routes") lands on that
  // filter rather than on the unfiltered list; see utils/navIntent.js.
  useEffect(() => {
    const nav = consumeNavFilter('routes');
    if (nav?.filterTab) setFilterTab(nav.filterTab);
  }, []);

  // Extra scoping filters for large networks
  const [regionFilter,  setRegionFilter]  = useState('all'); // route touches this region
  const [acTypeFilter,  setAcTypeFilter]  = useState('all'); // aircraft type id
  const [haulFilter,    setHaulFilter]    = useState('all'); // short | medium | long
  const [airportFilter, setAirportFilter] = useState('all'); // route touches this airport (either end)

  // Passenger vs Freight view
  const [typeFilter, setTypeFilter] = useState('all');

  // Freight planner toggle (inline "Open Freight Route" form in the Freight view)
  const [showCargoForm, setShowCargoForm] = useState(false);
  // The lane the freight planner opens on when it was launched from a route's
  // "+ Add Freighter" rather than from the header button (null = blank planner).
  const [cargoAddLane, setCargoAddLane] = useState(null);

  // "Add an aircraft to this rotation": the stop chain of the multi-stop route
  // being reinforced, or null. Single-leg pairs get the same affordance through
  // formMode; a rotation is a chain, not a pair, so it needs its own.
  const [tagAddStops, setTagAddStops] = useState(null);

  // Bulk frequency modal (header button). Declared after tagAddStops: a test
  // seeds the useState slots above by position.
  const [showFreqModal, setShowFreqModal] = useState(false);
  // Seasonal fares modal (models/seasonalFares.js). Kept after tagAddStops:
  // tools/multistop-add-aircraft-placement-test seeds Routes' hooks by position.
  const [showSeasonModal, setShowSeasonModal] = useState(false);

  // View mode: 'table' (default — scales to hundreds of routes) | 'cards'
  const [viewMode, setViewModeState] = useState(() => {
    // A Table/Cards choice the player has made wins over the default.
    const saved = loadRoutesViewPrefs().viewMode;
    if (saved) return saved;
    // Phones default to the card view: the wide compare table is unwieldy
    // on a narrow screen and cards are touch-friendly. Desktop unchanged.
    try { return window.matchMedia('(max-width: 640px)').matches ? 'cards' : 'table'; }
    catch { return 'table'; }
  });

  // How many CARDS are on screen. The table has always paged (TABLE_PAGE_SIZE);
  // the card branch rendered every group, and phones are the ones that get the
  // card branch — so the smallest device was handed the only unbounded list on
  // the page. At 246 routes that was 2.6 MB of DOM and, on a phone, enough
  // memory pressure for WebKit to discard the tab and reload it (reported as
  // "the routes page is triggering a constant page refresh", Discord 2026-09-13).
  const [shownCards, setShownCards] = useState(CARD_PAGE_SIZE);
  const setViewMode = (v) => { setViewModeState(v); saveRoutesViewPrefs({ viewMode: v }); };

  // Hours committed to a tail at its BUSIEST month — the quantity the cap
  // governs — including any routes a reserve is currently covering for it.
  // Counting only what it flies today made an out-of-service tail read as free.
  //
  // Each tail's committed hours is a walk of the whole schedule, so asking it
  // per tail on every render was O(fleet × routes) — paid on every keystroke
  // in the search box and every poll. Computed once per network instead.
  const { availableFleet, spareFleet } = useMemo(() => {
    // …and each tail is asked about its OWN routes (tailRoutes.js), not handed
    // the whole tables to search: that search was fleet × routes again, half a
    // second to open this page at 4,900 tails and 4,000 routes.
    const used = new Map(fleet.map(a => {
      const mine = tailRoutesIn(routes, state.cargoRoutes, a.id);
      return [a.id, committedPeakBlockHours(a.id, getAircraftType(a.typeId), mine.pax, mine.cargo)];
    }));
    return {
      availableFleet: fleet.filter(a => used.get(a.id) < bhCap),
      // An airframe only counts as having "spare hours" if there's enough left to
      // actually absorb another sector — 1h free is not spare capacity in any
      // meaningful sense (see MIN_SPARE_BLOCK_HOURS in simulation.js).
      spareFleet: fleet.filter(a => a.status !== 'idle' && (bhCap - used.get(a.id)) > MIN_SPARE_BLOCK_HOURS),
    };
  }, [fleet, routes, state.cargoRoutes, bhCap]);
  // Reserves stand by on purpose — they aren't part of the "idle, earning
  // nothing" nudge (Fleet tab has a Reserve chip for them).
  const idleCount      = fleet.filter(a => a.status === 'idle' && !isReserve(a)).length;
  const reserveCount   = fleet.filter(a => isReserve(a)).length;

  // Tag (multi-stop) routes are rendered in their own section; single-leg routes
  // collapse into direction-agnostic city-pair groups as before. Memoised on the
  // routes array so the memos below keyed on them hold still between renders.
  const { tagRoutes, routeGroups } = useMemo(() => ({
    tagRoutes:   routes.filter(isMultiStop),
    routeGroups: groupRoutes(routes.filter(r => !isMultiStop(r))),
  }), [routes]);

  // ── Single source of truth ──────────────────────────────────────────────────
  // Every per-route number on this screen (cards, filters, detail page) must come
  // from the SAME canonical engine projection the Finance tab uses. Re-simulating
  // standalone here ignores competitor encroachment, labor, fuel and revenue
  // boosts, which made routes look profitable on the Routes screen while Finance
  // correctly showed them losing money.
  const gd = currentGameDate(state);
  const proj = useMemo(() => projectWeek(state), [state]);
  const rrById = useMemo(() => {
    const m = {};
    for (const rr of proj.report?.routeResults ?? []) m[rr.routeId] = rr;
    return m;
  }, [proj]);

  // Authoritative per-route result. Prefer the engine's routeResult (includes
  // encroachment, marketing/loyalty lifts, landing fees). Routes the engine skips
  // (grounded or dormant-seasonal) aren't in the report, so fall back to a
  // standalone sim run with the same labor + fuel the engine used.
  //
  // Both fallback inputs below describe the WHOLE NETWORK, not the route being
  // priced, so they are the same answer for every route on the page. They used
  // to be rebuilt INSIDE engineResultFor, which meant a fresh whole-fleet
  // utilisation scan (and a fresh event model) for every dormant or grounded
  // route — 27 ms per pass at 246 routes, paid again on every render, and every
  // rival-overlay poll causes a render.
  const fallbackAvgUtil = useMemo(
    () => fleetAvgUtilization(state.fleet ?? [], [...(state.routes ?? []), ...(state.cargoRoutes ?? [])]),
    [state.fleet, state.routes, state.cargoRoutes],
  );
  const fallbackEventMult = useMemo(
    () => buildEventDemandModel(state.activeEvents).multFor,
    [state.activeEvents],
  );
  const engineResultFor = (route, aircraft) => {
    if (!aircraft) return null;
    const rr = rrById[route.id];
    if (rr) return rr;
    const avgUtil = fallbackAvgUtil;
    const evMult  = fallbackEventMult(route.origin, route.destination);
    // One fallback for every screen (utils/skippedRouteForecast.js): rivals,
    // ancillaries and the world/cycle demand multiplier included.
    return skippedRouteForecast(state, route, aircraft,
      { gameDate: gd, fuelMultiplier: proj.fuelMultiplier, avgUtilization: avgUtil, eventMult: evMult });
  };

  // Each route's share of its aircraft's weekly lease + maintenance. The engine
  // attaches the FULL per-aircraft cost to every one of that tail's results, so
  // summing it per route double-counts a plane serving several pairs.
  //
  // utils/routeEconomics.js owns the split now, for two reasons. It splits by
  // BLOCK-HOURS rather than departures — lease and maintenance are bought by
  // time, and charging a 1h shuttle the same as a 12h long-haul on the same
  // airframe made short routes look like losers. And it counts FREIGHT lanes in
  // the denominator, so a mixed-use tail stops dumping its whole ownership cost
  // on the passenger side while its freight flies for free.
  const fixedByRoute = useMemo(
    () => allocateFixedCosts({ routes, cargoRoutes, fleet, resultsById: rrById }),
    [routes, cargoRoutes, fleet, rrById],
  );

  // Per-group stats for filtering + sorting
  const groupsWithStats = useMemo(() => routeGroups.map(group => {
    const sims = group.routes.map(route => {
      const ac     = tailsById(fleet).get(route.aircraftId);
      const result = engineResultFor(route, ac);
      return { route, result };
    });
    // True cost = variable operating cost + landing fee + the aircraft's own weekly
    // lease + maintenance (allocated per route by frequency). This makes PROFIT/WK
    // and MARGIN a fully-loaded operating profit instead of a contribution margin
    // that used to flatter thin, half-empty routes (a plane at 42% load could show
    // 62% "margin" because its ownership cost never touched the route P&L).
    const econ         = pairEconomics(sims, fixedByRoute);
    const totalRevenue = econ.revenue;
    const totalOpCost  = econ.direct;
    const totalFixed   = econ.fixed;
    const totalCost    = totalOpCost + totalFixed;
    const totalProfit  = econ.profitFor(profitBasis);
    const totalPax     = sims.reduce((s, { result }) => s + (result?.passengers ?? 0), 0);
    const totalSeats   = sims.reduce((s, { result }) => s + (result?.configuredSeatsOneWay ?? 0), 0);
    const avgLoad = totalSeats > 0 ? totalPax / totalSeats : 0;  // totalPax is one-way; totalSeats is configured one-way capacity
    const distance = sims[0]?.result?.distance ?? 0;

    // Per-class occupancy across every aircraft on the pair: sum one-way pax and
    // weekly one-way capacity per cabin, then divide. classSummary[cls].seats is
    // per-flight, so weekly capacity = seats × that aircraft's frequency.
    // classLoads[cls] is null when the pair has no seats in that cabin, so the
    // filter can skip it rather than treat it as 0%.
    const classPax = { economy: 0, premiumEconomy: 0, businessClass: 0, firstClass: 0 };
    const classCap = { economy: 0, premiumEconomy: 0, businessClass: 0, firstClass: 0 };
    for (const { route, result } of sims) {
      const cs = result?.classSummary;
      if (!cs) continue;
      const freq = route.weeklyFrequency ?? 1;
      for (const cls of Object.keys(classPax)) {
        classPax[cls] += cs[cls]?.passengers ?? 0;
        classCap[cls] += (cs[cls]?.seats ?? 0) * freq;
      }
    }
    const classLoads = {};
    for (const cls of Object.keys(classPax)) {
      classLoads[cls] = classCap[cls] > 0 ? classPax[cls] / classCap[cls] : null;
    }

    // Status + scoping metadata (drives the health chips and the region /
    // aircraft-type / haul filters in the table view).
    const acs = group.routes.map(r => tailsById(fleet).get(r.aircraftId)).filter(Boolean);
    const hasOutOfRange = group.routes.some(r => r.rangeStranded);
    const hasDisrupted = acs.some(a => a.status === 'grounded') || hasOutOfRange;
    const hasDormant   = group.routes.some(r => r.season && !isRouteActive(r, gd.month));
    const regions = new Set([
      getRegion(getAirport(group.origin)?.country),
      getRegion(getAirport(group.destination)?.country),
    ]);
    const typeIds   = new Set(acs.map(a => a.typeId));
    const margin    = econ.marginFor(profitBasis);
    const totalFreq = group.routes.reduce((s, r) => s + r.weeklyFrequency, 0);

    // Hours (Discord, Barca 2026-10-16: "sortable hours and runway length").
    // Block time of one flight — flying plus the turnaround, the unit the weekly
    // block-hour cap counts — on the slowest type flying the pair, and the week's
    // total across every tail on it.
    const pairKm = routeDistanceKm(group.origin, group.destination);
    let blockHrs = null, weeklyBlockHrs = 0;
    for (const r of group.routes) {
      const t = getAircraftType(tailsById(fleet).get(r.aircraftId)?.typeId);
      if (!t) continue;
      const one = blockTimeHours(pairKm, t, r);
      if (blockHrs == null || one > blockHrs) blockHrs = one;
      weeklyBlockHrs += routeBlockHours(r, t, r.weeklyFrequency);
    }
    // Runway: the SHORTER of the two ends — the one that decides what can fly it.
    const rwO = getAirport(group.origin)?.runwayFt, rwD = getAirport(group.destination)?.runwayFt;
    const runwayFt = rwO && rwD ? Math.min(rwO, rwD) : (rwO || rwD || null);
    const runwayAt = rwO && rwD ? (rwO <= rwD ? group.origin : group.destination) : (rwO ? group.origin : rwD ? group.destination : null);

    // Seat-weighted engine quality score across the aircraft on this pair —
    // same number the demand model competes with (null if no result carries one,
    // e.g. every aircraft grounded).
    const qSims   = sims.filter(({ result }) => result?.qualityScore != null);
    const qSeats  = qSims.reduce((s, { result }) => s + (result.configuredSeatsOneWay || 1), 0);
    const quality = qSims.length > 0
      ? qSims.reduce((s, { result }) => s + result.qualityScore * (result.configuredSeatsOneWay || 1), 0) / qSeats
      : null;

    return {
      ...group, totalProfit, totalRevenue, totalPax, avgLoad, distance, classLoads,
      hasDisrupted, hasOutOfRange, hasDormant, regions, typeIds, margin, totalFreq, quality,
      totalOpCost, totalFixed, econ, blockHrs, weeklyBlockHrs, runwayFt, runwayAt,
    };
  }), [routes, fleet, rrById, fixedByRoute, profitBasis]); // eslint-disable-line react-hooks/exhaustive-deps

  // Aircraft types present across all groups (for the type filter dropdown).
  // NOTE: must stay above the detailPair early-return — hooks can't be conditional.
  const typesInUse = useMemo(() => {
    const ids = new Set();
    for (const g of groupsWithStats) for (const t of g.typeIds) ids.add(t);
    return [...ids].map(id => ({ id, name: getAircraftType(id)?.name ?? id }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [groupsWithStats]);

  // Every airport the network touches, for the "Airport:" dropdown. Counts cover
  // passenger city pairs + multi-stop legs + freight routes, so the number matches
  // everything the filter will reveal across the three sections of this screen.
  // Hubs sort to the top (highest tier first) so "routes out of my JFK hub" is the
  // first thing in the list; everything else sorts by how busy it is.
  // NOTE: must stay above the detailPair early-return — hooks can't be conditional.
  const hubs = state.hubs ?? EMPTY_HUBS;
  const airportsInUse = useMemo(() => {
    const counts = {};
    const bump = (code) => { if (code) counts[code] = (counts[code] ?? 0) + 1; };
    for (const g of routeGroups) { bump(g.origin); bump(g.destination); }
    for (const r of tagRoutes) for (const code of new Set(routeStops(r))) bump(code);
    for (const r of cargoRoutes) { bump(r.origin); bump(r.destination); }
    return Object.entries(counts)
      .map(([code, count]) => ({
        code,
        count,
        city: getAirport(code)?.city ?? '',
        hubTier: hubs[code] ? (hubs[code].tier ?? 0) : null,
      }))
      .sort((a, b) => {
        const aHub = a.hubTier != null, bHub = b.hubTier != null;
        if (aHub !== bHub) return aHub ? -1 : 1;
        if (aHub && bHub && a.hubTier !== b.hubTier) return b.hubTier - a.hubTier;
        if (a.count !== b.count) return b.count - a.count;
        return a.code.localeCompare(b.code);
      });
  }, [routeGroups, tagRoutes, cargoRoutes, hubs]);

  // Hub quick-chips: one click to scope the whole screen to a hub.
  const hubChips = airportsInUse.filter(a => a.hubTier != null);

  // Pairs priced past the demand cliff right now (restricted worlds only).
  // Above the detail early-return: hooks must run on every render.
  // Each flagged cabin carries `costing` — whether the cliff is actually costing
  // it passengers this week, read off the same projection the route table shows.
  const overCliff = useMemo(
    () => networkFareCliff(state, { routeResults: proj.report?.routeResults ?? [] }),
    [state.routes, state.routePricing, state.fleet, proj]); // eslint-disable-line react-hooks/exhaustive-deps
  // Same key as groupRoutes (sorted "A-B"), for the "Past cliff" filter tab.
  const overCliffKeys = useMemo(() => new Set(overCliff.map(p => p.key)), [overCliff]);

  // If a route detail is selected, render that instead of the list
  if (detailPair) {
    return (
      <RouteDetail
        origin={detailPair.origin}
        dest={detailPair.destination}
        rrById={rrById}
        onBack={() => setDetailPair(null)}
      />
    );
  }

  // Search
  const searchTerm = search.trim().toLowerCase();
  const afterSearch = searchTerm
    ? groupsWithStats.filter(g => {
        const oa = getAirport(g.origin);
        const da = getAirport(g.destination);
        return (
          g.origin.toLowerCase().includes(searchTerm) ||
          g.destination.toLowerCase().includes(searchTerm) ||
          oa?.city.toLowerCase().includes(searchTerm) ||
          da?.city.toLowerCase().includes(searchTerm)
        );
      })
    : groupsWithStats;

  // Scoping filters (applied before the status tabs so tab counts reflect scope)
  const haulOf = (d) => d < 1500 ? 'short' : d <= 4500 ? 'medium' : 'long';
  const afterScope = afterSearch.filter(g => {
    if (regionFilter !== 'all' && !g.regions.has(regionFilter)) return false;
    if (acTypeFilter !== 'all' && !g.typeIds.has(acTypeFilter)) return false;
    if (haulFilter   !== 'all' && haulOf(g.distance) !== haulFilter) return false;
    // Direction-agnostic: a pair matches if the airport is at EITHER end, since
    // JFK→ORD and ORD→JFK collapse into one group and both are "routes from JFK".
    if (airportFilter !== 'all' && g.origin !== airportFilter && g.destination !== airportFilter) return false;
    return true;
  });

  // Multi-stop routes get the same airport scoping — a tag route counts as
  // touching the airport if it's any stop on the chain, not just the endpoints.
  const visibleTagRoutes = airportFilter === 'all'
    ? tagRoutes
    : tagRoutes.filter(r => routeStops(r).includes(airportFilter));

  // Tab counts (based on scoped results, not status-filtered, so each tab shows a sensible number)
  const tabCounts = {
    all:          afterScope.length,
    profitable:   afterScope.filter(g => g.totalProfit >= 0).length,
    unprofitable: afterScope.filter(g => g.totalProfit < 0).length,
    lowload:      afterScope.filter(g => g.avgLoad < 0.5).length,
    disrupted:    afterScope.filter(g => g.hasDisrupted).length,
    dormant:      afterScope.filter(g => g.hasDormant).length,
    cliff:        afterScope.filter(g => overCliffKeys.has(g.key)).length,
  };

  // Status filter
  const afterFilter = afterScope.filter(g => {
    if (filterTab === 'profitable')   return g.totalProfit >= 0;
    if (filterTab === 'unprofitable') return g.totalProfit < 0;
    if (filterTab === 'lowload')      return g.avgLoad < 0.5;
    if (filterTab === 'disrupted')    return g.hasDisrupted;
    if (filterTab === 'dormant')      return g.hasDormant;
    if (filterTab === 'cliff')        return overCliffKeys.has(g.key);
    return true;
  });

  // Sort (cards view only — the table sorts by its own column headers)
  const visibleGroups = [...afterFilter].sort((a, b) => {
    if (sortBy === 'revenue')  return b.totalRevenue - a.totalRevenue;
    if (sortBy === 'load')     return b.avgLoad      - a.avgLoad;
    if (sortBy === 'quality')  return (b.quality ?? -1) - (a.quality ?? -1);
    if (sortBy === 'distance') return b.distance     - a.distance;
    if (sortBy === 'hours')    return (b.blockHrs ?? -1) - (a.blockHrs ?? -1);
    // Shortest runway first: the question is "which of my routes need a short-field jet?"
    if (sortBy === 'runway')   return (a.runwayFt ?? Infinity) - (b.runwayFt ?? Infinity);
    return b.totalProfit - a.totalProfit; // default
  });

  // Groups the player has explicitly ticked (across the full list, not just the
  // current filter view, so a selection survives a filter change).
  const selectedGroups = groupsWithStats.filter(g => selectedKeys.has(g.key));

  async function handleClose(routeId) {
    if (await confirm({ title: 'Remove this aircraft from the route?', body: 'It will be freed for other assignments.', danger: true, confirmLabel: 'Remove' })) {
      dispatch({ type: 'CLOSE_ROUTE', routeId });
    }
  }

  function handlePriceChange(routeId, value) {
    const price = parseInt(value, 10);
    if (!isNaN(price) && price > 0) {
      dispatch({ type: 'UPDATE_TICKET_PRICE', routeId, ticketPrice: price });
    }
  }

  // Apply a per-class % fare change to a set of route groups (one dispatch covers
  // every aircraft on each pair). `pctRaw` maps class → string from the % inputs.
  function applyPctToGroups(groupsToAdjust, pctRaw) {
    const pct = {};
    for (const [cls, v] of Object.entries(pctRaw ?? {})) {
      const n = parseFloat(v);
      if (!isNaN(n) && n !== 0) pct[cls] = n;
    }
    const routeIds = groupsToAdjust.flatMap(g => g.routes.map(r => r.id));
    if (routeIds.length === 0 || Object.keys(pct).length === 0) return;
    dispatch({ type: 'BULK_ADJUST_PRICING', routeIds, pct });
    const parts = Object.entries(pct).map(([cls, n]) => `${CLASS_LABELS[cls]} ${n > 0 ? '+' : ''}${n}%`);
    addToast({
      type: 'success',
      title: 'Pricing updated',
      message: `${groupsToAdjust.length} route${groupsToAdjust.length !== 1 ? 's' : ''}: ${parts.join(', ')}`,
    });
  }

  // What a bulk % change would do against the NWR fare cliff (restricted
  // worlds only — empty elsewhere). Mirrors BULK_ADJUST_PRICING exactly.
  function previewCliff(groupsToAdjust, pctRaw) {
    return bulkFareCliffPreview(state, groupsToAdjust.flatMap(g => g.routes.map(r => r.id)), pctRaw);
  }

  // Bulk: every cabin on these pairs back to the market reference fare. The
  // undo for a bulk change that went wrong — one action, one server write.
  function resetGroupsToReference(groupsToReset) {
    const routeIds = groupsToReset.flatMap(g => g.routes.map(r => r.id));
    resetRouteIdsToReference(routeIds, groupsToReset.length);
  }
  function resetRouteIdsToReference(routeIds, pairCount) {
    if (routeIds.length === 0) return;
    dispatch({ type: 'RESET_ROUTE_PRICING', routeIds });
    addToast({
      type: 'success',
      title: 'Fares reset',
      message: `${pairCount} route${pairCount !== 1 ? 's' : ''} back to the market reference fare.`,
    });
  }

  // Bulk: pull only the cabins priced past the fare cliff back to just under it
  // (FARE_CLIFF_TRIM_MARGIN), keeping the rest of the markup. The count comes
  // from the same helper the reducer stores with, so the toast can't disagree.
  function trimGroupsUnderCliff(groupsToTrim) {
    trimRouteIdsUnderCliff(groupsToTrim.flatMap(g => g.routes.map(r => r.id)));
  }
  function trimRouteIdsUnderCliff(routeIds) {
    const trimmed = faresTrimmedUnderCliff(state, routeIds);
    if (trimmed.size === 0) return;
    dispatch({ type: 'TRIM_FARES_TO_CLIFF', routeIds });
    addToast({
      type: 'success',
      title: 'Fares trimmed',
      message: `${trimmed.size} route${trimmed.size !== 1 ? 's' : ''}: only the cabins past the cliff, now ${Math.round(FARE_CLIFF_TRIM_MARGIN * 100)}% under it.`,
    });
  }

  // Bulk: flights/wk on many routes, previewed by the same plan. One action per
  // planned batch — the server takes at most BULK_FREQUENCY_BATCH routes a write
  // and the write chain sends them in order, so a 1,200-route network lands the
  // fold the preview showed instead of one refusal (Discord, Barca 2026-10-17).
  function applyFrequencyPlan(plan, { mode, value }) {
    if (!plan || plan.changed === 0) return;
    for (const ids of plan.batches) dispatch({ type: 'BULK_ADJUST_FREQUENCY', routeIds: ids, mode, value });
    const parts = [];
    if (plan.added > 0) parts.push(`+${plan.added}`);
    if (plan.removed > 0) parts.push(`−${plan.removed}`);
    addToast({
      type: 'success',
      title: 'Frequencies updated',
      message: `${plan.changed} aircraft: ${parts.join(' / ')} flight${plan.added + plan.removed !== 1 ? 's' : ''} a week`
        + (plan.capped > 0 ? ` · ${plan.capped} capped at what fits` : ''),
    });
  }

  // Bulk: set catering level on every selected pair at once.
  function bulkSetCatering(groupsToSet, level) {
    const routeIds = groupsToSet.flatMap(g => g.routes.map(r => r.id));
    if (routeIds.length === 0) return;
    dispatch({ type: 'SET_ROUTE_CATERING', routeIds, level });
    addToast({
      type: 'success',
      title: 'Catering updated',
      message: `${groupsToSet.length} route${groupsToSet.length !== 1 ? 's' : ''} set to ${cateringRefName(level, state.cateringPlans)}`,
    });
    clearSelection();
  }

  // Bulk: close every selected pair (all aircraft deployments on them).
  async function bulkCloseGroups(groupsToClose) {
    const routeIds = groupsToClose.flatMap(g => g.routes.map(r => r.id));
    if (routeIds.length === 0) return;
    const ok = await confirm({
      title: `Close ${groupsToClose.length} route${groupsToClose.length !== 1 ? 's' : ''}?`,
      body: `This frees ${routeIds.length} aircraft deployment${routeIds.length !== 1 ? 's' : ''} for other assignments.`,
      danger: true, confirmLabel: 'Close routes',
    });
    if (!ok) return;
    // One batched action — not a CLOSE_ROUTE per route. In multiplayer each dispatch
    // is a separate server write guarded by an optimistic version check, so a loop
    // here fires N racing writes and all but one 409; batching closes them atomically.
    dispatch({ type: 'CLOSE_ROUTES', routeIds });
    addToast({
      type: 'success',
      title: 'Routes closed',
      message: `${groupsToClose.length} route${groupsToClose.length !== 1 ? 's' : ''} closed.`,
    });
    clearSelection();
  }

  function toggleSelect(key) {
    setSelectedKeys(prev => {
      const next = new Set(prev);
      next.has(key) ? next.delete(key) : next.add(key);
      return next;
    });
  }
  function clearSelection() { setSelectedKeys(new Set()); }

  function openNewRoute() {
    setFormMode('new');
  }

  function addFlightsTo(origin, destination) {
    setFormMode({ origin, destination });
  }

  function closeForm() {
    setFormMode(null);
  }

  const showForm = formMode !== null;
  const isAddingFlights = showForm && formMode !== 'new';
  const formInitialOrigin = isAddingFlights ? formMode.origin : null;
  const formInitialDest   = isAddingFlights ? formMode.destination : null;

  const cargoCount = cargoRoutes.length;
  const typeToggle = (
    <div style={{ display: 'flex', gap: 3, background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: 3, marginBottom: 14, width: 'fit-content' }}>
      {[{ id: 'all', label: 'All' }, { id: 'passenger', label: '🧍 Passenger' }, { id: 'freight', label: '📦 Freight' }].map(o => {
        const active = typeFilter === o.id;
        const accent = o.id === 'freight' ? '#e8833a' : 'var(--accent)';
        return (
          <button key={o.id} onClick={() => setTypeFilter(o.id)}
            style={{ fontSize: 12, padding: '5px 14px', borderRadius: 6, border: 'none', cursor: 'pointer', fontWeight: 600,
              background: active ? `${accent}22` : 'transparent', color: active ? accent : 'var(--text-muted)' }}>
            <GlyphLabel text={o.label} size={12} />{o.id === 'freight' && cargoCount > 0 ? ` (${cargoCount})` : ''}
          </button>
        );
      })}
    </div>
  );

  // Airport scoping — a dropdown over every airport the network touches, plus
  // one-click chips for the player's hubs (the case this exists for: "show me
  // everything out of JFK"). Shared by the passenger and freight views so the
  // scope survives flipping between them.
  const airportSelect = airportsInUse.length > 1 && (
    <select
      className="form-select"
      value={airportFilter}
      onChange={e => setAirportFilter(e.target.value)}
      style={{ width: 'auto', fontSize: 12, maxWidth: 230 }}
      title="Only routes touching this airport (either end)"
    >
      <option value="all">Airport: All</option>
      {airportsInUse.map(a => (
        <option key={a.code} value={a.code}>
          {a.hubTier != null ? '★ ' : ''}{a.code}{a.city ? ` — ${a.city}` : ''} ({a.count})
        </option>
      ))}
    </select>
  );

  const hubChipBar = (hubChips.length > 0 || airportFilter !== 'all') && (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
      <span style={{ fontSize: 11, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: 0.4, marginRight: 2 }}>
        {hubChips.length > 0 ? 'Hubs' : 'Filtered'}
      </span>
      {hubChips.map(h => {
        const active = airportFilter === h.code;
        return (
          <button
            key={h.code}
            className={`btn ${active ? 'btn-primary' : 'btn-ghost'}`}
            style={{ fontSize: 12, padding: '4px 10px' }}
            title={active ? 'Click to show the whole network again' : `Only routes touching ${h.code}${h.city ? ` (${h.city})` : ''}`}
            onClick={() => setAirportFilter(cur => cur === h.code ? 'all' : h.code)}
          >
            <Glyph e="★" /> {h.code}
            <span style={{ marginLeft: 5, opacity: 0.65, fontSize: 11 }}>{h.count}</span>
          </button>
        );
      })}
      {/* Scoped to a non-hub airport via the dropdown — show it as a clearable chip too */}
      {airportFilter !== 'all' && !hubChips.some(h => h.code === airportFilter) && (
        <button
          className="btn btn-primary"
          style={{ fontSize: 12, padding: '4px 10px' }}
          title="Click to show the whole network again"
          onClick={() => setAirportFilter('all')}
        >
          {airportFilter} ✕
        </button>
      )}
      {airportFilter !== 'all' && (
        <button
          className="btn btn-ghost"
          style={{ fontSize: 12, padding: '4px 10px', color: 'var(--text-muted)' }}
          onClick={() => setAirportFilter('all')}
        >
          Whole network
        </button>
      )}
    </div>
  );

  // Freight-only view: cargo routes list + an inline freight planner.
  if (typeFilter === 'freight') {
    const scopedCargoCount = airportFilter === 'all'
      ? cargoCount
      : cargoRoutes.filter(r => r.origin === airportFilter || r.destination === airportFilter).length;
    return (
      <div>
        {typeToggle}
        {hubChipBar}
        <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <div style={{ color: 'var(--text-muted)', fontSize: 13 }}>
            {scopedCargoCount} cargo route{scopedCargoCount !== 1 ? 's' : ''}
            {airportFilter !== 'all' && <span style={{ color: 'var(--text-dim)' }}> touching {airportFilter}</span>}
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            {airportSelect}
            <button
              className="btn btn-primary"
              style={{ background: '#e8833a', borderColor: '#e8833a' }}
              onClick={() => { setCargoAddLane(null); setShowCargoForm(v => !v); }}
            >
              <GlyphLabel size={12} text={showCargoForm ? '✕ Cancel' : '📦 Open Freight Route'} />
            </button>
          </div>
        </div>
        {showCargoForm && (
          <div style={{ marginBottom: 16 }}>
            <CargoRoutePlanner
              key={cargoAddLane ? `${cargoAddLane.origin}→${cargoAddLane.destination}` : 'new'}
              embedded
              initialOrigin={cargoAddLane?.origin ?? ''}
              initialDest={cargoAddLane?.destination ?? ''}
              onOpened={() => { setShowCargoForm(false); setCargoAddLane(null); }}
            />
          </div>
        )}
        <CargoRoutesList
          airportFilter={airportFilter}
          onAddFreighter={(origin, destination) => {
            setCargoAddLane({ origin, destination });
            setShowCargoForm(true);
          }}
        />
      </div>
    );
  }

  const hasFreighter = fleet.some(a => getAircraftType(a.typeId)?.freighter);

  return (
    <div>
      <Callout
        id="freight_v1"
        when={hasFreighter && typeFilter !== 'freight'}
        icon="📦"
        title="You own a freighter — its network lives behind the Freight tab"
      >
        Cargo is a parallel economy with its own demand pool, yields and route
        planner. Switch to <strong>Freight</strong> above to open lanes for it;
        a freighter sitting on the passenger view has nothing it can fly.
      </Callout>
      <Callout
        id="bulktools_v1"
        when={routeGroups.length >= 8}
        icon="⚡"
        title="Repricing routes one at a time?"
      >
        Tick the checkbox on any route row — the action bar that appears will
        reprice, retime or close every selected route in one go, which is the
        difference between a fuel spike costing you a minute and half an hour.
      </Callout>
      {typeToggle}
      {hubChipBar}
      {/* Which profit every number on this screen means. Two honest answers to
          two different questions, named once each — see utils/routeEconomics.js. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 11, color: 'var(--text-dim)', textTransform: 'uppercase', letterSpacing: '.05em' }}>
          Profit shown
        </span>
        <div style={{ display: 'flex', border: '1px solid var(--border)', borderRadius: 6, overflow: 'hidden' }}>
          {[BASIS_FULL, BASIS_CONTRIBUTION].map(b => (
            <button
              key={b}
              type="button"
              onClick={() => changeBasis(b)}
              title={PROFIT_HELP[b]}
              style={{
                padding: '3px 10px', fontSize: 11, fontWeight: 600, cursor: 'pointer', border: 'none',
                background: profitBasis === b ? 'var(--accent)' : 'transparent',
                color: profitBasis === b ? '#fff' : 'var(--text-muted)',
              }}
            >
              {PROFIT_LABELS[b]}
            </button>
          ))}
        </div>
        <InfoTip text={PROFIT_HELP[profitBasis]} />
      </div>
      {/* Header bar */}
      <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ color: 'var(--text-muted)', fontSize: 13 }}>
          {airportFilter === 'all'
            ? `${routeGroups.length} city pair${routeGroups.length !== 1 ? 's' : ''}`
            : <><strong style={{ color: 'var(--accent)' }}>{airportFilter}</strong>: {afterScope.length} city pair{afterScope.length !== 1 ? 's' : ''} <span style={{ color: 'var(--text-dim)' }}>of {routeGroups.length}</span></>}
          {' · '}
          {routes.length} aircraft deployment{routes.length !== 1 ? 's' : ''}
          {idleCount > 0 && (
            <span style={{ color: 'var(--yellow)', marginLeft: 12, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              {idleCount} idle aircraft
              <InfoTip side="bottom" text="Idle aircraft earn nothing. Click '+ Open Route', pick two airports and an aircraft type, then 'Open Route' to deploy one. The aircraft picker shows how many idle planes you have of each type." />
            </span>
          )}
          {spareFleet.length > 0 && (
            <span style={{ color: 'var(--accent)', marginLeft: 12 }}>
              {spareFleet.length} with spare hours
            </span>
          )}
          {reserveCount > 0 && (
            <span style={{ color: 'var(--accent)', marginLeft: 12, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              {reserveCount} on reserve
              <InfoTip side="bottom" text="Aircraft stationed as reserves at a hub. They stand by to cover same-type tails during breakdowns and heavy checks, so they aren't counted as idle. You can still deploy one from the Route Planner — it just stops standing by." />
            </span>
          )}
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {/* View mode toggle — only shown when routes exist */}
          {routeGroups.length > 0 && (
            <div style={{ display: 'flex', gap: 2, background: 'var(--surface2)', borderRadius: 'var(--radius)', padding: 2 }}>
              {[{ id: 'table', label: '⊟ Table' }, { id: 'cards', label: '⊞ Cards' }].map(v => (
                <button
                  key={v.id}
                  className={`btn ${viewMode === v.id ? 'btn-primary' : 'btn-ghost'}`}
                  style={{ fontSize: 12, padding: '4px 10px' }}
                  onClick={() => setViewMode(v.id)}
                >
                  {v.label}
                </button>
              ))}
            </div>
          )}
          {routeGroups.length > 0 && (
            <button
              className="btn btn-ghost"
              style={{ fontSize: 12, padding: '4px 10px' }}
              onClick={() => setShowBulkModal(true)}
              title="Adjust fares across many routes at once, filtered by cabin occupancy"
            >
              <GlyphLabel size={12} text="⚖️ Bulk Pricing" />
            </button>
          )}
          {routeGroups.length > 0 && (
            <button
              className="btn btn-ghost"
              style={{ fontSize: 12, padding: '4px 10px' }}
              onClick={() => setShowSeasonModal(true)}
              title="Charge more in each route's peak months and less off-peak"
            >
              <GlyphLabel size={12} text="🗓 Seasonal Fares" />
            </button>
          )}
          {routeGroups.length > 0 && (
            <button
              className="btn btn-ghost"
              style={{ fontSize: 12, padding: '4px 10px' }}
              onClick={() => setShowFreqModal(true)}
              title="Add or remove flights across many routes at once, filtered by load factor"
            >
              <GlyphLabel size={12} text="⏱ Bulk Frequency" />
            </button>
          )}
          <button
            className="btn btn-primary"
            onClick={showForm && !isAddingFlights ? closeForm : openNewRoute}
            disabled={fleet.length === 0 || availableFleet.length === 0}
            title={
              fleet.length === 0 && pendingOrders.length > 0
                ? `Your aircraft is being delivered. It arrives with an upcoming week`
                : fleet.length === 0
                ? 'Lease an aircraft first'
                : availableFleet.length === 0
                ? 'All aircraft at full utilisation'
                : 'Open a new route'
            }
          >
            <GlyphLabel size={12} text={showForm && !isAddingFlights ? '✕ Cancel' : '+ Open Route'} />
          </button>
        </div>
      </div>

      {/* Fare cliff — routes priced where restricted-world demand collapses */}
      {overCliff.length > 0 && (
        <FareCliffBanner
          pairs={overCliff}
          onTrim={(pairs) => trimRouteIdsUnderCliff(pairs.flatMap(p => p.routeIds))}
          onReset={(pairs) => resetRouteIdsToReference(pairs.flatMap(p => p.routeIds), pairs.length)}
          onShow={() => setFilterTab('cliff')}
        />
      )}

      {/* Network health strip — click a chip to filter */}
      {routeGroups.length > 3 && (
        <NetworkHealthStrip
          groups={groupsWithStats}
          activeTab={filterTab}
          onSelectTab={t => setFilterTab(cur => cur === t ? 'all' : t)}
          basis={profitBasis}
        />
      )}

      {/* Pending delivery notice */}
      {fleet.length === 0 && pendingOrders.length > 0 && (
        <div style={{
          background: 'var(--color-warning-bg, #fffbeb)',
          border: '1px solid var(--color-warning, #f59e0b)',
          borderRadius: 8,
          padding: '10px 14px',
          marginBottom: 14,
          fontSize: 13,
          color: 'var(--color-warning-text, #92400e)',
        }}>
          <Glyph e="✈️" /> Your aircraft {pendingOrders.length === 1 ? 'is' : 'are'} on the way · {pendingOrders.length === 1 ? 'it arrives' : 'they arrive'} with an upcoming week, ready to open routes.
        </div>
      )}

      {/* Search / filter / sort controls — only when routes exist */}
      {routeGroups.length > 0 && (
        <div style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap', alignItems: 'center' }}>
          <input
            className="form-input"
            placeholder="Search airport or city…"
            value={search}
            onChange={e => setSearch(e.target.value)}
            style={{ width: 210, flexShrink: 0 }}
          />
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            {[
              { id: 'all',          label: 'All'         },
              { id: 'profitable',   label: '▲ Profit'   },
              { id: 'unprofitable', label: '▼ Losing'   },
              { id: 'lowload',      label: '⚠ Low Load' },
              ...(tabCounts.disrupted > 0 ? [{ id: 'disrupted', label: '🔧 Disrupted' }] : []),
              ...(tabCounts.dormant   > 0 ? [{ id: 'dormant',   label: '🗓 Dormant'   }] : []),
              // Restricted worlds: routes with a cabin priced past the fare cliff.
              // Kept while selected so trimming the last one doesn't strand the view.
              ...(tabCounts.cliff > 0 || filterTab === 'cliff' ? [{ id: 'cliff', label: '📉 Past cliff' }] : []),
            ].map(t => (
              <button
                key={t.id}
                className={`btn ${filterTab === t.id ? 'btn-primary' : 'btn-ghost'}`}
                style={{ fontSize: 12, padding: '4px 10px' }}
                onClick={() => setFilterTab(t.id)}
              >
                <GlyphLabel text={t.label} size={12} />
                {tabCounts[t.id] > 0 && (
                  <span style={{ marginLeft: 5, opacity: 0.65, fontSize: 11 }}>{tabCounts[t.id]}</span>
                )}
              </button>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 6, marginLeft: 'auto', flexWrap: 'wrap', alignItems: 'center' }}>
            {airportSelect}
            <select
              className="form-select"
              value={regionFilter}
              onChange={e => setRegionFilter(e.target.value)}
              style={{ width: 'auto', fontSize: 12 }}
              title="Only routes touching this region"
            >
              <option value="all">Region: All</option>
              {REGIONS.map(r => <option key={r} value={r}>{r}</option>)}
            </select>
            {typesInUse.length > 1 && (
              <select
                className="form-select"
                value={acTypeFilter}
                onChange={e => setAcTypeFilter(e.target.value)}
                style={{ width: 'auto', fontSize: 12, maxWidth: 170 }}
                title="Only routes flown by this aircraft type"
              >
                <option value="all">Aircraft: All</option>
                {typesInUse.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            )}
            <select
              className="form-select"
              value={haulFilter}
              onChange={e => setHaulFilter(e.target.value)}
              style={{ width: 'auto', fontSize: 12 }}
              title="Filter by route length"
            >
              <option value="all">Haul: All</option>
              <option value="short">Short (&lt;{fmtKm(1500)})</option>
              <option value="medium">Medium ({fmtKm(1500)}–{fmtKm(4500)})</option>
              <option value="long">Long (&gt;{fmtKm(4500)})</option>
            </select>
            {viewMode === 'cards' && (
              <select
                className="form-select"
                value={sortBy}
                onChange={e => setSortBy(e.target.value)}
                style={{ width: 'auto', fontSize: 12 }}
              >
                <option value="profit">Sort: Profit ↓</option>
                <option value="revenue">Sort: Revenue ↓</option>
                <option value="load">Sort: Load ↓</option>
                <option value="quality">Sort: Quality ↓</option>
                <option value="distance">Sort: Distance ↓</option>
                <option value="hours">Sort: Hours ↓</option>
                <option value="runway">Sort: Runway ↑ (shortest first)</option>
              </select>
            )}
          </div>
        </div>
      )}

      {/* Form (new route or add-flights, keyed so it resets on mode change).
          "+ Add Flights" is pressed on a card that may be far down the list, and
          the form renders up here — so it is scrolled to, not left above the
          fold where scroll anchoring keeps it out of sight. */}
      {showForm && (
        <RevealOnMount
          key={isAddingFlights ? `${formMode.origin}→${formMode.destination}` : 'new'}
          enabled={isAddingFlights}
        >
          <AddRouteForm
            onClose={closeForm}
            initialOrigin={formInitialOrigin}
            initialDest={formInitialDest}
          />
        </RevealOnMount>
      )}

      {/* Bulk-edit selection bar — appears when one or more cards are ticked */}
      {selectedGroups.length > 0 && (
        <SelectionActionBar
          cateringPlans={state.cateringPlans}
          groups={selectedGroups}
          onApplyToGroups={(g, pct) => { applyPctToGroups(g, pct); clearSelection(); }}
          previewCliff={previewCliff}
          onResetGroups={(g) => { resetGroupsToReference(g); clearSelection(); }}
          cliffGroupCount={selectedGroups.filter(g => overCliffKeys.has(g.key)).length}
          onTrimGroups={(g) => { trimGroupsUnderCliff(g.filter(x => overCliffKeys.has(x.key))); clearSelection(); }}
          onSetCatering={bulkSetCatering}
          onApplyFrequency={(plan, spec) => { applyFrequencyPlan(plan, spec); clearSelection(); }}
          onCloseGroups={bulkCloseGroups}
          onClear={clearSelection}
        />
      )}

      {/* Select-all helper — only in cards view when there are visible routes */}
      {viewMode === 'cards' && visibleGroups.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, fontSize: 12, color: 'var(--text-muted)' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={visibleGroups.every(g => selectedKeys.has(g.key))}
              ref={el => { if (el) el.indeterminate = !visibleGroups.every(g => selectedKeys.has(g.key)) && visibleGroups.some(g => selectedKeys.has(g.key)); }}
              onChange={e => {
                setSelectedKeys(prev => {
                  const next = new Set(prev);
                  if (e.target.checked) visibleGroups.forEach(g => next.add(g.key));
                  else visibleGroups.forEach(g => next.delete(g.key));
                  return next;
                });
              }}
            />
            Select all {visibleGroups.length} shown
          </label>
        </div>
      )}

      {/* Route groups / compare table */}
      {routeGroups.length === 0 && tagRoutes.length === 0 && !showForm ? (
        <div className="empty-state">
          <div className="empty-state-icon"><Glyph e="🗺️" /></div>
          <div className="empty-state-text">No routes yet.</div>
          <div style={{ marginTop: 8, fontSize: 13 }}>
            {fleet.length > 0
              ? 'Click "Open Route" to launch your first service.'
              : 'Lease an aircraft from the Market first.'}
          </div>
        </div>
      ) : routeGroups.length > 0 && visibleGroups.length === 0 ? (
        <div className="empty-state">
          <div className="empty-state-icon"><Glyph e="🔍" /></div>
          <div className="empty-state-text">No routes match</div>
          <div style={{ marginTop: 8, fontSize: 13 }}>
            <button className="btn btn-ghost" style={{ fontSize: 12 }} onClick={() => { setSearch(''); setFilterTab('all'); setRegionFilter('all'); setAcTypeFilter('all'); setHaulFilter('all'); setAirportFilter('all'); }}>
              Clear filters
            </button>
          </div>
        </div>
      ) : viewMode === 'table' ? (
        <RouteTable
          groups={afterFilter}
          basis={profitBasis}
          getResult={engineResultFor}
          selectedKeys={selectedKeys}
          onToggleSelect={toggleSelect}
          onSelectMany={(keys, checked) => setSelectedKeys(prev => {
            const next = new Set(prev);
            keys.forEach(k => checked ? next.add(k) : next.delete(k));
            return next;
          })}
          onClose={handleClose}
          onPriceChange={handlePriceChange}
          onAddFlights={(g) => addFlightsTo(g.origin, g.destination)}
          onViewDetail={(g) => setDetailPair({ origin: g.origin, destination: g.destination })}
        />
      ) : (
        <>
          {visibleGroups.slice(0, shownCards).map(group => (
            <RouteGroupCard
              key={group.key}
              group={group}
              basis={profitBasis}
              getResult={engineResultFor}
              selected={selectedKeys.has(group.key)}
              onToggleSelect={() => toggleSelect(group.key)}
              onClose={handleClose}
              onPriceChange={handlePriceChange}
              onAddFlights={() => addFlightsTo(group.origin, group.destination)}
              onViewDetail={() => setDetailPair({ origin: group.origin, destination: group.destination })}
            />
          ))}

          {/* Same incremental paging the table uses, in smaller bites — a card
              costs roughly ten rows of DOM. Selection, filters and the bulk bar
              all work off the full list, so paging changes what is DRAWN and
              nothing about what is acted on. */}
          {visibleGroups.length > shownCards && (
            <div style={{ padding: '10px 14px', textAlign: 'center' }}>
              <button className="btn btn-ghost" style={{ fontSize: 12 }} onClick={() => setShownCards(n => n + CARD_PAGE_SIZE)}>
                Show {Math.min(CARD_PAGE_SIZE, visibleGroups.length - shownCards)} more ({shownCards} of {visibleGroups.length})
              </button>
            </div>
          )}
        </>
      )}

      {/* Multi-stop (tag) routes — own section, since they span several airports */}
      {typeFilter !== 'freight' && visibleTagRoutes.length > 0 && (
        <div style={{ marginTop: 28 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 700, color: 'var(--purple)', marginBottom: 12, textTransform: 'uppercase', letterSpacing: 0.5 }}>
            <Glyph e="🔗" /> Multi-stop Routes
            {airportFilter !== 'all' && (
              <span style={{ fontWeight: 400, textTransform: 'none', letterSpacing: 0, color: 'var(--text-muted)', fontSize: 12 }}>
                via {airportFilter}
              </span>
            )}
          </div>
          {/* "Add planes button doesnt work for multi stop routes" (Barca, Discord
              2026-10-05/06; "it does" — TheCookiesGuy). Both were right. The
              planner used to open ABOVE every multi-stop card, which sit below
              the whole passenger list; press + Add Aircraft on any card but the
              top one and the browser's scroll anchoring held the clicked card
              still while the planner appeared off-screen above it — nothing
              seemed to happen. It now opens directly under the card that was
              pressed, and is scrolled into view. A rotation filtered out of view
              since the click falls back to the top of the section. */}
          {tagAddStops && !visibleTagRoutes.some(r => r.id === tagAddStops.routeId) && (
            <TagAddPanel add={tagAddStops} onDone={() => setTagAddStops(null)} />
          )}
          {visibleTagRoutes.map(route => (
            <Fragment key={route.id}>
              <TagRouteCard
                route={route}
                siblingCount={tagRoutes.filter(r => routeStops(r).join('-') === routeStops(route).join('-')).length}
                onClose={handleClose}
                onAddAircraft={() => setTagAddStops({
                  routeId: route.id,
                  chain: routeStops(route),
                  // Start from the fares this rotation already sells rather than
                  // reference price — two of your own tails on one rotation
                  // undercutting each other is nobody's intent.
                  fares: Object.fromEntries(Object.entries(route.segmentPrices ?? {})
                    .map(([k, v]) => [k, v?.economy]).filter(([, v]) => v > 0)),
                })}
              />
              {tagAddStops?.routeId === route.id && (
                <TagAddPanel add={tagAddStops} onDone={() => setTagAddStops(null)} />
              )}
            </Fragment>
          ))}
        </div>
      )}

      {/* Cargo routes (shown in the All view; the Freight tab shows them on their own) */}
      {typeFilter === 'all' && cargoCount > 0 && (
        <div style={{ marginTop: 28 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 700, color: '#e8833a', marginBottom: 12, textTransform: 'uppercase', letterSpacing: 0.5 }}>
            <Glyph e="📦" /> Cargo Routes
            {airportFilter !== 'all' && (
              <span style={{ fontWeight: 400, textTransform: 'none', letterSpacing: 0, color: 'var(--text-muted)', fontSize: 12 }}>
                touching {airportFilter}
              </span>
            )}
          </div>
          <CargoRoutesList
            airportFilter={airportFilter}
            onAddFreighter={(origin, destination) => {
              // The freight planner lives on the Freight tab — take the player
              // there with the lane loaded rather than opening a form they
              // cannot see from here.
              setCargoAddLane({ origin, destination });
              setShowCargoForm(true);
              setTypeFilter('freight');
            }}
          />
        </div>
      )}

      {/* Filter-based bulk frequency modal */}
      {showFreqModal && (
        <BulkFrequencyModal
          allGroups={groupsWithStats}
          onApply={applyFrequencyPlan}
          onClose={() => setShowFreqModal(false)}
        />
      )}

      {/* Seasonal fares: airline-wide, or the selected routes (models/seasonalFares.js) */}
      {showSeasonModal && (
        <SeasonalFaresModal
          state={state}
          dispatch={dispatch}
          selectedCount={selectedGroups.length}
          selectedRouteIds={selectedGroups.flatMap(g => g.routes.map(r => r.id))}
          onClose={() => setShowSeasonModal(false)}
        />
      )}

      {/* Filter-based bulk pricing modal */}
      {showBulkModal && (
        <BulkPricingModal
          allGroups={groupsWithStats}
          onApplyToGroups={applyPctToGroups}
          previewCliff={previewCliff}
          onResetGroups={resetGroupsToReference}
          onClose={() => setShowBulkModal(false)}
        />
      )}
    </div>
  );
}

// ─── Reveal a panel the player just asked for ────────────────────────────────
//
// Scrolls its child into view once, on mount, when `enabled`. For panels opened
// from a button somewhere else on a long page: without it the panel can render
// out of sight and the button reads as broken.
function RevealOnMount({ enabled = true, children }) {
  const ref = useRef(null);
  useEffect(() => {
    if (!enabled) return;
    ref.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return <div ref={ref} data-reveal-on-mount="" style={{ scrollMarginTop: 12 }}>{children}</div>;
}

// The locked-chain planner for "+ Add Aircraft" on one multi-stop rotation.
function TagAddPanel({ add, onDone }) {
  return (
    <RevealOnMount key={add.chain.join('-')}>
      <div style={{ marginBottom: 16 }} data-tag-add-for={add.routeId ?? ''}>
        <TagRoutePlanner
          embedded
          initialStops={add.chain}
          initialFares={add.fares}
          onOpened={onDone}
        />
        <div style={{ textAlign: 'right', marginTop: 6 }}>
          <button className="btn btn-ghost" style={{ fontSize: 12 }} onClick={onDone}>
            ✕ Cancel
          </button>
        </div>
      </div>
    </RevealOnMount>
  );
}

// ─── Multi-stop (tag) route card ──────────────────────────────────────────────

function TagRouteCard({ route, onClose, onAddAircraft, siblingCount = 1 }) {
  const { state } = useGame();
  const { fleet } = state;
  const gd = currentGameDate(state);

  const aircraft = fleet.find(a => a.id === route.aircraftId);
  const type     = aircraft ? getAircraftType(aircraft.typeId) : null;
  const stops    = routeStops(route);
  // Lounge fields on the rotation's TRUE endpoints — the same three the tick
  // attaches. Without them this card understated a two-lounge rotation's weekly
  // profit by the whole premium ground discount.
  const sim      = aircraft ? simulateTagRoute(
    { ...route, ...stateLoungeFields(state, route.origin, route.destination), ...stateGroundHandlingFields(state, route.origin, route.destination), ...stateCateringFields(state, route) },
    aircraft, gd, state.labor ?? null, 1.0,
    fleetAvgUtilization(state.fleet ?? [], [...(state.routes ?? []), ...(state.cargoRoutes ?? [])]),
    state.satisfaction ?? null, buildEventDemandModel(state.activeEvents).multFor,
    state.ancillaries ?? null,
    // The live carrier bank and this segment's challengers. Without them a tag
    // route previewed as an uncontested monopoly on every one of its segments.
    state.competitors ?? [], (key) => rivalSpecsFor(state, key), null, rivalIndexFor(state)) : null;
  // Peak-hour worlds: each landing at the price of its hour, plus parking.
  const landingFee = type ? peakLandingFee(peakHoursOf(state, gd?.month ?? 6), route.id, routeLandingFee(route, type, route.weeklyFrequency)) : 0;
  const profit   = sim ? sim.profit - landingFee : 0;

  const loadColor = (lf) => lf >= 0.75 ? 'var(--green)' : lf >= 0.45 ? 'var(--yellow)' : 'var(--red)';

  return (
    <div className="card" style={{ marginBottom: 12, borderLeft: '3px solid var(--purple)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 17, marginBottom: 2 }}>
            {stops.map((c, i) => (
              <span key={i}>
                <AirportLink code={c} />
                {i < stops.length - 1 && <span style={{ color: 'var(--text-muted)', margin: '0 8px', fontWeight: 400 }}>→</span>}
              </span>
            ))}
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            {aircraft?.name ?? '—'}{type ? ` · ${type.name}` : ''}
            {sim ? ` · ${fmtKm(sim.distance)} total · ${sim.legs.length} legs` : ''}
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {siblingCount > 1 && (
            <span style={{ fontSize: 11, color: 'var(--text-muted)' }} title="Aircraft flying this same rotation">
              {siblingCount} aircraft on this rotation
            </span>
          )}
          {/* Weekly frequency, editable in place. A rotation is guarded on every
              stop it touches — see frequencyChangeBlockReason — so the + explains
              itself when the airport in the MIDDLE is what has run out. */}
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <FrequencyStepper route={route} />
            <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>/wk</span>
          </span>
          <button className="btn btn-ghost" style={{ padding: '3px 10px', fontSize: 11 }}
            onClick={onAddAircraft} title="Put another aircraft on this rotation">
            + Add Aircraft
          </button>
          <button className="btn" style={{ padding: '3px 10px', fontSize: 11, background: 'rgba(248,81,73,0.1)', color: 'var(--red)', border: '1px solid rgba(248,81,73,0.3)' }}
            onClick={() => onClose(route.id)}>Remove</button>
        </div>
      </div>

      {sim ? (
        <>
          <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', padding: '10px 14px', marginBottom: 12, background: 'var(--surface2)', borderRadius: 'var(--radius)', fontSize: 13 }}>
            {[
              { label: 'Pax / wk', value: sim.passengers.toLocaleString() },
              { label: 'Blended load', value: formatPercent(sim.loadFactor), color: loadColor(sim.loadFactor) },
              { label: 'Revenue / wk', value: '+' + formatMoney(sim.revenue), color: 'var(--green)' },
              { label: 'Op cost / wk', value: '−' + formatMoney(sim.totalOpCost + landingFee), color: 'var(--red)' },
              { label: 'Op profit / wk', value: (profit >= 0 ? '+' : '') + formatMoney(profit), color: profit >= 0 ? 'var(--green)' : 'var(--red)' },
            ].map((c, i) => (
              <div key={i}>
                <div style={{ fontSize: 10, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 2 }}>{c.label}</div>
                <div style={{ fontWeight: 700, color: c.color ?? 'var(--text)' }}>{c.value}</div>
              </div>
            ))}
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {sim.legs.map((l, i) => (
              <div key={i} style={{ flex: '1 1 130px', background: 'var(--surface2)', borderRadius: 'var(--radius)', padding: '8px 12px', borderTop: `3px solid ${loadColor(l.loadFactor)}` }}>
                <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 3 }}>{l.from} → {l.to} · {fmtKm(l.distance)}</div>
                <div style={{ fontWeight: 700, color: loadColor(l.loadFactor) }}>{formatPercent(l.loadFactor)}</div>
              </div>
            ))}
          </div>
        </>
      ) : (
        <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>Aircraft unavailable. This route isn’t flying.</div>
      )}
    </div>
  );
}

// ─── Network health strip ─────────────────────────────────────────────────────
//
// At-a-glance totals plus clickable "problem" chips. Clicking a chip applies the
// matching status filter (click again to clear), so with hundreds of routes the
// player can jump straight to what needs attention.
function NetworkHealthStrip({ groups, activeTab, onSelectTab, basis = BASIS_FULL }) {
  const totalRev    = groups.reduce((s, g) => s + g.totalRevenue, 0);
  const totalProfit = groups.reduce((s, g) => s + g.totalProfit,  0);
  const losing    = groups.filter(g => g.totalProfit < 0);
  const losingSum = losing.reduce((s, g) => s + g.totalProfit, 0);
  const lowload   = groups.filter(g => g.avgLoad < 0.5).length;
  const disrupted = groups.filter(g => g.hasDisrupted).length;
  const dormant   = groups.filter(g => g.hasDormant).length;

  const chips = [
    { tab: 'unprofitable', count: losing.length, color: 'var(--red)',
      label: `▼ ${losing.length} losing (${formatMoney(losingSum)}/wk)` },
    { tab: 'lowload',   count: lowload,   color: 'var(--yellow)',     label: `⚠ ${lowload} low load` },
    { tab: 'disrupted', count: disrupted, color: 'var(--red)',        label: `🔧 ${disrupted} disrupted` },
    { tab: 'dormant',   count: dormant,   color: 'var(--text-muted)', label: `🗓 ${dormant} dormant` },
  ].filter(c => c.count > 0);

  return (
    <div style={{
      display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap',
      padding: '8px 12px', marginBottom: 12, fontSize: 12,
      background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--radius)',
    }}>
      <span style={{ color: 'var(--text-muted)' }} title={PROFIT_HELP[basis]}>{PROFIT_LABELS[basis]}</span>
      <span style={{ fontWeight: 700, color: totalProfit >= 0 ? 'var(--green)' : 'var(--red)' }}>
        {totalProfit >= 0 ? '+' : ''}{formatMoney(totalProfit)}/wk
      </span>
      {totalRev > 0 && (
        <span style={{ color: 'var(--text-muted)' }}>margin {Math.round((totalProfit / totalRev) * 100)}%</span>
      )}
      {chips.length > 0 && <span style={{ color: 'var(--border)' }}>|</span>}
      {chips.map(c => {
        const active = activeTab === c.tab;
        return (
          <button
            key={c.tab}
            onClick={() => onSelectTab(c.tab)}
            style={{
              fontSize: 11, fontWeight: 600, padding: '2px 9px', borderRadius: 12, cursor: 'pointer',
              background: active ? `color-mix(in srgb, ${c.color} 18%, transparent)` : 'transparent',
              color: c.color, border: `1px solid ${active ? c.color : 'var(--border)'}`,
            }}
            title={active ? 'Click to clear this filter' : 'Click to show only these routes'}
          >
            <GlyphLabel text={c.label} size={11} />
          </button>
        );
      })}
      {chips.length === 0 && (
        <span style={{ color: 'var(--green)' }}><Glyph e="✓" /> No problem routes</span>
      )}
    </div>
  );
}

// ─── Route table (default view) ───────────────────────────────────────────────
//
// Dense, sortable, selectable table built to handle hundreds of city pairs:
// click a column header to sort, tick rows for bulk pricing, click a row to
// expand its per-aircraft detail inline (pricing, catering, actions).
//
// 25 rows a page, like the Route Finder (Discord, Barca 2026-10-16: "routes tab
// is very laggy for me, maybe make it click to show more like the route
// finder"). Sorting, filters, select-all and the bulk bar still act on the
// whole filtered list — paging changes what is DRAWN, never what is acted on.
const TABLE_PAGE_SIZE = 25;

// Cards carry roughly ten times the DOM of a table row — a per-aircraft table,
// class-load bars and the fare controls each — so the card view pages in much
// smaller bites than the table. See CARD view note at the render site.
const CARD_PAGE_SIZE = 25;

const TABLE_COLUMNS = [
  { id: 'route',  label: 'Route',        align: 'left'  },
  { id: 'dist',   label: 'Dist',         align: 'right' },
  { id: 'hours',  label: 'Hours',        align: 'right',
    tip: 'Block time of one flight — flying plus turnaround, the hours the weekly block-hour cap counts. Hover a row for the week\'s total across every aircraft on the pair.' },
  { id: 'runway', label: 'Runway',       align: 'right',
    tip: 'The shorter runway of the two airports — the one that decides which aircraft can fly the route.' },
  { id: 'freq',   label: 'Freq',         align: 'right' },
  { id: 'load',   label: 'Load',         align: 'right' },
  { id: 'quality', label: 'Quality',     align: 'right' },
  { id: 'pax',    label: 'Pax/wk',       align: 'right' },
  { id: 'rev',    label: 'Revenue/wk',   align: 'right' },
  { id: 'profit', label: 'Profit/wk',    align: 'right' },
  { id: 'margin', label: 'Margin',       align: 'right' },
];

const TABLE_SORTERS = {
  route:  (a, b) => `${a.origin}${a.destination}`.localeCompare(`${b.origin}${b.destination}`),
  dist:   (a, b) => a.distance     - b.distance,
  hours:  (a, b) => (a.blockHrs ?? -1) - (b.blockHrs ?? -1),
  runway: (a, b) => (a.runwayFt ?? -1) - (b.runwayFt ?? -1),
  freq:   (a, b) => a.totalFreq    - b.totalFreq,
  load:   (a, b) => a.avgLoad      - b.avgLoad,
  quality: (a, b) => (a.quality ?? -1) - (b.quality ?? -1),
  pax:    (a, b) => a.totalPax     - b.totalPax,
  rev:    (a, b) => a.totalRevenue - b.totalRevenue,
  profit: (a, b) => a.totalProfit  - b.totalProfit,
  margin: (a, b) => a.margin       - b.margin,
};

function RouteTable({ groups, getResult, selectedKeys, onToggleSelect, onSelectMany, onClose, onPriceChange, onAddFlights, onViewDetail, basis = BASIS_FULL }) {
  const { state: gameState } = useGame();
  const [sortCol, setSortCol] = useState(() => loadRoutesViewPrefs().tableCol);
  const [sortDir, setSortDir] = useState(() => loadRoutesViewPrefs().tableDir);   // 'asc' | 'desc'
  const [shown,   setShown]   = useState(TABLE_PAGE_SIZE);
  const [expandedKeys, setExpandedKeys] = useState(() => new Set());

  const sorted = useMemo(() => {
    const cmp = TABLE_SORTERS[sortCol] ?? TABLE_SORTERS.profit;
    const s = [...groups].sort(cmp);
    if (sortDir === 'desc') s.reverse();
    return s;
  }, [groups, sortCol, sortDir]);

  const visible = sorted.slice(0, shown);
  const allSelected  = groups.length > 0 && groups.every(g => selectedKeys.has(g.key));
  const someSelected = groups.some(g => selectedKeys.has(g.key));

  const totalRev    = groups.reduce((s, g) => s + g.totalRevenue, 0);
  const totalProfit = groups.reduce((s, g) => s + g.totalProfit,  0);
  const totalPax    = groups.reduce((s, g) => s + (g.totalPax ?? 0), 0);

  function clickHeader(colId) {
    const col = colId;
    const dir = sortCol === colId
      ? (sortDir === 'desc' ? 'asc' : 'desc')
      : (colId === 'route' || colId === 'runway' ? 'asc' : 'desc');
    setSortCol(col);
    setSortDir(dir);
    saveRoutesViewPrefs({ tableCol: col, tableDir: dir });
  }

  function toggleExpand(key) {
    setExpandedKeys(prev => {
      const next = new Set(prev);
      next.has(key) ? next.delete(key) : next.add(key);
      return next;
    });
  }

  const COL_HEADER = {
    padding: '6px 10px', textAlign: 'left', color: 'var(--text-muted)', fontWeight: 600,
    fontSize: 11, whiteSpace: 'nowrap', textTransform: 'uppercase', letterSpacing: '0.04em',
    borderBottom: '1px solid var(--border)', cursor: 'pointer', userSelect: 'none',
  };

  return (
    <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
      {/* Totals row */}
      <div style={{
        display: 'flex', gap: 24, padding: '10px 14px',
        background: 'var(--surface2)', borderBottom: '1px solid var(--border)',
        fontSize: 12, flexWrap: 'wrap',
      }}>
        <span style={{ color: 'var(--text-muted)' }}>{groups.length} city pairs</span>
        {(() => {
          // World-event demand banner: these figures already include the shock,
          // so tell the player WHY demand looks soft (or hot) this week.
          const evMult = buildEventDemandModel(gameState.activeEvents).globalMult;
          if (Math.abs(evMult - 1) < 0.005) return null;
          const pct = Math.round(Math.abs(evMult - 1) * 100);
          return (
            <span style={{ color: evMult < 1 ? 'var(--red)' : 'var(--green)', fontWeight: 600 }}>
              {evMult < 1 ? `▼ Events cutting demand ~${pct}%` : `▲ Events boosting demand ~${pct}%`}
            </span>
          );
        })()}
        <span style={{ color: 'var(--green)', fontWeight: 600 }}>Total revenue: +{formatMoney(totalRev)}/wk</span>
        <span style={{ color: totalProfit >= 0 ? 'var(--green)' : 'var(--red)', fontWeight: 600 }} title={PROFIT_HELP[basis]}>
          {PROFIT_LABELS[basis]}: {totalProfit >= 0 ? '+' : ''}{formatMoney(totalProfit)}/wk
        </span>
        {totalRev > 0 && (
          <span
            style={{ color: 'var(--text-muted)', cursor: 'help' }}
            title={PROFIT_HELP[basis]}
          >
            Margin: {Math.round((totalProfit / totalRev) * 100)}%{basis === BASIS_FULL && <span style={{ opacity: 0.6, fontSize: 11 }}> (incl. lease + maint)</span>}
          </span>
        )}
        <span style={{ color: 'var(--text-muted)' }}>Pax: {totalPax.toLocaleString()}/wk</span>
      </div>

      {/* Table */}
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
          <thead>
            <tr>
              <th style={{ ...COL_HEADER, cursor: 'default', width: 30 }}>
                <input
                  type="checkbox"
                  checked={allSelected}
                  ref={el => { if (el) el.indeterminate = someSelected && !allSelected; }}
                  onChange={e => onSelectMany(groups.map(g => g.key), e.target.checked)}
                  title={allSelected ? 'Deselect all' : `Select all ${groups.length} filtered routes`}
                  style={{ cursor: 'pointer' }}
                />
              </th>
              {TABLE_COLUMNS.map(c => (
                <th
                  key={c.id}
                  style={{ ...COL_HEADER, textAlign: c.align }}
                  onClick={() => clickHeader(c.id)}
                  title={c.tip ? `${c.tip} Click to sort.` : 'Click to sort'}
                >
                  {c.id === 'profit' ? PROFIT_SHORT[basis] : c.label}
                  {sortCol === c.id && (
                    <span style={{ marginLeft: 4, color: 'var(--accent)' }}>{sortDir === 'desc' ? '▾' : '▴'}</span>
                  )}
                </th>
              ))}
              <th style={{ ...COL_HEADER, cursor: 'default', width: 30 }}></th>
            </tr>
          </thead>
          <tbody>
            {visible.map((g, i) => (
              <RouteTableRow
                key={g.key}
                group={g}
                zebra={i % 2 === 1}
                selected={selectedKeys.has(g.key)}
                expanded={expandedKeys.has(g.key)}
                onToggleSelect={() => onToggleSelect(g.key)}
                onToggleExpand={() => toggleExpand(g.key)}
                getResult={getResult}
                onClose={onClose}
                onPriceChange={onPriceChange}
                onAddFlights={() => onAddFlights(g)}
                onViewDetail={() => onViewDetail(g)}
              />
            ))}
          </tbody>
        </table>
      </div>

      {/* Incremental paging keeps the DOM small with very large networks */}
      {sorted.length > shown && (
        <div style={{ padding: '10px 14px', textAlign: 'center', borderTop: '1px solid var(--border)' }}>
          <button className="btn btn-ghost" style={{ fontSize: 12 }} onClick={() => setShown(s => s + TABLE_PAGE_SIZE)}>
            Show {Math.min(TABLE_PAGE_SIZE, sorted.length - shown)} more ({shown} of {sorted.length})
          </button>
        </div>
      )}
    </div>
  );
}

function RouteTableRow({ group: g, zebra, selected, expanded, onToggleSelect, onToggleExpand, getResult, onClose, onPriceChange, onAddFlights, onViewDetail }) {
  const oa = getAirport(g.origin);
  const da = getAirport(g.destination);

  const profColor = g.totalProfit >= 0 ? 'var(--green)' : 'var(--red)';
  const loadColor = g.avgLoad > 0.7 ? 'var(--green)' : g.avgLoad > 0.4 ? 'var(--yellow)' : 'var(--red)';
  const margColor = g.margin > 0.15 ? 'var(--green)' : g.margin > 0 ? 'var(--yellow)' : 'var(--red)';
  // Same thresholds as the Route Detail quality breakdown panel.
  const qualColor = g.quality == null ? 'var(--text-muted)'
    : g.quality >= 70 ? 'var(--green)' : g.quality >= 45 ? 'var(--yellow)' : 'var(--red)';

  const CELL = { padding: '7px 10px' };
  const RIGHT = { ...CELL, textAlign: 'right' };

  return (
    <>
      <tr
        style={{
          borderBottom: expanded ? 'none' : '1px solid var(--border-subtle)',
          background: selected ? 'rgba(56,139,253,0.07)' : expanded ? 'var(--surface2)' : zebra ? 'var(--surface2)' : undefined,
          cursor: 'pointer',
        }}
        onClick={onToggleExpand}
      >
        <td style={{ ...CELL, width: 30 }} onClick={e => e.stopPropagation()}>
          <input
            type="checkbox"
            checked={selected}
            onChange={onToggleSelect}
            title="Select for bulk actions"
            style={{ cursor: 'pointer' }}
          />
        </td>
        <td style={{ ...CELL, whiteSpace: 'nowrap' }}>
          <span style={{ fontWeight: 700, fontFamily: 'monospace', fontSize: 13, color: 'var(--accent)' }}>
            {g.origin} → {g.destination}
          </span>
          <span style={{ color: 'var(--text-muted)', marginLeft: 8, fontSize: 11 }}>
            {oa?.city} → {da?.city}
          </span>
          {g.hasOutOfRange && (
            <span style={{ marginLeft: 6, fontSize: 9, fontWeight: 700, padding: '1px 5px', borderRadius: 3, background: 'rgba(248,81,73,0.15)', color: 'var(--red)', border: '1px solid rgba(248,81,73,0.3)', textTransform: 'uppercase' }}
                  title="An aircraft on this route can no longer reach one of its legs. Open the route to reassign it.">
              <Glyph e="📏" /> Out of range
            </span>
          )}
          {g.hasDisrupted && !g.hasOutOfRange && (
            <span style={{ marginLeft: 6, fontSize: 9, fontWeight: 700, padding: '1px 5px', borderRadius: 3, background: 'rgba(248,81,73,0.15)', color: 'var(--red)', border: '1px solid rgba(248,81,73,0.3)', textTransform: 'uppercase' }}>
              <Glyph e="🔧" /> Disrupted
            </span>
          )}
          {g.hasDormant && (
            <span style={{ marginLeft: 6, fontSize: 9, fontWeight: 700, padding: '1px 5px', borderRadius: 3, background: 'rgba(139,148,158,0.15)', color: 'var(--text-muted)', border: '1px solid rgba(139,148,158,0.3)', textTransform: 'uppercase' }}>
              <Glyph e="🗓" /> Dormant
            </span>
          )}
        </td>
        <td style={{ ...RIGHT, color: 'var(--text-muted)' }}>
          {g.distance ? `${fmtKm(g.distance)}` : '—'}
        </td>
        <td
          style={{ ...RIGHT, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}
          title={g.blockHrs != null ? `${formatHours(g.blockHrs)} block per flight · ${Math.round(g.weeklyBlockHrs)} block hrs/wk across ${g.routes.length} aircraft` : undefined}
        >
          {g.blockHrs != null ? formatHours(g.blockHrs) : '—'}
        </td>
        <td
          style={{ ...RIGHT, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}
          title={g.runwayAt ? `Shorter runway: ${g.runwayAt}` : undefined}
        >
          {g.runwayFt ? `${fmtFt(g.runwayFt)}` : '—'}
        </td>
        <td style={RIGHT}>
          {g.totalFreq}×
          {g.routes.length > 1 && (
            <span style={{ color: 'var(--text-dim)', marginLeft: 3, fontSize: 10 }}>({g.routes.length} ac)</span>
          )}
        </td>
        <td style={{ ...RIGHT, fontWeight: 700, color: loadColor }}>{formatPercent(g.avgLoad)}</td>
        <td
          style={{ ...RIGHT, fontWeight: 700, color: qualColor }}
          title="Quality score (0–100) — drives your share of passengers vs competitors. Open the route for the full breakdown."
        >
          {g.quality != null ? Math.round(g.quality) : '—'}
        </td>
        <td style={{ ...RIGHT, color: 'var(--text-muted)' }}>{(g.totalPax ?? 0).toLocaleString()}</td>
        <td style={{ ...RIGHT, fontWeight: 600, color: 'var(--green)' }}>+{formatMoney(g.totalRevenue)}</td>
        <td style={{ ...RIGHT, fontWeight: 700, color: profColor }}>
          {g.totalProfit >= 0 ? '+' : ''}{formatMoney(g.totalProfit)}
        </td>
        <td style={{ ...RIGHT, fontWeight: 700, color: margColor }}>{Math.round(g.margin * 100)}%</td>
        <td style={{ ...CELL, textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
          {expanded ? '▴' : '▾'}
        </td>
      </tr>
      {expanded && (
        <tr style={{ borderBottom: '1px solid var(--border)', background: 'var(--surface2)' }}>
          <td colSpan={TABLE_COLUMNS.length + 2} style={{ padding: '0 14px 12px' }}>
            <ExpandedGroupPanel
              group={g}
              getResult={getResult}
              onClose={onClose}
              onPriceChange={onPriceChange}
              onAddFlights={onAddFlights}
              onViewDetail={onViewDetail}
            />
          </td>
        </tr>
      )}
    </>
  );
}

// Inline detail shown when a table row is expanded: the same per-aircraft table
// the card view uses, plus catering and the card's footer actions.
function ExpandedGroupPanel({ group, getResult, onClose, onPriceChange, onAddFlights, onViewDetail }) {
  const { state, dispatch } = useGame();
  const { fleet } = state;

  const sims = group.routes.map(route => {
    const aircraft = tailsById(fleet).get(route.aircraftId);
    const type     = aircraft ? getAircraftType(aircraft.typeId) : null;
    const result   = aircraft ? getResult(route, aircraft) : null;
    const bh       = type && result ? weeklyBlockHours(result.distance, route.weeklyFrequency, type, route) : 0;
    return { route, aircraft, type, result, blockHrs: bh };
  });

  const dist = sims[0]?.result?.distance;
  const catLevels     = [...new Set(group.routes.map(r => normalizeCateringRef(r.cateringLevel, state.cateringPlans)))];
  const groupCatLevel = catLevels.length === 1 ? catLevels[0] : null;

  return (
    <div>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
          <thead>
            <tr style={{ borderBottom: '1px solid var(--border)' }}>
              {['Aircraft', 'Tail', 'Freq', 'Seats/wk', 'Load', 'Revenue/wk', 'Op Cost/wk', 'Block hrs', 'Fares', ''].map(h => (
                <th key={h} style={{ padding: '4px 8px', textAlign: 'left', color: 'var(--text-muted)', fontWeight: 500, whiteSpace: 'nowrap' }}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sims.map(({ route, aircraft, type, result, blockHrs }) => (
              <AircraftRow
                key={route.id}
                route={route}
                aircraft={aircraft}
                type={type}
                result={result}
                blockHrs={blockHrs}
                onClose={onClose}
                onPriceChange={onPriceChange}
              />
            ))}
          </tbody>
        </table>
      </div>
      <div style={{ marginTop: 10, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ minWidth: 220, flex: '1 1 260px' }}>
          <CateringSelector
            value={groupCatLevel ?? 'full'}
            onChange={(level) => dispatch({ type: 'SET_ROUTE_CATERING', routeIds: group.routes.map(r => r.id), level })}
            distKm={dist}
            compact
            plans={state.cateringPlans}
            config={sims[0]?.aircraft?.config ?? null}
            capNote={group.routes[0] ? stateCateringCapReport(state, group.routes[0].origin, group.routes[0].destination,
              groupCatLevel ?? 'full', routeStops(group.routes[0])) : null}
            kitchenNote={group.routes[0] ? stateCateringKitchenReport(state, group.routes[0].origin, group.routes[0].destination,
              groupCatLevel ?? 'full', routeStops(group.routes[0])) : null}
            label={groupCatLevel ? 'Catering service' : 'Catering service · mixed across aircraft'}
          />
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn btn-ghost" style={{ fontSize: 12 }} onClick={onViewDetail}>
            Details →
          </button>
          <button className="btn btn-primary" style={{ fontSize: 12 }} onClick={onAddFlights}>
            + Add Flights
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Route group card ─────────────────────────────────────────────────────────

function RouteGroupCard({ group, getResult, selected, onToggleSelect, onClose, onPriceChange, onAddFlights, onViewDetail, basis = BASIS_FULL }) {
  const { state, dispatch } = useGame();
  const { fleet } = state;
  const { origin, destination, routes } = group;

  const originAirport = getAirport(origin);
  const destAirport   = getAirport(destination);
  const refP          = referencePrice(origin, destination);

  // Pull each aircraft's authoritative result from the engine projection (same
  // source as the Finance tab) so this card never disagrees with it.
  const sims = routes.map(route => {
    const aircraft = tailsById(fleet).get(route.aircraftId);
    const type     = aircraft ? getAircraftType(aircraft.typeId) : null;
    const result   = aircraft ? getResult(route, aircraft) : null;
    const bh       = type && result ? weeklyBlockHours(result.distance, route.weeklyFrequency, type, route) : 0;
    return { route, aircraft, type, result, blockHrs: bh };
  });

  const dist        = sims[0]?.result?.distance;
  const totalFreq   = routes.reduce((s, r) => s + r.weeklyFrequency, 0);
  const totalRev    = sims.reduce((s, { result }) => s + (result?.revenue    ?? 0), 0);
  // Direct cost = operating cost + landing fee, matching Finance "By Route".
  const totalOp     = sims.reduce((s, { result }) => s + (result?.totalOpCost ?? 0) + (result?.landingFee ?? 0), 0);
  const totalPax    = sims.reduce((s, { result }) => s + (result?.passengers  ?? 0), 0);
  // The card used to compute revenue − direct cost here and label it "Op Profit
  // / wk", while the strip six inches above counted the same pairs with lease and
  // maintenance included. That is how "3 losing" appeared over a screen of green
  // cards. One number, from the group the parent already priced.
  const econ        = group.econ ?? null;
  const totalFixed  = econ?.fixed ?? 0;
  const totalProfit = econ ? econ.profitFor(basis) : totalRev - totalOp;

  // Blended load factor: one-way pax / configured one-way seat capacity
  const totalSeatsOneWay = sims.reduce((s, { result }) => s + (result?.configuredSeatsOneWay ?? 0), 0);
  const blendedLoad = totalSeatsOneWay > 0 ? totalPax / totalSeatsOneWay : 0;  // totalPax is already one-way

  const profitColor = totalProfit >= 0 ? 'var(--green)' : 'var(--red)';
  const loadColor   = blendedLoad > 0.7 ? 'var(--green)' : blendedLoad > 0.4 ? 'var(--yellow)' : 'var(--red)';

  // Seat-weighted engine quality score across aircraft on the pair (same
  // thresholds as the Route Detail breakdown panel).
  const qSims    = sims.filter(({ result }) => result?.qualityScore != null);
  const qSeats   = qSims.reduce((s, { result }) => s + (result.configuredSeatsOneWay || 1), 0);
  const quality  = qSims.length > 0
    ? qSims.reduce((s, { result }) => s + result.qualityScore * (result.configuredSeatsOneWay || 1), 0) / qSeats
    : null;
  const qualColor = quality == null ? 'var(--text-muted)'
    : quality >= 70 ? 'var(--green)' : quality >= 45 ? 'var(--yellow)' : 'var(--red)';

  // ── Catering (per route, shown/edited at the city-pair level) ──────────────
  const catLevels      = [...new Set(routes.map(r => normalizeCateringRef(r.cateringLevel, state.cateringPlans)))];
  const groupCatLevel  = catLevels.length === 1 ? catLevels[0] : null;  // null = mixed
  const totalCatRev    = sims.reduce((s, { result }) => s + (result?.cateringRevenue ?? 0), 0);
  const totalCatCost   = sims.reduce((s, { result }) => s + (result?.cateringCost    ?? 0), 0);
  const setGroupCatering = (level) =>
    dispatch({ type: 'SET_ROUTE_CATERING', routeIds: routes.map(r => r.id), level });

  return (
    <div className="card" style={{ marginBottom: 12, borderLeft: selected ? '3px solid var(--accent)' : undefined }}>
      {/* ── Route header ──────────────────────────────────────────────────── */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 12 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
          <input
            type="checkbox"
            checked={!!selected}
            onChange={onToggleSelect}
            title="Select this route for bulk pricing"
            style={{ marginTop: 4, cursor: 'pointer', flexShrink: 0 }}
          />
          <div>
          <div style={{ fontWeight: 700, fontSize: 17, marginBottom: 2 }}>
            <AirportLink code={origin} />
            <span style={{ color: 'var(--text-muted)', margin: '0 8px', fontWeight: 400 }}>→</span>
            <AirportLink code={destination} />
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            {originAirport?.city} → {destAirport?.city}
            {dist ? ` · ${fmtKm(dist)}` : ''}
            {' · '}ref ${refP}
          </div>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {sims.some(({ aircraft }) => aircraft?.status === 'grounded') && (
            <span style={{
              fontSize: 11, fontWeight: 600, padding: '2px 8px', borderRadius: 4,
              background: 'rgba(248,81,73,0.12)', color: 'var(--red)',
              border: '1px solid rgba(248,81,73,0.35)',
            }}>
              <Glyph e="⚠️" /> Disrupted
            </span>
          )}
          {sims.some(({ type: t }) =>
            t?.runwayFt && ((originAirport?.runwayFt && t.runwayFt > originAirport.runwayFt) ||
                            (destAirport?.runwayFt  && t.runwayFt > destAirport.runwayFt))) && (
            <span title="Opened before runway-length limits existed — grandfathered and allowed to keep flying, but this aircraft could not launch here today." style={{
              fontSize: 11, fontWeight: 600, padding: '2px 8px', borderRadius: 4,
              background: 'rgba(210,153,34,0.12)', color: 'var(--yellow)',
              border: '1px solid rgba(210,153,34,0.35)', cursor: 'help',
            }}>
              <Glyph e="⚠️" /> Runway waiver
            </span>
          )}
          <span style={{
            fontSize: 11, fontWeight: 600, padding: '2px 8px', borderRadius: 4,
            background: 'rgba(56,139,253,0.12)', color: 'var(--accent)',
            border: '1px solid rgba(56,139,253,0.3)',
          }}>
            {routes.length} aircraft · {totalFreq}× / wk
          </span>
        </div>
      </div>

      {/* ── Combined stats ────────────────────────────────────────────────── */}
      <div style={{
        display: 'flex', gap: 20, flexWrap: 'wrap',
        padding: '10px 14px', marginBottom: 14,
        background: 'var(--surface2)', borderRadius: 'var(--radius)',
        fontSize: 13,
      }}>
        <div>
          <div style={{ fontSize: 10, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 2 }}>Avg Load</div>
          <div style={{ fontWeight: 700, color: loadColor }}>
            {formatPercent(blendedLoad)}
            <span style={{ display: 'inline-block', marginLeft: 8, width: 60, height: 6, background: 'var(--surface3)', borderRadius: 3, verticalAlign: 'middle', overflow: 'hidden' }}>
              <span style={{ display: 'block', height: '100%', width: `${Math.min(100, blendedLoad * 100)}%`, background: loadColor, borderRadius: 3 }} />
            </span>
          </div>
        </div>
        <div title="Quality score (0–100) — drives your share of passengers vs competitors. Open the route for the full breakdown.">
          <div style={{ fontSize: 10, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 2 }}>Quality</div>
          <div style={{ fontWeight: 700, color: qualColor }}>{quality != null ? Math.round(quality) : '—'}</div>
        </div>
        <div>
          <div style={{ fontSize: 10, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 2 }}>Pax / wk</div>
          <div style={{ fontWeight: 700 }}>{totalPax.toLocaleString()}</div>
        </div>
        <div>
          <div style={{ fontSize: 10, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 2 }}>Revenue / wk</div>
          <div style={{ fontWeight: 700, color: 'var(--green)' }}>+{formatMoney(totalRev)}</div>
        </div>
        <div>
          <div style={{ fontSize: 10, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 2 }}>Op Cost / wk</div>
          <div style={{ fontWeight: 700, color: 'var(--red)' }}>−{formatMoney(totalOp)}</div>
        </div>
        <div>
          <div style={{ fontSize: 10, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 2 }} title={PROFIT_HELP[basis]}>{PROFIT_SHORT[basis]}</div>
          <div style={{ fontWeight: 700, color: profitColor }}>
            {totalProfit >= 0 ? '+' : ''}{formatMoney(totalProfit)}
          </div>
          {basis === BASIS_FULL && totalFixed > 0 && (
            <div style={{ fontSize: 10, color: 'var(--text-dim)', marginTop: 1 }}>
              after {formatMoney(totalFixed)} lease + maint
            </div>
          )}
        </div>
      </div>

      {/* ── Catering service ──────────────────────────────────────────────── */}
      <div style={{
        display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap',
        gap: 12, padding: '10px 14px', marginBottom: 14,
        background: 'var(--surface2)', borderRadius: 'var(--radius)',
      }}>
        <div style={{ minWidth: 220, flex: '1 1 260px' }}>
          <CateringSelector
            value={groupCatLevel ?? 'full'}
            onChange={setGroupCatering}
            distKm={dist}
            compact
            plans={state.cateringPlans}
            config={sims[0]?.aircraft?.config ?? null}
            capNote={routes[0] ? stateCateringCapReport(state, origin, destination, groupCatLevel ?? 'full', routeStops(routes[0])) : null}
            kitchenNote={routes[0] ? stateCateringKitchenReport(state, origin, destination, groupCatLevel ?? 'full', routeStops(routes[0])) : null}
            label={groupCatLevel ? 'Catering service' : 'Catering service · mixed across aircraft'}
          />
        </div>
        <div style={{ textAlign: 'right', fontSize: 12, whiteSpace: 'nowrap' }}>
          <div style={{ fontSize: 10, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 2 }}>
            Catering net / wk
          </div>
          <div>
            <span style={{ color: 'var(--green)' }}>+{formatMoney(totalCatRev)}</span>
            <span style={{ color: 'var(--text-dim)', margin: '0 4px' }}>·</span>
            <span style={{ color: 'var(--red)' }}>−{formatMoney(totalCatCost)}</span>
          </div>
          <div style={{ fontWeight: 700, color: (totalCatRev - totalCatCost) >= 0 ? 'var(--green)' : 'var(--red)' }}>
            {(totalCatRev - totalCatCost) >= 0 ? '+' : ''}{formatMoney(totalCatRev - totalCatCost)}
          </div>
        </div>
      </div>

      {/* ── Per-aircraft table ────────────────────────────────────────────── */}
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
          <thead>
            <tr style={{ borderBottom: '1px solid var(--border)' }}>
              {['Aircraft', 'Tail', 'Freq', 'Seats/wk', 'Load', 'Revenue/wk', 'Op Cost/wk', 'Block hrs', 'Fares', ''].map(h => (
                <th key={h} style={{ padding: '4px 8px', textAlign: 'left', color: 'var(--text-muted)', fontWeight: 500, whiteSpace: 'nowrap' }}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sims.map(({ route, aircraft, type, result, blockHrs }) => (
              <AircraftRow
                key={route.id}
                route={route}
                aircraft={aircraft}
                type={type}
                result={result}
                blockHrs={blockHrs}
                onClose={onClose}
                onPriceChange={onPriceChange}
              />
            ))}
          </tbody>
        </table>
      </div>

      {/* ── Footer actions ────────────────────────────────────────────────── */}
      <div style={{ marginTop: 12, display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <button className="btn btn-ghost" style={{ fontSize: 13 }} onClick={onViewDetail}>
          Details →
        </button>
        <button className="btn btn-primary" style={{ fontSize: 13 }} onClick={onAddFlights}>
          + Add Flights
        </button>
      </div>
    </div>
  );
}

// ─── Per-aircraft table row ───────────────────────────────────────────────────

// ─── Class metadata ───────────────────────────────────────────────────────────
// (shared with the planner and fare editor — see FareEditor.jsx)

// ─── Bulk pricing helpers ─────────────────────────────────────────────────────

// Union of cabins that actually carry seats across a set of route groups, in the
// canonical first→economy order. Used to decide which class controls to show.
function classesPresentIn(groups) {
  const present = new Set();
  for (const g of groups) {
    for (const cls of CLASS_ORDER) {
      if (g.classLoads?.[cls] != null) present.add(cls);
    }
  }
  return CLASS_ORDER.filter(cls => present.has(cls));
}

// Sum of aircraft deployments across a set of groups (for "N aircraft" labels).
function aircraftCountIn(groups) {
  return groups.reduce((s, g) => s + g.routes.length, 0);
}

// A row of per-class percentage inputs. `values` maps class → string; empty/0 means
// "leave this cabin unchanged". onChange(cls, rawString) bubbles edits up.
function PerClassPercentRow({ classes, values, onChange }) {
  if (classes.length === 0) {
    return <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>No priced cabins in this selection.</div>;
  }
  return (
    <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
      {classes.map(cls => {
        const v = values[cls] ?? '';
        const n = parseFloat(v);
        const tint = !isNaN(n) && n !== 0 ? (n > 0 ? 'var(--green)' : 'var(--red)') : 'var(--border)';
        return (
          <label key={cls} style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 }}>
            <span style={{ color: CLASS_COLORS[cls], fontWeight: 600 }}>{CLASS_LABELS[cls]}</span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
              <input
                type="number"
                inputMode="numeric"
                step="1"
                placeholder="0"
                value={v}
                onChange={e => onChange(cls, e.target.value)}
                style={{
                  width: 64, padding: '5px 7px', fontSize: 13, textAlign: 'right',
                  background: 'var(--surface)', color: 'var(--text)',
                  border: `1px solid ${tint}`, borderRadius: 6,
                }}
              />
              <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>%</span>
            </span>
          </label>
        );
      })}
    </div>
  );
}

// ─── Fare cliff (restricted worlds) ───────────────────────────────────────────
//
// Restricted worlds choke demand exponentially once a fare passes ~1.10x its
// reference (nwrYieldChokeFactor). +50% on a reference fare keeps ~0.1% of the
// passengers. These surfaces say so BEFORE the fare lands — and offer the way
// back — because a Piston Age airline went bankrupt on one bulk +50% it had no
// warning about and no quick way to undo (see models/fareCliff.js).

const cliffPct = () => Math.round((fareCliffRatio() - 1) * 100);
const cliffPctMax = () => Math.round((fareCliffRatioMax() - 1) * 100);

const CABIN_SHORT = { economy: 'Economy', premiumEconomy: 'Prem Eco', businessClass: 'Business', firstClass: 'First' };

function FareCliffWarning({ preview }) {
  if (!preview || preview.over.length === 0) return null;
  const n = preview.over.length;
  return (
    <div role="alert" style={{
      padding: '8px 12px', borderRadius: 8, fontSize: 12.5, lineHeight: 1.5,
      background: 'rgba(248,81,73,0.10)', border: '1px solid rgba(248,81,73,0.4)', color: 'var(--text)',
    }}>
      <Glyph e="⚠" /> <b>{n} of {preview.pairs} route{preview.pairs !== 1 ? 's' : ''}</b> would be priced
      past the fare cliff ({cliffPct()}–{cliffPctMax()}% above reference, higher for better-rated routes,
      lower where rivals fly). Past it, every extra 1% on the fare cuts demand by about {fareCliffDropPct()}%: a route with far
      more demand than seats can stay full for a while, but at +50% most routes keep almost nobody.
    </div>
  );
}

// Two different statements, kept apart on purpose ("all my routes are above the
// fare cliff but still have a 90%+ projected load", Discord 2026-09-24):
//   red   — the cliff is COSTING these routes passengers this week;
//   amber — past the cliff, but demand still covers the seats, so they are full.
function FareCliffBanner({ pairs, onTrim, onReset, onShow }) {
  const costing = pairs.filter(p => p.costing !== false);
  const full    = pairs.filter(p => p.costing === false);
  const margin  = Math.round(FARE_CLIFF_TRIM_MARGIN * 100);
  const list = (ps) => ps.slice(0, 4).map(p => {
    // Name the cabins that are costing passengers; on a still-full pair none
    // are, so name every cabin past the cliff rather than none.
    const costingCabins = p.cabins.filter(c => c.costing !== false);
    const cab = (costingCabins.length ? costingCabins : p.cabins).map(c => CABIN_SHORT[c.cls] ?? c.cls);
    return `${p.origin}–${p.destination}${cab.length && cab.join() !== 'Economy' ? ` (${cab.join(', ')})` : ''}`;
  }).join(', ') + (ps.length > 4 ? `, +${ps.length - 4} more` : '');
  const trimTitle = `Lower only the cabins past the cliff to ${margin}% under it — every other fare, and the rest of your markup, stays as it is`;
  const resetTitle = 'Put every cabin on these routes back to its market reference fare';
  return (
    <div style={{ marginBottom: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
      {costing.length > 0 && (
        <div role="alert" style={{
          display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap',
          padding: '10px 12px', borderRadius: 'var(--radius)',
          background: 'rgba(248,81,73,0.10)', border: '1px solid rgba(248,81,73,0.4)',
          borderLeft: '3px solid var(--red)', fontSize: 12.5, lineHeight: 1.5,
        }}>
          <div style={{ flex: 1, minWidth: 220 }}>
            <div style={{ fontWeight: 700 }}>
              <Glyph e="⚠" /> {costing.length} route{costing.length !== 1 ? 's are' : ' is'} losing passengers to the fare cliff
            </div>
            <div style={{ color: 'var(--text-muted)' }}>
              Priced past the point where demand collapses, and it is costing seats this week ({list(costing)}).
              In premium cabins the passengers you price out trade down to economy.
              The cliff moves: it rises and falls with each route&apos;s quality (on-time, rating, aircraft age),
              and in economy it drops 5% for every rival on the pair — so a fare set just under it can end up over it.
            </div>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button className="btn btn-primary" style={{ fontSize: 12.5 }} onClick={() => onTrim(costing)} title={trimTitle}>
              Trim {costing.length === 1 ? 'it' : `all ${costing.length}`} under the cliff
            </button>
            {onShow && (
              <button className="btn btn-ghost" style={{ fontSize: 12.5 }} onClick={onShow}
                title="Filter the list to every route priced past the cliff">
                Show them
              </button>
            )}
            <button className="btn btn-ghost" style={{ fontSize: 12.5 }} onClick={() => onReset(costing)} title={resetTitle}>
              Reset to reference
            </button>
          </div>
        </div>
      )}
      {full.length > 0 && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap',
          padding: '8px 12px', borderRadius: 'var(--radius)',
          background: 'rgba(210,153,34,0.08)', border: '1px solid rgba(210,153,34,0.35)',
          borderLeft: '3px solid var(--yellow)', fontSize: 12.5, lineHeight: 1.5,
        }}>
          <div style={{ flex: 1, minWidth: 220, color: 'var(--text-muted)' }}>
            <span style={{ color: 'var(--text)', fontWeight: 600 }}>
              {full.length} route{full.length !== 1 ? 's are' : ' is'} past the fare cliff but still full
            </span>
            {' '}({list(full)}). Demand there is far above your seats, so you are not losing passengers yet — but
            each extra 1% on the fare now cuts demand by about {fareCliffDropPct()}%, and a rival or a quiet season can tip it over.
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button className="btn btn-ghost" style={{ fontSize: 12 }} onClick={() => onTrim(full)} title={trimTitle}>
              Trim {full.length === 1 ? 'it' : 'these'}
            </button>
            {onShow && (
              <button className="btn btn-ghost" style={{ fontSize: 12 }} onClick={onShow}
                title="Filter the list to every route priced past the cliff">
                Show them
              </button>
            )}
            <button className="btn btn-ghost" style={{ fontSize: 12 }} onClick={() => onReset(full)} title={resetTitle}>
              Reset {full.length === 1 ? 'it' : 'these'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Filter-based bulk pricing modal ──────────────────────────────────────────
//
// Lets the player target routes by per-class occupancy (load-factor) range, then
// shift fares by a percentage on every matching route at once.
function BulkPricingModal({ allGroups, onApplyToGroups, previewCliff, onResetGroups, onClose }) {
  const confirm = useConfirm();
  const presentClasses = classesPresentIn(allGroups);

  // Per-class occupancy filter: { enabled, min, max } as percentages (0–100).
  const [filters, setFilters] = useState(() => {
    const f = {};
    for (const cls of presentClasses) f[cls] = { enabled: false, min: 0, max: 60 };
    return f;
  });
  // Per-class percentage adjustments (string inputs).
  const [pct, setPct] = useState({});

  const enabledClasses = presentClasses.filter(cls => filters[cls]?.enabled);

  // A group matches when, for every enabled class filter, the group has seats in
  // that cabin and its occupancy falls within [min, max]. No filters ⇒ match all.
  const matching = allGroups.filter(g => {
    if (enabledClasses.length === 0) return true;
    return enabledClasses.every(cls => {
      const lf = g.classLoads?.[cls];
      if (lf == null) return false;
      const pctLf = lf * 100;
      return pctLf >= filters[cls].min && pctLf <= filters[cls].max;
    });
  });

  const adjustedClasses = Object.entries(pct)
    .filter(([, v]) => { const n = parseFloat(v); return !isNaN(n) && n !== 0; })
    .map(([k]) => k);

  const canApply = matching.length > 0 && adjustedClasses.length > 0;
  const cliff = canApply && previewCliff ? previewCliff(matching, pct) : null;

  async function apply() {
    if (cliff?.newlyOver > 0 && !(await confirm({
      title: `Price ${cliff.newlyOver} route${cliff.newlyOver !== 1 ? 's' : ''} past the demand cliff?`,
      body: `These fares end up past the fare cliff (${cliffPct()}–${cliffPctMax()}% above reference, depending on the route), where each extra 1% cuts demand by about ${fareCliffDropPct()}%. Full routes can absorb some of that; thinner ones empty fast. You can undo it with “Reset to reference”.`,
      danger: true, confirmLabel: 'Apply anyway',
    }))) return;
    onApplyToGroups(matching, pct);
    onClose();
  }

  const setFilter = (cls, patch) =>
    setFilters(f => ({ ...f, [cls]: { ...f[cls], ...patch } }));

  const label = { fontSize: 11, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em', fontWeight: 600 };

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 2500,
        display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '6vh 16px', overflowY: 'auto',
      }}
    >
      <div
        onClick={e => e.stopPropagation()}
        className="card"
        style={{ width: 560, maxWidth: '100%', maxHeight: '88vh', overflowY: 'auto' }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
          <div style={{ fontSize: 17, fontWeight: 700 }}><Glyph e="⚖️" /> Bulk Pricing by Occupancy</div>
          <button className="btn btn-ghost" style={{ fontSize: 13 }} onClick={onClose}>✕</button>
        </div>
        <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 16 }}>
          Target routes by how full each cabin is, then shift those fares by a percentage.
          A typical move: find cabins running under ~50% full and cut fares to fill them, or
          raise fares on cabins running hot.
        </div>

        {/* ── Occupancy criteria ─────────────────────────────────────────── */}
        <div style={{ ...label, marginBottom: 8 }}>1 · Match by cabin occupancy</div>
        {presentClasses.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 16 }}>No passenger routes to filter.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 18 }}>
            {presentClasses.map(cls => {
              const f = filters[cls];
              return (
                <div key={cls} style={{
                  display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap',
                  padding: '8px 10px', borderRadius: 8,
                  background: f.enabled ? 'var(--surface2)' : 'transparent',
                  border: `1px solid ${f.enabled ? CLASS_COLORS[cls] : 'var(--border)'}`,
                  opacity: f.enabled ? 1 : 0.7,
                }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 120, cursor: 'pointer' }}>
                    <input type="checkbox" checked={f.enabled} onChange={e => setFilter(cls, { enabled: e.target.checked })} />
                    <span style={{ color: CLASS_COLORS[cls], fontWeight: 700, fontSize: 13 }}>{CLASS_LABELS[cls]}</span>
                  </label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, opacity: f.enabled ? 1 : 0.5 }}>
                    <span style={{ color: 'var(--text-muted)' }}>load</span>
                    <input type="number" min="0" max="100" value={f.min} disabled={!f.enabled}
                      onChange={e => setFilter(cls, { min: Math.max(0, Math.min(100, parseInt(e.target.value, 10) || 0)) })}
                      style={{ width: 56, padding: '4px 6px', textAlign: 'right', background: 'var(--surface)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 6 }} />
                    <span style={{ color: 'var(--text-muted)' }}>%–</span>
                    <input type="number" min="0" max="100" value={f.max} disabled={!f.enabled}
                      onChange={e => setFilter(cls, { max: Math.max(0, Math.min(100, parseInt(e.target.value, 10) || 0)) })}
                      style={{ width: 56, padding: '4px 6px', textAlign: 'right', background: 'var(--surface)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 6 }} />
                    <span style={{ color: 'var(--text-muted)' }}>%</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* ── Matching count ─────────────────────────────────────────────── */}
        <div style={{
          padding: '8px 12px', borderRadius: 8, marginBottom: 18, fontSize: 13,
          background: matching.length > 0 ? 'rgba(56,139,253,0.10)' : 'var(--surface2)',
          border: `1px solid ${matching.length > 0 ? 'rgba(56,139,253,0.3)' : 'var(--border)'}`,
        }}>
          {enabledClasses.length === 0
            ? <><b>{matching.length}</b> city pair{matching.length !== 1 ? 's' : ''} ({aircraftCountIn(matching)} aircraft) — all routes, no occupancy filter set.</>
            : <><b>{matching.length}</b> city pair{matching.length !== 1 ? 's' : ''} ({aircraftCountIn(matching)} aircraft) match your occupancy criteria.</>}
        </div>

        {/* ── Adjustment ─────────────────────────────────────────────────── */}
        <div style={{ ...label, marginBottom: 8 }}>2 · Adjust fares by %</div>
        <div style={{ marginBottom: 18 }}>
          <PerClassPercentRow
            classes={presentClasses}
            values={pct}
            onChange={(cls, v) => setPct(p => ({ ...p, [cls]: v }))}
          />
          <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 8 }}>
            Positive raises fares, negative cuts them. Blank cabins are left unchanged. New fares are capped at the per-cabin ceiling.
          </div>
          {cliff && <div style={{ marginTop: 10 }}><FareCliffWarning preview={cliff} /></div>}
        </div>

        {/* ── Actions ────────────────────────────────────────────────────── */}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
          {onResetGroups && (
            <button
              className="btn btn-ghost"
              style={{ marginRight: 'auto' }}
              disabled={matching.length === 0}
              title="Put every cabin on the matching routes back to its market reference fare"
              onClick={() => { onResetGroups(matching); onClose(); }}
            >
              Reset {matching.length} to reference
            </button>
          )}
          <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button
            className="btn btn-primary"
            disabled={!canApply}
            title={!canApply ? 'Set at least one fare adjustment and match at least one route' : ''}
            onClick={apply}
          >
            Apply to {matching.length} route{matching.length !== 1 ? 's' : ''}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Selection action bar ─────────────────────────────────────────────────────
//
// Appears when the player has ticked one or more route cards. Offers the same
// per-class % adjustment, applied only to the explicitly selected routes.
function SelectionActionBar({ groups, onApplyToGroups, previewCliff, onResetGroups, cliffGroupCount = 0, onTrimGroups, onSetCatering, onApplyFrequency, onCloseGroups, onClear, cateringPlans = null }) {
  const confirm = useConfirm();
  const [pct, setPct] = useState({});
  const [catering, setCatering] = useState('');
  const classes = classesPresentIn(groups);

  const adjustedClasses = Object.entries(pct)
    .filter(([, v]) => { const n = parseFloat(v); return !isNaN(n) && n !== 0; })
    .map(([k]) => k);

  const cliff = adjustedClasses.length > 0 && previewCliff ? previewCliff(groups, pct) : null;

  const apply = async () => {
    if (cliff?.newlyOver > 0 && !(await confirm({
      title: `Price ${cliff.newlyOver} route${cliff.newlyOver !== 1 ? 's' : ''} past the demand cliff?`,
      body: `These fares end up past the fare cliff (${cliffPct()}–${cliffPctMax()}% above reference, depending on the route), where each extra 1% cuts demand by about ${fareCliffDropPct()}%. Full routes can absorb some of that; thinner ones empty fast. You can undo it with “Reset to ref”.`,
      danger: true, confirmLabel: 'Apply anyway',
    }))) return;
    onApplyToGroups(groups, pct);
    setPct({});
  };

  return (
    <div style={{
      position: 'sticky', top: 8, zIndex: 50, marginBottom: 14,
      display: 'flex', alignItems: 'flex-end', gap: 16, flexWrap: 'wrap',
      padding: '12px 16px', borderRadius: 10,
      background: 'var(--surface2)', border: '1px solid var(--accent)',
      boxShadow: '0 4px 16px rgba(0,0,0,0.25)',
    }}>
      <div style={{ fontSize: 13, fontWeight: 700, whiteSpace: 'nowrap' }}>
        {groups.length} selected
        <div style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-muted)' }}>{aircraftCountIn(groups)} aircraft</div>
      </div>
      <PerClassPercentRow
        classes={classes}
        values={pct}
        onChange={(cls, v) => setPct(p => ({ ...p, [cls]: v }))}
      />
      <button
        className="btn btn-primary"
        style={{ fontSize: 13 }}
        disabled={adjustedClasses.length === 0}
        onClick={apply}
      >
        Apply %
      </button>
      {onResetGroups && (
        <button
          className="btn btn-ghost"
          style={{ fontSize: 13 }}
          onClick={() => onResetGroups(groups)}
          title="Put every cabin on the selected routes back to its market reference fare"
        >
          Reset to ref
        </button>
      )}
      {onTrimGroups && cliffGroupCount > 0 && (
        <button
          className="btn btn-ghost"
          style={{ fontSize: 13 }}
          onClick={() => onTrimGroups(groups)}
          title={`Lower only the cabins past the fare cliff to ${Math.round(FARE_CLIFF_TRIM_MARGIN * 100)}% under it — every other fare stays as it is`}
        >
          Trim {cliffGroupCount} under cliff
        </button>
      )}
      {cliff && cliff.over.length > 0 && (
        <div style={{ flexBasis: '100%' }}><FareCliffWarning preview={cliff} /></div>
      )}

      {/* Bulk catering */}
      <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 }}>
        <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>Catering</span>
        <span style={{ display: 'flex', gap: 4 }}>
          <select
            className="form-select"
            value={catering}
            onChange={e => setCatering(e.target.value)}
            style={{ width: 'auto', fontSize: 12, padding: '4px 6px' }}
          >
            <option value="">— unchanged —</option>
            {CATERING_LEVEL_ORDER.map(id => (
              <option key={id} value={id}>{CATERING_LEVELS[id].name}</option>
            ))}
            {Object.values(cateringPlans ?? {}).length > 0 && (
              <optgroup label="Your service plans">
                {Object.values(cateringPlans).sort((a, b) => a.name.localeCompare(b.name)).map(p => (
                  <option key={p.id} value={planRef(p.id)}>{p.name}</option>
                ))}
              </optgroup>
            )}
          </select>
          <button
            className="btn btn-ghost"
            style={{ fontSize: 12 }}
            disabled={!catering}
            onClick={() => { onSetCatering(groups, catering); setCatering(''); }}
          >
            Set
          </button>
        </span>
      </label>

      <div style={{ display: 'flex', gap: 8, marginLeft: 'auto' }}>
        <button
          className="btn"
          style={{ fontSize: 13, background: 'rgba(248,81,73,0.1)', color: 'var(--red)', border: '1px solid rgba(248,81,73,0.3)' }}
          onClick={() => onCloseGroups(groups)}
          title="Close every selected route and free their aircraft"
        >
          Close routes
        </button>
        <button className="btn btn-ghost" style={{ fontSize: 13 }} onClick={onClear}>Clear</button>
      </div>

      {/* Bulk frequency — its own row: the plan summary needs the width. */}
      {onApplyFrequency && <BulkFrequencyControls groups={groups} onApply={onApplyFrequency} />}
    </div>
  );
}

// ─── Bulk frequency ───────────────────────────────────────────────────────────
//
// Discord, Barca 2026-10-16: "Bulk pricing but instead it adjusts route
// frequency." Same two doors as bulk pricing — the header button opens a modal
// that matches routes by how full they are, and the selection bar applies to
// the ticked rows — and both preview and apply through planBulkFrequencyBatched,
// the engine's own plan split into server-sized writes, so the summary under the
// controls is what Apply does.
//
// Frequency is per AIRCRAFT (each tail on a pair is its own route), so "+2"
// means two more flights a week on every aircraft on the matching pairs.
function routeIdsOf(groups) {
  return groups.flatMap(g => g.routes.map(r => r.id));
}

/**
 * The selection bar's frequency row: mode + value and the live plan for the
 * ticked `groups` — components/FrequencyControls.jsx, shared with Fleet.
 * `onApply(plan, spec)` receives the plan the player was shown.
 */
function BulkFrequencyControls({ groups, onApply }) {
  return <RouteFrequencyControls routeIds={routeIdsOf(groups)} onApply={onApply} />;
}
function BulkFrequencyModal({ allGroups, onApply, onClose }) {
  const { state } = useGame();
  const [useLoad, setUseLoad] = useState(false);
  const [minLoad, setMinLoad] = useState(85);
  const [maxLoad, setMaxLoad] = useState(100);
  const [mode, setMode]     = useState('delta');
  const [delta, setDelta]   = useState(1);
  const [target, setTarget] = useState(7);
  const value = mode === 'delta' ? delta : mode === 'set' ? target : 0;

  const matching = useMemo(() => allGroups.filter(g => {
    if (!useLoad) return true;
    const lf = (g.avgLoad ?? 0) * 100;
    return lf >= minLoad && lf <= maxLoad;
  }), [allGroups, useLoad, minLoad, maxLoad]);
  const routeIds = useMemo(() => routeIdsOf(matching), [matching]);
  const ready = routeIds.length > 0 && (mode !== 'delta' || delta !== 0);
  const plan = useMemo(
    () => (ready ? planBulkFrequencyBatched(state, routeIds, { mode, value }) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state.routes, state.fleet, state.cargoRoutes, state.gates, state.allianceSlotPool, routeIds, mode, value, ready]);

  const label = { fontSize: 11, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em', fontWeight: 600 };
  const numIn = { width: 56, padding: '4px 6px', textAlign: 'right', background: 'var(--surface)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 6 };

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 2500,
        display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '6vh 16px', overflowY: 'auto',
      }}
    >
      <div onClick={e => e.stopPropagation()} className="card" style={{ width: 560, maxWidth: '100%', maxHeight: '88vh', overflowY: 'auto' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
          <div style={{ fontSize: 17, fontWeight: 700 }}><Glyph e="⏱" /> Bulk Frequency</div>
          <button className="btn btn-ghost" style={{ fontSize: 13 }} onClick={onClose}>✕</button>
        </div>
        <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 16, lineHeight: 1.5 }}>
          Change flights per week on many routes at once — add flights where aircraft run full, trim
          them where they don't. Every change is checked exactly like the route's + button (aircraft
          hours, gate slots, frequency caps); a route that can't take the whole change gets as much as fits.
        </div>

        <div style={{ ...label, marginBottom: 8 }}>1 · Match by load factor</div>
        <div style={{
          display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 12,
          padding: '8px 10px', borderRadius: 8,
          background: useLoad ? 'var(--surface2)' : 'transparent',
          border: `1px solid ${useLoad ? 'var(--accent)' : 'var(--border)'}`, opacity: useLoad ? 1 : 0.75,
        }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>
            <input type="checkbox" checked={useLoad} onChange={e => setUseLoad(e.target.checked)} />
            Only pairs running
          </label>
          <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, opacity: useLoad ? 1 : 0.5 }}>
            <input type="number" min="0" max="100" value={minLoad} disabled={!useLoad} style={numIn}
              onChange={e => setMinLoad(Math.max(0, Math.min(100, parseInt(e.target.value, 10) || 0)))} />
            <span style={{ color: 'var(--text-muted)' }}>%–</span>
            <input type="number" min="0" max="100" value={maxLoad} disabled={!useLoad} style={numIn}
              onChange={e => setMaxLoad(Math.max(0, Math.min(100, parseInt(e.target.value, 10) || 0)))} />
            <span style={{ color: 'var(--text-muted)' }}>% full</span>
          </span>
        </div>
        <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 18 }}>
          <b style={{ color: 'var(--text)' }}>{matching.length}</b> city pair{matching.length !== 1 ? 's' : ''} ({aircraftCountIn(matching)} aircraft)
          {useLoad ? ' match.' : ' — all routes, no load filter set.'}
        </div>

        <div style={{ ...label, marginBottom: 8 }}>2 · Change flights per week</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 18 }}>
          <div style={{ display: 'flex', border: '1px solid var(--border)', borderRadius: 6, overflow: 'hidden', width: 'fit-content' }}>
            {FREQ_MODES.map(m => (
              <button key={m.id} type="button" data-freq-mode={m.id} onClick={() => setMode(m.id)}
                style={{
                  padding: '5px 12px', fontSize: 12, fontWeight: 600, cursor: 'pointer', border: 'none',
                  background: mode === m.id ? 'var(--accent)' : 'transparent',
                  color: mode === m.id ? '#fff' : 'var(--text-muted)',
                }}>
                {m.label}
              </button>
            ))}
          </div>
          {mode === 'delta' && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <NumberStepper size="sm" live value={delta} min={-98} max={98} onChange={setDelta}
                ariaLabel="flights per week to add or remove on each aircraft" decTitle="One fewer" incTitle="One more" />
              <span style={{ color: 'var(--text-muted)' }}>flights/wk on each aircraft (negative removes; never below 1/wk)</span>
            </span>
          )}
          {mode === 'set' && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <NumberStepper size="sm" live value={target} min={1} max={MAX_FREQ_UI} onChange={setTarget}
                ariaLabel="flights per week on each aircraft" decTitle="One fewer" incTitle="One more" />
              <span style={{ color: 'var(--text-muted)' }}>flights/wk on each aircraft</span>
            </span>
          )}
          {mode === 'max' && (
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Adds flights one at a time, round the matching routes, until each aircraft is out of hours
              or an airport is out of slots — an aircraft flying two of these routes shares its spare hours between them.
            </span>
          )}
          {plan && <FrequencyPlanSummary plan={plan} mode={mode} />}
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button
            className="btn btn-primary"
            disabled={!plan || plan.changed === 0}
            title={!plan ? 'Match at least one route and set a change' : plan.changed === 0 ? 'Nothing would change' : ''}
            onClick={() => { onApply(plan, { routeIds, mode, value }); onClose(); }}
          >
            Apply to {plan?.changed ?? 0} aircraft
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Per-class pricing panel ──────────────────────────────────────────────────

// Exported for tools/fare-cliff-trim-ui-test.mjs (SSR of the real panel).
export function PricingPanel({ route, aircraft, type }) {
  const { state, dispatch } = useGame();
  const config = aircraft?.config ?? (type ? { economy: type.seats } : {});
  // Fares belong to the PAIR, so a cabin another aircraft on the pair sells is
  // this route's fare too. Showing only this tail's cabins hid them: the cliff
  // banner named "IST–LHR (First)" while the A321 row's editor offered only
  // Business / Prem Eco / Economy, all at reference (Discord, Dunno23 2026-10-19).
  const pairCabins = useMemo(() => {
    const key = routePairKey(route.origin, route.destination);
    const fleetById = new Map((state.fleet ?? []).map(a => [a.id, a]));
    const out = new Set();
    for (const r of state.routes ?? []) {
      if (r.id === route.id || routePairKey(r.origin, r.destination) !== key) continue;
      const a = fleetById.get(r.aircraftId);
      const cfg = a?.config ?? (a ? { economy: getAircraftType(a.typeId)?.seats ?? 0 } : {});
      for (const [cls, n] of Object.entries(cfg)) if (n > 0 && !((config[cls] ?? 0) > 0)) out.add(cls);
    }
    return [...out];
  }, [state.routes, state.fleet, route.id, route.origin, route.destination, config]);
  const basis  = loadProfitBasis();

  // Forecast the DRAFT fares through the sanctioned shared projection —
  // projectRouteAddition with replacesRouteId is the repricing case: it drops
  // this route before re-adding it, so the edit isn't previewed as competing
  // with its own old self, and it contests the same rivals the tick does.
  // A bare simulateRoute here would hand the route the entire demand pool.
  // `month` (optional, 1–12): the same projection for that month of the year —
  // the 12-month outlook (FareOutlook.jsx). A seasonal route out of season
  // that month is { dormant: true }.
  const gdNow = currentGameDate(state);
  let fixedShareMemo = null;
  const project = (draftFares, month = null) => {
    if (!aircraft) return null;
    if (month != null && !isRouteActive(route, month)) return { dormant: true };
    const proj = projectRouteAddition(state, {
      origin: route.origin,
      destination: route.destination,
      aircraft,
      weeklyFrequency: route.weeklyFrequency,
      classPrices: draftFares,
      ticketPrice: draftFares.economy ?? route.ticketPrice,
      cateringLevel: route.cateringLevel,
      season: route.season,
      replacesRouteId: route.id,
      ...(month != null ? { gameDate: { ...gdNow, month } } : {}),
    });
    const result = proj?.mature;
    if (!result) return null;
    // Fixed share on the same block-hour basis the rest of the game now uses,
    // so "break-even" here means what "losing" means on the Routes list.
    // Worked out once per render: the outlook asks twelve times.
    if (fixedShareMemo == null) {
      const fixedByRoute = allocateFixedCosts({
        routes: state.routes ?? [], cargoRoutes: state.cargoRoutes ?? [], fleet: state.fleet ?? [],
      });
      fixedShareMemo = fixedByRoute[route.id] ?? 0;
    }
    const fixedShare = fixedShareMemo;
    const profit = routeProfit(result, fixedShare, basis);
    return {
      loadFactor: result.loadFactor,
      breakEven:  breakEvenLoad(result, fixedShare, basis),
      profit,
      profitLabel: formatMoney(profit),
      basisLabel: PROFIT_LABELS[basis],
      note: proj.shared ? 'shared pair — your slice' : null,
    };
  };

  return (
    <div style={{
      padding: '10px 12px',
      background: 'var(--surface3)', borderRadius: 'var(--radius)', marginTop: 4,
    }}>
      <FareEditor
        origin={route.origin}
        dest={route.destination}
        config={config}
        pairCabins={pairCabins}
        fares={route.classPrices}
        project={project}
        outlook={{
          project,
          formatProfit: formatMoney,
          currentMonth: gdNow?.month ?? null,
          // Anything besides the draft fares that moves the twelve projections.
          key: `${state.week}|${state.year}|${route.weeklyFrequency}|${route.aircraftId}|${JSON.stringify(state.seasonalFares ?? null)}|${basis}`,
        }}
        cliffFares={cliffFaresFor(state, route.origin, route.destination)}
        onCommitMany={(updates) =>
          dispatch({ type: 'UPDATE_CLASS_PRICES', routeId: route.id, updates })}
      />
      <RouteSeasonControl state={state} dispatch={dispatch} route={route} />
    </div>
  );
}

// Inline weekly-frequency stepper — nudge one aircraft's weekly frequency up or
// down in place, without closing and re-opening the route. Reductions free
// capacity and are always allowed (down to 1 — below that, use Remove to close
// the route). Increases run through frequencyChangeBlockReason (the exact guard
// the engine enforces: per-month peak block-hours, gate slots, regulatory caps),
// so when blocked the + explains why on hover / via a toast and nothing is
// silently rejected.
function FrequencyStepper({ route }) {
  const { state, dispatch } = useGame();
  const freq = route.weeklyFrequency ?? 1;
  return (
    <NumberStepper
      size="sm"
      value={freq}
      min={1}
      max={99}
      onChange={next => dispatch({ type: 'UPDATE_FREQUENCY', routeId: route.id, weeklyFrequency: next })}
      blockReason={next => frequencyChangeBlockReason(state, route.id, next)}
      blockedTitle="Can’t add a flight"
      ariaLabel={`flights per week, ${route.origin} to ${route.destination}`}
      decTitle={freq > 1 ? 'One fewer flight per week' : 'At the minimum. Use Remove to close this route'}
      incTitle="One more flight per week"
    />
  );
}

// ─── Per-aircraft table row ───────────────────────────────────────────────────

function AircraftRow({ route, aircraft, type, result, blockHrs, onClose, onPriceChange }) {
  const { state } = useGame();
  const bhCap = maxWeeklyBlockHoursFor(state);
  const curMonth = currentGameDate(state).month;
  const isDormant = !!route.season && !isRouteActive(route, curMonth);
  const [showPricing, setShowPricing] = useState(false);

  const loadColor = result
    ? (result.loadFactor > 0.7 ? 'var(--green)' : result.loadFactor > 0.4 ? 'var(--yellow)' : 'var(--red)')
    : 'var(--text-muted)';
  const bhPct   = blockHrs / bhCap;
  const bhColor = bhPct >= 0.95 ? 'var(--red)' : bhPct >= 0.75 ? 'var(--yellow)' : 'var(--text-muted)';
  const seatsPerWk = (type?.seats ?? 0) * route.weeklyFrequency;

  const isGrounded = aircraft?.status === 'grounded';
  const isStranded = !!route?.rangeStranded;   // not flying — out of range

  return (
    <>
      <tr style={{
        borderBottom: showPricing ? 'none' : '1px solid var(--border-subtle)',
        opacity: (isGrounded || isDormant || isStranded) ? 0.6 : 1,
        background: (isGrounded || isStranded) ? 'rgba(248,81,73,0.04)' : undefined,
      }}>
        <td style={{ padding: '7px 8px', fontWeight: 600 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {aircraft?.name ?? '—'}
            <SeasonBadge route={route} month={curMonth} />
            <OutOfRangeBadge route={route} />
            {isGrounded && (
              <span style={{
                fontSize: 9, fontWeight: 700, padding: '1px 5px', borderRadius: 3,
                background: 'rgba(248,81,73,0.15)', color: 'var(--red)',
                border: '1px solid rgba(248,81,73,0.3)',
                textTransform: 'uppercase', letterSpacing: '.04em',
              }} title={groundedTitle(aircraft)}>
                <Glyph e="🔧" /> {aircraft.groundedWeeksLeft}w
              </span>
            )}
          </div>
          <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>{type?.name ?? ''}</div>
        </td>
        <td style={{ padding: '7px 8px', fontFamily: 'monospace', fontSize: 11, color: 'var(--accent)' }}>
          {aircraft?.tailNumber ?? '—'}
        </td>
        <td style={{ padding: '7px 8px' }}><FrequencyStepper route={route} /></td>
        <td style={{ padding: '7px 8px', color: 'var(--text-muted)' }}>{seatsPerWk.toLocaleString()}</td>
        <td style={{ padding: '7px 8px' }}>
          {result ? (
            <span style={{ fontWeight: 600, color: loadColor }}>{formatPercent(result.loadFactor)}</span>
          ) : '—'}
        </td>
        <td style={{ padding: '7px 8px', color: 'var(--green)', fontWeight: 600 }}>
          {result ? `+${formatMoney(result.revenue)}` : '—'}
        </td>
        <td style={{ padding: '7px 8px', color: 'var(--red)' }}>
          {result ? `−${formatMoney(result.totalOpCost + (result.landingFee ?? 0))}` : '—'}
        </td>
        <td style={{ padding: '7px 8px', color: bhColor, fontWeight: 600 }}>
          {blockHrs > 0 ? `${blockHrs.toFixed(1)}h` : '—'}
        </td>
        <td style={{ padding: '7px 8px' }}>
          {/* Fare editor toggle — one click opens every cabin's fare for this route */}
          <button
            onClick={() => setShowPricing(v => !v)}
            title="Edit fares for every cabin on this route"
            style={{
              background: showPricing ? 'rgba(56,139,253,0.12)' : 'var(--surface3)',
              border: `1px solid ${showPricing ? 'var(--accent)' : 'var(--border)'}`,
              borderRadius: 'var(--radius)', padding: '3px 8px', cursor: 'pointer',
              color: showPricing ? 'var(--accent)' : 'var(--text)', fontSize: 12,
              display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap',
            }}
          >
            <Glyph e="✏️" /> Edit
            <span style={{ fontSize: 10, opacity: 0.7 }}>{showPricing ? '▴' : '▾'}</span>
          </button>
        </td>
        <td style={{ padding: '7px 8px' }}>
          <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
            <ReassignRouteButton route={route} />
            <button
              className="btn"
              style={{ padding: '3px 8px', fontSize: 11, background: 'rgba(248,81,73,0.1)', color: 'var(--red)', border: '1px solid rgba(248,81,73,0.3)' }}
              onClick={() => onClose(route.id)}
            >
              Remove
            </button>
          </div>
        </td>
      </tr>
      {showPricing && (
        <tr style={{ borderBottom: '1px solid var(--border-subtle)' }}>
          <td colSpan={10} style={{ padding: '0 8px 10px' }}>
            <PricingPanel route={route} aircraft={aircraft} type={type} />
          </td>
        </tr>
      )}
    </>
  );
}

// ─── Add-route / add-flights form ─────────────────────────────────────────────

export function AddRouteForm({ onClose, initialOrigin, initialDest }) {
  const { state, dispatch } = useGame();
  const { fleet, routes, hub, gates = {}, cargoRoutes = [], hubs = EMPTY_HUBS } = state;
  const bhCap = maxWeeklyBlockHoursFor(state);

  const isAddingFlights = initialOrigin != null && initialDest != null;

  // Hours already committed to an aircraft, measured the way the reducer
  // measures them: per-month PEAK, legs-aware, across the passenger AND cargo
  // networks, and including any routes a reserve is covering for it. The old
  // reading (annual sum of direct O&D hops on routes it flies right now) both
  // over-counted counter-seasonal schedules and — worse — showed a tail whose
  // network was out on cover as completely free, so this form offered a
  // grounded airframe as if it were spare metal and the reducer took the load.
  // (Asked of each tail's own routes — tailRoutes.js — because this form asks
  // it of every tail in the picker.)
  const ownRoutes = (a) => tailRoutesIn(routes, state.cargoRoutes, a?.id);
  const usedBlockHrsFor = (a) => {
    const mine = ownRoutes(a);
    return committedPeakBlockHours(a?.id, getAircraftType(a?.typeId), mine.pax, mine.cargo);
  };
  // …and in the months a route would fly. A tail full May–Oct is free Nov–Apr,
  // and ADD_ROUTE (blockHourFit with the route's months) accepts it there.
  const usedBlockHrsIn = (a, months) => {
    const mine = ownRoutes(a);
    return committedPeakBlockHoursIn(a?.id, getAircraftType(a?.typeId), mine.pax, mine.cargo, months);
  };

  // Freighters can't fly passenger routes (the reducer rejects them) — keep them
  // out of this form entirely; they're managed in the cargo planner.
  const paxFleet = fleet.filter(a => !getAircraftType(a.typeId)?.freighter);
  const hasHours = (a) => usedBlockHrsFor(a) < bhCap;

  // Airports an aircraft already serves. The reducer only lets a plane pick up
  // an extra route that touches one of them; an idle plane (no routes) is free
  // to go anywhere. Used to keep ineligible airframes out of the picker. Tag
  // stops count, and so do routes out on cover — they come home.
  const servedBy = (a) => new Set(
    tailCommitted(routes, state.cargoRoutes, a?.id).flatMap(r => routeStops(r))
  );

  // Default aircraft. In add-flights mode, prefer one already flying this pair
  // (merges frequency, no launch cost), then one whose network touches an endpoint
  // (passes the connectivity rule), then any idle passenger aircraft.
  const pairAircraftIds = isAddingFlights
    ? new Set(routes.filter(r =>
        (r.origin === initialOrigin && r.destination === initialDest) ||
        (r.origin === initialDest && r.destination === initialOrigin)
      ).map(r => r.aircraftId))
    : new Set();
  const connectsToPair = (a) => {
    const acRoutes = tailCommitted(routes, state.cargoRoutes, a.id);
    return acRoutes.length === 0 ||
      acRoutes.some(r => routeStops(r).some(c => c === initialOrigin || c === initialDest));
  };
  const defaultAircraft = isAddingFlights
    ? (paxFleet.find(a => pairAircraftIds.has(a.id) && hasHours(a))
        ?? paxFleet.find(a => hasHours(a) && connectsToPair(a)))
    : paxFleet.find(hasHours);

  const [origin, setOrigin] = useState(initialOrigin ?? hub);
  const [dest,   setDest]   = useState(initialDest   ?? '');
  const [aircraftId,  setAircraftId]  = useState(defaultAircraft?.id ?? '');
  const [frequency,   setFrequency]   = useState(7);
  const [fares,       setFares]       = useState({});   // per-cabin overrides; missing = reference
  const [season,      setSeason]      = useState(null); // null = year-round

  // Only offer aircraft that could actually be put on THIS pair: a fully idle
  // airframe (140h free, goes anywhere), or one whose existing network already
  // touches the origin or destination. Planes with no hours left are excluded
  // too. Listing the rest just invites a form the reducer will reject.
  const canServePair = (a) => {
    const served = servedBy(a);
    return served.size === 0 || served.has(origin) || (!!dest && served.has(dest));
  };
  // Reserves stay in the list — deploying one is legal, it just ends the
  // standby — but they sort last so the picker never lands on a paid-for
  // standby cover by default.
  // Hours are read in the chosen operating window, so picking Nov–Apr brings
  // back a tail whose summer is fully booked (JackG207174, Discord, 2 Nov 2026).
  const seasonMonths = routeActiveMonths({ season });
  const pickerFleet = paxFleet
    .filter(a => usedBlockHrsIn(a, seasonMonths) < bhCap && canServePair(a))
    .sort((a, b) => (Number(isReserve(a)) - Number(isReserve(b)))
      || (usedBlockHrsIn(a, seasonMonths) - usedBlockHrsIn(b, seasonMonths)));

  // Changing the origin/destination can strand the current selection (its
  // network no longer touches the pair) — fall back to the best remaining one.
  useEffect(() => {
    if (aircraftId && !pickerFleet.some(a => a.id === aircraftId)) {
      setAircraftId(pickerFleet[0]?.id ?? '');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [origin, dest, pickerFleet.length]);

  const aircraft = fleet.find(a => a.id === aircraftId);
  const type     = aircraft ? getAircraftType(aircraft.typeId) : null;

  const gd        = currentGameDate(state);
  const validDest = dest && dest !== origin && AIRPORTS.find(a => a.code === dest);

  // Fares: reference per cabin unless the player has set their own. If the O&D pair
  // is already flown, pricing is shared across the pair and edited from the route row.
  const formPairKey    = validDest ? [origin, dest].sort().join('-') : null;
  const existingFares  = formPairKey ? state.routePricing?.[formPairKey] : null;
  const effectiveFares = validDest
    ? { ...referenceClassPrices(origin, dest), ...(existingFares ?? fares) }
    : null;
  const cabinConfig    = aircraft?.config ?? (type ? { economy: type.seats } : null);

  // Projection, NOT a bare simulateRoute. The old call asked "what would this
  // aircraft carry alone in this market?" — which on a pair you already fly is
  // the whole pool, so adding a fourth SFO-ATL frequency previewed at 100% load
  // and then booked a quarter of it. projectRouteAddition() pools with your
  // existing tails, ramps a new pair through its maturity curve, applies the
  // restricted-world load ceiling and counts rivals. See models/pairShare.js.
  const projection = validDest && aircraft
    ? projectRouteAddition(state, {
        origin, destination: dest, aircraft, weeklyFrequency: Number(frequency),
        ticketPrice: effectiveFares.economy, classPrices: effectiveFares, season,
        gameDate: gd,
        eventDemandMult: buildEventDemandModel(state.activeEvents).multFor(origin, dest),
      })
    : null;
  const preview = projection?.mature ?? null;
  // A new pair opens below its mature demand and climbs for 16 weeks. Joining a
  // pair you already fly does NOT re-ramp, so launch === mature there and the
  // range collapses to a single figure on its own.
  const previewLaunch = projection?.launch ?? null;
  const ramps = previewLaunch && preview
    && previewLaunch.loadFactor < preview.loadFactor - 0.005;
  const dist    = validDest ? Math.round(distanceKm(getAirport(origin), getAirport(dest))) : null;
  const refP    = validDest ? referencePrice(origin, dest) : null;
  const effRange = type && aircraft ? effectiveRangeKm(aircraft, type) : (type?.range ?? 0);
  const inRange  = type && dist ? dist <= effRange : true;

  // Block hours — the ENGINE's reading, not a second one computed here. This bar
  // used to sum `routes.filter(r => r.aircraftId === …)` at the direct O&D
  // distance, which charges a tag rotation only its end-to-end hop and cannot
  // see a rotation a reserve is covering. A player hit the result head-on: the
  // picker offered "11h free", this bar read 136.3 / 140h in green, and the
  // submit answered "no spare flying hours — this would need 151h/wk".
  // blockHourFit is what addRouteBlockReason asks, so the two cannot disagree.
  const newMonths   = routeActiveMonths({ season });
  const hrsPerFlight = type && dist ? blockTimeHours(dist, type) * 2 : 0;
  const fit = blockHourFit({
    aircraftId: aircraft?.id, type,
    routes, cargoRoutes: state.cargoRoutes ?? [],
    months: newMonths,
    hoursPerFlight: hrsPerFlight,
    weeklyFrequency: Number(frequency) || 0,
    capHours: bhCap,
  });
  const existingBlockHrs = fit.existingHours;
  const newBlockHrs      = fit.addedHours;
  const totalBlockHrs    = fit.totalHours;
  const blockOk          = newBlockHrs === 0 || fit.fits;
  const routeMaxFreq     = type && dist ? maxFrequency(dist, type, bhCap) : 21;
  const capacityMaxFreq  = type && dist ? fit.maxFrequency : 21;
  const freqLimit  = Math.min(routeMaxFreq, Math.max(0, capacityMaxFreq));
  const blockPct   = totalBlockHrs / bhCap;
  const blockColor = blockPct >= 1 ? 'var(--red)' : blockPct >= 0.8 ? 'var(--yellow)' : 'var(--green)';

  // Gate / slot checks
  // Presence is "any capacity here at all", the reducer's test: a pooled
  // alliance grant opens an airport you hold no gates at.
  const gateAtOrigin   = slotCapAt(state, origin) > 0;
  const gateAtDest     = validDest && slotCapAt(state, dest) > 0;
  // Per-month peak so a dormant route frees its slots for a counter-seasonal route.
  // peakSlotsUsedAt, so this quote is the guard's own arithmetic: a rotation
  // stopping here is charged the two movements it makes, and the cap counts an
  // alliance partner's granted slots. Endpoint-only counting quoted free slots
  // at a connecting hub that addRouteBlockReason would then refuse.
  const slotsUsedAt    = (code) => peakSlotsUsedAt([...routes, ...cargoRoutes], code, newMonths);
  const originSlotCap  = slotCapAt(state, origin);
  const originSlotsUsed = slotsUsedAt(origin);
  const originSlotsOk  = gateAtOrigin && (originSlotsUsed + Number(frequency) <= originSlotCap);
  const destSlotCap    = validDest ? slotCapAt(state, dest) : 0;
  const destSlotsUsed  = validDest ? slotsUsedAt(dest) : 0;
  const destSlotsOk    = gateAtDest && (destSlotsUsed + Number(frequency) <= destSlotCap);

  // Network-connectivity check: aircraft with existing routes can only extend
  // from airports they already serve — no teleporting between unconnected cities.
  // routesCommittedTo + routeStops, exactly as the reducer asks it: a tag
  // rotation's intermediate stops are served airports, and a rotation out on
  // cover still belongs to this tail. The old reading (aircraftId, endpoints
  // only) warned "aircraft can't teleport" about routes the reducer accepts.
  const aircraftRoutes   = aircraft ? tailCommitted(routes, state.cargoRoutes, aircraft.id) : [];
  const servedAirports   = new Set(aircraftRoutes.flatMap(r => routeStops(r)));
  const connectivityOk   = aircraftRoutes.length === 0 ||
    servedAirports.has(origin) || (validDest && servedAirports.has(dest));

  // Regulatory restrictions (perimeter rules, per-pair frequency caps) — mirror
  // the reducer's check so a submit is never silently rejected.
  const pairKey = validDest ? [origin, dest].sort().join('-') : null;
  const restriction = (validDest && type) ? (() => {
    const pairRoutes = routes.filter(r => [r.origin, r.destination].sort().join('-') === pairKey);
    const peakPairFreq = Math.max(0, ...newMonths.map(m =>
      pairRoutes.filter(r => isRouteActive(r, m)).reduce((s, r) => s + r.weeklyFrequency, 0)));
    return checkRouteRestrictions(origin, dest, dist, peakPairFreq + Number(frequency), type.category,
      { routes, excludeKey: pairKey, aircraftType: type });
  })() : null;

  // Launch cost applies only when this opens a NEW route; adding frequency to a
  // route the same aircraft already flies (same season window) merges for free.
  const sameSeasonAs = (r) => {
    const a = routeActiveMonths(r);
    return a.length === newMonths.length && a.every((m, i) => m === newMonths[i]);
  };
  const mergesExisting = validDest && aircraft && routes.some(r =>
    r.aircraftId === aircraft.id && sameSeasonAs(r) &&
    ((r.origin === origin && r.destination === dest) || (r.origin === dest && r.destination === origin)));
  const launchCost = (validDest && dist && !mergesExisting) ? routeLaunchCost(dist) : 0;
  const canAfford  = state.cash >= launchCost;

  const canSubmit = validDest && aircraft && inRange && blockOk &&
    gateAtOrigin && gateAtDest && originSlotsOk && destSlotsOk && connectivityOk &&
    !restriction && canAfford;

  function handleSubmit(e) {
    e.preventDefault();
    if (!canSubmit) return;
    dispatch({
      type: 'ADD_ROUTE',
      origin,
      destination: dest,
      aircraftId,
      weeklyFrequency: Number(frequency),
      ticketPrice: effectiveFares?.economy ?? refP,
      classPrices: effectiveFares ?? undefined,
      season,
    });
    onClose();
  }

  return (
    <div className="card" style={{ borderColor: 'var(--accent)', marginBottom: 16 }}>
      <div className="card-title">
        {isAddingFlights
          ? <>Add Flights · <span style={{ color: 'var(--accent)' }}>{initialOrigin} → {initialDest}</span></>
          : 'Open New Route'}
      </div>

      <form onSubmit={handleSubmit}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginBottom: 16 }}>

          {/* Origin / destination — locked in add-flights mode */}
          {isAddingFlights ? (
            <div className="form-group" style={{ marginBottom: 0, gridColumn: 'span 2' }}>
              <label className="form-label">Route (locked)</label>
              <div style={{
                padding: '8px 12px', borderRadius: 'var(--radius)',
                background: 'var(--surface2)', border: '1px solid var(--border)',
                fontSize: 14, fontWeight: 600, color: 'var(--accent)',
              }}>
                {initialOrigin} → {initialDest}
                <span style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 400, marginLeft: 10 }}>
                  {getAirport(initialOrigin)?.city} → {getAirport(initialDest)?.city}
                </span>
              </div>
            </div>
          ) : (
            <>
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label className="form-label">Origin</label>
                <AirportSelect value={origin} onChange={setOrigin} gates={gates} hubs={hubs} />
              </div>
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label className="form-label">Destination</label>
                <AirportSelect
                  value={dest}
                  onChange={setDest}
                  gates={gates}
                  hubs={hubs}
                  exclude={origin}
                  placeholder="— Select destination —"
                  required
                />
              </div>
            </>
          )}

          {/* Aircraft */}
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label">Aircraft</label>
            <select className="form-select" value={aircraftId} onChange={e => setAircraftId(e.target.value)} required
              disabled={pickerFleet.length === 0}>
              {pickerFleet.length === 0 && <option value="">— no eligible aircraft —</option>}
              {aircraftId === '' && pickerFleet.length > 0 && <option value="">— Select aircraft —</option>}
              {pickerFleet.map(a => {
                const t    = getAircraftType(a.typeId);
                const used = usedBlockHrsIn(a, seasonMonths);
                const rem  = bhCap - used;
                const full = rem <= 0;
                const cfg  = a.config;
                const seats = cfg
                  ? (cfg.firstClass ?? 0) + (cfg.businessClass ?? 0) + (cfg.premiumEconomy ?? 0) + (cfg.economy ?? 0)
                  : (t?.seats ?? '?');
                return (
                  <option key={a.id} value={a.id} disabled={full}>
                    {a.name} ({seats} seats) — {full || rem <= MIN_SPARE_BLOCK_HOURS ? 'no spare hours' : `${rem.toFixed(0)}h free`}{reserveOptionTag(a)}
                  </option>
                );
              })}
            </select>
            {pickerFleet.length === 0 && (
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
                No aircraft is free for this pair. An aircraft can only take a new
                route if it's idle, or if it already flies through {origin}
                {dest ? ` or ${dest}` : ''}.
              </div>
            )}
          </div>

          {/* Frequency */}
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label">
              Flights / week{freqLimit < 21 && freqLimit > 0 ? ` (max ${freqLimit})` : ''}
            </label>
            <div>
              <NumberStepper
                live
                value={Math.max(1, Number(frequency) || 1)}
                min={1}
                max={Math.max(1, freqLimit) || 21}
                onChange={setFrequency}
                ariaLabel="flights per week"
                decTitle="One fewer flight per week"
                incTitle="One more flight per week"
              />
            </div>
          </div>

        </div>

        {/* Fares — every cabin priced up front, right here */}
        {validDest && cabinConfig && (
          <div style={{ marginBottom: 16 }}>
            <div className="form-label" style={{ marginBottom: 6 }}>
              Fares
              {existingFares && (
                <span style={{ color: 'var(--text-muted)', fontWeight: 400, marginLeft: 6, fontSize: 11 }}>
                  — this pair is already flown; fares are shared and edited from the route row
                </span>
              )}
            </div>
            {existingFares ? (
              <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 12, color: 'var(--text-muted)' }}>
                {CLASS_ORDER.filter(cls => (cabinConfig[cls] ?? 0) > 0).map(cls => (
                  <span key={cls}>
                    <span style={{ color: CLASS_COLORS[cls], fontWeight: 600 }}>{CLASS_LABELS[cls]}</span> ${existingFares[cls]}
                  </span>
                ))}
              </div>
            ) : (
              <FareEditor
                key={`${origin}-${dest}-${aircraftId}`}
                origin={origin}
                dest={dest}
                config={cabinConfig}
                fares={fares}
                onCommit={(cls, value) => setFares(f => ({ ...f, [cls]: value }))}
              />
            )}
          </div>
        )}

        {/* Range warning */}
        {dist && !inRange && (
          <div style={{ color: 'var(--red)', fontSize: 13, marginBottom: 10 }}>
            <Glyph e="⚠" /> {type?.name} has a range of {fmtKm(effRange)} (as configured) — this route is {fmtKm(dist)}.
          </div>
        )}

        {/* Connectivity warning */}
        {aircraft && !connectivityOk && (
          <div style={{ color: 'var(--red)', fontSize: 13, marginBottom: 10 }}>
            <Glyph e="⚠" /> {aircraft.name} already flies from {[...servedAirports].join(', ')} · new routes must connect to one of those airports. Aircraft can't teleport.
          </div>
        )}

        {/* Regulatory restriction warning */}
        {restriction && (
          <div style={{ color: 'var(--red)', fontSize: 13, marginBottom: 10 }}>
            <Glyph e="⛔" /> {restriction.reason.split(': ')[1] ?? restriction.reason}
          </div>
        )}

        {/* Launch cost (new routes only — merging into an existing route is free) */}
        {validDest && launchCost > 0 && (
          <div style={{ fontSize: 12, color: canAfford ? 'var(--text-muted)' : 'var(--red)', marginBottom: 10 }}>
            <Glyph e={canAfford ? '💸' : '⚠'} /> One-time launch cost: {formatMoney(launchCost)}
            {!canAfford && ' · insufficient cash'}
          </div>
        )}

        {/* Block-hours bar */}
        {newBlockHrs > 0 && (
          <div style={{ marginBottom: 10 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4, fontSize: 12 }}>
              <span style={{ color: 'var(--text-muted)' }}>
                Aircraft utilisation after adding
                {existingBlockHrs > 0 && (
                  <span style={{ color: 'var(--text-dim)' }}>
                    {' '}(existing {existingBlockHrs.toFixed(1)}h + new {newBlockHrs.toFixed(1)}h)
                  </span>
                )}
              </span>
              <span style={{ color: blockColor, fontWeight: 600 }}>
                {totalBlockHrs.toFixed(1)} / {bhCap}h
                {!blockOk && ` · max freq: ${freqLimit}×`}
              </span>
            </div>
            <div style={{ height: 4, borderRadius: 2, background: 'var(--surface3)', overflow: 'hidden', position: 'relative' }}>
              <div style={{ position: 'absolute', height: '100%', width: `${Math.min(100, blockPct * 100)}%`, background: blockColor, borderRadius: 2 }} />
              {existingBlockHrs > 0 && (
                <div style={{ position: 'absolute', height: '100%', width: `${Math.min(100, (existingBlockHrs / bhCap) * 100)}%`, background: 'var(--text-dim)', borderRadius: 2 }} />
              )}
            </div>
          </div>
        )}

        {/* Gate / slot status */}
        {validDest && (
          <div style={{ fontSize: 12, marginBottom: 10, display: 'flex', flexDirection: 'column', gap: 4 }}>
            {[
              { code: origin, hasGate: gateAtOrigin, slotsOk: originSlotsOk, used: originSlotsUsed, cap: originSlotCap },
              { code: dest,   hasGate: gateAtDest,   slotsOk: destSlotsOk,   used: destSlotsUsed,   cap: destSlotCap },
            ].map(({ code, hasGate, slotsOk, used, cap }) => (
              !hasGate ? (
                <span key={code} style={{ color: 'var(--red)', display: 'flex', alignItems: 'center', flexWrap: 'wrap' }}>
                  <Glyph e="⚠" /> No gate at {code}
                  <AddGateButton code={code} />
                </span>
              ) : !slotsOk ? (
                <span key={code} style={{ color: 'var(--yellow)', display: 'flex', alignItems: 'center', flexWrap: 'wrap' }}>
                  <Glyph e="⚠" /> Not enough slots at {code} ({used}/{cap})
                  <AddGateButton code={code} />
                </span>
              ) : (
                <span key={code} style={{ color: 'var(--green)' }}><Glyph e="✓" /> {code}: {used + Number(frequency)}/{cap} slots</span>
              )
            ))}
          </div>
        )}

        <FormSeasonPicker value={season} onChange={setSeason} currentMonth={currentGameDate(state).month} />

        {/* Live projection */}
        {preview && inRange && (
          <div style={{ background: 'var(--surface2)', borderRadius: 'var(--radius)', padding: '10px 14px', marginBottom: 14, fontSize: 13 }}>
            <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap' }}>
              <span><Glyph e="📏" /> {fmtKm(dist)}</span>
              <span><Glyph e="👥" />{' '}
                {ramps
                  ? `${previewLaunch.passengers.toLocaleString()} → ${preview.passengers.toLocaleString()}`
                  : preview.passengers.toLocaleString()} pax/wk</span>
              <span><Glyph e="📊" />{' '}
                {ramps
                  ? `${formatPercent(previewLaunch.loadFactor)} → ${formatPercent(preview.loadFactor)}`
                  : formatPercent(preview.loadFactor)} load</span>
              <span style={{ color: 'var(--green)' }}>+{formatMoney(preview.revenue)}/wk</span>
              <span style={{ color: preview.profit >= 0 ? 'var(--green)' : 'var(--red)' }}>
                {preview.profit >= 0 ? '+' : ''}{formatMoney(preview.profit)}/wk op profit
              </span>
            </div>
            {(ramps || projection.shared || projection.rivalCount > 0) && (
              <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginTop: 7, fontSize: 12, color: 'var(--text-muted)' }}>
                {ramps && (
                  <span>Launch week → mature (about 16 weeks)</span>
                )}
                {projection.shared && (
                  <span style={{ color: 'var(--yellow)' }}>
                    <Glyph e="⚖" /> Shared pair — one demand pool across your {projection.pairRouteCount} routes here
                  </span>
                )}
                {projection.rivalCount > 0 && (
                  <span>
                    <Glyph e="⚔" /> {projection.rivalCount} rival{projection.rivalCount === 1 ? '' : 's'} on this pair
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        <ReserveNotice
          aircraft={aircraft}
          fleet={fleet}
          ops={[...routes, ...cargoRoutes]}
          action={isAddingFlights ? 'Adding flights here' : 'Opening this route'}
          typeName={type?.name}
        />

        <div style={{ display: 'flex', gap: 10 }}>
          <button type="submit" className="btn btn-primary" disabled={!canSubmit}>
            {isAddingFlights ? 'Add Flights' : 'Open Route'}{isReserve(aircraft) ? ' · ends standby' : ''}
          </button>
          <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
        </div>
      </form>
    </div>
  );
}
