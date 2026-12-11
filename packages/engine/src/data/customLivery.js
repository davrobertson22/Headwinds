// Player-uploaded liveries: a painted side view per aircraft template.
//
// A player downloads the blank template for a type (the editor's "Download
// blank template"), paints it in any image editor and uploads it. The upload
// replaces the colour-picker livery on that template only; every other type
// keeps the painted scheme. Stored as `state.customLiveries`:
//   { [templateId]: 'data:image/webp;base64,…' } — or absent/null for none.
//
// Pure data, shared by the reducer (SET_CUSTOM_LIVERY), the editor and, in
// Headwinds, the server decision guard. Keep the copies in step:
// Tailwinds src/data/customLivery.js.

import { LIVERY_TEMPLATES } from './liveryTemplates.js';

/** Types a player can upload for at once — bounds the save (6 × 256 KB). */
export const MAX_CUSTOM_LIVERIES = 6;
/** Per image, as a data URL. The editor re-encodes to fit; the server refuses more. */
export const LIVERY_IMAGE_MAX_CHARS = 262_144;

const RASTER = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

/** A data URL the game will store and serve: a raster image within the budget. */
export function isLiveryImage(v) {
  return typeof v === 'string' && v.length <= LIVERY_IMAGE_MAX_CHARS && RASTER.test(v);
}

/** The uploads as a clean map (unknown templates and bad values dropped). */
export function customLiveriesOf(state) {
  const m = state?.customLiveries;
  if (!m || typeof m !== 'object' || Array.isArray(m)) return {};
  const out = {};
  for (const [id, v] of Object.entries(m)) if (LIVERY_TEMPLATES[id] && typeof v === 'string' && v) out[id] = v;
  return out;
}

/**
 * Why an upload (or removal) can't be applied, or null when it can.
 *   image  a data URL to set, or null to remove the upload for that template
 */
export function customLiveryDenial(current, templateId, image) {
  if (!LIVERY_TEMPLATES[templateId]) return 'That aircraft has no livery template.';
  if (image == null) return null;
  if (!isLiveryImage(image)) return 'That livery image could not be used — please upload a PNG, JPG or WebP under 256 KB.';
  const map = current && typeof current === 'object' ? current : {};
  if (!(templateId in map) && Object.keys(map).length >= MAX_CUSTOM_LIVERIES) {
    return `You can upload liveries for up to ${MAX_CUSTOM_LIVERIES} aircraft types. Remove one first.`;
  }
  return null;
}

/**
 * The map after setting (or, with image null, removing) one template's upload.
 * Returns null when no uploads remain, so the key can say "none" explicitly
 * (Headwinds stores it in its own column, where an absent key means "leave the
 * column alone"). An invalid change returns the map unchanged.
 */
export function withCustomLivery(current, templateId, image) {
  const map = { ...(current && typeof current === 'object' && !Array.isArray(current) ? current : {}) };
  if (customLiveryDenial(map, templateId, image)) return Object.keys(map).length ? map : null;
  if (image == null) delete map[templateId];
  else map[templateId] = image;
  return Object.keys(map).length ? map : null;
}
