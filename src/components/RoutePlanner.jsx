import { useState, useMemo, useEffect, useDeferredValue } from 'react';
import { useGame, addRouteBlockReason, slotCapAt, peakSlotsUsedAt, cometWithdrawn } from '../store/GameContext.jsx';
import { AIRPORTS, getAirport } from '../data/airports.js';
import { AIRCRAFT_TYPES, getAircraftType, aircraftOrderable } from '../data/aircraft.js';
import { preorderOpen } from '../data/preorders.js';
import { isOutOfService } from '../data/maintenance.js';
import {
  baseCityPairDemand, referencePrice, distanceKm,
  simulateRoute, formatMoney, formatPercent, currentGameDate,
  defaultConfig, configBodies, configSpaceQualityBonus, defaultClassPrices,
  CLASS_FARE_MULTIPLIERS, CLASS_SPACE_MULTIPLIERS, classSpaceUnits,
  buildEventDemandModel, deployableFleetForRoute, deploymentShortfall, maxWeeklyBlockHoursFor,
  maxFrequency, routeActiveMonths, effectiveRangeKm, forecastRangeMod, committedBlockHoursByMonth,
  calendarYear, stateCateringCapReport, stateCateringKitchenReport,
  newAircraftConfig, typicalSeatsOf,
} from '../utils/simulation.js';
import {
  buildRouteMarket,
  buildCompetitorOffer,
  AIRPORT_GATEWAY_SCORES,
} from '../models/demand.js';
import { routeLaunchCost } from '../data/overhead.js';
import { checkRouteRestrictions, runwayShortfall, standShortfall } from '../data/airportRestrictions.js';
import { normalizeCateringRef } from '../data/cateringPlans.js';
import CateringSelector from './CateringSelector.jsx';
import { makePreset, PRESET_OPTIONS } from '../utils/cabinPresets.js';
import CargoRoutePlanner, { ModeToggle } from './CargoRoutePlanner.jsx';
import TagRoutePlanner from './TagRoutePlanner.jsx';
import InfoTip from './InfoTip.jsx';
import AddGateButton from './AddGateButton.jsx';
import ReserveNotice, { reserveOptionTag } from './ReserveNotice.jsx';
import FinderReturnBar from './FinderReturnBar.jsx';
import { consumeNavFilter, peekNavFilter, requestNav } from '../utils/navIntent.js';
import { navPathFor } from '../navPath.js';
import { useToast } from './ToastSystem.jsx';
import NumberStepper from './NumberStepper.jsx';
import { Glyph, GlyphLabel } from './Icons.jsx';
import FuelBasisChip from './FuelBasisChip.jsx';
import { frequencySliderWidth } from '../utils/frequencySlider.js';
import FareEditor, { CLASS_LABELS, CLASS_COLORS, referenceClassPrices } from './FareEditor.jsx';
import { projectRouteAddition, rivalPairQuality } from '../../packages/engine/src/models/pairShare.js';
import { plannedCliffFares } from '../models/fareCliff.js';
import { tailRoutesOf } from '../utils/tailRoutes.js';
import {
  rankAircraftForRoute, rankAircraftForYear, seasonalProfitByType, gameDateInMonth, ALL_MONTHS,
} from '../models/aircraftRecommender.js';


import { fmtFt, fmtKm } from '../utils/units.js';
// How many ranked aircraft the panel shows before you ask for the rest. Five is
// the shortlist a player actually chooses from; the full list runs to 150+ types
// on a short sector and reads as a catalogue dump.
/** A share-fight offer's airline name. Human rivals (and AI encroachers) enter
 *  the fight as `encroach:<competitorId>`, so a bare id lookup missed them and
 *  printed the raw id (Discord: "encroach:human:cmuhjem…"). */
export function rivalNameOf(competitors, airlineId, offerName = null) {
  const raw = String(airlineId ?? '');
  const id = raw.startsWith('encroach:') ? raw.slice('encroach:'.length) : raw;
  return (competitors ?? []).find(c => c.id === id || c.id === raw)?.name ?? offerName ?? 'Rival airline';
}

const TOP_RECOMMENDATIONS = 5;

/** `rankMonth` value meaning "rank by the average over the months the route flies". */
const RANK_YEAR = 'year';

const MONTH_NAMES = ['', 'January', 'February', 'March', 'April', 'May', 'June',
                     'July', 'August', 'September', 'October', 'November', 'December'];
const MONTH_SHORT = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                     'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const MONTH_ABBR = ['', 'J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];

// [11, 12, 1, 2, 3, 4] → "Nov–Apr"; [1, 2, 6] → "Jan–Feb, Jun". Runs wrap the year.
export function monthRunsLabel(months) {
  const on = new Set(months);
  if (on.size === 0 || on.size === 12) return on.size === 12 ? 'all year' : '';
  // Start each run where the month before it is off, so Nov–Apr stays one run.
  const runs = [];
  for (let m = 1; m <= 12; m++) {
    if (!on.has(m) || on.has(m === 1 ? 12 : m - 1)) continue;
    let end = m;
    while (on.has(end === 12 ? 1 : end + 1)) end = end === 12 ? 1 : end + 1;
    runs.push(end === m ? MONTH_SHORT[m] : `${MONTH_SHORT[m]}–${MONTH_SHORT[end]}`);
  }
  return runs.join(', ');
}
const SEASON_PRESETS = [
  { id: 'year',   label: 'Year-round', months: null },
  { id: 'summer', label: 'Summer (Jun–Sep)', months: [6, 7, 8, 9] },
  { id: 'winter', label: 'Winter (Dec–Mar)', months: [12, 1, 2, 3] },
];

// Lets the player restrict a route to certain months. Year-round = no season field.
// Off-season the route is dormant: no revenue/cost, and its aircraft + slots are
// free for a counter-seasonal route. Resuming each season costs 1/3 of launch.
function SeasonPicker({ value, onChange, currentMonth }) {
  const selected = new Set(value?.months ?? []);
  const isYearRound = !value || selected.size === 0;

  const toggleMonth = (m) => {
    const next = new Set(selected);
    next.has(m) ? next.delete(m) : next.add(m);
    onChange(next.size === 0 ? null : { months: [...next].sort((a, b) => a - b) });
  };
  const applyPreset = (p) => onChange(p.months ? { months: [...p.months] } : null);

  return (
    <div style={{ marginTop: 8 }}>
      <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
        Operating window
        <InfoTip text="Restrict this route to certain months. Off-season it goes dormant, no revenue or cost, and its aircraft and gate slots free up for a counter-seasonal route. Resuming service each season costs 1/3 of the launch cost; gate fees are billed year-round." />
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
        {SEASON_PRESETS.map(p => {
          const active = (p.months === null && isYearRound) ||
            (p.months && !isYearRound && p.months.length === selected.size && p.months.every(m => selected.has(m)));
          return (
            <button key={p.id} type="button" className={`btn ${active ? 'btn-primary' : 'btn-ghost'}`}
              style={{ padding: '3px 10px', fontSize: 11 }} onClick={() => applyPreset(p)}>
              {p.label}
            </button>
          );
        })}
      </div>
      <div style={{ display: 'flex', gap: 3, flexWrap: 'wrap' }}>
        {Array.from({ length: 12 }, (_, i) => i + 1).map(m => {
          const on = !isYearRound && selected.has(m);
          return (
            <button key={m} type="button" onClick={() => toggleMonth(m)} title={`Month ${m}`}
              style={{
                width: 26, height: 26, fontSize: 11, borderRadius: 5, cursor: 'pointer',
                border: m === currentMonth ? '2px solid var(--accent)' : '1px solid var(--border)',
                background: on ? 'var(--accent)' : 'transparent',
                color: on ? '#fff' : 'var(--text-dim, inherit)', fontWeight: on ? 700 : 400,
              }}>
              {MONTH_ABBR[m]}
            </button>
          );
        })}
      </div>
      <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 4 }}>
        {isYearRound ? 'Flies all 12 months.' : `Flies ${selected.size} month${selected.size !== 1 ? 's' : ''} · dormant the rest of the year.`}
      </div>
    </div>
  );
}

// ─── Airport search dropdown ──────────────────────────────────────────────────

// `filters` (destination picker only, once an origin is chosen) adds the two
// filters players asked for so they need not leave the planner to check what is
// already running or what a given aircraft can reach (Dig, Tailwinds Discord,
// 12/8/26; ported from Tailwinds).
//   { from, flown: Set<code>, status, setStatus, typeId, setTypeId, typeOptions: [{id,label}], reachOk(code, typeId) }
function AirportPicker({ label, value, onChange, exclude, filters }) {
  const [query, setQuery] = useState('');
  const [open, setOpen]   = useState(false);

  const fromAirport = filters ? getAirport(filters.from) : null;
  const filterActive = !!filters && (filters.status !== 'all' || !!filters.typeId);

  const filtered = useMemo(() => {
    const q = query.trim().toUpperCase();
    return AIRPORTS
      .filter(a => a.code !== exclude)
      .filter(a =>
        !q ||
        a.code.includes(q) ||
        a.city.toUpperCase().includes(q) ||
        a.name.toUpperCase().includes(q)
      )
      .filter(a => {
        if (!filters) return true;
        const flown = filters.flown.has(a.code);
        if (filters.status === 'flying' && !flown) return false;
        if (filters.status === 'new' && flown) return false;
        if (filters.typeId && !filters.reachOk(a.code, filters.typeId)) return false;
        return true;
      })
      .slice(0, filterActive ? 60 : 12);
  }, [query, exclude, filters, filterActive]);

  const selected = getAirport(value);

  return (
    <div style={{ position: 'relative', flex: 1, minWidth: 200 }}>
      <div className="form-label" style={{ marginBottom: 6 }}>{label}</div>
      <div
        style={{
          display: 'flex', alignItems: 'center', gap: 8,
          background: 'var(--surface2)', border: `1px solid ${open ? 'var(--accent)' : 'var(--border)'}`,
          borderRadius: 'var(--radius)', padding: '8px 12px', cursor: 'pointer',
        }}
        onClick={() => setOpen(v => !v)}
      >
        {selected ? (
          <>
            <span style={{ fontWeight: 700, fontSize: 18, letterSpacing: -0.5 }}>{selected.code}</span>
            <span style={{ color: 'var(--text-muted)', fontSize: 13 }}>{selected.city}</span>
          </>
        ) : (
          <span style={{ color: 'var(--text-dim)', fontSize: 13 }}>Select airport…</span>
        )}
        <span style={{ marginLeft: 'auto', color: 'var(--text-dim)', fontSize: 11 }}>▾</span>
      </div>

      {open && (
        <div style={{
          position: 'absolute', top: 'calc(100% + 4px)', left: 0, right: 0, zIndex: 100,
          background: 'var(--surface2)', border: '1px solid var(--accent)',
          borderRadius: 'var(--radius)', boxShadow: 'var(--shadow)', overflow: 'hidden',
        }}>
          <div style={{ padding: '8px 10px', borderBottom: '1px solid var(--border)' }}>
            <input
              autoFocus
              className="form-input"
              placeholder="Search city or IATA code…"
              value={query}
              onChange={e => setQuery(e.target.value)}
              onClick={e => e.stopPropagation()}
              style={{ width: '100%' }}
            />
            {filters && (
              <div onClick={e => e.stopPropagation()}
                style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginTop: 8 }}>
                {[['all', 'All'], ['new', 'Not flown'], ['flying', `Flying from ${filters.from}`]].map(([id, lbl]) => (
                  <button key={id} type="button"
                    className={`btn ${filters.status === id ? 'btn-primary' : 'btn-ghost'}`}
                    style={{ padding: '3px 9px', fontSize: 11 }}
                    onClick={() => filters.setStatus(id)}>{lbl}</button>
                ))}
                <select className="form-input"
                  value={filters.typeId}
                  onChange={e => filters.setTypeId(e.target.value)}
                  style={{ fontSize: 11, padding: '3px 6px', marginLeft: 'auto', maxWidth: 190 }}
                  title="Show only airports this aircraft can reach from the origin">
                  <option value="">Any aircraft</option>
                  {filters.typeOptions.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
                </select>
              </div>
            )}
          </div>
          <div style={{ maxHeight: 240, overflowY: 'auto' }}>
            {filtered.map(a => (
              <div
                key={a.code}
                onClick={() => { onChange(a.code); setQuery(''); setOpen(false); }}
                style={{
                  padding: '8px 12px', cursor: 'pointer', display: 'flex', gap: 10, alignItems: 'center',
                  background: a.code === value ? 'rgba(56,139,253,0.12)' : 'transparent',
                }}
                onMouseEnter={e => e.currentTarget.style.background = 'var(--surface3)'}
                onMouseLeave={e => e.currentTarget.style.background = a.code === value ? 'rgba(56,139,253,0.12)' : 'transparent'}
              >
                <span style={{ fontWeight: 700, fontSize: 15, width: 36, flexShrink: 0 }}>{a.code}</span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13 }}>{a.city}</div>
                  <div style={{ fontSize: 11, color: 'var(--text-dim)' }}>{a.name}</div>
                </div>
                {filters && filters.flown.has(a.code) && (
                  <span style={{ fontSize: 10, fontWeight: 700, color: 'var(--green, #3fb950)', border: '1px solid currentColor', borderRadius: 4, padding: '1px 5px', flexShrink: 0 }}>FLYING</span>
                )}
                {fromAirport && (
                  <span style={{ fontSize: 11, color: 'var(--text-dim)', flexShrink: 0, minWidth: 58, textAlign: 'right' }}>
                    {Math.round(distanceKm(fromAirport, a)).toLocaleString()} km
                  </span>
                )}
              </div>
            ))}
            {filtered.length === 0 && (
              <div style={{ padding: 16, color: 'var(--text-dim)', fontSize: 13, textAlign: 'center' }}>{filterActive ? 'No airports match these filters' : 'No airports found'}</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Stat tile ────────────────────────────────────────────────────────────────

function Stat({ label, value, sub, color }) {
  return (
    <div style={{ minWidth: 80 }}>
      <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 3, textTransform: 'uppercase', letterSpacing: 0.4 }}>{label}</div>
      <div style={{ fontWeight: 700, fontSize: 15, color: color ?? 'var(--text)' }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 1 }}>{sub}</div>}
    </div>
  );
}

