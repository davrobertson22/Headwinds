// Market grouped by aircraft family, with a Passenger / Cargo switch.
//
// Ported from Tailwinds (same file there). Discord, 11 Dec 2026 ("Aircraft Family Types"): "When purchasing an aircraft,
// we have lots of aircraft when we pull down the market… Manufacturer → Boeing
// → Passenger / Cargo → Boeing 737 series → 737-100, -200, -300, -400."
//
// Pins:
//   - grouping (utils/marketFamilies.js): every type in exactly one family, by
//     the maintenance/type-rating families of data/families.js; families in
//     list order, variants by year of entry into service; family names from
//     the family table; the switch keeps freighters for Cargo and the rest
//     for Passenger; a tile's ranges are the variants' own figures;
//   - the Market (SSR): grouped by default — a family of several is one tile
//     and its variants' cards are not on the page, a family of one is its
//     ordinary card; "Group by family" off lists every card; a remembered
//     Cargo choice lists only freighters; an event world that allows one
//     kind only gets no switch.
//
// Verified failing on HEAD (no utils/marketFamilies.js, no tiles, no switch).
//
//   node --import ./tools/_register-loader.mjs tools/market-families-test.mjs

import assert from 'node:assert/strict';
import React from 'react';
import { renderToString } from 'react-dom/server';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  clear: () => store.clear(),
};
globalThis.window ??= { localStorage: globalThis.localStorage, addEventListener() {}, removeEventListener() {}, innerWidth: 1200 };
if (!globalThis.window.localStorage) globalThis.window.localStorage = globalThis.localStorage;
globalThis.window.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });

