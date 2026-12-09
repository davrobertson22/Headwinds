// Hubs page: long airport lists are capped (browser profile, 30 Nov 2026: a
// 488-route airline's Hubs page drew a card for every airport it held gates
// at — ~27,000 elements, ~0.4 s to open, ~1.2 s on a phone-speed CPU).
// Pins: up to HUB_LIST_CAP_FROM airports both lists are drawn whole with no
// toggle; past it, "Ready to designate" shows HUB_READY_CAP and "Building
// toward focus city" HUB_BUILDING_CAP, most gates first, each with Show all.
//
//   node --import ./tools/_register-loader.mjs tools/hubs-list-cap-test.mjs

import assert from 'node:assert/strict';
import React from 'react';
import { renderToString } from 'react-dom/server';

const store = new Map();
globalThis.window = globalThis.window ?? { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), addEventListener() {}, removeEventListener() {} };
globalThis.localStorage = { getItem:k=>store.has(k)?store.get(k):null, setItem:(k,v)=>store.set(k,String(v)), removeItem:k=>store.delete(k), clear:()=>store.clear() };

const { GameProvider, gameReducer, freshState } = await import('../src/store/GameContext.jsx');
const Hub = await import('../src/components/HubManagement.jsx');
const { HUB_LIST_CAP_FROM, HUB_READY_CAP, HUB_BUILDING_CAP } = Hub;
const { AIRPORTS } = await import('../packages/engine/src/data/airports.js');
const { FOCUS_MIN_GATES } = await import('../packages/engine/src/models/demand.js');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${(e.stack || e.message).split('\n').slice(0, 5).join('\n      ')}`); failed++; }
}

const base = gameReducer(freshState(), { type:'START_GAME', airlineName:'Hub Air', hub:'LHR' });
const codes = AIRPORTS.map(a => a.code).filter(c => c !== 'LHR');
const MIN = FOCUS_MIN_GATES ?? 5;
/** nReady airports at MIN+ gates (varied), nBuilding at 1..MIN-1. */
function withGates(nReady, nBuilding) {
  const gates = { LHR: 40 };
  codes.slice(0, nReady).forEach((c, i) => { gates[c] = MIN + (i % 4); });
  codes.slice(nReady, nReady + nBuilding).forEach((c, i) => { gates[c] = 1 + (i % (MIN - 1)); });
  return { ...base, phase: 'playing', gates };
}
const render = (s) => { store.set('bbae_save_v2', JSON.stringify(s));
  return renderToString(React.createElement(GameProvider, null, React.createElement(Hub.default))).replace(/<!-- -->/g, ''); };
const listed = (html, s, pred) => Object.entries(s.gates).filter(([c, n]) => c !== 'LHR' && pred(n) && html.includes(`>${c}<`)).length;

test('the caps are sane', () => {
  assert.ok(HUB_LIST_CAP_FROM > HUB_READY_CAP && HUB_LIST_CAP_FROM > HUB_BUILDING_CAP);
});

test('short lists are drawn whole, with no toggle', () => {
  const s = withGates(HUB_LIST_CAP_FROM, HUB_LIST_CAP_FROM);
  const html = render(s);
  assert.ok(!/Show all/.test(html));
  assert.equal(listed(html, s, n => n >= MIN), HUB_LIST_CAP_FROM);
  assert.equal(listed(html, s, n => n < MIN), HUB_LIST_CAP_FROM);
});

test('long lists show the airports with the most gates first, then Show all', () => {
  const s = withGates(200, 300);
  const html = render(s);
  assert.equal((html.match(/Show all/g) ?? []).length, 2);
  assert.equal(listed(html, s, n => n >= MIN), HUB_READY_CAP);
  assert.equal(listed(html, s, n => n < MIN), HUB_BUILDING_CAP);
  const ready = Object.entries(s.gates).filter(([c, n]) => c !== 'LHR' && n >= MIN && html.includes(`>${c}<`));
  assert.ok(ready.every(([, n]) => n === MIN + 3), 'the most-gated airports are the ones shown');
  assert.ok(/Showing 12 of 200 airports ready to designate/.test(html));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