// ─── Tier badge ───────────────────────────────────────────────────────────────

const TIER_STYLE = {
  budget:  { bg: 'rgba(210,153,34,0.15)',  color: 'var(--yellow)' },
  legacy:  { bg: 'rgba(56,139,253,0.15)',  color: 'var(--accent)' },
  premium: { bg: 'rgba(163,113,247,0.15)', color: 'var(--purple)' },
};

function TierBadge({ tier }) {
  const s = TIER_STYLE[tier] ?? TIER_STYLE.legacy;
  return (
    <span style={{
      background: s.bg, color: s.color,
      borderRadius: 4, padding: '2px 7px', fontSize: 11, fontWeight: 600,
      textTransform: 'capitalize',
    }}>
      {tier}
    </span>
  );
}

// ─── Cabin configuration helpers ───────────────────────────────────────────────

const CABIN_KEYS   = ['firstClass', 'businessClass', 'premiumEconomy', 'economy'];
const CABIN_LABELS = { firstClass: 'First', businessClass: 'Business', premiumEconomy: 'Prem. Eco', economy: 'Economy' };
const CABIN_CODE   = { firstClass: 'F', businessClass: 'J', premiumEconomy: 'W', economy: 'Y' };
const CABIN_COLORS = { firstClass: '#bc8cff', businessClass: '#ffb43d', premiumEconomy: '#3ea6ff', economy: '#38d39f' };

const QUALITY_OPTIONS = [
  { value: 'basic',    label: 'Basic' },
  { value: 'standard', label: 'Standard' },
  { value: 'premium',  label: 'Premium' },
  { value: 'luxury',   label: 'Luxury' },
];

/** Short cabin summary like "8F/24J/210Y". */
export function configSummary(cfg) {
  if (!cfg) return '—';
  const parts = CABIN_KEYS.filter(k => (cfg[k] ?? 0) > 0).map(k => `${cfg[k]}${CABIN_CODE[k]}`);
  return parts.length ? parts.join('/') : '—';
}

// makePreset lives in utils/cabinPresets.js; re-exported for existing importers.
export { makePreset };

// ─── Cabin configurator (Route Planner) ─────────────────────────────────────────

// Save the planner's cabin as a named template. Templates are per aircraft
// type and are what the buy and refit dialogs offer, so a cabin worked out
// here can be bought as-is.
function SaveCabinTemplate({ typeId, config, templates }) {
  const { dispatch } = useGame();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  if (!typeId || !config) return null;
  const trimmed = name.trim();
  const clash = trimmed && templates.some(t => t.name.toLowerCase() === trimmed.toLowerCase());
  function save() {
    if (!trimmed) return;
    dispatch({ type: 'SAVE_CABIN_TEMPLATE', name: trimmed, typeId, config: { ...config } });
    setName('');
    setOpen(false);
  }
  if (!open) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
        <button type="button" className="btn btn-ghost" data-save-cabin-template="open"
          style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => setOpen(true)}>
          + Save as template
        </button>
        <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>
          Saved templates appear in the Templates list when you buy or refit this aircraft type.
        </span>
      </div>
    );
  }
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', maxWidth: 420 }}>
        <input autoFocus type="text" placeholder="Template name (e.g. Premium Long-haul)"
          value={name} maxLength={40}
          onChange={e => setName(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') save(); if (e.key === 'Escape') setOpen(false); }}
          style={{ flex: 1, padding: '5px 8px', fontSize: 12, borderRadius: 5, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)' }} />
        <button type="button" className="btn btn-primary" style={{ padding: '4px 12px', fontSize: 12 }} disabled={!trimmed} onClick={save}>Save</button>
        <button type="button" className="btn btn-ghost" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => { setOpen(false); setName(''); }}>Cancel</button>
      </div>
      {clash && (
        <div style={{ fontSize: 10, color: 'var(--yellow)', marginTop: 4 }}>
          A template with this name exists for this type — saving will overwrite it.
        </div>
      )}
    </div>
  );
}

