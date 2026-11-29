// Data-integrity guards for the airport table and same-metro suppression (P4).
//   H4  — no exurban field carries a whole metro's population (HPN/SWF were 20.1)
//   H18 — different-city pairs a road/rail run apart carry no air O&D; genuine
//         water/island hops in the same band keep their demand (allow-list)
//   Dakar — DKR is the old Senghor airport at its own site, not a DSS duplicate;
//           the two are one metro, so no DKR–DSS demand; no duplicate locations left
//
// Run: node tools/data-integrity-test.mjs
import { AIRPORTS, getAirport } from '../src/data/airports.js';
import {
  distanceKm, baseCityPairDemand, cargoCityPairDemand,
  isSameMetro, isSurfaceConnected, isSameLocation,
  WATER_HOP_PAIRS, SAME_METRO_MAX_KM, SURFACE_CONNECTED_MAX_KM, SAME_LOCATION_MAX_KM,
} from '../src/utils/market.js';

let passed = 0, failed = 0;
const ok  = (m) => { passed++; };
const bad = (m) => { failed++; console.log('  FAIL:', m); };
const eq  = (a, b, m) => (a === b ? ok(m) : bad(`${m} — got ${a}, expected ${b}`));
const truthy = (v, m) => (v ? ok(m) : bad(m));

// ── H4: exurban New York fields no longer carry the whole metro's 20.1 M ──────
truthy(getAirport('HPN').population < 2, 'HPN (White Plains) resident mass < 2 M');
truthy(getAirport('SWF').population < 2, 'SWF (Newburgh) resident mass < 2 M');

// ── Dakar: two real airports, one metro; no duplicate locations anywhere ─────
eq(getAirport('DKR').name, 'Léopold Sédar Senghor Intl', 'DKR is the old Senghor airport');
eq(isSameLocation(getAirport('DKR'), getAirport('DSS')), false, 'DKR/DSS are distinct sites');
truthy(distanceKm(getAirport('DKR'), getAirport('DSS')) > 40, 'DKR sits ~45 km west of DSS');
eq(isSameMetro(getAirport('DKR'), getAirport('DSS')), true, 'DKR/DSS are one Dakar metro');
eq(baseCityPairDemand('DKR', 'DSS'), 0, 'no DKR-DSS demand');
eq(isSameLocation(getAirport('JFK'), getAirport('LAX')), false, 'JFK/LAX not same location');
const dupPairs = [];
for (let i = 0; i < AIRPORTS.length; i++) for (let j = i + 1; j < AIRPORTS.length; j++) {
  const a = AIRPORTS[i], b = AIRPORTS[j];
  if (a.code !== b.code && distanceKm(a, b) < SAME_LOCATION_MAX_KM) dupPairs.push(`${a.code}-${b.code}`);
}
eq(dupPairs.sort().join(','), '', 'no two distinct airports share a location');

// ── H18: road/rail pairs suppressed, water/island hops spared ─────────────────
const SUPPRESSED_TARGETS = [
  ['HKG','SZX'], ['SIN','JHB'], ['MCO','SFB'], ['FUK','KKJ'], ['SUB','MLG'],
  ['AMS','RTM'], ['VIE','BTS'], ['DUS','CGN'], ['SEA','PAE'], ['MAN','LPL'],
];
for (const [o, d] of SUPPRESSED_TARGETS) {
  eq(baseCityPairDemand(o, d), 0, `pax demand suppressed ${o}-${d}`);
  eq(cargoCityPairDemand(o, d), 0, `cargo demand suppressed ${o}-${d}`);
}
const WATER_HOPS = [
  ['ACK','HYA'], ['SAB','SXM'], ['YCD','YVR'], ['YVR','YYJ'], ['EFL','ZTH'],
  ['CUN','CZM'], ['SJU','VQS'], ['ACE','FUE'], ['GIB','TTU'],
];
for (const [o, d] of WATER_HOPS) {
  truthy(baseCityPairDemand(o, d) > 0, `water-hop demand preserved ${o}-${d}`);
}

// ── Irish regional fields (Sep 2026): Aran Islands hops sit INSIDE the 35 km
//    same-metro backstop and must still carry demand; Belfast's two airports
//    are one metro; road-linked neighbours stay suppressed ─────────────────────
for (const [o, d] of [['NNR','IOR'], ['NNR','INQ'], ['NNR','IIA'], ['IIA','IOR'], ['INQ','IOR'], ['IIA','INQ'], ['GWY','IOR']]) {
  eq(isSameMetro(getAirport(o), getAirport(d)), false, `${o}-${d} water hop is not same-metro`);
  truthy(baseCityPairDemand(o, d) > 0, `Aran Islands hop carries demand ${o}-${d}`);
}
eq(isSameMetro(getAirport('BFS'), getAirport('BHD')), true, 'BFS/BHD are one Belfast metro');
eq(baseCityPairDemand('BFS', 'BHD'), 0, 'no BFS-BHD demand');
eq(baseCityPairDemand('BHD', 'MAN'), baseCityPairDemand('BFS', 'MAN'), 'BHD and BFS price the same Belfast-Manchester market');
for (const [o, d] of [['GWY','NNR'], ['SXL','NOC'], ['BYT','KIR']]) {
  eq(baseCityPairDemand(o, d), 0, `road-linked pair suppressed ${o}-${d}`);
}
eq(isSameMetro(getAirport('ACK'), getAirport('MVY')), false, 'non-registry pair outside the backstop unaffected');
eq(isSameMetro(getAirport('LHR'), getAirport('LCY')), true, 'registry metros still same-metro');

