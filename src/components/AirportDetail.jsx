import { useMemo } from 'react';
import { calendarYear as eraCalendarYear } from '../utils/simulation.js';
import { featureLive, ERA_FEATURE_MESSAGE } from '../data/eraFeatures.js';
import { useGame, slotsUsedAt as slotsUsedAtEngine } from '../store/GameContext.jsx';
import { requestNav } from '../utils/navIntent.js';
import { AIRPORTS, getAirport, gateCapacityOf, gateMonthlyFee, totalGateMonthlyFee, getGateRentV4 } from '../data/airports.js';
import {
  baseCityPairDemand, referencePrice, formatMoney, formatPercent, SLOTS_PER_GATE,
  cargoSlotsUsedAt, routeLegs, routeSegments, currentGameDate,
} from '../utils/simulation.js';
import {
  AIRPORT_GATEWAY_SCORES, HUB_TIERS, pairDemandNow,
} from '../models/demand.js';
import { pairMarketShare } from '../../packages/engine/src/models/pairShare.js';
import { rivalIndexFor, rivalOneStopOffersFor, rivalsOn } from '../../packages/engine/src/models/network.js';
import { requestDepartureBoard } from './Departures.jsx';
import { getAirportRestrictions } from '../data/airportRestrictions.js';
import { gateDenialFor, lockoutWeeksLeft, idleWarningFor, DisabledHint, GateDenialNote } from './GateDenial.jsx';
import { Glyph } from './Icons.jsx';
import FuelBasisChip, { fuelBasisTitle } from './FuelBasisChip.jsx';
import FuelFarmControls from './FuelFarmControls.jsx';
import { stationFuelBasis, stationFuelDriver, fuelStationsOn } from '../../packages/engine/src/data/fuelStations.js';
import { useConfirm } from './ConfirmModal.jsx';
import useIsMobile from '../hooks/useIsMobile.js';
import {
  canBuildLounge, isLoungeOpen, loungeCloseRefund,
  LOUNGE_BUILD_COST, LOUNGE_BUILD_WEEKS, LOUNGE_WEEKLY_OPEX,
  LOUNGE_APPEAL_PER_END, LOUNGE_OWNED_COST_FACTOR,
} from '../data/lounges.js';
import {
  GROUND_STATION_LEVELS, GROUND_STATION_MAX_LEVEL, GROUND_STATION_DISCOUNT,
  GROUND_STATION_RAMP_WEEKS, GROUND_STATION_OTP_BONUS,
  canBuildStation, isStationOpen, stationCloseRefund, stationLevelDef, stationCoverage,
  stationUpgradeCapex, airportDeparturesMap,
} from '../data/groundStation.js';
import { routeStops } from '../../packages/engine/src/utils/simulation.js';
import { absoluteWeek } from '../../packages/engine/src/utils/fuel.js';

import { fmtFt } from '../utils/units.js';
// ─── Helpers ──────────────────────────────────────────────────────────────────

function weekToMonth(week) {
  return Math.min(12, Math.max(1, Math.ceil(week * 12 / 52)));
}

const TIER_COLOR = { budget: 'var(--yellow)', legacy: 'var(--accent)', premium: 'var(--purple)' };

function Stat({ label, value, sub, color }) {
  return (
    <div>
      <div style={{ fontSize: 10, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 3 }}>{label}</div>
      <div style={{ fontWeight: 700, fontSize: 15, color: color ?? 'var(--text)' }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 1 }}>{sub}</div>}
    </div>
  );
}

/**
 * Getting a gate at THIS airport, from the page you are already looking at.
 *
 *   "could you add buying gates to the airport details page? Rn I have to go
 *    through all my routes and the Alliance sharing thing to buy a slot"
 *    (Barca, Discord 2026-09-10)
 *
 * He was right that the detail page was the obvious place and the one place it
 * wasn't: this screen would tell you a gate was free at LHR, what it would cost
 * you, who held the rest and exactly why you were or were not allowed one —
 * and then offer no way to take it. The lease lived on the Airports tab's gate
 * table, so the route out of here was Back → find the row → "+ Gate".
 *
 * The lease itself is the same ADD_GATE the gate table dispatches, guarded by
 * the same gateLeaseDenial the server refuses with, so the two paths cannot
 * disagree about what is allowed.
 *
 * A scarcity world has a second way in that this card does NOT duplicate: gates
 * that only change hands by sealed auction or a player's listing. Re-rendering
 * a bid form here would be a second copy of the Gate Market to keep in sync and
 * a second place for a bid to go astray — so when there is an auction or a
 * listing at this airport, the card says so, with the numbers, and hands over.
 */
