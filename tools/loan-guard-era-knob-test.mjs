// loan-guard-era-knob-test.mjs — the TAKE_LOAN guard must price collateral at
// THIS airline's calendar year, not whatever the last reducer call left behind.
//
// WHY THIS EXISTS (Read2Much, Discord, Nov 2026: "borrowing 94.69M out of a
// 94.7M allowance but it won't let me").
//
//   eraPurchasePrice() reads a module knob (_eraPriceYear) that only the
//   reducer sets, from the state it is reducing. The server guard runs BEFORE
//   the reducer, against the same shared process — so it priced the player's
//   fleet at the previous airline's calendar year (another world, or null =
//   catalogue). Finance showed one ceiling, the guard enforced another, and the
//   player was refused a loan inside the figure on screen. The reverse error
//   (guard looser than the reducer) is the same bug.
//
//   node tools/loan-guard-era-knob-test.mjs

import assert from 'node:assert/strict';
import { freshState } from '../packages/engine/src/reducer.mjs';
import { AIRCRAFT_TYPES, setEraPriceYear, eraPriceScale } from '../packages/engine/src/data/aircraft.js';
import { borrowingCapacity, AIRCRAFT_LOAN_ID } from '../packages/engine/src/data/credit.js';
import { calendarYear } from '../packages/engine/src/utils/simulation.js';
import { guardDecision } from '../apps/headwinds-server/src/lib/decisionGuard.mjs';

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${(e.stack || e.message).split('\n').slice(0, 3).join('\n      ')}`); failed++; }
}

const YEAR = 1975;
const type = AIRCRAFT_TYPES.find(t => t.purchasePrice > 0 && eraPriceScale(t, YEAR) !== 1);
assert.ok(type, 'no era-priced aircraft type found');

const base = freshState();
const state = {
  ...base, startYear: YEAR, year: 1, cash: 500_000_000, loans: [],
  fleet: Array.from({ length: 6 }, (_, i) => ({ id: `t${i}`, typeId: type.id, ownershipType: 'owned', status: 'active', ageWeeks: 0 })),
};
assert.equal(calendarYear(state), YEAR);

setEraPriceYear(YEAR);
const truth = borrowingCapacity(state, AIRCRAFT_LOAN_ID);
setEraPriceYear(null);
const stale = borrowingCapacity(state, AIRCRAFT_LOAN_ID);
assert.notEqual(truth, stale, 'fixture does not exercise era pricing');

const take = (principal) => guardDecision('TAKE_LOAN', { productId: AIRCRAFT_LOAN_ID, principal }, state);

for (const knob of [null, 2026, 1950]) {
  test(`guard allows the full on-screen capacity with a stale knob (${knob})`, () => {
    setEraPriceYear(knob);
    assert.doesNotThrow(() => take(truth));
  });
  test(`guard refuses $1k over capacity with a stale knob (${knob})`, () => {
    setEraPriceYear(knob);
    assert.throws(() => take(truth + 1000), /borrowing capacity/);
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
