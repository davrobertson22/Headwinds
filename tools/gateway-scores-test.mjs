// Gateway scores: how transit-heavy each airport is (models/demand.js).
//
// Until December 2026 only 13 airports had a score and everything else fell
// back to 0.20, so Doha, one of the world's biggest transfer hubs, scored like
// a mid-sized local airport, and so did Addis Ababa, Panama City, Abu Dhabi,
// Atlanta and Charlotte. This pins the reviewed table so a hub cannot quietly
// slip back to the default.

import assert from 'node:assert/strict';
import { AIRPORT_GATEWAY_SCORES as G } from '../packages/engine/src/models/demand.js';
import { getAirport } from '../packages/engine/src/data/airports.js';

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${e.message}`); failed++; }
}

test('every scored airport exists and scores between 0.2 and 0.9', () => {
  for (const [code, s] of Object.entries(G)) {
    assert.ok(getAirport(code), `${code} is not in the airport table`);
    assert.ok(s > 0.2 && s <= 0.9, `${code} scores ${s}`);
  }
});

test('the big transfer hubs are major gateways', () => {
  for (const code of ['DXB', 'DOH', 'SIN', 'AMS', 'FRA', 'HKG', 'ADD', 'PTY', 'AUH', 'IST', 'ATL', 'CLT', 'DFW']) {
    assert.ok((G[code] ?? 0.2) >= 0.5, `${code} should be a major gateway (0.50+), got ${G[code] ?? 'default 0.20'}`);
  }
});

test('Doha sits with Dubai at the top', () => {
  assert.equal(G.DOH, G.DXB);
});

test('mostly-local airports stay below the major-gateway line', () => {
  for (const code of ['JFK', 'LAX', 'HND', 'JED', 'SYD', 'MEL']) {
    assert.ok(G[code] < 0.5, `${code} is mostly O&D traffic`);
  }
});

console.log(`\n  ${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
