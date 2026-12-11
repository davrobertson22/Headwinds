import { useEffect, useMemo, useRef, useState } from 'react';
import LiveryPlane from './LiveryPlane.jsx';
import LogoPlacement from './LogoPlacement.jsx';
import { ACCENT_COLORS } from './SetupScreen.jsx';
import {
  LIVERY_STYLES, LIVERY_STYLE_LABELS, LIVERY_WHITE, LIVERY_INK, normalizeLivery, normalizeHex,
  TITLE_FONTS, TITLE_FONT_LABELS, TITLE_X_MIN, TITLE_X_MAX, TITLE_Y_MIN, TITLE_Y_MAX, TITLE_SIZE_MIN, TITLE_SIZE_MAX,
  REGISTRATION_MAX, normalizeRegistration, liveryCode, parseLiveryCode,
} from '../data/livery.js';
import { titlesLayout } from '../utils/liveryPaint.js';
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

// Parts that follow another colour until the player picks one (null = auto).
const OPTIONAL_FIELDS = [
  ['belly',   'Underside', 'Same as the fuselage'],
  ['wings',   'Wings',     'Light grey'],
  ['stabs',   'Stabilisers', 'Same as the tail'],
  ['stripe2', 'Second stripe', 'Same as the tail'],
];

// ── Presets: saved schemes, per browser ─────────────────────────────────────
// Kept in localStorage (both games read the same key), so they follow the
// player between airlines and worlds on this device without touching a save.
const PRESETS_KEY = 'livery_presets_v1';
export const MAX_PRESETS = 12;
export function readPresets() {
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(PRESETS_KEY) ?? '[]');
    return Array.isArray(raw)
      ? raw.filter(p => p && typeof p.name === 'string' && p.livery).slice(0, MAX_PRESETS)
        .map(p => ({ name: p.name.slice(0, 32), livery: normalizeLivery(p.livery, p.livery?.tail) }))
      : [];
  } catch { return []; }
}
function writePresets(list) {
  try { globalThis.localStorage?.setItem(PRESETS_KEY, JSON.stringify(list.slice(0, MAX_PRESETS))); } catch { /* storage full or blocked */ }
}

