// Lookup caches from the 29 Nov 2026 performance profile. Each must give the
// answer the uncached code gave: getAircraftType (indexed, was a linear find),
// crewScaleFor (remembered per type), metroPairKeyOf (string compare, was
// [a, b].sort().join('-')).
//
//   node --import ./tools/_register-loader.mjs tools/lookup-cache-test.mjs

import assert from 'node:assert/strict';

const { AIRCRAFT_TYPES, getAircraftType } = await import('../packages/engine/src/data/aircraft.js');
const { crewScaleFor, crewScaleUncached, LABOR_GROUPS } = await import('../packages/engine/src/data/labor.js');
const { metroPairKeyOf, metroPrimary } = await import('../packages/engine/src/data/metros.js');
const { AIRPORTS } = await import('../packages/engine/src/data/airports.js');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${(e.stack || e.message).split('\n').slice(0, 5).join('\n      ')}`); failed++; }
}

test('getAircraftType returns the same object find() did, for every id and for unknowns', () => {
  for (const t of AIRCRAFT_TYPES) assert.equal(getAircraftType(t.id), AIRCRAFT_TYPES.find(a => a.id === t.id), t.id);
  for (const bad of [undefined, null, '', 'nope', 7, 'A320NEO']) assert.equal(getAircraftType(bad), AIRCRAFT_TYPES.find(a => a.id === bad));
});

test('crewScaleFor equals the uncached figure for every type and group, asked twice', () => {
  const groups = LABOR_GROUPS.map(g => g.id);
  assert.ok(groups.length >= 4);
  for (let pass = 0; pass < 2; pass++) {
    for (const t of AIRCRAFT_TYPES) for (const g of [...groups, 'unknownGroup']) {
      assert.equal(crewScaleFor(g, t), crewScaleUncached(g, t), `${t.id}/${g}`);
    }
  }
  assert.equal(crewScaleFor('pilots', null), 1);
  assert.equal(crewScaleFor('pilots', undefined), 1);
});

test('crewScaleFor tells two type objects apart even with the same id (a modded copy)', () => {
  const base = getAircraftType('a320neo');
  const bigger = { ...base, seats: 400 };
  assert.equal(crewScaleFor('cabinCrew', base), crewScaleUncached('cabinCrew', base));
  assert.equal(crewScaleFor('cabinCrew', bigger), crewScaleUncached('cabinCrew', bigger));
  assert.notEqual(crewScaleFor('cabinCrew', bigger), crewScaleFor('cabinCrew', base));
});

test('metroPairKeyOf builds exactly the old key for every airport against a spread of others', () => {
  const codes = AIRPORTS.map(a => a.code);
  const sample = codes.filter((_, i) => i % 37 === 0).concat(['JFK', 'LGA', 'EWR', 'LHR', 'LGW', 'NRT', 'HND']);
  for (const a of codes) for (const b of sample) {
    assert.equal(metroPairKeyOf(a, b), [metroPrimary(a), metroPrimary(b)].sort().join('-'), `${a}/${b}`);
  }
  assert.equal(metroPairKeyOf('JFK', 'JFK'), [metroPrimary('JFK'), metroPrimary('JFK')].sort().join('-'));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
