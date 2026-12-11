// The Market, grouped by aircraft family (Discord, 11 Dec 2026: "Aircraft
// Family Types" — manufacturer → passenger/cargo → 737 series → 737-100,
// -200, -300…). Two hundred types in one scroll made a known type hard to
// find; grouped, the list is one tile per family and a tap opens its variants.
//
//   passesMarketKind(type, kind)   the Passenger / Cargo / All switch
//   groupMarketByFamily(types)     the visible types as families, in list order
//   familySummary(types, opts)     what a family tile says (counts and ranges)
//
// Families come from data/families.js (the maintenance and type-rating
// families, so a "family" here is the one your crews and hangars already
// treat as one). A type with no family stands alone.
import { AIRCRAFT_FAMILY, FAMILY_INFO } from '../data/families.js';

export const MARKET_KINDS = ['all', 'pax', 'cargo'];
export const MARKET_KIND_LABELS = { all: 'All', pax: 'Passenger', cargo: 'Cargo' };

/** Does `type` belong under the switch's choice? Freighters are cargo; everything else passenger. */
export function passesMarketKind(type, kind = 'all') {
  if (kind === 'pax') return !type?.freighter;
  if (kind === 'cargo') return !!type?.freighter;
  return true;
}

/** The family key a type groups under; a type with none groups alone. */
export function familyKeyOf(type) {
  return AIRCRAFT_FAMILY[type?.id] ?? `type:${type?.id}`;
}

/**
 * The given types (already filtered and in display order) as families:
 * [{ key, name, manufacturer, types }], each family placed where its first
 * member appears, its members by year of entry into service (737-100, -200,
 * -300…; the order given breaks ties). A family name is the
 * family table's ("Boeing 737", "Airbus A320 / A321"); a lone type keeps its
 * own name.
 */
export function groupMarketByFamily(types = []) {
  const byKey = new Map();
  for (const t of types) {
    const key = familyKeyOf(t);
    let g = byKey.get(key);
    if (!g) {
      g = { key, name: FAMILY_INFO[key]?.name ?? t.name, manufacturer: t.manufacturer, types: [] };
      byKey.set(key, g);
    }
    g.types.push(t);
  }
  const groups = [...byKey.values()];
  for (const g of groups) {
    const at = new Map(g.types.map((t, i) => [t, i]));
    g.types.sort((a, b) => ((a.eis ?? 9999) - (b.eis ?? 9999)) || (at.get(a) - at.get(b)));
  }
  return groups;
}

const span = (vals) => {
  const v = vals.filter((x) => Number.isFinite(x) && x > 0);
  return v.length ? [Math.min(...v), Math.max(...v)] : null;
};

/**
 * A family tile's figures. `leaseOf(type)` gives the weekly lease the card
 * shows (era pricing), `ownedOf(type)` how many you fly or have on order.
 * seats: passenger types only; payload: freighters only (tonnes).
 */
export function familySummary(types = [], { leaseOf = (t) => t.weeklyLease, ownedOf = () => 0 } = {}) {
  return {
    count: types.length,
    seats: span(types.filter((t) => !t.freighter).map((t) => t.seats)),
    payload: span(types.filter((t) => t.freighter).map((t) => t.payloadTonnes)),
    range: span(types.map((t) => t.range)),
    lease: span(types.map((t) => leaseOf(t))),
    owned: types.reduce((s, t) => s + (ownedOf(t) || 0), 0),
    freighters: types.filter((t) => t.freighter).length,
  };
}
