import { useMemo, useRef, useState } from 'react';
import LiveryPlane from './LiveryPlane.jsx';
import LogoPlacement from './LogoPlacement.jsx';
import { ACCENT_COLORS } from './SetupScreen.jsx';
import { LIVERY_STYLES, LIVERY_STYLE_LABELS, LIVERY_WHITE, LIVERY_INK, normalizeLivery, normalizeHex } from '../data/livery.js';
import { getLiveryTemplate, DEFAULT_LIVERY_TEMPLATE, LIVERY_TEMPLATES, liveryTemplatesForFleet } from '../data/liveryTemplates.js';
import { MAX_CUSTOM_LIVERIES } from '../data/customLivery.js';
import { canDownloadTemplate, downloadLiveryTemplate, fileToLiveryDataURL, LIVERY_UPLOAD_HINT } from '../utils/liveryImage.js';

// The Livery tab of the branding editor: a live preview on an aircraft
// template, one tile per style (each a tiny live render in the current
// colours), a swatch row per paintable part, and the logo / titles toggles.
// Controlled: every change calls onChange(nextLivery) and the parent decides
// when to dispatch SET_BRANDING.

export const LIVERY_PALETTE = [
  { hex: LIVERY_WHITE, label: 'White' },
  { hex: '#c9cfd8',    label: 'Silver' },
  { hex: LIVERY_INK,   label: 'Charcoal' },
  ...ACCENT_COLORS,
];

const FIELDS = [
  ['fuselage',  'Fuselage'],
  ['tail',      'Tail & winglets'],
  ['engines',   'Engines'],
  ['cheatline', 'Stripe / sweep'],
  ['titles',    'Titles'],
];

function randomLivery(current) {
  const pick = () => LIVERY_PALETTE[3 + Math.floor(Math.random() * (LIVERY_PALETTE.length - 3))].hex;
  const dark = Math.random() < 0.2;
  const fuselage = dark ? LIVERY_INK : (Math.random() < 0.8 ? LIVERY_WHITE : pick());
  return normalizeLivery({
    ...current,
    fuselage,
    tail: pick(),
    cheatline: pick(),
    engines: Math.random() < 0.5 ? fuselage : pick(),
    titles: dark || fuselage !== LIVERY_WHITE ? LIVERY_WHITE : LIVERY_INK,
    style: LIVERY_STYLES[Math.floor(Math.random() * LIVERY_STYLES.length)],
  });
}

// Every template, by name, for the "Preview on" picker.
const ALL_TEMPLATES = Object.values(LIVERY_TEMPLATES).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

