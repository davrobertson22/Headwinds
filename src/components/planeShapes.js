// Map plane icons by aircraft class (Discord, 11 Dec 2026: "Aircraft icons
// extension"). Every type flies as an outline that looks like what it is: a
// twin under the wing, a rear-engined T-tail, a three-holer, a quad, a jumbo,
// a turboprop, a piston four, a single, a supersonic delta. Freighters fly as
// their airframe (a 747F is a jumbo, an ATR 72F a turboprop). Bigger aircraft
// draw bigger (PLANE_SHAPES[k].size, a multiplier on the map's icon size).
//
// Everything is drawn top-down, nose north, in a 64-unit box, in the airline's
// two livery colours (body, fin), so it works for any 2D canvas: the globe
// (GlobeMap.jsx), the tests and the preview tool. tools/plane-shapes-test.mjs
// checks every aircraft type gets a shape.
import { AIRCRAFT_FAMILY } from '../data/families.js';

const jetTwin = { engines: [{ x: 43, y: 21.5, w: 4, h: 8.5 }] };

/**
 * The outlines. Fuselage: nose tip at `top`, tail tip at `bottom`, half-width
 * `fw`. Wing and tailplane (`stab`): root leading edge at `y`, `chord` at the
 * root, tip `span` from the centre line, `sweep` units further aft at the tip,
 * `tip` chord there; `kink` gives a jet's inboard trailing-edge extension.
 * Engines (right side, mirrored unless `center`): pods of w × h centred on x,
 * front at y; `prop` adds a spinning disc `prop` units wide.
 */
