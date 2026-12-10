// The Market page draws ~200 aircraft cards (~22,000 elements). Each card
// skips layout and paint while it is off screen (content-visibility: auto in
// src/index.css): opening Market at phone speed went from ~305 ms of long
// tasks to 0–60 ms (headless Chromium, 4× CPU throttle, 10 Dec 2026). The
// placeholder size has to stay near a real card's, or the scrollbar jumps as
// cards come into view.
//
//   node tools/market-cards-paint-test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';

const css = fs.readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${e.message}`); failed++; }
}

test('market cards skip layout while off screen', () => {
  assert.match(css, /\.aircraft-market-grid\s*>\s*\*\s*\{[^}]*content-visibility:\s*auto/);
});

test('with a placeholder near a real card\'s height, remembered once drawn', () => {
  const sizes = [...css.matchAll(/\.aircraft-market-grid\s*>\s*\*\s*\{[^}]*contain-intrinsic-size:\s*auto\s+(\d+)px/g)].map(m => Number(m[1]));
  assert.ok(sizes.length >= 2, 'a desktop and a phone size');
  for (const px of sizes) assert.ok(px >= 600 && px <= 1000, `${px}px is far from a card's ~700–860px`);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
