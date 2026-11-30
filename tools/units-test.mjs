// Display units (Discord, 2026-11-29): one switch between metric and imperial.
// Pins each conversion, the switch itself, and that no screen prints a raw
// distance, runway or tonnage unit by hand (those would ignore the setting).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const store = new Map();
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
const U = await import('../src/utils/units.js');

let passed = 0, failed = 0;
function t(name, fn) { try { fn(); passed++; console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n      ' + e.message); } }

t('metric is the default and shows the game as before', () => {
  assert.equal(U.getUnits(), 'metric');
  assert.equal(U.fmtKm(5570), '5,570 km');
  assert.equal(U.fmtKmh(840), '840 km/h');
  assert.equal(U.fmtT(1240), '1,240 t');
  assert.equal(U.fmtT(4.5), '4.5 t');
  assert.equal(U.fmtFt(8202), '2,500 m');
  assert.equal(U.fmtKg(100), '100 kg');
});

t('imperial converts every unit and is remembered', () => {
  U.setUnits('imperial');
  assert.equal(store.get(U.UNITS_KEY), 'imperial');
  assert.equal(U.fmtKm(5570), '3,461 mi');
  assert.equal(U.fmtKmh(840), '522 mph');
  assert.equal(U.fmtT(1000), '1,102 tons');
  assert.equal(U.fmtFt(8202), '8,202 ft');
  assert.equal(U.fmtKg(100), '220 lb');
  assert.equal(U.distUnit(), 'mi');
  assert.ok(Math.abs(U.distToKm(1000) - 1609.344) < 1e-9, 'typed miles convert back to km');
  U.toggleUnits();
  assert.equal(U.getUnits(), 'metric');
  assert.equal(U.distToKm(1000), 1000);
});

t('a missing value prints zero rather than crashing', () => {
  assert.equal(U.fmtKm(undefined), '0 km');
  assert.equal(U.fmtFt(null), '0 m');
});

t('no screen prints a distance, runway or tonnage unit by hand', () => {
  const dir = path.resolve(import.meta.dirname, '../src/components');
  const bad = [];
  const rx = /(?:toLocaleString\(\)\}|\}) ?(?:km\b(?!\/)|ft\b|t\b(?![=(])|tonnes\b)/;
  for (const f of fs.readdirSync(dir)) {
    if (!/\.jsx?$/.test(f)) continue;
    fs.readFileSync(path.join(dir, f), 'utf8').split('\n').forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line)) return;
      if (/toLocaleString\(\)\} ?(km\b(?!\/)|ft\b|t\b(?![=(])|tonnes\b)/.test(line)) bad.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(bad, [], 'use fmtKm / fmtFt / fmtT from utils/units.js');
});

console.log(`\nunits: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