export const PLANE_SHAPES = {
  narrow: {
    label: 'Narrow-body twin', size: 1,
    body: { top: 3, bottom: 60, fw: 3, nose: 6, tail: 10 },
    wing: { y: 22, chord: 14, span: 30, sweep: 14, tip: 4, kink: true },
    stab: { y: 49, chord: 7, span: 12, sweep: 5, tip: 3 },
    ...jetTwin,
  },
  rear: {
    label: 'Rear-engined T-tail', size: 0.95,
    body: { top: 3, bottom: 60, fw: 2.8, nose: 6, tail: 9 },
    wing: { y: 25, chord: 13, span: 28.5, sweep: 12, tip: 4, kink: true },
    stab: { y: 52, chord: 6, span: 11, sweep: 4, tip: 3 },
    engines: [{ x: 37.4, y: 40, w: 3.8, h: 9.5 }],
  },
  rearQuad: {
    label: 'Rear-engined four', size: 1.05,
    body: { top: 2, bottom: 61, fw: 3, nose: 6, tail: 9 },
    wing: { y: 24, chord: 14, span: 29.5, sweep: 14, tip: 4, kink: true },
    stab: { y: 52, chord: 6, span: 11.5, sweep: 4, tip: 3 },
    engines: [{ x: 37.6, y: 39, w: 3.6, h: 9.5 }, { x: 41.2, y: 40, w: 3.4, h: 9 }],
  },
  narrowQuad: {
    label: 'Four-engined jet', size: 1.05,
    body: { top: 2, bottom: 61, fw: 3, nose: 6, tail: 10 },
    wing: { y: 22, chord: 14, span: 30.5, sweep: 15, tip: 4, kink: true },
    stab: { y: 50, chord: 7, span: 12, sweep: 5, tip: 3 },
    engines: [{ x: 41.5, y: 21.5, w: 3.4, h: 7.5 }, { x: 51.5, y: 27, w: 3.2, h: 7 }],
  },
  wide: {
    label: 'Wide-body twin', size: 1.15,
    body: { top: 2, bottom: 62, fw: 4, nose: 7, tail: 11 },
    wing: { y: 21, chord: 16, span: 31.5, sweep: 17, tip: 4.5, kink: true },
    stab: { y: 50, chord: 8, span: 14, sweep: 6, tip: 3.5 },
    engines: [{ x: 44, y: 20.5, w: 5.2, h: 10 }],
  },
  wideTri: {
    label: 'Wide-body three-holer', size: 1.15,
    body: { top: 2, bottom: 62, fw: 4, nose: 7, tail: 11 },
    wing: { y: 21, chord: 16, span: 31.5, sweep: 17, tip: 4.5, kink: true },
    stab: { y: 50, chord: 8, span: 14, sweep: 6, tip: 3.5 },
    engines: [{ x: 44, y: 20.5, w: 5, h: 9.5 }, { x: 32, y: 43.5, w: 6.4, h: 10.5, center: true }],
  },
  wideQuad: {
    label: 'Wide-body four', size: 1.2,
    body: { top: 2, bottom: 62, fw: 4, nose: 7, tail: 11 },
    wing: { y: 21, chord: 16, span: 31.5, sweep: 17, tip: 4.5, kink: true },
    stab: { y: 50, chord: 8, span: 14, sweep: 6, tip: 3.5 },
    engines: [{ x: 42, y: 20, w: 4.4, h: 8.5 }, { x: 52.5, y: 26.5, w: 4, h: 8 }],
  },
  jumbo: {
    label: 'Jumbo / double deck', size: 1.3,
    body: { top: 1.5, bottom: 62.5, fw: 4.7, nose: 8, tail: 11, hump: 15 },
    wing: { y: 21, chord: 17, span: 31.5, sweep: 17, tip: 4.5, kink: true },
    stab: { y: 50, chord: 8.5, span: 14.5, sweep: 6, tip: 3.5 },
    engines: [{ x: 42.5, y: 19.5, w: 4.8, h: 9 }, { x: 53, y: 26.5, w: 4.4, h: 8.5 }],
  },
  heavySix: {
    label: 'Six-engined heavy lifter', size: 1.4,
    body: { top: 2, bottom: 62, fw: 4.4, nose: 6, tail: 10 },
    wing: { y: 22, chord: 15, span: 31.5, sweep: 9, tip: 5, kink: false },
    stab: { y: 51, chord: 7.5, span: 13, sweep: 3, tip: 4 },
    engines: [{ x: 40.5, y: 20, w: 3.6, h: 8 }, { x: 46.5, y: 22, w: 3.6, h: 8 }, { x: 52.5, y: 24, w: 3.4, h: 7.5 }],
  },
  turboprop: {
    label: 'Turboprop twin', size: 0.82,
    body: { top: 5, bottom: 59, fw: 2.8, nose: 5, tail: 9 },
    wing: { y: 23, chord: 8.5, span: 30, sweep: 1.5, tip: 5, kink: false },
    stab: { y: 50, chord: 6, span: 11, sweep: 2, tip: 4 },
    engines: [{ x: 42, y: 19, w: 4, h: 12, prop: 12 }],
  },
  propQuad: {
    label: 'Four-engined propliner', size: 0.98,
    body: { top: 4, bottom: 60, fw: 3, nose: 5, tail: 9 },
    wing: { y: 23, chord: 9.5, span: 31, sweep: 2.5, tip: 5, kink: false },
    stab: { y: 50, chord: 6.5, span: 12, sweep: 2, tip: 4 },
    engines: [{ x: 40, y: 19.5, w: 3.6, h: 10, prop: 9 }, { x: 50.5, y: 20.5, w: 3.4, h: 9.5, prop: 9 }],
  },
  single: {
    label: 'Single-engined utility', size: 0.66,
    body: { top: 6, bottom: 58, fw: 3, nose: 3, tail: 10 },
    wing: { y: 22, chord: 9, span: 29, sweep: 0.5, tip: 6.5, kink: false },
    stab: { y: 49, chord: 6, span: 10, sweep: 1, tip: 4.5 },
    engines: [{ x: 32, y: 5.5, w: 0, h: 0, prop: 13, center: true }],
  },
  supersonic: {
    label: 'Supersonic delta', size: 1.05,
    body: { top: 1, bottom: 62, fw: 2.3, nose: 12, tail: 6 },
    delta: true,
    engines: [{ x: 37.4, y: 42, w: 3.4, h: 13 }, { x: 40.8, y: 42, w: 3.4, h: 13 }],
  },
};

