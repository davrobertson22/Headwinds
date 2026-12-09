// Connections geometry memo (Tailwinds perf profile 29 Nov 2026, Finding 2;
// ported 9 Dec 2026).
//
// In market-development worlds (every new game) the own-metal connections pass
// could not use its memo, because each pair's demand is scaled by that week's
// market level D. So every tick and every planner projection walked every pair
// of spokes at every hub: 1.4 million pairs at a 1,672-spoke hub, ~1 s a call.
// Now the part that does not move week to week (which pairs survive the
// circuity test, their distance and gravity demand) is remembered per hub spoke
// list, and D is applied to the survivors each call from the stored table.
//
// Pins: the memoised selection equals the direct one, candidate for candidate,
// capped and uncapped, with metro pairs, after D and frequencies move, at a
// metro hub, and with tag services; whole connection lists agree; the memo is
// actually used; a demand-model change is not served stale geometry.
//
//   node --import ./tools/_register-loader.mjs tools/own-metal-geometry-memo-test.mjs

import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = { getItem:k=>store.get(k)??null, setItem:(k,v)=>store.set(k,String(v)), removeItem:k=>store.delete(k), clear:()=>store.clear() };

const N = await import('../packages/engine/src/models/network.js');
const MD = await import('../packages/engine/src/models/marketDev.js');
const { AIRPORTS } = await import('../packages/engine/src/data/airports.js');
const { metroPairKeyOf } = await import('../packages/engine/src/data/metros.js');
const { setDemandModel, getDemandModel, DEMAND_MODEL_CLASSIC, DEMAND_MODEL_LATEST } = await import('../packages/engine/src/utils/market.js');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${(e.stack || e.message).split('\n').slice(0, 5).join('\n      ')}`); failed++; }
}

let seed = 7;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const byPop = AIRPORTS.map(a => a.code).sort((a, b) => (AIRPORTS.find(x => x.code === b).population ?? 0) - (AIRPORTS.find(x => x.code === a).population ?? 0));
const spokesFor = (hub, n, tags = false) => byPop.filter(c => c !== hub).slice(0, n)
  .concat(hub === 'LHR' ? [] : ['LHR'])
  .map((spoke, i) => ({ spoke, freq: 3 + (i % 11), price: 200 + i, tagParents: new Set(tags && i % 9 === 0 ? ['tag' + (i % 4)] : []) }));
/** A stored D table over pairs among the spokes (metro pairs included). */
function table(spokes, share = 0.15) {
  const pairs = {};
  const codes = spokes.map(s => s.spoke).concat(['LGA', 'EWR', 'LGW', 'STN', 'HND', 'ORY']);
  for (let i = 0; i < codes.length; i++) for (let j = i + 1; j < codes.length; j++) {
    if (rnd() < share) { const d = 0.7 + rnd() * 0.6; pairs[metroPairKeyOf(codes[i], codes[j])] = { d, t: d }; }
  }
  return pairs;
}
const publish = (pairs) => MD.setMarketDev({ marketDevWorld: true, marketDev: { pairs } });
const strip = (list) => list.map(c => [c.a.spoke, c.b.spoke, c.origin, c.dest, c.odDemand, c.score, c.n, c.i, c.j]);
function both(hub, spokes, limit, perSpoke) {
  N.setOwnMetalCutMemo(false);
  const direct = strip(N.selectOwnMetalMarkets(hub, spokes, limit, perSpoke));
  N.setOwnMetalCutMemo(true);
  const memo = strip(N.selectOwnMetalMarkets(hub, spokes, limit, perSpoke));
  return { direct, memo };
}

const LHR300 = spokesFor('LHR', 300);
publish(table(LHR300));

test('capped (150 + 2 per spoke): memoised selection equals the direct one', () => {
  const { direct, memo } = both('LHR', LHR300, N.MAX_OWN_METAL_ODS_PER_HUB, N.OWN_METAL_MARKETS_PER_SPOKE);
  assert.ok(direct.length > 150);
  assert.deepEqual(memo, direct);
});

test('uncapped: memoised selection equals the direct one', () => {
  const { direct, memo } = both('LHR', LHR300.slice(0, 120), Infinity, 0);
  assert.ok(direct.length > 1000);
  assert.deepEqual(memo, direct);
});

test('the memo is used: a second call on the same spoke list builds no geometry', () => {
  N.setOwnMetalCutMemo(true);
  N.selectOwnMetalMarkets('LHR', LHR300, 150, 2);
  const before = N.ownMetalGeometryStats();
  N.selectOwnMetalMarkets('LHR', LHR300, 150, 2);
  const after = N.ownMetalGeometryStats();
  assert.equal(after.builds, before.builds);
  assert.equal(after.hits, before.hits + 1);
});

test('after D and frequencies move, the memo still matches the direct selection', () => {
  publish(table(LHR300, 0.3));
  const moved = LHR300.map((s, i) => ({ ...s, freq: i % 5 === 0 ? 1 : s.freq * 2 }));
  const { direct, memo } = both('LHR', moved, 150, 2);
  assert.deepEqual(memo, direct);
  publish({});
  const empty = both('LHR', moved, 150, 2);
  assert.deepEqual(empty.memo, empty.direct);
});

test('a metro hub (JFK, with LGA and EWR among the spokes) matches', () => {
  const s = spokesFor('JFK', 250);
  assert.ok(s.some(x => x.spoke === 'LGA') || s.some(x => x.spoke === 'EWR'));
  publish(table(s));
  const { direct, memo } = both('JFK', s, 150, 2);
  assert.deepEqual(memo, direct);
});

test('spokes with tag services fall back and still match', () => {
  const s = spokesFor('LHR', 200, true);
  publish(table(s));
  const { direct, memo } = both('LHR', s, 150, 2);
  assert.deepEqual(memo, direct);
});

test('whole connection lists agree, memo on and off', () => {
  const routes = LHR300.slice(0, 200).map((x, i) => ({ id: 'r' + i, origin: 'LHR', destination: x.spoke, weeklyFrequency: x.freq, ticketPrice: x.price, aircraftId: 'a' + i }))
    .concat([{ id: 'j1', origin: 'JFK', destination: 'BOS', weeklyFrequency: 14, ticketPrice: 150, aircraftId: 'b1' },
             { id: 'j2', origin: 'JFK', destination: 'ORD', weeklyFrequency: 14, ticketPrice: 180, aircraftId: 'b2' }]);
  publish(table(LHR300));
  const opts = { hubs: { LHR: { tier: 1 }, JFK: { tier: 1 } }, perHubLimit: N.MAX_OWN_METAL_ODS_PER_HUB };
  N.setOwnMetalCutMemo(false);
  const off = JSON.stringify(N.buildOwnMetalConnections(routes, {}, false, opts));
  N.setOwnMetalCutMemo(true);
  N.buildOwnMetalConnections(routes, {}, false, opts);
  const on = JSON.stringify(N.buildOwnMetalConnections(routes, {}, false, opts));
  assert.equal(on, off);
});

test('outside a market-development world nothing changes', () => {
  MD.setMarketDev({});
  const { direct, memo } = both('LHR', LHR300, 150, 2);
  assert.deepEqual(memo, direct);
});

test('a server-sized world: 20 airlines\' hubs all stay remembered from one week to the next', () => {
  publish(table(LHR300));
  N.setOwnMetalCutMemo(true);
  const hubs = ['LHR', 'JFK', 'CDG', 'FRA', 'DXB', 'SIN', 'HND', 'LAX', 'ORD', 'AMS', 'MAD', 'IST', 'DOH', 'HKG', 'SYD', 'YYZ', 'GRU', 'MEX', 'ICN', 'BKK'];
  const lists = hubs.map((h, k) => [h, spokesFor(h, 60 + k * 5)]);
  for (const [h, sp] of lists) N.selectOwnMetalMarkets(h, sp, 150, 2);    // week 1 builds
  const b0 = N.ownMetalGeometryStats().builds, h0 = N.ownMetalGeometryStats().hits;
  for (const [h, sp] of lists) N.selectOwnMetalMarkets(h, sp, 150, 2);    // week 2 hits
  assert.equal(N.ownMetalGeometryStats().builds, b0, 'nothing rebuilt');
  assert.equal(N.ownMetalGeometryStats().hits, h0 + hubs.length);
  assert.ok(N.ownMetalGeometryCount() >= hubs.length);
});

test('a demand-model change is not served stale geometry', () => {
  publish(table(LHR300));
  N.setOwnMetalCutMemo(true);
  const model = getDemandModel();
  N.selectOwnMetalMarkets('LHR', LHR300, 150, 2);
  const b0 = N.ownMetalGeometryStats().builds;
  setDemandModel(model === DEMAND_MODEL_CLASSIC ? DEMAND_MODEL_LATEST : DEMAND_MODEL_CLASSIC);
  assert.notEqual(getDemandModel(), model);
  N.selectOwnMetalMarkets('LHR', LHR300, 150, 2);
  assert.equal(N.ownMetalGeometryStats().builds, b0 + 1, 'geometry rebuilt under the other model');
  const { direct, memo } = both('LHR', LHR300, 150, 2);
  assert.deepEqual(memo, direct);
  setDemandModel(model);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
