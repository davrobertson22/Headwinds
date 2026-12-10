// The fare editor's 12-month outlook (components/FareOutlook.jsx).
//
// Pins: averages skip dormant months and split by season band; a month asked
// of the projection is that month (the same answer as a state set in that
// month), seasonal fares included; the component renders a year.
//
// Ported from Tailwinds.
//
//   node --import ./tools/_register-loader.mjs tools/fare-outlook-test.mjs

import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  clear: () => store.clear(),
};
globalThis.window ??= {
  localStorage: globalThis.localStorage,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
};

const React = (await import('react')).default;
const { renderToStaticMarkup } = await import('react-dom/server');
const { getAircraftType } = await import('../packages/engine/src/data/aircraft.js');
const SIM = await import('../packages/engine/src/utils/simulation.js');
const { getSeasonalProfile } = await import('../packages/engine/src/models/demand.js');
const { seasonBands } = await import('../packages/engine/src/models/seasonalFares.js');
const { projectRouteAddition } = await import('../packages/engine/src/models/pairShare.js');
const { default: FareOutlook, outlookRows } = await import('../src/components/FareOutlook.jsx');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${(e.stack || e.message).split('\n').slice(0, 5).join('\n      ')}`); failed++; }
}

const jet = getAircraftType('a320neo');
const FARE = Math.round(SIM.referencePrice('SYD', 'MEL'));
const route = { id: 'rMEL', origin: 'SYD', destination: 'MEL', stops: ['SYD', 'MEL'], aircraftId: 'a',
  weeklyFrequency: 21, weeksOpen: 40, hub: 'SYD', ticketPrice: FARE, classPrices: { economy: FARE } };
const airline = (month, over = {}) => ({
  fleet: [{ id: 'a', typeId: jet.id, name: 'a', status: 'assigned', ownershipType: 'owned', ageWeeks: 40, config: { economy: jet.seats } }],
  routes: [route], cargoRoutes: [], charters: [], routePricing: { 'MEL-SYD': { economy: FARE } },
  gates: { SYD: 40, MEL: 10 }, hubs: { SYD: { tier: 2, tierSince: 0 } }, hub: 'SYD', competitors: [],
  encroachments: {}, gameDate: { month }, absWeek: 40, week: 40, year: 1, cash: 1e9, ...over,
});
const bands = seasonBands(getSeasonalProfile('SYD', 'MEL'));
const PEAK = bands.indexOf('peak'), OFF = bands.indexOf('offPeak');
const projAt = (st, month, fare = FARE) => projectRouteAddition(st, {
  origin: 'SYD', destination: 'MEL', aircraft: st.fleet[0], weeklyFrequency: 21,
  classPrices: { economy: fare }, ticketPrice: fare, replacesRouteId: 'rMEL',
  ...(month != null ? { gameDate: { ...st.gameDate, month } } : {}),
}).mature;

console.log('fare outlook');

test('averages skip dormant months and split by season', () => {
  const b = [null, 'peak', 'peak', 'offPeak', 'shoulder', 'offPeak', 'shoulder', 'shoulder', 'shoulder', 'shoulder', 'shoulder', 'shoulder', 'shoulder'];
  const out = outlookRows((m) => (m === 5 ? { dormant: true } : { loadFactor: m / 100, profit: m * 10 }), b);
  assert.equal(out.rows.length, 12);
  assert.equal(out.year.months, 11);
  assert.equal(out.peak.months, 2);
  assert.ok(Math.abs(out.peak.loadFactor - 0.015) < 1e-12);
  assert.equal(out.offPeak.months, 1);
  assert.equal(out.offPeak.profit, 30);
});

test('a month asked of the projection is that month', () => {
  const a = projAt(airline(1), PEAK), b = projAt(airline(PEAK), null);
  assert.equal(a.revenue, b.revenue);
  assert.equal(a.loadFactor, b.loadFactor);
});

test('demand differs by month, so the outlook does', () => {
  const st = airline(1);
  const cheap = Math.round(FARE * 1.6);
  assert.notEqual(projAt(st, PEAK, cheap).passengers, projAt(st, OFF, cheap).passengers);
});

test('seasonal fares show in the months they apply to', () => {
  const st = airline(1, { seasonalFares: { peakPct: 20 } });
  const plain = airline(1);
  assert.ok(projAt(st, PEAK).revenue > projAt(plain, PEAK).revenue);
  const shoulder = bands.indexOf('shoulder');
  if (shoulder > 0) assert.equal(projAt(st, shoulder).revenue, projAt(plain, shoulder).revenue);
});

test('the outlook renders a year with peak, off-peak and year averages', () => {
  const html = renderToStaticMarkup(React.createElement(FareOutlook, {
    origin: 'SYD', dest: 'MEL', draftKey: 'x', currentMonth: 3,
    project: (m) => ({ loadFactor: 0.5 + m / 100, profit: 1000 * m }),
    formatProfit: (v) => `$${Math.round(v)}`,
  }));
  for (const s of ['Year average', 'Peak months', 'Off-peak months', 'Profit/wk']) assert.ok(html.includes(s), s);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