// Families whose shape their category doesn't tell (rear-mounted engines,
// three and four engines, four propellers, singles), and freighters' airframes.
const FAMILY_SHAPE = {
  boeing_717: 'rear', boeing_727: 'rear', mcd_md80: 'rear', sud_caravelle: 'rear',
  hs_trident: 'rear', tupolev_tu154: 'rear', yakovlev_yak42: 'rear', bac_111: 'rear',
  vickers_vc10: 'rearQuad', ilyushin_il62: 'rearQuad',
  boeing_707: 'narrowQuad', mcd_dc8: 'narrowQuad', convair_cv990: 'narrowQuad', bae_146: 'narrowQuad',
  dh_comet: 'narrow', tupolev_tu104: 'narrow',
  airbus_a340: 'wideQuad', ilyushin: 'wideQuad', ilyushin_il76: 'narrowQuad',
  mcd_dc10: 'wideTri', lockheed_l1011: 'wideTri',
  boeing_747: 'jumbo', airbus_a380: 'jumbo', antonov_an124: 'wideQuad',
  embraer_ejet: 'narrow', sukhoi_ssj: 'narrow', mitsubishi_msj: 'narrow', antonov: 'narrow',
  utility_tp: 'turboprop',
  dhc_dash7: 'propQuad', lockheed_l188: 'propQuad', vickers_viscount: 'propQuad', vickers_vanguard: 'propQuad',
  bristol_britannia: 'propQuad', ilyushin_il18: 'propQuad', douglas_piston: 'propQuad', canadair_northstar: 'propQuad',
  lockheed_connie: 'propQuad', boeing_377: 'propQuad', antonov_an12: 'propQuad', canadair_cl44: 'propQuad',
  lockheed_c130: 'propQuad',
  atr: 'turboprop', curtiss_c46: 'turboprop',
  boeing_737: 'narrow', airbus_a320: 'narrow', boeing_757: 'narrow', embraer_ejet_f: 'narrow',
  boeing_767: 'wide', airbus_a330: 'wide', boeing_777: 'wide', airbus_a350: 'wide', airbus_a300: 'wide',
};
const TYPE_SHAPE = {
  pc12: 'single', c208b: 'single', an225: 'heavySix', il96300: 'wideQuad', il86: 'wideQuad',
  tu204: 'narrow', tu134: 'rear', il14: 'turboprop', c408: 'turboprop',
};
const CATEGORY_SHAPE = {
  'Narrow Body': 'narrow', 'Wide Body': 'wide', 'Double Deck': 'jumbo', 'Turboprop': 'turboprop',
  'Regional Jet': 'rear', 'Supersonic': 'supersonic',
};
// Smaller or bigger than their shape's usual size: regional jets and
// bizjets fly a rear-engined outline drawn smaller than a DC-9's; the
// An-124 and An-225 out-size even a jumbo.
const SIZE_BY_CATEGORY = { 'Regional Jet': 0.82 };
const TYPE_SIZE = {
  cj4: 0.64, phenom300e: 0.64, cl350: 0.7, g650er: 0.78, an124: 1.4, an225: 1.5,
  a380: 1.38, l410: 0.7, b1900d: 0.7, js31: 0.7, do228: 0.7, dhc6: 0.72, bn2islander: 0.62, emb110: 0.7,
};

/** The shape key for an aircraft type (falls back to the narrow-body twin). */
export function planeShapeOf(type) {
  if (!type) return 'narrow';
  const fam = AIRCRAFT_FAMILY[type.id];
  return TYPE_SHAPE[type.id] ?? (type.category === 'Supersonic' ? 'supersonic' : null)
    ?? FAMILY_SHAPE[fam] ?? CATEGORY_SHAPE[type.category] ?? 'narrow';
}

/** Icon size multiplier on the map (1 = the narrow-body twin, today's plane). */
export function planeSizeOf(type) {
  if (!type) return 1;
  const shape = planeShapeOf(type);
  return TYPE_SIZE[type.id]
    ?? (type.category === 'Regional Jet' && shape === 'rear' ? SIZE_BY_CATEGORY['Regional Jet'] : null)
    ?? (type.category === 'Regional Jet' && shape === 'narrow' ? 0.88 : null)
    ?? PLANE_SHAPES[shape].size;
}

// ── Drawing ──────────────────────────────────────────────────────────────────
const OUTLINE = 'rgba(2, 6, 18, 0.85)';
const HALO = 'rgba(255, 255, 255, 0.22)';