const fam = await import('../src/utils/marketFamilies.js').catch(() => null);
const { AIRCRAFT_TYPES, getAircraftType } = await import('../src/data/aircraft.js');
const { AIRCRAFT_FAMILY, FAMILY_INFO } = await import('../src/data/families.js');
const { GameProvider, freshState } = await import('../src/store/GameContext.jsx');
const Marketplace = (await import('../src/components/Marketplace.jsx')).default;

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${(e.stack || e.message).split('\n').slice(0, 5).join('\n      ')}`); failed++; }
}
const clean = (html) => html.replace(/<!-- -->/g, '').replace(/&amp;/g, '&').replace(/&#x27;/g, "'").replace(/&quot;/g, '"');
const base = (over = {}) => ({
  ...freshState(), phase: 'playing', week: 1, year: 1, cash: 40_000_000, hub: 'JFK', airlineName: 'Test',
  routes: [], cargoRoutes: [], competitors: [], fleet: [], pendingOrders: [], objectives: [], objectivesEnabled: false, ...over,
});
function render(save, prefs = {}) {
  store.clear();
  store.set('market_layout', 'cards');
  for (const [k, v] of Object.entries(prefs)) store.set(k, v);
  store.set('bbae_save_v2', JSON.stringify(save));
  return clean(renderToString(React.createElement(GameProvider, null, React.createElement(Marketplace))));
}
const cardOf = (html, t) => html.includes(`>${t.name}<`) && new RegExp(`aircraft-market-card[\\s\\S]{0,2000}?>${t.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}<`).test(html);

console.log('\nMarket grouped by family\n');

test('the helper exists (utils/marketFamilies.js)', () => {
  assert.ok(fam, 'src/utils/marketFamilies.js is missing');
});

test('every type is in exactly one family, the family table\'s, with its name', () => {
  const groups = fam.groupMarketByFamily(AIRCRAFT_TYPES);
  const seen = new Map();
  for (const g of groups) for (const t of g.types) { assert.ok(!seen.has(t.id), `${t.id} twice`); seen.set(t.id, g.key); }
  assert.equal(seen.size, AIRCRAFT_TYPES.length);
  for (const t of AIRCRAFT_TYPES) if (AIRCRAFT_FAMILY[t.id]) assert.equal(seen.get(t.id), AIRCRAFT_FAMILY[t.id], t.id);
  const b737 = groups.find(g => g.key === 'boeing_737');
  assert.equal(b737.name, FAMILY_INFO.boeing_737.name);
  assert.ok(b737.types.length >= 10);
});

test('families in list order, variants by year of entry into service', () => {
  const groups = fam.groupMarketByFamily(AIRCRAFT_TYPES);
  const firstAt = (g) => Math.min(...g.types.map(t => AIRCRAFT_TYPES.indexOf(t)));
  for (let i = 1; i < groups.length; i++) assert.ok(firstAt(groups[i - 1]) < firstAt(groups[i]), `${groups[i - 1].key} before ${groups[i].key}`);
  for (const g of groups) for (let i = 1; i < g.types.length; i++) assert.ok((g.types[i - 1].eis ?? 9999) <= (g.types[i].eis ?? 9999), `${g.key} order`);
  const names = groups.find(g => g.key === 'boeing_737').types.map(t => t.name);
  assert.ok(names.indexOf('Boeing 737-100') < names.indexOf('Boeing 737-300'));
  assert.ok(names.indexOf('Boeing 737-300') < names.indexOf('Boeing 737-800'));
});

test('Passenger keeps the airliners, Cargo the freighters, All everything', () => {
  for (const t of AIRCRAFT_TYPES) {
    assert.equal(fam.passesMarketKind(t, 'pax'), !t.freighter, t.id);
    assert.equal(fam.passesMarketKind(t, 'cargo'), !!t.freighter, t.id);
    assert.equal(fam.passesMarketKind(t, 'all'), true);
  }
});

test('a tile\'s ranges are its variants\' own figures', () => {
  const g = fam.groupMarketByFamily(AIRCRAFT_TYPES).find(x => x.key === 'boeing_737');
  const s = fam.familySummary(g.types, { leaseOf: t => t.weeklyLease, ownedOf: t => (t.id === 'b737800' ? 3 : 0) });
  const pax = g.types.filter(t => !t.freighter), fr = g.types.filter(t => t.freighter);
  assert.deepEqual(s.seats, [Math.min(...pax.map(t => t.seats)), Math.max(...pax.map(t => t.seats))]);
  assert.deepEqual(s.payload, [Math.min(...fr.map(t => t.payloadTonnes)), Math.max(...fr.map(t => t.payloadTonnes))]);
  assert.deepEqual(s.range, [Math.min(...g.types.map(t => t.range)), Math.max(...g.types.map(t => t.range))]);
  assert.equal(s.count, g.types.length); assert.equal(s.freighters, fr.length); assert.equal(s.owned, 3);
});

const A321 = getAircraftType('a321neo'), CONC = getAircraftType('concorde'), BCF = getAircraftType('b737800bcf') ?? AIRCRAFT_TYPES.find(t => t.freighter && AIRCRAFT_FAMILY[t.id] === 'boeing_737');

const grouped = render(base());
test('grouped by default: a family of several is one tile, its variants\' cards are not on the page', () => {
  assert.match(grouped, /class="market-family-tile"/);
  assert.match(grouped, />Airbus A320 \/ A321</);
  assert.ok(!cardOf(grouped, A321), 'the A321neo card is listed although its family is closed');
  assert.match(grouped, /aria-pressed="true"[^>]*>✓ Group by family/);
});

test('a family of one is its ordinary card', () => {
  assert.ok(cardOf(grouped, CONC), 'Concorde (a family of one) is not a card');
});

const flat = render(base(), { market_grouped: 'off' });
test('"Group by family" off lists every card, as before', () => {
  assert.doesNotMatch(flat, /class="market-family-tile"/);
  assert.ok(cardOf(flat, A321), 'the A321neo card is missing');
  assert.ok(cardOf(flat, CONC));
});

const cargo = render(base(), { market_grouped: 'off', market_kind: 'cargo' });
test('a remembered Cargo choice lists only freighters', () => {
  assert.ok(BCF, 'fixture: a 737 freighter');
  assert.ok(cardOf(cargo, BCF), `${BCF.name} missing under Cargo`);
  assert.ok(!cardOf(cargo, A321), 'an airliner is listed under Cargo');
  assert.match(cargo, /aria-pressed="true"[^>]*>Cargo</);
});

test('the switch is there in an open world, and not in an event world that allows one kind', () => {
  assert.match(grouped, /aria-label="Passenger or cargo aircraft"/);
  const paxOnly = render(base({ eventRules: { aircraft: { types: ['a320neo', 'a321neo'] } } }), { market_kind: 'cargo' });
  assert.doesNotMatch(paxOnly, /aria-label="Passenger or cargo aircraft"/);
  assert.match(paxOnly, />Airbus A320 \/ A321</, 'a remembered Cargo must not empty a passenger-only event market');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
