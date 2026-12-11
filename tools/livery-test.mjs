// Airline liveries: the paint scheme (engine data/livery.js) through the
// reducer, the server guard, the rival projection and the screens.
//
//   node --import ./tools/_register-loader.mjs tools/livery-test.mjs
//
// Written failing on HEAD: before this change SET_BRANDING dropped `livery`
// on the floor in both the reducer and the guard, and no screen knew the word.
import assert from 'node:assert/strict';
import React from 'react';
import { renderToString } from 'react-dom/server';

const store = new Map();
globalThis.window = globalThis.window ?? {};
globalThis.window.dispatchEvent = globalThis.window.dispatchEvent ?? (() => true);
globalThis.window.addEventListener = globalThis.window.addEventListener ?? (() => {});
globalThis.window.removeEventListener = globalThis.window.removeEventListener ?? (() => {});
globalThis.window.matchMedia = globalThis.window.matchMedia ?? (() => ({ matches: false }));
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  clear: () => store.clear(),
};

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${(e.stack || e.message).split('\n').slice(0, 4).join('\n      ')}`); failed++; }
}

const L = await import('../packages/engine/src/data/livery.js');
const { existsSync, readFileSync } = await import('node:fs');
const T = await import('../packages/engine/src/data/liveryTemplates.js');
const awaitedAircraft = await import('../packages/engine/src/data/aircraft.js');
const { AIRCRAFT_TYPES } = awaitedAircraft;
const { gameReducer, freshState, GameProvider } = await import('../src/store/GameContext.jsx');
const guard = await import('../apps/headwinds-server/src/lib/decisionGuard.mjs');
const rivals = await import('../apps/headwinds-server/src/lib/humanRivals.mjs');
const BrandingModal = (await import('../src/components/BrandingModal.jsx')).default;
const LiveryPlane = (await import('../src/components/LiveryPlane.jsx')).default;
const Fleet = (await import('../src/components/Fleet.jsx')).default;

const render = (el) => renderToString(React.createElement(GameProvider, null, el)).replaceAll('<!-- -->', '');

console.log('\n── 1. Normalisation: every livery that leaves here is valid ─────────');

await test('a full livery passes through lowercased', () => {
  const l = L.normalizeLivery({ fuselage: '#F5F7FA', tail: '#C8102E', engines: '#f5f7fa', cheatline: '#c8102e', style: 'swoosh', titles: '#15202f', logoOnTail: false, logoOnFuselage: true, titlesOn: true });
  assert.deepEqual(l, { fuselage: '#f5f7fa', tail: '#c8102e', engines: '#f5f7fa', cheatline: '#c8102e', style: 'swoosh', titles: '#15202f', logoOnTail: false, logoOnFuselage: true, logoTile: false, titlesOn: true, tailDesign: 'solid', logoShape: null, tailLogoX: 0, tailLogoY: 0, tailLogoScale: 1,
    belly: null, wings: null, stabs: null, stripe2: null, titleFont: 'sans', titleSize: 1, titleX: 0, titleY: 0, registration: '' });
});
await test('bad colours fall back; the tail and stripe fall back to the accent', () => {
  const l = L.normalizeLivery({ fuselage: 'red', tail: 'url(javascript:1)', style: 'graffiti', engines: 12 }, '#ff8c00');
  assert.equal(l.fuselage, L.LIVERY_WHITE);
  assert.equal(l.tail, '#ff8c00');
  assert.equal(l.cheatline, '#ff8c00');
  assert.equal(l.style, 'none');
  assert.equal(l.engines, L.LIVERY_WHITE);
});
await test('short hex and missing # are accepted', () => {
  assert.equal(L.normalizeHex('#abc'), '#aabbcc');
  assert.equal(L.normalizeHex('C8102E'), '#c8102e');
  assert.equal(L.normalizeHex('#abcd'), null);
  assert.equal(L.normalizeHex(null), null);
});
await test('non-objects are not livery-shaped', () => {
  for (const v of [null, undefined, 'x', 3, [], true]) assert.equal(L.isLiveryShaped(v), false);
  assert.equal(L.isLiveryShaped({}), true);
});
await test('liveryFor derives the default from the logo colour when nothing is saved', () => {
  const l = L.liveryFor({ logoColor: '#1fbf6b' });
  assert.equal(l.tail, '#1fbf6b');
  assert.equal(l.fuselage, L.LIVERY_WHITE);
  assert.equal(l.style, 'none');
  assert.equal(L.liveryFor({ logoColor: 'nope' }).tail, L.DEFAULT_LIVERY.tail);
  assert.equal(L.liveryFor({ livery: { tail: '#000000' }, logoColor: '#1fbf6b' }).tail, '#000000');
});
await test('liveryKey is stable and complete', () => {
  const a = L.liveryKey({ tail: '#c8102e', style: 'belly' });
  const b = L.liveryKey({ style: 'belly', tail: '#C8102E' });
  assert.equal(a, b);
  assert.notEqual(a, L.liveryKey({ tail: '#c8102e', style: 'belly', titlesOn: false }));
});
await test('isDarkColor', () => {
  assert.equal(L.isDarkColor('#15202f'), true);
  assert.equal(L.isDarkColor('#f5f7fa'), false);
});

console.log('\n── 2. Reducer: SET_BRANDING carries the livery ──────────────────────');

const base = { ...freshState(), airlineName: 'Test Air', logoColor: '#ff8c00' };
await test('a livery is stored, normalised', () => {
  const next = gameReducer(base, { type: 'SET_BRANDING', livery: { fuselage: '#F5F7FA', tail: '#C8102E', style: 'swoosh', cheatline: 'junk' } });
  assert.deepEqual(next.livery, L.normalizeLivery({ fuselage: '#f5f7fa', tail: '#c8102e', style: 'swoosh' }, '#ff8c00'));
  assert.equal(next.livery.cheatline, '#ff8c00', 'bad stripe colour falls back to the (new) accent');
});
await test('a name-only rebrand leaves the livery alone', () => {
  const withL = gameReducer(base, { type: 'SET_BRANDING', livery: { tail: '#000000' } });
  const next = gameReducer(withL, { type: 'SET_BRANDING', airlineName: 'Renamed' });
  assert.equal(next.airlineName, 'Renamed');
  assert.deepEqual(next.livery, withL.livery);
});
await test('livery: null clears a saved scheme back to the derived default', () => {
  const withL = gameReducer(base, { type: 'SET_BRANDING', livery: { tail: '#000000' } });
  const next = gameReducer(withL, { type: 'SET_BRANDING', livery: null });
  assert.equal('livery' in next, false);
  assert.equal(L.liveryFor(next).tail, '#ff8c00');
});
await test('a non-object livery is ignored by the reducer (the guard refuses it upstream)', () => {
  const next = gameReducer(base, { type: 'SET_BRANDING', livery: 'swoosh' });
  assert.equal('livery' in next, false);
});
await test('freshState has no livery key (saves and the golden master unchanged)', () => {
  assert.equal('livery' in freshState(), false);
});

console.log('\n── 3. Server guard: forwards a valid livery, refuses junk ───────────');

await test('a livery object is forwarded normalised', () => {
  const out = guard.guardDecision('SET_BRANDING', { airlineName: 'Test Air', livery: { tail: '#C8102E', style: 'retro', fuselage: '<script>' } }, {});
  assert.equal(out.livery.tail, '#c8102e');
  assert.equal(out.livery.style, 'retro');
  assert.equal(out.livery.fuselage, L.LIVERY_WHITE);
  assert.deepEqual(Object.keys(out.livery).sort(), Object.keys(L.DEFAULT_LIVERY).sort(), 'exactly the known fields, nothing smuggled');
});
await test('the bad-colour fallback uses the logoColor in the same payload', () => {
  const out = guard.guardDecision('SET_BRANDING', { logoColor: '#1fbf6b', livery: { tail: 'nope' } }, {});
  assert.equal(out.livery.tail, '#1fbf6b');
});
await test('extra keys inside the livery are dropped', () => {
  const out = guard.guardDecision('SET_BRANDING', { livery: { tail: '#c8102e', image: 'data:image/png;base64,AAAA' } }, {});
  assert.equal('image' in out.livery, false);
});
await test('livery: null is forwarded (clear), absent stays absent', () => {
  assert.equal(guard.guardDecision('SET_BRANDING', { livery: null }, {}).livery, null);
  assert.equal('livery' in guard.guardDecision('SET_BRANDING', { airlineName: 'x' }, {}), false);
});
await test('a string / array / number livery is refused', () => {
  for (const v of ['swoosh', ['#c8102e'], 7, true]) {
    assert.throws(() => guard.guardDecision('SET_BRANDING', { livery: v }, {}), guard.GuardError);
  }
});

console.log('\n── 4. Rivals see it ───────────────────────────────────────────────');

const rowOf = (stateOver = {}) => ({
  id: 'air_diva', worldId: 'w1', name: 'Diva Down Airlines', hub: 'LAX', status: 'ACTIVE', restarts: 0, version: 3,
  state: { ...freshState(), airlineName: 'Diva Down Airlines', hub: 'LAX', logoId: 'horizon', logoColor: '#e0457b', ...stateOver },
  account: { isOG: false, isSupporter: false, email: null },
});
await test('a saved livery rides in the rival view; none → none (client derives from logoColor)', () => {
  const l = L.normalizeLivery({ tail: '#000000', style: 'belly' }, '#e0457b');
  assert.deepEqual(rivals.toHumanCompetitor(rowOf({ livery: l })).livery, l);
  assert.equal('livery' in rivals.toHumanCompetitor(rowOf()), false);
  assert.equal(L.liveryFor(rivals.toHumanCompetitor(rowOf())).tail, '#e0457b');
});
await test('the SQL twin projection keeps the livery', () => {
  const l = L.normalizeLivery({ tail: '#000000' });
  assert.deepEqual(rivals.projectRivalState({ ...freshState(), livery: l }).livery, l);
});

console.log('\n── 5. Templates: the licensed artwork specs are sane ────────────────');

await test('every template has the parts and landmarks the painter needs', () => {
  for (const tpl of Object.values(T.LIVERY_TEMPLATES)) {
    assert.ok(tpl.url.startsWith('/livery'), `${tpl.id}: served from public/ or the brand overlay`);
    const served = (u) => existsSync(new URL(`../public${u}`, import.meta.url)) || existsSync(new URL(`../apps/headwinds-web/brand${u}`, import.meta.url));
    assert.ok(served(tpl.url), `${tpl.id}: artwork file exists`);
    assert.ok(/Norebbo|Airline Empires/.test(tpl.credit), `${tpl.id}: attribution`);
    const [W, H] = tpl.size;
    if (typeof tpl.parts === 'string') {
      assert.ok(served(tpl.parts), `${tpl.id}: part map exists`);
    } else {
      for (const name of ['fin', 'wing', 'engine']) assert.ok(tpl.parts[name]?.length, `${tpl.id}: ${name} polygon`);
    }
    for (const [name, polys] of Object.entries(typeof tpl.parts === 'string' ? {} : tpl.parts)) {
      for (const poly of polys) {
        assert.ok(poly.length >= 3, `${tpl.id}: ${name} polygon has ≥3 points`);
        for (const [x, y] of poly) assert.ok(x >= -10 && x <= W + 300 && y >= -10 && y <= H + 100, `${tpl.id}: ${name} point in range`);
      }
    }
    const b = tpl.body;
    assert.ok(b.crown < b.windowTop && b.windowTop < b.windowBottom && b.windowBottom < b.belly, `${tpl.id}: crown < windows < belly`);
    assert.ok(b.noseX < b.tailX && b.tailX <= W, `${tpl.id}: nose before tail`);
    assert.ok(tpl.titles.x0 < tpl.titles.x1, `${tpl.id}: titles span`);
    assert.ok(tpl.logo.size > 0 && tpl.logo.cx < W && tpl.logo.cy < H, `${tpl.id}: logo box`);
  }
});
await test('the web build ships the template artwork (public/livery is an asset dir)', () => {
  const src = readFileSync(new URL('./headwinds-public.mjs', import.meta.url), 'utf8');
  const m = src.match(/const ASSET_DIRS = \[([^\]]*)\]/);
  assert.ok(m && /'livery'/.test(m[1]), 'headwinds-public.mjs copies public/livery into the site');
});
await test('community templates paint only aircraft the game has, one template per type', () => {
  const ids = new Set(AIRCRAFT_TYPES.map(t => t.id));
  const seen = new Set();
  for (const tpl of Object.values(T.LIVERY_TEMPLATES)) {
    for (const id of tpl.aircraft ?? []) {
      assert.ok(ids.has(id), `${tpl.id}: ${id} is a game aircraft`);
      assert.ok(!seen.has(id), `${id} has one template`);
      seen.add(id);
      assert.equal(T.liveryTemplateForType(id).id, tpl.id);
    }
  }
  assert.ok(seen.size >= 100, 'the pack covers most of the fleet');
  assert.equal(T.liveryTemplateForType('b737800').id, 'b737-800', 'the 737-800 keeps the Norebbo art');
  assert.equal(T.liveryTemplateForType('not-a-type'), null);
});
await test('a fleet previews on its most-flown type with a template', () => {
  const fleet = [{ typeId: 'a320ceo' }, { typeId: 'a320100' }, { typeId: 'b777200' }, { typeId: 'not-a-type' }];
  const list = T.liveryTemplatesForFleet(fleet);
  assert.deepEqual(list.map(x => [x.template.id, x.count]), [['a320', 2], ['b777-200', 1]]);
  assert.deepEqual(T.liveryTemplatesForFleet([]), []);
});
await test('every aircraft category maps to a template', () => {
  const cats = new Set(AIRCRAFT_TYPES.map(t => t.category));
  for (const c of cats) assert.ok(T.liveryTemplateFor(c)?.id, `category ${c}`);
  assert.equal(T.liveryTemplateFor('Not a category').id, T.DEFAULT_LIVERY_TEMPLATE);
});

console.log('\n── 6. Screens (SSR) ───────────────────────────────────────────────');

await test('LiveryPlane renders a sized placeholder canvas on the server', () => {
  const html = renderToString(React.createElement(LiveryPlane, { livery: { tail: '#c8102e' }, titles: 'Test Air', width: 200 }));
  assert.match(html, /<canvas/);
  assert.match(html, /data-livery-template="b737-800"/);
  assert.match(html, /data-ready="0"/);
  assert.match(html, /width:200px/);
});
await test('the Branding modal opens on the Livery tab with the editor', () => {
  const html = render(React.createElement(BrandingModal, { onClose: () => {}, initialTab: 'livery' }));
  assert.match(html, /Livery<\/button>/);
  assert.match(html, /Surprise me/);
  for (const label of Object.values(L.LIVERY_STYLE_LABELS)) assert.ok(html.includes(label), `style tile ${label}`);
  assert.match(html, /Logo on the tail/);
  assert.match(html, /Norebbo/);
  assert.ok(!html.includes('Airline Logo'), 'identity tab content is not shown on the livery tab');
});
await test('the editor shows a tile for every type in the fleet, most-flown first', async () => {
  const LiveryEditor = (await import('../src/components/LiveryEditor.jsx')).default;
  const fleet = [{ typeId: 'a330200' }, { typeId: 'e190' }, { typeId: 'e190' }, { typeId: 'not-a-type' }];
  const html = renderToString(React.createElement(LiveryEditor, { livery: { tail: '#c8102e' }, onChange: () => {}, airlineName: 'Test Air', fleet }));
  assert.match(html, /class="livery-fleet"/);
  const tiles = [...html.matchAll(/livery-fleet-type[^"]*"[\s\S]*?data-livery-template="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(tiles, ['e190', 'a330-200']);
  assert.match(html, /Embraer E190(<!-- -->)? <em>×<!-- -->?2<\/em>/);
  const big = html.match(/livery-preview[\s\S]*?data-livery-template="([^"]+)"/)[1];
  assert.equal(big, 'e190', 'the big preview opens on the most-flown type');
  const one = renderToString(React.createElement(LiveryEditor, { livery: {}, onChange: () => {}, fleet: [{ typeId: 'e190' }] }));
  assert.doesNotMatch(one, /class="livery-fleet"/, 'one type needs no strip');
});
await test('the Branding modal still opens on Name & logo by default', () => {
  const html = render(React.createElement(BrandingModal, { onClose: () => {} }));
  assert.match(html, /Airline Logo/);
  assert.ok(!html.includes('Surprise me'));
});
await test('the Fleet page shows the livery card with the way into the editor', () => {
  // Seeded save: the page shows its empty state (no card) until there is a fleet.
  const { getAircraftType } = awaitedAircraft;
  const NB = getAircraftType('b737800');
  store.set('bbae_save_v2', JSON.stringify({
    ...freshState(), phase: 'playing', week: 20, year: 2, hub: 'JFK', cash: 400_000_000, airlineName: 'Test Air',
    gates: { JFK: 8 }, routes: [],
    fleet: [{ id: 'ac0', typeId: NB.id, name: 'Tail 0', tailNumber: 'N0TEST', status: 'assigned', ageWeeks: 52, ownershipType: 'owned', config: { economy: NB.seats } }],
  }));
  const html = render(React.createElement(Fleet));
  store.clear();
  assert.match(html, /fleet-livery-card/);
  assert.match(html, /Design your livery|Edit livery/);
  assert.match(html, /data-livery-template="b737-800"/);
});
await test('the Fleet livery card shows the fleet\'s own type', () => {
  const { getAircraftType } = awaitedAircraft;
  const WB = getAircraftType('a330200');
  store.set('bbae_save_v2', JSON.stringify({
    ...freshState(), phase: 'playing', week: 20, year: 2, hub: 'JFK', cash: 400_000_000, airlineName: 'Test Air',
    gates: { JFK: 8 }, routes: [],
    fleet: [{ id: 'ac0', typeId: WB.id, name: 'Tail 0', tailNumber: 'N0TEST', status: 'assigned', ageWeeks: 52, ownershipType: 'owned', config: { economy: WB.seats } }],
  }));
  const html = render(React.createElement(Fleet));
  store.clear();
  assert.match(html, /data-livery-template="a330-200"/);
  assert.match(html, /Shown on your Airbus A330-200/);
});

console.log('\n── 7. Logo on the tail ─────────────────────────────────────────────');
// The fin logo is the preset AirlineLogo rendered to static markup and loaded
// as an SVG data URL. Browsers refuse an SVG image whose root has no xmlns —
// React never emits one — so the logo silently never appeared (reported on
// Discord the day the editor shipped). The loader must add the namespace.
const { svgImageUrl } = await import('../src/utils/liveryPaint.js');
const AirlineLogo = (await import('../src/components/AirlineLogo.jsx')).default;
const { renderToStaticMarkup } = await import('react-dom/server');

await test('a preset logo rasterises to an SVG data URL carrying the SVG namespace', () => {
  const markup = renderToStaticMarkup(React.createElement(AirlineLogo, { id: 'horizon', accentColor: '#2563eb', size: 128, radius: 26 }));
  assert.match(markup, /^<svg/, 'AirlineLogo renders a bare <svg>');
  assert.doesNotMatch(markup, /xmlns=/, 'React emits no xmlns — the loader has to add it');
  const url = svgImageUrl(markup);
  assert.match(url, /^data:image\/svg\+xml;charset=utf-8,/);
  const decoded = decodeURIComponent(url.slice(url.indexOf(',') + 1));
  assert.match(decoded, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"[\s>]/);
  assert.ok(decoded.includes('viewBox="0 0 40 40"'), 'the rest of the markup is intact');
});

await test('markup that already has the namespace is left alone', () => {
  const src = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>';
  const decoded = decodeURIComponent(svgImageUrl(src).split(',').slice(1).join(','));
  assert.equal(decoded, src);
  assert.equal((decoded.match(/xmlns=/g) || []).length, 1);
});

console.log('\n── 8. Logo on the fuselage ─────────────────────────────────────────');
// Players asked for the logo on the body as well as the fin, as most real
// liveries carry it. Off by default so every saved livery looks the same as
// before; when on, the logo sits forward on the fuselage in the titles band
// and the airline name moves aft to make room.
const { titlesLayout } = await import('../src/utils/liveryPaint.js');

await test('logoOnFuselage is a strict, off-by-default boolean', () => {
  assert.equal(L.DEFAULT_LIVERY.logoOnFuselage, false);
  assert.equal(L.normalizeLivery({}).logoOnFuselage, false);
  assert.equal(L.normalizeLivery({ logoOnFuselage: true }).logoOnFuselage, true);
  for (const v of ['yes', 1, 'true', {}]) assert.equal(L.normalizeLivery({ logoOnFuselage: v }).logoOnFuselage, false);
  assert.equal(L.liveryFor({ logoColor: '#1fbf6b' }).logoOnFuselage, false, 'a derived default has no body logo');
});
await test('liveryKey changes with it, and a logo is needed for either placement', () => {
  assert.notEqual(L.liveryKey({ tail: '#c8102e' }), L.liveryKey({ tail: '#c8102e', logoOnFuselage: true }));
  assert.equal(L.liveryNeedsLogo({ logoOnTail: false, logoOnFuselage: true }), true);
  assert.equal(L.liveryNeedsLogo({ logoOnTail: true }), true);
  assert.equal(L.liveryNeedsLogo({ logoOnTail: false }), false);
});
await test('the guard forwards it', () => {
  const out = guard.guardDecision('SET_BRANDING', { livery: { tail: '#c8102e', logoOnFuselage: true } }, {});
  assert.equal(out.livery.logoOnFuselage, true);
});
await test('every template has a body logo box inside the titles band', () => {
  for (const tpl of Object.values(T.LIVERY_TEMPLATES)) {
    const f = tpl.fuselageLogo;
    assert.ok(f && f.size > 0, `${tpl.id}: fuselageLogo spec`);
    const b = tpl.body;
    assert.ok(f.cy - f.size / 2 > b.crown && f.cy + f.size / 2 < b.windowTop, `${tpl.id}: between crown and windows`);
  }
});
await test('layout: the logo goes forward, the name moves aft past it', () => {
  const tpl = T.LIVERY_TEMPLATES['b737-800'];
  const off = titlesLayout(tpl, { logoOnFuselage: false });
  assert.equal(off.logo, null);
  assert.equal(off.x0, tpl.titles.x0);
  assert.equal(off.x1, tpl.titles.x1);
  const on = titlesLayout(tpl, { logoOnFuselage: true });
  assert.ok(on.logo, 'a logo box');
  assert.equal(on.logo.x, tpl.titles.x0, 'the logo starts where the name used to');
  assert.equal(on.logo.size, tpl.fuselageLogo.size);
  assert.ok(on.x0 > on.logo.x + on.logo.size, 'the name starts after the logo');
  assert.equal(on.x1, tpl.titles.x1, 'and still ends in the same place');
  assert.ok(on.x1 - on.x0 > 0.6 * (tpl.titles.x1 - tpl.titles.x0), 'leaving most of the span for the name');
});
await test('the editor has the toggle beside the tail one', () => {
  const html = render(React.createElement(BrandingModal, { onClose: () => {}, initialTab: 'livery' }));
  assert.match(html, /Logo on the tail/);
  assert.match(html, /Logo on the fuselage/);
});


console.log('\n── 9. Uploaded liveries ────────────────────────────────────────────');
// A painted side view per template (data/customLivery.js), uploaded in the
// editor and shown instead of the colour-picker scheme on that type only.
const CL = await import('../packages/engine/src/data/customLivery.js');
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const fresh = () => ({ ...freshState(), airlineName: 'Test Air' });

await test('SET_CUSTOM_LIVERY sets and removes one template\'s upload', () => {
  let s = gameReducer(fresh(), { type: 'SET_CUSTOM_LIVERY', templateId: 'a330-200', image: PNG });
  assert.deepEqual(s.customLiveries, { 'a330-200': PNG });
  s = gameReducer(s, { type: 'SET_CUSTOM_LIVERY', templateId: 'e190', image: PNG });
  assert.deepEqual(Object.keys(s.customLiveries).sort(), ['a330-200', 'e190']);
  s = gameReducer(s, { type: 'SET_CUSTOM_LIVERY', templateId: 'a330-200', image: null });
  assert.deepEqual(Object.keys(s.customLiveries), ['e190']);
  s = gameReducer(s, { type: 'SET_CUSTOM_LIVERY', templateId: 'e190', image: null });
  assert.equal(s.customLiveries, null, 'none left is an explicit null');
});
await test('refused: unknown template, non-images, SVG, oversize, and a seventh type', () => {
  const s0 = fresh();
  for (const [templateId, image] of [['nope', PNG], ['a330-200', 'hello'], ['a330-200', 'data:image/svg+xml;base64,PHN2Zz4='],
    ['a330-200', 'data:image/png;base64,' + 'A'.repeat(CL.LIVERY_IMAGE_MAX_CHARS)]]) {
    assert.equal(gameReducer(s0, { type: 'SET_CUSTOM_LIVERY', templateId, image }), s0, `${templateId} / ${String(image).slice(0, 20)}`);
  }
  let s = s0;
  const ids = Object.keys(T.LIVERY_TEMPLATES).slice(0, CL.MAX_CUSTOM_LIVERIES + 1);
  for (const id of ids) s = gameReducer(s, { type: 'SET_CUSTOM_LIVERY', templateId: id, image: PNG });
  assert.equal(Object.keys(s.customLiveries).length, CL.MAX_CUSTOM_LIVERIES);
  assert.ok(!(ids.at(-1) in s.customLiveries), 'the seventh is refused');
  const replaced = gameReducer(s, { type: 'SET_CUSTOM_LIVERY', templateId: ids[0], image: PNG.replace('==', 'AA==') });
  assert.equal(Object.keys(replaced.customLiveries).length, CL.MAX_CUSTOM_LIVERIES, 'replacing one of the six is fine');
  assert.match(CL.customLiveryDenial(s.customLiveries, ids.at(-1), PNG), /up to 6/);
});
await test('customLiveriesOf drops junk', () => {
  assert.deepEqual(CL.customLiveriesOf({}), {});
  assert.deepEqual(CL.customLiveriesOf({ customLiveries: { 'a330-200': PNG, nope: PNG, e190: 7 } }), { 'a330-200': PNG });
});
await test('LiveryPlane draws an upload instead of painting', () => {
  const html = renderToString(React.createElement(LiveryPlane, { livery: { tail: '#c8102e' }, templateId: 'a330-200', customSrc: PNG, width: 200 }));
  assert.match(html, /data-livery-template="a330-200"/);
  assert.match(html, /width:200px/);
});
await test('the editor offers download, upload and the count; a licensed template has no download', async () => {
  const LiveryEditor = (await import('../src/components/LiveryEditor.jsx')).default;
  const base = { livery: {}, onChange: () => {}, onCustomLivery: () => {} };
  const pack = renderToString(React.createElement(LiveryEditor, { ...base, fleet: [{ typeId: 'a330200' }] }));
  assert.match(pack, /Download blank template/);
  assert.match(pack, /Upload painted livery/);
  assert.match(pack, /0<!-- --> of <!-- -->6<!-- --> uploads used/);
  const mine = renderToString(React.createElement(LiveryEditor, { ...base, fleet: [{ typeId: 'a330200' }], customLiveries: { 'a330-200': PNG } }));
  assert.match(mine, /Replace upload/);
  assert.match(mine, /Remove/);
  assert.match(mine, /1<!-- --> of <!-- -->6/);
  const norebbo = renderToString(React.createElement(LiveryEditor, { ...base, fleet: [{ typeId: 'b737800' }] }));
  assert.doesNotMatch(norebbo, /Download blank template/);
  assert.match(norebbo, /Upload painted livery/);
  const none = renderToString(React.createElement(LiveryEditor, { livery: {}, onChange: () => {} }));
  assert.doesNotMatch(none, /livery-upload/, 'no handler, no controls');
});


console.log('\n── 10. Editor upgrades: styles, parts, titles, presets, codes ──────');
await test('new fields default to today\'s look and are clamped', () => {
  const d = L.normalizeLivery({});
  for (const k of ['belly', 'wings', 'stabs', 'stripe2']) assert.equal(d[k], null, `${k} follows its default`);
  assert.deepEqual([d.titleFont, d.titleSize, d.titleX, d.titleY, d.registration], ['sans', 1, 0, 0, '']);
  const x = L.normalizeLivery({ belly: 'nope', wings: '#ABC', titleFont: 'comic', titleSize: 9, titleX: -5, titleY: '0.3', registration: ' n123-tw!!longer ' });
  assert.equal(x.belly, null); assert.equal(x.wings, '#aabbcc'); assert.equal(x.titleFont, 'sans');
  assert.equal(x.titleSize, L.TITLE_SIZE_MAX); assert.equal(x.titleX, L.TITLE_X_MIN); assert.equal(x.titleY, 0.3);
  assert.equal(x.registration, 'N123-TWLON');
  for (const s of ['sweep', 'double', 'nose', 'gradient', 'fin-stripe']) {
    assert.ok(L.LIVERY_STYLES.includes(s) && L.LIVERY_STYLE_LABELS[s], s);
    assert.equal(L.normalizeLivery({ style: s }).style, s);
  }
});
await test('every new field changes the cache key', () => {
  const base = L.liveryKey({});
  for (const patch of [{ belly: '#000000' }, { wings: '#000000' }, { stabs: '#000000' }, { stripe2: '#000000' }, { titleFont: 'serif' },
    { titleSize: 1.2 }, { titleX: 0.1 }, { titleY: 0.1 }, { registration: 'N1' }]) {
    assert.notEqual(L.liveryKey(patch), base, JSON.stringify(patch));
  }
});
await test('a livery code round-trips, stays short, and refuses junk', () => {
  const v = { tail: '#c8102e', cheatline: '#0b3d91', style: 'sweep', belly: '#15202f', titleFont: 'slab', titleX: 0.2, registration: 'G-TWAB' };
  const code = L.liveryCode(v);
  assert.match(code, /^LV1\.[A-Za-z0-9_-]+$/);
  assert.ok(code.length < 220, `short enough to paste (${code.length})`);
  assert.equal(L.liveryKey(L.parseLiveryCode(code)), L.liveryKey(v));
  for (const bad of ['', 'hello', 'LV1.@@@', 'LV1.' + 'A'.repeat(5000), null, 7]) assert.equal(L.parseLiveryCode(bad), null, String(bad).slice(0, 12));
  const forged = 'LV1.' + Buffer.from(JSON.stringify({ tail: 'javascript:1', style: 'x', extra: 'y' })).toString('base64url');
  const f = L.parseLiveryCode(forged);
  assert.equal(f.style, 'none'); assert.equal('extra' in f, false, 'only known fields survive');
});
await test('titlesLayout: the default spot is unchanged; moving shifts the name and the body logo together', () => {
  const tpl = T.LIVERY_TEMPLATES['a330-200'];
  const d = titlesLayout(tpl, L.normalizeLivery({}));
  assert.equal(d.x0, tpl.titles.x0); assert.equal(d.x1, tpl.titles.x1); assert.equal(d.dy, 0);
  const L0 = tpl.body.tailX - tpl.body.noseX, fh = tpl.body.belly - tpl.body.crown;
  const m = titlesLayout(tpl, L.normalizeLivery({ titleX: 0.1, titleY: 0.2, logoOnFuselage: true }));
  assert.ok(Math.abs(m.logo.x - (tpl.titles.x0 + 0.1 * L0)) < 1e-6, 'the logo moves along');
  assert.ok(Math.abs(m.dy - 0.2 * fh) < 1e-6);
  assert.ok(m.x0 > m.logo.x, 'the name still starts after the logo');
  const far = titlesLayout(tpl, L.normalizeLivery({ titleX: L.TITLE_X_MAX, titleSize: L.TITLE_SIZE_MAX }));
  assert.ok(far.x1 <= tpl.body.tailX - 1.2 * fh + 1e-6, 'the name never runs off the tail');
});
await test('the editor has undo/redo, the extra parts, a titles section and presets & sharing', async () => {
  const LiveryEditor = (await import('../src/components/LiveryEditor.jsx')).default;
  const html = renderToString(React.createElement(LiveryEditor, { livery: {}, onChange: () => {}, airlineName: 'Test Air' })).replaceAll('<!-- -->', '');
  assert.match(html, /↶ Undo/); assert.match(html, /↷ Redo/);
  for (const label of ['Underside', 'Wings', 'Stabilisers', 'Second stripe']) assert.ok(html.includes(`<label>${label}</label>`), label);
  assert.match(html, /data-testid="livery-titles"/);
  for (const f of Object.values(L.TITLE_FONT_LABELS)) assert.ok(html.includes(f), f);
  assert.match(html, /aria-label="Title position along the body"/);
  assert.match(html, /aria-label="Registration"/);
  assert.match(html, /data-testid="livery-presets"/);
  assert.match(html, /Save as preset/); assert.match(html, /Copy my code/);
  for (const s of ['Sweep', 'Twin stripe', 'Nose band', 'Fade', 'Fin stripe']) assert.ok(html.includes(s), s);
});
await test('presets read back clean from storage, capped', async () => {
  const { readPresets, MAX_PRESETS } = await import('../src/components/LiveryEditor.jsx');
  const prev = globalThis.localStorage;
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  mem.set('livery_presets_v1', JSON.stringify([{ name: 'A', livery: { tail: '#C8102E', style: 'x' } }, { bad: 1 }, ...Array.from({ length: 20 }, (_, i) => ({ name: `P${i}`, livery: {} }))]));
  const list = readPresets();
  assert.equal(list.length, MAX_PRESETS);
  assert.equal(list[0].livery.tail, '#c8102e'); assert.equal(list[0].livery.style, 'none');
  mem.set('livery_presets_v1', 'not json');
  assert.deepEqual(readPresets(), []);
  globalThis.localStorage = prev;
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