function GateLeaseCard({ code, onBack }) {
  const { state, dispatch, remoteApi } = useGame();
  const confirm = useConfirm();
  const airport = getAirport(code);
  const myGates = (state.gates ?? {})[code] ?? 0;
  const denial  = gateDenialFor(state, code);
  const nextFee = gateMonthlyFee(airport, myGates + 1);
  const nowFee  = totalGateMonthlyFee(airport, myGates);

  const market   = state.gateMarket?.airports?.[code] ?? null;
  // The Gate Market section only exists where the server can take a bid — in a
  // solo/classic world there is nothing to hand over to.
  const tradable = !!remoteApi?.placeGateBid;
  const auction  = tradable ? market?.auction ?? null : null;
  const forSale  = tradable ? (market?.listings ?? []).filter(l => !l.yours) : [];
  const weekNow  = state.gateMarket?.week ?? (((state.year ?? 1) - 1) * 52 + (state.week ?? 1));

  const toGateMarket = () => {
    // onBack first: in the Airports tab this component IS the tab, so the
    // section we want to scroll to is not mounted until the detail closes.
    onBack?.();
    requestNav('airports', { focus: 'gate-market' });
  };

  const leaseButton = (
    <button
      className={denial ? 'btn' : 'btn btn-primary'}
      style={{ fontSize: 13, cursor: denial ? 'not-allowed' : 'pointer' }}
      disabled={!!denial}
      title={denial ? undefined : `Lease gate ${myGates + 1} at ${code}`}
      onClick={async () => {
        if (denial) return;
        if (await confirm({
          title: `Lease a gate at ${code}?`,
          body: `${formatMoney(nextFee)}/month, billed weekly (${formatMoney(Math.round(nextFee / 4))} a week) from the next week`
              + `${myGates > 0 ? ` — on top of the ${formatMoney(nowFee)}/mo you already pay here` : ''}.\n\n`
              + `It gives you ${SLOTS_PER_GATE} more departures a week at ${code}. `
              + `There is no up-front cost and you can release it again at any time, `
              + `but an empty gate costs the same as a busy one.`,
          confirmLabel: `Lease for ${formatMoney(nextFee)}/mo`,
        })) {
          dispatch({ type: 'ADD_GATE', airportCode: code });
        }
      }}
    >
      {myGates > 0 ? '+ Lease another gate' : '+ Lease a gate here'} — {formatMoney(nextFee)}/mo
    </button>
  );

  return (
    <div className="card">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <span style={{ fontSize: 16 }}><Glyph e="🛄" size={16} /></span>
        <div style={{ fontWeight: 600 }}>Lease a Gate</div>
      </div>

      <div style={{ fontSize: 13, color: 'var(--text-muted)', lineHeight: 1.5, marginBottom: 12 }}>
        {myGates > 0
          ? <>You hold {myGates} gate{myGates === 1 ? '' : 's'} here for {formatMoney(nowFee)}/mo. Each one is worth {SLOTS_PER_GATE} departures a week{getGateRentV4() ? ', and from the 11th gate here each one is cheaper' : ', and gates get dearer the more of an airport you take'}.</>
          : <>A gate at {code} is what lets you schedule departures here at all — {SLOTS_PER_GATE} a week per gate. No up-front cost; you pay monthly for as long as you hold it, flying or not.</>}
      </div>

      <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', marginBottom: 14 }}>
        <Stat label="Next gate" value={`${formatMoney(nextFee)}/mo`} color="var(--accent)" sub={`+${SLOTS_PER_GATE} departures/wk`} />
        {myGates > 0 && <Stat label="You pay now" value={`${formatMoney(nowFee)}/mo`} sub={`${myGates} gate${myGates === 1 ? '' : 's'}`} />}
      </div>

      <DisabledHint title={denial}>{leaseButton}</DisabledHint>
      {/* A disabled button fires no pointer events, so the reason has to be on
          the page and not in a tooltip. */}
      <GateDenialNote state={state} code={code} reason={denial} />
      {/* Sharing lives on its own sub-tab (Airports ▸ Alliance slot pool), and
          this card — where players look — only offered leasing, so members
          concluded sharing didn't exist (Discord 2026-11-28, "Gate sharing not
          working"). Say where it is, and what a partner's slots do here. */}
      {state.gateScarcityWorld && state.allianceMembership && (() => {
        const grant = state.allianceSlotPool?.[code]?.grant ?? 0;
        return (
          <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5, marginTop: 10 }}>
            {grant > 0
              ? <>Your alliance has {grant} spare slot{grant === 1 ? '' : 's'} a week here you can fly on without a gate of your own. </>
              : <>Alliance partners can share their spare slots here. You can fly on them without a gate of your own once a partner switches sharing on. </>}
            Sharing is switched on per airport, in{' '}
            <button className="btn" style={{ fontSize: 12, padding: '1px 8px' }}
              onClick={() => { onBack?.(); requestNav('airports', { filter: { section: 'pool' } }); }}>
              Airports ▸ Alliance slot pool
            </button>
          </div>
        );
      })()}

      {/* Scarcity worlds: the other two ways a gate changes hands here. */}
      {auction && (
        <div style={{
          marginTop: 14, padding: '10px 12px', borderRadius: 'var(--radius)',
          border: '1px solid rgba(56,201,180,0.4)', background: 'rgba(56,201,180,0.08)',
          fontSize: 12, lineHeight: 1.5, color: 'var(--text-muted)',
        }}>
          <div style={{ fontWeight: 700, color: 'var(--accent)', marginBottom: 4 }}>
            🔨 {auction.lots} gate{auction.lots === 1 ? '' : 's'} up for auction here
          </div>
          Sealed bids from {formatMoney(auction.reserve)}/gate, resolving in{' '}
          {Math.max(0, auction.closesWeek - weekNow)} week{Math.max(0, auction.closesWeek - weekNow) === 1 ? '' : 's'}.
          {auction.yourBid
            ? <> You have bid {formatMoney(auction.yourBid.amount)} × {auction.yourBid.quantity}.</>
            : <> You have not bid.</>}
          <div style={{ marginTop: 8 }}>
            <button className="btn btn-ghost" style={{ padding: '3px 10px', fontSize: 12, color: 'var(--accent)' }}
                    onClick={toGateMarket}>
              {auction.yourBid ? 'Change your bid' : 'Place a bid'} in the Gate Market →
            </button>
          </div>
        </div>
      )}

      {forSale.length > 0 && (
        <div style={{
          marginTop: 10, padding: '10px 12px', borderRadius: 'var(--radius)',
          border: '1px solid var(--border)', background: 'var(--surface2)',
          fontSize: 12, lineHeight: 1.5, color: 'var(--text-muted)',
        }}>
          <div style={{ fontWeight: 700, color: 'var(--text)', marginBottom: 4 }}>
            🤝 {forSale.length} gate{forSale.length === 1 ? '' : 's'} listed for sale here
          </div>
          Asking from {formatMoney(Math.min(...forSale.map(l => l.askPrice)))}, paid once — a bought gate is
          yours outright rather than leased from the airport.
          <div style={{ marginTop: 8 }}>
            <button className="btn btn-ghost" style={{ padding: '3px 10px', fontSize: 12, color: 'var(--accent)' }}
                    onClick={toGateMarket}>
              Buy in the Gate Market →
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Build / manage the ground handling station at ONE airport.
 *
 * Same contract as LoungeCard: every price and every reason comes from
 * canBuildStation, which is what the reducer enforces with. The one number the
 * card works out for itself — this week's handling bill at this airport, for
 * the payback line — is read off the last tick's route results, so it is what
 * the player was actually charged, not a second estimate.
 */
function GroundStationCard({ code }) {
  const { state, dispatch } = useGame();
  const confirm  = useConfirm();
  const stations = state.groundStations ?? {};
  const station  = stations[code];
  const absWeek  = absoluteWeek(state.year, state.week);
  const gatesHeld = state.gates?.[code] ?? 0;
  const departures = airportDeparturesMap(state.routes ?? [], routeStops)[code] ?? 0;
  const discountPct = Math.round(GROUND_STATION_DISCOUNT * 100);
  const otpPts = (GROUND_STATION_OTP_BONUS * 100).toFixed(0);

  // What the contract handling at THIS airport cost last week: half of every
  // touching route's bill (a route boards at both ends) — the pool the discount
  // works on. Zero before the first tick.
  const handlingHere = (state.lastReport?.routeResults ?? []).reduce((sum, rr) => {
    const rt = (state.routes ?? []).find(r => r.id === rr.routeId);
    if (!rt) return sum;
    const stops = routeStops(rt);
    if (!stops.includes(code)) return sum;
    return sum + ((rr.groundHandlingCost ?? 0) + (rr.groundStationSavings ?? 0)) / stops.length;
  }, 0);

  const levels = Object.values(GROUND_STATION_LEVELS);
  const fmtCap = (n) => (Number.isFinite(n) ? `${n}/wk` : 'unlimited');

  const buildLevel = (level) => canBuildStation(code, level, { stations, gates: state.gates ?? {}, cash: state.cash });

  return (
    <div className="card">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <span style={{ fontSize: 16 }}><Glyph e="🛫" size={16} /></span>
        <div style={{ fontWeight: 600 }}>Ground Handling</div>
        {station && (
          <span className="badge" style={isStationOpen(station)
            ? { background: 'rgba(63,185,80,.12)', color: 'var(--green)', border: '1px solid rgba(63,185,80,.35)' }
            : { background: 'rgba(210,153,34,.14)', color: 'var(--yellow)', border: '1px solid rgba(210,153,34,.4)' }}>
            {isStationOpen(station)
              ? `${stationLevelDef(station.level)?.name ?? 'Open'}${station.upgradeTo ? ` · upgrading, ${station.upgradeWeeksLeft}w left` : ''}`
              : `Building ${stationLevelDef(station.level)?.name ?? ''} — ${station.buildWeeksLeft}w left`}
          </span>
        )}
      </div>

      {!station && (
        <>
          <div style={{ fontSize: 13, color: 'var(--text-muted)', lineHeight: 1.5, marginBottom: 12 }}>
            Every passenger you board here pays a handling contractor. A station of your own turns that per-head
            bill into payroll: departures it covers cost <strong>{discountPct}% less</strong> to handle (best-of
            with any hub discount, not on top of it), and your own ramp crews turn your own aircraft first, so
            your on-time rate rises by up to {otpPts} points as more of your network is self-handled.
            It only pays at an airport with real volume — you fly <strong>{departures}</strong> departures a week
            from {code}{handlingHere > 0 ? ` and paid about ${formatMoney(Math.round(handlingHere))} to handle them last week` : ''}.
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 4 }}>
            {levels.map(def => {
              const check = buildLevel(def.level);
              const covered = Math.min(departures, def.weeklyDepartures);
              const saving = handlingHere > 0 && departures > 0
                ? Math.round(handlingHere * (covered / departures) * GROUND_STATION_DISCOUNT) : null;
              return (
                <div key={def.level} style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 6 }}>
                  <div style={{ flex: '1 1 200px' }}>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>{def.name} <span style={{ color: 'var(--text-dim)', fontWeight: 400 }}>· up to {fmtCap(def.weeklyDepartures)}</span></div>
                    <div style={{ fontSize: 11, color: 'var(--text-dim)' }}>{def.blurb}</div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                      {formatMoney(def.capex)} · {def.buildWeeks} weeks · {formatMoney(def.weeklyOpex)}/wk · {def.gatesRequired} gates
                      {saving != null && (
                        <span style={{ color: saving >= def.weeklyOpex ? 'var(--green)' : 'var(--yellow)' }}>
                          {' '}· saves ≈{formatMoney(saving)}/wk at full efficiency
                        </span>
                      )}
                    </div>
                    {!check.ok && <div style={{ fontSize: 11, color: 'var(--yellow)', marginTop: 2 }}>{check.reasons[0]}</div>}
                  </div>
                  <button
                    className={check.ok ? 'btn btn-primary' : 'btn'}
                    style={{ fontSize: 12, cursor: check.ok ? 'pointer' : 'not-allowed' }}
                    disabled={!check.ok}
                    onClick={async () => {
                      if (!check.ok) return;
                      if (await confirm({
                        title: `Build a ${def.name} at ${code}?`,
                        body: `${formatMoney(check.capex)} now, then ${formatMoney(def.weeklyOpex)}/wk once it opens in `
                            + `${def.buildWeeks} weeks. It handles up to ${fmtCap(def.weeklyDepartures)} departures here at `
                            + `${discountPct}% below the contract rate, reaching full efficiency over `
                            + `${GROUND_STATION_RAMP_WEEKS} weeks. It uses ${def.gatesRequired} of your ${gatesHeld} gates' apron.`,
                        confirmLabel: `Build for ${formatMoney(check.capex)}`,
                      })) {
                        dispatch({ type: 'BUILD_GROUND_STATION', code, level: def.level });
                      }
                    }}
                  >
                    Build — {formatMoney(def.capex)}
                  </button>
                </div>
              );
            })}
          </div>
        </>
      )}

      {station && (() => {
        const def = stationLevelDef(station.level);
        const cov = stationCoverage(station, departures, absWeek);
        const open = isStationOpen(station);
        const nextLevel = station.level + 1;
        const upCheck = !station.upgradeTo && nextLevel <= GROUND_STATION_MAX_LEVEL ? buildLevel(nextLevel) : null;
        const savedLastWeek = (state.lastReport?.routeResults ?? []).reduce((sum, rr) => {
          const rt = (state.routes ?? []).find(r => r.id === rr.routeId);
          if (!rt || !routeStops(rt).includes(code)) return sum;
          return sum + (rr.groundStationSavings ?? 0) / routeStops(rt).length;
        }, 0);
        return (
          <>
            <div style={{ fontSize: 13, color: 'var(--text-muted)', lineHeight: 1.5, marginBottom: 12 }}>
              {open
                ? `Your crews handle ${Math.round(cov.share * 100)}% of your ${departures} weekly departures here `
                  + `(capacity ${fmtCap(cov.capacity)}) at ${Math.round(cov.efficiency * 100)}% efficiency`
                  + (cov.share < 1 ? ` — the rest go to the contractor at the full rate.` : `.`)
                  + (departures > 0 && Number.isFinite(cov.capacity) && departures > cov.capacity
                      ? ` You have outgrown this station; upgrading raises the ceiling without taking it offline.` : '')
                : `Under construction. It costs nothing to run and does nothing for you until it opens.`}
            </div>
            <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', marginBottom: 12 }}>
              <Stat label="Running cost" value={open ? `${formatMoney(def?.weeklyOpex ?? 0)}/wk` : '—'} color="var(--red)" />
              <Stat label="Saved last week" value={open && savedLastWeek > 0 ? formatMoney(Math.round(savedLastWeek)) : '—'} color="var(--green)" sub="vs the contract rate" />
              <Stat label="Close refund" value={formatMoney(stationCloseRefund(station))} sub="if you shut it" />
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {upCheck && (
                <button
                  className={upCheck.ok ? 'btn btn-sm' : 'btn btn-sm'}
                  style={{ fontSize: 12, cursor: upCheck.ok ? 'pointer' : 'not-allowed' }}
                  disabled={!upCheck.ok}
                  title={!upCheck.ok ? upCheck.reasons[0] : undefined}
                  onClick={async () => {
                    if (!upCheck.ok) return;
                    const nd = stationLevelDef(nextLevel);
                    if (await confirm({
                      title: `Upgrade ${code} to a ${nd.name}?`,
                      body: `${formatMoney(upCheck.capex)} now. The upgrade builds in place over ${nd.buildWeeks} weeks — `
                          + `your current station keeps working throughout — and then handles up to `
                          + `${fmtCap(nd.weeklyDepartures)} departures for ${formatMoney(nd.weeklyOpex)}/wk. Needs ${nd.gatesRequired} gates.`,
                      confirmLabel: `Upgrade for ${formatMoney(upCheck.capex)}`,
                    })) {
                      dispatch({ type: 'UPGRADE_GROUND_STATION', code, level: nextLevel });
                    }
                  }}
                >
                  Upgrade to {stationLevelDef(nextLevel)?.name} — {formatMoney(stationUpgradeCapex(station.level, nextLevel))}
                </button>
              )}
              <button
                className="btn btn-sm"
                style={{ fontSize: 12, background: 'rgba(248,81,73,0.08)', color: 'var(--red)', border: '1px solid rgba(248,81,73,0.3)' }}
                onClick={async () => {
                  if (await confirm({
                    title: `Close the ${code} station?`,
                    body: `You get ${formatMoney(stationCloseRefund(station))} back for the equipment — far less than you put in.\n\n`
                        + `Handling at ${code} goes back to the contract rate and your on-time rate loses the self-handling lift.`,
                    danger: true,
                    confirmLabel: 'Close station',
                  })) {
                    dispatch({ type: 'CLOSE_GROUND_STATION', code });
                  }
                }}
              >
                Close station
              </button>
            </div>
          </>
        );
      })()}
    </div>
  );
}

