// Lobby inactivity clock — each "Your airlines" card shows how long since the
// player last opened the game in that world, and turns red with the takeover
// warning from day 15 (takeover itself is at day 20, lib/takeoverService.mjs).
//
// SSR-renders the REAL AirlineCard from apps/headwinds-web/src/App.jsx, and
// checks /me actually sends lastActiveAt.
//
//   node tools/run-tests.mjs idle-clock

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToString } from 'react-dom/server';

globalThis.window = globalThis.window ?? {};
window.location = window.location ?? { hash: '', origin: 'http://localhost:5173' };
window.addEventListener = window.addEventListener ?? (() => {});
window.removeEventListener = window.removeEventListener ?? (() => {});
globalThis.fetch = globalThis.fetch ?? (() => Promise.reject(new Error('no network in SSR')));

const HW = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const opt = async (spec) => { try { return await import(spec); } catch (e) { return { __err: e }; } };
const web = await opt('../apps/headwinds-web/src/App.jsx');
const cfg = await opt('../apps/headwinds-server/src/lib/worldConfig.mjs');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${(e.stack || e.message).split('\n').slice(0, 4).join('\n      ')}`); failed++; }
}
const h = (C, props) => renderToString(React.createElement(C, props)).replace(/<!-- -->/g, '');
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, "'").replace(/\s+/g, ' ');

const NOW = Date.parse('2026-12-10T12:00:00Z');
const HOUR = 3_600_000, DAY = 24 * HOUR;
const world = { id: 'w1', name: 'Pacific Rim', status: 'RUNNING', stage: 'beta', progress: { percent: 40 } };
const card = (idleMs, extra = {}) => h(web.AirlineCard, {
  airline: { id: 'a1', worldId: 'w1', name: 'Sleepy Air', hub: 'SYD', cash: 1_000_000, status: 'ACTIVE', lastActiveAt: new Date(NOW - idleMs).toISOString(), world, ...extra },
  now: NOW,
});

console.log('lobby inactivity clock');

await test('/me selects lastActiveAt and serializeAirline sends it', () => {
  const me = readFileSync(path.join(HW, 'apps/headwinds-server/src/routes/me.mjs'), 'utf8');
  assert.match(me, /lastActiveAt: true/);
  assert.ok(!cfg.__err, cfg.__err?.message);
  const at = new Date(NOW);
  assert.equal(cfg.serializeAirline({ id: 'a', cash: 0n, lastActiveAt: at }).lastActiveAt, at);
});

await test('App.jsx exports AirlineCard and the idle helpers', () => {
  assert.ok(!web.__err, web.__err?.message);
  assert.equal(typeof web.AirlineCard, 'function');
  assert.equal(typeof web.idleClock, 'function');
  assert.equal(web.IDLE_WARN_DAYS, 15);
  assert.equal(web.IDLE_TAKEOVER_DAYS, 20);
});

await test('days and hours, floored', () => {
  assert.deepEqual(
    (({ days, hours }) => ({ days, hours }))(web.idleClock(new Date(NOW - (3 * DAY + 4 * HOUR + 59 * 60_000)), NOW)),
    { days: 3, hours: 4 },
  );
  assert.equal(web.idleClock(null, NOW), null);
});

await test('a recently opened airline shows a calm clock, no warning', () => {
  const html = card(3 * DAY + 4 * HOUR);
  assert.match(text(html), /Last opened 3d 4h ago/);
  assert.match(html, /data-idle-warn="false"/);
  assert.doesNotMatch(text(html), /takeover/i);
});

await test('one hour short of day 15 is still calm', () => {
  assert.match(card(15 * DAY - HOUR), /data-idle-warn="false"/);
});

await test('from day 15 it turns red with the 20-day takeover warning and days left', () => {
  const html = card(15 * DAY + 2 * HOUR);
  assert.match(html, /data-idle-warn="true"/);
  assert.match(html, /wcard-idle warn/);
  const t = text(html);
  assert.match(t, /Last opened 15d 2h ago/);
  assert.match(t, /Inactivity for 20 days can lead to a management takeover/);
  assert.match(t, /within 5 days/);
});

await test('one day left says "1 day"', () => {
  assert.match(text(card(19 * DAY + 3 * HOUR)), /within 1 day to keep it/);
});

await test('past day 20 it says the airline can be taken over now', () => {
  const t = text(card(21 * DAY));
  assert.match(t, /Last opened 21d 0h ago/);
  assert.match(t, /a new player can take this airline over/);
});

await test('no clock on dead airlines or ended worlds', () => {
  assert.doesNotMatch(card(30 * DAY, { status: 'BANKRUPT' }), /wcard-idle/);
  assert.doesNotMatch(card(30 * DAY, { world: { ...world, status: 'ENDED' } }), /wcard-idle/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
