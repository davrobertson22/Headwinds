// SeasonalFares.jsx — peak and off-peak fares (models/seasonalFares.js,
// docs/seasonal-fares-design.md).
//
//   SeasonStrip            a pair's 12 months coloured peak / shoulder / off-peak
//   RouteSeasonControl     under a route's fare editor: the strip, what this
//                          month charges, and the pair's own override
//   SeasonalFaresModal     Routes ▸ Seasonal fares: the airline-wide setting, and
//                          an override for the selected routes in one go

import { useState } from 'react';
import { getSeasonalProfile } from '../models/demand.js';
import {
  seasonBands, seasonSettingFor, PEAK_PCT_MAX, OFF_PEAK_PCT_MIN, SEASON_PCT_STEP,
  PEAK_AT, OFF_PEAK_AT,
} from '../models/seasonalFares.js';
import { currentGameDate, routePairKey, seasonalFareMultiplier } from '../utils/simulation.js';
import InfoTip from './InfoTip.jsx';

const MONTHS = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const BAND_COLOR = { peak: 'var(--green)', shoulder: 'var(--surface3)', offPeak: 'var(--blue)' };
const BAND_LABEL = { peak: 'Peak', shoulder: 'Shoulder', offPeak: 'Off-peak' };

const HOW = `Charge more when a route is busy and less when it is quiet.
The game marks each route's months from that route's own seasonal demand: peak when demand is at least ${Math.round((PEAK_AT - 1) * 100)}% above the route's average, off-peak when it is at least ${Math.round((1 - OFF_PEAK_AT) * 100)}% below, shoulder in between (your normal fare).
You choose how far fares move: up to +${PEAK_PCT_MAX}% in peak months and down to ${OFF_PEAK_PCT_MIN}% off-peak, for the whole airline or route by route. Every cabin moves by the same percentage and still stops at its fare cap.`;

const pctSteps = (lo, hi) => {
  const out = [];
  for (let v = lo; v <= hi; v += SEASON_PCT_STEP) out.push(v);
  return out;
};
const PEAK_STEPS = pctSteps(0, PEAK_PCT_MAX);
const OFF_STEPS = pctSteps(OFF_PEAK_PCT_MIN, 0).reverse();
const fmtPct = (v) => (v > 0 ? `+${v}%` : v < 0 ? `−${Math.abs(v)}%` : '0%');

function PctSelect({ value, steps, onChange, label }) {
  return (
    <select aria-label={label} value={value} onChange={e => onChange(Number(e.target.value))} style={{ fontSize: 12 }}>
      {steps.map(v => <option key={v} value={v}>{fmtPct(v)}</option>)}
    </select>
  );
}

/** A pair's 12 months by band; the current month outlined. */
export function SeasonStrip({ origin, dest, month = null }) {
  const bands = seasonBands(getSeasonalProfile(origin, dest));
  return (
    <div style={{ display: 'inline-flex', gap: 2 }} data-season-strip>
      {MONTHS.map((m, i) => {
        const b = bands[i + 1];
        return (
          <span key={i} title={`${MONTH_NAMES[i]}: ${BAND_LABEL[b]}`} style={{
            width: 16, height: 16, borderRadius: 3, fontSize: 9, lineHeight: '16px', textAlign: 'center',
            background: BAND_COLOR[b], color: b === 'shoulder' ? 'var(--text-muted)' : 'var(--bg)',
            outline: month === i + 1 ? '2px solid var(--text)' : 'none', outlineOffset: 1,
          }}>{m}</span>
        );
      })}
    </div>
  );
}

