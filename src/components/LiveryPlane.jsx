import { useEffect, useRef, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as LogoModule from './AirlineLogo.jsx';
import { liveryKey, liveryNeedsLogo, normalizeLivery, effectiveLogoShape } from '../data/livery.js';
import { markColorOn } from '../utils/logoBranding.js';
import { liveryTemplateFor, liveryTemplateForType, getLiveryTemplate, DEFAULT_LIVERY_TEMPLATE } from '../data/liveryTemplates.js';
import { paintLivery, loadLiveryTemplate, loadLogoImage } from '../utils/liveryPaint.js';

// An aircraft in a livery. Paints the template (utils/liveryPaint.js)
// on the client in an effect; during SSR and before the template has decoded
// it renders an empty box of the right aspect so layouts never jump.
//
//   livery     the paint scheme (normalised here; pass liveryFor(state))
//   titles     airline name on the fuselage ('' / undefined for none)
//   logo       { id, accentColor, bgColor, customSrc } — the airline's mark, for
//              the fin and (when livery.logoOnFuselage) the forward fuselage.
//              A preset is painted as the bare mark (no tile), in the airline's
//              colour where that reads on the paint and white/ink where it
//              doesn't; livery.logoTile paints the whole tile instead.
//   typeId     aircraft type → its own template (liveryTemplateForType),
//              falling back to the category's when it has none
//   category   aircraft category → which template (liveryTemplateFor)
//   templateId explicit template instead of either
//   customSrc  a player-uploaded livery for this template (data/customLivery.js):
//              drawn as-is instead of the painted scheme. A data URL, or in
//              Headwinds a rival's /liveries/… URL (resolved like their logo)
//   width      CSS px wide; the canvas paints at device pixel ratio (≤2)

const AirlineLogo = LogoModule.default;
// Headwinds resolves hosted rival logos (/logos/…) against the API origin;
// Tailwinds only ever has data-URL uploads and no resolver.
const resolveLogoSrc = LogoModule.resolveLogoSrc ?? ((src) => (typeof src === 'string' && src ? src : null));

const painted = new Map();           // key → canvas (bounded)
const PAINT_CACHE_MAX = 48;

// → { tail, body, clip } — image sources (SVG markup or a URL) and, for an
// upload, the outline and tile colour the painter cuts it to — or null.
// An upload is painted bare by default, so a transparent PNG's clear areas
// show the livery; livery.logoTile puts it on its tile colour. The livery's
// logoShape outlines either (a tile defaults to a circle, the way it has
// always painted: AirlineLogo's px radius rounded fully at this size).
// Exported for tools/logo-on-livery-test.mjs.
export function logoSrcsFor(logo, livery) {
  if (!logo) return null;
  const shape = effectiveLogoShape(livery, livery.logoTile);
  const custom = resolveLogoSrc(logo.customSrc);
  if (custom) {
    const bg = livery.logoTile ? (/^#[0-9a-f]{6}$/i.test(logo.bgColor ?? '') ? logo.bgColor : '#15202f') : null;
    return { tail: custom, body: custom, clip: { shape, bg } };
  }
  if (!logo.id) return null;
  if (livery.logoTile) {
    const tile = renderToStaticMarkup(<AirlineLogo id={logo.id} accentColor={logo.accentColor} bgColor={logo.bgColor ?? null} size={128} shape={shape} />);
    return { tail: tile, body: tile, clip: null };
  }
  const bare = (on) => renderToStaticMarkup(
    <AirlineLogo id={logo.id} accentColor={markColorOn(on, logo.accentColor)} bgColor="none" size={128} />,
  );
  const tail = bare(livery.tail);
  return { tail, body: livery.fuselage === livery.tail ? tail : bare(livery.fuselage), clip: null };
}

// An uploaded livery, fitted into the template's box (centred, aspect kept).
function drawUpload(img, w, h) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const s = Math.min(w / img.naturalWidth, h / img.naturalHeight);
  const dw = img.naturalWidth * s, dh = img.naturalHeight * s;
  c.getContext('2d').drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
  return c;
}

const srcKey = (src) => (src ? `${src.length}:${src.slice(0, 64)}:${src.slice(-160)}` : '');

export default function LiveryPlane({ livery, titles = '', logo = null, typeId, category, templateId, customSrc = null, width = 320, className, style, title }) {
  const spec = (templateId && getLiveryTemplate(templateId))
    || (typeId && liveryTemplateForType(typeId))
    || (category ? liveryTemplateFor(category) : getLiveryTemplate(DEFAULT_LIVERY_TEMPLATE));
  const aspect = spec.size[1] / spec.size[0];
  const canvasRef = useRef(null);
  const [ready, setReady] = useState(false);
  const norm = normalizeLivery(livery, livery?.tail);
  const lkey = liveryKey(norm);
  const logoSrcs = liveryNeedsLogo(norm) ? logoSrcsFor(logo, norm) : null;
  const tailSrc = logoSrcs?.tail ?? null;
  const bodySrc = logoSrcs?.body ?? null;
  const clip = logoSrcs?.clip ?? null;
  const clipKey = clip ? `${clip.shape}:${clip.bg ?? ''}` : '';
  const name = norm.titlesOn ? String(titles ?? '').trim() : '';
  const upload = resolveLogoSrc(customSrc);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    let cancelled = false;
    const dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
    const px = Math.max(16, Math.round(width * dpr));
    const key = upload
      ? `${spec.id}|${px}|upload|${srcKey(upload)}`
      : `${spec.id}|${px}|${lkey}|${name}|${srcKey(tailSrc)}|${srcKey(bodySrc)}|${clipKey}`;
    (async () => {
      try {
        let canvas = painted.get(key);
        if (!canvas && upload) {
          const img = await loadLogoImage(upload);
          if (cancelled || !img) return;
          canvas = drawUpload(img, px, Math.round(px * aspect));
          if (painted.size >= PAINT_CACHE_MAX) painted.delete(painted.keys().next().value);
          painted.set(key, canvas);
        }
        if (!canvas) {
          const [tpl, logoImg, bodyImg] = await Promise.all([
            loadLiveryTemplate(spec), loadLogoImage(tailSrc), bodySrc === tailSrc ? null : loadLogoImage(bodySrc),
          ]);
          if (cancelled) return;
          canvas = paintLivery(tpl, norm, { width: px, titles: name, logo: logoImg, bodyLogo: bodyImg ?? logoImg, logoClip: clip });
          if (painted.size >= PAINT_CACHE_MAX) painted.delete(painted.keys().next().value);
          painted.set(key, canvas);
        }
        const el = canvasRef.current;
        if (!el || cancelled) return;
        el.width = canvas.width; el.height = canvas.height;
        el.getContext('2d').drawImage(canvas, 0, 0);
        setReady(true);
      } catch {
        // Template missing or blocked: leave the empty box — never throw from paint.
      }
    })();
    return () => { cancelled = true; };
  }, [spec.id, width, lkey, name, tailSrc, bodySrc, clipKey, upload]);

  return (
    <canvas
      ref={canvasRef}
      className={className}
      title={title}
      role="img"
      aria-label={title ?? `${name || 'Airline'} livery on a ${spec.name}`}
      data-livery-template={spec.id}
      data-ready={ready ? '1' : '0'}
      style={{ width, height: Math.round(width * aspect), display: 'block', opacity: ready ? 1 : 0, transition: 'opacity .18s', ...style }}
    />
  );
}
