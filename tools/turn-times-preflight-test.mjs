// The route pre-flights read THIS airline's turn times, not the module's.
//
//   node --import ./tools/_register-loader.mjs tools/turn-times-preflight-test.mjs
//
// Reported by Read2Much (Discord, 3 Dec 2026): on the lowest turn times the
// planner showed freighters "with spare hours", but the route would not open.
// The block-hour maths reads a module-wide turn table that only the reducer
// loads (setPlayerTurnTimes). The server pre-flights addCargoRouteBlockReason
// (apps/headwinds-server/src/lib/routeBlocks.mjs) BEFORE the reducer, so it
// measured the tail at whatever table the process last held — another
// airline's, usually standard turns — and refused a launch the player's own
// turns fit. Each exported pre-flight now loads the state's own table for the
// call and puts the previous one back.

import assert from 'node:assert/strict';
import { AIRCRAFT_TYPES } from '../src/data/aircraft.js';

const store = new Map();
globalThis.window = globalThis.window ?? {};
globalThis.localStorage = { getItem: k => store.has(k) ? store.get(k) : null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k), clear: () => store.clear() };

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${(e.stack || e.message).split('\n').slice(0, 4).join('\n      ')}`); failed++; }
}

const { freshState, gameReducer } = await import('../src/store/GameContext.jsx');
const sim = await import('../src/utils/simulation.js');
const tt = await import('../src/models/turnTimes.js');
const R = await import('../packages/engine/src/reducer.mjs');
const { getAirport } = await import('../src/data/airports.js');

const dist = (a, b) => sim.distanceKm(getAirport(a), getAirport(b));
const [A, B, C] = ['JFK', 'ORD', 'ATL'];
const base = () => ({ ...freshState(), phase: 'playing', week: 20, year: 1, hub: A, cash: 5e8,
  gates: { [A]: 40, [B]: 40, [C]: 40 }, routes: [], cargoRoutes: [] });

// One tail, its class at the floor turn, filled to just short of the cap so a
// second, 1/wk lane fits at the floor but not at the standard turn.
function fixture(type, addType) {
  const key = tt.turnClassKey(type), { min } = tt.turnLimits(type);
  let st = { ...base(), fleet: [{ id: 't1', typeId: type.id, name: 'T1', tailNumber: 'T1', status: 'idle', ageWeeks: 52, ownershipType: 'owned' }] };
  st = gameReducer(st, { type: 'SET_TURN_TIMES', byClass: { [key]: min } });
  const cap = sim.maxWeeklyBlockHoursFor(st);
  const f = sim.maxFrequency(dist(A, B), type, cap) - 2;
  st = gameReducer(st, { type: addType, aircraftId: 't1', origin: A, destination: B, weeklyFrequency: f, ...(addType === 'ADD_ROUTE' ? { price: 200 } : {}) });
  return st;
}

const freighter = AIRCRAFT_TYPES.find(t => t.id === 'b707320c') ?? AIRCRAFT_TYPES.find(t => t.freighter);
const pax = AIRCRAFT_TYPES.find(t => !t.freighter && t.category === 'Narrow Body' && (t.range ?? 0) > 3000);

test('fixture: the second freight lane fits at the floor turn and not at standard', () => {
  const st = fixture(freighter, 'ADD_CARGO_ROUTE');
  assert.equal(st.cargoRoutes.length, 1, 'first lane did not open');
  const opened = gameReducer(st, { type: 'ADD_CARGO_ROUTE', aircraftId: 't1', origin: A, destination: C, weeklyFrequency: 1 });
  assert.equal(opened.cargoRoutes.length, 2, 'the reducer should accept the second lane');
  tt.setPlayerTurnTimes(null);
  const used = st.cargoRoutes.reduce((s, r) => s + sim.routeBlockHours(r, freighter, r.weeklyFrequency), 0);
  assert.ok(used + sim.weeklyBlockHours(dist(A, C), 1, freighter) > sim.maxWeeklyBlockHoursFor(st), 'fixture fits at standard turns too');
});

test('addCargoRouteBlockReason uses the state\'s turns when the module holds another airline\'s', () => {
  const st = fixture(freighter, 'ADD_CARGO_ROUTE');
  tt.setPlayerTurnTimes(null);   // the server just ticked an airline on standard turns
  const why = R.addCargoRouteBlockReason(st, { origin: A, destination: C, aircraftId: 't1', weeklyFrequency: 1 });
  assert.equal(why, null, `pre-flight refused: ${why}`);
});

test('the pre-flight puts the previous turn table back', () => {
  const st = fixture(freighter, 'ADD_CARGO_ROUTE');
  const other = { byClass: { 'Narrow Body': 70 } };
  tt.setPlayerTurnTimes(other);
  R.addCargoRouteBlockReason(st, { origin: A, destination: C, aircraftId: 't1', weeklyFrequency: 1 });
  assert.deepEqual(tt.playerTurnTable(), other.byClass);
});

test('addRouteBlockReason (passenger) uses the state\'s turns too', () => {
  assert.ok(pax, 'no narrow body in the catalogue');
  const st = fixture(pax, 'ADD_ROUTE');
  assert.equal(st.routes.length, 1, `first route did not open: ${st.error}`);
  tt.setPlayerTurnTimes(null);
  const used = st.routes.reduce((s, r) => s + sim.routeBlockHours(r, pax, r.weeklyFrequency), 0);
  assert.ok(used + sim.weeklyBlockHours(dist(A, C), 1, pax) > sim.maxWeeklyBlockHoursFor(st), 'fixture fits at standard turns too');
  const why = R.addRouteBlockReason(st, { origin: A, destination: C, aircraftId: 't1', weeklyFrequency: 1, price: 200 });
  assert.ok(!/flying hours|block.?hour/i.test(why ?? ''), `pre-flight refused on hours: ${why}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