function CabinConfigPanel({ type, config, onChange, source, onSourceChange, fleetOptions }) {
  const { state: gameState } = useGame();
  const templates = (gameState.cabinTemplates ?? []).filter(t => t.typeId === type?.id);
  const maxSeats = type?.seats ?? 0;
  const cfg = config ?? defaultConfig(maxSeats);

  // Floor-space math (mirrors FleetConfig): premium cabins consume >1 unit each.
  // Floor per seat is product-aware (a lie-flat or a 28" pitch changes it), so
  // read it through the engine's helper rather than the bare class multiplier.
  const premiumUnits =
      (cfg.firstClass     ?? 0) * classSpaceUnits(cfg, 'firstClass')
    + (cfg.businessClass  ?? 0) * classSpaceUnits(cfg, 'businessClass')
    + (cfg.premiumEconomy ?? 0) * classSpaceUnits(cfg, 'premiumEconomy');
  const usedUnits  = premiumUnits + (cfg.economy ?? 0) * classSpaceUnits(cfg, 'economy');
  const emptyUnits = Math.max(0, maxSeats - usedUnits);
  const over       = premiumUnits > maxSeats;
  const bodies     = configBodies(cfg);

  // Editing a seat count switches the source to "custom".
  // Most seats `key` can hold given the other cabins — the stepper's max, and
  // the clamp on whatever is typed.
  function seatCap(key) {
    if (key === 'economy') {
      // economy capped by floor units left after premium cabins
      return Math.max(0, Math.floor(maxSeats - premiumUnits));
    }
    const otherPremium = premiumUnits - (cfg[key] ?? 0) * classSpaceUnits(cfg, key);
    return Math.max(0, Math.floor((maxSeats - otherPremium - (cfg.economy ?? 0) * classSpaceUnits(cfg, 'economy') + 1e-9) / classSpaceUnits(cfg, key)));
  }
  function setSeat(key, raw) {
    const next = Math.min(Math.max(0, parseInt(raw, 10) || 0), seatCap(key));
    onChange({ ...cfg, [key]: next });
    if (source !== 'custom') onSourceChange('custom');
  }

  function setQuality(key, value) {
    onChange({ ...cfg, [key]: value });
    if (source !== 'custom') onSourceChange('custom');
  }

  // Revenue index vs all-economy (blended fare multiplier).
  const revenueIndex = maxSeats > 0
    ? CABIN_KEYS.reduce((s, k) => s + ((cfg[k] ?? 0) / maxSeats) * CLASS_FARE_MULTIPLIERS[k], 0)
    : 1;
  const spaceBonus = configSpaceQualityBonus(cfg, type);

  return (
    <div style={{ flexBasis: '100%', background: 'var(--surface2)', borderRadius: 'var(--radius)', padding: '14px 16px' }}>
      <div className="form-label" style={{ marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
        Cabin configuration
        <InfoTip text="Forecasts use this cabin layout, not a default all-economy fit. Start from one of your existing aircraft, pick a preset, or edit seat counts directly. Premium cabins earn more per seat but take more floor space and serve a smaller slice of demand." />
      </div>

      {/* Source selector: fleet aircraft + presets */}
      <select
        className="form-select"
        value={source}
        onChange={e => onSourceChange(e.target.value)}
        style={{ width: '100%', maxWidth: 420, marginBottom: 12 }}
      >
        {fleetOptions.length > 0 && (
          <optgroup label="Your aircraft of this type">
            {fleetOptions.map(a => (
              <option key={a.id} value={a.id}>
                {(a.tailNumber || a.name)} — {configSummary(a.config)}{reserveOptionTag(a) || (a.status === 'idle' ? ' · idle' : '')}
              </option>
            ))}
          </optgroup>
        )}
        {templates.length > 0 && (
          <optgroup label="Your saved templates">
            {templates.map(t => (
              <option key={t.id} value={`tpl:${t.id}`}>{t.name} — {configSummary(t.config)}</option>
            ))}
          </optgroup>
        )}
        <optgroup label="Presets">
          {PRESET_OPTIONS.map(p => (
            <option key={p.id} value={p.id}>{p.label}</option>
          ))}
        </optgroup>
        <option value="custom">Custom (edited below)</option>
      </select>

      <SaveCabinTemplate typeId={type?.id} config={cfg} templates={templates} />

      {/* Seat-count editors */}
      <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginBottom: 10 }}>
        {CABIN_KEYS.map(k => (
          <div key={k} style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <span style={{ width: 10, height: 10, borderRadius: 2, background: CABIN_COLORS[k], flexShrink: 0 }} />
            <div style={{ fontSize: 12 }}>
              <div>{CABIN_LABELS[k]}</div>
              <div style={{ fontSize: 10, color: 'var(--text-dim)' }}>×{CLASS_FARE_MULTIPLIERS[k]} fare</div>
            </div>
            <NumberStepper
              live
              value={cfg[k] ?? 0}
              min={0}
              max={Math.max(cfg[k] ?? 0, seatCap(k))}
              onChange={n => setSeat(k, n)}
              ariaLabel={`${CABIN_LABELS[k]} seats`}
            />
          </div>
        ))}
      </div>

      {/* Floor-usage bar */}
      <div style={{ display: 'flex', height: 6, borderRadius: 3, overflow: 'hidden', marginBottom: 6, background: 'var(--surface3)' }}>
        {CABIN_KEYS.map(k => {
          const units = (cfg[k] ?? 0) * classSpaceUnits(cfg, k);
          return units > 0 && <div key={k} style={{ width: `${(units / maxSeats) * 100}%`, background: CABIN_COLORS[k] }} />;
        })}
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: over ? 'var(--red)' : 'var(--text-muted)', marginBottom: 10 }}>
        <span>
          {over
            ? <GlyphLabel size={11} text={`⚠ Over by ${(usedUnits - maxSeats).toFixed(1)} seat units, reduce a class`} />
            : `${usedUnits.toFixed(1)} / ${maxSeats} seat units${emptyUnits >= 1 ? ` · ${emptyUnits.toFixed(0)} empty` : ''}`}
        </span>
        <span>{bodies} seats · {revenueIndex.toFixed(2)}× rev/seat{spaceBonus > 0 ? ` · +${spaceBonus} comfort` : ''}</span>
      </div>

      {/* Quality selectors */}
      <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
        {[['seatQuality', 'Seat quality']].map(([key, label]) => (
          <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{label}</span>
            <select
              className="form-select"
              value={cfg[key] ?? 'standard'}
              onChange={e => setQuality(key, e.target.value)}
              style={{ width: 120 }}
            >
              {QUALITY_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </div>
        ))}
      </div>
    </div>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

export default function RoutePlanner() {
  const { state, dispatch } = useGame();
  const addToast = useToast();
  const bhCap = maxWeeklyBlockHoursFor(state);

  const [mode, setMode] = useState('passenger');

  const [origin, setOrigin]       = useState('');
  const [dest,   setDest]         = useState('');
  const [selectedTypeId, setSelectedTypeId] = useState('');
  const [frequency, setFrequency] = useState(7);
  const [fares, setFares]         = useState({}); // per-cabin overrides; {} = all reference
  const [cateringLevel, setCateringLevel] = useState(normalizeCateringRef(state.defaultCateringLevel, state.cateringPlans));
  const [season, setSeason] = useState(null); // null = year-round; else { months:[..] }
  // Cabin configuration used for the forecast (defaults to an idle aircraft's real
  // layout when you own one of the selected type, otherwise all-economy).
  const [cabinConfig, setCabinConfig] = useState(null);
  const [configSource, setConfigSource] = useState('economy');
  // Whether the aircraft-recommendation panel is showing its shortlist or the
  // whole reachable catalogue.
  //
  // It lives BELOW configSource on purpose: two suites seed this component's
  // leading useState block by index (planner-class-fares, route-planner-render),
  // so a slot inserted above cabinConfig silently re-points their fixtures at the
  // wrong state. Append new state here, at the end of the block.
  const [showAllRecs, setShowAllRecs] = useState(false);
  // Which month the recommendation panel prices its candidates at. null = follow
  // the calendar; RANK_YEAR = the average across the months the route flies.
  // Appended below showAllRecs for the slot-order reason above.
  const [rankMonth, setRankMonth] = useState(null);
  // Appended for the same slot-order reason: the way back to the finder.
  const [fromFinder, setFromFinder] = useState(false);
  const [justOpened, setJustOpened] = useState(null);

  // A pair handed over by the Route Finder's optional "Plan". Parked rather
  // than passed as a prop, because this component does not exist yet when the
  // button is clicked, and read once on mount so a later manual visit doesn't
  // reload someone's old search. See utils/navIntent.js.
  //
  // A freight pick is only peeked at: we flip to freight mode and leave the
  // intent parked for CargoRoutePlanner, which owns the airports in that mode.
  useEffect(() => {
    const nav = peekNavFilter('planner');
    if (!nav) return;
    if (nav.mode === 'freight') { setMode('freight'); return; }
    consumeNavFilter('planner');
    if (nav.from === 'finder') setFromFinder(true);
    if (nav.origin) setOrigin(nav.origin);
    if (nav.dest) setDest(nav.dest);
    // The type the finder was searching with. The reachability guard below still
    // has the last word — if this plane cannot reach the pair the planner falls
    // back to its own default rather than rendering economics for an impossible
    // route — so an out-of-date intent cannot strand the screen.
    if (nav.typeId) setSelectedTypeId(nav.typeId);
    setFares({});
  }, []);

  // currentGameDate carries absWeek: without it buildRouteMarket applies no
  // demand growth and this card quotes year-one demand in a year-four world.
  const gameDate = currentGameDate(state);

  const originAirport = getAirport(origin);
  const destAirport   = getAirport(dest);
  const ready         = !!(originAirport && destAirport);

  // World-event demand shocks: previews must match what the engine will book
  // this week (a pandemic scare shrinks the pool the planner shows too).
  const eventDemand = useMemo(
    () => buildEventDemandModel(state.activeEvents),
    [state.activeEvents]
  );

  // Core market data
  const routeData = useMemo(() => {
    if (!ready) return null;
    const dist   = Math.round(distanceKm(originAirport, destAirport));
    const refP   = referencePrice(origin, dest);
    const market = buildRouteMarket(origin, dest, gameDate, 1, eventDemand.multFor(origin, dest));
    return { dist, refP, market };
  }, [origin, dest, gameDate.month, ready, eventDemand]);

  // Fares for every cabin: market reference unless the player overrides them in the
  // fare editor. If the pair is ALREADY flown, its live shared fares apply instead
  // (a second aircraft inherits the pair's pricing — first aircraft sets it).
  const plannerPairKey = ready ? [origin, dest].sort().join('-') : null;
  const existingFares  = plannerPairKey ? state.routePricing?.[plannerPairKey] : null;
  const effectiveFares = useMemo(() => {
    if (!ready) return null;
    return { ...referenceClassPrices(origin, dest), ...(existingFares ?? fares) };
  }, [ready, origin, dest, existingFares, fares]);
  const effectivePrice = effectiveFares?.economy ?? routeData?.refP ?? 200;

  // Already operating this pair?
  const alreadyActive = useMemo(() =>
    state.routes.some(r =>
      (r.origin === origin && r.destination === dest) ||
      (r.origin === dest   && r.destination === origin)
    ),
    [state.routes, origin, dest]
  );

  // Regulatory restriction check (depends on route, frequency, AND selected aircraft type)
  const routeRestriction = useMemo(() => {
    if (!routeData) return null;
    const selectedType = getAircraftType(selectedTypeId);
    const category = selectedType?.category ?? null;
    // Total proposed weekly frequency on this pair (existing routes + this assignment),
    // plus route context so DCA's perimeter exemption-slot / 7-per-week caps evaluate.
    const pairKey = [origin, dest].sort().join('-');
    const existingPairFreq = (state.routes ?? [])
      .filter(r => [r.origin, r.destination].sort().join('-') === pairKey)
      .reduce((s, r) => s + r.weeklyFrequency, 0);
    return checkRouteRestrictions(origin, dest, routeData.dist, existingPairFreq + frequency, category,
      { routes: state.routes, excludeKey: pairKey, aircraftType: selectedType });
  }, [origin, dest, routeData, frequency, selectedTypeId, state.routes]);

  // Competitors on this route (use live state.competitors)
  const competitorsOnRoute = useMemo(() => {
    if (!ready || !routeData) return [];
    const routeKey = [origin, dest].sort().join('-');
    return (state.competitors ?? [])
      .filter(c => c.routes?.[routeKey])
      .map(c => {
        const cfg   = c.routes[routeKey];
        const offer = buildCompetitorOffer(c, routeData.market);
        return { competitor: c, cfg, offer, quality: rivalPairQuality(state, c, routeKey) };
      });
  }, [ready, routeData, origin, dest, state.competitors, state.humanRivals]);

  // Range is a property of the AIRFRAME, not of the catalogue entry. Engine and
  // wingtip options (sharklets, scimitars, blended winglets) raise `rangeMod` on
  // the tail you actually bought, and `effectiveRangeKm` is what every other
  // surface — the Route Finder, the Routes tab, the tag planner, and the reducer's
  // own ADD_ROUTE guard — measures a lane against. This screen was the last one
  // still comparing against the stock `type.range`, so a modded jet that the
  // engine would happily let you deploy was hidden from the picker entirely
  // ("route planner does not allow me to use routes that my aircraft can handle
  // if their max range is below the route range BUT the aircraft have
  // modifications such as engine and sharklet that allow them to have more than
  // enough range" — ASAS, 8/19/26).
  //
  // Per type we quote the LONGEST-LEGGED tail owned, since that is the plane the
  // route would open on. Types not in the fleet have no mods and no cabin yet, so
  // they quote the catalogue figure.
  const reachByType = useMemo(() => {
    const map = new Map();
    for (const a of state.fleet ?? []) {
      // The same fleet filter deployableFleetForRoute applies. A tail in a heavy
      // check cannot fly this lane, so letting its mods advertise the type would
      // list an aircraft with nothing behind it: the picker offers the type, counts
      // "0 ready", and the Open Route button has no airframe to reach for.
      if (a.status === 'retired' || isOutOfService(a)) continue;
      const t = getAircraftType(a.typeId);
      if (!t) continue;
      // The tail's FULL reach: engine/wingtip rangeMod AND the cabin-payload bonus
      // its own stored layout earns. Both are real on an airframe you own —
      // effectiveRangeKm is exactly what ADD_ROUTE measures the lane against — and
      // the payload bonus is the larger of the two (up to +15% against +4%), so
      // crediting only the mod still hid premium-cabin jets the engine accepts.
      const reach = effectiveRangeKm(a, t);
      if (reach > (map.get(a.typeId) ?? 0)) map.set(a.typeId, reach);
    }
    return map;
  }, [state.fleet]);

  // Reach (km) the picker credits a type with on this route.
  const reachKmFor = (t) =>
    t ? (reachByType.get(t.id) ?? effectiveRangeKm({ typeId: t.id }, t)) : 0;

  // Destination-picker filters: route status and aircraft compatibility. The
  // aircraft filter applies the same tests as the type list below: reach,
  // runway at both ends, and a code-F stand for superjumbos.
  const [destStatus, setDestStatus] = useState('all');
  const [destTypeId, setDestTypeId] = useState('');
  const destFilters = useMemo(() => {
    if (!originAirport) return null;
    const flown = new Set();
    for (const r of state.routes ?? []) {
      if (r.origin === origin) flown.add(r.destination);
      else if (r.destination === origin) flown.add(r.origin);
    }
    const owned = [...new Set((state.fleet ?? []).filter(a => a.status !== 'retired').map(a => a.typeId))]
      .map(getAircraftType).filter(t => t && !t.freighter)
      .sort((x, y) => reachKmFor(y) - reachKmFor(x));
    const typeOptions = owned.map(t => ({ id: t.id, label: `${t.name} · ${Math.round(reachKmFor(t)).toLocaleString()} km` }));
    const reachOk = (code, typeId) => {
      const t = getAircraftType(typeId);
      const ap = getAirport(code);
      if (!t || !ap) return false;
      return reachKmFor(t) >= distanceKm(originAirport, ap)
        && !runwayShortfall([origin, code], t) && !standShortfall([origin, code], t);
    };
    return { from: origin, flown, status: destStatus, setStatus: setDestStatus,
      typeId: destTypeId, setTypeId: setDestTypeId, typeOptions, reachOk };
  }, [originAirport, origin, state.routes, state.fleet, reachByType, destStatus, destTypeId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Aircraft types that can fly this route: in range, and with enough runway at
  // both ends — ADD_ROUTE's own first restriction test (runwayShortfall ↔
  // runwayViolation). Offering a type and then printing "offers only N ft"
  // beneath it is the freight planner's bug from Matthijs's report (Discord
  // 2026-10-04); this list had the same hole. `runwayBarred` feeds the empty state.
  const { reachableTypes, runwayBarred } = useMemo(() => {
    if (!routeData) return { reachableTypes: [], runwayBarred: [] };
    // Pre-order types (launch orders and preorders, not flying yet) are listed
    // too, under their own heading: sizing a future order is why they are here.
    const inRange = AIRCRAFT_TYPES.filter(t => (aircraftOrderable(t, calendarYear(state)) || preorderOpen(state, t))
      && !cometWithdrawn(state, t.id) && reachKmFor(t) >= routeData.dist);
    const ok = [], barred = [];
    for (const t of inRange) {
      const short = runwayShortfall([origin, dest], t);
      if (short) barred.push({ type: t, ...short });
      // Superjumbos need a code-F stand at both ends (v4 worlds) — ADD_ROUTE
      // refuses them otherwise, so the picker must not offer them.
      else if (!standShortfall([origin, dest], t)) ok.push(t);
    }
    return { reachableTypes: ok, runwayBarred: barred };
  }, [routeData, reachByType, origin, dest, state.week, state.productionLinesWorld, state.programmeDelays]); // eslint-disable-line react-hooks/exhaustive-deps

  // type id → { kind, firstDeliveryAbs, label } for the types that do not fly yet.
  const preorderById = useMemo(() => {
    const m = new Map();
    for (const t of reachableTypes) {
      if (aircraftOrderable(t, calendarYear(state))) continue;
      const pre = preorderOpen(state, t);
      if (pre) m.set(t.id, pre);
    }
    return m;
  }, [reachableTypes]); // eslint-disable-line react-hooks/exhaustive-deps

  // Hard ceiling on flights/week for this aircraft on this route: one airframe
  // has MAX_WEEKLY_BLOCK_HOURS flying hours a week, so longer sectors fit fewer
  // round trips. The slider is capped here so you can't plan an impossible
  // schedule; the default of 7 is simply one departure per day.
  const freqCap = useMemo(() => {
    const t = getAircraftType(selectedTypeId);
    if (!routeData || !t) return 14;
    // No fixed 14/wk ceiling — the engine has none, so the launch form must not
    // invent one that UPDATE_FREQUENCY then lets you walk past.
    return Math.max(1, maxFrequency(routeData.dist, t, bhCap));
  }, [routeData, selectedTypeId, bhCap]);

  useEffect(() => {
    if (frequency > freqCap) setFrequency(freqCap);
  }, [freqCap, frequency]);

  // Idle aircraft in fleet, by type
  const idleByType = useMemo(() => {
    const map = {};
    state.fleet.filter(a => a.status === 'idle').forEach(a => {
      (map[a.typeId] = map[a.typeId] ?? []).push(a);
    });
    return map;
  }, [state.fleet]);

  // Aircraft that can actually be DEPLOYED to this lane, by type — includes
  // planes already flying another route but with spare block-hours that touch an
  // endpoint (the engine caps one plane at 140h/wk across routes, not one route).
  const deployableByType = useMemo(() => {
    if (!routeData) return {};
    const map = {};
    for (const t of reachableTypes) {
      map[t.id] = deployableFleetForRoute({
        fleet:          state.fleet,
        existingRoutes: state.routes,
        cargoRoutes:    state.cargoRoutes ?? [],
        typeId:         t.id,
        origin, dest,
        distKm:         routeData.dist,
        weeklyFrequency: frequency,
        capHours:       bhCap,
        // The operating window: a tail full May–Oct has the hours for a Nov–Apr
        // route, and ADD_ROUTE agrees. Year-round asks for every month's peak.
        months:         routeActiveMonths({ origin, destination: dest, season }),
      });
    }
    return map;
  }, [state.fleet, state.routes, state.cargoRoutes, reachableTypes, routeData, origin, dest, frequency, season, bhCap]);

  // Types you own, whatever state they're in.
  const ownedTypeIds = useMemo(
    () => new Set((state.fleet ?? []).map(a => a.typeId)),
    [state.fleet]
  );

  // The picker is split rather than filtered. The planner used to preselect the
  // first type in the CATALOGUE that could reach the route, so the forecast a
  // player landed on was almost always for an aircraft they had never leased —
  // it read as the game recommending a plane, over an Open Route button that
  // could not fire. Ownership decides the default; the rest of the catalogue
  // stays visible under its own heading, because sizing a future order against
  // a real market is the other honest reason to be on this screen.
  const typeGroups = useMemo(() => {
    const inFleet = [], catalogue = [], preorder = [];
    for (const t of reachableTypes) (preorderById.has(t.id) ? preorder : ownedTypeIds.has(t.id) ? inFleet : catalogue).push(t);
    return { inFleet, catalogue, preorder };
  }, [reachableTypes, ownedTypeIds, preorderById]);

  // Default: a type with an aircraft free to fly this lane today, then one only
  // a reserve could cover, then any type you own, and only then the catalogue.
  // Freighters never win the default on a passenger route. Ties keep catalogue
  // order, so the pick doesn't jitter as the fleet changes around it.
  const defaultTypeId = useMemo(() => {
    if (!reachableTypes.length) return '';
    const rank = (t) => {
      if (preorderById.has(t.id)) return 5;  // never the default: it cannot fly yet
      if (t.freighter) return 4;
      const pool = (deployableByType[t.id] ?? []).filter(d => d.eligible);
      if (pool.some(d => !d.reserve)) return 0;
      if (pool.length) return 1;
      return ownedTypeIds.has(t.id) ? 2 : 3;
    };
    let best = reachableTypes[0], bestRank = rank(best);
    for (const t of reachableTypes) {
      const r = rank(t);
      if (r < bestRank) { best = t; bestRank = r; }
    }
    return best.id;
  }, [reachableTypes, deployableByType, ownedTypeIds, preorderById]);

  // Seed the selection whenever the route moves out from under the old pick.
  // Derived during render, not in an effect, so the economics below are never
  // drawn for a type this route cannot fly. The guard is what stops it looping:
  // one pass makes the selection valid, and a valid selection is left alone.
  if (reachableTypes.length && !reachableTypes.some(t => t.id === selectedTypeId)) {
    setSelectedTypeId(defaultTypeId);
  }

  // All aircraft you own of the selected type (free idle first, reserves last) —
  // used as config sources and as the plane the Open Route button reaches for.
  const fleetOfType = useMemo(() => {
    const rank = a => (a.reserveBase ? 2 : (a.status === 'idle' ? 0 : 1));
    if (!selectedTypeId) return [];
    return state.fleet
      .filter(a => a.typeId === selectedTypeId)
      .sort((a, b) => rank(a) - rank(b));
  }, [state.fleet, selectedTypeId]);

  // When the selected aircraft type changes, seed the cabin config: prefer the real
  // layout of an idle aircraft you own, else an idle one of any status, else default.
  useEffect(() => {
    const type = getAircraftType(selectedTypeId);
    if (!type) { setCabinConfig(null); return; }
    const seed = fleetOfType.find(a => a.config) ?? null;
    if (seed?.config) {
      setCabinConfig({ ...newAircraftConfig(type), ...seed.config });
      setConfigSource(seed.id);
    } else {
      setCabinConfig(makePreset('economy', type.seats, typicalSeatsOf(type)));
      setConfigSource('economy');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTypeId]);

  // Apply a chosen config source (fleet aircraft id or preset id) to the layout.
  function handleConfigSource(src) {
    setConfigSource(src);
    const type = getAircraftType(selectedTypeId);
    if (!type) return;
    if (src === 'custom') return; // keep current edited layout
    if (src.startsWith('tpl:')) {
      const tpl = (state.cabinTemplates ?? []).find(t => `tpl:${t.id}` === src);
      if (tpl) setCabinConfig({ ...newAircraftConfig(type), ...tpl.config });
      return;
    }
    const fleetMatch = fleetOfType.find(a => a.id === src);
    if (fleetMatch?.config) {
      setCabinConfig({ ...newAircraftConfig(type), ...fleetMatch.config });
    } else {
      setCabinConfig(makePreset(src, type.seats, typicalSeatsOf(type)));
    }
  }

  // The cabin config actually fed into the simulation.
  const effectiveConfig = useMemo(() => {
    const type = getAircraftType(selectedTypeId);
    if (!type) return null;
    return cabinConfig ?? newAircraftConfig(type);
  }, [cabinConfig, selectedTypeId]);


  // Simulate the selected aircraft type
  const simulation = useMemo(() => {
    if (!routeData || !selectedTypeId) return null;
    const type = getAircraftType(selectedTypeId);
    if (!type) return null;

    // Scale the forecast plane's rangeMod so effectiveRangeKm reproduces the reach
    // the picker quoted. It cannot simply copy the tail's rangeMod: the quoted
    // figure includes that tail's cabin-payload bonus, while the forecast runs on
    // whatever layout the player has dialled in here, which may be denser. rangeMod
    // feeds effectiveRangeKm and nothing else — fuel burn rides on the separate
    // fuelMod — so this moves the range guard and no part of the economics.
    const quotedReach = reachKmFor(type);
    // The plane the Open Route button will actually assign (fleetOfType[0]:
    // free idle first). Its age feeds cabin quality, and with a rival on the
    // pair quality moves share — a zero-age synthetic frame previewed ~1% more
    // passengers than the tick booked on the real tail. Its ownership decides
    // the lease line: the tick charges an owned tail nothing and a leased one
    // the rate it signed, not the catalogue rate.
    const tail = fleetOfType[0] ?? null;
    const simAircraft = { id:'p', typeId: selectedTypeId, ageWeeks: tail?.ageWeeks ?? 0,
      rangeMod: forecastRangeMod(type, quotedReach, effectiveConfig ?? undefined),
      config: effectiveConfig ?? undefined };
    const weeklyLease = tail
      ? (tail.ownershipType === 'owned' ? 0 : (tail.weeklyLease ?? type.weeklyLease))
      : type.weeklyLease;
    const leaseNote = !tail ? 'list rate — none in fleet'
      : tail.ownershipType === 'owned' ? `${tail.tailNumber ?? 'your tail'} is owned`
      : `${tail.tailNumber ?? 'your tail'} · signed rate`;
    if (routeData.dist > quotedReach) return null;
    // Every cabin is priced in the fare editor — the forecast charges exactly the
    // fares the player has set (reference fares until overridden), matching what
    // ADD_ROUTE will assign when the route is opened.
    const classPrices = effectiveFares ?? defaultClassPrices(effectivePrice);


    // Projection rather than a bare simulateRoute pair: pools with the tails you
    // already fly on this pair (a bare call hands the newcomer the WHOLE pool),
    // applies the restricted-world load ceiling, and resolves rivals through the
    // same channels the tick uses. See models/pairShare.js.
    const projection = projectRouteAddition(state, {
      origin, destination: dest,
      aircraft: simAircraft,
      weeklyFrequency: frequency,
      ticketPrice: effectivePrice,
      classPrices,
      cateringLevel,
      gameDate,
      eventDemandMult: eventDemand.multFor(origin, dest),
    });
    const result = projection?.mature ?? null;
    if (!result) return null;

    // Week-0 (launch day) so the player sees the maturity ramp. On a pair you
    // already fly this equals `result`: an added tail joins a market that is
    // already mature and does not re-ramp it.
    const resultLaunch = projection.launch;

    // Connecting feed, from the projection — computed the way weeklyTick
    // computes it (own-metal itineraries over your hubs, weekly departures as
    // slots, gate congestion, seat headroom). The bare computeConnectingDemand
    // call that used to sit here quoted ~6% of the tick's figure on a fed hub
    // and a non-zero figure on an aircraft with no seats left to sell.
    const connecting = projection.connecting ?? { totalPax: 0, totalRevenue: 0, origin: null, destination: null };

    const totalRevenue = result.revenue + connecting.totalRevenue;
    // `result.profit` is the projection's landing-fee-netted figure (pairShare
    // subtracts routeLandingFee so it means what the tick means by profit).
    // Rebuilding it here from totalOpCost silently dropped those fees again —
    // $43k/wk on a 7x JFK–DEN, $166k/wk on a 35x shuttle — so this card quoted
    // 13–40% more operating profit than the Route Finder listed and the tick
    // booked for the same route. Landing fees are folded into the Op Cost cell
    // below so Total Revenue − Op Cost − Lease = Net still holds on the card.
    const landingFee   = result.landingFee ?? 0;
    const opCostAllIn  = result.totalOpCost + landingFee;
    const netProfit    = totalRevenue - opCostAllIn - weeklyLease;

    // Market share breakdown, read straight off the projection's own share
    // fight — the one the forecast above is sliced from, which pools with the
    // tails you already fly here and scores quality exactly as the tick does
    // (hub, catering, ancillaries, ground). A second, hand-built offer used to
    // live here; it left out the hub and ancillary bonuses, ignored your other
    // tails on the pair and divided by the unscaled market, so the panel and the
    // forecast beside it could disagree (Discord, 2026-09-21).
    const share = projection.share ?? null;
    const shareDemand = share?.market
      ? (share.market.leisureDemand ?? 0) + (share.market.businessDemand ?? 0) : 0;
    // Divide by whichever is larger, the pool or the passengers the fight
    // actually carried. Fares below reference stimulate demand past the
    // unscaled pool, and dividing by the pool alone then printed rows summing
    // past 100% (Discord: You 90% + a rival 48%).
    const shareBase = Math.max(shareDemand, share?.totalPax ?? 0);
    const shareResults = share
      ? share.results.map((r, i) => ({
          key: `${share.offers[i]?.airlineId ?? 'offer'}-${i}`,
          airlineId: share.offers[i]?.airlineId,
          name: share.offers[i]?.name ?? null,
          via: share.offers[i]?.via ?? null,
          // Position 0 is this pair; later 'player' entries are your services
          // at a sibling airport of a pooled metro lane.
          sibling: i > 0 && share.offers[i]?.airlineId === 'player',
          totalPax: r?.totalPax ?? 0,
          sharePct: shareBase > 0 ? Math.round((r?.totalPax ?? 0) / shareBase * 100) : 0,
        }))
      : null;
    const playerShare = shareResults?.[0]?.airlineId === 'player' ? shareResults[0] : null;
    const viaOffers = share ? share.offers.filter(o => o.via) : [];

    return { result, resultLaunch, type, netProfit, totalRevenue, connecting, shareResults, playerShare, viaOffers,
             landingFee, opCostAllIn, weeklyLease, leaseNote,
             shared: projection.shared, pairRouteCount: projection.pairRouteCount,
             lanePooled: projection.lanePooled, siblingPairs: projection.siblingPairs ?? [],
             rivalCount: projection.rivalCount ?? 0,
             pairPassengers: projection.pairPassengers, lanePassengers: projection.lanePassengers,
             laneDemand: projection.laneDemand };
  }, [routeData, selectedTypeId, frequency, effectiveFares, effectivePrice, cateringLevel, effectiveConfig, competitorsOnRoute, state.hub, state.hubs, state.gates, state.routes, fleetOfType, origin, dest, gameDate, reachByType]);

  // Where the fare cliff starts on THIS route once it opens — the figure the
  // Routes page will warn at. Without it the fare editor fell back to the 1.10x
  // floor (a quality-50 route's cliff), so the new-route form cried "past the
  // cliff" at +10% on a route the edit screen later let sit at +25% (Dunno23,
  // Discord 2026-10-05). Scored on the tail Open Route would assign, pooled with
  // the tails already on the pair, as the tick pools it. {} in classic worlds.
  const plannedCliff = useMemo(() => {
    if (!routeData || !selectedTypeId) return null;
    const tail = fleetOfType[0] ?? null;
    return plannedCliffFares(state, {
      origin, destination: dest, weeklyFrequency: frequency, cateringLevel, hub: state.hub,
    }, {
      ...(tail ?? {}), typeId: selectedTypeId, ageWeeks: tail?.ageWeeks ?? 0,
      config: effectiveConfig ?? tail?.config ?? undefined,
    });
  }, [routeData, selectedTypeId, fleetOfType, effectiveConfig, frequency, cateringLevel, origin, dest, state]);

  // ── "or like aircraft recommendations to route planner too" (ASAS, 9/11/26) ──
  //
  // The picker above sorts by OWNERSHIP and defaults by AVAILABILITY. Neither is
  // economics, and on a thin lane the two part company hard: measured on HEAD
  // against a three-type fleet, the default pick was not the best earner on 380
  // of 400 lanes, by an average of $406K/wk — a 189-seat jet at 30% load losing
  // to a 55-seat one that fills.
  //
  // So the same forecast the card below runs, run once per candidate. It is the
  // engine's projection rather than a bare simulateRoute for the usual reason:
  // on a pair you already fly, a bare call hands every candidate the WHOLE pool
  // and the ranking becomes cabin size with extra steps.
  //
  // Cost is 8–19ms for the whole reachable catalogue on a busy save, so this
  // runs with the card rather than behind a button. Freighters are left out —
  // this is a passenger route, and the planner's own default already refuses
  // them.
  //
  // DEFERRED, not debounced. The ranking prices the whole reachable catalogue —
  // ~75 forecasts — and that was measured at 88ms on a solo-shaped world and
  // 366ms on a full one, which is why a fare box or the frequency slider felt
  // like it was fighting back:
  //
  //   @silv4013  "the route planner and route finder tabs are so laggy its
  //               almost unbearable"                                (9/11/26)
  //   LtFrosty   "performance started taking a hit after the feature that shows
  //               the best plane for each route was added"          (9/12/26)
  //
  // LtFrosty had the cause exactly right. The engine work above cut the rival
  // half of that cost, but ~75 forecasts is still too much to run between a
  // slider step and the next frame, and it is not what the player is looking at
  // while they drag: the CARD is. So the card (and the slider, and the fare
  // boxes) keep the live values and stay interactive, and the ranking re-runs off
  // deferred copies — React renders it with the previous inputs while the new
  // ones are still landing, then catches up once the drag stops.
  //
  // The panel says so while it lags (`recsStale` below). A ranking that quietly
  // disagreed with the card beside it for the same settings would be the very
  // bug this module exists to prevent — deferring is only acceptable because the
  // disagreement is visible, brief, and always resolves to the card.
  const defFrequency     = useDeferredValue(frequency);
  const defPrice         = useDeferredValue(effectivePrice);
  const defFares         = useDeferredValue(effectiveFares);
  const defConfig        = useDeferredValue(effectiveConfig);
  const defSelectedType  = useDeferredValue(selectedTypeId);

  // ── Which season is it ranking? ──────────────────────────────────────────
  //   ASAS  "for the best plane finder for each route, you should make it so we
  //          can customize which season the planner is looking at"  (13/9/26)
  //
  // The pool this ranking fights over is multiplied by the lane's seasonal
  // profile at gameDate.month, so on an Alpine or a beach lane the answer in
  // February and the answer in July are different planes. `rankMonth` lets the
  // player ask about any month; null means "whatever month the world is in".
  //
  // The date is rebuilt from gameDate's FIELDS rather than reused: currentGameDate
  // returns a fresh object every render, and it sat in this memo's dependency
  // list, so the whole catalogue was being re-ranked on every render.
  //
  //   ASAS  "i like the new route planner's plane finder, although an average
  //          per year feature would also be nice"  (15/9/26)
  //
  // `rankYear` ranks by the MEAN over the months the route flies instead. The
  // strip already showed each row's year; this is the strip's answer promoted
  // to the sort key, because on a seasonal lane the plane that wins the peak is
  // not always the plane that earns the most across the twelve.
  const calendarMonth = gameDate.month;
  const rankYear      = rankMonth === RANK_YEAR;
  const rankingMonth  = rankYear ? calendarMonth : (rankMonth ?? calendarMonth);
  const rankingDate = useMemo(
    () => gameDateInMonth(
      { week: gameDate.week, month: calendarMonth, absWeek: gameDate.absWeek },
      rankingMonth,
    ),
    [gameDate.week, gameDate.absWeek, calendarMonth, rankingMonth],
  );
  // A month the route is not scheduled to fly in. The ranking still runs — seeing
  // what a dormant month WOULD pay is half of why you'd look — but it is labelled
  // rather than passed off as this route's economics.
  const rankingOffSeason = !rankYear && (season?.months?.length ?? 0) > 0
    && !season.months.includes(rankingMonth);

  // Everything the ranking needs except the candidate list and the month. Built
  // from the DEFERRED inputs (see above) and shared with the seasonal strip
  // below, so a cell in the strip and the row beside it cannot be computed from
  // different inputs.
  const recSpec = useMemo(() => (routeData ? {
    origin, destination: dest, distKm: routeData.dist,
    weeklyFrequency: defFrequency,
    ticketPrice: defPrice,
    classPrices: defFares ?? defaultClassPrices(defPrice),
    cateringLevel, season,
    eventDemandMult: eventDemand.multFor(origin, dest),
    capHours: bhCap,
    // Mods count here exactly as the picker quotes them.
    reachKmFor,
    // The type on screen is forecast on the cabin the player has dialled in, so
    // its row and the card cannot print different money for the same plane.
    configFor: (t) => (t.id === defSelectedType ? defConfig : null),
    availabilityFor: (id) => {
      const pool = (deployableByType[id] ?? []).filter(d => d.eligible);
      return {
        ready:     pool.filter(d => !d.reserve).length,
        onReserve: pool.filter(d => d.reserve).length,
      };
    },
  } : null), [routeData, deployableByType, defFrequency, defPrice, defFares,
      cateringLevel, season, defSelectedType, defConfig, origin, dest,
      eventDemand, reachByType, bhCap]);

  // The annual ranking is the same pass run once per flying month over the
  // whole candidate list — roughly twelve times the cost. It only runs when the
  // player has asked for the year, so the default view pays nothing for the
  // option.
  const recommendations = useMemo(() => {
    if (!recSpec || reachableTypes.length === 0) return [];
    // Recommendations are planes you can put on the lane; a type that has not
    // flown yet is not one of them.
    const candidates = reachableTypes.filter(t => !t.freighter && !preorderById.has(t.id));
    if (candidates.length === 0) return [];
    if (rankYear) {
      return rankAircraftForYear(state, {
        ...recSpec,
        types: candidates,
        gameDate: rankingDate,
      });
    }
    return rankAircraftForRoute(state, {
      ...recSpec,
      types: candidates,
      gameDate: rankingDate,
    });
  }, [recSpec, reachableTypes, preorderById, state.fleet, state.routes, state.hub, state.hubs, rankingDate, rankYear]);

  // ── The year behind the ranking ──────────────────────────────────────────
  // A month picker on its own answers "best plane in December" and hides the
  // thing that decides the purchase: whether that plane also survives May. One
  // ranking pass per month gives every shortlisted row its whole year.
  //
  // Deliberately capped at the shortlist. A pass costs roughly what the ranking
  // above costs per type, so twelve of them over the full reachable catalogue
  // would be a quarter of a second of blocking work on every keystroke; over
  // five rows it is a few milliseconds.
  const stripTypes = useMemo(
    () => recommendations.slice(0, TOP_RECOMMENDATIONS).map(r => r.type),
    [recommendations]);

  // In the annual mode the ranking pass has already priced every month for
  // every row, so the strip is read straight off it — a second pass would be
  // the same arithmetic done twice, with a second chance to disagree.
  const seasonStrip = useMemo(() => {
    if (!recSpec || stripTypes.length === 0) return null;
    if (rankYear) {
      const byType = new Map();
      for (const r of recommendations.slice(0, TOP_RECOMMENDATIONS)) {
        byType.set(r.typeId, { typeId: r.typeId, type: r.type, byMonth: r.byMonth, best: r.best, worst: r.worst, swing: r.swing });
      }
      return { months: ALL_MONTHS, byType };
    }
    return seasonalProfitByType(state, {
      ...recSpec,
      types: stripTypes,
      gameDate: rankingDate,
    });
  }, [recSpec, stripTypes, recommendations, rankYear, state.fleet, state.routes, state.hub, state.hubs, rankingDate]);

  // One scale across every row, so the strips compare with each other rather
  // than each being drawn to its own private maximum.
  const stripScale = useMemo(() => {
    let max = 0;
    for (const row of seasonStrip?.byType?.values() ?? []) {
      for (const cell of row.byMonth) {
        if (cell.netProfit != null) max = Math.max(max, Math.abs(cell.netProfit));
      }
    }
    return max;
  }, [seasonStrip]);

  // True while the ranking is still showing the previous inputs. Drives the
  // "catching up" note on the panel, so the player is never left comparing a
  // stale row against a live card without being told.
  const recsStale = defFrequency !== frequency
    || defPrice !== effectivePrice
    || defFares !== effectiveFares
    || defConfig !== effectiveConfig
    || defSelectedType !== selectedTypeId;

  // The pick worth interrupting the player for: the best earner they can fly
  // TODAY. A recommendation you would have to lease first is a different
  // conversation, and gets its own line rather than the headline.
  const bestReady = recommendations.find(r => r.ready > 0 && r.projection);
  const bestOverall = recommendations.find(r => r.projection) ?? null;

  // Gate + slot position at each endpoint for the planned frequency, measured the
  // way the engine measures it — slotCapAt() counts an alliance partner's granted
  // slots, so a member launching on borrowed capacity is not told it has no gate.
  const endpointGates = useMemo(() => {
    if (!ready) return null;
    const gates = state.gates ?? {};
    const months = routeActiveMonths({ origin, destination: dest, season });
    // Counted the way the guard counts it — peakSlotsUsedAt charges a rotation
    // two movements at the airport it stops at, so a hub with tag routes through
    // it reads the same here as it does in addRouteBlockReason. Endpoint-only
    // arithmetic here quoted free slots the engine would then refuse.
    const allOps = [...(state.routes ?? []), ...(state.cargoRoutes ?? [])];
    const usedAt = (code) => peakSlotsUsedAt(allOps, code, months);
    return [origin, dest].map(code => {
      const cap  = slotCapAt(state, code);
      const used = usedAt(code);
      // A pooled grant opens an airport you hold no gates at, so presence is
      // "any capacity here at all", not "gates[code] > 0".
      return { code, hasGate: cap > 0, cap, used, slotsOk: used + frequency <= cap };
    });
  }, [ready, origin, dest, frequency, season, state.gates, state.routes, state.cargoRoutes, state.allianceSlotPool]);

  // Ask the engine's own guard whether this exact route would be accepted. null =
  // yes; otherwise a player-facing sentence naming the blocker. In multiplayer the
  // server re-runs the same helper and returns it as a 400, so the two agree.
  const blockReasonFor = (aircraftId) => addRouteBlockReason(state, {
    origin, destination: dest, aircraftId, weeklyFrequency: frequency, season,
  });

  function handleOpenRoute(aircraftId) {
    const reason = blockReasonFor(aircraftId);
    if (reason) {
      addToast({ type: 'warning', title: "Can't open this route", message: reason });
      return;
    }
    dispatch({ type: 'ADD_ROUTE', origin, destination: dest, aircraftId, weeklyFrequency: frequency, ticketPrice: effectivePrice, classPrices: effectiveFares ?? undefined, cateringLevel, season });
    const typeId = state.fleet.find(a => a.id === aircraftId)?.typeId ?? selectedTypeId;
    setJustOpened({ origin, dest, typeId });
  }

  function handleSwap() {
    const o = origin; setOrigin(dest); setDest(o); setFares({});
  }

  const totalDemand = routeData ? routeData.market.leisureDemand + routeData.market.businessDemand : 0;

  // Freight / multi-stop modes render their dedicated planners
  // (hooks above always run first, so this is safe).
  if (mode === 'freight') {
    return <CargoRoutePlanner mode={mode} setMode={setMode} />;
  }
  if (mode === 'tag') {
    return <TagRoutePlanner mode={mode} setMode={setMode} />;
  }

  return (
    <div>

      <ModeToggle mode={mode} setMode={setMode} />

      <FinderReturnBar fromFinder={fromFinder} opened={justOpened} />

      {/* ── Route picker ── */}
      <div className="card" style={{ marginBottom: 12 }}>
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: 12, flexWrap: 'wrap' }}>
          <AirportPicker label="From" value={origin} onChange={c => { setOrigin(c); setFares({}); }} exclude={dest} />
          <button
            className="btn btn-ghost"
            style={{ padding: '8px 10px', marginBottom: 2, fontSize: 18, flexShrink: 0 }}
            onClick={handleSwap}
            disabled={!origin || !dest}
            title="Swap airports"
          >⇄</button>
          <AirportPicker label="To" value={dest} onChange={c => { setDest(c); setFares({}); }} exclude={origin} filters={destFilters} />
        </div>
      </div>

      {!ready && (
        <div className="empty-state" style={{ marginTop: 32 }}>
          <div className="empty-state-icon"><Glyph e="🗺️" /></div>
          <div className="empty-state-text">Select two airports to analyse a route</div>
          <div style={{ marginTop: 8, fontSize: 13, color: 'var(--text-muted)' }}>
            You'll see market demand, competitor activity, and estimated economics.
          </div>
          <button
            className="btn btn-ghost"
            style={{ marginTop: 14, fontSize: 13 }}
            title={navPathFor('finder')}
            onClick={() => requestNav('finder')}
          >
            <Glyph e="🔍" /> Don't know where yet? Browse the Route Finder
          </button>
        </div>
      )}

      {ready && routeData && (
        <>
          {/* ── Market overview ── */}
          <div className="card" style={{ marginBottom: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 14, flexWrap: 'wrap', gap: 8 }}>
              <div>
                <div style={{ fontSize: 18, fontWeight: 700, letterSpacing: -0.3 }}>
                  {origin} <FuelBasisChip code={origin} /> → {dest} <FuelBasisChip code={dest} />
                  {alreadyActive && (
                    <span style={{ marginLeft: 10, fontSize: 12, background: 'rgba(56,139,253,0.15)', color: 'var(--accent)', borderRadius: 4, padding: '2px 8px', fontWeight: 600, verticalAlign: 'middle' }}>
                      <Glyph e="✈" /> Operating
                    </span>
                  )}
                </div>
                <div style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 2 }}>
                  {originAirport.city} → {destAirport.city} · {fmtKm(routeData.dist)}
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap' }}>
              <Stat label="Market Demand" value={totalDemand.toLocaleString()} sub="pax / wk one-way" color="var(--accent)" />
              <Stat label="Leisure"       value={routeData.market.leisureDemand.toLocaleString()} sub="price-sensitive" />
              <Stat label="Business"      value={routeData.market.businessDemand.toLocaleString()} sub="quality-sensitive" />
              <Stat label="Ref Price"     value={`$${routeData.refP}`} sub="economy one-way" />
              <Stat label="Seasonality"   value={`×${routeData.market.seasonalityFactor.toFixed(2)}`} sub={`month ${gameDate.month}`} />
            </div>

            {/* Demand bar */}
            <div style={{ marginTop: 14 }}>
              <div style={{ height: 6, background: 'var(--surface3)', borderRadius: 3, overflow: 'hidden', display: 'flex' }}>
                <div style={{ flex: 85, background: 'var(--accent)', opacity: 0.6 }} />
                <div style={{ flex: 15, background: 'var(--purple)' }} />
              </div>
              <div style={{ display: 'flex', gap: 14, marginTop: 4, fontSize: 11, color: 'var(--text-dim)' }}>
                <span><span style={{ color: 'var(--accent)' }}>■</span> Leisure 85%</span>
                <span><span style={{ color: 'var(--purple)' }}>■</span> Business 15%</span>
              </div>
            </div>
          </div>

          {/* ── Regulatory restriction banner ── */}
          {routeRestriction && (
            <div style={{
              background: 'rgba(220,53,69,0.10)',
              border: '1px solid rgba(220,53,69,0.40)',
              borderRadius: 'var(--radius)',
              padding: '12px 16px',
              marginBottom: 12,
              display: 'flex',
              gap: 12,
              alignItems: 'flex-start',
            }}>
              <span style={{ fontSize: 20, flexShrink: 0 }}><Glyph e="🚫" /></span>
              <div>
                <div style={{ fontWeight: 700, color: 'var(--red)', fontSize: 14, marginBottom: 4 }}>
                  {routeRestriction.restriction.label}
                  <span style={{ marginLeft: 8, fontSize: 11, fontWeight: 400, background: 'rgba(220,53,69,0.15)', borderRadius: 3, padding: '2px 6px' }}>
                    {routeRestriction.restriction.shortLabel}
                  </span>
                </div>
                <div style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                  {routeRestriction.restriction.description}
                </div>
                <div style={{ marginTop: 6, fontSize: 12, color: 'var(--red)', fontWeight: 500 }}>
                  <Glyph e="⛔" /> This route cannot be launched: {routeRestriction.reason.split(': ')[1] ?? routeRestriction.reason}
                </div>
              </div>
            </div>
          )}

          {/* ── Competitors ── */}
          <div className="card" style={{ marginBottom: 12 }}>
            <div style={{ fontWeight: 600, marginBottom: 12, display: 'flex', alignItems: 'center', gap: 10 }}>
              Competitors on this route
              {competitorsOnRoute.length === 0 && (
                <span style={{ fontSize: 12, color: 'var(--green)', fontWeight: 400 }}>— none yet, you'd have the market to yourself</span>
              )}
            </div>

            {competitorsOnRoute.length > 0 && (
              <div style={{ overflowX: 'auto', borderRadius: 'var(--radius)', border: '1px solid var(--border)' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                  <thead>
                    <tr style={{ background: 'var(--surface2)' }}>
                      {['Airline', 'Tier', 'Flights/wk', 'Weekly Seats', 'Est. Price', 'Quality'].map((h, i) => (
                        <th key={i} style={{ padding: '7px 12px', textAlign: 'left', color: 'var(--text-muted)', fontWeight: 600, whiteSpace: 'nowrap' }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {competitorsOnRoute.map(({ competitor: c, cfg, offer, quality }) => {
                      const estPrice = offer?.economyPrice ?? Math.round(routeData.refP * cfg.priceMultiplier);
                      const estSeats = offer?.economySeats ?? (150 * cfg.frequency);
                      const priceDiff = Math.round((estPrice / routeData.refP - 1) * 100);
                      return (
                        <tr key={c.id} style={{ borderTop: '1px solid var(--border-subtle)' }}>
                          <td style={{ padding: '8px 12px', fontWeight: 600 }}>{c.name}</td>
                          <td style={{ padding: '8px 12px' }}><TierBadge tier={c.tier} /></td>
                          <td style={{ padding: '8px 12px' }}>{cfg.frequency}× each way</td>
                          <td style={{ padding: '8px 12px', color: 'var(--text-muted)' }}>{(estSeats * 2).toLocaleString()} / wk</td>
                          <td style={{ padding: '8px 12px' }}>
                            ${estPrice}
                            <span style={{ fontSize: 11, marginLeft: 6, color: priceDiff > 0 ? 'var(--red)' : 'var(--green)' }}>
                              ({priceDiff >= 0 ? '+' : ''}{priceDiff}%)
                            </span>
                          </td>
                          <td style={{ padding: '8px 12px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              <div style={{ width: 60, height: 5, background: 'var(--surface3)', borderRadius: 3, overflow: 'hidden' }}>
                                <div style={{ width: `${quality ?? 0}%`, height: '100%', background: c.tier === 'premium' ? 'var(--purple)' : c.tier === 'budget' ? 'var(--yellow)' : 'var(--accent)' }} />
                              </div>
                              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{quality}/100</span>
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

          {/* ── Your economics ── */}
          <div className="card">
            <div style={{ fontWeight: 600, marginBottom: 14 }}>Your estimated economics</div>

            {reachableTypes.length === 0 ? (
              <div style={{ color: 'var(--text-muted)', fontSize: 13 }}>
                {runwayBarred.length > 0 ? (() => {
                  const minNeed = Math.min(...runwayBarred.map(b => b.needFt));
                  const at = runwayBarred[0];
                  return <>Every aircraft that reaches {origin} → {dest} needs more runway than {at.code}'s {fmtFt(at.haveFt)} —
                    the shortest requirement among them is {fmtFt(minNeed)}.</>;
                })() : (
                  <>Nothing that can reach {origin} → {dest} ({fmtKm(routeData.dist)}) is
                  available — not in your fleet, and not in the catalogue. Range modifications on
                  your own airframes are already counted here.</>
                )}
              </div>
            ) : (
              <>
                {/* Controls row */}
                <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', marginBottom: 20, alignItems: 'flex-end' }}>

                  {/* Aircraft picker */}
                  <div style={{ flex: '1 1 200px', maxWidth: 320 }}>
                    <div className="form-label" style={{ marginBottom: 6, display: 'flex', alignItems: 'center', gap: 6 }}>
                      Aircraft type
                      <InfoTip text="Only aircraft that can fly this route are listed — in range, and with enough runway at both ends. Range is what your airframes actually have — engine and wingtip modifications count, so a jet whose book range falls short of the lane still appears if a tail you own is modded past it. The ones you actually own come first — the forecast starts on a plane you can fly today. “N ready” is how many of that type are free to fly this lane right now. Aircraft parked on reserve are counted separately as “on reserve” — you can still deploy one, but it stops standing by. Types under “Not in your fleet” are there to price up an order; you'd have to lease one before the route could open. Types under “Pre-order” do not fly yet: order one in the Market, and the forecast shows what it would earn here once it arrives." />
                    </div>
                    <select
                      className="form-select"
                      value={selectedTypeId}
                      onChange={e => setSelectedTypeId(e.target.value)}
                    >
                      {[['In your fleet', typeGroups.inFleet], ['Not in your fleet', typeGroups.catalogue], ['Pre-order — not flying yet', typeGroups.preorder]]
                        .filter(([, types]) => types.length > 0)
                        .map(([label, types]) => (
                          <optgroup key={label} label={label}>
                            {types.map(t => {
                              // Reserves are counted apart from "ready": a standby cover is
                              // deployable, but it isn't spare capacity you should plan around.
                              const pool    = (deployableByType[t.id] ?? []).filter(d => d.eligible);
                              const ready   = pool.filter(d => !d.reserve).length;
                              const onRes   = pool.filter(d => d.reserve).length;
                              const owned   = ownedTypeIds.has(t.id);
                              // A type whose CATALOGUE range falls short of the lane is only
                              // here because a tail you own is modded past it. Say so on the
                              // row, or the entry reads like a bug to anyone who knows the
                              // book figure.
                              const modded  = t.range < routeData.dist;
                              return (
                                <option key={t.id} value={t.id}>
                                  {t.name} ({t.seats} seats){modded ? ` · ${fmtKm(Math.round(reachKmFor(t)))} with your mods` : ''}{ready > 0 ? ` · ${ready} ready` : ''}{onRes > 0 ? ` · ${onRes} on reserve` : ''}{owned && ready === 0 && onRes === 0 ? ' · none free' : ''}{owned ? '' : preorderById.has(t.id) ? ` · pre-order, from ${preorderById.get(t.id).label}` : ' · lease required'}
                                </option>
                              );
                            })}
                          </optgroup>
                        ))}
                    </select>
                  </div>

                  {/* Frequency */}
                  <div>
                    <div className="form-label" style={{ marginBottom: 6, display: 'flex', alignItems: 'center', gap: 6 }}>
                      Flights / week
                      <InfoTip text={`Each aircraft can fly ${bhCap} hours a week, so this route fits at most ${freqCap} round trips per aircraft. 7 means one departure a day. Flying near the max is fine, but a fleet with zero slack is more prone to delays.`} />
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <input
                        type="range" min="1" max={freqCap} step="1"
                        className="hw-range"
                        value={Math.min(frequency, freqCap)}
                        onChange={e => setFrequency(Number(e.target.value))}
                        style={{ width: frequencySliderWidth(freqCap), maxWidth: '50vw' }}
                      />
                      <NumberStepper
                        live
                        value={Math.min(frequency, freqCap)}
                        min={1}
                        max={Math.max(1, freqCap)}
                        onChange={setFrequency}
                        ariaLabel="flights per week"
                        decTitle="One fewer flight per week"
                        incTitle="One more flight per week"
                      />
                    </div>
                    <div style={{ fontSize: 10, color: 'var(--text-dim)', marginTop: 3 }}>
                      {frequency === 7 ? 'daily service' : frequency === 14 ? 'twice daily' : `${frequency} flights/wk`} · aircraft max {freqCap}×
                    </div>
                  </div>

                  {/* Cabin configuration */}
                  <CabinConfigPanel
                    type={getAircraftType(selectedTypeId)}
                    config={effectiveConfig}
                    onChange={cfg => { setCabinConfig(cfg); }}
                    source={configSource}
                    onSourceChange={handleConfigSource}
                    fleetOptions={fleetOfType}
                  />

                  {/* Fares — price every cabin here, before the route opens */}
                  <div style={{ flexBasis: '100%' }}>
                    <div className="form-label" style={{ marginBottom: 6 }}>
                      Fares
                      {existingFares && (
                        <span style={{ color: 'var(--text-muted)', fontWeight: 400, marginLeft: 6, fontSize: 11 }}>
                          — this pair is already flown; fares are shared across it and can be edited on the Routes tab
                        </span>
                      )}
                    </div>
                    {existingFares ? (
                      <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 12, color: 'var(--text-muted)' }}>
                        {['firstClass', 'businessClass', 'premiumEconomy', 'economy']
                          .filter(cls => (effectiveConfig?.[cls] ?? 0) > 0)
                          .map(cls => (
                            <span key={cls}>
                              <span style={{ color: CLASS_COLORS[cls], fontWeight: 600 }}>{CLASS_LABELS[cls]}</span> ${existingFares[cls]}
                            </span>
                          ))}
                      </div>
                    ) : (
                      <FareEditor
                        key={`${origin}-${dest}`}
                        origin={origin}
                        dest={dest}
                        config={effectiveConfig ?? { economy: getAircraftType(selectedTypeId)?.seats ?? 0 }}
                        fares={fares}
                        cliffFares={plannedCliff?.fares ?? null}
                        onCommit={(cls, value) => setFares(f => ({ ...f, [cls]: value }))}
                      />
                    )}
                  </div>

                  {/* Catering */}
                  <div style={{ flexBasis: '100%' }}>
                    <CateringSelector value={cateringLevel} onChange={setCateringLevel} distKm={routeData.dist}
                      plans={state.cateringPlans} config={effectiveConfig ?? null}
                      capNote={origin && dest ? stateCateringCapReport(state, origin, dest, cateringLevel) : null}
                      kitchenNote={origin && dest ? stateCateringKitchenReport(state, origin, dest, cateringLevel) : null} />
                  </div>

                  {/* Seasonal operating window */}
                  <div style={{ flexBasis: '100%' }}>
                    <SeasonPicker value={season} onChange={setSeason} currentMonth={gameDate.month} />
                  </div>
                </div>

                {/* ── Best aircraft for this route ─────────────────────────────
                    The dropdown above answers "what CAN fly this?"; this answers
                    "what SHOULD?". One row per reachable type, priced by the same
                    projection as the card below, at the frequency and fares
                    currently set — change either and the ranking moves with it. */}
                {recommendations.length > 1 && (
                  <div style={{
                    border: '1px solid var(--border)', borderRadius: 'var(--radius)',
                    background: 'var(--surface2)', padding: '12px 14px', marginBottom: 20,
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 15 }}><Glyph e="⭐" /></span>
                      <div style={{ fontWeight: 600, fontSize: 14 }}>
                        Best aircraft for this route
                        <InfoTip text="Every aircraft that can reach this route, ranked by what it would clear a week — the same forecast as the card below, run once per type at the frequency and fares you have set here. Net is after operating cost, landing fees and the lease on the tail that would fly it, so a plane you own outright ranks above an identical one you would have to lease. A bigger cabin is not automatically better: on a thin market a small aircraft that fills beats a large one that does not. “N ready” is how many of that type are free to fly this lane today; everything else is a quote for an order." />
                      </div>
                      <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--text-dim)' }}>
                        {recsStale
                          ? 'catching up…'
                          : `${origin} → ${dest} · ${frequency}×/wk · your fares`}
                      </span>
                    </div>
                    {/* Which season these numbers describe. The pool is multiplied
                        by the lane's seasonal profile, so on a leisure or alpine
                        market the ranking genuinely changes month to month —
                        this says which month is on screen and lets you ask about
                        another one. */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Ranked for</span>
                      <select
                        className="form-select"
                        value={rankMonth ?? ''}
                        onChange={e => setRankMonth(
                          e.target.value === '' ? null
                            : e.target.value === RANK_YEAR ? RANK_YEAR
                            : Number(e.target.value))}
                        style={{ width: 'auto', fontSize: 11, padding: '3px 6px' }}
                        title="Price every candidate at this month instead of the month the world is in, or at the average across the months this route flies. Demand growth is not wound forward — only the season changes."
                      >
                        <option value="">This month — {MONTH_NAMES[calendarMonth]}</option>
                        <option value={RANK_YEAR}>Average over the year</option>
                        {ALL_MONTHS.map(m => <option key={m} value={m}>{MONTH_NAMES[m]}</option>)}
                      </select>
                      {rankYear && (
                        <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>
                          {(() => {
                            const n = recommendations[0]?.flyingMonths?.length ?? 12;
                            return n === 12
                              ? 'Each row is its average week across all twelve months. '
                              : `Each row is its average week across the ${n} months this route flies. `;
                          })()}
                          The card below still quotes {MONTH_NAMES[calendarMonth]}.
                        </span>
                      )}
                      {!rankYear && rankMonth != null && rankMonth !== calendarMonth && (
                        <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>
                          The card below still quotes {MONTH_NAMES[calendarMonth]}.
                        </span>
                      )}
                      {rankingOffSeason && (
                        <span style={{ fontSize: 11, color: 'var(--yellow)' }}>
                          This route is dormant in {MONTH_NAMES[rankingMonth]} — your window is
                          {' '}{season.months.map(m => MONTH_SHORT[m]).join(', ')}.
                        </span>
                      )}
                    </div>


                    {/* A ranking of losses is still a ranking, and reading the top of
                        it as a recommendation is how a player talks themselves into
                        a lane that cannot pay. Say it before the table, not after. */}
                    {bestOverall && bestOverall.projection.netProfit < 0 ? (
                      <div style={{ fontSize: 12, color: 'var(--yellow)', marginTop: 8 }}>
                        Nothing reaching {dest} clears a profit at {frequency}×/wk and these fares — the
                        {' '}best of them, the <strong>{bestOverall.type.name}</strong>, still loses
                        {' '}{formatMoney(Math.abs(bestOverall.projection.netProfit))}/wk{rankYear ? ' on average' : ''}. Try fewer flights, higher
                        {' '}fares, or a different market; the ranking below is least-bad, not good.
                      </div>
                    ) : bestReady && bestOverall && bestReady.typeId !== bestOverall.typeId ? (
                      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 8 }}>
                        Best you can fly today is the <strong style={{ color: 'var(--text)' }}>{bestReady.type.name}</strong>
                        {' '}at {formatMoney(bestReady.projection.netProfit)}/wk{rankYear ? ' on average' : ''}. The {bestOverall.type.name} above it
                        {' '}would have to be leased first.
                      </div>
                    ) : null}

                    <div style={{ overflowX: 'auto', marginTop: 10 }}>
                      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                        <thead>
                          <tr style={{ color: 'var(--text-muted)', fontSize: 11 }}>
                            <th style={{ textAlign: 'left',  padding: '4px 8px', fontWeight: 600 }}>#</th>
                            <th style={{ textAlign: 'left',  padding: '4px 8px', fontWeight: 600 }}>Aircraft</th>
                            <th style={{ textAlign: 'right', padding: '4px 8px', fontWeight: 600 }}>Seats</th>
                            <th style={{ textAlign: 'right', padding: '4px 8px', fontWeight: 600 }}>Load</th>
                            <th style={{ textAlign: 'right', padding: '4px 8px', fontWeight: 600, whiteSpace: 'nowrap' }}>{rankYear ? 'Avg net / wk' : 'Net / wk'}</th>
                            <th style={{ textAlign: 'center', padding: '4px 8px', fontWeight: 600, whiteSpace: 'nowrap' }}>
                              Profit by month
                              <InfoTip text="The same forecast run in all twelve months, January on the left. Bars above the line clear a profit, below it a loss, and every row is drawn to the same scale so they compare with each other. A plane that wins the month you are looking at but sits deep in the red for half the year is a plane you will be parking; months your operating window excludes are left blank because the route is dormant then, not losing money." />
                            </th>
                            <th style={{ textAlign: 'right', padding: '4px 8px', fontWeight: 600 }}></th>
                          </tr>
                        </thead>
                        <tbody>
                          {(showAllRecs ? recommendations : recommendations.slice(0, TOP_RECOMMENDATIONS)).map((r, i) => {
                            const chosen = r.typeId === selectedTypeId;
                            const proj   = r.projection;
                            const stripRow = seasonStrip?.byType?.get(r.typeId) ?? null;
                            return (
                              <tr key={r.typeId} style={{
                                borderTop: '1px solid var(--border-subtle)',
                                background: chosen ? 'var(--surface3)' : 'transparent',
                              }}>
                                <td style={{ padding: '6px 8px', color: 'var(--text-dim)', fontSize: 12 }}>{i + 1}</td>
                                <td style={{ padding: '6px 8px' }}>
                                  <span style={{ fontWeight: chosen ? 700 : 600 }}>{r.type.name}</span>
                                  {r.ready > 0 && (
                                    <span style={{ marginLeft: 8, fontSize: 10, color: 'var(--green)', border: '1px solid rgba(40,167,69,0.4)', borderRadius: 3, padding: '1px 5px', whiteSpace: 'nowrap' }}>
                                      {r.ready} ready
                                    </span>
                                  )}
                                  {r.ready === 0 && r.onReserve > 0 && (
                                    <span style={{ marginLeft: 8, fontSize: 10, color: 'var(--yellow)', border: '1px solid rgba(210,153,34,0.4)', borderRadius: 3, padding: '1px 5px', whiteSpace: 'nowrap' }}>
                                      {r.onReserve} on reserve
                                    </span>
                                  )}
                                  {!r.owned && (
                                    <span style={{ marginLeft: 8, fontSize: 10, color: 'var(--text-dim)', border: '1px solid var(--border)', borderRadius: 3, padding: '1px 5px', whiteSpace: 'nowrap' }}>
                                      lease required
                                    </span>
                                  )}
                                  {r.owned && r.ready === 0 && r.onReserve === 0 && (
                                    <span style={{ marginLeft: 8, fontSize: 10, color: 'var(--text-dim)', border: '1px solid var(--border)', borderRadius: 3, padding: '1px 5px', whiteSpace: 'nowrap' }}>
                                      none free
                                    </span>
                                  )}
                                  {/* A capped row is answering a different question from the one
                                      asked, so it says so rather than quietly changing it. */}
                                  {r.frequencyCapped && (
                                    <span
                                      title={`One ${r.type.name} fits ${r.weeklyFrequency} round trips a week on this sector, not ${frequency} — this row is forecast at ${r.weeklyFrequency}×.`}
                                      style={{ marginLeft: 8, fontSize: 10, color: 'var(--yellow)', border: '1px solid rgba(210,153,34,0.4)', borderRadius: 3, padding: '1px 5px', whiteSpace: 'nowrap' }}
                                    >
                                      max {r.weeklyFrequency}×/wk
                                    </span>
                                  )}
                                </td>
                                <td style={{ padding: '6px 8px', textAlign: 'right', color: 'var(--text-muted)' }}>{r.seats}</td>
                                <td style={{ padding: '6px 8px', textAlign: 'right' }}>
                                  {proj
                                    ? <span style={{ color: proj.loadFactor >= 0.75 ? 'var(--green)' : proj.loadFactor >= 0.45 ? 'var(--yellow)' : 'var(--red)' }}>
                                        {Math.round(proj.loadFactor * 100)}%
                                      </span>
                                    : <span style={{ color: 'var(--text-dim)' }}>–</span>}
                                </td>
                                <td style={{ padding: '6px 8px', textAlign: 'right', fontWeight: 600 }}>
                                  {proj
                                    ? <span style={{ color: proj.netProfit >= 0 ? 'var(--green)' : 'var(--red)' }}>
                                        {proj.netProfit >= 0 ? '+' : ''}{formatMoney(proj.netProfit)}
                                      </span>
                                    : <span style={{ color: 'var(--text-dim)', fontWeight: 400 }} title="This market could not be forecast for this type">–</span>}
                                </td>
                                <td style={{ padding: '6px 8px' }}>
                                  {stripRow ? (
                                    <div
                                      style={{ display: 'flex', gap: 2, justifyContent: 'center' }}
                                      title={stripRow.best && stripRow.worst
                                        ? `Best ${MONTH_NAMES[stripRow.best.month]} ${stripRow.best.netProfit >= 0 ? '+' : ''}${formatMoney(stripRow.best.netProfit)}/wk · worst ${MONTH_NAMES[stripRow.worst.month]} ${stripRow.worst.netProfit >= 0 ? '+' : ''}${formatMoney(stripRow.worst.netProfit)}/wk`
                                        : 'This route is dormant all year'}
                                    >
                                      {stripRow.byMonth.map(cell => {
                                        const h = (stripScale > 0 && cell.netProfit != null)
                                          ? Math.max(1, Math.round((Math.abs(cell.netProfit) / stripScale) * 9)) : 0;
                                        const up = (cell.netProfit ?? 0) >= 0;
                                        const label = cell.dormant
                                          ? `${MONTH_NAMES[cell.month]}: dormant`
                                          : cell.netProfit == null
                                            ? `${MONTH_NAMES[cell.month]}: not priced`
                                            : `${MONTH_NAMES[cell.month]}: ${cell.netProfit >= 0 ? '+' : ''}${formatMoney(cell.netProfit)}/wk`;
                                        return (
                                          <span key={cell.month} title={label} style={{
                                            display: 'flex', flexDirection: 'column', width: 6,
                                            borderBottom: !rankYear && cell.month === rankingMonth
                                              ? '2px solid var(--accent)' : '2px solid transparent',
                                            paddingBottom: 2,
                                          }}>
                                            <span style={{ height: 10, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}>
                                              {cell.netProfit != null && up && (
                                                <span style={{ width: 5, height: h, background: 'var(--green)', borderRadius: 1 }} />
                                              )}
                                            </span>
                                            <span style={{ height: 10, display: 'flex', alignItems: 'flex-start', justifyContent: 'center' }}>
                                              {cell.netProfit != null && !up && (
                                                <span style={{ width: 5, height: h, background: 'var(--red)', borderRadius: 1 }} />
                                              )}
                                              {cell.dormant && (
                                                <span style={{ width: 5, height: 2, background: 'var(--border)', borderRadius: 1 }} />
                                              )}
                                            </span>
                                          </span>
                                        );
                                      })}
                                    </div>
                                  ) : (
                                    <span style={{ fontSize: 11, color: 'var(--text-dim)', display: 'block', textAlign: 'center' }}
                                          title="Shown for the shortlist — the top five rows">–</span>
                                  )}
                                </td>
                                <td style={{ padding: '6px 8px', textAlign: 'right' }}>
                                  {chosen
                                    ? <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>shown below</span>
                                    : (
                                      <button
                                        className="btn btn-ghost"
                                        style={{ padding: '3px 10px', fontSize: 12, color: 'var(--accent)' }}
                                        title={`Forecast this route on the ${r.type.name}`}
                                        onClick={() => setSelectedTypeId(r.typeId)}
                                      >
                                        Use
                                      </button>
                                    )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    {recommendations.length > TOP_RECOMMENDATIONS && (
                      <button
                        className="btn btn-ghost"
                        style={{ marginTop: 8, padding: '4px 12px', fontSize: 12 }}
                        onClick={() => setShowAllRecs(v => !v)}
                      >
                        {showAllRecs
                          ? 'Show fewer'
                          : `Show all ${recommendations.length} aircraft that can fly this`}
                      </button>
                    )}
                  </div>
                )}

                {/* Results */}
                {simulation && (
                  <>
                    {/* ── Why the numbers below are smaller than the market ──
                        "how come net profit comes down if i add more aircraft to
                        the same route" — ASAS, Discord. Because a market is a
                        fixed number of travellers a week, and every aircraft you
                        put on it competes for the SAME ones: the second tail
                        splits the pool rather than doubling it, while paying a
                        second lease. The tick has always worked this way; the
                        planner just never said so, and showed a per-route profit
                        falling with no visible cause.

                        The metro half is the other question from the same thread:
                        "multiple airports in the same city still show a large
                        demand but none of the routes are profitable, are they
                        linked?" (Lancelotbronner). They are — JFK–LHR and EWR–LHR
                        are one New York↔London market. */}
                    {(() => {
                      // Two different facts wear the same badge, and saying the
                      // wrong one is worse than saying nothing: a lane can be
                      // pooled because YOU are already on it, or because a RIVAL
                      // is on it from the other airport in town. Only the first is
                      // "you are already in this market".
                      const yours = simulation.shared || simulation.siblingPairs.length > 0;
                      if (!yours && !simulation.lanePooled) return null;
                      return (
                        <div style={{
                          background: yours ? 'rgba(210,153,34,0.10)' : 'rgba(56,139,253,0.10)',
                          border: `1px solid ${yours ? 'rgba(210,153,34,0.35)' : 'rgba(56,139,253,0.35)'}`,
                          borderRadius: 'var(--radius)',
                          padding: '10px 14px', marginBottom: 12,
                          display: 'flex', gap: 10, alignItems: 'flex-start',
                        }}>
                          <span style={{ fontSize: 16, flexShrink: 0 }}><Glyph e="🔗" /></span>
                          <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                            <div style={{ fontWeight: 700, color: yours ? 'var(--yellow)' : 'var(--accent)', marginBottom: 3 }}>
                              {yours ? 'You are already in this market' : 'This city pair is flown from other airports too'}
                            </div>
                            {simulation.siblingPairs.length > 0 && (
                              <>You fly <strong>{simulation.siblingPairs.join(', ')}</strong>, which serves the
                              same city pair from a different airport — {originAirport.city} and {destAirport.city}
                              {' '}each have one pool of travellers, however many airports they have. </>
                            )}
                            {simulation.shared && (
                              <>{simulation.pairRouteCount - 1} of your aircraft already fl{simulation.pairRouteCount === 2 ? 'ies' : 'y'} {origin}–{dest}. </>
                            )}
                            {!yours && (
                              <>{simulation.rivalCount} carrier{simulation.rivalCount === 1 ? '' : 's'} serve{simulation.rivalCount === 1 ? 's' : ''} it,
                              some of them from a different airport in {originAirport.city} or {destAirport.city} — which is why the
                              competitor table above can look emptier than the market feels. They are all in the forecast. </>
                            )}
                            {yours && (
                              <>The forecast below is this aircraft's <em>slice</em> of that pool, not a fresh market:
                              adding capacity splits the traffic and adds a lease, so per-route profit falls even
                              when the airline's total rises. Check the pair total before adding metal. </>
                            )}
                            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginTop: 6, fontSize: 12 }}>
                              {yours && simulation.pairPassengers != null && (
                                <span>Your {origin}–{dest} total: <strong>{simulation.pairPassengers.toLocaleString()}</strong> pax/wk
                                  {' '}across {simulation.pairRouteCount} aircraft</span>
                              )}
                              {simulation.laneDemand > 0 && (
                                <span>Market: <strong>{simulation.laneDemand.toLocaleString()}</strong> pax/wk,
                                  {' '}<strong>{simulation.lanePassengers.toLocaleString()}</strong> already carried</span>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })()}
                    <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 16 }}>

                      {/* Economics grid */}
                      <div style={{ flex: '1 1 320px', display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 1, background: 'var(--border)', borderRadius: 'var(--radius)', overflow: 'hidden', alignSelf: 'flex-start' }}>
                        {[
                          { label: 'Weekly Capacity', value: (configBodies(effectiveConfig ?? defaultConfig(simulation.type.seats)) * frequency * 2).toLocaleString(), sub: 'seats (both dirs)' },
                          { label: 'O&D Passengers',  value: simulation.result.passengers.toLocaleString(), sub: 'direct pax / wk' },
                          { label: 'Load Factor',
                            value: simulation.resultLaunch && simulation.resultLaunch.loadFactor < simulation.result.loadFactor
                              ? `${formatPercent(simulation.resultLaunch.loadFactor)} → ${formatPercent(simulation.result.loadFactor)}`
                              : formatPercent(simulation.result.loadFactor),
                            sub: simulation.resultLaunch && simulation.resultLaunch.loadFactor < simulation.result.loadFactor
                              ? 'launch → mature (12 wks)'
                              : undefined,
                            color: simulation.result.loadFactor >= 0.75 ? 'var(--green)' : simulation.result.loadFactor >= 0.45 ? 'var(--yellow)' : 'var(--red)',
                          },
                          { label: 'O&D Revenue',       value: formatMoney(simulation.result.revenue),           color: 'var(--green)' },
                          { label: 'Connecting Rev',    value: `+${formatMoney(simulation.connecting.totalRevenue)}`, color: 'var(--accent)',
                            sub: `${simulation.connecting.totalPax} connecting pax` },
                          { label: 'Total Revenue',     value: formatMoney(simulation.totalRevenue),             color: 'var(--green)' },
                          { label: 'Op Cost / wk',      value: formatMoney(simulation.opCostAllIn),              color: 'var(--red)',
                            sub: simulation.landingFee > 0 ? `incl. ${formatMoney(simulation.landingFee)} landing fees` : undefined },
                          { label: 'Lease / wk',        value: formatMoney(simulation.weeklyLease),              color: 'var(--text-muted)',
                            sub: simulation.leaseNote },
                          { label: 'Net Profit / wk',
                            value: (simulation.netProfit >= 0 ? '+' : '') + formatMoney(simulation.netProfit),
                            color: simulation.netProfit >= 0 ? 'var(--green)' : 'var(--red)',
                          },
                        ].map((cell, i) => (
                          <div key={i} style={{ background: 'var(--surface2)', padding: '10px 12px' }}>
                            <div style={{ fontSize: 10, color: 'var(--text-muted)', marginBottom: 3, textTransform: 'uppercase', letterSpacing: 0.4 }}>{cell.label}</div>
                            <div style={{ fontWeight: 700, fontSize: 14, color: cell.color ?? 'var(--text)' }}>{cell.value}</div>
                            {cell.sub && <div style={{ fontSize: 10, color: 'var(--text-dim)', marginTop: 1 }}>{cell.sub}</div>}
                          </div>
                        ))}
                      </div>

                      {/* Right column: market share + connecting breakdown */}
                      <div style={{ flex: '0 0 210px', display: 'flex', flexDirection: 'column', gap: 12 }}>

                        {/* Market share */}
                        {(competitorsOnRoute.length > 0 || (simulation.viaOffers?.length ?? 0) > 0) && simulation.shareResults && (
                          <div style={{ background: 'var(--surface2)', borderRadius: 'var(--radius)', padding: '12px 14px' }}>
                            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 10, textTransform: 'uppercase', letterSpacing: 0.4 }}>Est. Market Share</div>
                            {simulation.shareResults.map(s => {
                              const isPlayer = s.airlineId === 'player';
                              const via      = s.via;
                              const name     = isPlayer ? (s.sibling ? 'You · sibling airport' : 'You')
                                             : via ? `${via.name ?? 'Rival'} via ${via.hub}`
                                             : rivalNameOf(state.competitors, s.airlineId, s.name);
                              const sharePct = s.sharePct;
                              return (
                                <div key={s.key} style={{ marginBottom: 8 }}>
                                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 3 }}>
                                    <span style={{ color: isPlayer ? 'var(--text)' : 'var(--text-muted)', fontWeight: isPlayer ? 600 : 400 }}>{name}</span>
                                    <span style={{ color: isPlayer ? 'var(--green)' : 'var(--text-dim)' }}>{sharePct}%</span>
                                  </div>
                                  <div style={{ height: 5, background: 'var(--surface3)', borderRadius: 3, overflow: 'hidden' }}>
                                    <div style={{ width: `${sharePct}%`, height: '100%', background: isPlayer ? 'var(--green)' : 'var(--accent)', opacity: isPlayer ? 1 : 0.4 }} />
                                  </div>
                                </div>
                              );
                            })}
                            <div style={{ fontSize: 10, color: 'var(--text-dim)', marginTop: 6 }}>price · quality · frequency</div>
                          </div>
                        )}

                        {/* Connecting breakdown */}
                        {simulation.connecting.totalPax > 0 && (
                          <div style={{ background: 'var(--surface2)', borderRadius: 'var(--radius)', padding: '12px 14px' }}>
                            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 10, textTransform: 'uppercase', letterSpacing: 0.4 }}>Connecting Pax</div>
                            {[
                              { label: origin,      side: simulation.connecting.origin      },
                              { label: dest,        side: simulation.connecting.destination  },
                            ].map(({ label, side }) => side && side.pax > 0 && (
                              <div key={label} style={{ marginBottom: 8 }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 2 }}>
                                  <span style={{ fontWeight: 600 }}>{label}</span>
                                  <span style={{ color: side.source === 'own-hub' ? 'var(--green)' : 'var(--accent)' }}>
                                    +{side.pax} pax
                                  </span>
                                </div>
                                <div style={{ fontSize: 11, color: 'var(--text-dim)' }}>
                                  {side.source === 'own-hub'
                                    ? `Hub feed · ${formatMoney(side.revenue)} (100% yield)`
                                    : `${side.source === 'partner-hub' ? 'Partner hub' : 'Gateway'} · ${formatMoney(side.revenue)} (80% yield)`
                                  }
                                </div>
                              </div>
                            ))}
                            {(simulation.connecting.itineraryPax ?? 0) > 0 && (
                              <div style={{ marginBottom: 8 }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 2 }}>
                                  <span style={{ fontWeight: 600 }}>Your network</span>
                                  <span style={{ color: 'var(--green)' }}>+{simulation.connecting.itineraryPax} pax</span>
                                </div>
                                <div style={{ fontSize: 11, color: 'var(--text-dim)' }}>
                                  Own-metal itineraries over your hubs · {formatMoney(simulation.connecting.itineraryRevenue ?? 0)}
                                </div>
                              </div>
                            )}
                            {(simulation.connecting.capacityScale ?? 1) < 1 && (
                              <div style={{ fontSize: 11, color: 'var(--text-dim)', marginBottom: 6 }}>
                                Limited by seats left after O&amp;D passengers board.
                              </div>
                            )}
                            {(simulation.connecting.displacedPax ?? 0) > 0 && (
                              <div style={{ fontSize: 11, color: 'var(--text-dim)', marginBottom: 6 }}>
                                {simulation.connecting.displacedPax.toLocaleString()} connections are worth more than a local fare and take a local seat.
                                The total is net of the {formatMoney(simulation.connecting.displacedRevenue ?? 0)} those locals would have paid.
                              </div>
                            )}
                            <div style={{ marginTop: 6, paddingTop: 8, borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                              <span style={{ color: 'var(--text-muted)' }}>Total connecting</span>
                              <span style={{ color: 'var(--accent)', fontWeight: 600 }}>{formatMoney(simulation.connecting.totalRevenue)}/wk</span>
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </>
                )}

                {/* Open route CTA */}
                {simulation && (() => {
                  const pool       = deployableByType[selectedTypeId] ?? [];
                  const eligible   = pool.filter(d => d.eligible);
                  // Deploy the aircraft you chose as the config source if it's
                  // eligible, so the plane that flies matches the forecast above;
                  // otherwise the best eligible one (idle first, then most spare).
                  const preferredD = eligible.find(d => d.aircraft.id === configSource) ?? eligible[0];
                  const preferred  = preferredD?.aircraft;
                  const owned      = pool.length;
                  // Why nothing can fly it, when nothing can. The type is listed when
                  // its LONGEST-legged tail reaches the lane, and that tail may be the
                  // busy one while the idle ones fall short as configured — so the
                  // sentence has to separate "short" from "committed elsewhere", or it
                  // tells a player with parked planes to go and lease another.
                  const short      = deploymentShortfall(pool);
                  const lCost      = routeLaunchCost(routeData.dist);
                  const canAfford  = state.cash >= lCost;
                  const blocked    = !!routeRestriction;
                  // The engine's own verdict on the plane we'd actually deploy.
                  const blockReason = preferred ? blockReasonFor(preferred.id) : null;
                  const gateTrouble = (endpointGates ?? []).filter(g => !g.hasGate || !g.slotsOk);
                  // Deploying a stationed reserve is allowed — it just ends its
                  // standby — so say so plainly instead of hiding the plane.
                  const reserveTail = preferredD?.reserve ? preferred : null;
                  return (
                    <div style={{ marginTop: 16 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 6 }}>
                        {blocked ? (
                          <button className="btn btn-primary" style={{ padding: '8px 20px', opacity: 0.35, cursor: 'not-allowed' }} disabled>
                            <Glyph e="🚫" /> Route Blocked by Regulation
                          </button>
                        ) : preferred ? (
                          // Deliberately NOT `disabled` when blocked: a greyed-out
                          // button that swallows the click is the same dead end as
                          // the silent no-op. It stays clickable and answers with a
                          // toast naming the blocker.
                          <button
                            className="btn btn-primary"
                            style={{ padding: '8px 20px', opacity: blockReason ? 0.5 : 1 }}
                            title={blockReason ?? undefined}
                            onClick={() => handleOpenRoute(preferred.id)}
                          >
                            Open Route with {preferred.tailNumber || preferred.name}{!preferredD.idle ? ' · shares hours' : ''}{preferredD.reserve ? ' · ends standby' : ''}
                          </button>
                        ) : (
                          <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                            {(() => {
                              const name  = simulation.type.name;
                              const laneKm = routeData.dist.toLocaleString();
                              const tailNames = (list) => list.map(a => a.tailNumber || a.name).join(', ');
                              switch (short?.reason) {
                                case 'none-owned':
                                  return preorderById.has(simulation.type.id)
                                    ? <>The {name} does not fly yet. Order one in the Market and the first deliveries come in {preorderById.get(simulation.type.id).label}; this forecast is what it would earn here today.</>
                                    : <>No {name} in your fleet — lease one from the Market first.</>;
                                case 'out-of-range':
                                  return <>Your {name}{owned > 1 ? 's reach' : ' reaches'} {fmtKm(Math.round(reachKmFor(simulation.type)))} as configured — {origin}–{dest} is {fmtKm(laneKm)}. Fit range-extending wingtips, lighten the cabin, or lease a longer-legged aircraft.</>;
                                case 'no-hours':
                                  return short.outOfRange > 0
                                    ? <>Only {short.inRange} of your {owned} {name}s ({tailNames(short.reachable)}) reach{short.inRange === 1 ? 'es' : ''} {origin}–{dest} ({fmtKm(laneKm)}) as configured, and {short.inRange === 1 ? 'it is' : 'they are'} at full utilisation ({bhCap}h/wk). The other {short.outOfRange} get{short.outOfRange === 1 ? 's' : ''} {fmtKm(short.bestShortReachKm)} at most — lighten a cabin or fit range-extending wingtips to bring one into reach, or lease another {name}.</>
                                    : (() => {
                                        // A seasonal tail is only full in some months. Say which
                                        // months it is free, so the fix on screen is the operating
                                        // window rather than another lease (JackG207174, Discord,
                                        // 2 Nov 2026).
                                        const add = pool[0]?.newBlockHrs ?? 0;
                                        const free = short.reachable.map(a => {
                                          const mine = tailRoutesOf(state, a.id);
                                          const byM = committedBlockHoursByMonth(a.id, simulation.type, mine.pax, mine.cargo);
                                          return { a, months: ALL_MONTHS.filter(m => byM[m - 1] + add <= bhCap + 1e-6) };
                                        }).sort((x, y) => y.months.length - x.months.length)[0];
                                        return free && free.months.length > 0
                                          ? <>{free.a.tailNumber || free.a.name} is full in some months but has the hours for this route in {monthRunsLabel(free.months)}. Set the Operating window above to those months to fly it then — or lease another {name} to fly it year-round.</>
                                          : <>Your {name}{owned > 1 ? 's are' : ' is'} at full utilisation ({bhCap}h/wk) — no spare hours for another route. Lease another {name} to open this route.</>;
                                      })();
                                case 'other-networks':
                                  return short.outOfRange > 0
                                    ? <>Only {short.inRange} of your {owned} {name}s ({tailNames(short.reachable)}) reach{short.inRange === 1 ? 'es' : ''} {origin}–{dest} ({fmtKm(laneKm)}) as configured, and {short.inRange === 1 ? 'it is' : 'they are'} flying other networks — an aircraft can only add a route that touches an airport it already serves. Your other {short.outOfRange}{short.idleOutOfRange > 0 ? ` (${short.idleOutOfRange} idle)` : ''} get{short.outOfRange === 1 ? 's' : ''} {fmtKm(short.bestShortReachKm)} at most — lighten a cabin or fit range-extending wingtips to bring one into reach, route {tailNames(short.reachable)} through {origin} or {dest} first, or lease another.</>
                                    : <>Your {name}{owned > 1 ? 's are' : ' is'} flying other networks and can't reach {origin}–{dest} directly — an aircraft can only add a route that touches an airport it already serves. Lease another, or first route one through {origin} or {dest}.</>;
                                default:
                                  return null;
                              }
                            })()}
                          </div>
                        )}
                        {simulation.netProfit < 0 && (
                          <span style={{ fontSize: 12, color: 'var(--yellow)' }}>
                            <Glyph e="⚠" /> Route is currently unprofitable at these settings
                          </span>
                        )}
                      </div>
                      {/* Gate / slot shortfalls at either endpoint, with an inline fix.
                          These are hard engine requirements — without them the route
                          cannot open, whatever the forecast above says. */}
                      {!blocked && gateTrouble.length > 0 && (
                        <div style={{ fontSize: 12, marginBottom: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
                          {gateTrouble.map(g => (
                            !g.hasGate ? (
                              <span key={g.code} style={{ color: 'var(--red)', display: 'flex', alignItems: 'center', flexWrap: 'wrap' }}>
                                <Glyph e="⚠" /> No gate at {g.code} — you need capacity at both ends to fly this route
                                <AddGateButton code={g.code} />
                              </span>
                            ) : (
                              <span key={g.code} style={{ color: 'var(--yellow)', display: 'flex', alignItems: 'center', flexWrap: 'wrap' }}>
                                <Glyph e="⚠" /> Not enough gate slots at {g.code} ({g.used}/{g.cap} used, this route needs {frequency})
                                <AddGateButton code={g.code} />
                              </span>
                            )
                          ))}
                        </div>
                      )}
                      {/* Anything else the engine would reject (block-hours, network
                          reach, regulation) — cash has its own line below. */}
                      {!blocked && blockReason && gateTrouble.length === 0 && canAfford && (
                        <div style={{ fontSize: 12, color: 'var(--red)', marginBottom: 6 }}>
                          <Glyph e="⚠" /> {blockReason}
                        </div>
                      )}
                      {!blocked && reserveTail && (
                        <ReserveNotice
                          aircraft={reserveTail}
                          fleet={state.fleet}
                          ops={[...(state.routes ?? []), ...(state.cargoRoutes ?? [])]}
                          action="Opening this route"
                          typeName={simulation.type.name}
                        />
                      )}
                      {!blocked && (
                        <div style={{ fontSize: 12, color: canAfford ? 'var(--text-muted)' : 'var(--red)' }}>
                          <Glyph e={canAfford ? '💸' : '⚠'} size={12} /> One-time launch cost: <strong>{formatMoney(lCost)}</strong>
                          {!canAfford && ' · insufficient cash'}
                          <span style={{ marginLeft: 8, color: 'var(--text-dim)' }}>
                            (regulatory filings, slot deposits, launch marketing)
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })()}
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}