const HISTORY_MAX = 50;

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
  // Undo / redo: every edit through `commit` records the livery it replaced.
  const past = useRef([]), future = useRef([]);
  const [, bump] = useState(0);
  function commit(next) {
    past.current = [...past.current, l].slice(-HISTORY_MAX);
    future.current = [];
    onChange(normalizeLivery(next, next?.tail));
    bump(n => n + 1);
  }
  function undo() {
    const prev = past.current.at(-1);
    if (!prev) return;
    past.current = past.current.slice(0, -1);
    future.current = [l, ...future.current];
    onChange(prev); bump(n => n + 1);
  }
  function redo() {
    const next = future.current[0];
    if (!next) return;
    future.current = future.current.slice(1);
    past.current = [...past.current, l];
    onChange(next); bump(n => n + 1);
  }
  function onKeyDown(e) {
    const k = e.key?.toLowerCase();
    if (!(e.metaKey || e.ctrlKey) || (k !== 'z' && k !== 'y')) return;
    if (e.target?.tagName === 'INPUT' && e.target.type === 'text') return;   // let text fields undo their own typing
    e.preventDefault();
    if (k === 'y' || e.shiftKey) redo(); else undo();
  }
  // Preview on the airline's most-flown type; any template can be picked.
  const owned = useMemo(() => liveryTemplatesForFleet(fleet), [fleet]);
  const mine = owned.map(x => x.template);
  const [pick, setPick] = useState(null);
  const tpl = getLiveryTemplate(pick) ?? mine[0] ?? getLiveryTemplate(DEFAULT_LIVERY_TEMPLATE);
  const others = ALL_TEMPLATES.filter(t => !mine.includes(t));
  const set = (patch) => commit({ ...l, ...patch });

  // Drag the airline name (and the body logo with it) on the big preview.
  const dragRef = useRef(null);
  const [hoverName, setHoverName] = useState(false);
  const canDrag = l.titlesOn && !uploadFor(tpl.id);
  function toTemplate(e) {
    const r = e.currentTarget.getBoundingClientRect();
    const k = tpl.size[0] / r.width;
    return [(e.clientX - r.left) * k, (e.clientY - r.top) * k];
  }
  function overName([x, y]) {
    const b = tpl.body, lay = titlesLayout(tpl, l);
    const x0 = lay.logo ? lay.logo.x : lay.x0;
    const pad = 0.15 * (b.belly - b.crown);
    return x >= x0 - pad && x <= lay.x1 + pad && y >= b.crown + lay.dy - pad && y <= b.windowTop + lay.dy + pad;
  }
  function onPointerDown(e) {
    if (!canDrag || !overName(toTemplate(e))) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    past.current = [...past.current, l].slice(-HISTORY_MAX); future.current = [];
    dragRef.current = { start: toTemplate(e), x: l.titleX, y: l.titleY };
  }
  function onPointerMove(e) {
    const d = dragRef.current;
    if (!d) { if (canDrag) setHoverName(overName(toTemplate(e))); return; }
    const [x, y] = toTemplate(e), b = tpl.body;
    onChange(normalizeLivery({
      ...l,
      titleX: d.x + (x - d.start[0]) / (b.tailX - b.noseX),
      titleY: d.y + (y - d.start[1]) / (b.belly - b.crown),
    }, l.tail));
  }
  function onPointerUp() { if (dragRef.current) { dragRef.current = null; bump(n => n + 1); } }

  // Presets and share codes.
  const [presets, setPresets] = useState([]);
  useEffect(() => { setPresets(readPresets()); }, []);
  const [presetName, setPresetName] = useState('');
  const [code, setCode] = useState('');
  const [codeMsg, setCodeMsg] = useState(null);
  function savePreset() {
    const name = presetName.trim() || `Scheme ${presets.length + 1}`;
    const next = [{ name, livery: l }, ...presets.filter(p => p.name !== name)].slice(0, MAX_PRESETS);
    setPresets(next); writePresets(next); setPresetName('');
  }
  function deletePreset(name) {
    const next = presets.filter(p => p.name !== name);
    setPresets(next); writePresets(next);
  }
  async function copyCode() {
    const c = liveryCode(l);
    setCode(c);
    try { await navigator.clipboard.writeText(c); setCodeMsg('Copied — paste it into the other airline\'s Livery tab.'); }
    catch { setCodeMsg('Select the code and copy it.'); }
  }
  function applyCode() {
    const parsed = parseLiveryCode(code);
    if (!parsed) { setCodeMsg('That isn\'t a livery code (they start with LV1.).'); return; }
    commit(parsed); setCodeMsg('Livery applied — Save to keep it.');
  }
  const uploads = customLiveries ?? {};
  function uploadFor(id) { return (customLiveries ?? {})[id] ?? null; }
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
    <div className="livery-editor" onKeyDown={onKeyDown}>
      <div className="livery-preview">
        <div className="livery-history">
          <button type="button" className="livery-link" onClick={undo} disabled={!past.current.length} title="Undo (Ctrl/⌘ Z)">↶ Undo</button>
          <button type="button" className="livery-link" onClick={redo} disabled={!future.current.length} title="Redo (Ctrl/⌘ Shift Z)">↷ Redo</button>
        </div>
        <div
          className={`livery-stage${canDrag && (hoverName || dragRef.current) ? ' grab' : ''}`}
          onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
          onPointerLeave={() => setHoverName(false)}
          title={canDrag ? 'Drag the airline name to move it' : undefined}
        >
          <LiveryPlane livery={l} titles={airlineName} logo={logo} templateId={tpl.id} customSrc={upload} width={520} style={{ width: '100%', height: 'auto' }} />
        </div>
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
          <button type="button" className="livery-link" onClick={() => commit(randomLivery(l))}>Surprise me</button>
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
          {OPTIONAL_FIELDS.map(([key, label, auto]) => (
            <div key={key} className="livery-row">
              <label>{label}</label>
              <div className="livery-swatches">
                <button
                  type="button"
                  className={`livery-auto${l[key] == null ? ' on' : ''}`}
                  aria-pressed={l[key] == null}
                  title={auto}
                  onClick={() => set({ [key]: null })}
                >Auto</button>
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

      <div className="livery-section" data-testid="livery-titles">
        <div className="livery-section-head">
          <span>Titles &amp; registration</span>
          {(l.titleX !== 0 || l.titleY !== 0 || l.titleSize !== 1) && (
            <button type="button" className="livery-link" onClick={() => set({ titleX: 0, titleY: 0, titleSize: 1 })}>Reset position</button>
          )}
        </div>
        <div className="livery-fonts" role="radiogroup" aria-label="Title font">
          {TITLE_FONTS.map(f => (
            <button key={f} type="button" role="radio" aria-checked={l.titleFont === f}
              className={`livery-font livery-font-${f}${l.titleFont === f ? ' on' : ''}`} onClick={() => set({ titleFont: f })}>
              {TITLE_FONT_LABELS[f]}
            </button>
          ))}
        </div>
        <div className="livery-sliders">
          <label>Size
            <input type="range" min={TITLE_SIZE_MIN} max={TITLE_SIZE_MAX} step={0.05} value={l.titleSize}
              onChange={e => set({ titleSize: Number(e.target.value) })} aria-label="Title size" />
          </label>
          <label>Along the body
            <input type="range" min={TITLE_X_MIN} max={TITLE_X_MAX} step={0.01} value={l.titleX}
              onChange={e => set({ titleX: Number(e.target.value) })} aria-label="Title position along the body" />
          </label>
          <label>Up / down
            <input type="range" min={TITLE_Y_MIN} max={TITLE_Y_MAX} step={0.01} value={l.titleY}
              onChange={e => set({ titleY: Number(e.target.value) })} aria-label="Title height" />
          </label>
        </div>
        <div className="livery-note">Or drag the name on the preview above. The body logo moves with it.</div>
        <label className="livery-reg">Registration
          <input type="text" value={l.registration} maxLength={REGISTRATION_MAX} placeholder="e.g. N123TW"
            onChange={e => set({ registration: normalizeRegistration(e.target.value) })} aria-label="Registration" />
          <span className="livery-note">Painted small on the rear fuselage. Leave empty for none.</span>
        </label>
      </div>

      <div className="livery-section" data-testid="livery-presets">
        <div className="livery-section-head"><span>Presets &amp; sharing</span></div>
        <div className="livery-preset-row">
          <input type="text" value={presetName} maxLength={32} placeholder="Name this scheme"
            onChange={e => setPresetName(e.target.value)} aria-label="Preset name" />
          <button type="button" className="livery-link" onClick={savePreset}
            disabled={presets.length >= MAX_PRESETS && !presets.some(p => p.name === presetName.trim())}>Save as preset</button>
        </div>
        {presets.length > 0 && (
          <div className="livery-presets">
            {presets.map(p => (
              <span key={p.name} className="livery-preset">
                <button type="button" className="livery-preset-apply" onClick={() => commit(p.livery)} title={`Use ${p.name}`}>
                  <i style={{ background: p.livery.fuselage }} /><i style={{ background: p.livery.cheatline }} /><i style={{ background: p.livery.tail }} />
                  {p.name}
                </button>
                <button type="button" className="livery-preset-del" onClick={() => deletePreset(p.name)} aria-label={`Delete ${p.name}`}>×</button>
              </span>
            ))}
          </div>
        )}
        <div className="livery-note">Presets are kept in this browser, for any airline in either game.</div>
        <div className="livery-preset-row">
          <input type="text" value={code} placeholder="Paste a livery code (LV1.…)" onChange={e => { setCode(e.target.value); setCodeMsg(null); }}
            aria-label="Livery code" />
          <button type="button" className="livery-link" onClick={applyCode} disabled={!code.trim()}>Apply code</button>
          <button type="button" className="livery-link" onClick={copyCode}>Copy my code</button>
        </div>
        {codeMsg && <div className="livery-note">{codeMsg}</div>}
      </div>
    </div>
  );
}