/** Under a route's fares: the season strip, this month's fare move, and the pair's override. */
export function RouteSeasonControl({ state, dispatch, route }) {
  const month = currentGameDate(state)?.month ?? 6;
  const key = routePairKey(route.origin, route.destination);
  const setting = seasonSettingFor(key, state.seasonalFares ?? null);
  const bands = seasonBands(getSeasonalProfile(route.origin, route.destination));
  const band = bands[month];
  const flat = !bands.some(b => b === 'peak' || b === 'offPeak');
  const mult = seasonalFareMultiplier(route.origin, route.destination, month, state.seasonalFares ?? null);
  const eco = route.classPrices?.economy ?? route.ticketPrice;
  const setOwn = (s) => dispatch({ type: 'SET_PAIR_SEASONAL_FARES', routeIds: [route.id], setting: s });

  return (
    <div data-route-season style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border)', fontSize: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ fontWeight: 600 }}>Seasonal fares</span>
        <InfoTip text={HOW} />
        <SeasonStrip origin={route.origin} dest={route.destination} month={month} />
        {flat
          ? <span style={{ color: 'var(--text-muted)' }}>Demand on this route is steady all year, so its fare never moves.</span>
          : <span style={{ color: 'var(--text-muted)' }}>
              {MONTH_NAMES[month - 1]}: <strong style={{ color: band === 'shoulder' ? 'var(--text)' : BAND_COLOR[band] }}>{BAND_LABEL[band]}</strong>
              {mult !== 1 && eco != null
                ? <> · fares {fmtPct(Math.round((mult - 1) * 100))} (economy ${Math.round(eco * mult).toLocaleString()})</>
                : <> · normal fares</>}
            </span>}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
        <span style={{ color: 'var(--text-muted)' }}>{setting.own ? 'This route:' : 'Airline setting:'}</span>
        <span>Peak</span>
        <PctSelect label="Peak fare change for this route" value={setting.peakPct} steps={PEAK_STEPS}
                   onChange={v => setOwn({ peakPct: v, offPeakPct: setting.offPeakPct })} />
        <span>Off-peak</span>
        <PctSelect label="Off-peak fare change for this route" value={setting.offPeakPct} steps={OFF_STEPS}
                   onChange={v => setOwn({ peakPct: setting.peakPct, offPeakPct: v })} />
        {setting.own && (
          <button className="btn btn-ghost" style={{ fontSize: 11, padding: '2px 8px' }} onClick={() => setOwn(null)}>
            Use airline setting
          </button>
        )}
      </div>
    </div>
  );
}

/** Routes ▸ Seasonal fares: the airline-wide setting, and an override for the selected routes. */
export function SeasonalFaresModal({ state, dispatch, selectedRouteIds = [], selectedCount = 0, onClose }) {
  const def = state.seasonalFares ?? {};
  const [peak, setPeak] = useState(def.peakPct ?? 0);
  const [off, setOff] = useState(def.offPeakPct ?? 0);
  const overrides = Object.keys(def.byPair ?? {}).length;

  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
      <div className="card" data-seasonal-fares onClick={e => e.stopPropagation()} style={{ maxWidth: 520, width: '100%', padding: '16px 20px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
          <span style={{ fontSize: 16, fontWeight: 700 }}>Seasonal fares</span>
          <InfoTip text={HOW} />
        </div>
        <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 12 }}>
          Charge more in each route's busy months and less in its quiet ones. Each route's peak and off-peak
          months come from its own demand. Open a route's fares to see them.
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 13 }}>
          <span>Peak months</span>
          <PctSelect label="Peak fare change" value={peak} steps={PEAK_STEPS} onChange={setPeak} />
          <span>Off-peak months</span>
          <PctSelect label="Off-peak fare change" value={off} steps={OFF_STEPS} onChange={setOff} />
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
          <button className="btn btn-primary" style={{ fontSize: 12 }}
                  onClick={() => { dispatch({ type: 'SET_SEASONAL_FARES', peakPct: peak, offPeakPct: off }); onClose(); }}>
            Apply to the whole airline
          </button>
          {selectedCount > 0 && (
            <button className="btn btn-ghost" style={{ fontSize: 12 }}
                    onClick={() => { dispatch({ type: 'SET_PAIR_SEASONAL_FARES', routeIds: selectedRouteIds, setting: { peakPct: peak, offPeakPct: off } }); onClose(); }}>
              Apply to {selectedCount} selected route{selectedCount !== 1 ? 's' : ''} only
            </button>
          )}
          <button className="btn btn-ghost" style={{ fontSize: 12 }} onClick={onClose}>Cancel</button>
        </div>
        {overrides > 0 && (
          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 10 }}>
            {overrides} route{overrides !== 1 ? 's have' : ' has'} {overrides !== 1 ? 'their' : 'its'} own setting and won't follow the airline-wide one.
          </div>
        )}
      </div>
    </div>
  );
}
