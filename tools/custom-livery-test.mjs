// Uploaded liveries (2026-12-11): a player paints the blank side view of an
// aircraft type (the Livery tab's "Download blank template") and uploads it;
// that type then shows their artwork instead of the colour-picker scheme, to
// them and to every rival (the dossier's Livery section). Stored like the
// uploaded logo and tail: its own Airline column (`customLiveries`, JSON text
// of { templateId: dataURL }, migration 20261211000000), split out of every
// persisted blob and injected on owner reads (lib/logoColumn.mjs), never in a
// rival projection (RIVAL_DROPPED_KEYS + rival_state_of), and served to
// rivals as /liveries/<id>/<templateId>?v=<hash> URLs (routes/logos.mjs).
//
// On HEAD before this change the behavioural checks fail on the existing call
// paths (probed with HEAD's files): splitLogo leaves the map's bytes inside
// the persisted blob, the guard forwards SET_CUSTOM_LIVERY untouched (an SVG
// or a 5 MB string included), the reducer ignores the action, and rival
// views carry no livery URLs.
//
//   node --import ./tools/_register-loader.mjs tools/custom-livery-test.mjs

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToString } from 'react-dom/server';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${(e.stack || e.message).split('\n').slice(0, 4).join('\n      ')}`); failed++; }
}
const at = (rel) => fileURLToPath(new URL(rel, import.meta.url));
const read = (rel) => readFileSync(at(rel), 'utf8');
const store = new Map();
globalThis.window = globalThis.window ?? {};
window.dispatchEvent = () => true; window.addEventListener = () => {}; window.removeEventListener = () => {};
window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
globalThis.matchMedia = window.matchMedia;
globalThis.CustomEvent = globalThis.CustomEvent ?? class { constructor(t, i) { this.type = t; this.detail = i?.detail; } };
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
window.localStorage = globalThis.localStorage;

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const WEBP = `data:image/webp;base64,${Buffer.from('RIFF....WEBPVP8 ').toString('base64')}`;
const md5_12 = (s) => createHash('md5').update(s, 'utf8').digest('hex').slice(0, 12);

const col = await import('../apps/headwinds-server/src/lib/logoColumn.mjs');
const rivals = await import('../apps/headwinds-server/src/lib/humanRivals.mjs');
const { guardDecision, GuardError } = await import('../apps/headwinds-server/src/lib/decisionGuard.mjs');
const { gameReducer } = await import('@tailwinds/engine/reducer');
const CL = await import('../packages/engine/src/data/customLivery.js');
const { freshState } = await import('../src/store/GameContext.jsx');
const { RivalLiveries, rivalLiveryTypes } = await import('../src/components/Competition.jsx');
const { setLogoOrigin } = await import('../src/components/AirlineLogo.jsx');

console.log('\nUploaded liveries\n');

await test('guard: a raster for a known template passes, null removes, junk is refused', () => {
  assert.deepEqual(guardDecision('SET_CUSTOM_LIVERY', { templateId: 'a330-200', image: PNG }, {}), { templateId: 'a330-200', image: PNG });
  assert.deepEqual(guardDecision('SET_CUSTOM_LIVERY', { templateId: 'a330-200', image: null }, {}), { templateId: 'a330-200', image: null });
  assert.deepEqual(guardDecision('SET_CUSTOM_LIVERY', { templateId: 'a330-200', extra: 'x' }, {}), { templateId: 'a330-200', image: null }, 'only the two fields');
  for (const p of [{ templateId: 'nope', image: PNG }, { templateId: '__proto__', image: PNG }, { templateId: 'a330-200', image: 'data:image/svg+xml;base64,PHN2Zz4=' },
    { templateId: 'a330-200', image: `data:image/png;base64,${'A'.repeat(CL.LIVERY_IMAGE_MAX_CHARS)}` }, { templateId: 'a330-200', image: 42 }]) {
    assert.throws(() => guardDecision('SET_CUSTOM_LIVERY', p, {}), GuardError, JSON.stringify(p).slice(0, 60));
  }
});
await test('the server lets the action through (world allow-list)', () => {
  assert.match(read('../apps/headwinds-server/src/world.mjs'), /'SET_CUSTOM_LIVERY'/);
});
await test('the reducer merges one upload into the map the server put back', () => {
  const s0 = { ...freshState(), customLiveries: { e190: WEBP } };
  const s1 = gameReducer(s0, { type: 'SET_CUSTOM_LIVERY', templateId: 'a330-200', image: PNG });
  assert.deepEqual(s1.customLiveries, { e190: WEBP, 'a330-200': PNG });
  const s2 = gameReducer(s1, { type: 'SET_CUSTOM_LIVERY', templateId: 'e190', image: null });
  assert.deepEqual(s2.customLiveries, { 'a330-200': PNG });
  assert.equal(gameReducer(s2, { type: 'SET_CUSTOM_LIVERY', templateId: 'a330-200', image: null }).customLiveries, null);
});
await test('splitLogo takes the map out of the persisted blob as column text; injectLogo puts it back', () => {
  const out = col.splitLogo({ a: 1, customLiveries: { 'a330-200': PNG } });
  assert.deepEqual(out.state, { a: 1 });
  assert.equal(out.liveries, JSON.stringify({ 'a330-200': PNG }));
  assert.equal(col.splitLogo({ a: 1, customLiveries: null }).liveries, null, 'none left → null the column');
  assert.equal(col.splitLogo({ a: 1 }).liveries, undefined, 'no key → leave the column alone');
  assert.deepEqual(col.injectLogo({ a: 1 }, null, null, out.liveries), { a: 1, customLiveries: { 'a330-200': PNG } });
  assert.deepEqual(col.injectLogo({ a: 1 }, null, null, 'not json'), { a: 1 });
  const newer = { a: 1, customLiveries: { e190: WEBP } };
  assert.equal(col.injectLogo(newer, null, null, out.liveries), newer, 'the reducer output wins');
});
await test('the decision route restores the stored map before reducing, refuses a seventh type, and writes the column', () => {
  const src = read('../apps/headwinds-server/src/routes/decisions.mjs');
  assert.match(src, /type === 'SET_CUSTOM_LIVERY'\) \{\s*injected\.customLiveries = parseLiveriesColumn\(airline\.customLiveries\);/);
  assert.match(src, /customLiveryDenial\(injected\.customLiveries, guarded\.templateId, guarded\.image\);\s*if \(why\) throw httpError\(400, why\);/);
  assert.match(src, /\.\.\.\(liveries !== undefined \? \{ customLiveries: liveries \} : \{\}\),/);
  assert.equal((src.match(/airline\.customLogo, airline\.customTail, airline\.customLiveries\)/g) ?? []).length, 3, 'every owner serve injects them');
  for (const f of ['codeshares', 'gates', 'aircraftMarket']) {
    assert.match(read(`../apps/headwinds-server/src/routes/${f}.mjs`), /customTail, \w+\.customLiveries\)/, `${f} injects them`);
  }
  assert.match(read('../apps/headwinds-server/src/lib/leanReply.mjs'), /airline\.customTail, airline\.customLiveries\)/);
  assert.match(read('../apps/headwinds-server/src/lib/restartService.mjs'), /customTail: null,\s*customLiveries: null,/, 'a restart clears them');
  assert.match(read('../apps/headwinds-server/src/routes/admin.mjs'), /data: \{ customLogo: null, customTail: null, customLiveries: null \}/, 'admin Clear logo clears them');
});
await test('rivals get one /liveries URL per upload — hashed in SQL, or from the row — never the bytes', async () => {
  const rowOf = (over = {}) => ({
    id: 'air_diva', worldId: 'w1', name: 'Diva', hub: 'LAX', status: 'ACTIVE', restarts: 0, version: 3,
    state: { ...freshState(), airlineName: 'Diva', hub: 'LAX', logoId: 'horizon' },
    account: { isOG: false, isSupporter: false, email: null }, ...over,
  });
  const text = JSON.stringify({ 'a330-200': PNG, e190: WEBP });
  const c = rivals.toHumanCompetitor(rowOf({ customLiveries: text }));
  assert.deepEqual(c.customLiveries, {
    'a330-200': `/liveries/air_diva/a330-200?v=${md5_12(PNG)}`,
    e190: `/liveries/air_diva/e190?v=${md5_12(WEBP)}`,
  });
  assert.deepEqual(rivals.toHumanCompetitor(rowOf({ liveryHashes: { e190: 'abcdef012345' } })).customLiveries,
    { e190: '/liveries/air_diva/e190?v=abcdef012345' }, 'the SQL hashes win');
  assert.equal('customLiveries' in rivals.toHumanCompetitor(rowOf({ customLiveries: null })), false);
  const prisma = { airline: { findMany: async () => [rowOf({ customLiveries: text })] } };
  const [row] = await rivals.loadRivalRows(prisma, 'w1');
  assert.deepEqual(row.liveryHashes, { 'a330-200': md5_12(PNG), e190: md5_12(WEBP) });
  assert.equal(row.customLiveries, undefined, 'the bytes never ride the rival row');
  assert.match(read('../apps/headwinds-server/src/lib/humanRivals.mjs'), /jsonb_object_agg\(e\.key, left\(md5\(e\.value\), 12\)\)\s*FROM jsonb_each_text\(a\."customLiveries"::jsonb\) e\) AS "liveryHashes"/);
  assert.equal('customLiveries' in rivals.projectRivalState({ customLiveries: { x: PNG }, a: 1 }), false);
});
await test('the image route serves one template from the column, cached by hash, as a picture only', () => {
  const src = read('../apps/headwinds-server/src/routes/logos.mjs');
  assert.match(src, /fastify\.get\('\/liveries\/:airlineId\/:templateId'/);
  assert.match(src, /select: \{ customLiveries: true \}/);
  assert.match(src, /Object\.hasOwn\(map, templateId\)/);
  assert.match(src, /'Content-Security-Policy', "default-src 'none'"/);
  assert.equal(col.decodeLogoDataUrl('data:image/svg+xml;base64,PHN2Zz4='), null, 'an SVG is never served');
});
await test('the schema and migration add the column; rival_state_of drops the key', () => {
  assert.match(read('../apps/headwinds-server/prisma/schema.prisma'), /\n\s+customLiveries\s+String\?/);
  const mig = '../apps/headwinds-server/prisma/migrations/20261211000000_airline_custom_liveries/migration.sql';
  assert.ok(existsSync(at(mig)));
  const sql = read(mig);
  assert.match(sql, /ALTER TABLE "Airline" ADD COLUMN "customLiveries" TEXT;/);
  assert.match(sql, /- 'customLogo' - 'customTail' - 'customLiveries'\)/);
});
await test('the rival dossier shows their liveries on their most-flown types, with their uploads', () => {
  setLogoOrigin?.('https://api.example');
  assert.deepEqual(rivalLiveryTypes({ a330200: 3, e190: 5, a320ceo: 1, a320100: 1, nope: 9 }).map(x => [x.template.id, x.count]),
    [['e190', 5], ['a330-200', 3], ['a320', 2]]);
  const carrier = { name: 'Diva', logoId: 'horizon', logoColor: '#c8102e',
    customLiveries: { e190: '/liveries/air_diva/e190?v=abc' } };
  const html = renderToString(React.createElement(RivalLiveries, { carrier, fleetByType: { e190: 5, a330200: 3 } }));
  assert.match(html, /data-testid="rival-liveries"/);
  assert.match(html, /data-livery-template="e190"[\s\S]*data-livery-template="a330-200"/);
  assert.match(html, /their own artwork/);
  assert.match(html, /Embraer E190 ×5(<!-- -->)? · their artwork|Embraer E190<!-- --> ×<!-- -->5<!-- --> · their artwork/);
  assert.equal(renderToString(React.createElement(RivalLiveries, { carrier, fleetByType: null })), '', 'no fleet yet, no section');
});

console.log(`\ncustom-livery: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
