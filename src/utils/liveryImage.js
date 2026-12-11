// Browser helpers for player-uploaded liveries (data/customLivery.js).
//
//   downloadLiveryTemplate(spec)  the blank white aircraft for a template, as
//                                 a full-size PNG, for the player to paint
//   fileToLiveryDataURL(file, spec)  an uploaded image fitted to that
//                                 template's canvas and encoded within the
//                                 server's budget (LIVERY_IMAGE_MAX_CHARS)
//
// An upload drawn on the downloaded template comes back the same size and
// lines up exactly; anything else is scaled to fit, centred, aspect kept.

import { LIVERY_IMAGE_MAX_CHARS } from '../data/customLivery.js';

/** Licensed artwork (the Norebbo 737) is not ours to hand out. */
export function canDownloadTemplate(spec) {
  return typeof spec?.parts === 'string';
}

function loadImg(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("That image couldn't be loaded."));
    img.src = src;
  });
}

const fileName = (spec) => `${spec.name.replace(/[^A-Za-z0-9 ._-]+/g, '').trim() || spec.id} livery template.png`;

export async function downloadLiveryTemplate(spec) {
  if (!canDownloadTemplate(spec)) throw new Error('No blank template to download for this aircraft.');
  const img = await loadImg(spec.url);
  const c = document.createElement('canvas');
  c.width = img.naturalWidth; c.height = img.naturalHeight;
  c.getContext('2d').drawImage(img, 0, 0);
  const blob = await new Promise((resolve) => c.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('Could not make the template file.');
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = fileName(spec);
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const LIVERY_UPLOAD_HINT =
  'Paint the blank template in any image editor and upload it as PNG, JPG or WebP, nose to the left. A transparent background looks best. It is saved at the template\'s size.';

// Largest first: shrink, then lower the quality, until the data URL fits.
function encode(img, spec) {
  const [W, H] = spec.size;
  for (const scale of [1, 0.8, 0.64, 0.5]) {
    const w = Math.round(W * scale), h = Math.round(H * scale);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    const s = Math.min(w / img.naturalWidth, h / img.naturalHeight);
    const dw = img.naturalWidth * s, dh = img.naturalHeight * s;
    ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
    for (const [type, q] of [['image/webp', 0.9], ['image/webp', 0.78], ['image/png'], ['image/jpeg', 0.85]]) {
      const url = c.toDataURL(type, q);
      if (!url.startsWith(`data:${type}`)) continue;
      if (url.length <= LIVERY_IMAGE_MAX_CHARS) return url;
    }
  }
  return null;
}

export function fileToLiveryDataURL(file, spec) {
  return new Promise((resolve, reject) => {
    if (!file || !/^image\/(png|jpeg|webp|gif|bmp)$/.test(file.type ?? '')) {
      reject(new Error('Please choose a PNG, JPG or WebP image.'));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read that file.'));
    reader.onload = async () => {
      try {
        const img = await loadImg(reader.result);
        const url = encode(img, spec);
        if (!url) reject(new Error('That image is too detailed to store — try a smaller file.'));
        else resolve(url);
      } catch (e) { reject(e); }
    };
    reader.readAsDataURL(file);
  });
}
