// Alliance slot pool: the owner's "spare" must be what the pool can really take.
//
// Discord 2026-11-28 (django007, "Gate sharing not working"): a partner switched
// sharing on at their HOME hub, the Slot Pool row said "100 spare", and the
// borrower's planners still said "lease a gate". computeSlotPools never pools
// the first GATE_HUB_GUARANTEE home-hub gates and charges own usage to them
// first, so the pool got 0 — but the row computed spare as capacity − used.
// This renders the real Airports screen and checks the row agrees with the
// server.
//
//   node --import ./tools/_register-loader.mjs tools/slot-pool-hub-guarantee-ui-test.mjs

import assert from 'node:assert/strict';
import React from 'react';
import { renderToString } from 'react-dom/server';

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
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${(e.stack || e.message).split('\n').slice(0, 4).join('\n      ')}`); failed++; }
}

console.log('\nSlot pool — home-hub guarantee gates are not shown as shareable\n');

const { freshState } = await import('../src/store/GameContext.jsx');
const { SlotPoolSection } = await import('../src/components/Airports.jsx');
const { computeSlotPools } = await import('../apps/headwinds-server/src/lib/gateService.mjs');

const HUB = 'JFK', SECOND = 'BOS', OTHER = 'ORD';
const remoteApi = { setGateSlotShare: async () => {}, placeGateBid: async () => {} };

function render(gates, slotPool) {
  const state = {
    ...freshState(), phase: 'playing', week: 10, year: 1, hub: HUB,
    hubs: { [SECOND]: { tier: 1 } },
    gateScarcityWorld: true, allianceMembership: { allianceId: 'x' },
    gates, routes: [], cargoRoutes: [],
    gateMarket: { airports: {}, slotPool },
  };
  const html = renderToString(React.createElement(SlotPoolSection, { state, remoteApi }));
  return html.replace(/<!-- -->/g, '').replace(/&#x27;/g, "'").replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
}

function serverShared(code, count) {
  const base = { [code]: { capacity: 100, taken: 20, holdings: { me: { count }, ally: { count: 1 } } } };
  const mk = (id, hub) => ({ id, name: id, hub, state: { hub, routes: [], cargoRoutes: [] } });
  const pools = computeSlotPools({
    base, airlines: [mk('me', HUB), mk('ally', 'LAX')],
    allianceMap: new Map([['me', { membership: { allianceId: 'x' } }], ['ally', { membership: { allianceId: 'x' } }]]),
    shares: [{ airlineId: 'me', airportCode: code, sharing: true, reservedSlots: 0 }],
  });
  return pools.get('me')?.[code]?.shared ?? 0;
}

test('server pools nothing from 2 home-hub gates (the rule being displayed)', () => {
  assert.equal(serverShared(HUB, 2), 0);
});

test('home hub with 2 gates: row says 0 shareable, not 100 spare', () => {
  const text = render({ [HUB]: 2 }, {});
  const row = text.slice(text.indexOf(`${HUB} 2 gates`));
  assert.ok(text.includes(`${HUB} 2 gates`), 'slot pool row missing');
  assert.ok(!/^JFK 2 gates · 0\/100 slots used · 100 spare/.test(row), `row still claims 100 spare: ${row.slice(0, 120)}`);
  assert.match(row, /^JFK 2 gates · 0\/100 slots used · 0 shareable/);
  assert.match(text, /first 5 home-hub gates can't be pooled/i);
});

test('home hub with 7 gates: only the 2 above the guarantee are shareable', () => {
  assert.equal(serverShared(HUB, 7), 100);
  assert.match(render({ [HUB]: 7 }, {}), /JFK 7 gates · 0\/350 slots used · 100 shareable/);
});

test('a secondary hub has no guarantee: every spare slot is shareable', () => {
  assert.equal(serverShared(SECOND, 2), 100);
  assert.match(render({ [HUB]: 1, [SECOND]: 2 }, {}), /BOS 2 gates · 0\/100 slots used · 100 shareable/);
});

test('while sharing, the server figure wins', () => {
  const text = render({ [OTHER]: 2 }, { [OTHER]: { sharing: true, shared: 40, reserved: 60 } });
  assert.match(text, /ORD 2 gates · 0\/100 slots used · 40 shareable/);
});


// The share switch lives on its own sub-tab; the airport page (where players
// look) has to say so, or members conclude sharing doesn't exist.
const { RemoteGameProvider } = await import('../src/store/GameContext.jsx');
const AirportDetail = (await import('../src/components/AirportDetail.jsx')).default;
function renderDetail(extra) {
  const state = {
    ...freshState(), phase: 'playing', week: 10, year: 1, hub: HUB,
    gateScarcityWorld: true, gates: { [HUB]: 2 }, routes: [], cargoRoutes: [],
    gateMarket: { airports: {}, slotPool: {} }, ...extra,
  };
  const html = renderToString(React.createElement(RemoteGameProvider,
    { state, dispatch: () => {}, remoteApi }, React.createElement(AirportDetail, { code: 'CPH', onBack: () => {} })));
  return html.replace(/<!-- -->/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
}

test('airport page points alliance members to the slot pool', () => {
  assert.match(renderDetail({ allianceMembership: { allianceId: 'x' } }), /Airports ▸ Alliance slot pool/);
});

test('airport page shows a live grant as flyable without a gate', () => {
  const t = renderDetail({ allianceMembership: { allianceId: 'x' }, allianceSlotPool: { CPH: { grant: 50 } } });
  assert.match(t, /50 spare slots a week here you can fly on without a gate/);
});

test('no pointer outside an alliance', () => {
  assert.doesNotMatch(renderDetail({ allianceMembership: null }), /Alliance slot pool/);
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
