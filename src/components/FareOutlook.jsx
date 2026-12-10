// FareOutlook.jsx — the fare editor's 12-month outlook.
//
// The editor's one-line forecast is THIS month's. Demand swings through the
// year (and seasonal fares move the fare with it), so a fare that looks right
// now can be wrong for most of the year. This runs the same projection the
// one-line forecast uses — the caller's `project(fares, month)`, which must go
// through the shared projection helpers — once per month, on the DRAFT fares,
// and shows load and weekly profit by month with peak / off-peak / year
// averages. It only runs while open: twelve projections are not free.
//
// Asked for on Discord (master536, 9 Dec 2026).

import { useMemo } from 'react';
import { getSeasonalProfile } from '../models/demand.js';
import { seasonBands } from '../models/seasonalFares.js';

const MONTHS = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const BAND_LABEL = { peak: 'Peak', shoulder: 'Shoulder', offPeak: 'Off-peak' };
const BAND_COLOR = { peak: 'var(--green)', shoulder: 'var(--text-muted)', offPeak: 'var(--blue)' };

const pct1 = (v) => `${Math.round((v ?? 0) * 1000) / 10}%`;

/**
 * Twelve projections → rows and averages. Exported for tests.
 * `project(month)` returns { loadFactor, profit } (or { dormant: true }, or null).
 */
export function outlookRows(project, bands) {
  const rows = [];
  for (let m = 1; m <= 12; m++) {
    const f = project(m);
    rows.push({ month: m, band: bands[m], dormant: !!f?.dormant, loadFactor: f?.loadFactor ?? null, profit: f?.profit ?? null });
  }
  const avg = (rs) => {
    const live = rs.filter(r => !r.dormant && r.loadFactor != null);
    if (live.length === 0) return null;
    return {
      months: live.length,
      loadFactor: live.reduce((s, r) => s + r.loadFactor, 0) / live.length,
      profit: live.reduce((s, r) => s + (r.profit ?? 0), 0) / live.length,
    };
  };
  return {
    rows,
    year: avg(rows),
    peak: avg(rows.filter(r => r.band === 'peak')),
    offPeak: avg(rows.filter(r => r.band === 'offPeak')),
  };
}

export default function FareOutlook({ origin, dest, project, draftKey, breakEven = null, formatProfit = (v) => String(Math.round(v)), currentMonth = null }) {
  const bands = useMemo(() => seasonBands(getSeasonalProfile(origin, dest)), [origin, dest]);
  // Keyed on the draft fares (and whatever else the caller folds into draftKey).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const data = useMemo(() => outlookRows(project, bands), [draftKey, bands]);
  const live = data.rows.filter(r => r.loadFactor != null);
  const maxProfit = Math.max(1, ...live.map(r => Math.abs(r.profit ?? 0)));
  const money = (v) => `${v >= 0 ? '+' : '−'}${formatProfit(Math.abs(v))}`;
  const cell = { padding: '4px 2px', textAlign: 'center', minWidth: 34 };

  const Summary = ({ label, a }) => a && (
    <div style={{ flex: '1 1 140px', background: 'var(--surface2)', borderRadius: 'var(--radius)', padding: '6px 8px', fontSize: 11 }}>
      <div style={{ color: 'var(--text-dim)' }}>{label} ({a.months} mo)</div>
      <div><strong>{pct1(a.loadFactor)}</strong> load · <strong style={{ color: a.profit >= 0 ? 'var(--green)' : 'var(--red)' }}>{money(a.profit)}</strong>/wk</div>
    </div>
  );

  return (
    <div data-fare-outlook style={{ marginTop: 8 }}>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ borderCollapse: 'collapse', fontSize: 10.5, width: '100%' }}>
          <thead>
            <tr>
              <th style={{ ...cell, textAlign: 'left', color: 'var(--text-dim)', fontWeight: 500 }}>Month</th>
              {data.rows.map(r => (
                <th key={r.month} title={`${MONTH_NAMES[r.month - 1]}: ${BAND_LABEL[r.band]}`} style={{
                  ...cell, color: BAND_COLOR[r.band], fontWeight: 700,
                  outline: currentMonth === r.month ? '1px solid var(--text)' : 'none', outlineOffset: -1,
                }}>{MONTHS[r.month - 1]}</th>
              ))}
              <th style={{ ...cell, color: 'var(--text-dim)', fontWeight: 600 }}>Year</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td style={{ ...cell, textAlign: 'left', color: 'var(--text-muted)' }}>Load</td>
              {data.rows.map(r => (
                <td key={r.month} style={cell}>
                  {r.dormant ? <span style={{ color: 'var(--text-dim)' }} title="Seasonal route: not flying this month">—</span>
                    : r.loadFactor == null ? '' : (
                      <>
                        <div style={{ color: breakEven != null && r.loadFactor < breakEven ? 'var(--yellow)' : 'var(--text)' }}>{Math.round(r.loadFactor * 100)}%</div>
                        <div style={{ height: 3, background: 'var(--surface3)', borderRadius: 2, marginTop: 2 }}>
                          <div style={{ width: `${Math.min(100, r.loadFactor * 100)}%`, height: '100%', background: 'var(--accent)', borderRadius: 2 }} />
                        </div>
                      </>
                    )}
                </td>
              ))}
              <td style={{ ...cell, fontWeight: 700 }}>{data.year ? pct1(data.year.loadFactor) : '—'}</td>
            </tr>
            <tr>
              <td style={{ ...cell, textAlign: 'left', color: 'var(--text-muted)' }}>Profit/wk</td>
              {data.rows.map(r => (
                <td key={r.month} style={cell}>
                  {r.dormant || r.profit == null ? '' : (
                    <>
                      <div style={{ color: r.profit >= 0 ? 'var(--green)' : 'var(--red)', whiteSpace: 'nowrap' }}>{money(r.profit)}</div>
                      <div style={{ height: 3, background: 'var(--surface3)', borderRadius: 2, marginTop: 2 }}>
                        <div style={{ width: `${Math.min(100, Math.abs(r.profit) / maxProfit * 100)}%`, height: '100%', background: r.profit >= 0 ? 'var(--green)' : 'var(--red)', borderRadius: 2 }} />
                      </div>
                    </>
                  )}
                </td>
              ))}
              <td style={{ ...cell, fontWeight: 700, color: (data.year?.profit ?? 0) >= 0 ? 'var(--green)' : 'var(--red)', whiteSpace: 'nowrap' }}>
                {data.year ? money(data.year.profit) : '—'}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
        <Summary label="Peak months" a={data.peak} />
        <Summary label="Off-peak months" a={data.offPeak} />
        <Summary label="Year average" a={data.year} />
      </div>
      <div style={{ fontSize: 10, color: 'var(--text-dim)', marginTop: 4 }}>
        Each month at the fares above, with your seasonal fares applied, against today's network and rivals. Month letters are coloured by season (green peak, blue off-peak).
      </div>
    </div>
  );
}
