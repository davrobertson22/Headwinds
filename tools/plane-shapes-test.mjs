// Map plane icons by aircraft class (Discord, 11 Dec 2026: "Aircraft icons
// extension"). Every type flies as an outline of its class
// (src/components/planeShapes.js): a twin, a rear-engined T-tail, a
// three-holer, a quad, a jumbo, a turboprop, a delta. Freighters fly as their
// airframe, bigger aircraft draw bigger, and the globe asks for the sprite and
// size each plane carries.
//
//   node --import ./tools/_register-loader.mjs tools/plane-shapes-test.mjs (ported from Tailwinds)

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AIRCRAFT_TYPES, getAircraftType } from '../src/data/aircraft.js';
import { getAirport } from '../src/data/airports.js';

const store = new Map();
globalThis.window = globalThis.window ?? {};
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

console.log('\nPlane shapes on the map\n');

let shapes = null;
await test('the outlines module exists (components/planeShapes.js)', async () => {
  shapes = await import('../src/components/planeShapes.js');
});
const S = () => { assert.ok(shapes, 'planeShapes.js missing'); return shapes; };

await test('every aircraft type flies a known outline at a sensible size', () => {
  const { PLANE_SHAPES, planeShapeOf, planeSizeOf } = S();
  for (const t of AIRCRAFT_TYPES) {
    const k = planeShapeOf(t);
    assert.ok(PLANE_SHAPES[k], `${t.id} → unknown shape ${k}`);
    const z = planeSizeOf(t);
    assert.ok(z >= 0.55 && z <= 1.6, `${t.id} size ${z}`);
  }
});

await test('every outline is flown by some type', () => {
  const { PLANE_SHAPES, planeShapeOf } = S();
  const used = new Set(AIRCRAFT_TYPES.map(planeShapeOf));
  for (const k of Object.keys(PLANE_SHAPES)) assert.ok(used.has(k), `${k} is never used`);
});

await test('each class gets its own look, and freighters fly as their airframe', () => {
  const { planeShapeOf } = S();
  const expect = {
    b737800: 'narrow', a320neo: 'narrow', e190: 'narrow',
    crj200: 'rear', md80: 'rear', b727200: 'rear', vc10: 'rearQuad',
    b707320: 'narrowQuad', b777300er: 'wide', a350900: 'wide', md11: 'wideTri', l1011: 'wideTri',
    a340300: 'wideQuad', b747400: 'jumbo', a380: 'jumbo', atr72: 'turboprop', q400: 'turboprop',
    dash7: 'propQuad', l1049: 'propQuad', c208b: 'single', concorde: 'supersonic', tu144: 'supersonic',
    b747400f: 'jumbo', b777f: 'wide', atr72f: 'turboprop', md11f: 'wideTri', b737800bcf: 'narrow',
    b727200f: 'rear', dc863cf: 'narrowQuad', an12: 'propQuad', an124: 'wideQuad', an225: 'heavySix',
  };
  for (const [id, k] of Object.entries(expect)) {
    assert.ok(getAircraftType(id), `no type ${id}`);
    assert.equal(planeShapeOf(getAircraftType(id)), k, id);
  }
});

await test('bigger aircraft draw bigger', () => {
  const { planeSizeOf } = S();
  const z = (id) => planeSizeOf(getAircraftType(id));
  assert.ok(z('an225') > z('a380') && z('a380') > z('b777300er'), 'heavies');
  assert.ok(z('b777300er') > z('b737800') && z('b737800') > z('crj200'), 'wide > narrow > regional');
  assert.equal(z('b737800'), 1, 'a narrow-body twin is the map\'s usual plane size');
  assert.ok(z('pc12') < z('atr72'), 'singles are small (Headwinds has no bizjets)');
});

// A canvas that records every point drawn.
function recorder() {
  const pts = []; let fills = 0, strokes = 0;
  const pt = (x, y) => pts.push([x, y]);
  const ctx = {
    beginPath() {}, closePath() {}, moveTo: pt, lineTo: pt,
    quadraticCurveTo(a, b, x, y) { pt(a, b); pt(x, y); },
    bezierCurveTo(a, b, c, d, x, y) { pt(a, b); pt(c, d); pt(x, y); },
    rect(x, y, w, h) { pt(x, y); pt(x + w, y + h); },
    roundRect(x, y, w, h) { pt(x, y); pt(x + w, y + h); },
    ellipse(x, y, rx, ry) { pt(x - rx, y - ry); pt(x + rx, y + ry); },
    fillRect(x, y, w, h) { pt(x, y); pt(x + w, y + h); },
    fill() { fills++; }, stroke() { strokes++; }, scale() {},
    set fillStyle(v) {}, set strokeStyle(v) {}, set lineWidth(v) {}, set lineJoin(v) {},
  };
  return { ctx, pts, counts: () => ({ fills, strokes }) };
}