function mirror(pts) { return pts.map(([x, y]) => [64 - x, y]); }
function poly(ctx, pts) {
  ctx.beginPath();
  pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.closePath();
}

// One side of a wing or tailplane, root to tip, as a polygon.
function surface(s, fw) {
  const x0 = 32 + fw - 0.4, x1 = 32 + s.span;
  const lead = (x) => s.y + s.sweep * (x - x0) / (x1 - x0);
  const pts = [[x0, s.y], [x1, lead(x1)], [x1, lead(x1) + s.tip]];
  if (s.kink) {
    const xk = x0 + (x1 - x0) * 0.36;
    pts.push([xk, lead(xk) + s.tip + (s.chord - s.tip) * 0.38]);
  }
  pts.push([x0, s.y + s.chord]);
  return pts;
}

function fuselage(ctx, b) {
  const L = 32 - b.fw, R = 32 + b.fw;
  const tailStart = b.bottom - b.tail;
  ctx.beginPath();
  ctx.moveTo(32, b.top);
  ctx.bezierCurveTo(32 + b.fw * 0.7, b.top, R, b.top + b.nose * 0.45, R, b.top + b.nose);
  if (b.hump) {
    // The 747's upper deck: a touch wider over the first third.
    ctx.bezierCurveTo(R + 0.5, b.top + b.nose + 2, R + 0.5, b.top + b.hump - 2, R, b.top + b.hump);
  }
  ctx.lineTo(R, tailStart);
  ctx.bezierCurveTo(R, tailStart + b.tail * 0.55, 32 + 1.2, b.bottom - 1.5, 32 + 0.9, b.bottom);
  ctx.lineTo(32 - 0.9, b.bottom);
  ctx.bezierCurveTo(32 - 1.2, b.bottom - 1.5, L, tailStart + b.tail * 0.55, L, tailStart);
  if (b.hump) {
    ctx.lineTo(L, b.top + b.hump);
    ctx.bezierCurveTo(L - 0.5, b.top + b.hump - 2, L - 0.5, b.top + b.nose + 2, L, b.top + b.nose);
  } else ctx.lineTo(L, b.top + b.nose);
  ctx.bezierCurveTo(L, b.top + b.nose * 0.45, 32 - b.fw * 0.7, b.top, 32, b.top);
  ctx.closePath();
}

// Concorde's ogee delta, one side.
function deltaSide(b) {
  const x0 = 32 + b.fw - 0.4;
  return [[x0, 15], [36.5, 27], [44, 40], [55.5, 52.5], [56, 56], [x0, 57.5]];
}
function deltaPath(ctx, b) {
  const r = deltaSide(b);
  ctx.beginPath();
  ctx.moveTo(...r[0]);
  ctx.quadraticCurveTo(35.5, 25, r[2][0], r[2][1]);
  ctx.lineTo(...r[3]); ctx.lineTo(...r[4]); ctx.lineTo(...r[5]);
  const l = mirror(r);
  ctx.lineTo(...l[5]); ctx.lineTo(...l[4]); ctx.lineTo(...l[3]); ctx.lineTo(...l[2]);
  ctx.quadraticCurveTo(64 - 35.5, 25, ...l[0]);
  ctx.closePath();
}

function enginePods(shape) {
  const pods = [];
  for (const e of shape.engines ?? []) {
    pods.push(e);
    if (!e.center) pods.push({ ...e, x: 64 - e.x });
  }
  return pods;
}
function podPath(ctx, e) {
  if (!(e.w > 0)) return false;
  const x = e.x - e.w / 2, r = Math.min(e.w / 2, 2);
  ctx.beginPath();
  ctx.roundRect ? ctx.roundRect(x, e.y, e.w, e.h, r) : ctx.rect(x, e.y, e.w, e.h);
  return true;
}
function propPath(ctx, e) {
  if (!e.prop) return false;
  ctx.beginPath();
  ctx.ellipse(e.x, e.y - 0.6, e.prop / 2, 1.1, 0, 0, Math.PI * 2);
  return true;
}

/**
 * Draws `key` on ctx (already scaled so the icon is 64 × 64 units), nose up.
 * colors: { body, fin } — the livery's fuselage and tail colours.
 */
