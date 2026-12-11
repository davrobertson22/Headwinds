import { useState, useEffect, useMemo } from 'react';
import { useGame } from '../store/GameContext.jsx';
import { getAirport } from '../data/airports.js';
import AirportLink from './AirportLink.jsx';
import { referencePrice, formatMoney, formatPercent, SLOTS_PER_GATE, isRouteActive, weekToGameDate, routeQualityBreakdown, configBodies, defaultConfig } from '../utils/simulation.js';
// The projected-share row asks the demand model itself — never a hand-rolled
// ratio (models/pairShare.js is the single source of truth for share previews).
import { pairMarketShare, rivalPairQuality, nonstopRoutesByPair, pairKeyOf } from '../../packages/engine/src/models/pairShare.js';
import { useWindowedRows } from '../utils/useWindowedRows.js';
import { rivalIndexFor, rivalOneStopOffersFor, rivalsOn, RIVAL_CONN_PREFIX } from '../../packages/engine/src/models/network.js';
import { awarenessDemandMultiplier, AWARENESS_PARITY } from '../data/overhead.js';
import { ARCHETYPES, FIRE_SALE_PREMIUM } from '../models/competitorAI.js';
import { getAlliance, effectiveAllianceId } from '../data/alliances.js';
import { getAircraftType } from '../data/aircraft.js';
import { describeFleetMove } from '../utils/fleetNews.js';
import AirlineLogo from './AirlineLogo.jsx';
import LiveryPlane from './LiveryPlane.jsx';
import { liveryFor } from '../data/livery.js';
import { liveryTemplateForType } from '../data/liveryTemplates.js';
import { rivalNetworkColor } from '../utils/airlineBrands.js';
import { hubFinMarkup } from '../utils/hubFin.js';
import { worldAirlineCodes } from '../models/departureBoard.js';
import RivalRouteMap from './RivalRouteMap.jsx';
import { Glyph, GlyphLabel } from './Icons.jsx';
import { compareStandings, netProfitOf } from '../utils/standings.js';
import { STANDINGS_SORTS, sortSpec, sortStandings, loadStandingsSort, saveStandingsSort } from '../utils/standingsView.js';

const ACQUISITION_PREMIUM = 1.25;

/** Cost to acquire a carrier — fire-sale carriers go at a discount. */
function acquisitionPrice(carrier) {
  if (carrier.marketCap == null) return null;
  return Math.round(carrier.marketCap * (carrier.fireSale ? FIRE_SALE_PREMIUM : ACQUISITION_PREMIUM));
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const TIER_META = {
  budget:  { label: 'Budget',  color: 'var(--yellow)' },
  legacy:  { label: 'Legacy',  color: 'var(--accent)'  },
  premium: { label: 'Premium', color: '#a78bfa'         },
};

/** OG veteran badge — this player has been flying since the original Tailwinds.
 *  Gold on purpose (Tailwinds' brand color). Driven by the account-level flag the
 *  server sends on each competitor (`c.og`) — never part of the name string. */
export function OgChip({ size = 10 }) {
  return (
    <span
      title="OG · flying since the original Tailwinds"
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 3, verticalAlign: 'middle',
        fontSize: size, fontWeight: 800, letterSpacing: '0.08em', lineHeight: 1.5,
        padding: '1px 6px', borderRadius: 4, whiteSpace: 'nowrap',
        color: '#e8b64c', background: 'rgba(232,182,76,0.14)',
        border: '1px solid rgba(232,182,76,0.45)',
      }}
    >
      <span style={{ fontSize: size, lineHeight: 1 }}>✈</span>OG
    </span>
  );
}

/** DEV badge — this player is one of the game's operators (server-derived from
 *  ADMIN_EMAILS; never a DB flag). Teal — Headwinds' own color — so devs and
 *  gold OG veterans read differently at a glance. */
export function DevChip({ size = 10 }) {
  return (
    <span
      title="DEV · Headwinds developer"
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 3, verticalAlign: 'middle',
        fontSize: size, fontWeight: 800, letterSpacing: '0.08em', lineHeight: 1.5,
        padding: '1px 6px', borderRadius: 4, whiteSpace: 'nowrap',
        color: 'var(--accent, #38c9b4)', background: 'rgba(56,201,180,0.12)',
        border: '1px solid rgba(56,201,180,0.45)',
      }}
    >
      <span style={{ fontSize: size, lineHeight: 1 }}>🛠</span>DEV
    </span>
  );
}

/** SUPPORTER badge — this player has chipped in on Ko-fi toward the servers.
 *  Ko-fi blue, so it reads as a third marker beside gold OG veterans and teal
 *  DEV operators. Driven by the account-level flag the server sends on each
 *  competitor (`c.sup`) — never part of the name string, and never readable by
 *  the simulation. Solo Tailwinds has no accounts, so `sup` is always undefined
 *  there and this simply never renders. */
export function SupporterChip({ size = 10 }) {
  return (
    <span
      title="Supporter · chipped in toward the server bill"
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 3, verticalAlign: 'middle',
        fontSize: size, fontWeight: 800, letterSpacing: '0.06em', lineHeight: 1.5,
        padding: '1px 6px', borderRadius: 4, whiteSpace: 'nowrap',
        color: '#8fb8f6', background: 'rgba(114,164,242,0.14)',
        border: '1px solid rgba(114,164,242,0.45)',
      }}
    >
      <span style={{ fontSize: size, lineHeight: 1 }}>♥</span>SUPPORTER
    </span>
  );
}

/** Seats on the aircraft flying a route (null when the tail can't be resolved):
 *  its CONFIGURED cabin, not the type's maximum. That is what the share fight
 *  fills (buildPlayerPairOffer's totalSeats) and what every rival is shown of you
 *  (server cabinForRoute) — the type maximum made a premium-heavy airline look
 *  bigger on its own screen than on its rival's, so the two disagreed about who
 *  led on seats. */
// Asked for every route on the page, so the fleet is indexed once per fleet
// array (first record wins, as `find` does) rather than searched per route.
const FLEET_BY_ID = new WeakMap();
function tailIn(fleet, id) {
  let byId = FLEET_BY_ID.get(fleet);
  if (!byId) {
    byId = new Map();
    for (const a of fleet) if (!byId.has(a.id)) byId.set(a.id, a);
    FLEET_BY_ID.set(fleet, byId);
  }
  return byId.get(id);
}
function seatsOfRoute(route, fleet) {
  const aircraft = tailIn(fleet, route.aircraftId);
  if (!aircraft) return null;
  const type = getAircraftType(aircraft.typeId);
  if (!type) return null;
  const bodies = configBodies(aircraft.config ?? defaultConfig(type.seats));
  return bodies > 0 ? bodies : type.seats;
}

/** Share-fight offer id → competitor id. Human rivals reach the fight through
 *  buildEncroachmentOffer, which names them `encroach:<competitorId>`; looking
 *  them up by bare id left their projected-share cell blank. */
const competitorIdOfOffer = (airlineId) =>
  String(airlineId).startsWith('encroach:') ? String(airlineId).slice('encroach:'.length) : airlineId;

/** The head-to-head card's four levers on one contested pair, and the tally.
 *  Every "theirs" figure is the rival's own figure for the pair — the number
 *  THEIR screen shows as "yours" — so the two players' cards are mirror images
 *  and "You lead" on one is "<you> leads" on the other. */
export function headToHead(state, carrier, key, playerRoute, fleet) {
  const [a, b] = key.split('-');
  const cfg = carrier.routes?.[key] ?? {};
  const refP = referencePrice(a, b);
  const theirFare = cfg.economyFare ?? Math.round(refP * (cfg.priceMultiplier ?? 1));
  const yourFare = playerRoute.ticketPrice;
  const yourQual = playerPairQuality(playerRoute, fleet, state);
  const theirQual = rivalPairQuality(state, carrier, key);
  // Both sides are pair TOTALS: every aircraft either carrier has on the pair,
  // folded together.
  const yourFreq = playerRoute.weeklyFrequency ?? 0;
  const theirFreq = cfg.frequency ?? 0;
  const yourSeatsWk = playerRoute.seatsPerWeek ?? null;
  const theirSeatsWk = cfg.seatsPerWeek
    ?? (cfg.seats != null ? cfg.seats * theirFreq : null);
  let youPts = 0, themPts = 0;
  if (yourFare < theirFare) youPts++; else if (theirFare < yourFare) themPts++;
  if (yourQual != null && theirQual != null) {
    if (yourQual > theirQual) youPts++; else if (theirQual > yourQual) themPts++;
  }
  if (yourFreq > theirFreq) youPts++; else if (theirFreq > yourFreq) themPts++;
  if (yourSeatsWk != null && theirSeatsWk != null) {
    if (yourSeatsWk > theirSeatsWk) youPts++; else if (theirSeatsWk > yourSeatsWk) themPts++;
  }
  return { yourFare, theirFare, yourQual, theirQual, yourFreq, theirFreq,
    yourSeatsWk, theirSeatsWk, youPts, themPts,
    verdict: youPts > themPts ? 'you' : themPts > youPts ? 'them' : 'even' };
}

/** Build routeKey → *aggregated* player presence on that city pair.
 *
 *  A city pair routinely carries several route objects: the reducer only merges
 *  routes that share BOTH the same aircraft and the same season window, so two
 *  aircraft on JFK–LAX are two rows, as is one aircraft with a summer and a
 *  winter schedule. Every player-vs-rival comparison has to fold those together
 *  — otherwise whichever row happened to be written last was the only one shown
 *  and the player's own frequency/seats were silently undercounted.
 *
 *  Seasonal rows dormant this month are excluded (they aren't flying now); if
 *  every row on a pair is dormant we still keep the pair, using all of its rows,
 *  so the route doesn't vanish from the contested list mid-off-season.
 *
 *  The returned object keeps the shape of a route (so existing consumers can
 *  read .origin/.destination/.ticketPrice/.weeklyFrequency) with:
 *    legs         — every route object on the pair that this aggregate covers
 *    weeklyFrequency — Σ frequency
 *    seatsPerWeek — Σ seats(tail) × frequency  (null if no tail resolvable)
 *    ticketPrice  — frequency-weighted average fare
 */
export function buildPlayerPairMap(routes = [], fleet = [], month = null) {
  const byPair = {};
  for (const r of routes) {
    const key = [r.origin, r.destination].sort().join('-');
    (byPair[key] ??= []).push(r);
  }

  const map = {};
  for (const [key, all] of Object.entries(byPair)) {
    const active = month == null ? all : all.filter(r => isRouteActive(r, month));
    const legs = active.length > 0 ? active : all;

    let freq = 0, fareFreq = 0, seatsWk = null;
    for (const leg of legs) {
      const f = leg.weeklyFrequency ?? 0;
      freq += f;
      fareFreq += (leg.ticketPrice ?? 0) * f;
      const seats = seatsOfRoute(leg, fleet);
      if (seats != null) seatsWk = (seatsWk ?? 0) + seats * f;
    }

    // Representative row = the one carrying the most seats (falls back to the
    // first) — used for any single-aircraft detail the UI still shows.
    const primary = legs.reduce((best, leg) => {
      const s = (seatsOfRoute(leg, fleet) ?? 0) * (leg.weeklyFrequency ?? 0);
      const bs = (seatsOfRoute(best, fleet) ?? 0) * (best.weeklyFrequency ?? 0);
      return s > bs ? leg : best;
    }, legs[0]);

    map[key] = {
      ...primary,
      legs,
      weeklyFrequency: freq,
      seatsPerWeek: seatsWk,
      ticketPrice: freq > 0 ? Math.round(fareFreq / freq) : (primary.ticketPrice ?? 0),
    };
  }
  return map;
}

/** Player quality on a pair — the engine's own per-route figure
 *  (routeQualityBreakdown().total), the number Route Details shows and the
 *  weekly tick scores the offer with. It stacks ground handling, cabin space,
 *  catering, ancillaries and the hub bonus on top of the on-time / cabin /
 *  age / rating core; rebuilding only that core here showed players a raw
 *  subtotal (Discord, 2026-09-21: 63 on Rivals vs 100 on Route Details).
 *
 *  Several aircraft on the pair are pooled exactly as
 *  buildPlayerPairOffer pools it for the share fight (plain mean of each
 *  route's engine total), so the card and the tick cannot disagree. */
function playerPairQuality(agg, fleet, state) {
  const legs = agg?.legs ?? (agg ? [agg] : []);
  let sum = 0, n = 0;
  for (const leg of legs) {
    const aircraft = fleet.find(a => a.id === leg.aircraftId);
    const total = aircraft ? routeQualityBreakdown(leg, aircraft, state)?.total : null;
    if (total == null) continue;
    sum += total; n++;
  }
  return n === 0 ? null : Math.round(sum / n);
}

// Past this many contested pairs the list is windowed (cards are heavy: each
// one is a share fight). Shorter lists render whole, so find-in-page still
// sees every card.
const CONTESTED_WINDOW_FROM = 30;
const NO_PAIR_ROUTES = [];

