// The store card must quote the aircraft the player actually receives.
//
// Reported in Discord 2026-08-26 (Kat the Fox): the 737-400 costs MORE than the
// 737-700 while the card showed it as the more efficient aircraft — 94/100 vs
// 92/100 seat efficiency, $51.0K/wk maintenance vs $45.0K. Both halves of that
// card were misleading:
//
//   * A CFM56-3 Classic cannot out-efficiency a CFM56-7B NG. The -400 was
//     entered at 406.25 L/100km against the -700's 341, which over 189 seats vs
//     149 made the older, thirstier airframe read as 2.15 L/seat against 2.29 —
//     backwards. Real per-hour burn is ~10% the other way.
//   * `baseMaintenancePerWk` is the FACTORY-FRESH rate. An out-of-production
//     type arrives `deliveredAgeWeeks` old and therefore bills
//     maintenanceMultiplier(deliveredAgeWeeks) x base from its first week — 1.5x
//     for the 10y-old -400 against 1.18x for the 6y-old -700. The card printed
//     the base for both, hiding the single largest running-cost difference
//     between the two aircraft it was inviting the player to compare.
//
// The contract: seat efficiency ranks generations correctly, and every screen
// that quotes a weekly maintenance figure for a type the player has not bought
// yet quotes the DELIVERED figure, with the delivered age stated next to it.
//
//   node --import ./tools/_register-loader.mjs tools/delivered-age-card-test.mjs

import assert from 'node:assert/strict';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { AIRCRAFT_TYPES, seatEfficiency, efficiencyScore, eraPurchasePrice, eraWeeklyLease } from '../src/data/aircraft.js';
import { formatMoney, maintenanceMultiplier } from '../src/utils/simulation.js';

const store = new Map();
globalThis.window = globalThis.window ?? {};
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  clear: () => store.clear(),
};