/**
 * Build / manage the lounge at ONE airport.
 *
 * The quote and every eligibility reason come from canBuildLounge — the same
 * function the reducer enforces with — so the player is never shown a button
 * that the engine will refuse, and never a price the engine won't charge.
 */
function LoungeCard({ code }) {
  const { state, dispatch } = useGame();
  const confirm = useConfirm();
  const lounges = state.lounges ?? {};
  const lounge  = lounges[code];
  const check   = canBuildLounge(code, { lounges, gates: state.gates ?? {}, cash: state.cash });
  const appealPct = Math.round(LOUNGE_APPEAL_PER_END * 100);
  const savingPct = Math.round((1 - LOUNGE_OWNED_COST_FACTOR) * 100);

  return (
    <div className="card">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <span style={{ fontSize: 16 }}><Glyph e="🛋️" size={16} /></span>
        <div style={{ fontWeight: 600 }}>Lounge</div>
        {lounge && (
          <span className="badge" style={isLoungeOpen(lounge)
            ? { background: 'rgba(63,185,80,.12)', color: 'var(--green)', border: '1px solid rgba(63,185,80,.35)' }
            : { background: 'rgba(210,153,34,.14)', color: 'var(--yellow)', border: '1px solid rgba(210,153,34,.4)' }}>
            {isLoungeOpen(lounge) ? 'Open' : `Fitting out — ${lounge.buildWeeksLeft}w left`}
          </span>
        )}
      </div>

      {!lounge && (
        <>
          <div style={{ fontSize: 13, color: 'var(--text-muted)', lineHeight: 1.5, marginBottom: 12 }}>
            A lounge at {code} makes you materially more attractive to <strong>business travellers</strong> on
            every route touching it (about +{appealPct}% weight in the business market, and again at the other
            end if you have a lounge there too). It also cuts the premium ground bill on those routes by
            roughly {savingPct}%, because you stop paying a contractor per head — which is why lounges pay for
            themselves at a hub with real premium traffic and quietly bleed money at a thin outstation.
            Once it opens you can sell day passes; the price is set on the Ancillaries tab.
          </div>
          <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', marginBottom: 12 }}>
            <Stat label="Build cost"  value={formatMoney(LOUNGE_BUILD_COST)} sub="one-off" />
            <Stat label="Fit-out"     value={`${LOUNGE_BUILD_WEEKS} weeks`} sub="before it opens" />
            <Stat label="Running"     value={`${formatMoney(LOUNGE_WEEKLY_OPEX)}/wk`} sub="staff, F&B, rent" color="var(--red)" />
          </div>
          {(() => {
            const eraLock = !featureLive('lounges', eraCalendarYear(state));
            const reason = eraLock ? ERA_FEATURE_MESSAGE.lounges : (!check.ok ? check.reasons[0] : null);
            return reason && (
              <div style={{ fontSize: 12, color: 'var(--yellow)', marginBottom: 10 }}>
                {eraLock ? '🕰 ' : ''}{reason}
              </div>
            );
          })()}
          <button
            className={check.ok && featureLive('lounges', eraCalendarYear(state)) ? 'btn btn-primary' : 'btn'}
            style={{ fontSize: 13, cursor: check.ok && featureLive('lounges', eraCalendarYear(state)) ? 'pointer' : 'not-allowed' }}
            disabled={!check.ok || !featureLive('lounges', eraCalendarYear(state))}
            onClick={async () => {
              if (!check.ok) return;
              if (await confirm({
                title: `Build a lounge at ${code}?`,
                body: `${formatMoney(check.capex)} now, then ${formatMoney(LOUNGE_WEEKLY_OPEX)}/wk once it opens `
                    + `in ${LOUNGE_BUILD_WEEKS} weeks.\n\n`
                    + `It lifts your standing with business travellers on routes through ${code} and cuts the `
                    + `premium ground bill there. It earns nothing at all until the fit-out finishes.`,
                confirmLabel: `Build for ${formatMoney(check.capex)}`,
              })) {
                dispatch({ type: 'BUILD_LOUNGE', code, airportCode: code });
              }
            }}
          >
            Build lounge — {formatMoney(LOUNGE_BUILD_COST)}
          </button>
        </>
      )}

      {lounge && (
        <>
          <div style={{ fontSize: 13, color: 'var(--text-muted)', lineHeight: 1.5, marginBottom: 12 }}>
            {isLoungeOpen(lounge)
              ? `Open and taking guests. Business travellers rate you higher on every route through ${code}, `
                + `premium ground costs here are down about ${savingPct}%, and you can sell day passes on `
                + `routes touching this airport. Who gets in free is set on the Ancillaries tab.`
              : `Under construction. It costs nothing to run and does nothing for you until it opens.`}
          </div>
          <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', marginBottom: 12 }}>
            <Stat label="Running cost" value={isLoungeOpen(lounge) ? `${formatMoney(LOUNGE_WEEKLY_OPEX)}/wk` : '—'} color="var(--red)" />
            <Stat label="Close refund" value={formatMoney(loungeCloseRefund(lounge))} sub="if you shut it" />
          </div>
          <button
            className="btn"
            style={{ fontSize: 12, background: 'rgba(248,81,73,0.08)', color: 'var(--red)', border: '1px solid rgba(248,81,73,0.3)' }}
            onClick={async () => {
              if (await confirm({
                title: `Close the ${code} lounge?`,
                body: `You get ${formatMoney(loungeCloseRefund(lounge))} back for the fittings and the lease exit — `
                    + `far less than the ${formatMoney(lounge.capex ?? LOUNGE_BUILD_COST)} you put in.\n\n`
                    + `Business travellers on routes through ${code} will notice, and your premium ground `
                    + `costs here go back to the full contract rate.`,
                danger: true,
                confirmLabel: 'Close lounge',
              })) {
                dispatch({ type: 'CLOSE_LOUNGE', code, airportCode: code });
              }
            }}
          >
            Close lounge
          </button>
        </>
      )}
    </div>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

export default function AirportDetail({ code, onBack }) {
  const { state } = useGame();
  // Below ~960px the card grid holds at most two columns, where "the whole row"
  // and "two cards" are the same thing — except on a phone, where there is ONE
  // column and `span 2` invents a second, pushing half the page off-screen.
  const narrow    = useIsMobile(960);
  const airport   = getAirport(code);
  const gates     = state.gates ?? {};
  const hubs      = state.hubs  ?? (state.hub ? { [state.hub]: { tier: 1 } } : {});
  const myGates   = gates[code] ?? 0;
  const hubInfo   = hubs[code];
  const hubTier   = hubInfo ? HUB_TIERS[hubInfo.tier] : null;

  const restrictions = getAirportRestrictions(code); // array, may be empty

  const slotCap  = myGates * SLOTS_PER_GATE;
  // Counted the way the engine's slot guards count it: a rotation calling here
  // uses two movements a cycle, an endpoint one. The old endpoint-only reading
  // showed this page fewer slots in use than the guard that refuses flights.
  const slotsUsed = slotsUsedAtEngine(state.routes, code)
    + cargoSlotsUsedAt(code, state.cargoRoutes);

  const gwScore = AIRPORT_GATEWAY_SCORES[code] ?? 0.20;

  // ── Gate situation (scarcity worlds only) ────────────────────────────────
  // In gate-scarcity worlds the server injects a live per-airport view with
  // capacity, how many gates are taken, and who holds them. Untouched airports
  // have no entry, so we fall back to the derived capacity and (at least) our
  // own holdings.
  const scarcity   = !!state.gateScarcityWorld;
  const gateMkt    = state.gateMarket?.airports?.[code] ?? null;
  const gateCap    = scarcity ? (gateMkt?.capacity ?? gateCapacityOf(airport)) : 0;
  const gateTaken  = gateMkt?.taken ?? myGates;
  const gateAvail  = Math.max(0, gateCap - gateTaken);
  // The ownership caps are silent until they bite. You can sit at exactly 60%
  // of an airport, or be in an alliance that between you holds all of it, and
  // nothing tells you — until an auction bid you placed months earlier is
  // voided at the year tick. State it here, where you'd go to look.
  const capNote = (() => {
    if (!scarcity || !gateMkt) return null;
    const { allianceTaken, maxAlliance, maxYours } = gateMkt;
    if (allianceTaken != null && maxAlliance != null && allianceTaken >= maxAlliance) {
      return {
        over: allianceTaken > maxAlliance,
        text: `Your alliance holds ${allianceTaken} of ${gateCap} gates here — at or over the ${maxAlliance}-gate combined cap. `
          + 'No member can lease, buy or win another gate at this airport until the alliance is back under it.',
      };
    }
    if (maxYours != null && myGates >= maxYours) {
      return {
        over: myGates > maxYours,
        text: `You hold ${myGates} of ${gateCap} gates here — at the ${maxYours}-gate single-airline cap. `
          + 'You cannot lease, buy or win another gate at this airport.',
      };
    }
    return null;
  })();

  const gateHolders = (gateMkt?.holders && gateMkt.holders.length > 0)
    ? gateMkt.holders
    : (myGates > 0 ? [{ name: state.airlineName, count: myGates, yours: true }] : []);

  // My routes at this airport — anything that TOUCHES it, so a rotation stopping
  // here is listed at the airport it stops at rather than only at its endpoints.
  const myRoutes = state.routes.filter(r => routeLegs(r).some(l => l.from === code || l.to === code));
  // NOT the peak `slotsUsed` above: that answers "will another flight fit in the
  // busiest month", which is the guard's question. This is the flights-per-week
  // headline over a list of pairs, and it has to add up to that list.
  // Group deployments into distinct city pairs (multiple aircraft on the same
  // pair = one route), matching how the competitor rows below are counted. A
  // rotation contributes the legs it flies out of THIS airport — MCI–JFK–ORY
  // seen from JFK is two pairs, JFK–MCI and JFK–ORY, which is what it sells.
  const myPairs = Object.values(
    myRoutes.reduce((m, r) => {
      for (const l of routeLegs(r)) {
        if (l.from !== code && l.to !== code) continue;
        const other = l.from === code ? l.to : l.from;
        if (!m[other]) m[other] = { other, frequency: 0 };
        m[other].frequency += (r.weeklyFrequency ?? 0);
      }
      return m;
    }, {})
  );
  const myRouteCount = myPairs.length;
  // The flights-per-week headline over that list, so it adds up to what is
  // underneath it. NOT the peak `slotsUsed` above — that answers the guard's
  // question ("will another flight fit in the busiest month"), and the two
  // differ whenever the network is seasonal.
  const myTotalFreq = myPairs.reduce((s, p) => s + p.frequency, 0);

  // Top 15 city pairs involving this airport, by O&D demand
  const demandDate = currentGameDate(state);
  const topPairs = useMemo(() => {
    return AIRPORTS
      .filter(a => a.code !== code)
      .map(a => ({
        code:   a.code,
        city:   a.city,
        // This week's market, as the Route Planner prices it — not the bare
        // modern-day pool (20× too big in a 1950 era world).
        demand: pairDemandNow(code, a.code, demandDate),
        refP:   referencePrice(code, a.code),
      }))
      .sort((a, b) => b.demand - a.demand)
      .slice(0, 15);
  }, [code, demandDate.month, demandDate.absWeek]);

  const totalAirportDemand = useMemo(
    () => topPairs.reduce((s, p) => s + p.demand, 0),
    [topPairs]
  );

  // Which competitors serve each pair
  const compRouteMap = useMemo(() => {
    const map = {};
    for (const comp of state.competitors ?? []) {
      for (const [key] of Object.entries(comp.routes ?? {})) {
        const [a, b] = key.split('-');
        const other  = a === code ? b : b === code ? a : null;
        if (!other) continue;
        if (!map[other]) map[other] = [];
        map[other].push(comp);
      }
    }
    return map;
  }, [code, state.competitors]);
  // Rival one-stops from this airport (HUB_CONNECTIVITY_PLAN.md Phase 1b):
  // "Rhine Air via FRA" beside the nonstop carriers, per destination.
  const viaNamesFor = useMemo(() => {
    const idx = rivalIndexFor(state);
    const cache = {};
    return (dest) => {
      if (!rivalsOn(idx)) return [];
      if (!cache[dest]) {
        cache[dest] = rivalOneStopOffersFor(idx, { origin: code, destination: dest })
          .map(o => `${o.via.name} via ${o.via.hub}`);
      }
      return cache[dest];
    };
  }, [code, state]);

  // Do I serve each pair?
  // Every market I sell out of this airport — routeSegments, not routeLegs, so
  // a rotation's THROUGH markets count: MCI–JFK–ORY genuinely sells MCI–ORY and
  // the tick prices it, so from MCI that pair reads as served.
  const myRouteSet = useMemo(() => {
    const s = new Set();
    for (const r of myRoutes) {
      for (const seg of routeSegments(r)) {
        if (seg.from === code) s.add(seg.to);
        else if (seg.to === code) s.add(seg.from);
      }
    }
    return s;
  }, [myRoutes, code]);

  // REAL passenger market share per pair, straight from the demand model.
  //
  // This column used to be `myFrequency / (myFrequency + rivalFrequency)` — a
  // count of departures wearing the label "Your Share". A player flying 35× a
  // week against a rival's 31× was told they held 53% of the market while
  // undercutting that rival by 26%, carrying 2.5× the seats, scoring higher on
  // quality and outspending them on advertising: none of those inputs appear
  // anywhere in a ratio of two flight counts. The demand model put the same
  // player at ~68%. Ask the model.
  const pairShares = useMemo(() => {
    const map = {};
    for (const pair of topPairs) {
      if (!myRouteSet.has(pair.code)) continue;   // only pairs you actually fly
      try {
        const { playerShare, contested } = pairMarketShare(state, code, pair.code);
        if (playerShare != null) map[pair.code] = { share: playerShare, contested };
      } catch {
        // A malformed route/fleet entry must never take down the airport page —
        // the cell falls back to "—" when its pair is missing from the map.
      }
    }
    return map;
  }, [topPairs, myRouteSet, state, code]);

  // All airlines present at this airport (for the presence summary)
  const airlinePresence = useMemo(() => {
    const result = [];

    // Player
    if (myRoutes.length > 0) {
      result.push({
        id:        'player',
        name:      state.airlineName,
        tier:      null,
        routes:    myRouteCount,
        frequency: myTotalFreq,
        isPlayer:  true,
      });
    }

    // Competitors
    const compsSeen = new Set();
    for (const [, comps] of Object.entries(compRouteMap)) {
      for (const c of comps) {
        if (!compsSeen.has(c.id)) {
          compsSeen.add(c.id);
          const compRoutes = Object.keys(c.routes ?? {}).filter(key => {
            const [a, b] = key.split('-');
            return a === code || b === code;
          });
          result.push({
            id:        c.id,
            name:      c.name,
            tier:      c.tier,
            routes:    compRoutes.length,
            frequency: compRoutes.reduce((s, key) => s + (c.routes[key]?.frequency ?? 0), 0),
            isPlayer:  false,
          });
        }
      }
    }

    return result.sort((a, b) => b.frequency - a.frequency);
  }, [myRoutes, compRouteMap, state.airlineName, myTotalFreq]);

  // Total weekly frequency across all carriers here → share of DEPARTURES per
  // airline. This is a schedule-presence measure, not a passenger measure — see
  // the note on pairShares below for why the two must not be confused.
  const totalPresenceFreq = useMemo(
    () => airlinePresence.reduce((s, a) => s + a.frequency, 0),
    [airlinePresence]
  );

  // ── Transit flows over this airport (real A→hub→C itineraries) ────────────────
  // The weekly network tick enumerates the actual connecting passengers you carry
  // over each of your hubs and saves the top itineraries onto lastReport. Filter to
  // the airport being viewed → an honest "who's connecting here, from where to
  // where" list. Only populated for YOUR designated hubs, after the first tick.
  const lastReport = state.lastReport;
  const transitFlows = useMemo(() => {
    return (lastReport?.ownMetalOD?.entries ?? [])
      .filter(e => e.hub === code)
      .map(e => {
        const [from, to] = String(e.od ?? '').split('→');
        return { ...e, from, to };
      })
      .filter(e => e.from && e.to)
      .sort((a, b) => b.pax - a.pax);
  }, [lastReport, code]);
  const hubTransit = lastReport?.ownMetalOD?.byHub?.[code] ?? null;
  const partnerTransitPax = useMemo(() => {
    return (lastReport?.partnerODRevenue?.entries ?? [])
      .filter(e => e.hub === code)
      .reduce((s, e) => s + (e.pax ?? 0), 0);
  }, [lastReport, code]);
  const maxTransitPax = transitFlows[0]?.pax ?? 1;

  return (
    <div>
      {/* Back + header */}
      <button className="btn btn-ghost" style={{ fontSize: 13, marginBottom: 14 }} onClick={onBack}>
        ← Back to Airports
      </button>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 10, marginBottom: 16 }}>
        <div>
          <div style={{ fontWeight: 700, fontSize: 26, letterSpacing: -0.5 }}>{code}</div>
          <div style={{ color: 'var(--text-muted)', fontSize: 14, marginTop: 2 }}>
            {airport?.name} · {airport?.city}, {airport?.country}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {hubTier && (
            <span style={{
              background: hubTier.color + '22', color: hubTier.color,
              border: `1px solid ${hubTier.color}55`,
              borderRadius: 4, padding: '5px 12px', fontSize: 12, fontWeight: 700,
            }}>
              {hubTier.name}
            </span>
          )}
          {myGates > 0 && (
            <span style={{ background: 'rgba(56,139,253,0.12)', color: 'var(--accent)', border: '1px solid rgba(56,139,253,0.3)', borderRadius: 4, padding: '5px 12px', fontSize: 12, fontWeight: 600 }}>
              {myGates} {myGates === 1 ? 'gate' : 'gates'}
            </span>
          )}
          {airport?.runwayFt && (
            <span title="Longest runway — aircraft that need more runway than this cannot operate here" style={{ background: 'var(--surface2)', color: 'var(--text-secondary)', border: '1px solid var(--border)', borderRadius: 4, padding: '5px 12px', fontSize: 12, fontWeight: 600, cursor: 'help' }}>
              <Glyph e="🛬" /> {fmtFt(airport.runwayFt)} runway
            </span>
          )}
          {/* Station fuel basis, beside gate fee and runway — the player sees it
              BEFORE committing to a hub or a gate (FUEL_OPERATIONS_PLAN.md §7.3). */}
          {fuelStationsOn(state) && (
            <span title={fuelBasisTitle(code, state)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'var(--surface2)', color: 'var(--text-secondary)', border: '1px solid var(--border)', borderRadius: 4, padding: '5px 12px', fontSize: 12, fontWeight: 600, cursor: 'help' }}>
              <FuelBasisChip code={code} /> fuel · {stationFuelDriver(code)?.text}
              {(state.lastReport?.fuelByStation?.[code] ?? 0) > 0 && (
                <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>· your uplift {formatMoney(state.lastReport.fuelByStation[code])}/wk</span>
              )}
            </span>
          )}
          {/* Fuel farm at this station: what you or a rival hold, and the buttons. */}
          {fuelStationsOn(state) && (
            <span style={{ display: 'inline-flex', alignItems: 'center', background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 4, padding: '5px 12px', fontSize: 12 }}>
              <FuelFarmControls code={code} />
            </span>
          )}
          {restrictions.map((r, i) => (
            <span key={i} style={{ background: 'rgba(220,53,69,0.12)', color: 'var(--red)', border: '1px solid rgba(220,53,69,0.35)', borderRadius: 4, padding: '5px 12px', fontSize: 12, fontWeight: 600 }}>
              <Glyph e="🚫" /> {r.shortLabel}
            </span>
          ))}
        </div>
      </div>

      {restrictions.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
          {restrictions.map((r, i) => (
            <div key={i} style={{
              background: 'rgba(220,53,69,0.07)',
              border: '1px solid rgba(220,53,69,0.25)',
              borderRadius: 'var(--radius)',
              padding: '10px 14px',
              fontSize: 13,
              color: 'var(--text-secondary)',
              lineHeight: 1.5,
            }}>
              <strong style={{ color: 'var(--red)' }}>{r.label}:</strong>{' '}
              {r.description}
            </div>
          ))}
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(320px, 100%), 1fr))', gap: 12 }}>

        {/* GATE_SITUATION_CARD — who holds the gates here (scarcity worlds) */}
        {scarcity && (
          <div className="card">
            <div style={{ fontWeight: 600, marginBottom: 12, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span>Gate Availability</span>
              <span style={{ fontSize: 11, fontWeight: 700, color: gateAvail === 0 ? 'var(--red)' : gateTaken >= 0.9 * gateCap ? 'var(--yellow)' : 'var(--green)', background: gateAvail === 0 ? 'rgba(248,81,73,0.12)' : gateTaken >= 0.9 * gateCap ? 'rgba(210,153,34,0.12)' : 'rgba(63,185,80,0.12)', border: '1px solid var(--border)', borderRadius: 4, padding: '2px 8px' }}>
                {gateAvail === 0 ? 'FULL' : `${gateAvail} open`}
              </span>
            </div>
            {/* WHY_YOU_CANNOT_LEASE — the Details panel is where a player goes
                after the "+ Gate" button refuses them, so the refusal has to be
                answered HERE too, in the same words the server uses. */}
            {(() => {
              const denial = gateDenialFor(state, code);
              if (!denial) return null;
              const locked = lockoutWeeksLeft(state, code);
              return (
                <div style={{
                  fontSize: 12, lineHeight: 1.5, marginBottom: 14, padding: '10px 12px',
                  borderRadius: 'var(--radius)',
                  border: '1px solid rgba(248,81,73,0.35)',
                  background: 'rgba(248,81,73,0.08)', color: 'var(--text-muted)',
                }}>
                  <div style={{ color: 'var(--red)', fontWeight: 700, marginBottom: 4 }}>
                    ⛔ You cannot lease a gate at {code} right now
                  </div>
                  <div style={{ color: 'var(--text)' }}>{denial}</div>
                  {locked > 0 && (
                    <div style={{ marginTop: 6, color: 'var(--text-muted)' }}>
                      The lockout lifts on its own — nothing else is required of you, and no
                      other airline (alliance partner or rival) can extend it.
                    </div>
                  )}
                </div>
              );
            })()}
            {idleWarningFor(state, code) && (
              <div style={{
                fontSize: 12, lineHeight: 1.5, marginBottom: 14, padding: '10px 12px',
                borderRadius: 'var(--radius)', border: '1px solid rgba(210,153,34,0.4)',
                background: 'rgba(210,153,34,0.08)', color: 'var(--text-muted)',
              }}>
                <strong style={{ color: 'var(--yellow)' }}>⚠️ Use it or lose it · </strong>
                {idleWarningFor(state, code)}
              </div>
            )}
            <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', marginBottom: 14 }}>
              <Stat label="Total Gates" value={gateCap} sub="airport capacity" />
              <Stat label="Taken" value={gateTaken} color={gateTaken >= 0.9 * gateCap ? 'var(--yellow)' : 'var(--text)'} />
              <Stat label="Available" value={gateAvail} color={gateAvail === 0 ? 'var(--red)' : 'var(--green)'} />
              {myGates > 0 && <Stat label="Yours" value={myGates} color="var(--accent)" />}
            </div>
            {/* Capacity bar */}
            <div style={{ marginBottom: 14 }}>
              <div style={{ height: 8, background: 'var(--surface3)', borderRadius: 4, overflow: 'hidden', display: 'flex' }}>
                {gateCap > 0 && (
                  <div style={{ width: `${Math.min(100, Math.round(myGates / gateCap * 100))}%`, height: '100%', background: 'var(--accent)' }} />
                )}
                {gateCap > 0 && (
                  <div style={{ width: `${Math.min(100, Math.round(Math.max(0, gateTaken - myGates) / gateCap * 100))}%`, height: '100%', background: 'var(--text-dim)', opacity: 0.6 }} />
                )}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 5 }}>
                <span style={{ color: 'var(--accent)' }}>■</span> your gates · <span style={{ color: 'var(--text-dim)' }}>■</span> other airlines · empty = available
              </div>
            </div>
            {capNote && (
              <div style={{
                fontSize: 12, lineHeight: 1.5, marginBottom: 14, padding: '8px 12px',
                borderRadius: 'var(--radius)',
                border: `1px solid ${capNote.over ? 'rgba(248,81,73,0.35)' : 'var(--border)'}`,
                background: capNote.over ? 'rgba(248,81,73,0.08)' : 'var(--surface2)',
                color: 'var(--text-muted)',
              }}>
                <strong style={{ color: capNote.over ? 'var(--red)' : 'var(--text)' }}>Ownership cap · </strong>
                {capNote.text}
              </div>
            )}

            {/* Who holds gates here */}
            {gateHolders.length > 0 ? (
              <div style={{ borderRadius: 'var(--radius)', overflow: 'hidden', border: '1px solid var(--border)' }}>
                <div style={{ display: 'flex', padding: '6px 12px', background: 'var(--surface2)', fontSize: 11, color: 'var(--text-muted)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5 }}>
                  <span style={{ flex: 1 }}>Gate holder</span>
                  <span>Gates</span>
                </div>
                {gateHolders.map((h, i) => {
                  const pct = gateCap > 0 ? Math.round(h.count / gateCap * 100) : 0;
                  return (
                    <div key={h.name + i} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', borderTop: '1px solid var(--border-subtle)', background: h.yours ? 'rgba(56,139,253,0.06)' : 'transparent' }}>
                      <span style={{ flex: 1, fontWeight: h.yours ? 700 : 400, color: h.yours ? 'var(--accent)' : 'var(--text)', fontSize: 13 }}>
                        {h.yours && '▶ '}{h.name}
                      </span>
                      <div style={{ width: 80, height: 5, background: 'var(--surface3)', borderRadius: 3, overflow: 'hidden' }}>
                        <div style={{ width: `${pct}%`, height: '100%', background: h.yours ? 'var(--accent)' : 'var(--text-dim)', opacity: h.yours ? 0.9 : 0.6, borderRadius: 3 }} />
                      </div>
                      <span style={{ minWidth: 28, textAlign: 'right', fontWeight: 600, fontSize: 13 }}>{h.count}</span>
                    </div>
                  );
                })}
                {gateAvail > 0 && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', borderTop: '1px solid var(--border-subtle)' }}>
                    <span style={{ flex: 1, fontSize: 13, color: 'var(--green)', fontWeight: 600 }}>Unclaimed / available</span>
                    <div style={{ width: 80, height: 5, background: 'var(--surface3)', borderRadius: 3, overflow: 'hidden' }}>
                      <div style={{ width: `${gateCap > 0 ? Math.round(gateAvail / gateCap * 100) : 0}%`, height: '100%', background: 'var(--green)', opacity: 0.5, borderRadius: 3 }} />
                    </div>
                    <span style={{ minWidth: 28, textAlign: 'right', fontWeight: 600, fontSize: 13, color: 'var(--green)' }}>{gateAvail}</span>
                  </div>
                )}
              </div>
            ) : (
              <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                No airline holds a gate here yet — all {gateCap} are available.
              </div>
            )}
          </div>
        )}

        <GateLeaseCard code={code} onBack={onBack} />

        <LoungeCard code={code} />
        <GroundStationCard code={code} />

        {/* Your presence */}
        <div className="card">
          <div style={{ fontWeight: 600, marginBottom: 12 }}>Your Presence</div>
          {myGates === 0 ? (
            <div style={{ color: 'var(--text-muted)', fontSize: 13 }}>
              You don't have any gates here yet.
            </div>
          ) : (
            <>
              <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', marginBottom: 14 }}>
                <Stat label="Gates"         value={myGates} />
                <Stat label="Slot Usage"    value={`${slotsUsed} / ${slotCap}`} sub="departures / wk" color={slotsUsed / slotCap > 0.8 ? 'var(--yellow)' : 'var(--text)'} />
                <Stat label="Routes"        value={myRouteCount} />
                <Stat label="Flights/wk"   value={myTotalFreq + '×'} />
              </div>
              {/* Slot utilisation bar */}
              <div style={{ marginBottom: 14 }}>
                <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>Slot utilisation</div>
                <div style={{ height: 6, background: 'var(--surface3)', borderRadius: 3, overflow: 'hidden' }}>
                  <div style={{
                    width: `${Math.min(100, slotsUsed / slotCap * 100)}%`,
                    height: '100%',
                    background: slotsUsed / slotCap > 0.9 ? 'var(--red)' : slotsUsed / slotCap > 0.7 ? 'var(--yellow)' : 'var(--green)',
                    borderRadius: 3,
                  }} />
                </div>
              </div>
              {/* My routes list */}
              {myRoutes.length > 0 && (
                <div style={{ borderRadius: 'var(--radius)', overflow: 'hidden', border: '1px solid var(--border)' }}>
                  {myPairs.map((p, i) => {
                    const otherAp = getAirport(p.other);
                    return (
                      <div key={p.other} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px 12px', borderTop: i > 0 ? '1px solid var(--border-subtle)' : 'none' }}>
                        <div style={{ flex: 1 }}>
                          <span style={{ fontWeight: 700, fontSize: 14 }}>{code} ⇄ {p.other}</span>
                          <span style={{ color: 'var(--text-muted)', fontSize: 12, marginLeft: 8 }}>{otherAp?.city}</span>
                        </div>
                        <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>{p.frequency}× / wk</span>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
          {hubTier && (
            <div style={{ marginTop: 12, padding: '10px 12px', background: 'var(--surface2)', borderRadius: 'var(--radius)', fontSize: 12, borderLeft: `3px solid ${hubTier.color}` }}>
              <span style={{ color: hubTier.color, fontWeight: 700 }}>{hubTier.name}</span>
              <span style={{ color: 'var(--text-muted)', marginLeft: 8 }}>
                {Math.round(hubTier.captureRate * 100)}% connecting capture · +{hubTier.qualityBonus} quality pts on hub routes
              </span>
            </div>
          )}
        </div>

        {/* Gateway / connecting pool */}
        <div className="card">
          <div style={{ fontWeight: 600, marginBottom: 12 }}>Transit & Connectivity</div>
          <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', marginBottom: 14 }}>
            <Stat label="Gateway Score"    value={`${Math.round(gwScore * 100)}%`} sub="of traffic is transit" color={gwScore >= 0.65 ? 'var(--purple)' : gwScore >= 0.45 ? 'var(--accent)' : 'var(--text-muted)'} />
            <Stat label="Transit Pool"     value={Math.round(gwScore * 800).toLocaleString()} sub="gateway feed available, per route" />
            {/* WHAT YOU ACTUALLY CARRIED — the authoritative figure, straight off
                the weekly tick (ownMetalOD.byHub). The two stats to its left are
                a market estimate of the pool; this is the real number, and it
                must be shown whether or not the per-itinerary list survived the
                report's storage trim. */}
            {hubTransit && hubTransit.pax > 0 && (
              <Stat label="Connecting Pax" value={hubTransit.pax.toLocaleString()} sub="you carried over this hub last week" color="var(--green)" />
            )}
          </div>
          <div style={{ height: 6, background: 'var(--surface3)', borderRadius: 3, overflow: 'hidden', marginBottom: 8 }}>
            <div style={{ width: `${Math.round(gwScore * 100)}%`, height: '100%', background: 'var(--purple)', borderRadius: 3 }} />
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-dim)', marginBottom: 12 }}>
            {gwScore >= 0.65 ? 'Major international transit hub, high connecting traffic available' :
             gwScore >= 0.45 ? 'Significant gateway airport, moderate connecting traffic' :
             'Primary O&D airport, connecting traffic limited'}
          </div>
          {hubTier ? (
            <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
              At <span style={{ color: hubTier.color, fontWeight: 600 }}>{hubTier.name}</span> tier, you capture ~
              <span style={{ color: 'var(--green)', fontWeight: 700 }}> {Math.round(gwScore * 800 * hubTier.captureRate)} pax/wk</span> from this pool per route.
            </div>
          ) : myGates > 0 ? (
            <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
              Designate this as a hub (requires 10 gates) to start capturing connecting traffic.
            </div>
          ) : (
            <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
              Buy gates here, then designate as a hub to unlock connecting traffic.
            </div>
          )}
          {transitFlows.length > 0 ? (
            <div style={{ marginTop: 14 }}>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 }}>
                Connecting itineraries over {code}
                {hubTransit && <span style={{ textTransform: 'none', letterSpacing: 0, color: 'var(--text-dim)' }}> — {hubTransit.pax.toLocaleString()} pax · {formatMoney(hubTransit.revenue)}/wk across {hubTransit.markets} {hubTransit.markets === 1 ? 'market' : 'markets'}</span>}
              </div>
              <div style={{ borderRadius: 'var(--radius)', overflow: 'hidden', border: '1px solid var(--border)' }}>
                {transitFlows.slice(0, 12).map((e, i) => {
                  const barPct = Math.round(e.pax / maxTransitPax * 100);
                  const fromAp = getAirport(e.from);
                  const toAp   = getAirport(e.to);
                  return (
                    <div key={`${e.od}-${i}`} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '7px 12px', borderTop: i > 0 ? '1px solid var(--border-subtle)' : 'none' }}>
                      <span style={{ fontWeight: 700, fontSize: 13, minWidth: 108 }} title={`${fromAp?.city ?? e.from} → ${toAp?.city ?? e.to}`}>{e.from} → {e.to}</span>
                      <div style={{ flex: 1, height: 5, background: 'var(--surface3)', borderRadius: 3, overflow: 'hidden', minWidth: 24 }}>
                        <div style={{ width: `${barPct}%`, height: '100%', background: 'var(--purple)', borderRadius: 3, opacity: 0.85 }} />
                      </div>
                      <span style={{ fontSize: 12, fontWeight: 600, minWidth: 62, textAlign: 'right' }}>{e.pax.toLocaleString()} pax</span>
                      <span style={{ fontSize: 12, color: 'var(--text-muted)', minWidth: 54, textAlign: 'right' }}>{formatMoney(e.revenue)}</span>
                    </div>
                  );
                })}
              </div>
              {partnerTransitPax > 0 && (
                <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 6 }}>
                  +{partnerTransitPax.toLocaleString()} pax/wk via partner-fed connections
                </div>
              )}
              <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 6 }}>
                Real connecting passengers you carried over {code} last week, by origin → destination.
              </div>
            </div>
          ) : hubTransit && hubTransit.pax > 0 ? (
            /* Pax carried, itinerary detail not retained. The report keeps only a
               bounded slice of itineraries, so never read an empty list as "no
               connecting traffic" — byHub is the honest number. */
            <div style={{ marginTop: 12, fontSize: 12, color: 'var(--text-dim)' }}>
              {hubTransit.pax.toLocaleString()} pax · {formatMoney(hubTransit.revenue)}/wk connected over {code} last week
              across {hubTransit.markets} {hubTransit.markets === 1 ? 'market' : 'markets'}.
              The per-itinerary breakdown isn't kept for this hub this week.
            </div>
          ) : (
            <div style={{ marginTop: 12, fontSize: 12, color: 'var(--text-dim)' }}>
              {hubTier && hubTransit?.wanted > 0
                ? <>{hubTransit.wanted.toLocaleString()} passengers wanted to connect over {code} last week, but your flights here were full{state.connectionSeatsWorld === true ? ' and no connection was worth more than the local passenger in the seat' : ' of nonstop passengers, who board first'}. More seats or frequency on the busiest routes would carry them.</>
                : hubTier
                ? <>No passengers connected over {code} last week — add spoke routes feeding both into and out of this hub so itineraries can form here.</>
                : <>No connecting itineraries over {code} yet — this fills in each week once {code} is a designated hub with spoke routes feeding through it.</>}
            </div>
          )}
        </div>

        {/* Airlines at this airport */}
        <div className="card">
          <div style={{ fontWeight: 600, marginBottom: 12, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span>Airlines at {code}</span>
            <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--text-muted)' }}>
              {airlinePresence.length} {airlinePresence.length === 1 ? 'carrier' : 'carriers'}
            </span>
            {(() => {
              const me = airlinePresence.find(a => a.isPlayer);
              if (!me || totalPresenceFreq <= 0) return null;
              const pct = me.frequency / totalPresenceFreq * 100;
              return (
                <span
                  title={`Your share of scheduled departures at ${code} — a measure of schedule presence, not of passengers carried. For passenger share on a specific route, see Your Share in Passenger Flows below.`}
                  style={{ marginLeft: 'auto', fontSize: 11, fontWeight: 700, color: 'var(--green)', background: 'rgba(63,185,80,0.12)', border: '1px solid rgba(63,185,80,0.3)', borderRadius: 4, padding: '2px 8px' }}>
                  Your departures {pct >= 10 ? Math.round(pct) : pct.toFixed(1)}%
                </span>
              );
            })()}
          </div>
          {/* The board itself lives under Operations, where it has room for an
              airport picker and a day selector; this opens it on this airport. */}
          {airlinePresence.length > 0 && (
            <div style={{ marginBottom: 10 }}>
              <button className="btn-small" onClick={() => requestDepartureBoard(code)}>
                🛫 Departure board for {code}
              </button>
            </div>
          )}
          {airlinePresence.length === 0 ? (
            <div style={{ color: 'var(--text-muted)', fontSize: 13 }}>No airline data available.</div>
          ) : (
            <div style={{ borderRadius: 'var(--radius)', overflow: 'hidden', border: '1px solid var(--border)' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ background: 'var(--surface2)' }}>
                    {/* "Departure share", NOT market share: this is each carrier's
                        slice of the flights scheduled here, which says nothing
                        about how many passengers they carry. Passenger share is
                        per-route and lives in the Passenger Flows table below. */}
                    {['Airline', 'Type', 'Routes', 'Flights/wk', 'Departure share'].map(h => (
                      <th key={h} style={{ padding: '6px 12px', textAlign: 'left', color: 'var(--text-muted)', fontWeight: 600, whiteSpace: 'nowrap' }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {airlinePresence.map((a, i) => {
                    const share = totalPresenceFreq > 0 ? a.frequency / totalPresenceFreq : 0;
                    const sharePct = share * 100;
                    return (
                    <tr key={a.id} style={{ borderTop: i > 0 ? '1px solid var(--border-subtle)' : 'none', background: a.isPlayer ? 'rgba(63,185,80,0.05)' : 'transparent' }}>
                      <td style={{ padding: '7px 12px', fontWeight: a.isPlayer ? 700 : 400, color: a.isPlayer ? 'var(--green)' : 'var(--text)' }}>
                        {a.isPlayer && '▶ '}{a.name}
                      </td>
                      <td style={{ padding: '7px 12px' }}>
                        {a.tier ? (
                          <span style={{ color: TIER_COLOR[a.tier] ?? 'var(--text-muted)', fontSize: 11, fontWeight: 700, textTransform: 'capitalize' }}>{a.tier}</span>
                        ) : <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>your airline</span>}
                      </td>
                      <td style={{ padding: '7px 12px', color: 'var(--text-muted)' }}>{a.routes}</td>
                      <td style={{ padding: '7px 12px', fontWeight: 600 }}>{a.frequency * 2}×</td>
                      <td style={{ padding: '7px 12px', minWidth: 120 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <div style={{ flex: 1, height: 6, background: 'var(--surface3)', borderRadius: 3, overflow: 'hidden', minWidth: 48 }}>
                            <div style={{
                              width: `${Math.round(sharePct)}%`, height: '100%', borderRadius: 3,
                              background: a.isPlayer ? 'var(--green)' : 'var(--accent)', opacity: a.isPlayer ? 0.9 : 0.5,
                            }} />
                          </div>
                          <span style={{ fontSize: 12, fontWeight: 600, color: a.isPlayer ? 'var(--green)' : 'var(--text-muted)', minWidth: 34, textAlign: 'right' }}>
                            {sharePct >= 10 ? Math.round(sharePct) : sharePct.toFixed(1)}%
                          </span>
                        </div>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Passenger flows — top pairs */}
        <div className="card" style={{ gridColumn: narrow ? '1 / -1' : 'span 2' }}>
          <div style={{ fontWeight: 600, marginBottom: 4 }}>
            Passenger Flows
            <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--text-muted)', marginLeft: 8 }}>
              top destinations by O&D demand
            </span>
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-dim)', marginBottom: 12 }}>
            Total demand across top 15 pairs: {totalAirportDemand.toLocaleString()} pax/wk
          </div>
          <div style={{ overflowX: 'auto', borderRadius: 'var(--radius)', border: '1px solid var(--border)' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ background: 'var(--surface2)' }}>
                  {['Destination', 'O&D Demand', 'Ref Price', 'You', 'Competitors', 'Your Share', 'Demand Bar'].map(h => (
                    <th key={h}
                      title={h === 'Your Share'
                        ? 'Share of passengers on this city pair, from the same demand model the weekly tick runs: fare, quality, frequency, seats, hub feed and advertising all count.'
                        : undefined}
                      style={{ padding: '7px 12px', textAlign: 'left', color: 'var(--text-muted)', fontWeight: 600, whiteSpace: 'nowrap' }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {topPairs.map((pair, i) => {
                  const iServe    = myRouteSet.has(pair.code);
                  const comps     = compRouteMap[pair.code] ?? [];
                  const maxDemand = topPairs[0]?.demand ?? 1;
                  const barPct    = Math.round(pair.demand / maxDemand * 100);
                  const shareInfo = pairShares[pair.code] ?? null;
                  const myShare   = shareInfo ? shareInfo.share * 100 : null;
                  return (
                    <tr key={pair.code} style={{ borderTop: i > 0 ? '1px solid var(--border-subtle)' : 'none' }}>
                      <td style={{ padding: '7px 12px' }}>
                        <span style={{ fontWeight: 700 }}>{pair.code}</span>
                        <span style={{ color: 'var(--text-muted)', fontSize: 12, marginLeft: 6 }}>{pair.city}</span>
                      </td>
                      <td style={{ padding: '7px 12px', fontWeight: 600 }}>{pair.demand.toLocaleString()}</td>
                      <td style={{ padding: '7px 12px', color: 'var(--text-muted)' }}>${pair.refP}</td>
                      <td style={{ padding: '7px 12px' }}>
                        {iServe
                          ? <span style={{ color: 'var(--green)', fontSize: 12, fontWeight: 600 }}><Glyph e="✓" /> Serving</span>
                          : <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>—</span>
                        }
                      </td>
                      <td style={{ padding: '7px 12px' }}>
                        {(() => {
                          const via = viaNamesFor(pair.code);
                          if (comps.length === 0 && via.length === 0) return <span style={{ fontSize: 12, color: 'var(--text-dim)' }}>—</span>;
                          return (
                            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                              {comps.map(c => c.name).join(', ')}
                              {via.length > 0 && (
                                <span style={{ color: 'var(--purple)' }} title="Rivals selling this pair as a one-stop over their hub">
                                  {comps.length > 0 ? ', ' : ''}{via.join(', ')}
                                </span>
                              )}
                            </span>
                          );
                        })()}
                      </td>
                      <td style={{ padding: '7px 12px', minWidth: 110 }}>
                        {myShare === null ? (
                          <span style={{ fontSize: 12, color: 'var(--text-dim)' }}>—</span>
                        ) : (
                          <div
                            title={shareInfo?.contested
                              ? `${myShare.toFixed(1)}% of passengers on ${code}–${pair.code}, split against ${comps.length > 0 ? comps.map(c => c.name).join(', ') : 'your rivals'} on fare, quality, frequency, seats and advertising.`
                              : `You are the only carrier on ${code}–${pair.code} — you carry everyone who flies.`}
                            style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <div style={{ flex: 1, height: 5, background: 'var(--surface3)', borderRadius: 3, overflow: 'hidden', minWidth: 40 }}>
                              <div style={{
                                width: `${Math.round(myShare)}%`, height: '100%', borderRadius: 3,
                                background: iServe ? 'var(--green)' : 'var(--text-dim)', opacity: iServe ? 0.9 : 0.5,
                              }} />
                            </div>
                            <span style={{ fontSize: 12, fontWeight: 600, color: iServe ? 'var(--green)' : 'var(--text-muted)', minWidth: 34, textAlign: 'right' }}>
                              {myShare >= 10 ? Math.round(myShare) : myShare.toFixed(1)}%
                            </span>
                          </div>
                        )}
                      </td>
                      <td style={{ padding: '7px 12px', minWidth: 100 }}>
                        <div style={{ height: 5, background: 'var(--surface3)', borderRadius: 3, overflow: 'hidden' }}>
                          <div style={{
                            width: `${barPct}%`, height: '100%', borderRadius: 3,
                            background: iServe ? 'var(--green)' : 'var(--accent)', opacity: iServe ? 0.9 : 0.4,
                          }} />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