// ── London Southend + southern Italy (Oct 2026): SEN is a London metro member
//    pricing the shared London market; Salerno-Naples and Taranto-Brindisi are
//    road/rail neighbours in the surface-connected band ─────────────────────────
eq(isSameMetro(getAirport('SEN'), getAirport('LHR')), true, 'SEN is in the London metro');
eq(baseCityPairDemand('SEN', 'AMS'), baseCityPairDemand('LGW', 'AMS'), 'SEN and LGW price the same London-Amsterdam market');
for (const [o, d] of [['QSR','NAP'], ['TAR','BDS']]) {
  eq(baseCityPairDemand(o, d), 0, `road-linked pair suppressed ${o}-${d}`);
}
for (const [o, d] of [['CRV','BGY'], ['TAR','MXP'], ['FOG','LIN'], ['QSR','BGY']]) {
  truthy(baseCityPairDemand(o, d) > 0, `new southern Italian field carries demand ${o}-${d}`);
}

// ── Niigata, Noida, Yorkshire (Oct 2026): DXN is a Delhi metro member pricing
//    the shared Delhi market; Doncaster's road neighbours carry no demand ──────
eq(isSameMetro(getAirport('DXN'), getAirport('DEL')), true, 'DXN is in the Delhi metro');
eq(baseCityPairDemand('DXN', 'DEL'), 0, 'no DXN-DEL demand');
eq(baseCityPairDemand('DXN', 'BLR'), baseCityPairDemand('DEL', 'BLR'), 'DXN and DEL price the same Delhi-Bengaluru market');
for (const [o, d] of [['DSA','LBA'], ['DSA','HUY']]) {
  eq(baseCityPairDemand(o, d), 0, `road-linked pair suppressed ${o}-${d}`);
}
for (const [o, d] of [['KIJ','CTS'], ['KIJ','ICN'], ['DSA','AMS'], ['LBA','DUB'], ['LBA','STN']]) {
  truthy(baseCityPairDemand(o, d) > 0, `new field carries demand ${o}-${d}`);
}

// ── Egypt (Oct 2026): SPX and CCE are Cairo metro members pricing the shared
//    Cairo market; the four new outstation fields carry demand of their own ──
for (const code of ['SPX', 'CCE']) {
  eq(isSameMetro(getAirport(code), getAirport('CAI')), true, `${code} is in the Cairo metro`);
  eq(baseCityPairDemand(code, 'CAI'), 0, `no ${code}-CAI demand`);
  eq(baseCityPairDemand(code, 'JED'), baseCityPairDemand('CAI', 'JED'), `${code} and CAI price the same Cairo-Jeddah market`);
}
eq(baseCityPairDemand('SPX', 'CCE'), 0, 'no SPX-CCE demand');
for (const [o, d] of [['HMB','CAI'], ['HMB','JED'], ['ABS','CAI'], ['ABS','ASW'], ['DBB','CAI'], ['DBB','DXB'], ['MUH','CAI']]) {
  truthy(baseCityPairDemand(o, d) > 0, `new field carries demand ${o}-${d}`);
}

// ── Finland west coast, Åland and Lapland, plus Ilulissat (Nov 2026, Discord):
//    each new field carries demand on its natural routes ──
for (const [o, d] of [['VAA','HEL'], ['VAA','UME'], ['MHQ','ARN'], ['MHQ','HEL'], ['KAO','HEL'], ['KTT','HEL'], ['JAV','GOH'], ['JAV','SFJ']]) {
  truthy(baseCityPairDemand(o, d) > 0, `new field carries demand ${o}-${d}`);
}

// ── Allow-list hygiene: every entry is two real airports, in the 2–65 km band (sub-35 km entries are spared from the same-metro backstop too) ─
for (const key of WATER_HOP_PAIRS) {
  const [x, y] = key.split('|');
  const ax = getAirport(x), ay = getAirport(y);
  if (!ax || !ay) { bad(`allow-list entry ${key} references an unknown airport`); continue; }
  const km = distanceKm(ax, ay);
  truthy(km >= SAME_LOCATION_MAX_KM && km < SURFACE_CONNECTED_MAX_KM,
    `allow-list ${key} is in the ${SAME_LOCATION_MAX_KM}-${SURFACE_CONNECTED_MAX_KM} km band (${km.toFixed(1)} km)`);
}

// ── Coverage canary: the in-band split is pinned, so a NEW short different-city
//    pair added to airports.js trips this test for review (classify it: leave it
//    suppressed if road/rail links the cities, or add it to WATER_HOP_PAIRS). ──
let suppressed = 0, spared = 0;
for (let i = 0; i < AIRPORTS.length; i++) for (let j = i + 1; j < AIRPORTS.length; j++) {
  const a = AIRPORTS[i], b = AIRPORTS[j];
  const km = distanceKm(a, b);
  if (km < SAME_METRO_MAX_KM || km >= SURFACE_CONNECTED_MAX_KM) continue;
  if (a.city === b.city || isSameMetro(a, b, km)) continue;
  if (isSurfaceConnected(a, b, km)) suppressed++; else spared++;
}
eq(suppressed, 135, 'in-band suppressed pair count (re-pin after a reviewed airport-data change)');
eq(spared, 31, 'in-band spared (water-hop) pair count');

console.log(`\ndata-integrity: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