// ─── Root component ───────────────────────────────────────────────────────────

export default function Competition() {
  // Multiplayer (Headwinds): `remote` is true and every competitor is a real
  // player (`c.human`) — acquisitions and AI chrome (tiers, archetypes, fire
  // sales) don't exist; rival profiles load via remoteApi.fetchRivalProfile.
  const { state, dispatch, remote, remoteApi } = useGame();
  const { competitors = [], routes, fleet, financialHistory = [] } = state;
  const cargoRoutes = state.cargoRoutes ?? [];   // ?? not a default: an explicit null must fall back too
  const [expandedCarrier, setExpandedCarrier] = useState(null);
  const [acquireTarget, setAcquireTarget] = useState(null); // competitor object pending confirmation
  // Multiplayer: clicking a rival opens a dedicated full-screen dossier instead
  // of a cramped inline expand. Null in solo (solo keeps the inline network expand).
  const [detailCarrier, setDetailCarrier] = useState(null);

  // routeKey → the player's TOTAL presence on that pair (all aircraft, all
  // schedules folded together — see buildPlayerPairMap).
  const monthIndex = weekToGameDate(state.week).monthIndex;
  const playerRouteMap = useMemo(() => buildPlayerPairMap(routes, fleet, monthIndex), [routes, fleet, monthIndex]);
  // Each contested pair's own nonstop routes, found once for the whole table
  // (each card used to search every route for its pair).
  const routesByPair = useMemo(() => nonstopRoutesByPair(routes), [routes]);
  // A card runs the pair's whole share fight, so past a few dozen only the
  // cards on screen exist (useWindowedRows; the Fleet list does the same).
  const contestedWin = useWindowedRows({ estimate: 200, marginRows: 4, minTotal: CONTESTED_WINDOW_FROM, first: 12 });

  // Your own freight lanes as pair keys — a rival's map marks a lane contested
  // only when YOU fly freight on it, not when you happen to fly passengers there.
  const playerCargoKeys = cargoRoutes.map(r => [r.origin, r.destination].sort().join('-'));

  // Routes where at least one competitor overlaps with the player
  // A pair is contested by a rival NONSTOP or by a rival ONE-STOP over its hub
  // (HUB_CONNECTIVITY_PLAN.md Phase 1b) — a player losing JFK–AMS to Rhine
  // Air via Frankfurt has to be able to see it here.
  const rivalIdx = rivalIndexFor(state);
  const contestedKeys = Object.keys(playerRouteMap).filter(k => {
    if (competitors.some(c => k in c.routes)) return true;
    if (!rivalsOn(rivalIdx)) return false;
    const [o, d] = k.split('-');
    return rivalOneStopOffersFor(rivalIdx, { origin: o, destination: d }).length > 0;
  });

  // Prior week profit for player
  const playerLastWeek = financialHistory.length > 0
    ? financialHistory[financialHistory.length - 1].profit ?? null
    : null;

  return (
    <div>
      {/* ── Acquisition confirmation modal (solo only — you can't buy people) ── */}
      {acquireTarget && !remote && (
        <AcquisitionModal
          target={acquireTarget}
          playerCash={state.cash}
          onConfirm={() => {
            dispatch({ type: 'ACQUIRE_COMPETITOR', competitorId: acquireTarget.id });
            setAcquireTarget(null);
          }}
          onCancel={() => setAcquireTarget(null)}
        />
      )}

      {/* ── Rival dossier (multiplayer) — click any rival to open ──────────── */}
      {remote && detailCarrier && (
        <RivalDetailView carrier={detailCarrier} onClose={() => setDetailCarrier(null)} />
      )}

      {/* ── Leaderboard ───────────────────────────────────────────────────── */}
      {/* Multiplayer ranks on average weekly net profit over the last 52 weeks
          (rankings rework, 2026-10-15), from the same server columns as the
          world page. Solo keeps its market-cap board. */}
      {remote ? (
        <PlayerStandings
          competitors={competitors}
          self={{
            name: state.airlineName, logoId: state.logoId, logoColor: state.logoColor, logoBg: state.logoBg ?? null,
            customLogo: state.customLogo ?? null, hub: state.hub,
            og: state.accountOG === true, sup: state.accountSupporter === true, dev: state.accountDev === true,
            standing: state.selfStanding ?? null,
            netProfitHistory: financialHistory.slice(-12).map(netProfitOf),
          }}
          onSelect={setDetailCarrier}
        />
      ) : (
      <Leaderboard
        competitors={competitors}
        playerLastWeek={playerLastWeek}
        playerName={state.airlineName}
        playerLogoId={state.logoId}
        playerLogoColor={state.logoColor}
        playerLogoBg={state.logoBg ?? null}
        playerCustomLogo={state.customLogo ?? null}
        playerHub={state.hub}
        playerCash={state.cash}
        playerMarketCap={state.marketCap ?? null}
        playerSharePrice={state.equity?.isPublic === false ? null : (state.sharePrice ?? null)}
        playerProfitHistory={financialHistory.slice(-12).map(w => w.profit ?? 0)}
        playerOG={state.accountOG === true}
        playerSupporter={state.accountSupporter === true}
        playerDev={state.accountDev === true}
        remote={remote}
        onSelect={remote ? setDetailCarrier : null}
      />
      )}

      {/* ── Contested routes ──────────────────────────────────────────────── */}
      <SectionHeader><Glyph e="⚔" /> Contested Routes</SectionHeader>
      {contestedKeys.length === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--text-muted)', margin: '2px 0 24px' }}>
          No contested routes yet. Open a route a rival also flies to see the head-to-head.
        </div>
      ) : (
        <div ref={contestedWin.bodyRef} data-contested-list="" style={{ marginBottom: 14 }}>
          {(() => {
            const view = contestedWin.rows(contestedKeys.length);
            return (
              <>
                {view.padTop > 0 && <div aria-hidden="true" data-spacer="" style={{ height: view.padTop }} />}
                {contestedKeys.slice(view.start, view.end).map(key => {
                  const [o, d] = key.split('-');
                  return (
                    // The gap between cards is padding on the wrapper, so a
                    // card's measured height includes it and the spacers add up.
                    <div key={key} style={{ paddingBottom: 10 }}>
                      <ContestedRouteRow
                        routeKey={key}
                        playerRoute={playerRouteMap[key]}
                        competitors={competitors.filter(c => key in c.routes)}
                        fleet={fleet}
                        pairRoutes={routesByPair.get(pairKeyOf(o, d)) ?? NO_PAIR_ROUTES}
                      />
                    </div>
                  );
                })}
                {view.padBottom > 0 && <div aria-hidden="true" data-spacer="" style={{ height: view.padBottom }} />}
              </>
            );
          })()}
        </div>
      )}

      {/* ── Full competitor networks ──────────────────────────────────────── */}
      <SectionHeader>{remote ? 'Rival Networks' : 'Competitor Networks'}</SectionHeader>
      {remote && competitors.length === 0 && (
        <div style={{ fontSize: 13, color: 'var(--text-muted)', margin: '2px 0' }}>
          No active rivals right now. Real players show up here when they join; bankrupt and abandoned airlines drop off but stay in the lobby standings.
        </div>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {competitors.map(c => (
          <NetworkPanel
            key={c.id}
            carrier={c}
            playerRouteMap={playerRouteMap}
            playerCargoKeys={playerCargoKeys}
            playerCash={state.cash}
            expanded={expandedCarrier === c.id}
            onToggle={() => setExpandedCarrier(p => p === c.id ? null : c.id)}
            onAcquire={() => setAcquireTarget(c)}
            onOpenDetail={remote ? () => setDetailCarrier(c) : null}
            remote={remote}
            remoteApi={remoteApi}
          />
        ))}
      </div>
    </div>
  );
}

// ─── Sub-components ───────────────────────────────────────────────────────────