await test('every outline draws inside its 64-unit box, nose up and symmetric', () => {
  const { PLANE_SHAPES, drawPlaneShape } = S();
  for (const k of Object.keys(PLANE_SHAPES)) {
    const r = recorder();
    drawPlaneShape(r.ctx, k, { body: '#fff', fin: '#c00' });
    const xs = r.pts.map(p => p[0]), ys = r.pts.map(p => p[1]);
    assert.ok(Math.min(...xs) >= 0.5 && Math.max(...xs) <= 63.5, `${k} x ${Math.min(...xs)}..${Math.max(...xs)}`);
    assert.ok(Math.min(...ys) >= 0.5 && Math.max(...ys) <= 63.5, `${k} y ${Math.min(...ys)}..${Math.max(...ys)}`);
    const mid = (Math.min(...xs) + Math.max(...xs)) / 2;
    assert.ok(Math.abs(mid - 32) < 0.01, `${k} is off-centre (${mid})`);
    assert.ok(r.counts().fills > 5 && r.counts().strokes > 5, `${k} drew nothing`);
  }
});

await test('a plane on the map carries its outline and size into the globe\'s data', async () => {
  const { planeShapeOf, planeSizeOf } = S();
  const { tailFlightPlans } = await import('../src/components/RouteMap.jsx');
  const { planesGeoJSON } = await import('../src/components/flightsCore.js');
  const { airlineWeeks } = await import('../src/models/schedule.js');
  const ap = getAirport;
  const fleet = [
    { id: 'a1', typeId: 'atr72', tailNumber: 'VH-AAA', status: 'assigned' },
    { id: 'a2', typeId: 'b747400f', tailNumber: 'VH-BBB', status: 'assigned' },
  ];
  const r1 = { id: 'r1', origin: 'SYD', destination: 'CBR', stops: ['SYD', 'CBR'], aircraftId: 'a1', weeklyFrequency: 14 };
  const c1 = { id: 'c1', origin: 'SYD', destination: 'LAX', stops: ['SYD', 'LAX'], aircraftId: 'a2', weeklyFrequency: 3 };
  const weeks = airlineWeeks({ fleet, routes: [r1], cargoRoutes: [c1] }, 6);
  const plans = tailFlightPlans({
    groups: [{ key: 'CBR~SYD', members: [{ r: r1, origin: ap('SYD'), dest: ap('CBR'), chain: [ap('SYD'), ap('CBR')] }] }],
    cargoGroups: [{ key: 'LAX~SYD', members: [{ r: c1, origin: ap('SYD'), dest: ap('LAX'), chain: [ap('SYD'), ap('LAX')] }] }],
    fleet, month: 6, colorOf: () => '#2ee6a0', cargoColor: '#e8833a', weeks,
  });
  const by = Object.fromEntries(plans.map(p => [p.id, p]));
  assert.equal(by.r1?.shape, 'turboprop'); assert.equal(by.c1?.shape, 'jumbo');
  assert.equal(by.c1.size, planeSizeOf(getAircraftType('b747400f')));
  const props = [];
  for (let h = 0; h < 168 && props.length < 40; h += 0.5) props.push(...planesGeoJSON(plans, h, { tips: false }).features.map(f => f.properties));
  const seen = Object.fromEntries(props.map(p => [p.id, p]));
  assert.equal(seen.r1?.shape, planeShapeOf(getAircraftType('atr72')));
  assert.equal(seen.c1?.shape, 'jumbo');
  assert.ok(seen.c1.size > seen.r1.size, 'the jumbo draws bigger than the turboprop');
});

await test('the globe registers a sprite per outline and picks it per plane', () => {
  const src = readFileSync(new URL('../src/components/GlobeMap.jsx', import.meta.url), 'utf8');
  assert.match(src, /for \(const key of Object\.keys\(PLANE_SHAPES\)\)/);
  assert.match(src, /'icon-image': \['concat', `\$\{PLANE_ICON\}-`, \['coalesce', \['get', 'shape'\], 'narrow'\]\]/);
  assert.match(src, /\['\*', 0\.6, \['coalesce', \['get', 'size'\], 1\]\]/);
  assert.doesNotMatch(src, /'icon-image': PLANE_ICON,/, 'one sprite for every plane');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