export function drawPlaneShape(ctx, key, colors) {
  const s = PLANE_SHAPES[key] ?? PLANE_SHAPES.narrow;
  const b = s.body;
  const pods = enginePods(s);
  const wings = s.delta ? [] : [surface(s.wing, b.fw), surface(s.stab, b.fw)];
  const parts = () => {
    const out = [];
    for (const w of wings) { out.push(() => poly(ctx, w)); out.push(() => poly(ctx, mirror(w))); }
    if (s.delta) out.push(() => deltaPath(ctx, b));
    for (const e of pods) { out.push(() => podPath(ctx, e)); out.push(() => propPath(ctx, e)); }
    out.push(() => fuselage(ctx, b));
    return out;
  };
  ctx.lineJoin = 'round';
  // A faint light halo, then the dark outline, round every part: a dark
  // livery still reads on the night side of the globe.
  for (const [style, width] of [[HALO, 5], [OUTLINE, 3]]) {
    ctx.strokeStyle = style; ctx.lineWidth = width;
    for (const p of parts()) if (p() !== false) ctx.stroke();
  }
  // Wings and tailplane, shaded a step darker than the fuselage.
  ctx.fillStyle = colors.body;
  for (const w of wings) { poly(ctx, w); ctx.fill(); poly(ctx, mirror(w)); ctx.fill(); }
  if (s.delta) { deltaPath(ctx, b); ctx.fill(); }
  ctx.fillStyle = 'rgba(2, 6, 18, 0.13)';
  if (wings[0]) { poly(ctx, wings[0]); ctx.fill(); poly(ctx, mirror(wings[0])); ctx.fill(); }
  if (s.delta) { deltaPath(ctx, b); ctx.fill(); }
  // Tailplane in the fin colour.
  if (wings[1]) {
    ctx.fillStyle = colors.fin;
    poly(ctx, wings[1]); ctx.fill(); poly(ctx, mirror(wings[1])); ctx.fill();
  }
  // Propeller discs: a light blur ahead of each nacelle.
  ctx.fillStyle = 'rgba(232, 240, 252, 0.6)';
  for (const e of pods) if (propPath(ctx, e)) ctx.fill();
  // Engines under the wing (a tail engine sits on the fuselage, drawn after).
  const under = pods.filter(e => !e.center);
  const shadeEngine = (e) => {
    if (!podPath(ctx, e)) return;
    ctx.fillStyle = colors.body; ctx.fill();
    ctx.fillStyle = 'rgba(2, 6, 18, 0.24)'; ctx.fill();
    ctx.fillStyle = 'rgba(2, 6, 18, 0.55)';
    ctx.fillRect(e.x - e.w / 2 + 0.6, e.y + 0.3, e.w - 1.2, 1.1);
  };
  under.forEach(shadeEngine);
  ctx.fillStyle = colors.body;
  fuselage(ctx, b); ctx.fill();
  pods.filter(e => e.center).forEach(shadeEngine);
  // The fin, seen from above: a stripe down the tail in the fin colour.
  const finTop = s.delta ? b.bottom - 14 : s.stab.y - 6;
  ctx.fillStyle = colors.fin;
  ctx.beginPath();
  ctx.moveTo(32, finTop);
  ctx.lineTo(32 + 0.95, finTop + 3);
  ctx.lineTo(32 + 0.95, b.bottom - 0.6);
  ctx.lineTo(32 - 0.95, b.bottom - 0.6);
  ctx.lineTo(32 - 0.95, finTop + 3);
  ctx.closePath();
  ctx.fill();
  // Cockpit windows.
  ctx.fillStyle = 'rgba(2, 6, 18, 0.6)';
  ctx.beginPath();
  ctx.ellipse(32, b.top + Math.min(b.nose * 0.55, 4.2), b.fw * 0.62, 0.85, 0, Math.PI, 0);
  ctx.fill();
}

/** ImageData of `key` in `colors`, `px` pixels square (MapLibre addImage). */
export function planeShapeImage(key, colors, px = 128, doc = globalThis.document) {
  const c = doc.createElement('canvas');
  c.width = c.height = px;
  const ctx = c.getContext('2d');
  ctx.scale(px / 64, px / 64);
  drawPlaneShape(ctx, key, colors);
  return ctx.getImageData(0, 0, px, px);
}