function Leaderboard({ competitors, playerLastWeek, playerName, playerLogoId, playerLogoColor, playerLogoBg = null, playerCustomLogo, playerHub, playerCash,
                        playerMarketCap, playerSharePrice, playerProfitHistory = [], playerOG = false,
                        playerDev = false, playerSupporter = false, remote = false, onSelect = null }) {
  // Build unified list with player + competitors
  const entries = [
    {
      id:          '__player__',
      name:        playerName,
      logoId:      playerLogoId,
      logoColor:   playerLogoColor,
      logoBg:      playerLogoBg,
      customLogo:  playerCustomLogo,
      hub:         playerHub,
      cash:        playerCash,
      tier:        null,
      og:          playerOG,
      dev:         playerDev,
      sup:         playerSupporter,
      weeklyProfit: playerLastWeek,
      marketCap:   playerMarketCap,
      sharePrice:  playerSharePrice,
      profitHistory: playerProfitHistory,
      isPlayer:    true,
      carrier:     null,
    },
    ...competitors.map(c => ({
      id:          c.id,
      name:        c.name,
      logoId:      c.logoId,
      logoColor:   c.logoColor,
      logoBg:      c.logoBg ?? null,
      customLogo:  c.customLogo ?? null,
      hub:         c.homeHub,
      cash:        c.cash ?? null,
      // Humans don't have AI tiers — every rival is just an airline.
      tier:        c.human ? null : c.tier,
      og:          c.og === true,   // OG veteran badge (account-level, from the server)
      dev:         c.dev === true,  // DEV badge — game operator
      sup:         c.sup === true,  // Ko-fi supporter badge (account-level)
      weeklyProfit: c.weeklyStats?.weeklyProfit ?? null,
      marketCap:   c.marketCap ?? null,
      // Private airlines have a valuation but no traded price — the row falls
      // through to the weekly-profit line rather than quoting a market that
      // does not exist.
      sharePrice:  c.isPublic === false ? null : (c.sharePrice ?? null),
      profitHistory: c.profitHistory ?? [],
      isPlayer:    false,
      carrier:     c,       // raw competitor — clicking opens the rival dossier
    })),
  ];

  const hasMarketCapData = entries.some(e => e.marketCap !== null);

  // Sort by market cap descending; fall back to weekly profit; nulls last
  const sorted = [...entries].sort((a, b) => {
    const aVal = a.marketCap ?? a.weeklyProfit ?? null;
    const bVal = b.marketCap ?? b.weeklyProfit ?? null;
    if (aVal === null && bVal === null) return 0;
    if (aVal === null) return 1;
    if (bVal === null) return -1;
    return bVal - aVal;
  });

  const maxMarketCap = Math.max(...sorted.map(e => e.marketCap ?? 0), 1);

  return (
    <div style={{ marginBottom: 28 }}>
      <SectionHeader><Glyph e="🏆" /> Industry Leaderboard · Market Capitalisation</SectionHeader>
      {onSelect && competitors.length > 0 && (
        <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: -4, marginBottom: 8 }}>
          Click any rival to open their full dossier — fleet, routes, trends and head-to-head.
        </div>
      )}

      {!hasMarketCapData && (
        <div className="empty-state" style={{ marginBottom: 8 }}>
          <div className="empty-state-icon"><Glyph e="📊" /></div>
          <div className="empty-state-text">The leaderboard populates as weeks complete</div>
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {sorted.map((entry, idx) => {
          const profit = entry.weeklyProfit;
          const isPositive = profit !== null && profit >= 0;
          const profitColor = profit === null ? 'var(--text-muted)' : isPositive ? 'var(--green)' : '#f87171';
          const mcap = entry.marketCap;
          const barWidth = mcap !== null ? (mcap / maxMarketCap) * 100 : 0;
          const tier = entry.tier ? TIER_META[entry.tier] : null;
          const rankBadge = idx === 0 ? '🥇' : idx === 1 ? '🥈' : idx === 2 ? '🥉' : `#${idx + 1}`;
          const clickable = !!(onSelect && entry.carrier);

          return (
            <div
              key={entry.id}
              className="card"
              onClick={clickable ? () => onSelect(entry.carrier) : undefined}
              role={clickable ? 'button' : undefined}
              tabIndex={clickable ? 0 : undefined}
              onKeyDown={clickable ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(entry.carrier); } } : undefined}
              title={clickable ? `View ${entry.name}'s dossier` : undefined}
              style={{
                padding: '10px 14px',
                display: 'flex',
                alignItems: 'center',
                gap: 12,
                cursor: clickable ? 'pointer' : undefined,
                border: entry.isPlayer ? '1px solid rgba(59,130,246,0.4)' : undefined,
                background: entry.isPlayer ? 'rgba(59,130,246,0.06)' : undefined,
              }}
            >
              {/* Rank */}
              <div style={{ width: 28, display: 'flex', justifyContent: 'center', fontSize: 13, fontWeight: 700, color: idx < 3 ? ['#e0b341', '#b8bcc4', '#c8853f'][idx] : 'var(--text-muted)', flexShrink: 0 }}>
                <Glyph e={rankBadge} size={idx < 3 ? 18 : 13} />
              </div>

              {/* Logo */}
              <AirlineLogo id={entry.logoId} accentColor={entry.logoColor} bgColor={entry.logoBg} customSrc={entry.customLogo} size={32} />

              {/* Name + hub */}
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span style={{ fontWeight: 700, fontSize: 14 }}>{entry.name}</span>
                  {entry.dev && <DevChip />}
                  {entry.og && <OgChip />}
                  {entry.sup && <SupporterChip />}
                  {entry.isPlayer && (
                    <span style={{ fontSize: 10, padding: '1px 6px', borderRadius: 99, background: 'rgba(59,130,246,0.2)', color: '#60a5fa', fontWeight: 700 }}>
                      YOU
                    </span>
                  )}
                  {tier && (
                    <span style={{ fontSize: 10, padding: '1px 6px', borderRadius: 99, background: 'var(--surface2)', color: tier.color, fontWeight: 600 }}>
                      {tier.label}
                    </span>
                  )}
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    <AirportLink code={entry.hub} style={{ color: 'var(--text-muted)' }} />
                  </span>
                </div>

                {/* Market cap bar */}
                <div style={{ marginTop: 5, height: 4, background: 'var(--surface2)', borderRadius: 2, overflow: 'hidden' }}>
                  <div style={{
                    height: '100%',
                    width: `${barWidth}%`,
                    background: entry.isPlayer ? '#60a5fa' : 'var(--accent)',
                    borderRadius: 2,
                    transition: 'width 0.4s ease',
                  }} />
                </div>
              </div>

              {/* 12-week profit sparkline (multiplayer: how a rival is trending) */}
              {remote && entry.profitHistory?.length >= 2 && (
                <ProfitSparkline history={entry.profitHistory} />
              )}

              {/* Market cap + share price */}
              <div style={{ textAlign: 'right', flexShrink: 0, minWidth: 110 }}>
                <div style={{ fontWeight: 700, fontSize: 14, color: 'var(--text)' }}>
                  {mcap !== null ? formatMoney(mcap) : '–'}
                </div>
                <div style={{ fontSize: 11, color: profitColor, marginTop: 1 }}>
                  {entry.sharePrice !== null
                    ? `$${entry.sharePrice.toFixed(2)}/share`
                    : profit !== null
                      ? `${isPositive ? '+' : ''}${formatMoney(profit)}/wk`
                      : 'market cap'}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ── Multiplayer standings: the live player list ──────────────────────────────
// Every airline in the world, ranked on average weekly net profit over the last
// 52 weeks and sortable by the stats players compare. Numbers come from the
// airline rows the tick writes (state.selfStanding / competitor.standing), the
// same source as the world page, so the two always agree. Sorting by another
// stat reorders the list but the # stays the official rank.
function PlayerStandings({ competitors, self, onSelect }) {
  const [sort, setSort] = useState(loadStandingsSort);
  const pick = (key) => {
    const next = { key, dir: 'desc' };
    saveStandingsSort(next);
    setSort(next);
  };
  const toRow = (s, extra) => ({
    avgProfit: s?.rankScore ?? null,
    rankScore: s?.rankScore ?? null,
    weeklyProfit: s?.weeklyProfit ?? null,
    netAssets: s?.netAssets ?? null,
    paxWeek: s?.paxWeek ?? null,
    flightsWeek: s?.flightsWeek ?? null,
    fleetSize: s?.fleetSize ?? null,
    ...extra,
  });
  const rows = [
    toRow(self.standing, {
      id: '__player__', name: self.name, logoId: self.logoId, logoColor: self.logoColor, logoBg: self.logoBg ?? null,
      customLogo: self.customLogo, hub: self.hub, og: self.og, sup: self.sup, dev: self.dev,
      netProfitHistory: self.netProfitHistory, isPlayer: true, carrier: null,
    }),
    ...competitors.map((c) => toRow(c.standing, {
      id: c.id, name: c.name, logoId: c.logoId, logoColor: c.logoColor, logoBg: c.logoBg ?? null, customLogo: c.customLogo ?? null,
      hub: c.homeHub, og: c.og === true, sup: c.sup === true, dev: c.dev === true,
      netProfitHistory: c.netProfitHistory ?? [], isPlayer: false, carrier: c,
    })),
  ].sort(compareStandings).map((r, i) => ({ ...r, rank: i + 1 }));
  const pending = rows.every((r) => r.rankScore == null);
  const spec = sortSpec(sort.key);
  const shown = sortStandings(rows, sort.key, 'desc');
  const fmtStat = (sp, v) => (v == null ? '–'
    : sp.money ? formatMoney(v) : Math.round(v).toLocaleString('en-US'));

  return (
    <div style={{ marginBottom: 28 }}>
      <SectionHeader><Glyph e="🏆" /> Standings · Average weekly profit (52 wks)</SectionHeader>
      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: -4, marginBottom: 8, lineHeight: 1.5 }}>
        Ranked on average weekly net profit over the last 52 weeks. When the world ends, the best average over the final 52 weeks wins.
        {competitors.length > 0 && ' Click any rival to open their dossier.'}
      </div>

      <div role="group" aria-label="Sort standings by" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
        {STANDINGS_SORTS.map((sp) => {
          const active = sp.key === sort.key;
          return (
            <button
              key={sp.key}
              type="button"
              aria-pressed={active}
              title={sp.tip}
              onClick={() => pick(sp.key)}
              style={{
                fontSize: 12, padding: '4px 10px', borderRadius: 99, cursor: 'pointer',
                border: `1px solid ${active ? 'var(--accent)' : 'var(--border)'}`,
                background: active ? 'var(--accent)' : 'var(--surface2)',
                color: active ? 'var(--bg, #0d1117)' : 'var(--text-muted)', fontWeight: active ? 700 : 500,
              }}
            >
              {sp.key === 'rank' ? 'Rank' : sp.label}
            </button>
          );
        })}
      </div>

      {pending && (
        <div className="empty-state" style={{ marginBottom: 8 }}>
          <div className="empty-state-icon"><Glyph e="📊" /></div>
          <div className="empty-state-text">The standings fill in when the next week lands</div>
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {shown.map((entry) => {
          const clickable = !!(onSelect && entry.carrier);
          const value = entry[spec.field];
          const signed = spec.key === 'rank' || spec.key === 'weeklyProfit';
          const valueColor = !signed || value == null ? 'var(--text)' : value >= 0 ? 'var(--green)' : '#f87171';
          const sub = spec.key === 'rank'
            ? (entry.weeklyProfit != null ? `last wk ${formatMoney(entry.weeklyProfit)}` : null)
            : (entry.avgProfit != null ? `avg ${formatMoney(entry.avgProfit)}/wk` : null);
          const idx = entry.rank - 1;
          const rankBadge = idx === 0 ? '🥇' : idx === 1 ? '🥈' : idx === 2 ? '🥉' : `#${entry.rank}`;
          return (
            <div
              key={entry.id}
              className="card lb-row"
              onClick={clickable ? () => onSelect(entry.carrier) : undefined}
              role={clickable ? 'button' : undefined}
              tabIndex={clickable ? 0 : undefined}
              onKeyDown={clickable ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(entry.carrier); } } : undefined}
              title={clickable ? `View ${entry.name}'s dossier` : undefined}
              style={{
                padding: '10px 14px', display: 'flex', alignItems: 'center', gap: 12,
                cursor: clickable ? 'pointer' : undefined,
                border: entry.isPlayer ? '1px solid rgba(59,130,246,0.4)' : undefined,
                background: entry.isPlayer ? 'rgba(59,130,246,0.06)' : undefined,
              }}
            >
              <div style={{ width: 28, display: 'flex', justifyContent: 'center', fontSize: 13, fontWeight: 700, color: idx < 3 ? ['#e0b341', '#b8bcc4', '#c8853f'][idx] : 'var(--text-muted)', flexShrink: 0 }}>
                <Glyph e={rankBadge} size={idx < 3 ? 18 : 13} />
              </div>
              <AirlineLogo id={entry.logoId} accentColor={entry.logoColor} bgColor={entry.logoBg} customSrc={entry.customLogo} size={32} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span style={{ fontWeight: 700, fontSize: 14 }}>{entry.name}</span>
                  {entry.dev && <DevChip />}
                  {entry.og && <OgChip />}
                  {entry.sup && <SupporterChip />}
                  {entry.isPlayer && (
                    <span style={{ fontSize: 10, padding: '1px 6px', borderRadius: 99, background: 'rgba(59,130,246,0.2)', color: '#60a5fa', fontWeight: 700 }}>
                      YOU
                    </span>
                  )}
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    <AirportLink code={entry.hub} style={{ color: 'var(--text-muted)' }} />
                  </span>
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 3, display: 'flex', flexWrap: 'wrap', columnGap: 10 }}>
                  {STANDINGS_SORTS.filter((sp) => sp.key !== spec.key && sp.key !== 'rank'
                    && !(spec.key === 'rank' && sp.key === 'weeklyProfit')).map((sp) => (
                    <span key={sp.key}>{sp.label} {fmtStat(sp, entry[sp.field])}</span>
                  ))}
                </div>
              </div>
              {/* lb-spark / lb-value: phones drop the sparkline and let the figure
                  column shrink, so the name and stats keep the room (index.css). */}
              {entry.netProfitHistory?.length >= 2 && (
                <span className="lb-spark" style={{ display: 'contents' }}>
                  <ProfitSparkline history={entry.netProfitHistory} />
                </span>
              )}
              <div className="lb-value" style={{ textAlign: 'right', flexShrink: 0, minWidth: 96 }}>
                <div style={{ fontWeight: 700, fontSize: 14, color: valueColor }}>
                  {fmtStat(spec, value)}{signed && value != null ? '/wk' : ''}
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 1 }}>
                  {spec.key === 'rank' ? 'avg net profit' : spec.long.toLowerCase()}
                  {sub ? ` · ${sub}` : ''}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// Tiny inline profit trend — green above zero, red below.
function ProfitSparkline({ history, width = 72, height = 24 }) {
  const max = Math.max(...history.map(Math.abs), 1);
  const stepX = width / Math.max(history.length - 1, 1);
  const y = (v) => height / 2 - (v / max) * (height / 2 - 2);
  const points = history.map((v, i) => `${(i * stepX).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const last = history[history.length - 1];
  // Only draw the zero baseline when the series actually crosses it — for an
  // all-negative (or all-positive) run the dashed line just reads as glitchy
  // noise hugging the trend line.
  const crossesZero = Math.min(...history) < 0 && Math.max(...history) > 0;
  return (
    <svg width={width} height={height} style={{ flexShrink: 0, margin: '0 6px' }} aria-label="profit trend">
      {crossesZero && (
        <line x1="0" y1={height / 2} x2={width} y2={height / 2} stroke="var(--border)" strokeWidth="1" strokeDasharray="2 3" />
      )}
      <polyline
        points={points}
        fill="none"
        stroke={last >= 0 ? 'var(--green)' : '#f87171'}
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

function SectionHeader({ children }) {
  return (
    <div style={{
      fontWeight: 700, fontSize: 13, marginBottom: 10,
      color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em',
    }}>
      {children}
    </div>
  );
}

function CompetitorCard({ carrier, playerRouteMap }) {
  const { state } = useGame();
  const code = worldAirlineCodes(state)[carrier.id ?? carrier.name];
  const tier        = TIER_META[carrier.tier] ?? { label: carrier.tier, color: 'var(--text-muted)' };
  const totalRoutes  = Object.keys(carrier.routes).length;
  const sharedRoutes = Object.keys(carrier.routes).filter(k => k in playerRouteMap).length;
  const s           = carrier.weeklyStats;

  return (
    <div className="card" style={{ padding: '14px 16px' }}>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
        <AirlineLogo id={carrier.logoId} accentColor={carrier.logoColor} bgColor={carrier.logoBg} customSrc={carrier.customLogo} size={36} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 15, lineHeight: 1.2 }}>
            {carrier.name}
            {code && <span title="Airline code" style={{ marginLeft: 6, fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>{code}</span>}
          </div>
          <span style={{
            fontSize: 10, padding: '1px 7px', borderRadius: 99,
            background: 'var(--surface2)', color: tier.color, fontWeight: 600,
          }}>
            {tier.label}
          </span>
        </div>
      </div>

      {/* Identity row */}
      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 10 }}>
        Hub: <AirportLink code={carrier.homeHub} style={{ fontWeight: 700, color: 'var(--text)' }} />
        <span style={{ marginLeft: 12 }}>
          Quality: <strong style={{ color: qualityColor(carrier.baseQualityScore) }}>{carrier.baseQualityScore}/100</strong>
        </span>
      </div>

      {/* Weekly stats — show once first tick has run */}
      {s ? (
        <>
          <div style={{
            display: 'grid', gridTemplateColumns: '1fr 1fr',
            gap: '6px 16px', fontSize: 12, marginBottom: 10,
          }}>
            <StatLine label="Weekly profit" value={formatMoney(s.netProfit ?? s.weeklyProfit)}
              color={(s.netProfit ?? s.weeklyProfit) >= 0 ? 'var(--green)' : '#f87171'}
              prefix={(s.netProfit ?? s.weeklyProfit) >= 0 ? '+' : ''} />
            <StatLine label="Weekly revenue" value={formatMoney(s.weeklyRevenue)} />
            <StatLine label="Weekly flights" value={s.weeklyFlights.toLocaleString()} />
            <StatLine label="Weekly pax" value={s.weeklyPax.toLocaleString()} />
          </div>

          {/* Cash */}
          <div style={{
            display: 'flex', justifyContent: 'space-between', alignItems: 'center',
            padding: '7px 10px', background: 'var(--surface2)', borderRadius: 6, fontSize: 12,
          }}>
            <span style={{ color: 'var(--text-muted)' }}>Cash balance</span>
            <strong style={{ color: carrier.cash >= 0 ? 'var(--text)' : '#f87171' }}>
              {formatMoney(carrier.cash ?? 0)}
            </strong>
          </div>
        </>
      ) : (
        <div style={{ fontSize: 12, color: 'var(--text-muted)', fontStyle: 'italic' }}>
          Financials appear after the first full week
        </div>
      )}

      {/* Routes summary */}
      <div style={{ display: 'flex', gap: 12, fontSize: 12, marginTop: 8, color: 'var(--text-muted)' }}>
        <span>{totalRoutes} routes</span>
        {sharedRoutes > 0 && (
          <span style={{ color: 'var(--yellow)', fontWeight: 600 }}><Glyph e="⚔" /> {sharedRoutes} shared</span>
        )}
      </div>
    </div>
  );
}

function StatLine({ label, value, color, prefix = '' }) {
  return (
    <div>
      <div style={{ color: 'var(--text-muted)', marginBottom: 1 }}>{label}</div>
      <div style={{ fontWeight: 700, color: color ?? 'var(--text)' }}>{prefix}{value}</div>
    </div>
  );
}

export function ContestedRouteRow({ routeKey, playerRoute, competitors, fleet, pairRoutes }) {
  const { state } = useGame();
  const [a, b] = routeKey.split('-');
  const oAirport = getAirport(a);
  const dAirport = getAirport(b);
  const refP = referencePrice(a, b);
  // playerRoute is a pair AGGREGATE (all your aircraft on this city pair).
  const pQual = playerPairQuality(playerRoute, fleet, state);
  const pLegs = playerRoute.legs ?? [playerRoute];

  // Projected share — the demand model's split for this pair, from the same
  // pairMarketShare the weekly tick agrees with. It sees what the comparison
  // rows below structurally CANNOT: brand awareness/reputation, marketing,
  // connectivity, cabin mix and capacity caps. Without it a player who wins
  // every visible row can lose the pair and reads the game as broken
  // (Discord, 2026-09-02: $140/q92 vs $184/q82 and still half-empty — the
  // missing input was awareness, which no cell on this card displayed).
  const shareInfo = useMemo(() => {
    // pairRoutes: this pair's nonstop routes, handed down from the page's one
    // index of the route table. Left out (a caller that renders one card), the
    // share fight finds them itself — the same list either way.
    try { return pairMarketShare(state, a, b, pairRoutes ? { pairRoutes } : undefined); }
    catch { return null; }   // a malformed entry must never take down the page
  }, [state, a, b, pairRoutes]);
  // Rival share by airline id. Summed, not assigned: on a pooled metro lane one
  // airline can bring several offers (JFK and EWR are different products), and
  // its column should carry the airline's whole slice.
  const rivalShares = useMemo(() => {
    const map = {};
    if (!shareInfo || !(shareInfo.totalPax > 0)) return map;
    shareInfo.offers.forEach((o, i) => {
      if (o.airlineId && o.airlineId !== 'player') {
        const id = competitorIdOfOffer(o.airlineId);
        map[id] = (map[id] ?? 0)
          + (shareInfo.results[i]?.totalPax ?? 0) / shareInfo.totalPax;
      }
    });
    return map;
  }, [shareInfo]);

  // Rival ONE-STOP routings on this pair — one column each, named "Rival via
  // HUB". Read straight off the share fight's offers, so the column exists
  // exactly when the tick sells that itinerary against you.
  const viaRoutings = useMemo(() => {
    if (!shareInfo) return [];
    return shareInfo.offers
      .map((o, i) => ({ o, r: shareInfo.results[i] }))
      .filter(({ o }) => String(o.airlineId).startsWith(RIVAL_CONN_PREFIX) && o.via)
      .map(({ o, r }) => ({
        id: o.airlineId, name: o.via.name ?? o.via.competitorId, hub: o.via.hub, tier: o.via.tier,
        price: o.economyPrice, quality: o.qualityScore, freq: o.weeklyFrequency,
        seats: o.totalSeats ?? ((o.economySeats ?? 0) + (o.businessSeats ?? 0)),
        share: shareInfo.totalPax > 0 ? (r?.totalPax ?? 0) / shareInfo.totalPax : null,
      }));
  }, [shareInfo]);

  const cols = 1 + competitors.length + viaRoutings.length; // you + nonstop rivals + rival one-stops

  return (
    <div className="card" style={{ padding: '12px 14px' }}>
      {/* Route header */}
      <div style={{ marginBottom: 10 }}>
        <span style={{ fontWeight: 700, fontSize: 15 }}><AirportLink code={a} /> → <AirportLink code={b} /></span>
        <span style={{ fontSize: 12, color: 'var(--text-muted)', marginLeft: 10 }}>
          {oAirport?.city} – {dAirport?.city}
        </span>
        <span style={{ fontSize: 12, color: 'var(--text-muted)', marginLeft: 8 }}>
          · ref ${refP}
        </span>
        {pLegs.length > 1 && (
          <span
            style={{ fontSize: 11, color: 'var(--text-muted)', marginLeft: 8 }}
            title="Your figures below combine every aircraft you fly on this pair"
          >
            · your {pLegs.length} aircraft combined
          </span>
        )}
      </div>

      {/* Comparison grid */}
      <div style={{
        display: 'grid',
        gridTemplateColumns: `140px repeat(${cols}, 1fr)`,
        fontSize: 12,
        gap: 0,
      }}>
        {/* Column headers */}
        <div />
        <ColHeader isPlayer>You</ColHeader>
        {competitors.map(c => <ColHeader key={c.id}>{c.name}</ColHeader>)}
        {viaRoutings.map(v => (
          <ColHeader key={v.id}>
            <span title={`${v.name} sells this pair as a connection over its ${v.hub} hub — one itinerary, two of its flights. This column is that itinerary, not a nonstop.`}>
              {v.name}<span style={{ display: 'block', fontSize: 10, fontWeight: 600, color: 'var(--purple)' }}>via {v.hub}</span>
            </span>
          </ColHeader>
        ))}

        {/* Price */}
        <RowLabel>Price (economy)</RowLabel>
        <PriceCell price={playerRoute.ticketPrice} refP={refP} isPlayer />
        {competitors.map(c => {
          // Human rivals publish their ACTUAL fare (open book); AI carriers
          // are reconstructed from their price multiplier as before.
          const cfg = c.routes[routeKey];
          const price = cfg.economyFare ?? Math.round(refP * cfg.priceMultiplier);
          return <PriceCell key={c.id} price={price} refP={refP} />;
        })}
        {viaRoutings.map(v => <PriceCell key={v.id} price={v.price} refP={refP} />)}

        {/* Quality */}
        <RowLabel>Quality score</RowLabel>
        <QualityCell score={pQual} isPlayer />
        {competitors.map(c => <QualityCell key={c.id} score={rivalPairQuality(state, c, routeKey)} />)}
        {viaRoutings.map(v => <QualityCell key={v.id} score={v.quality} />)}

        {/* Frequency — summed across every aircraft you fly on the pair */}
        <RowLabel>Flights / week</RowLabel>
        <FreqCell freq={playerRoute.weeklyFrequency} isPlayer />
        {competitors.map(c => (
          <FreqCell key={c.id} freq={c.routes[routeKey].frequency} />
        ))}
        {viaRoutings.map(v => (
          <div key={v.id} style={{ padding: '7px 8px', textAlign: 'center' }} title="The thinner of the two legs — a connection can only run as often as its weaker flight">
            {v.freq}×
          </div>
        ))}

        {/* Seats/week — human rivals publish configured capacity (open book) */}
        {(competitors.some(c => c.routes[routeKey].seats != null) || viaRoutings.length > 0) && (<>
          <RowLabel>Seats / week</RowLabel>
          <div style={{ padding: '7px 8px', textAlign: 'center', color: 'var(--text-muted)' }}>
            {playerRoute.seatsPerWeek != null ? playerRoute.seatsPerWeek.toLocaleString() : '–'}
          </div>
          {competitors.map(c => {
            const cfg = c.routes[routeKey];
            return (
              <div key={c.id} style={{ padding: '7px 8px', textAlign: 'center', color: 'var(--text-muted)' }}>
                {cfg.seats != null ? (cfg.seats * (cfg.frequency ?? 0)).toLocaleString() : '–'}
              </div>
            );
          })}
          {viaRoutings.map(v => (
            <div key={v.id} style={{ padding: '7px 8px', textAlign: 'center', color: 'var(--text-muted)' }}
              title="Seats the rival protects for connecting passengers on this itinerary — a fraction of the thinner leg, by hub tier">
              {v.seats.toLocaleString()}
            </div>
          ))}
        </>)}
        {/* Projected share — the model's answer, not a departure count */}
        {shareInfo?.playerShare != null && shareInfo.totalPax > 0 && (<>
          <RowLabel>
            <span title="How this week's passengers split between the carriers on this pair, according to the demand model that books them — including brand awareness, reputation, marketing, connectivity and cabin mix, not just the rows above.">
              Projected share
            </span>
          </RowLabel>
          <ShareCell share={shareInfo.playerShare} isPlayer />
          {competitors.map(c => <ShareCell key={c.id} share={rivalShares[c.id] ?? null} />)}
          {viaRoutings.map(v => <ShareCell key={v.id} share={v.share} />)}
        </>)}
      </div>

      {/* Hints */}
      <CompetitiveHints
        playerRoute={playerRoute}
        playerQual={pQual}
        competitors={competitors}
        routeKey={routeKey}
        refP={refP}
        shareInfo={shareInfo}
        state={state}
        awareness={state.awareness ?? 5}
        viaRoutings={viaRoutings}
      />
    </div>
  );
}

function ColHeader({ children, isPlayer }) {
  return (
    <div style={{
      padding: '4px 8px',
      background: isPlayer ? 'rgba(59,130,246,0.12)' : 'var(--surface2)',
      textAlign: 'center',
      fontWeight: 600,
      borderRadius: 4,
      margin: '0 2px 2px',
    }}>
      {children}
    </div>
  );
}

function RowLabel({ children }) {
  return (
    <div style={{ padding: '7px 0', color: 'var(--text-muted)', display: 'flex', alignItems: 'center' }}>
      {children}
    </div>
  );
}

function PriceCell({ price, refP, isPlayer }) {
  const ratio = price / refP;
  const color = ratio < 0.95 ? 'var(--green)' : ratio > 1.20 ? '#f87171' : 'var(--text)';
  return (
    <div style={{ padding: '7px 8px', textAlign: 'center' }}>
      <span style={{ fontWeight: 700, color }}>${price}</span>
      <span style={{ fontSize: 11, color: 'var(--text-muted)', marginLeft: 3 }}>
        ({Math.round(ratio * 100)}%)
      </span>
    </div>
  );
}

function QualityCell({ score }) {
  if (score == null) return (
    <div style={{ padding: '7px 8px', textAlign: 'center', color: 'var(--text-muted)' }}>–</div>
  );
  const color = qualityColor(score);
  return (
    <div style={{ padding: '7px 8px', textAlign: 'center' }}>
      <span style={{ fontWeight: 700, color }}>{score}</span>
      <div style={{ height: 3, background: 'var(--surface2)', borderRadius: 2, marginTop: 3, overflow: 'hidden' }}>
        <div style={{ height: '100%', width: `${score}%`, background: color, borderRadius: 2, transition: 'width 0.3s' }} />
      </div>
    </div>
  );
}

function FreqCell({ freq }) {
  return (
    <div style={{ padding: '7px 8px', textAlign: 'center' }}>
      {freq}×
    </div>
  );
}

/** One cell of the projected-share row. `data-share` carries the rounded figure
 *  so the SSR agreement test can read exactly what the player was shown. */
function ShareCell({ share, isPlayer }) {
  if (share == null) return (
    <div style={{ padding: '7px 8px', textAlign: 'center', color: 'var(--text-muted)' }}>–</div>
  );
  const pct = Math.round(share * 100);
  return (
    <div data-share={pct} data-carrier={isPlayer ? 'player' : 'rival'} style={{ padding: '7px 8px', textAlign: 'center' }}>
      <span style={{ fontWeight: 700, color: isPlayer ? 'var(--accent)' : 'var(--text)' }}>{pct}%</span>
      <div style={{ height: 3, background: 'var(--surface2)', borderRadius: 2, marginTop: 3, overflow: 'hidden' }}>
        <div style={{ height: '100%', width: `${pct}%`, background: isPlayer ? 'var(--accent)' : 'var(--text-muted)', borderRadius: 2 }} />
      </div>
    </div>
  );
}

function CompetitiveHints({ playerRoute, playerQual, competitors, routeKey, refP, shareInfo, state = null, awareness, viaRoutings = [] }) {
  const hints = [];

  // Rival one-stops — the column a player is least likely to expect. Name the
  // routing and what it costs, so a lost pair is never blamed on the fare alone.
  for (const v of viaRoutings) {
    if (v.share == null || v.share < 0.08) continue;
    const cheaper = playerRoute.ticketPrice > v.price;
    hints.push({ type: 'warn', text: `${v.name}'s connection over ${v.hub} takes ~${Math.round(v.share * 100)}% of this pair — you're competing with their hub, not a nonstop. Their itinerary sells at $${v.price}${cheaper ? ` against your $${playerRoute.ticketPrice}` : ''}; a connection is penalised for the stop, so you win it on fare, frequency and quality.` });
  }

  for (const c of competitors) {
    const compPrice = c.routes[routeKey].economyFare
      ?? Math.round(refP * c.routes[routeKey].priceMultiplier);
    const priceDiff = playerRoute.ticketPrice - compPrice;
    const qualDiff  = (playerQual ?? 0) - (rivalPairQuality(state, c, routeKey) ?? 0);

    if (priceDiff > compPrice * 0.12)
      hints.push({ type: 'warn', text: `Your price is ${Math.round(priceDiff / refP * 100)}% above ${c.name}'s. You may be losing price-sensitive passengers.` });

    if (qualDiff < -20)
      hints.push({ type: 'info', text: `${c.name} has a ${Math.abs(qualDiff)}-point quality advantage. Consider upgrading seat or service quality in Fleet.` });

    if (priceDiff < -compPrice * 0.12 && qualDiff > 15)
      hints.push({ type: 'good', text: `You lead ${c.name} on both price and quality, strong position.` });
  }

  // Brand awareness — the biggest input the comparison grid cannot show. Below
  // parity, part of the market simply never considers you, whatever your price
  // or quality (awarenessDemandMultiplier: awareness 5 reaches ~45% of demand).
  if (awareness != null && awareness < AWARENESS_PARITY - 15) {
    const reach = Math.round(awarenessDemandMultiplier(awareness) * 100);
    hints.push({ type: 'warn', text: `Brand awareness is ${Math.round(awareness)}/100 — only ~${reach}% of this market considers flying with you at all, whatever your price or quality. Brand marketing builds awareness (parity at ${AWARENESS_PARITY}).` });
  }

  // Business cabin — an economy-only offer is excluded from the business
  // segment outright, so a rival with the only J cabin takes every business
  // traveller on the pair no matter how it compares on the rows above.
  if (shareInfo?.playerResult && shareInfo.offers?.length > 1) {
    const pOffer = shareInfo.offers[0];
    const playerSellsJ = pOffer.businessPrice != null && (pOffer.businessSeats ?? 0) > 0;
    const rivalSellsJ = shareInfo.offers.some((o, i) =>
      i > 0 && o.airlineId !== 'player' && o.businessPrice != null && (o.businessSeats ?? 0) > 0);
    const bizD = shareInfo.market?.businessDemand ?? 0;
    const bizPct = Math.round(100 * bizD / Math.max(1, bizD + (shareInfo.market?.leisureDemand ?? 0)));
    if (!playerSellsJ && rivalSellsJ && bizPct >= 5) {
      hints.push({ type: 'info', text: `You sell no business cabin on this pair — the business segment (~${bizPct}% of this market) can only book with rivals. Add business seats in your aircraft's cabin configuration to compete for it.` });
    }
  }

  if (hints.length === 0) return null;

  const colors = { warn: '#fbbf24', info: 'var(--accent)', good: 'var(--green)' };
  return (
    <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 4 }}>
      {hints.map((h, i) => (
        <div key={i} style={{ fontSize: 12, color: colors[h.type], padding: '4px 8px', background: 'var(--surface2)', borderRadius: 4 }}>
          <Glyph e={h.type === 'warn' ? '⚠' : h.type === 'good' ? '✓' : 'ℹ'} size={12} /> {h.text}
        </div>
      ))}
    </div>
  );
}

function NetworkPanel({ carrier, playerRouteMap, playerCargoKeys = [], playerCash, expanded, onToggle, onAcquire, onOpenDetail = null, remote = false, remoteApi = null }) {
  const isHuman = carrier.human === true;
  // The inline route map is its own toggle, independent of `expanded`. It has to
  // be: in multiplayer the panel header opens the full dossier instead of
  // expanding, so a map hung off `expanded` would be unreachable there. Keeping
  // it separate also means a page of twenty rivals mounts zero Leaflet instances
  // until somebody actually asks to see a network.
  const [showMap, setShowMap] = useState(false);
  const tier   = isHuman ? null : (TIER_META[carrier.tier] ?? { label: carrier.tier, color: 'var(--text-muted)' });
  const routes = Object.entries(carrier.routes).sort(([a], [b]) => a.localeCompare(b));
  const arch     = !isHuman && carrier._archetype ? ARCHETYPES[carrier._archetype] : null;
  // Player-founded alliances ('hw:' ids) never resolve in the static bank —
  // the server sends the display name alongside.
  const alliance = isHuman
    ? (carrier.allianceId ? { name: carrier.allianceName ?? 'Alliance', icon: '🤝', color: 'var(--accent)' } : null)
    : getAlliance(effectiveAllianceId(carrier));
  const atWar    = !isHuman && carrier._fareWars && Object.keys(carrier._fareWars).length > 0;

  // You can't buy a human being's airline.
  const acquirable      = !remote && !isHuman;
  const acquisitionCost = acquirable ? acquisitionPrice(carrier) : null;
  const canAfford       = acquisitionCost !== null && playerCash >= acquisitionCost;
  const hasMarketCap    = carrier.marketCap != null;

  return (
    <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
      <button
        onClick={onOpenDetail || onToggle}
        title={onOpenDetail ? `View ${carrier.name}'s dossier` : undefined}
        style={{
          width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          padding: '12px 14px', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text)',
        }}
      >
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ fontWeight: 700 }}>{carrier.name}</span>
          {carrier.dev === true && <DevChip />}
          {carrier.og === true && <OgChip />}
          {carrier.sup === true && <SupporterChip />}
          {tier && <span style={{ fontSize: 11, color: tier.color, fontWeight: 600 }}>{tier.label}</span>}
          {isHuman && (
            <span style={{ fontSize: 10, padding: '1px 7px', borderRadius: 99,
                           background: 'var(--accent-dim, var(--surface2))', color: 'var(--accent)', fontWeight: 700 }}>
              PLAYER
            </span>
          )}
          {arch && (
            <span
              title={arch.blurb}
              style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 600,
                       padding: '1px 7px', borderRadius: 10, border: '1px solid var(--border)' }}
            >
              <GlyphLabel size={12} text={`${arch.icon} ${arch.label}`} />
            </span>
          )}
          {carrier.fireSale && (
            <span style={{ fontSize: 11, fontWeight: 700, color: '#f87171',
                           padding: '1px 7px', borderRadius: 10,
                           border: '1px solid rgba(248,113,113,0.5)', background: 'rgba(248,113,113,0.12)' }}>
              <GlyphLabel size={12} text="💸 Fire sale" />
            </span>
          )}
          {carrier.isStartup && (
            <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--green)',
                           padding: '1px 7px', borderRadius: 10, border: '1px solid rgba(16,185,129,0.4)' }}>
              <GlyphLabel size={12} text="🛫 Startup" />
            </span>
          )}
          {atWar && (
            <span
              title="This carrier is waging a fare war on a route you share. It is pricing below cost to push you off."
              style={{ fontSize: 11, fontWeight: 700, color: '#fb923c',
                       padding: '1px 7px', borderRadius: 10,
                       border: '1px solid rgba(251,146,60,0.5)', background: 'rgba(251,146,60,0.12)' }}>
              <GlyphLabel size={12} text="🔥 Fare war" />
            </span>
          )}
          {alliance && (
            <span
              title={alliance.name}
              style={{ fontSize: 11, fontWeight: 600, color: alliance.color ?? 'var(--text-muted)',
                       padding: '1px 7px', borderRadius: 10, border: '1px solid var(--border)' }}>
              <GlyphLabel size={12} text={`${alliance.icon} ${alliance.name}`} />
            </span>
          )}
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            hub {carrier.homeHub}{carrier.secondaryHub ? ` +${carrier.secondaryHub}` : ''}
          </span>
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{routes.length} routes</span>
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>· quality {carrier.baseQualityScore}/100</span>
          {hasMarketCap && (
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              · mkt cap <strong style={{ color: 'var(--text)' }}>{formatMoney(carrier.marketCap)}</strong>
            </span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span
            role="button"
            tabIndex={0}
            onClick={e => { e.stopPropagation(); setShowMap(v => !v); }}
            onKeyDown={e => {
              if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); setShowMap(v => !v); }
            }}
            title={showMap ? `Hide ${carrier.name}'s route map` : `Show ${carrier.name}'s route map`}
            aria-pressed={showMap}
            style={{
              fontSize: 11, fontWeight: 700, padding: '3px 10px', borderRadius: 6, cursor: 'pointer',
              whiteSpace: 'nowrap',
              background: showMap ? 'rgba(77,166,255,0.16)' : 'var(--surface2)',
              color: showMap ? 'var(--accent)' : 'var(--text-muted)',
              border: `1px solid ${showMap ? 'rgba(77,166,255,0.45)' : 'var(--border)'}`,
            }}
          >
            <GlyphLabel size={13} text={showMap ? '🗺 Hide map' : '🗺 Map'} />
          </span>
          {acquirable && hasMarketCap && (
            <button
              onClick={e => { e.stopPropagation(); onAcquire(); }}
              disabled={!canAfford}
              style={{
                fontSize: 11, fontWeight: 700, padding: '3px 10px', borderRadius: 6, cursor: canAfford ? 'pointer' : 'not-allowed',
                background: canAfford ? 'rgba(16,185,129,0.15)' : 'var(--surface2)',
                color: canAfford ? 'var(--green)' : 'var(--text-muted)',
                border: `1px solid ${canAfford ? 'rgba(16,185,129,0.4)' : 'var(--border)'}`,
              }}
              title={canAfford ? `Acquire for ${formatMoney(acquisitionCost)}` : `Need ${formatMoney(acquisitionCost ?? 0)} to acquire`}
            >
              <GlyphLabel size={13} text={canAfford ? '🤝 Acquire' : `🔒 ${formatMoney(acquisitionCost ?? 0)}`} />
            </button>
          )}
          <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>{onOpenDetail ? '›' : expanded ? '▲' : '▼'}</span>
        </div>
      </button>

      {/* Inline route map — mounted only while open, so the Leaflet instance and
          its tiles are paid for on demand rather than once per rival on screen. */}
      {showMap && (
        <div style={{ borderTop: '1px solid var(--border)', padding: '12px 14px 14px' }}>
          <RivalRouteMap
            routes={carrier.routes}
            cargoRoutes={carrier.cargoRoutes}
            hubs={[carrier.homeHub, carrier.secondaryHub]}
            playerRouteMap={playerRouteMap}
            playerCargoKeys={playerCargoKeys}
            name={carrier.name}
            height={300}
            networkColor={rivalNetworkColor(carrier)}
            hubFin={hubFinMarkup(carrier)}
          />
        </div>
      )}

      {expanded && !onOpenDetail && (
        <div style={{ borderTop: '1px solid var(--border)' }}>
          {/* Multiplayer: the rival's public profile — fleet, rank history,
              recent moves — fetched from the server on expand. */}
          {isHuman && remoteApi?.fetchRivalProfile && (
            <RivalProfile carrier={carrier} fetchRivalProfile={remoteApi.fetchRivalProfile} onViewPlayer={remoteApi.onViewPlayer ?? null} />
          )}
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <thead>
              <tr style={{ color: 'var(--text-muted)', background: 'var(--surface2)' }}>
                <th style={{ textAlign: 'left',  padding: '6px 14px', fontWeight: 500 }}>Route</th>
                <th style={{ textAlign: 'right', padding: '6px 12px', fontWeight: 500 }}>Price</th>
                <th style={{ textAlign: 'right', padding: '6px 12px', fontWeight: 500 }}>vs ref</th>
                <th style={{ textAlign: 'right', padding: '6px 12px', fontWeight: 500 }}>Freq</th>
                <th style={{ textAlign: 'left', padding: '6px 12px', fontWeight: 500 }}>Aircraft</th>
                <th style={{ padding: '6px 14px' }} />
              </tr>
            </thead>
            <tbody>
              {routes.map(([key, cfg]) => {
                const [a, b] = key.split('-');
                const refP  = referencePrice(a, b);
                // Human rivals publish real fares (open book).
                const price = cfg.economyFare ?? Math.round(refP * cfg.priceMultiplier);
                const oCity = getAirport(a)?.city ?? a;
                const dCity = getAirport(b)?.city ?? b;
                const isShared = key in playerRouteMap;

                return (
                  <tr key={key} style={{
                    borderTop: '1px solid var(--border)',
                    background: isShared ? 'rgba(251,191,36,0.05)' : 'transparent',
                  }}>
                    <td style={{ padding: '7px 14px' }}>
                      <span style={{ fontWeight: 600 }}><AirportLink code={a} />–<AirportLink code={b} /></span>
                      {viaLabel(cfg)}
                      <span style={{ fontSize: 11, color: 'var(--text-muted)', marginLeft: 6 }}>
                        {oCity}–{dCity}
                      </span>
                      {isShared && (
                        <span style={{ marginLeft: 8, fontSize: 10, color: 'var(--yellow)', fontWeight: 600 }}>
                          <Glyph e="⚔" /> contested
                        </span>
                      )}
                    </td>
                    <td style={{ textAlign: 'right', padding: '7px 12px', fontWeight: 700 }}>
                      <span style={{ color: priceColor(cfg.priceMultiplier) }}>${price}</span>
                    </td>
                    <td style={{ textAlign: 'right', padding: '7px 12px', color: 'var(--text-muted)' }}>
                      {Math.round(cfg.priceMultiplier * 100)}%
                    </td>
                    <td style={{ textAlign: 'right', padding: '7px 12px' }}>{cfg.frequency}×/wk</td>
                    <td style={{ padding: '7px 12px', color: 'var(--text-muted)', fontSize: 11 }}>
                      {cfg.aircraftType
                        ? `${cfg.tails ?? 1}× ${getAircraftType(cfg.aircraftType)?.name ?? cfg.aircraftType}`
                        : '—'}
                    </td>
                    <td style={{ padding: '7px 14px' }} />
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ─── Rival profile (multiplayer) ──────────────────────────────────────────────
// A human rival's PUBLIC profile, fetched from the server on expand: fleet
// composition, hubs, rank history and recent visible moves. The route table
// below it comes from state.competitors as usual.

const MOVE_LABELS = {
  ADD_ROUTE:           (p) => `Opened route ${p.origin ?? '?'}–${p.destination ?? '?'}`,
  CLOSE_ROUTE:         (p) => `Closed route ${p.origin ?? '?'}–${p.destination ?? '?'}`,
  ADD_CARGO_ROUTE:     (p) => `Opened cargo lane ${p.origin ?? '?'}–${p.destination ?? '?'}`,
  CLOSE_CARGO_ROUTE:   (p) => `Closed cargo lane ${p.origin ?? '?'}–${p.destination ?? '?'}`,
  // Fleet moves are worded by describeFleetMove (utils/fleetNews.js), shared
  // with the lobby profile and both news feeds.
  ADD_GATE:            (p) => `Added a gate${p.airportCode ? ` at ${p.airportCode}` : ''}`,
  UPGRADE_HUB:         (p) => `Upgraded hub${p.airportCode ? ` ${p.airportCode}` : ''}`,
  DESIGNATE_HUB:       (p) => `Designated ${p.airportCode ?? 'a'} hub`,
  DESIGNATE_FOCUS_CITY:(p) => `Designated ${p.airportCode ?? 'a'} focus city`,
  JOIN_ALLIANCE:       () => 'Joined an alliance',
  LEAVE_ALLIANCE:      () => 'Left an alliance',
};

const aircraftName = (id) => getAircraftType(id)?.name ?? id;

function describeMove(m) {
  const fleet = describeFleetMove(m, aircraftName);
  if (fleet) return fleet;
  const fn = MOVE_LABELS[m.type];
  return fn ? fn(m.payload ?? {}) : m.type;
}

// The database id behind a rival's competitor id.
//
// Client-side twin of the server's marketService.poolKeyOf, and it must stay in
// step with it: a human rival is `human:<dbId>`, or `human:<dbId>~g2` once that
// airline has been re-founded (see humanRivals.rivalIdOf). Slicing only the
// prefix would send `<dbId>~g2` to /worlds/:id/rivals/:airlineId and 404 every
// profile lookup for a restarted rival.
// A rival's tag rotations on a pair, as a small "via KEF" under the route.
// Published by the server in cfg.rotations; absent for a nonstop-only pair.
function viaLabel(cfg) {
  const vias = (cfg?.rotations ?? [])
    .map((r) => (r?.stops ?? []).slice(1, -1).join(', '))
    .filter(Boolean);
  if (!vias.length) return null;
  return (
    <span style={{ marginLeft: 8, fontSize: 10, color: 'var(--purple, #a371f7)', fontWeight: 600 }}>
      via {[...new Set(vias)].join(' / ')}
    </span>
  );
}

function rivalAirlineId(id) {
  return String(id ?? '').replace(/^human:/, '').replace(/~g\d+$/, '');
}

function RivalProfile({ carrier, fetchRivalProfile, onViewPlayer = null }) {
  const [profile, setProfile] = useState(null);
  const [failed, setFailed] = useState(false);
  const airlineId = rivalAirlineId(carrier.id);

  useEffect(() => {
    let alive = true;
    setProfile(null); setFailed(false);
    fetchRivalProfile(airlineId)
      .then((p) => { if (alive) setProfile(p); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [airlineId, fetchRivalProfile]);

  if (failed) return null; // the route table below still works from local state
  if (!profile) {
    return (
      <div style={{ padding: '10px 14px', fontSize: 12, color: 'var(--text-muted)' }}>
        Loading profile…
      </div>
    );
  }

  const fleetEntries = Object.entries(profile.fleetByType ?? {});
  const ranks = (profile.rankHistory ?? []).map((r) => r.rank);
  const moves = profile.recentMoves ?? [];

  return (
    <div style={{ padding: '12px 14px', borderBottom: '1px solid var(--border)',
                  display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px 24px' }}>
      {/* Account-level profile link — multiplayer only. Renders when the shell
          injected onViewPlayer (Headwinds) AND the server sent accountId; in
          solo Tailwinds neither exists and this block is inert. */}
      {onViewPlayer && profile?.airline?.accountId && (
        <div style={{ gridColumn: '1 / -1', display: 'flex', justifyContent: 'flex-end' }}>
          <button
            type="button"
            onClick={() => onViewPlayer(profile.airline.accountId)}
            style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer',
                     fontSize: 12, color: 'var(--text)', textDecoration: 'underline' }}
          >
            View player profile →
          </button>
        </div>
      )}
      {/* Fleet + hubs */}
      <div>
        <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 6 }}>
          Fleet {fleetEntries.length > 0 && `(${fleetEntries.reduce((s, [, n]) => s + n, 0)} aircraft)`}
        </div>
        {fleetEntries.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>No aircraft yet</div>
        ) : (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {fleetEntries.map(([typeId, n]) => (
              <span key={typeId} style={{ fontSize: 11, padding: '2px 8px', borderRadius: 10,
                                          background: 'var(--surface2)', color: 'var(--text)' }}>
                {n}× {getAircraftType(typeId)?.name ?? typeId}
              </span>
            ))}
          </div>
        )}
        {(profile.hubs ?? []).length > 0 && (
          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 8 }}>
            Hubs: {profile.hubs.map((h, i) => (
              <span key={h}>{i > 0 && ', '}<AirportLink code={h} /></span>
            ))}
          </div>
        )}
        {ranks.length >= 2 && (
          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 8, display: 'flex', alignItems: 'center', gap: 8 }}>
            Rank trend:
            <RankSparkline ranks={ranks} />
            <span style={{ fontWeight: 700, color: 'var(--text)' }}>#{ranks[ranks.length - 1]}</span>
          </div>
        )}
      </div>

      {/* Recent public moves */}
      <div>
        <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 6 }}>
          Recent moves
        </div>
        {moves.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>No public moves yet</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            {moves.slice(0, 8).map((m, i) => (
              <div key={i} style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {m.week != null && <span style={{ color: 'var(--text-dim)', marginRight: 6 }}>W{m.week}</span>}
                {describeMove(m)}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// Rank over time — lower is better, so the y-axis is inverted.
function RankSparkline({ ranks, width = 90, height = 20 }) {
  const min = Math.min(...ranks), max = Math.max(...ranks);
  const span = Math.max(max - min, 1);
  const stepX = width / Math.max(ranks.length - 1, 1);
  const y = (r) => 2 + ((r - min) / span) * (height - 4);
  const points = ranks.map((r, i) => `${(i * stepX).toFixed(1)},${y(r).toFixed(1)}`).join(' ');
  const improving = ranks[ranks.length - 1] <= ranks[0];
  return (
    <svg width={width} height={height} aria-label="rank history">
      <polyline points={points} fill="none"
        stroke={improving ? 'var(--green)' : '#f87171'}
        strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

// ─── Rival detail view (multiplayer dossier) ──────────────────────────────────
// A dedicated, full-screen dossier for one human rival — opened by clicking them
// in the leaderboard or the Rival Networks list. Everything the "open book"
// model makes public, laid out to be read rather than squinted at:
//   • overview stat tiles (market cap, share price, cash, profit, quality…)
//   • financial trend + rank-over-time charts
//   • fleet breakdown by type (with total seats)
//   • the full route network with fares, frequency, seats and contested markers
//   • head-to-head vs YOU on every contested city pair
//   • a timeline of their recent public moves
// Private internals (loans, hedges, marketing spend) never appear.

function StatTile({ label, value, sub, color }) {
  return (
    <div style={{
      background: 'var(--surface2)', borderRadius: 8, padding: '10px 12px',
      display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0,
    }}>
      <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
        {label}
      </div>
      <div style={{ fontSize: 16, fontWeight: 800, color: color ?? 'var(--text)', lineHeight: 1.15, overflow: 'hidden', textOverflow: 'ellipsis' }}>
        {value}
      </div>
      {sub != null && <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{sub}</div>}
    </div>
  );
}

function DetailSection({ title, right, children }) {
  return (
    <div style={{ marginTop: 20 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 8 }}>
        <div style={{ fontWeight: 700, fontSize: 13, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
          {title}
        </div>
        {right && <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{right}</div>}
      </div>
      {children}
    </div>
  );
}

// ─── Rival liveries ───────────────────────────────────────────────────────────
// Their paint (or their own uploaded artwork, data/customLivery.js) on up to
// four of the types they fly most. The uploads arrive as /liveries/… URLs
// (server lib/logoColumn.mjs), never the bytes. Exported for the livery test.
export function rivalLiveryTypes(fleetByType, max = 4) {
  const byTpl = new Map();
  for (const [typeId, n] of Object.entries(fleetByType ?? {})) {
    const t = liveryTemplateForType(typeId);
    if (t && n > 0) byTpl.set(t.id, { template: t, count: (byTpl.get(t.id)?.count ?? 0) + n });
  }
  return [...byTpl.values()].sort((a, b) => b.count - a.count).slice(0, max);
}

export function RivalLiveries({ carrier, fleetByType }) {
  const types = rivalLiveryTypes(fleetByType);
  if (!types.length) return null;
  const uploads = carrier.customLiveries ?? {};
  const logo = { id: carrier.logoId, accentColor: carrier.logoColor, bgColor: carrier.logoBg, customSrc: carrier.customLogo };
  return (
    <DetailSection title="Livery" right={Object.keys(uploads).length ? 'includes their own artwork' : null}>
      <div data-testid="rival-liveries" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))', gap: 10 }}>
        {types.map(({ template: t, count }) => (
          <div key={t.id} className="card" style={{ padding: '8px 10px', background: 'var(--surface2)' }}>
            <LiveryPlane livery={liveryFor(carrier)} titles={carrier.name} logo={logo} templateId={t.id}
              customSrc={uploads[t.id] ?? null} width={190} style={{ width: '100%', height: 'auto' }}
              title={`${carrier.name} livery on the ${t.name}`} />
            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
              {t.name} ×{count}{uploads[t.id] ? ' · their artwork' : ''}
            </div>
          </div>
        ))}
      </div>
    </DetailSection>
  );
}

// A single You-vs-Them comparison line inside the head-to-head block.
function VsRow({ label, you, them, youWins, fmt = (v) => v }) {
  const youColor = youWins === true ? 'var(--green)' : youWins === false ? 'var(--text)' : 'var(--text)';
  const themColor = youWins === false ? 'var(--green)' : 'var(--text)';
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', alignItems: 'center', gap: 8, fontSize: 12, padding: '3px 0' }}>
      <div style={{ textAlign: 'right', fontWeight: 700, color: youColor }}>{you == null ? '–' : fmt(you)}</div>
      <div style={{ color: 'var(--text-muted)', fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.04em', textAlign: 'center', minWidth: 78 }}>{label}</div>
      <div style={{ textAlign: 'left', fontWeight: 700, color: themColor }}>{them == null ? '–' : fmt(them)}</div>
    </div>
  );
}

function RivalDetailView({ carrier, onClose }) {
  const { state, remoteApi } = useGame();
  const [profile, setProfile] = useState(null);
  const [failed, setFailed] = useState(false);
  const isHuman = carrier.human === true;
  const airlineId = rivalAirlineId(carrier.id);

  useEffect(() => {
    if (!remoteApi?.fetchRivalProfile) { setFailed(true); return; }
    let alive = true;
    setProfile(null); setFailed(false);
    remoteApi.fetchRivalProfile(airlineId)
      .then((p) => { if (alive) setProfile(p); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [airlineId, remoteApi]);

  // Esc closes; lock body scroll while open.
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', onKey); document.body.style.overflow = prev; };
  }, [onClose]);

  // ── Player-side inputs for head-to-head ──────────────────────────────────────
  const fleet = state.fleet ?? [];
  // Aggregate — a pair can carry several of your aircraft; head-to-head must
  // compare your whole operation on the pair, not one arbitrary route row.
  const playerRouteMap = buildPlayerPairMap(
    state.routes ?? [], fleet, weekToGameDate(state.week).monthIndex,
  );
  const playerCargoKeys = (state.cargoRoutes ?? []).map(r => [r.origin, r.destination].sort().join('-'));

  // ── Rival data (carrier is instant; profile fills in fleet/rank/moves) ────────
  const routeEntries = Object.entries(carrier.routes ?? {}).sort((a, b) => {
    const ac = (a[0] in playerRouteMap) ? 0 : 1;
    const bc = (b[0] in playerRouteMap) ? 0 : 1;
    return ac - bc || a[0].localeCompare(b[0]);
  });
  const contestedEntries = routeEntries.filter(([k]) => k in playerRouteMap);
  // Freight lanes only exist for human rivals (the server projects them); solo
  // AI carriers have none, hence the guard rather than a bare Object.keys.
  const cargoLaneCount = Object.keys(carrier.cargoRoutes ?? {}).length;

  const fleetByType = profile?.fleetByType ?? null;
  const fleetTotal = fleetByType ? Object.values(fleetByType).reduce((s, n) => s + n, 0) : null;
  const seatTotal = fleetByType
    ? Object.entries(fleetByType).reduce((s, [t, n]) => s + (getAircraftType(t)?.seats ?? 0) * n, 0)
    : null;
  const maxTypeCount = fleetByType ? Math.max(1, ...Object.values(fleetByType)) : 1;

  const ranks = (profile?.rankHistory ?? []).map((r) => r.rank);
  const currentRank = ranks.length ? ranks[ranks.length - 1] : null;
  const rankDelta = ranks.length >= 2 ? ranks[0] - ranks[ranks.length - 1] : null; // + = climbed

  const alliance = carrier.allianceId ? (carrier.allianceName ?? profile?.alliance ?? 'Alliance') : (profile?.alliance ?? null);
  const hubs = profile?.hubs?.length ? profile.hubs : (carrier.homeHub ? [carrier.homeHub] : []);
  // Net profit (accrual) — what the game calls profit everywhere. Older server
  // payloads carry only the cash figure, so fall back to it.
  const wp = carrier.weeklyStats?.netProfit ?? carrier.weeklyStats?.weeklyProfit ?? null;
  const wr = carrier.weeklyStats?.weeklyRevenue ?? null;
  const profitHistory = carrier.netProfitHistory ?? carrier.profitHistory ?? [];
  const avgProfit = carrier.standing?.rankScore ?? null;
  const netAssets = carrier.standing?.netAssets ?? null;
  const moves = profile?.recentMoves ?? [];

  const money = (v) => (v == null ? '–' : formatMoney(v));

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, zIndex: 1100, background: 'rgba(0,0,0,0.62)',
        display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '4vh 16px',
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="card"
        style={{
          width: '100%', maxWidth: 880, maxHeight: '92vh', padding: 0,
          display: 'flex', flexDirection: 'column', overflow: 'hidden',
        }}
      >
        {/* ── Sticky header ─────────────────────────────────────────────────── */}
        <div style={{
          display: 'flex', alignItems: 'center', gap: 12, padding: '16px 18px',
          borderBottom: '1px solid var(--border)', flexShrink: 0,
        }}>
          <AirlineLogo id={carrier.logoId} accentColor={carrier.logoColor} bgColor={carrier.logoBg} customSrc={carrier.customLogo} size={44} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontWeight: 800, fontSize: 18 }}>{carrier.name}</span>
              {carrier.dev === true && <DevChip size={11} />}
              {carrier.og === true && <OgChip size={11} />}
              {carrier.sup === true && <SupporterChip size={11} />}
              {isHuman && (
                <span style={{ fontSize: 10, padding: '1px 7px', borderRadius: 99,
                               background: 'var(--accent-dim, var(--surface2))', color: 'var(--accent)', fontWeight: 700 }}>
                  PLAYER
                </span>
              )}
              {currentRank != null && (
                <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)' }}>
                  Rank #{currentRank}
                  {rankDelta != null && rankDelta !== 0 && (
                    <span style={{ color: rankDelta > 0 ? 'var(--green)' : '#f87171', marginLeft: 4 }}>
                      {rankDelta > 0 ? `▲${rankDelta}` : `▼${-rankDelta}`}
                    </span>
                  )}
                </span>
              )}
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <span>Hub {hubs.length ? hubs.map((h, i) => (
                <span key={h}>{i > 0 && ', '}<AirportLink code={h} style={{ color: 'var(--text-muted)' }} /></span>
              )) : '—'}</span>
              {alliance && (
                <span style={{ color: 'var(--accent)', fontWeight: 600 }}>
                  <GlyphLabel size={12} text={`🤝 ${alliance}`} />
                </span>
              )}
            </div>
          </div>
          <button
            onClick={onClose}
            aria-label="Close"
            style={{
              background: 'var(--surface2)', border: '1px solid var(--border)', color: 'var(--text)',
              borderRadius: 8, width: 32, height: 32, cursor: 'pointer', fontSize: 16, lineHeight: 1, flexShrink: 0,
            }}
          >×</button>
        </div>

        {/* ── Scrollable body ───────────────────────────────────────────────── */}
        <div style={{ padding: '16px 18px 22px', overflowY: 'auto' }}>
          {/* Overview tiles */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 8 }}>
            <StatTile label="Market cap" value={money(carrier.marketCap)} />
            <StatTile label="Share price"
              value={carrier.isPublic === false ? 'Private'
                : carrier.sharePrice != null ? `$${carrier.sharePrice.toFixed(2)}` : '–'} />
            <StatTile label="Cash" value={money(carrier.cash)} color={carrier.cash != null && carrier.cash < 0 ? '#f87171' : undefined} />
            <StatTile label="Weekly profit" value={wp == null ? '–' : `${wp >= 0 ? '+' : ''}${formatMoney(wp)}`}
              color={wp == null ? undefined : wp >= 0 ? 'var(--green)' : '#f87171'} />
            {avgProfit != null && (
              <StatTile label="Avg profit (52 wks)" value={`${avgProfit >= 0 ? '+' : ''}${formatMoney(avgProfit)}`}
                sub="what the standings rank on"
                color={avgProfit >= 0 ? 'var(--green)' : '#f87171'} />
            )}
            {netAssets != null && <StatTile label="Net assets" value={money(netAssets)} />}
            <StatTile label="Weekly revenue" value={money(wr)} />
            <StatTile label="Quality" value={`${carrier.baseQualityScore}/100`} color={qualityColor(carrier.baseQualityScore)} />
            <StatTile label="Routes" value={routeEntries.length} sub={contestedEntries.length ? `${contestedEntries.length} vs you` : undefined} />
            <StatTile label="Fleet" value={fleetTotal == null ? '…' : fleetTotal} sub={seatTotal ? `${seatTotal.toLocaleString()} seats` : undefined} />
            {/* Avg fuel paid vs the world's spot (FUEL_OPERATIONS_PLAN.md §5.4).
                The OUTCOME of their hedging, never the contracts. Human rivals
                only — the server projects it; solo AI carriers never hedge. */}
            {carrier.fuelPaid && (
              <StatTile label={`Avg fuel paid (${carrier.fuelPaid.weeks}w)`}
                value={`${carrier.fuelPaid.avgPaid.toFixed(2)}×`}
                sub={Math.abs(carrier.fuelPaid.vsMarket) < 0.005
                  ? 'at market'
                  : `${(Math.abs(carrier.fuelPaid.vsMarket) * 100).toFixed(1)}% ${carrier.fuelPaid.vsMarket < 0 ? 'below' : 'over'} market`}
                color={carrier.fuelPaid.vsMarket < -0.005 ? 'var(--green)' : carrier.fuelPaid.vsMarket > 0.005 ? '#f87171' : undefined} />
            )}
          </div>

          <RivalLiveries carrier={carrier} fleetByType={fleetByType} />

          {/* Trends */}
          <DetailSection title="Financial & rank trends">
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 12 }}>
              <div className="card" style={{ padding: '12px 14px', background: 'var(--surface2)' }}>
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 8 }}>Weekly profit — last {profitHistory.length || 0} wks</div>
                {profitHistory.length >= 2 ? (
                  <ProfitSparkline history={profitHistory} width={220} height={54} />
                ) : (
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', fontStyle: 'italic' }}>Not enough history yet</div>
                )}
              </div>
              <div className="card" style={{ padding: '12px 14px', background: 'var(--surface2)' }}>
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 8 }}>
                  Rank over time {currentRank != null && <span style={{ color: 'var(--text)', fontWeight: 700 }}>· now #{currentRank}</span>}
                </div>
                {ranks.length >= 2 ? (
                  <RankSparkline ranks={ranks} width={220} height={54} />
                ) : (
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', fontStyle: 'italic' }}>
                    {failed ? 'Rank history unavailable' : profile ? 'Not enough history yet' : 'Loading…'}
                  </div>
                )}
              </div>
            </div>
          </DetailSection>

          {/* Fleet breakdown */}
          <DetailSection
            title="Fleet"
            right={fleetTotal != null ? `${fleetTotal} aircraft${seatTotal ? ` · ${seatTotal.toLocaleString()} seats` : ''}` : null}
          >
            {fleetByType == null ? (
              <div style={{ fontSize: 12, color: 'var(--text-muted)', fontStyle: 'italic' }}>
                {failed ? 'Fleet composition unavailable' : 'Loading fleet…'}
              </div>
            ) : fleetTotal === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>No aircraft yet.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {Object.entries(fleetByType).sort((a, b) => b[1] - a[1]).map(([typeId, n]) => {
                  const t = getAircraftType(typeId);
                  return (
                    <div key={typeId} style={{ display: 'grid', gridTemplateColumns: '1fr 46px', alignItems: 'center', gap: 10, fontSize: 12 }}>
                      <div style={{ minWidth: 0 }}>
                        <span style={{ fontWeight: 600 }}>{t?.name ?? typeId}</span>
                        {t?.seats != null && <span style={{ color: 'var(--text-muted)' }}> · {t.seats} seats</span>}
                        <div style={{ marginTop: 3, height: 4, background: 'var(--surface2)', borderRadius: 2, overflow: 'hidden' }}>
                          <div style={{ height: '100%', width: `${(n / maxTypeCount) * 100}%`, background: 'var(--accent)', borderRadius: 2 }} />
                        </div>
                      </div>
                      <div style={{ textAlign: 'right', fontWeight: 700 }}>{n}×</div>
                    </div>
                  );
                })}
              </div>
            )}
          </DetailSection>

          {/* Route network */}
          <DetailSection
            title="Route network"
            right={`${routeEntries.length} route${routeEntries.length === 1 ? '' : 's'}${cargoLaneCount ? ` · ${cargoLaneCount} freight lane${cargoLaneCount === 1 ? '' : 's'}` : ''}${contestedEntries.length ? ` · ${contestedEntries.length} contested` : ''}`}
          >
            {/* Map first: the shape of a network — where they're strong, where
                they cross you — reads off a map in a second and off the table
                below only after some arithmetic. */}
            <div style={{ marginBottom: 12 }}>
              <RivalRouteMap
                routes={carrier.routes}
                cargoRoutes={carrier.cargoRoutes}
                hubs={hubs}
                playerRouteMap={playerRouteMap}
                playerCargoKeys={playerCargoKeys}
                name={carrier.name}
                height={340}
                networkColor={rivalNetworkColor(carrier)}
                hubFin={hubFinMarkup(carrier)}
              />
            </div>
            {routeEntries.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>No routes open yet.</div>
            ) : (
              <div style={{ overflowX: 'auto', border: '1px solid var(--border)', borderRadius: 8 }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                  <thead>
                    <tr style={{ color: 'var(--text-muted)', background: 'var(--surface2)' }}>
                      <th style={{ textAlign: 'left', padding: '7px 12px', fontWeight: 500 }}>Route</th>
                      <th style={{ textAlign: 'right', padding: '7px 12px', fontWeight: 500 }}>Fare</th>
                      <th style={{ textAlign: 'right', padding: '7px 12px', fontWeight: 500 }}>vs ref</th>
                      <th style={{ textAlign: 'right', padding: '7px 12px', fontWeight: 500 }}>Freq</th>
                      <th style={{ textAlign: 'right', padding: '7px 12px', fontWeight: 500 }}>Seats/wk</th>
                      <th style={{ textAlign: 'left', padding: '7px 12px', fontWeight: 500 }}>Aircraft</th>
                    </tr>
                  </thead>
                  <tbody>
                    {routeEntries.map(([key, cfg]) => {
                      const [a, b] = key.split('-');
                      const refP = referencePrice(a, b);
                      const price = cfg.economyFare ?? Math.round(refP * (cfg.priceMultiplier ?? 1));
                      const ratio = refP ? price / refP : 1;
                      // seatsPerWeek is the mixed-fleet-correct Σ seats×freq the
                      // server now sends; older payloads only had a single
                      // aircraft's seat count, so fall back to that.
                      const seatsWk = cfg.seatsPerWeek
                        ?? (cfg.seats != null ? cfg.seats * (cfg.frequency ?? 0) : null);
                      const acTypes = cfg.aircraftTypes ?? (cfg.aircraftType ? [cfg.aircraftType] : []);
                      const isShared = key in playerRouteMap;
                      return (
                        <tr key={key} style={{ borderTop: '1px solid var(--border)', background: isShared ? 'rgba(251,191,36,0.06)' : 'transparent' }}>
                          <td style={{ padding: '7px 12px' }}>
                            <span style={{ fontWeight: 600 }}><AirportLink code={a} />–<AirportLink code={b} /></span>
                      {viaLabel(cfg)}
                            {isShared && (
                              <span style={{ marginLeft: 8, fontSize: 10, color: 'var(--yellow)', fontWeight: 700 }}>
                                <Glyph e="⚔" /> contested
                              </span>
                            )}
                          </td>
                          <td style={{ textAlign: 'right', padding: '7px 12px', fontWeight: 700, color: ratio < 0.95 ? 'var(--green)' : ratio > 1.2 ? '#f87171' : 'var(--text)' }}>${price}</td>
                          <td style={{ textAlign: 'right', padding: '7px 12px', color: 'var(--text-muted)' }}>{Math.round(ratio * 100)}%</td>
                          <td style={{ textAlign: 'right', padding: '7px 12px' }}>{cfg.frequency ?? 0}×</td>
                          <td style={{ textAlign: 'right', padding: '7px 12px', color: 'var(--text-muted)' }}>{seatsWk != null ? seatsWk.toLocaleString() : '–'}</td>
                          <td style={{ padding: '7px 12px', color: 'var(--text-muted)' }}>
                            {acTypes.length === 0
                              ? '—'
                              : acTypes.map(t => getAircraftType(t)?.name ?? t).join(', ')}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </DetailSection>

          {/* Head-to-head on contested routes */}
          {contestedEntries.length > 0 && (
            <DetailSection title="Head-to-head · contested routes" right="you vs them">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {contestedEntries.map(([key, cfg]) => {
                  const [a, b] = key.split('-');
                  const pr = playerRouteMap[key];
                  const { yourFare, theirFare, yourQual, theirQual, yourFreq, theirFreq,
                    yourSeatsWk, theirSeatsWk, verdict: who } = headToHead(state, carrier, key, pr, fleet);
                  const yourLegs = pr.legs ?? [pr];
                  const verdict = who === 'you' ? { t: 'You lead', c: 'var(--green)' }
                    : who === 'them' ? { t: `${carrier.name} leads`, c: '#f87171' }
                    : { t: 'Even', c: 'var(--text-muted)' };
                  return (
                    <div key={key} className="card" style={{ padding: '10px 14px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                        <span style={{ fontWeight: 700, fontSize: 14 }}>
                          <AirportLink code={a} /> → <AirportLink code={b} />
                          {yourLegs.length > 1 && (
                            <span
                              style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-muted)', marginLeft: 8 }}
                              title="Your figures combine every aircraft you fly on this pair"
                            >
                              your {yourLegs.length} aircraft combined
                            </span>
                          )}
                        </span>
                        <span style={{ fontSize: 11, fontWeight: 700, color: verdict.c }}>{verdict.t}</span>
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', fontSize: 10, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', paddingBottom: 4, borderBottom: '1px solid var(--border)' }}>
                        <div style={{ textAlign: 'right', fontWeight: 700, color: '#60a5fa' }}>You</div>
                        <div style={{ minWidth: 78 }} />
                        <div style={{ textAlign: 'left', fontWeight: 700, color: 'var(--text)' }}>{carrier.name}</div>
                      </div>
                      <VsRow label="Fare" you={yourFare} them={theirFare} youWins={yourFare < theirFare ? true : theirFare < yourFare ? false : null} fmt={(v) => `$${v}`} />
                      <VsRow label="Quality" you={yourQual} them={theirQual} youWins={(yourQual == null || theirQual == null) ? null : yourQual > theirQual ? true : theirQual > yourQual ? false : null} />
                      <VsRow label="Flights/wk" you={yourFreq} them={theirFreq} youWins={yourFreq > theirFreq ? true : theirFreq > yourFreq ? false : null} fmt={(v) => `${v}×`} />
                      <VsRow label="Seats/wk" you={yourSeatsWk} them={theirSeatsWk} youWins={(yourSeatsWk == null || theirSeatsWk == null) ? null : yourSeatsWk > theirSeatsWk ? true : theirSeatsWk > yourSeatsWk ? false : null} fmt={(v) => v.toLocaleString()} />
                    </div>
                  );
                })}
              </div>
            </DetailSection>
          )}

          {/* Recent public moves */}
          <DetailSection title="Recent moves">
            {moves.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-muted)', fontStyle: 'italic' }}>
                {failed ? 'Move history unavailable' : profile ? 'No public moves yet' : 'Loading…'}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {moves.map((m, i) => (
                  <div key={i} style={{ fontSize: 12, color: 'var(--text)', display: 'flex', gap: 8 }}>
                    {m.week != null && <span style={{ color: 'var(--text-muted)', fontWeight: 700, minWidth: 34 }}>W{m.week}</span>}
                    <span style={{ color: 'var(--text-muted)' }}>{describeMove(m)}</span>
                  </div>
                ))}
              </div>
            )}
          </DetailSection>
        </div>
      </div>
    </div>
  );
}

// ─── Acquisition modal ────────────────────────────────────────────────────────

function AcquisitionModal({ target, playerCash, onConfirm, onCancel }) {
  const premium         = target.fireSale ? FIRE_SALE_PREMIUM : ACQUISITION_PREMIUM;
  const acquisitionCost = Math.round((target.marketCap ?? 0) * premium);
  const netCost         = acquisitionCost - (target.cash ?? 0);
  const canAfford       = playerCash >= acquisitionCost;
  const routeCount      = Object.keys(target.routes ?? {}).length;
  const tier            = TIER_META[target.tier] ?? { label: target.tier, color: 'var(--text-muted)' };

  // Preview the fleet + gates that transfer with the airline.
  const slotsByAirport = {};
  Object.entries(target.routes ?? {}).forEach(([key, cfg]) => {
    const [a, b] = key.split('-');
    const f = cfg.frequency ?? 7;
    slotsByAirport[a] = (slotsByAirport[a] ?? 0) + f;
    slotsByAirport[b] = (slotsByAirport[b] ?? 0) + f;
  });
  const gatesGained    = Object.values(slotsByAirport)
    .reduce((s, sl) => s + Math.max(1, Math.ceil(sl / SLOTS_PER_GATE)), 0);
  const aircraftGained = (target.fleet ?? []).length;  // the carrier's real fleet

  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 1000,
      background: 'rgba(0,0,0,0.6)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      padding: 16,
    }}>
      <div className="card" style={{ width: '100%', maxWidth: 420, padding: '24px 24px 20px' }}>
        {/* Header */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 20 }}>
          <AirlineLogo id={target.logoId} accentColor={target.logoColor} bgColor={target.logoBg} customSrc={target.customLogo} size={44} />
          <div>
            <div style={{ fontWeight: 800, fontSize: 17 }}>{target.name}</div>
            <span style={{ fontSize: 11, padding: '1px 7px', borderRadius: 99, background: 'var(--surface2)', color: tier.color, fontWeight: 600 }}>
              {tier.label}
            </span>
          </div>
        </div>

        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12 }}>Acquisition Summary</div>

        {/* Deal breakdown */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13, marginBottom: 16 }}>
          <DealRow label="Market cap" value={formatMoney(target.marketCap ?? 0)} />
          <DealRow
            label={target.fireSale
              ? `Fire-sale discount (${Math.round((1 - premium) * 100)}%)`
              : `Acquisition premium (${Math.round((premium - 1) * 100)}%)`}
            value={`${premium >= 1 ? '+' : '−'}${formatMoney(Math.abs(Math.round((target.marketCap ?? 0) * (premium - 1))))}`}
            color={target.fireSale ? 'var(--green)' : 'var(--yellow)'} />
          <DealRow label="Total acquisition cost" value={formatMoney(acquisitionCost)} bold />
          <div style={{ borderTop: '1px solid var(--border)', margin: '4px 0' }} />
          <DealRow label="You receive. Their cash" value={`+${formatMoney(target.cash ?? 0)}`} color="var(--green)" />
          <DealRow label="You receive · routes" value={`+${routeCount}`} color="var(--green)" />
          <DealRow label="You receive · aircraft" value={`+${aircraftGained}`} color="var(--green)" />
          <DealRow label="You receive, gate slots" value={`+${gatesGained}`} color="var(--green)" />
          <div style={{ borderTop: '1px solid var(--border)', margin: '4px 0' }} />
          <DealRow label="Net cash outlay" value={formatMoney(netCost)} bold color={netCost > 0 ? '#f87171' : 'var(--green)'} />
          <DealRow label="Your cash after" value={formatMoney(playerCash - acquisitionCost + (target.cash ?? 0))}
                   color={(playerCash - acquisitionCost + (target.cash ?? 0)) >= 0 ? 'var(--text)' : '#f87171'} />
        </div>

        {/* Routes you'll absorb */}
        {routeCount > 0 && (
          <div style={{ background: 'var(--surface2)', borderRadius: 8, padding: '10px 12px', marginBottom: 16, fontSize: 12 }}>
            <div style={{ fontWeight: 600, marginBottom: 6, color: 'var(--text-muted)' }}>Routes to absorb (fleet & gates come with them)</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {Object.keys(target.routes).slice(0, 12).map(key => {
                const [a, b] = key.split('-');
                return (
                  <span key={key} style={{ background: 'var(--surface)', padding: '2px 7px', borderRadius: 4, fontWeight: 600 }}>
                    {a}–{b}
                  </span>
                );
              })}
              {routeCount > 12 && (
                <span style={{ color: 'var(--text-muted)', padding: '2px 4px' }}>+{routeCount - 12} more</span>
              )}
            </div>
          </div>
        )}

        {!canAfford && (
          <div style={{ color: '#f87171', fontSize: 12, marginBottom: 12, padding: '8px 10px', background: 'rgba(248,113,113,0.1)', borderRadius: 6 }}>
            You need {formatMoney(acquisitionCost - playerCash)} more to complete this acquisition.
          </div>
        )}

        <div style={{ display: 'flex', gap: 8 }}>
          <button
            onClick={onCancel}
            style={{
              flex: 1, padding: '9px 0', borderRadius: 8, fontWeight: 600, fontSize: 13, cursor: 'pointer',
              background: 'var(--surface2)', border: '1px solid var(--border)', color: 'var(--text)',
            }}
          >
            Cancel
          </button>
          <button
            onClick={onConfirm}
            disabled={!canAfford}
            style={{
              flex: 2, padding: '9px 0', borderRadius: 8, fontWeight: 700, fontSize: 13,
              cursor: canAfford ? 'pointer' : 'not-allowed',
              background: canAfford ? 'var(--green)' : 'var(--surface2)',
              border: 'none', color: canAfford ? '#fff' : 'var(--text-muted)',
            }}
          >
            {canAfford ? `Acquire for ${formatMoney(acquisitionCost)}` : 'Insufficient funds'}
          </button>
        </div>
      </div>
    </div>
  );
}

function DealRow({ label, value, bold, color }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
      <span style={{ color: 'var(--text-muted)' }}>{label}</span>
      <span style={{ fontWeight: bold ? 700 : 500, color: color ?? 'var(--text)' }}>{value}</span>
    </div>
  );
}

// ─── Colour helpers ───────────────────────────────────────────────────────────

function qualityColor(score) {
  if (score >= 70) return 'var(--green)';
  if (score >= 45) return 'var(--yellow)';
  return '#f87171';
}

function priceColor(multiplier) {
  if (multiplier < 0.90) return 'var(--green)';
  if (multiplier > 1.25) return '#a78bfa';
  return 'var(--text)';
}
