// Second bases — the fierce AI tier (packages/engine/src/models/airlineBot.js,
// BOT_TIERS.fierce). Write-up: claude/ai-airlines-tiers.md.
//
// What is pinned here:
//   • the cautious airline never opens a base; fierce differs from it only in that;
//   • planning from a base asks the player's own forecast with that base as the
//     origin — the route ADD_ROUTE will make — and keeps its own rank cache;
//   • an airline with nothing worth an aircraft at home, cash to start one and
//     enough aircraft opens a base at a big airport it already flies to;
//   • aircraft based there fly from there, and a loss there is remembered there;
//   • every tier stays on the player's allow-list and survives a mixed year.
//
//   node --import ./tools/_register-loader.mjs tools/airline-bot-bases-test.mjs
import assert from 'node:assert/strict';
import { createLab, stepLab, botView, botDeps } from './bot-lab/harness.mjs';
import { BOT_TIERS, newBotMemory, runBotTurn, rankOpenRoutes, planTailWeek, gateCostOf } from '../packages/engine/src/models/airlineBot.js';
import { forecastLaunch } from '../packages/engine/src/models/routeFinder.js';
import { getAirport, AIRPORTS } from '../packages/engine/src/data/airports.js';

let passed = 0, failed = 0;
const REAL_RANDOM = Math.random;
const t = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${(e.stack || e.message).split('\n').slice(0, 4).join('\n      ')}`); failed++; }
  finally { Math.random = REAL_RANDOM; }
};
const ALLOWED = new Set([
  'SET_LEASE_AUTO_RENEW', 'SET_LEASE_AUTO_RENEW_OPT_OUT', 'CLOSE_ROUTE', 'REMOVE_GATE', 'BULK_ADJUST_PRICING',
  'SCHEDULE_CHECK', 'HIRE_CREW', 'SET_AUTO_STAFF', 'SET_RESERVE_TARGET', 'RELEASE_CREW', 'ADD_GATE', 'ADD_ROUTE', 'RETIRE_AIRCRAFT', 'ORDER_AIRCRAFT', 'TAKE_LOAN',
]);
const clone = (x) => JSON.parse(JSON.stringify(x));
const seeded = (s) => { let a = s >>> 0; return () => { a = a + 0x6D2B79F5 | 0; let x = Math.imul(a ^ a >>> 15, 1 | a); x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x; return ((x ^ x >>> 14) >>> 0) / 4294967296; }; };
const turn = (state, memory, tier, params = null) => { Math.random = seeded(7); try { return runBotTurn(state, memory, { ...botDeps, tier, params }); } finally { Math.random = REAL_RANDOM; } };
const absWeek = (s) => (s.year - 1) * 52 + s.week;
const big = (code) => ['mega', 'major'].includes(getAirport(code)?.tier);

console.log('running the fixture world (3 bots, 40 weeks)…');
const lab = createLab({ world: 'modern', bots: 3, seed: 'airline-bot-test' });
for (let w = 0; w < 40; w++) await stepLab(lab);
const grown = await botView(lab, lab.airlines[0]);
const grownMem = clone(lab.memory[lab.airlines[0].id]);
const hub = grown.hub;
// A big airport the airline flies to: the base the tests plan from.
const dests = [...new Set(grown.routes.map((r) => (r.origin === hub ? r.destination : r.origin)))];
const base = dests.find(big);

console.log('\nthe tier');
await t('the cautious tier opens no base; fierce is the cautious manager plus bases, nothing else', () => {
  assert.equal(BOT_TIERS.cautious.maxBases, 0);
  const F = BOT_TIERS.fierce;
  assert.ok(F.maxBases > 0);
  for (const [k, v] of Object.entries(BOT_TIERS.cautious)) {
    if (/^(maxBases|base[A-Z])/.test(k)) continue;
    assert.deepEqual(F[k], v, `fierce changes ${k}: ${JSON.stringify(v)} → ${JSON.stringify(F[k])}`);
  }
});

console.log('\nplanning from a base');
await t('fixture: the airline flies to a big airport', () => assert.ok(base, `no mega/major destination among ${dests.join(',')}`));
await t('a base\'s routes are what the Route Finder says from that base, less its gates and hangar weeks', () => {
  const tail = { ...grown.fleet[0], id: 'probe-tail' };
  const rows = rankOpenRoutes(grown, tail, newBotMemory(), BOT_TIERS.fierce, { base });
  assert.ok(rows.length > 0, `nothing open from ${base}`);
  const used = {}; for (const r of [...grown.routes, ...(grown.cargoRoutes ?? [])]) for (const c of new Set(r.stops ?? [r.origin, r.destination])) used[c] = (used[c] ?? 0) + (r.weeklyFrequency ?? 0);
  for (const r of rows.slice(0, 3)) {
    const f = forecastLaunch(grown, { origin: base, destination: r.code, aircraft: tail, frameLease: 0, weeklyFrequency: r.freq, ticketPrice: r.ticketPrice });
    const want = Math.round(f.netProfit * BOT_TIERS.fierce.availability - gateCostOf(grown, used, r.code, r.freq, base));
    assert.equal(r.profit, want, `${base}→${r.code}`);
    assert.ok(!grown.routes.some((x) => [x.origin, x.destination].sort().join() === [base, r.code].sort().join()), `${base}→${r.code} is already flown`);
  }
});
await t('each base keeps its own ranking; the hub\'s is untouched', () => {
  const tail = { ...grown.fleet[0], id: 'probe-tail' };
  const mem = newBotMemory();
  rankOpenRoutes(grown, tail, mem, BOT_TIERS.fierce);
  const homeRows = JSON.stringify(mem.ranks[tail.typeId]);
  rankOpenRoutes(grown, tail, mem, BOT_TIERS.fierce, { base });
  assert.ok(mem.ranks[`${tail.typeId}@${base}`], 'no ranking kept for the base');
  assert.equal(JSON.stringify(mem.ranks[tail.typeId]), homeRows, 'the base overwrote the hub\'s ranking');
  const plan = planTailWeek(grown, tail, mem, BOT_TIERS.fierce, { base });
  assert.equal(plan.base, base);
});

console.log('\nopening a base');
// A working airline that has run out of markets at home: every route proven and
// paying, every aircraft busy, plenty of cash — and every market from the hub
// already flown or left alone.
const flying = grown.fleet.filter((a) => grown.routes.some((r) => r.aircraftId === a.id));
const healthy = { ...grown, cash: 5e8, pendingOrders: [], fleet: flying, routes: grown.routes.map((r) => ({ ...r, weeksOpen: 30 })),
  lastReport: { ...grown.lastReport, routeResults: grown.lastReport.routeResults.map((rr) => ({ ...rr, profit: 400_000, loadFactor: 0.8 })) } };
const homeShut = Object.fromEntries(AIRPORTS.map((a) => [a.code, absWeek(grown) + 500]));
const dryMem = { ...clone(grownMem), skip: homeShut, ranks: {}, full: Object.fromEntries(grown.fleet.map((a) => [a.id, absWeek(grown) + 9])), dryWeeks: BOT_TIERS.fierce.baseAfterWeeks - 1 };
const small = { baseMinFleet: 1 };     // the fixture airline is younger than a real one would be
await t('dry at home with cash to spare: fierce opens a base at a big airport it flies to; cautious does not', () => {
  const f = turn(healthy, clone(dryMem), 'fierce', small);
  assert.equal((f.memory.bases ?? []).length, 1, `no base: ${f.refused.map((x) => x.why).join(' | ')}`);
  const b = f.memory.bases[0];
  assert.ok(dests.includes(b) && big(b) && b !== hub, `${b} is not a big airport it flies to`);
  assert.ok(f.notes.some((n) => n.note === 'base' && n.code === b));
  const c = turn(healthy, clone(dryMem), 'cautious', small);
  assert.ok(!(c.memory.bases ?? []).length, 'the cautious tier opened a base');
});
await t('not before it has been dry long enough, not with too few aircraft, and not twice in `baseEvery` weeks', () => {
  assert.ok(!(turn(healthy, { ...clone(dryMem), dryWeeks: 0 }, 'fierce', small).memory.bases ?? []).length, 'opened on the first dry week');
  assert.ok(!(turn(healthy, clone(dryMem), 'fierce', { baseMinFleet: healthy.fleet.length + 1 }).memory.bases ?? []).length, 'opened below baseMinFleet');
  const f = turn(healthy, clone(dryMem), 'fierce', small);
  const again = turn({ ...f.state, cash: 5e8 }, { ...f.memory, dryWeeks: 99 }, 'fierce', small);
  assert.equal(again.memory.bases.length, 1, 'opened a second base the next week');
});
await t('an aircraft with nothing at home flies from the base: every route it opens starts there', () => {
  // A young owned aircraft (no rent, little upkeep), at whichever big destination
  // its week would pay best — the fixture airline's own tails are old IL-18s.
  const spare = { ...healthy.fleet[0], id: 'spare-tail', ownershipType: 'owned', ageWeeks: 0, weeklyLease: 0 };
  const st = { ...healthy, fleet: [...healthy.fleet, spare] };
  const at = dests.filter(big).map((b) => ({ b, p: planTailWeek(st, spare, newBotMemory(), BOT_TIERS.fierce, { base: b }).profit })).sort((x, y) => y.p - x.p)[0].b;
  const mem = { ...clone(dryMem), dryWeeks: 0, bases: [at], full: { ...dryMem.full } };
  const r = turn(st, mem, 'fierce');
  const adds = r.actions.filter((a) => a.type === 'ADD_ROUTE');
  assert.ok(adds.length > 0, `no route opened: ${r.refused.map((x) => x.why).join(' | ')}`);
  for (const a of adds) assert.equal(a.origin, at, `a route from ${a.origin}, not the base`);
  assert.ok(adds.some((a) => a.aircraftId === 'spare-tail'));
  for (const a of r.actions.filter((x) => x.type === 'ADD_GATE')) assert.ok([at, ...adds.map((x) => x.destination)].includes(a.airportCode));
});
await t('a loss at a base is remembered against that base, and its gates stay', () => {
  const spare = { ...healthy.fleet[0], id: 'spare-tail' };
  const far = AIRPORTS.find((a) => a.code !== base && a.code !== hub && !dests.includes(a.code) && a.tier === 'major').code;
  const r0 = { ...healthy.routes[0], id: 'base-route', origin: base, destination: far, aircraftId: 'spare-tail', weeksOpen: 40, stops: [base, far] };
  const st = { ...healthy, fleet: [...healthy.fleet, spare], routes: [...healthy.routes, r0], gates: { ...healthy.gates, [base]: (healthy.gates?.[base] ?? 0) + 1, [far]: 1 },
    lastReport: { ...healthy.lastReport, routeResults: [...healthy.lastReport.routeResults, { routeId: 'base-route', profit: -500_000, loadFactor: 0.4, passengers: 100 }] } };
  const mem = { ...clone(dryMem), dryWeeks: 0, bases: [base], loss: { 'base-route': BOT_TIERS.fierce.lossWeeks } };
  const r = turn(st, mem, 'fierce');
  assert.ok(r.actions.some((a) => a.type === 'CLOSE_ROUTE' && a.routeId === 'base-route'), 'the losing route was not closed');
  assert.ok(r.memory.skip[`${base}>${far}`] > absWeek(st), 'the loss was not remembered against the base');
  assert.ok(!r.actions.some((a) => a.type === 'REMOVE_GATE' && a.airportCode === base), 'gave up a gate at its own base');
});

console.log('\nplays fair and survives');
await t('a mixed world (cautious, fierce) for a year: allow-list only, nobody bankrupt, everyone flying', async () => {
  const mix = createLab({ world: 'modern', bots: 2, tier: 'cautious,fierce', seed: 'bases-test' });
  for (let w = 0; w < 52; w++) await stepLab(mix);
  for (const k of new Set(mix.journal.map((j) => j.type))) assert.ok(ALLOWED.has(k), `issued ${k}`);
  for (const a of mix.airlines) {
    assert.equal(a.status, 'ACTIVE', `${a.tier} went bankrupt in week ${a.bankruptWeek}`);
    assert.ok(a.state.fleet.length > 0 && a.state.routes.length > 0, `${a.tier} has no fleet or routes`);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