let passed = 0, failed = 0;
function test(name, fn) {
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      throw new Error('test bodies must be synchronous — an async body is never awaited here');
    }
    console.log(`  ✓ ${name}`); passed++;
  } catch (e) {
    console.log(`  ✗ ${name}\n      ${(e.stack || e.message).split('\n').slice(0, 4).join('\n      ')}`);
    failed++;
  }
}
function section(t) { console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 62 - t.length))}`); }

const { GameProvider } = await import('../src/store/GameContext.jsx');
const Marketplace = (await import('../src/components/Marketplace.jsx')).default;

const get = (id) => AIRCRAFT_TYPES.find(t => t.id === id);
const deliveredMaint = (t) =>
  Math.round((t.baseMaintenancePerWk ?? 0) * maintenanceMultiplier(t.deliveredAgeWeeks ?? 0));

/** The slice of markup belonging to one aircraft's card. */
function cardFor(html, name) {
  const i = html.indexOf(name);
  assert.notEqual(i, -1, `${name} never rendered — this suite would prove nothing`);
  return html.slice(i, i + 6000);
}

console.log('\nStore cards quote the delivered aircraft, not a factory-fresh fiction\n');

// ── 1. The data ──────────────────────────────────────────────────────────────
section('1. Seat efficiency ranks generations the right way round');

test('the CFM56-3 Classic burns more per aircraft than the CFM56-7B NG', () => {
  // Compare LIKE FOR LIKE. The -400 and the -800 are the same fuselage at the same
  // 189-seat exit limit, so the generation gap shows up cleanly: published block
  // fuel is ~2,600 kg/h against ~2,500, i.e. the Classic burns about 4% more.
  //
  // Do NOT compare the -400 to the -700 here. That is a SIZE comparison wearing a
  // generation costume: 189 seats against 149. In real life the bigger Classic
  // genuinely does beat the smaller NG per seat (13.76 vs 15.44 kg/seat/h) because
  // bigger aircraft always carry seats more cheaply. Asserting otherwise is what
  // pushed this entry to 440 L/100km on 2026-08-26 — 14% above the real figure and
  // the worst outlier in the 737 table, when every other Classic sits within 1%.
  const classic = get('b737400'), ng = get('b737800');
  assert.equal(classic.seats, ng.seats, 'the like-for-like premise of this test');
  assert.ok(classic.fuelBurnPer100km > ng.fuelBurnPer100km,
    `the Classic must burn more: -400 ${classic.fuelBurnPer100km} vs -800 ${ng.fuelBurnPer100km}`);
  const gap = classic.fuelBurnPer100km / ng.fuelBurnPer100km - 1;
  assert.ok(gap > 0.02 && gap < 0.08,
    `-400 burns ${(gap * 100).toFixed(1)}% more than the -800; the real gap is ~4%, and a `
    + 'number outside 2-8% is either flattering the Classic or punishing it to force a ranking');
});

test('the -800 out-efficiencies the Classic it replaced, seat for seat', () => {
  assert.ok(seatEfficiency(get('b737800')) < seatEfficiency(get('b737400')));
});

test('no 737 Classic is described to the player as Next-Generation metal, or vice versa', () => {
  const wrong = [];
  for (const [id, want] of [['b737300', 'classic'], ['b737400', 'classic'], ['b737500', 'classic'],
                            ['b737700', 'next-generation'], ['b737900er', 'next-generation']]) {
    const d = (get(id).description || '').toLowerCase();
    const other = want === 'classic' ? 'next-generation' : 'classic';
    if (d.includes(other)) wrong.push(`${get(id).name} calls itself ${other}`);
  }
  assert.deepEqual(wrong, []);
});

section('2. A used delivery bills more than base from its first week');

test('the 737-400 arrives 10y old and therefore bills 1.5x base', () => {
  const t = get('b737400');
  assert.equal(t.deliveredAgeWeeks, 520);
  assert.equal(maintenanceMultiplier(520), 1.5);
  assert.ok(deliveredMaint(t) > t.baseMaintenancePerWk);
});

test('every out-of-production passenger type bills above its base on delivery', () => {
  const flat = AIRCRAFT_TYPES
    .filter(t => !t.freighter && (t.deliveredAgeWeeks ?? 0) > 0)
    .filter(t => deliveredMaint(t) <= t.baseMaintenancePerWk)
    .map(t => t.name);
  assert.deepEqual(flat, []);
});

// ── 3. The screen ────────────────────────────────────────────────────────────
section('3. The card the player actually reads');

store.set('market_layout', 'cards');
store.set('market_grouped', 'off');   // every card on the page (grouping has its own test: market-families-test)
const cards = renderToString(React.createElement(GameProvider, null, React.createElement(Marketplace)));

test('the 737-400 card quotes maintenance as delivered, not factory-fresh', () => {
  const card = cardFor(cards, 'Boeing 737-400');
  const t = get('b737400');
  assert.ok(card.includes(formatMoney(deliveredMaint(t))),
    `the card must quote ${formatMoney(deliveredMaint(t))}/wk — what a fresh delivery bills`);
  assert.ok(!card.includes(`>${formatMoney(t.baseMaintenancePerWk)}<`),
    `the card still prints the factory-fresh ${formatMoney(t.baseMaintenancePerWk)}, `
    + 'which no player will ever be charged for this type');
});

test('the card says out loud how old the airframe arrives', () => {
  const card = cardFor(cards, 'Boeing 737-400');
  assert.ok(/out of production/i.test(card), 'no out-of-production notice');
  assert.ok(/10 years old/.test(card), 'the delivered age is not stated in years');
});

test('an in-production type carries no used-airframe notice', () => {
  const card = cardFor(cards, 'Boeing 737 MAX 8');
  assert.equal(get('b737max8').deliveredAgeWeeks ?? 0, 0);
  assert.ok(!/out of production/i.test(card),
    'a factory-fresh MAX 8 is being sold to the player as used metal');
});

test('the two aircraft the report compared now disclose their age gap', () => {
  assert.ok(/10 years old/.test(cardFor(cards, 'Boeing 737-400')));
  assert.ok(/6 years old/.test(cardFor(cards, 'Boeing 737-700')));
});

section('4. The comparison table agrees with the cards');

store.set('market_layout', 'table');
store.set('market_grouped', 'off');   // every card on the page (grouping has its own test: market-families-test)
const table = renderToString(React.createElement(GameProvider, null, React.createElement(Marketplace)));

test('the table has an age column and fills it in', () => {
  assert.ok(table.includes('>Age<') || />Age(<|\s)/.test(table), 'no Age column header');
  assert.ok(table.includes('10y used'), 'the 737-400 row does not report its delivered age');
  assert.ok(table.includes('new'), 'in-production types are not marked new');
});

test('the table quotes the same delivered maintenance the card does', () => {
  const t = get('b737400');
  assert.ok(table.includes(formatMoney(deliveredMaint(t))),
    'the table and the card disagree about what this aircraft costs to maintain');
});

section('5. The efficiency bar says what it actually measures');

// Reported in Discord 2026-08-27 (Kat the Fox again): "hey wait a minute" — the
// 767-300ER shows 95/100 on the store card's efficiency bar against the 737-800's
// 94, and bills $210.0K/wk maintenance against $68.0K. Both numbers were right.
// The bar was mislabelled: seatEfficiency() is fuelCostPerKm/seats and NOTHING
// else, printed under the heading "Seat efficiency" as "$2.90/seat/100km", which
// reads as a total cost per seat. Fuel is roughly half the picture and the half
// that flatters old widebodies, so the bar and the maintenance pill appeared to
// contradict each other. The fix is honest labelling plus the missing half:
// "Fuel per seat", and a Maint/seat (Maint/tonne for freighters) pill beside it.

const maintPer = (t) =>
  deliveredMaint(t) / (t.freighter ? (t.payloadTonnes || 1) : (t.seats || 1));

test('seatEfficiency() is fuel-only — maintenance does not move it', () => {
  const t = get('b767300');
  const gouged = { ...t, baseMaintenancePerWk: t.baseMaintenancePerWk * 10 };
  assert.equal(seatEfficiency(gouged), seatEfficiency(t),
    'seatEfficiency now responds to maintenance — if that is deliberate, the label '
    + 'this suite enforces below is out of date and should be widened, not deleted');
});

test('a fuel-only score is labelled as fuel, never as plain "efficiency"', () => {
  const card = cardFor(cards, 'Boeing 767-300ER');
  assert.ok(!/Seat efficiency/.test(card),
    'the bar is back to calling itself "Seat efficiency" while measuring fuel alone');
  assert.ok(/Fuel per seat/.test(card), 'the bar does not say it is a fuel figure');
  assert.ok(/fuel\/seat\/100km/.test(card),
    'the raw number still reads as a total $/seat/100km rather than a fuel one');
});

test('the card carries the maintenance half of the comparison, per seat', () => {
  const card = cardFor(cards, 'Boeing 767-300ER');
  assert.ok(/Maint\/seat/.test(card), 'no per-seat maintenance pill');
  assert.ok(card.includes(formatMoney(maintPer(get('b767300')))),
    `the 767-300ER card must quote ${formatMoney(maintPer(get('b767300')))}/seat/wk`);
});

test('freighters get the same figure per tonne, since they have no seats', () => {
  assert.ok(cards.includes('Maint/tonne'), 'freighter cards have no per-tonne maintenance pill');
  const card = cardFor(cards, 'Boeing 777F');
  assert.ok(card.includes(formatMoney(maintPer(get('b777f')))),
    'the 777F card does not quote maintenance per tonne of payload');
});

test('the pair from the report still disagrees — which is why the label matters', () => {
  const wide = get('b767300'), narrow = get('b737800');
  assert.ok(efficiencyScore(wide) >= efficiencyScore(narrow),
    'premise of the report: the widebody wins the fuel bar');
  assert.ok(maintPer(wide) > maintPer(narrow),
    'premise of the report: the widebody loses badly on maintenance per seat');
  // If a rebalance ever removes this disagreement, do not just delete the test —
  // the label is still correct, and the next generation gap will recreate it.
});

section('6. The comparison table carries the same two labels');

test('the table names the fuel column as fuel and adds maintenance per seat', () => {
  assert.ok(/Fuel eff\./.test(table), 'the table still calls the fuel score plain "Eff."');
  assert.ok(/Maint\/seat/.test(table), 'the table has no per-seat maintenance column');
  assert.ok(table.includes(formatMoney(maintPer(get('b767300')))),
    'the table and the card disagree about maintenance per seat');
});

test('every table row still fills every column', () => {
  const headers = (table.match(/<th[\s>]/g) || []).length;
  const firstRow = table.slice(table.indexOf('<tbody>'), table.indexOf('</tr>', table.indexOf('<tbody>')));
  const cells = (firstRow.match(/<td[\s>]/g) || []).length;
  assert.equal(cells, headers,
    `${cells} cells against ${headers} headers — a column was added on one side only`);
});

section('6. Era worlds quote the age the era actually delivers');

// Reported in Discord 2026-09-01 (Ross): in a 1950 world "many planes that are
// appearing as used only are actually in production". The reducer was right —
// eraDeliveredAgeWeeks(cv240, 1950) is 0, the frame arrives factory-new — but
// the card and the table read the frozen-2026 `deliveredAgeWeeks` table, so a
// CV-240 with the line open advertised itself as 16 years old, billing 16-year
// maintenance. The card must quote what the reducer will stamp on the frame.

const eraSave = (startYear) => ({
  phase: 'playing', week: 1, year: 1, startYear, cash: 4_000_000, hub: 'JFK', airlineName: 'Test',
  routes: [], cargoRoutes: [], competitors: [], fleet: [], pendingOrders: [],
});
store.set('bbae_save_v2', JSON.stringify(eraSave(1950)));
store.set('market_layout', 'cards');
store.set('market_grouped', 'off');   // every card on the page (grouping has its own test: market-families-test)
const eraCards = renderToString(React.createElement(GameProvider, null, React.createElement(Marketplace)));
store.set('market_layout', 'table');
store.set('market_grouped', 'off');   // every card on the page (grouping has its own test: market-families-test)
const eraTable = renderToString(React.createElement(GameProvider, null, React.createElement(Marketplace)));
store.delete('bbae_save_v2');

test('in 1950 the CV-240 (line open until 1954) is sold new, not 16 years old', () => {
  const card = cardFor(eraCards, 'Convair CV-240');
  assert.ok(!/out of production/i.test(card), 'a CV-240 in production in 1950 carries the out-of-production notice');
  assert.ok(!/16 years old/.test(card), 'the card quotes the 2026 delivered age in a 1950 world');
  assert.ok(card.includes(formatMoney(get('cv240').baseMaintenancePerWk)),
    'a factory-new frame must quote the factory-fresh maintenance');
});

test('in 1950 the DC-3 (line closed 1946) still arrives used — but under a year old, not sixteen', () => {
  const card = cardFor(eraCards, 'Douglas DC-3');
  assert.ok(/out of production/i.test(card), 'the DC-3 lost its used-airframe notice');
  assert.ok(!/16 years old/.test(card), 'the DC-3 quotes its 2026 age in 1950');
});

test('in 1950 the CV-240 card quotes the era new-build price, not the 2026 used-frame price', () => {
  const card = cardFor(eraCards, 'Convair CV-240');
  const t = get('cv240');
  assert.ok(card.includes(formatMoney(eraPurchasePrice(t, 1950))), `card lacks ${formatMoney(eraPurchasePrice(t, 1950))}`);
  assert.ok(card.includes(formatMoney(eraWeeklyLease(t, 1950))), `card lacks ${formatMoney(eraWeeklyLease(t, 1950))}/wk`);
  assert.ok(!card.includes(`>${formatMoney(t.purchasePrice)}<`), 'the card still prints the used-frame catalogue price in 1950');
});

test('a type previewed ahead of its entry into service says so on the card, not only on the button', () => {
  const card = cardFor(eraCards, 'Vickers Viscount 700');
  assert.ok(/Not yet in service · 1953/.test(card.replace(/<!-- -->/g, '')), 'no in-service badge on the Viscount card in 1950');
  const row = eraTable.slice(eraTable.indexOf('Vickers Viscount 700'), eraTable.indexOf('</tr>', eraTable.indexOf('Vickers Viscount 700')));
  assert.ok(/Enters service 1953/.test(row), 'no in-service chip on the Viscount table row in 1950');
});

test('the 1950 table marks in-production propliners new', () => {
  const row = eraTable.slice(eraTable.indexOf('Convair CV-240'), eraTable.indexOf('</tr>', eraTable.indexOf('Convair CV-240')));
  assert.ok(!/y used/.test(row), `CV-240 row in 1950: ${row.match(/\d+y used/)?.[0]}`);
});

section('7. Cruise speed is a listed spec, and the 1950 market has a freighter');

// Discord 2026-09-03 (CorporalSimmons): "I would add speed to the list of
// specifications instead of it being a semi-hidden stat" — cruise speed set
// block time, and so how many rotations a week a frame could fly, while
// appearing on no screen. Same thread: the C-46, because before it the
// earliest freighter in the catalogue was the 1959 An-12 and cargo did not
// exist in a 1950 world.

test('every market card carries a cruise-speed pill', () => {
  const card = cardFor(eraCards, 'Douglas DC-4');
  assert.ok(/Cruise/.test(card), 'no cruise pill on the card');
  assert.ok(card.includes('365'), `the DC-4 card does not quote its 365 km/h cruise`);
});

test('the comparison table has a cruise column', () => {
  assert.ok(/>Cruise</.test(eraTable), 'no Cruise column header in the table view');
  const row = eraTable.slice(eraTable.indexOf('Douglas DC-4'), eraTable.indexOf('</tr>', eraTable.indexOf('Douglas DC-4')));
  assert.ok(/365 km\/h/.test(row.replace(/<!-- -->/g, '')), `no cruise speed in the DC-4 row`);
});

test('a 1950 world can buy a freighter and a North Star', () => {
  assert.ok(eraCards.includes('C-46 Commando'), 'the 1950 market lists no freighter at all');
  assert.ok(eraCards.includes('Canadair North Star'), 'the North Star (1947) is missing from a 1950 market');
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