// customLiveries  { [templateId]: dataURL } — the player's uploads, as edited
//                  (BrandingModal holds the draft until Save)
// onCustomLivery   (templateId, dataURL | null) — upload or remove one; absent
//                  hides the upload controls
export default function LiveryEditor({ livery, onChange, onReset, airlineName, logo, isDefault = false, fleet = [], customLiveries = {}, onCustomLivery = null }) {
  const l = useMemo(() => normalizeLivery(livery, livery?.tail), [livery]);
  // Preview on the airline's most-flown type; any template can be picked.
  const owned = useMemo(() => liveryTemplatesForFleet(fleet), [fleet]);
  const mine = owned.map(x => x.template);
  const [pick, setPick] = useState(null);
  const tpl = getLiveryTemplate(pick) ?? mine[0] ?? getLiveryTemplate(DEFAULT_LIVERY_TEMPLATE);
  const others = ALL_TEMPLATES.filter(t => !mine.includes(t));
  const set = (patch) => onChange(normalizeLivery({ ...l, ...patch }, l.tail));
  const uploads = customLiveries ?? {};
  const upload = uploads[tpl.id] ?? null;
  const used = Object.keys(uploads).length;
  const full = !upload && used >= MAX_CUSTOM_LIVERIES;
  const fileRef = useRef(null);
  const [uploadErr, setUploadErr] = useState(null);
  const [busy, setBusy] = useState(false);
  async function onFile(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true); setUploadErr(null);
    try { onCustomLivery(tpl.id, await fileToLiveryDataURL(file, tpl)); }
    catch (err) { setUploadErr(err.message || 'That image could not be used.'); }
    finally { setBusy(false); }
  }
  async function onDownload() {
    setUploadErr(null);
    try { await downloadLiveryTemplate(tpl); } catch (err) { setUploadErr(err.message); }
  }

  return (
    <div className="livery-editor">
      <div className="livery-preview">
        <LiveryPlane livery={l} titles={airlineName} logo={logo} templateId={tpl.id} customSrc={upload} width={520} style={{ width: '100%', height: 'auto' }} />
        <div className="livery-preview-cap">
          <label className="livery-type">
            <span>Preview on</span>
            <select value={tpl.id} onChange={(e) => setPick(e.target.value)} aria-label="Preview the livery on">
              {mine.length > 0 && (
                <optgroup label="Your fleet">
                  {mine.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                </optgroup>
              )}
              <optgroup label={mine.length ? 'Other aircraft' : 'Aircraft'}>
                {others.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
              </optgroup>
            </select>
            {isDefault ? <span>· default colours from your logo</span> : null}
          </label>
          <span className="livery-credit">{tpl.credit}</span>
        </div>
        {onCustomLivery && (
          <div className="livery-upload" data-testid="livery-upload">
            <div className="livery-upload-row">
              <span className="livery-upload-label">
                {upload ? <>Your own artwork on the {tpl.name}</> : <>Paint your own {tpl.name}</>}
              </span>
              {canDownloadTemplate(tpl) && (
                <button type="button" className="livery-link" onClick={onDownload}>Download blank template</button>
              )}
              <button type="button" className="livery-link" disabled={full || busy} onClick={() => fileRef.current?.click()}
                title={full ? `Uploads are limited to ${MAX_CUSTOM_LIVERIES} aircraft types` : LIVERY_UPLOAD_HINT}>
                {busy ? 'Uploading…' : upload ? 'Replace upload' : 'Upload painted livery'}
              </button>
              {upload && <button type="button" className="livery-link" onClick={() => onCustomLivery(tpl.id, null)}>Remove</button>}
              <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" onChange={onFile} hidden />
            </div>
            <div className="livery-upload-note">
              {uploadErr
                ? <span className="livery-upload-err">{uploadErr}</span>
                : upload
                  ? 'This type shows your upload; the colours below paint your other aircraft.'
                  : canDownloadTemplate(tpl) ? LIVERY_UPLOAD_HINT : 'No blank template for this type (the artwork is licensed), but you can still upload your own.'}
              {' '}<span className="livery-upload-count">{used} of {MAX_CUSTOM_LIVERIES} uploads used.</span>
            </div>
          </div>
        )}
      </div>

      {owned.length > 1 && (
        <div className="livery-section">
          <div className="livery-section-head"><span>Your fleet</span></div>
          <div className="livery-fleet" role="radiogroup" aria-label="Your fleet in this livery">
            {owned.map(({ template: t, count }) => (
              <button
                key={t.id}
                type="button"
                role="radio"
                aria-checked={tpl.id === t.id}
                className={`livery-fleet-type${tpl.id === t.id ? ' on' : ''}`}
                onClick={() => setPick(t.id)}
                title={`Preview on the ${t.name}`}
              >
                <LiveryPlane livery={l} titles={airlineName} logo={logo} templateId={t.id} customSrc={uploads[t.id] ?? null} width={132} style={{ width: '100%', height: 'auto' }} />
                <span>{t.name} <em>×{count}</em></span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="livery-section">
        <div className="livery-section-head">
          <span>Style</span>
          <button type="button" className="livery-link" onClick={() => onChange(randomLivery(l))}>Surprise me</button>
        </div>
        <div className="livery-styles" role="radiogroup" aria-label="Livery style">
          {LIVERY_STYLES.map(s => (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={l.style === s}
              className={`livery-style${l.style === s ? ' on' : ''}`}
              onClick={() => set({ style: s })}
              title={LIVERY_STYLE_LABELS[s]}
            >
              <LiveryPlane livery={{ ...l, style: s, titlesOn: false, logoOnTail: false, logoOnFuselage: false }} templateId={tpl.id} width={88} style={{ width: '100%', height: 'auto' }} />
              <span>{LIVERY_STYLE_LABELS[s]}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="livery-section">
        <div className="livery-section-head"><span>Colours</span></div>
        <div className="livery-rows">
          {FIELDS.map(([key, label]) => (
            <div key={key} className="livery-row">
              <label>{label}</label>
              <div className="livery-swatches">
                {LIVERY_PALETTE.map(c => (
                  <button
                    key={c.hex}
                    type="button"
                    title={c.label}
                    aria-label={`${label}: ${c.label}`}
                    aria-pressed={l[key] === c.hex}
                    className={`livery-swatch${l[key] === c.hex ? ' on' : ''}`}
                    style={{ background: c.hex }}
                    onClick={() => set({ [key]: c.hex })}
                  />
                ))}
                <input
                  type="color"
                  className="livery-custom"
                  title={`${label}: custom colour`}
                  aria-label={`${label}: custom colour`}
                  value={normalizeHex(l[key]) ?? LIVERY_WHITE}
                  onChange={e => set({ [key]: e.target.value })}
                />
              </div>
            </div>
          ))}
        </div>
        <div className="livery-opts">
          <label><input type="checkbox" checked={l.logoOnTail} onChange={e => set({ logoOnTail: e.target.checked })} /> Logo on the tail</label>
          <label><input type="checkbox" checked={l.logoOnFuselage} onChange={e => set({ logoOnFuselage: e.target.checked })} /> Logo on the fuselage</label>
          {(l.logoOnTail || l.logoOnFuselage) && (
            <label title={logo?.customSrc
              ? 'Put your image on your tile colour instead of straight on the paint (a transparent PNG shows the paint through)'
              : 'Paint the logo on its tile, as it looks in the app, instead of the bare mark'}><input type="checkbox" checked={l.logoTile} onChange={e => set({ logoTile: e.target.checked })} /> Logo on its tile</label>
          )}
          <label><input type="checkbox" checked={l.titlesOn} onChange={e => set({ titlesOn: e.target.checked })} /> Airline name on the fuselage</label>
          {onReset && !isDefault && (
            <button type="button" className="livery-link" onClick={onReset}>Reset to default</button>
          )}
        </div>
        {(l.logoOnTail || l.logoOnFuselage) && (
          <div style={{ marginTop: 10 }}>
            <LogoPlacement livery={l} onChange={set}
              showShape={l.logoTile || !!logo?.customSrc} showPlace={l.logoOnTail} />
          </div>
        )}
      </div>
    </div>
  );
}
