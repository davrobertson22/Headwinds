// Peak hours fast path (Tailwinds performance work, 29 Nov 2026; ported 9 Dec
// 2026). With nothing timed by the player, the timetable as flown IS the
// automatic par, so every factor is exactly 1 and nothing is parked.
// peakHoursOf now answers that case without building the timetable — the
// Route Planner's "Best aircraft" ranking asked once per candidate type on a
// fresh state copy, and each rebuilt the whole airline's week.
// Pins: it does not read the fleet; its answer equals the full computation's
// on every route and pair, banked or not, across generated airlines and
// months; a timed airline still gets the full computation; local time of day
// is unchanged by the offset cache.
//
//   node --import ./tools/_register-loader.mjs tools/peak-hours-fastpath-test.mjs

import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage ??= { getItem:k=>store.get(k)??null, setItem:(k,v)=>store.set(k,String(v)), removeItem:k=>store.delete(k), clear:()=>store.clear() };

const PH = await import('../packages/engine/src/models/peakHours.js');
const { AIRPORTS, getAirport } = await import('../packages/engine/src/data/airports.js');
const { utcOffsetMinutes } = await import('../packages/engine/src/data/timezones.js');
const { genAirline } = await import('./peak-hours-calibrate.mjs');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${(e.stack || e.message).split('\n').slice(0, 5).join('\n      ')}`); failed++; }
}

const airlines = [1, 2, 3, 4, 5, 6].map((seed) => genAirline(seed, { banks: seed % 2 === 0 }));

test('the generated airlines are peak-hour airlines with routes and nothing timed', () => {
  for (const s of airlines) {
    assert.equal(s.peakHours, true);
    assert.ok(s.routes.length >= 2);
    assert.ok(s.routes.every(r => !r.schedule));
  }
  assert.ok(airlines.some(s => s.hubBanksWorld) && airlines.some(s => !s.hubBanksWorld));
});

test('an untimed airline is answered without building its timetable (the fleet is never read)', () => {
  const s = airlines[1];
  let reads = 0;
  const fleet = new Proxy(s.fleet, { get(t, k, r) { reads++; return Reflect.get(t, k, r); } });
  assert.ok(PH.peakHoursOf({ ...s, fleet }, 6));
  assert.equal(reads, 0, `the fleet was read ${reads} times`);
});

test('the fast answer equals the full computation on every route and pair', () => {
  for (const s of airlines) for (const month of [1, 7]) {
    const fast = PH.peakHoursOf(s, month), full = PH.peakHoursFull(s, month);
    for (const r of s.routes) {
      assert.equal(fast.slotMultFor(r.id), full.slotMultFor(r.id));
      assert.equal(fast.parkingFor(r.id), full.parkingFor(r.id));
      const a = fast.demandFor(r.origin, r.destination), b = full.demandFor(r.origin, r.destination);
      assert.deepEqual([a.business, a.leisure], [b.business, b.leisure]);
      assert.deepEqual(PH.timetableFieldsFor(fast, r.origin, r.destination), PH.timetableFieldsFor(full, r.origin, r.destination));
      assert.equal(PH.peakLandingFee(fast, r.id, 12345), PH.peakLandingFee(full, r.id, 12345));
    }
    for (const [id, f] of full.routes) {
      const g = fast.routes.get(id);
      assert.ok(g, `route ${id} missing`);
      for (const k of ['slotMult', 'parking', 'holdMin', 'business', 'leisure']) assert.equal(g[k], f[k], `${id}.${k}`);
    }
    for (const [id, g] of fast.routes) if (!full.routes.has(id)) {
      assert.deepEqual([g.slotMult, g.parking, g.holdMin, g.business, g.leisure], [1, 0, 0, 1, 1]);
    }
  }
});

test('a timed airline still gets the full computation', () => {
  const s = airlines[0], r0 = s.routes[0];
  const timed = { ...s, routes: s.routes.map(r => r === r0 ? { ...r, schedule: { starts: [6 * 60 + 2 * 24 * 60] } } : r) };
  let reads = 0;
  const fleet = new Proxy(timed.fleet, { get(t, k, rc) { reads++; return Reflect.get(t, k, rc); } });
  const out = PH.peakHoursOf({ ...timed, fleet }, 6);
  assert.ok(reads > 0, 'the timetable was not built');
  assert.equal(out.slotMultFor(r0.id), PH.peakHoursFull(timed, 6).slotMultFor(r0.id));
});

test('local time of day is unchanged by the offset cache, at every airport', () => {
  for (const ap of AIRPORTS) for (const m of [0, 333, 1439, 5000, 10079]) {
    const want = (((Math.round(m + utcOffsetMinutes(getAirport(ap.code))) % 1440) + 1440) % 1440);
    assert.equal(PH.localTod(ap.code, m), want, `${ap.code} @${m}`);
  }
});

test('games without peak hours are untouched', () => {
  assert.equal(PH.peakHoursOf({ ...airlines[0], peakHours: false }, 6), null);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
