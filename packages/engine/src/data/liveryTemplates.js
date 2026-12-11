// Aircraft side-view templates the livery is painted onto.
//
// Two sources:
//  - the 737-800 is Norebbo's all-white airliner illustration, bought
//    (shopnorebbo.com) and shipped as apps/headwinds-web/brand/livery-b737-800.png, with its
//    parts traced by hand as polygons (below);
//  - every other type comes from the Airline Empires community template
//    pack, built in Tailwinds by tools/build-livery-templates.py; the
//    artwork is public/livery/ and the specs data/liveryTemplatesPack.js.
//    Those carry `parts` as the URL of a part map (red channel = part id)
//    instead of polygons; the landmarks are the same shape.
// Each template carries, in the coordinate space of the ORIGINAL 4629-wide
// crop (the shipped PNG may be smaller; the painter scales):
//   size    [w, h] of that coordinate space
//   parts   polygons that split the silhouette into recolourable regions —
//           everything opaque that no polygon claims is fuselage.
//           Precedence where they overlap: stab > engine > winglet > wing > fin.
//   body    crown / belly / window row / nose / tail landmarks the style
//           shapes (cheatline, swoosh, belly, …) are drawn against
//   titles  the x-span for the airline name, above the window line
//   logo    centre and size of the logo box on the fin
//   fuselageLogo  vertical centre, size and gap to the name of the logo on
//           the forward fuselage; it starts at titles.x0 and the name moves aft
//
// Mirror of Tailwinds src/data/liveryTemplates.js — keep the two in step.

import { PACK_TEMPLATES } from './liveryTemplatesPack.js';

const NOREBBO_TEMPLATES = {
  'b737-800': {
    id: 'b737-800',
    name: 'Boeing 737-800',
    url: '/livery-b737-800.png',
    credit: 'Aircraft artwork by Norebbo, used under licence',
    size: [4629, 1364],
    parts: {
      fin: [
        [[3300, 0], [4447, 0], [4447, 793], [3300, 793]],
        [[4447, 0], [4700, 0], [4700, 1400], [4447, 1400]],
      ],
      stab: [
        [[3945, 897], [4060, 868], [4300, 822], [4520, 790], [4627, 776], [4627, 788], [4520, 806], [4300, 845], [4080, 892], [3960, 912]],
      ],
      wing: [
        [[1830, 1092], [2000, 1055], [2300, 1005], [2700, 950], [2865, 955], [2760, 1030], [2700, 1090], [2660, 1140], [2560, 1180], [2400, 1200], [2150, 1200], [1990, 1170], [1960, 1120], [1900, 1110]],
      ],
      winglet: [
        [[2690, 952], [2945, 676], [3000, 670], [3005, 690], [2870, 956]],
      ],
      engine: [
        [[1600, 1085], [1960, 1085], [1960, 1140], [2100, 1180], [2100, 1270], [1960, 1310], [1900, 1364], [1500, 1364], [1470, 1330], [1470, 1140], [1500, 1105], [1600, 1105]],
      ],
    },
    body: { crown: 793, belly: 1266, windowTop: 942, windowBottom: 988, noseX: 0, tailX: 4447 },
    titles: { x0: 700, x1: 1800 },
    logo: { cx: 4160, cy: 440, size: 290 },
    fuselageLogo: { cy: 842, size: 84, gap: 32 },
  },
};

export const LIVERY_TEMPLATES = { ...NOREBBO_TEMPLATES, ...PACK_TEMPLATES };

export const DEFAULT_LIVERY_TEMPLATE = 'b737-800';

// Aircraft type id (data/aircraft.js) → template id. A type without its own
// template (a near-miss variant, or one the pack lacks) has none: callers
// fall back to the category template.
const TYPE_TEMPLATE = { b737800: 'b737-800' };
for (const t of Object.values(PACK_TEMPLATES)) for (const id of t.aircraft ?? []) TYPE_TEMPLATE[id] = t.id;

/** The template drawn for this aircraft type, or null when it has none. */
export function liveryTemplateForType(typeId) {
  return LIVERY_TEMPLATES[TYPE_TEMPLATE[typeId]] ?? null;
}

/**
 * The templates for a fleet, most-flown type first: [{ template, count }].
 * Aircraft without a template of their own are left out.
 */
export function liveryTemplatesForFleet(fleet) {
  const counts = new Map();
  for (const a of fleet ?? []) {
    const t = liveryTemplateForType(a?.typeId);
    if (t) counts.set(t.id, (counts.get(t.id) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]).map(([id, count]) => ({ template: LIVERY_TEMPLATES[id], count }));
}

// Aircraft category (data/aircraft.js `category`) → template id, for a type
// that has no template of its own.
const CATEGORY_TEMPLATE = {
  'Narrow Body':  'b737-800',
  'Wide Body':    'b737-800',
  'Double Deck':  'b737-800',
  'Regional Jet': 'b737-800',
  'Turboprop':    'b737-800',
  'Freighter':    'b737-800',
  'Supersonic':   'b737-800',
};

export function liveryTemplateFor(category) {
  return LIVERY_TEMPLATES[CATEGORY_TEMPLATE[category] ?? DEFAULT_LIVERY_TEMPLATE] ?? LIVERY_TEMPLATES[DEFAULT_LIVERY_TEMPLATE];
}

export function getLiveryTemplate(id) {
  return LIVERY_TEMPLATES[id] ?? null;
}
