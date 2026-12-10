// Headwinds web client — sign in → browse worlds → join → play.
import { useConfirm } from '../../../src/components/ConfirmModal.jsx';
// Hash routes: '#/' world list · '#/w/<id>' world lobby · '#/w/<id>/play' the
// full Tailwinds game UI running on server-authoritative state.
import { useState, useEffect, useCallback, useMemo, lazy, Suspense, Fragment } from 'react';
import { supabase } from './supabase.js';
import { api, readableError } from './api.js';
import { ReportDialog, REPORT_CATEGORIES } from './Report.jsx';
import OgBadge, { DevBadge, SupporterBadge } from './OgBadge.jsx';
import SupportCard from './SupportCard.jsx';
import CareerPanel from './CareerPanel.jsx';
import AccountSearchResults from './AccountSearchResults.jsx';
import { BanDialog, banLabel, fmtBanUntil } from './BanDialog.jsx';
import PlayerProfileScreen from './PlayerProfile.jsx';
import UsernameCard from './UsernameCard.jsx';
import AiConnectorCard from './AiConnectorCard.jsx';
import AccountInboxWidget from './AccountInbox.jsx';
import SeasonResults from './SeasonResults.jsx';
import { useVisibleInterval } from './usePoll.js';
import { KOFI_URL } from './support.js';
import InviteButton from './InviteButton.jsx';
import { TrophyBank, EventRankingPanel } from './Trophies.jsx';
import { EventRulesEditor, EventRulesCard, foundingHubOptions, foundingHubNote } from './EventRules.jsx';
import { rememberReturnRoute, resumeAfterSignIn, safeLocalStorage } from './invite.js';
import { AIRPORTS } from '../../../packages/engine/src/data/airports.js';
import { AIRCRAFT_TYPES } from '../../../packages/engine/src/data/aircraft.js';
import { eraSeedCapital } from '../../../packages/engine/src/data/era.js';
import { normalizeLineRates } from '../../../packages/engine/src/data/productionLines.js';
import { TRAVEL_PARTNER_MAP } from '../../../packages/engine/src/data/travelPartners.js';
const travelPartnerNameOf = (id) => TRAVEL_PARTNER_MAP[id]?.name ?? null;
import ProductionRates, { EMPTY_LINE_RATES } from './ProductionRates.jsx';
import { nextSort, loadStandingsSort, saveStandingsSort } from '../../../src/utils/standingsView.js';
import { describeFleetMove } from '../../../src/utils/fleetNews.js';
import StandingsTable from './StandingsTable.jsx';

// Lazy: the full game UI (and its CSS) loads only when a player opens a world —
// it's the whole solo app, no need to ship it to the lobby.
const GamePlayScreen = lazy(() => import('./GamePlayScreen.jsx'));

// ── Session ───────────────────────────────────────────────────────────────────

function useSession() {
  const [session, setSession] = useState(null);
  const [ready, setReady] = useState(() => !supabase); // unconfigured → show setup notice immediately
  useEffect(() => {
    if (!supabase) { setReady(true); return; }
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session ?? null);
      setReady(true);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_event, s) => setSession(s));
    return () => sub.subscription.unsubscribe();
  }, []);
  return { session, ready, token: session?.access_token ?? null };
}

// ── Hash router ───────────────────────────────────────────────────────────────

function useRoute() {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const onChange = () => setHash(window.location.hash);
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  if (hash.startsWith('#/admin')) return { screen: 'admin' };
  if (hash.startsWith('#/report')) return { screen: 'report' };
  const p = hash.match(/^#\/players\/([\w-]+)/);
  if (p) return { screen: 'player', accountId: p[1] };
  const m = hash.match(/^#\/w\/([\w-]+)(\/play)?/);
  if (m && m[2]) return { screen: 'play', worldId: m[1] };
  return m ? { screen: 'world', worldId: m[1] } : { screen: 'worlds' };
}

const goTo = (path) => { window.location.hash = path; };

// ── Small bits ────────────────────────────────────────────────────────────────

const fmtMoney = (n) => n == null ? '—' :
  Math.abs(n) >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` :
  Math.abs(n) >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : `$${Math.round(n / 1e3)}k`;

// Format a scheduled-start instant as local date/time + a rough countdown.
const fmtStartTime = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const abs = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(d);
  const ms = d.getTime() - Date.now();
  if (ms <= 0) return `${abs} (starting…)`;
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `${abs} (in ${mins} min)`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `${abs} (in ${hrs} hr)`;
  return `${abs} (in ${Math.round(hrs / 24)} days)`;
};

// Compact "time since" for a last-active timestamp. Real wall-clock, not game
// weeks — a persistent world runs for months, so "idle 6d" tells you a rival
// has likely wandered off. Returns { label, idle } — idle is true past ~3 days
// so the UI can flag a probably-abandoned airline without cluttering the rest.
const SVPS_IDLE_MS = 3 * 24 * 3600 * 1000;
const fmtAgo = (iso) => {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return null;
  const ms = Date.now() - t;
  const idle = ms >= SVPS_IDLE_MS;
  const mins = Math.round(ms / 60000);
  let label;
  if (mins < 2) label = 'just now';
  else if (mins < 60) label = `${mins}m ago`;
  else if (mins < 60 * 48) label = `${Math.round(mins / 60)}h ago`;
  else if (mins < 60 * 24 * 14) label = `${Math.round(mins / (60 * 24))}d ago`;
  else label = `${Math.round(mins / (60 * 24 * 7))}w ago`;
  return { label, idle };
};


function StatusChip({ status }) {
  return <span className={`chip chip-${status.toLowerCase()}`}>{status}</span>;
}

// A world's maturity label. Three stages, and the third is the absence of one:
//   alpha → loud red chip, a testbed
//   beta  → muted chip, the standard ruleset and the default
//   live  → NOTHING. A settled production world shouldn't wear a warning label,
//           so this renders null rather than a third colour.
// Size 'sm' for table rows, 'md' for a world heading.
export const WORLD_STAGES = ['alpha', 'beta', 'live'];
export const STAGE_LABELS = { alpha: 'Alpha', beta: 'Beta', live: 'Live' };
export const STAGE_HINTS = {
  alpha: "Alpha — a testbed for features that aren't finished. Expect rough edges, balance changes and the odd reset.",
  beta: 'Beta — the standard Headwinds ruleset. Live and playable, but the game is still changing week to week.',
  live: 'Live — a settled production world. No label is shown to players.',
};

export function StageChip({ stage = 'beta', size = 'sm' }) {
  if (stage === 'live') return null;
  const alpha = stage === 'alpha';
  const sm = size === 'sm';
  return (
    <span title={STAGE_HINTS[alpha ? 'alpha' : 'beta']}
      style={{
        marginLeft: sm ? 6 : 8,
        fontSize: sm ? 10 : 11,
        fontWeight: 700,
        padding: sm ? '1px 6px' : '2px 8px',
        borderRadius: 4,
        background: alpha ? 'rgba(255,92,92,0.15)' : 'rgba(255,255,255,0.06)',
        color: alpha ? '#ff5c5c' : 'var(--text-dim, #8b949e)',
        border: `1px solid ${alpha ? 'rgba(255,92,92,0.4)' : 'rgba(255,255,255,0.16)'}`,
        verticalAlign: 'middle',
        whiteSpace: 'nowrap',
      }}>
      {alpha ? '⚗ ALPHA' : 'BETA'}
    </span>
  );
}

function ErrorNote({ error }) {
  return error ? <p className="error">{readableError(error)}</p> : null;
}

// ── Sign in ───────────────────────────────────────────────────────────────────

function SignIn() {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [error, setError] = useState(null);

  if (!supabase) {
    return (
      <div className="card narrow">
        <h2>Setup needed</h2>
        <p>Auth isn't configured. Copy <code>.env.example</code> to <code>.env.local</code> in
        <code> apps/headwinds-web</code> and fill in the Supabase URL + anon key, then restart the dev server.</p>
      </div>
    );
  }

  // Google and Discord share the same redirect flow. Back to /play, not the
  // origin — the static landing page at '/' has no Supabase client, so tokens
  // landing there would never be exchanged.
  // An invite link (#/w/<id>) has to survive the round trip through the
  // provider, which always comes back to bare /play — see invite.js.
  const oauth = async (provider) => {
    setError(null);
    rememberReturnRoute(window.location.hash, safeLocalStorage());
    const { error: e } = await supabase.auth.signInWithOAuth({
      provider,
      options: { redirectTo: `${window.location.origin}/play` },
    });
    if (e) setError(e);
  };

  const magicLink = async (ev) => {
    ev.preventDefault();
    setError(null);
    rememberReturnRoute(window.location.hash, safeLocalStorage());
    const { error: e } = await supabase.auth.signInWithOtp({
      email,
      options: { emailRedirectTo: `${window.location.origin}/play` },
    });
    if (e) setError(e); else setSent(true);
  };

  return (
    <div className="card narrow">
      <h2>Sign in to play</h2>
      <p className="muted">One account, all worlds. Your airline waits for you between sessions.</p>
      <button className="btn primary wide" onClick={() => oauth('google')}>Continue with Google</button>
      <button className="btn discord wide" onClick={() => oauth('discord')}>Continue with Discord</button>
      <div className="divider">or</div>
      {sent ? (
        <p>Check your email. We sent you a sign-in link.</p>
      ) : (
        <form onSubmit={magicLink} className="row">
          <input
            type="email" required placeholder="you@example.com"
            value={email} onChange={(e) => setEmail(e.target.value)}
          />
          <button className="btn" type="submit">Email me a link</button>
        </form>
      )}
      <ErrorNote error={error} />
    </div>
  );
}

// ── Join form (shared by list + world screen) ─────────────────────────────────

function JoinForm({ world, token, needsCode, onJoined, mode = 'join', hubCounts = {} }) {
  const [airlineName, setAirlineName] = useState('');
  const [hub, setHub] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  // Event worlds may restrict where an airline is based (EventRules.jsx).
  const baseAirports = useMemo(() => foundingHubOptions(world, AIRPORTS), [world]);
  const hubOptions = useMemo(
    () => baseAirports.map((a) => {
      const n = hubCounts[a.code] ?? 0;
      return { code: a.code, label: `${a.code} · ${a.city}${n ? ` · ${n} airline${n === 1 ? '' : 's'} here` : ''}` };
    }),
    [hubCounts, baseAirports]
  );
  const hubValid = baseAirports.some((a) => a.code === hub.toUpperCase());
  // How contested the entered hub already is — your first and most consequential
  // choice, otherwise made blind against the standings sitting right below it.
  const hubTaken = hubValid ? (hubCounts[hub.toUpperCase()] ?? 0) : 0;

  // Restart posts to a DIFFERENT endpoint on purpose. /join creates a row;
  // /restart demolishes an airline's whole world-level footprint (gates, bids,
  // alliance seat, pool inventory, unconsumed dividends) before rewriting it.
  // Sharing this form's fields is fine; sharing the endpoint would put an
  // irreversible teardown one bad conditional away from a healthy airline.
  const isRestart = mode === 'restart';

  const join = async (ev) => {
    ev.preventDefault();
    setBusy(true); setError(null);
    try {
      const res = await api(`/worlds/${world.id}/${isRestart ? 'restart' : 'join'}`, {
        method: 'POST', token,
        body: {
          airlineName: airlineName.trim(),
          hub: hub.toUpperCase(),
          // A join code is never required to re-found: the player is already a
          // member of this world and passed the gate when they first joined.
          // When the page already knows the code (the owner of a supporter
          // world founding their first airline) it is sent for them; otherwise
          // as typed — the server compares trimmed and case-insensitively
          // (worldConfig joinCodeMatches), for generated codes and passwords alike.
          ...(!isRestart && world.visibility === 'PRIVATE' && (needsCode ? joinCode.trim() : world.joinCode)
            ? { joinCode: needsCode ? joinCode.trim() : world.joinCode } : {}),
        },
      });
      onJoined?.(res.airline);
    } catch (e) { setError(e); }
    setBusy(false);
  };

  return (
    <form className="join-form" onSubmit={join}>
      <h3>{isRestart ? 'Found a new airline' : 'Found your airline'} in “{world.name}”</h3>
      {isRestart && (
        <p className="muted small">
          You start again at the world’s current week on starting capital. The airline you
          lost is gone for good — fleet, network, cash, objectives, alliance seat and gates.
        </p>
      )}
      <div className="row wrap">
        <input
          required maxLength={40} placeholder="Airline name"
          value={airlineName} onChange={(e) => setAirlineName(e.target.value)}
        />
        <input
          required list="hub-airports" placeholder="Hub (JFK)" className="hub-input"
          value={hub} onChange={(e) => setHub(e.target.value)}
        />
        <datalist id="hub-airports">
          {hubOptions.map((o) => <option key={o.code} value={o.code}>{o.label}</option>)}
        </datalist>
        {!isRestart && needsCode && (
          <input
            required placeholder={world.supporterWorld ? 'World password' : 'Join code'} className="hub-input"
            value={joinCode} onChange={(e) => setJoinCode(e.target.value)}
          />
        )}
        <button className="btn primary" disabled={busy || !hubValid} type="submit">
          {busy
            ? (isRestart ? 'Founding…' : 'Joining…')
            : (isRestart ? 'Start flying again' : 'Join world')}
        </button>
      </div>
      {foundingHubNote(world) && <p className="muted small">🏆 {foundingHubNote(world)}</p>}
      {hub && !hubValid && <p className="muted small">{foundingHubNote(world) ? 'Pick an airport this event allows, from the list.' : 'Pick a real airport code from the list.'}</p>}
      {hubTaken > 0 && (
        <p className="muted small">
          {hubTaken} airline{hubTaken === 1 ? ' is' : 's are'} already based at {hub.toUpperCase()} — you'll be competing head-to-head there. A quieter hub is often an easier start.
        </p>
      )}
      <ErrorNote error={error} />
    </form>
  );
}

// ── Take over an inactive airline (server lib/takeoverService.mjs) ───────────
// Airlines whose owner has not opened the world for N real days, offered to
// players new to the world. A takeover takes no new seat, so this shows in a
// full world too. The list is only fetched once a private world's password is
// in, because it names airlines in that world.
function TakeoverPanel({ world, token, needsCode, onTakenOver }) {
  const [joinCode, setJoinCode] = useState('');
  const [list, setList] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState(null);
  const code = needsCode ? joinCode.trim() : (world.joinCode ?? '');
  const locked = world.visibility === 'PRIVATE' && !code;

  useEffect(() => {
    if (locked) { setList(null); return undefined; }
    let live = true;
    const q = world.visibility === 'PRIVATE' ? `?joinCode=${encodeURIComponent(code)}` : '';
    api(`/worlds/${world.id}/takeovers${q}`, { token })
      .then((r) => { if (live) setList(r); })
      .catch(() => { if (live) setList(null); });
    return () => { live = false; };
  }, [world.id, token, code, locked, world.visibility]);

  const take = async (a) => {
    setBusyId(a.id); setError(null);
    try {
      const res = await api(`/worlds/${world.id}/takeover`, {
        method: 'POST', token,
        body: { airlineId: a.id, ...(world.visibility === 'PRIVATE' ? { joinCode: code } : {}) },
      });
      onTakenOver?.(res.airline);
    } catch (e) { setError(e); }
    setBusyId(null);
  };

  if (!list?.airlines?.length && !(needsCode && locked)) return null;
  return (
    <div className="card">
      <h3>Or take over an inactive airline</h3>
      <p className="muted small">
        These owners haven't opened the world in {list?.days ?? 20} days or more. You get the company
        as it stands — hub, fleet, routes, cash and debt, profitable or not. You can rename it and change its logo and
        tail in Branding once you're in.
      </p>
      {needsCode && locked && (
        <input
          placeholder={world.supporterWorld ? 'World password' : 'Join code'} className="hub-input"
          value={joinCode} onChange={(e) => setJoinCode(e.target.value)}
        />
      )}
      {(list?.airlines ?? []).map((a) => (
        <div key={a.id} className="row wrap" style={{ alignItems: 'center', gap: 12, marginTop: 8 }}>
          <strong>{a.name}</strong>
          <span className="muted small">
            {a.hub}{a.fleetSize != null ? ` · ${a.fleetSize} aircraft` : ''}
            {a.rank != null ? ` · #${a.rank} of ${a.of}` : ''} · quiet {a.daysIdle} days
          </span>
          <span className="small">
            {a.cash != null && <>Cash {fmtMoney(a.cash)}</>}
            {a.weeklyProfit != null && (
              <> · Last week{' '}
                <span style={{ color: a.weeklyProfit < 0 ? 'var(--red, #f85149)' : 'var(--green, #3fb950)' }}>
                  {a.weeklyProfit < 0 ? '−' : '+'}{fmtMoney(Math.abs(a.weeklyProfit))}
                </span>
              </>
            )}
            {a.netAssets != null && (
              <> · Net assets{' '}
                <span style={a.netAssets < 0 ? { color: 'var(--red, #f85149)' } : undefined}>
                  {a.netAssets < 0 ? '−' : ''}{fmtMoney(Math.abs(a.netAssets))}
                </span>
              </>
            )}
          </span>
          <button className="btn small" type="button" disabled={busyId != null} onClick={() => take(a)}>
            {busyId === a.id ? 'Taking over…' : 'Take over'}
          </button>
        </div>
      ))}
      <ErrorNote error={error} />
    </div>
  );
}

// ── Create world ──────────────────────────────────────────────────────────────

const LENGTH_PRESETS = [10, 25, 50, 100, 200];
// The browser's time zone, e.g. "PDT · America/Los_Angeles" — datetime-local
// inputs are read in it, and the server stores the converted UTC instant.
export function localTzLabel(date = new Date()) {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const short = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' })
      .formatToParts(date).find((p) => p.type === 'timeZoneName')?.value;
    return [short, zone].filter(Boolean).join(' · ');
  } catch { return 'local time'; }
}

// "About 26 real hours" — how long a world of this many weeks runs in real time.
export function realDurationLabel(weeks, weeksPerDay) {
  if (!(weeks > 0) || !(weeksPerDay > 0)) return '';
  const hours = (weeks * 24) / weeksPerDay;
  if (hours < 48) return `about ${Math.round(hours)} real hours`;
  const days = hours / 24;
  if (days < 60) return `about ${Math.round(days)} real days`;
  return `about ${Math.round(days / 30)} real months`;
}
const PACE_PRESETS = [1, 2, 4, 6, 12, 24, 48, 96];
// Event worlds usually want something quick, so the quick-picks run from the
// fastest pace down; any whole weeks-per-day 1–96 is still a Custom… away.
const EVENT_PACE_PRESETS = [96, 72, 48, 32, 24, 12, 6];
// Era-world start-year quick-picks (any 1930-2100 year is accepted via custom).
const ERA_PRESETS = [1950, 1958, 1970, 1978, 2000];
const createPaceLabel = (w) => {
  const hrs = 24 / w;
  if (!(w > 0)) return '';
  if (hrs < 1) return `1 wk / ${Math.round(hrs * 60)} min`;
  if (hrs < 24) return `1 wk / ${Number.isInteger(hrs) ? hrs : hrs.toFixed(1)} hr`;
  const d = hrs / 24;
  return `1 wk / ${Number.isInteger(d) ? d : d.toFixed(1)} day${d === 1 ? '' : 's'}`;
};

// Shown to admins (operator worlds, any visibility) and to ♥ SUPPORTERS (a
// private world for their own group, password-protected, at most two live ones
// per account — see World.ownerAccountId in the server schema). Same knobs for
// both; the server decides what the caller may do (POST /worlds).
// `initialOpen` / `initialEvent` ({ start, end } datetime-local strings) open
// the form pre-filled — the event-world SSR test renders it that way.
export function CreateWorld({ token, me, onCreated, initialOpen = false, initialEvent = null }) {
  const admin = me?.account?.isAdmin === true;
  const slots = me?.supporterWorldSlots ?? { used: 0, max: 2 };
  const slotsLeft = admin ? Infinity : Math.max(0, slots.max - slots.used);
  const [open, setOpen] = useState(initialOpen);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [lengthSel, setLengthSel] = useState('50');   // preset value or 'custom'
  const [lengthCustom, setLengthCustom] = useState('75');
  const [paceSel, setPaceSel] = useState(initialEvent ? '96' : '24');       // preset value or 'custom'
  const [paceCustom, setPaceCustom] = useState('8');
  const [visibility, setVisibility] = useState('PRIVATE');
  const [maxPlayers, setMaxPlayers] = useState(20);
  const [startingCapital, setStartingCapital] = useState(10000000);
  const [demandMultiplier, setDemandMultiplier] = useState(1);
  const [gateScarcity, setGateScarcity] = useState(false);
  // New World Restrictions default ON — the server defaults it on too, and the
  // form always sends an explicit boolean (see the payload below).
  const [newWorldRestrictions, setNewWorldRestrictions] = useState(true);
  // Crew pipeline (A7) — opt-in, independent of New World Restrictions.
  const [crewPipeline, setCrewPipeline] = useState(false);
  // Shared production lines — on by default (the server defaults it on too).
  const [productionLines, setProductionLines] = useState(true);
  // Travel partnerships — on by default (the server defaults it on too).
  const [partnerships, setPartnerships] = useState(true);
  const [loyaltyPools, setLoyaltyPools] = useState(true);
  const [hubBanks, setHubBanks] = useState(true);
  const [peakHours, setPeakHours] = useState(true);
  const [customCatering, setCustomCatering] = useState(true);
  // AI airlines (server lib/aiAirlines.mjs) — admin worlds only, off unless chosen.
  const [aiAirlines, setAiAirlines] = useState('off');
  // Recalibrated passenger demand (demand model v2) — on by default (the server defaults it on too).
  const [demandV2, setDemandV2] = useState(true);
  // Market development — on by default (the server defaults it on too).
  const [marketDev, setMarketDev] = useState(true);
  // Rule presets (docs/game-audit-2026-11-06.md F5): one pick sets every rule
  // switch below to a named, tested combination; any switch can still be
  // changed afterwards (the select then reads "Custom").
  const [rulePreset, setRulePreset] = useState('standard');
  const applyRulePreset = (key) => {
    const p = WORLD_RULE_PRESETS[key];
    setRulePreset(key);
    if (!p) return;
    setNewWorldRestrictions(p.nwr); setCrewPipeline(p.crew); setProductionLines(p.lines);
    setPartnerships(p.partners); setDemandV2(p.demand); setMarketDev(p.marketDev);
    setLoyaltyPools(p.loyalty); setHubBanks(p.hubBanks); setPeakHours(p.peakHours); setCustomCatering(p.catering); setGateScarcity(p.scarcity);
    setStartingCapital(p.capital); setDemandMultiplier(p.demandMult);
  };
  const customised = (fn) => (e) => { setRulePreset('custom'); fn(e); };
  // Per-world frames a week (blank = default); sent only when something is set.
  const [lineRates, setLineRates] = useState(EMPTY_LINE_RATES);
  const [stage, setStage] = useState('beta');
  // Era world: real calendar year of week 1 ('' = classic ordinal world).
  const [eraSel, setEraSel] = useState('');           // '' | preset year | 'custom'
  const [eraCustom, setEraCustom] = useState('1978');
  const [scheduledStart, setScheduledStart] = useState(initialEvent?.start ?? '');   // datetime-local; empty = start on first join
  // Admin-only event world: runs from a start time to an END time (not a
  // length), and the admin awards trophies from its ranking (Trophies.jsx).
  const [isEvent, setIsEvent] = useState(Boolean(initialEvent));
  const [eventName, setEventName] = useState('');
  const [endAt, setEndAt] = useState(initialEvent?.end ?? '');   // datetime-local
  // The event's weird rules (EventRules.jsx / engine data/eventRules.js).
  const [eventRules, setEventRules] = useState(initialEvent?.rules ?? null);
  const [busy, setBusy] = useState(false);
  const toggleEvent = (on) => {
    setIsEvent(on);
    // An event is a sprint: 15-minute weeks, private, unless changed.
    if (on) { setPaceSel('96'); setVisibility('PRIVATE'); }
  };
  const [error, setError] = useState(null);

  const lengthYears = lengthSel === 'custom' ? Math.round(Number(lengthCustom)) : Number(lengthSel);
  const startYear = eraSel === '' ? null : Math.round(Number(eraSel === 'custom' ? eraCustom : eraSel));
  const weeksPerDay = paceSel === 'custom' ? Math.round(Number(paceCustom)) : Number(paceSel);
  // Game-weeks that fit between the start and end at this pace (the server
  // does the same sum: worldConfig weeksBetween).
  const eventWeeks = isEvent && scheduledStart && endAt && weeksPerDay > 0
    ? Math.floor((new Date(endAt).getTime() - new Date(scheduledStart).getTime()) / (86_400_000 / weeksPerDay))
    : null;

  const create = async (ev) => {
    ev.preventDefault();
    setBusy(true); setError(null);
    try {
      const res = await api('/worlds', {
        method: 'POST', token,
        body: {
          ...(name.trim() ? { name: name.trim() } : {}),
          // A timed event sends its end; the server derives the length from it.
          lengthYears: isEvent ? Math.max(1, Math.ceil((eventWeeks ?? 52) / 52)) : lengthYears,
          weeksPerDay,
          // A supporter's world is private whatever is sent; the server forces it.
          visibility: admin ? visibility : 'PRIVATE',
          ...(password.trim() ? { password: password.trim() } : {}),
          maxPlayers: Number(maxPlayers),
          startingCapital: Math.round(Number(startingCapital)),
          demandMultiplier: Number(demandMultiplier),
          ...(gateScarcity ? { gateScarcity: true } : {}),
          // Always explicit: the server now treats an ABSENT field as ON, so the
          // old omit-when-false shorthand would have silently forced restrictions.
          newWorldRestrictions,
          ...(crewPipeline ? { crewPipeline: true } : {}),
          // Always explicit: the server treats an absent field as ON.
          productionLines,
          // Always explicit: the server treats an absent field as ON.
          partnerships,
          // Always explicit. 4 = v3's real-world demand plus the schedule-demand
          // and earned-pricing rules (docs/game-audit-2026-11-06.md R1/R2).
          demandModel: demandV2 ? 4 : 1,
          // Always explicit: the server treats an absent field as ON.
          marketDev,
          // Always explicit: the server treats an absent field as ON.
          loyaltyPools,
          // Always explicit: the server treats an absent field as ON.
          hubBanks,
          // Always explicit: the server treats an absent field as ON.
          peakHours,
          // Always explicit: the server treats an absent field as ON.
          customCatering,
          // Only sent when chosen: the server writes no key otherwise, and refuses it from anyone but an admin.
          ...(admin && aiAirlines !== 'off' ? { aiAirlines } : {}),
          ...(productionLines && normalizeLineRates(lineRates) ? { productionLineRates: normalizeLineRates(lineRates) } : {}),
          ...(stage !== 'beta' ? { stage } : {}),
          ...(Number.isInteger(startYear) ? { startYear } : {}),
          ...(scheduledStart ? { scheduledStartAt: new Date(scheduledStart).toISOString() } : {}),
          ...(admin && isEvent ? { event: { name: eventName.trim(), rules: eventRules }, endAt: new Date(endAt).toISOString() } : {}),
        },
      });
      onCreated?.(res.world);
      goTo(`/w/${res.world.id}`);
    } catch (e) { setError(e); }
    setBusy(false);
  };

  if (!open) {
    if (!admin && slotsLeft === 0) {
      return (
        <span className="muted small" title="Leave one, or wait for one to end, to open another">
          ♥ You're in {slots.used} of {slots.max} supporter worlds
        </span>
      );
    }
    return (
      <button className="btn" onClick={() => setOpen(true)}>
        {admin ? '+ Create a world' : '♥ Create a private world'}
      </button>
    );
  }
  return (
    <form className="card create-form" onSubmit={create}>
      <h3>{admin ? 'New world' : 'New private world for your group'}</h3>
      {!admin && (
        <p className="muted small">
          A world of your own, for the people you give the password to. Everyone who joins needs the
          ♥ SUPPORTER badge, and each account can be in {slots.max} supporter worlds at a time
          (you're in {slots.used}). Once it's created you'll found your own airline in it like
          any other world — your friends join from the world's link with the password.
        </p>
      )}
      <div className="row wrap">
        <input maxLength={60} placeholder="Name (optional, we'll invent one)" value={name}
          onChange={(e) => setName(e.target.value)} />
        {admin && (
          <label style={{ alignItems: 'flex-start' }}>Event world
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <input type="checkbox" checked={isEvent} onChange={(e) => toggleEvent(e.target.checked)} />
              <span className="muted">{isEvent ? 'ON — trophies for the top 3' : 'Off — an ordinary world'}</span>
            </span>
            <span className="muted small">
              A competition you run, for a Discord event say. Anyone with the join code can play —
              no ♥ SUPPORTER badge needed. It runs from a start time to an end time you set. You
              watch the ranking from the world page and award trophies from the trophy bank when
              it ends. Events don't count toward anyone's season record or badges.
            </span>
          </label>
        )}
        {admin && isEvent && (
          <label>Event name
            <input maxLength={60} placeholder={name.trim() || 'Defaults to the world name'}
              value={eventName} onChange={(e) => setEventName(e.target.value)} />
            <span className="muted small">Shown on the world and on trophies awarded from it, e.g. “Discord Cup · October 2026”.</span>
          </label>
        )}
        {admin && isEvent && <EventRulesEditor value={eventRules} onChange={setEventRules} />}
        {!admin && (
          <label>Password
            <input required minLength={4} maxLength={32} placeholder="What your friends type to join"
              value={password} onChange={(e) => setPassword(e.target.value)} />
            <span className="muted small">4–32 characters, not case-sensitive. You can change it later from the world page.</span>
          </label>
        )}
        {isEvent ? (
          <>
            <label>Starts at
              <input type="datetime-local" required value={scheduledStart}
                onChange={(e) => setScheduledStart(e.target.value)} />
            </label>
            <label>Ends at
              <input type="datetime-local" required value={endAt}
                onChange={(e) => setEndAt(e.target.value)} />
            </label>
            <span className="muted small">
              Times are in your own time zone ({localTzLabel()}). Players see them converted to theirs.
            </span>
            <span className="muted small">
              {eventWeeks == null ? 'Players can join and set up from now; the clock starts at the start time.'
                : eventWeeks < 4 ? 'Too short — an event needs at least 4 game-weeks. Move the end later or speed up the pace.'
                : `${eventWeeks} game-weeks (${(eventWeeks / 52).toFixed(1)} game-years) at this pace — ${realDurationLabel(eventWeeks, weeksPerDay)}. The last week ticks at the end time.`}
            </span>
          </>
        ) : (
          <>
            <label>Length
              <select value={lengthSel} onChange={(e) => setLengthSel(e.target.value)}>
                {LENGTH_PRESETS.map((y) => <option key={y} value={String(y)}>{y} game-years</option>)}
                <option value="custom">Custom…</option>
              </select>
            </label>
            {lengthSel === 'custom' && (
              <label>Custom length (yrs)
                <input type="number" min={5} max={300} value={lengthCustom}
                  onChange={(e) => setLengthCustom(e.target.value)} />
              </label>
            )}
            {realDurationLabel(lengthYears * 52, weeksPerDay) && (
              <span className="muted small">Runs {realDurationLabel(lengthYears * 52, weeksPerDay)} at this pace.</span>
            )}
          </>
        )}
        <label>Era
          <select value={eraSel} onChange={(e) => setEraSel(e.target.value)}>
            <option value="">Classic (Year 1, 2, 3…)</option>
            {ERA_PRESETS.map((y) => <option key={y} value={String(y)}>Historical — starts {y}</option>)}
            <option value="custom">Historical — custom year…</option>
          </select>
        </label>
        {eraSel === 'custom' && (
          <label>Start year
            <input type="number" min={1930} max={2100} value={eraCustom}
              onChange={(e) => setEraCustom(e.target.value)} />
          </label>
        )}
        {eraSel !== '' && (
          <span className="muted small">
            The world's calendar starts in January {eraSel === 'custom' ? (eraCustom || '—') : eraSel} and each
            game-year advances it one real year. Aircraft appear when they entered service and
            leave the order books when production ended. Fixed at creation.
          </span>
        )}
        <label>Pace
          <select value={paceSel} onChange={(e) => setPaceSel(e.target.value)}>
            {(isEvent ? EVENT_PACE_PRESETS : PACE_PRESETS).map((w) => <option key={w} value={String(w)}>{createPaceLabel(w)}</option>)}
            <option value="custom">Custom…</option>
          </select>
          {isEvent && <span className="muted small">Any pace you like per event — 15 min is just where it starts.</span>}
        </label>
        {paceSel === 'custom' && (
          <label>Weeks / day
            <input type="number" min={1} max={96} value={paceCustom}
              onChange={(e) => setPaceCustom(e.target.value)} />
            <span className="muted">{createPaceLabel(Number(paceCustom))}</span>
          </label>
        )}
        {admin && (
          <label>Visibility
            <select value={visibility} onChange={(e) => setVisibility(e.target.value)}>
              <option value="PRIVATE">Private (join code)</option>
              <option value="PUBLIC">Public</option>
            </select>
          </label>
        )}
        {admin && visibility === 'PRIVATE' && (
          <label>Join code
            <input maxLength={32} placeholder="Leave empty for a generated code"
              value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
        )}
        <label>Max players
          <input type="number" min={1} max={500} value={maxPlayers}
            onChange={(e) => setMaxPlayers(e.target.value)} />
        </label>
        <label>Starting capital ($)
          <input type="number" min={1000000} max={500000000} step={1000000} value={startingCapital}
            onChange={(e) => setStartingCapital(e.target.value)} />
          <span className="muted">
            {Number.isInteger(startYear)
              ? <>Airlines founded in {startYear} start with exactly <strong>{fmtMoney(Number(startingCapital))}</strong>; later joiners scale with the era from there. For reference, the modern $10.0M is worth about {fmtMoney(eraSeedCapital(10_000_000, startYear))} in {startYear}.</>
              : <>{fmtMoney(Number(startingCapital))} per airline · default $10.0M</>}
          </span>
        </label>
        <label>Demand multiplier
          <input type="number" min={0.5} max={3} step={0.1} value={demandMultiplier}
            onChange={(e) => setDemandMultiplier(e.target.value)} />
          <span className="muted">{Number(demandMultiplier).toFixed(1)}× global demand · 1.0× = normal</span>
        </label>
        <label style={{ alignItems: 'flex-start' }}>Rule preset
          <select value={rulePreset} onChange={(e) => applyRulePreset(e.target.value)} data-rule-preset={rulePreset}>
            {Object.entries(WORLD_RULE_PRESETS).map(([k, p]) => <option key={k} value={k}>{p.label}</option>)}
            <option value="custom">Custom</option>
          </select>
          <span className="muted small">{WORLD_RULE_PRESETS[rulePreset]?.blurb ?? 'Your own mix of the switches below.'}</span>
        </label>
        <label style={{ alignItems: 'flex-start' }}>New world restrictions
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={newWorldRestrictions}
              onChange={customised((e) => setNewWorldRestrictions(e.target.checked))} />
            <span className="muted">{newWorldRestrictions ? 'ON (default) — restricted leasing' : 'Off — lease anything, any quantity (classic)'}</span>
          </span>
          <span className="muted small">
            Lessors carry single-deck, previous-generation aircraft only (in service by 2000,
            plus the E-Jets, CRJ700+, ATRs and a few later stragglers). No 747s or A380s at any
            age, passenger or freighter. Anything bigger or newer must be bought new or used.
            Your lease order book is capped at 25% of the fleet you operate, minimum 5 —
            so growth happens in waves, not in one click.
          </span>
        </label>
        <label style={{ alignItems: 'flex-start' }}>Crew pipeline
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={crewPipeline}
              onChange={customised((e) => setCrewPipeline(e.target.checked))} />
            <span className="muted">{crewPipeline ? 'ON — crew must be hired and trained' : 'Off — crew are instant (classic)'}</span>
          </span>
          <span className="muted small">
            Crew stop being instant. Every aircraft needs pilots, cabin crew, ground staff and
            engineers, and hiring takes time to train — ten weeks for pilots, two for ramp agents.
            Fly short-handed and your on-time rate and passenger satisfaction suffer. Pay below
            market and crew leave faster than you can replace them, so the pay dial becomes a
            retention decision, not just a cost. Growth has to be planned, not clicked.
          </span>
        </label>
        <label style={{ alignItems: 'flex-start' }}>Production lines
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={productionLines}
              onChange={customised((e) => setProductionLines(e.target.checked))} />
            <span className="muted">{productionLines ? 'ON (default) — shared delivery slots' : 'Off — private delivery queues (classic)'}</span>
          </span>
          <span className="muted small">
            Every aircraft family comes off one factory line shared by the whole world, building a
            set number of frames a week (more for turboprops, fewer for jumbos — set your own below). Each airline's own
            deliveries from a line are spaced out — a week apart for turboprops, up to five for
            jumbos — a fifth of each week's frames is held back for priority orders, which pay up to 50% extra to jump the queue, and cancelling
            forfeits more the closer the slot. In historical worlds, new types are announced two
            years ahead and launch customers can order first at a discount.
          </span>
        </label>
        {productionLines && (
          <ProductionRates rates={lineRates} onChange={setLineRates} maxPlayers={maxPlayers} />
        )}
        <label style={{ alignItems: 'flex-start' }}>Travel partnerships
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={partnerships}
              onChange={customised((e) => setPartnerships(e.target.checked))} />
            <span className="muted">{partnerships ? 'ON (default) — cruise, tour, hotel and ride-share partners' : 'Off — no travel partners'}</span>
          </span>
          <span className="muted small">
            Airlines sign 2-year partnerships with cruise lines and tour operators (more leisure
            demand at their airports) and hotel chains and ride share (more business demand). Each
            partner has its own targets. Hit them and it renews cheaply; miss them and it costs
            reputation, and a partner that walks out won't come back for five years.
          </span>
        </label>
        <label style={{ alignItems: 'flex-start' }}>Passenger demand
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={demandV2}
              onChange={customised((e) => setDemandV2(e.target.checked))} />
            <span className="muted">{demandV2 ? 'Recalibrated (default) — checked against real traffic' : 'Classic — the original gravity model'}</span>
          </span>
          <span className="muted small">
            Demand checked against real route traffic in the US, Australia, Europe, the UK,
            Brazil, Mexico, India and Japan (demand model v3). Short US and Australian hops lose
            demand to driving, holiday islands draw their real crowds, each country flies its real
            amount, and about 1,000 airports follow their real seasons. About two-thirds of the way
            to real numbers.
          </span>
        </label>
        <label style={{ alignItems: 'flex-start' }}>Market development
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={marketDev}
              onChange={customised((e) => setMarketDev(e.target.checked))} />
            <span className="muted">{marketDev ? 'ON (default) — markets grow with service' : 'Off — every city pair has a fixed size'}</span>
          </span>
          <span className="muted small">
            A city pair nobody flies starts at 70% of its market and grows with the service every
            airline gives it: twice daily at the going fare builds it to full size over about a
            year, more flights or lower fares up to 30% more. Markets fade over months when the
            flights leave. Replaces the 16-week route ramp-up.
          </span>
        </label>
        <label style={{ alignItems: 'flex-start' }}>City loyalty
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={loyaltyPools}
              onChange={customised((e) => setLoyaltyPools(e.target.checked))} />
            <span className="muted">{loyaltyPools ? 'ON (default) — airlines compete for each city\u2019s frequent flyers' : 'Off — the budget-and-tier loyalty program'}</span>
          </span>
          <span className="muted small">
            Frequent flyers in every city join the best program there, and loyalty only moves
            passengers between airlines. Elites requalify every December, and leave unreliable
            airlines first.
          </span>
        </label>
        <label style={{ alignItems: 'flex-start' }}>Hub banks
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={hubBanks}
              onChange={customised((e) => setHubBanks(e.target.checked))} />
            <span className="muted">{hubBanks ? 'ON (default) — connections need the timetable to meet' : 'Off — the schedule is for show; every flight connects'}</span>
          </span>
          <span className="muted small">
            Hubs run on banks (waves of arrivals, then departures) and connections only work
            when flights meet. The automatic schedule banks every hub; players can change the
            banks or drag flights.
          </span>
        </label>
        <label style={{ alignItems: 'flex-start' }}>Peak hours
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={peakHours}
              onChange={customised((e) => setPeakHours(e.target.checked))} />
            <span className="muted">{peakHours ? 'ON (default) — when flights leave and land sells seats and sets landing fees' : 'Off — the time of day changes nothing'}</span>
          </span>
          <span className="muted small">
            Travellers want the morning and evening peaks, big airports price landings by the
            hour, and players can hold an aircraft at a route&apos;s far end. Every route is
            measured against the automatic timetable, so leaving it alone costs nothing.
          </span>
        </label>
        <label style={{ alignItems: 'flex-start' }}>Custom catering
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={customCatering}
              onChange={customised((e) => setCustomCatering(e.target.checked))} />
            <span className="muted">{customCatering ? 'ON (default) — airlines build their own menus' : 'Off — the five fixed catering levels only'}</span>
          </span>
          <span className="muted small">
            Airlines can build service plans: choose what each cabin is served, how good it is,
            and whether each item is free or sold at their own price. The five classic levels
            stay available.
          </span>
        </label>
        {admin && (
          <label style={{ alignItems: 'flex-start' }}>AI airlines
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <select value={aiAirlines} onChange={(e) => setAiAirlines(e.target.value)}>
                <option value="off">Off</option>
                <option value="light">Light — 8 airlines, up to 40 aircraft each</option>
                <option value="standard">Standard — 8 airlines, up to 150 aircraft each</option>
                <option value="fierce">Fierce — 8 airlines, up to 250 aircraft, open extra bases</option>
              </select>
              <span className="muted">{aiAirlines === 'off' ? 'Off (default) — players only' : 'ON — founded when the world starts'}</span>
            </span>
            <span className="muted small">
              Airlines run by the game, on the same rules and actions as a player's. Their names end
              in (AI). They take gates and delivery slots like anyone, but no player seat, trophy or
              podium place. Light and Standard play the same way — about an upper-middle player — and
              differ in how big each AI airline may grow. Fierce airlines also open up to three more
              bases when their hub runs out of good routes. On trial: admin worlds only.
            </span>
          </label>
        )}
        <label style={{ alignItems: 'flex-start' }}>Gate scarcity
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={gateScarcity}
              onChange={customised((e) => setGateScarcity(e.target.checked))} />
            <span className="muted">{gateScarcity ? 'ON — finite gates, auctions, gate market' : 'Off — unlimited gates (classic)'}</span>
          </span>
          <span className="muted small">
            Airports have 25–500 gates. Caps: 60% per airline, 80% per alliance. Full airports
            auction gates yearly (sealed bids, wk 40). Unused gates forfeit after 24 wks.
          </span>
        </label>
        <label style={{ alignItems: 'flex-start' }}>Stage
          <select value={stage} onChange={(e) => setStage(e.target.value)}>
            {WORLD_STAGES.map((sg) => <option key={sg} value={sg}>{STAGE_LABELS[sg]}</option>)}
          </select>
          <span className="muted small">
            {STAGE_HINTS[stage]} Cosmetic only — no rule changes, and you can move
            it later from “Manage all worlds”.
          </span>
        </label>
        {!isEvent && <label>Scheduled start (optional)
          <input type="datetime-local" value={scheduledStart}
            onChange={(e) => setScheduledStart(e.target.value)} />
          <span className="muted">{scheduledStart
            ? `Opens for joining now · clock starts ${fmtStartTime(new Date(scheduledStart).toISOString())}`
            : 'Empty → clock starts when the first player joins'}</span>
        </label>}
      </div>
      <div className="row">
        <button className="btn primary" disabled={busy} type="submit">{busy ? 'Creating…' : 'Create'}</button>
        <button className="btn" type="button" onClick={() => setOpen(false)}>Cancel</button>
      </div>
      <ErrorNote error={error} />
    </form>
  );
}

// ── Worlds list ───────────────────────────────────────────────────────────────

// Admin-only: manage every world (find archived/private ones, restore, delete).
function AdminWorldsManager({ token }) {
  const confirm = useConfirm();
  const [worlds, setWorlds] = useState(null);
  const [error, setError] = useState(null);
  const [open, setOpen] = useState(false);
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(() => {
    api('/admin/worlds', { token }).then((d) => setWorlds(d.worlds)).catch(setError);
  }, [token]);
  useEffect(() => { if (open) load(); }, [open, load]);

  const act = async (id, path, method, confirmMsg) => {
    if (confirmMsg && !(await confirm({ title: confirmMsg, danger: true }))) return;
    setBusyId(id); setError(null);
    try { await api(`/worlds/${id}${path}`, { method, token }); load(); }
    catch (e) { setError(e); }
    setBusyId(null);
  };

  // Stage is a label, not a rule, so it moves on a running world — no confirm.
  const setStage = async (id, stage) => {
    setBusyId(id); setError(null);
    try { await api(`/worlds/${id}/stage`, { method: 'POST', token, body: { stage } }); load(); }
    catch (e) { setError(e); }
    setBusyId(null);
  };

  const setVisibility = async (id, visibility) => {
    setBusyId(id); setError(null);
    try { await api(`/worlds/${id}/visibility`, { method: 'POST', token, body: { visibility } }); load(); }
    catch (e) { setError(e); }
    setBusyId(null);
  };

  if (!open) {
    return <button className="btn small" onClick={() => setOpen(true)}>🛠 Manage all worlds (admin)</button>;
  }
  return (
    <div className="card">
      <div className="list-head">
        <h3>All worlds (admin)</h3>
        <button className="btn small" onClick={() => setOpen(false)}>Hide</button>
      </div>
      <ErrorNote error={error} />
      {!worlds ? <p className="muted">Loading…</p> : worlds.length === 0 ? <p className="muted">No worlds.</p> : (
        <table className="worlds">
          <thead><tr><th>World</th><th>Status</th><th>Players</th><th>Stage</th><th>Visibility</th><th /></tr></thead>
          <tbody>
            {worlds.map((w) => (
              <tr key={w.id}>
                <td><a href={`#/w/${w.id}`}>{w.name}</a>{w.visibility === 'PRIVATE' ? <span className="muted"> · private</span> : null}</td>
                <td><StatusChip status={w.status} /></td>
                <td>{w.playerCount}</td>
                <td>
                  <select value={w.stage ?? 'beta'} disabled={busyId === w.id}
                    title={STAGE_HINTS[w.stage ?? 'beta']}
                    onChange={(e) => setStage(w.id, e.target.value)}>
                    {WORLD_STAGES.map((sg) => <option key={sg} value={sg}>{STAGE_LABELS[sg]}</option>)}
                  </select>
                </td>
                <td>
                  <select value={w.visibility ?? 'PUBLIC'} disabled={busyId === w.id}
                    title="Public worlds are listed under Open worlds; private ones are reachable by link and join code only"
                    onChange={(e) => setVisibility(w.id, e.target.value)}>
                    <option value="PUBLIC">Public</option>
                    <option value="PRIVATE">Private</option>
                  </select>
                </td>
                <td>
                  <div className="row">
                    {w.status === 'ARCHIVED'
                      ? <button className="btn small" disabled={busyId === w.id} onClick={() => act(w.id, '/unarchive', 'POST')}>Unarchive</button>
                      : <button className="btn small" disabled={busyId === w.id} onClick={() => act(w.id, '/archive', 'POST', `Archive "${w.name}"? It'll be hidden and stop ticking.`)}>Archive</button>}
                    <button className="btn danger small" disabled={busyId === w.id}
                      onClick={() => act(w.id, '', 'DELETE', `Permanently DELETE "${w.name}"? Removes the world and ALL ${w.playerCount} airline(s). CANNOT be undone.`)}>Delete</button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

// ── Lobby: optional rulesets, as one consistent badge family ─────────────────
// Every world ships a different mix of opt-in rules, and the old row of ad-hoc
// inline-styled spans said so in tooltips only — invisible on a phone, and five
// different visual languages on desktop. One shape, one place to add the next
// one, and a legend under the list that says what each actually does.
const WORLD_FEATURES = [
  {
    key: 'ai',
    on: (w) => w.aiAirlines != null,
    icon: '🤖',
    label: (w) => (w?.aiAirlineCount > 0 ? `${w.aiAirlineCount} AI airlines` : 'AI airlines'),
    rgb: '150,160,175',
    blurb: 'Some airlines in this world are run by the game. Each is a real airline on the same costs, demand and actions as yours, with no head start, and its name always ends in (AI). They open routes that pay, grow when they earn and shrink when they do not. They cannot see who is online, away or ahead. They take gates and delivery slots like anyone, but never a player\u2019s seat, a trophy or a podium place.',
  },
  {
    key: 'era',
    on: (w) => w.startYear != null,
    icon: '🕰',
    label: (w) => `${w.startYear} start`,
    rgb: '169,139,255',
    blurb: 'Historical world. The calendar opens in that year and moves through real time — aircraft appear when they entered service and leave the order books when production ended.',
  },
  {
    key: 'leasing',
    on: (w) => !!w.newWorldRestrictions,
    icon: '🔒',
    label: () => 'Restricted leasing',
    rgb: '56,211,159',
    blurb: 'Lessors carry previous-generation single-deck aircraft only, and your lease order book is capped at 25% of the fleet you already fly. Anything bigger or newer must be bought.',
  },
  {
    key: 'crew',
    on: (w) => !!w.crewPipeline,
    icon: '👥',
    label: () => 'Crew pipeline',
    rgb: '92,157,224',
    blurb: 'Crew stop being instant. Pilots take ten weeks to train, ramp agents two, and flying short-handed costs you on-time performance. Pay below market and they leave.',
  },
  {
    key: 'lines',
    on: (w) => !!w.productionLines,
    icon: '🏭',
    label: (w) => (w?.productionLineRates ? 'Production lines · custom rates' : 'Production lines'),
    rgb: '210,153,34',
    blurb: 'One factory line per aircraft family, shared by every airline. Your deliveries from a line are spaced 1–5 weeks apart by size, priority delivery jumps the queue for a fee, and in historical worlds launch customers order first.',
  },
  {
    key: 'partners',
    on: (w) => !!w.partnerships,
    icon: '🤝',
    label: () => 'Travel partners',
    rgb: '232,121,160',
    blurb: 'Sign cruise lines, tour operators, hotel chains and ride share. Each lifts leisure or business demand at its airports in return for targets you have to keep hitting; unhappy partners cost reputation and can walk out for five years.',
  },
  {
    key: 'demand',
    on: (w) => w.demandModel === 2 || w.demandModel === 3 || w.demandModel === 4,
    icon: '📊',
    label: (w) => (w?.demandModel === 4 ? 'Real-world demand · global · frequency sells seats'
      : w?.demandModel === 3 ? 'Real-world demand · global' : 'Real-world demand'),
    rgb: '240,180,80',
    blurb: 'Passenger demand checked against real traffic. In the US and Australia, short hops lose travellers to the car and small airports lose some locals to a big airport nearby. Global worlds also calibrate Europe, the UK, Brazil, Mexico, India, Japan and every international route touching the US or Australia: holiday islands draw their real crowds, each country flies its real amount, and about 1,000 airports follow their real seasons. Worlds tagged "frequency sells seats" also reward timetables: more departures win more travellers, even on a route you fly alone, and a protected market or a strong hub lets you price a little above the going fare.',
  },
  {
    key: 'marketdev',
    on: (w) => w.marketDev === true,
    icon: '📈',
    label: () => 'Growing markets',
    rgb: '86,190,140',
    blurb: 'Markets grow with the service they get. A city pair nobody flies starts at 70% of its size; every airline\'s flights on it build it toward full size over about a year (twice daily at the going fare), and up to 30% more with heavy service or low fares. When the flights leave, the market fades over months, and whoever moves in next inherits what is left.',
  },
  {
    key: 'loyaltypools',
    on: (w) => w.loyaltyPools === true,
    icon: '🎟️',
    label: () => 'City loyalty',
    rgb: '188,140,255',
    blurb: 'Frequent flyers live in cities, and every airline flying there competes for them. A program is worth joining for what the airline is \u2014 generosity, lounges members can use, free bags, premium cabins, an alliance, the places it flies, travel partners and being on time. Members only decide which airline people fly; they never add travellers to a market. Elites requalify every December against the service you kept up, and leave unreliable airlines first. Cutting generosity is a devaluation.',
  },
  {
    key: 'hubbanks',
    on: (w) => w.hubBanks === true,
    icon: '🕓',
    label: () => 'Hub banks',
    rgb: '90,170,230',
    blurb: 'Your timetable matters. Connections at your hubs only work when the flights meet: each hub runs on banks — waves of arrivals, then departures — and the automatic schedule aims every flight at them. Set a hub to more or fewer banks, or to Rolling, in Operations → Schedule, and drag flights to fine-tune.',
  },
  {
    key: 'peakhours',
    on: (w) => w.peakHours === true,
    icon: '🕒',
    label: () => 'Peak hours',
    rgb: '230,180,70',
    blurb: 'When your flights leave and land matters. Business travellers want the morning and evening peaks, leisure travellers like the middle of the day, and nobody wants a 2am departure. Big airports charge more to land at the peaks and less at night. Every route is measured against the automatic timetable, so leaving it alone costs nothing; timing it well wins a few percent. Hold an aircraft at a route\u2019s far end in Operations \u2192 Schedule (parking is charged at big airports).',
  },
  {
    key: 'catering',
    on: (w) => w.customCatering === true,
    icon: '🍽️',
    label: () => 'Custom catering',
    rgb: '230,170,90',
    blurb: 'Build your own service instead of picking one of five fixed levels. For each cabin choose what is served, at Basic, Standard or Premium quality, and whether each item is free or sold at a price you set. Better food and lower prices cost more and lift quality; thinner menus and higher prices earn more and cost quality.',
  },
  {
    key: 'hubs',
    on: (w) => !!w.rivalItineraries,
    icon: '⇄',
    label: () => 'Rival connections',
    rgb: '163,113,247',
    blurb: 'Every airline sells one-stop itineraries over its hubs, not just you. A rival hubbed at Frankfurt competes for New York–Amsterdam traffic against your own connections.',
  },
  {
    key: 'gates',
    on: (w) => !!w.gateScarcity,
    icon: '⛩',
    label: () => 'Gate scarcity',
    rgb: '245,166,35',
    blurb: 'Airports have 25–500 gates, capped at 60% per airline. Full airports auction gates once a year by sealed bid, and unused gates are forfeited after 24 weeks.',
  },
];

// World rule presets for the create form (docs/game-audit-2026-11-06.md F5).
// Each is a named, tested combination of the rule switches; "Standard" is the
// form's own defaults, so picking nothing changes nothing.
export const WORLD_RULE_PRESETS = {
  standard: {
    label: 'Standard (recommended)',
    blurb: 'The current ruleset: restricted leasing, production lines, partners, loyalty pools, hub banks and real-world demand with frequency and pricing rules.',
    nwr: true, crew: false, lines: true, partners: true, demand: true, marketDev: true, loyalty: true, hubBanks: true, peakHours: true, catering: true, scarcity: false,
    capital: 10_000_000, demandMult: 1,
  },
  hardcore: {
    label: 'Hardcore',
    blurb: 'Standard, plus finite gates with auctions and a crew pipeline you must hire and train — and less starting capital.',
    nwr: true, crew: true, lines: true, partners: true, demand: true, marketDev: true, loyalty: true, hubBanks: true, peakHours: true, catering: true, scarcity: true,
    capital: 6_000_000, demandMult: 1,
  },
  sandbox: {
    label: 'Sandbox',
    blurb: 'Lease anything, no production queues or gate limits, more capital and demand — for learning and experimenting.',
    nwr: false, crew: false, lines: false, partners: true, demand: true, marketDev: false, loyalty: true, hubBanks: true, peakHours: true, catering: true, scarcity: false,
    capital: 50_000_000, demandMult: 1.5,
  },
  classic: {
    label: 'Classic',
    blurb: 'The original game: classic demand and none of the newer systems.',
    nwr: false, crew: false, lines: false, partners: false, demand: false, marketDev: false, loyalty: false, hubBanks: false, peakHours: false, catering: false, scarcity: false,
    capital: 10_000_000, demandMult: 1,
  },
};

const featuresOf = (w) => WORLD_FEATURES.filter((f) => f.on(w));

function FeatureTag({ feature, world }) {
  return (
    <span className="wtag" style={{ '--wtag': feature.rgb }} title={feature.blurb}>
      <span aria-hidden="true">{feature.icon}</span>{feature.label(world)}
    </span>
  );
}

// The legend. Collapsed by default — the tags are meant to be scannable, and
// the prose is there for the first time you meet one.
function FeatureLegend({ worlds }) {
  const shown = WORLD_FEATURES.filter((f) => worlds.some((w) => f.on(w)));
  if (shown.length === 0) return null;
  return (
    <details className="wlegend">
      <summary>What the world tags mean</summary>
      <dl>
        {shown.map((f) => (
          <Fragment key={f.key}>
            <dt><FeatureTag feature={f} world={worlds.find((w) => f.on(w))} /></dt>
            <dd className="muted small">{f.blurb}</dd>
          </Fragment>
        ))}
      </dl>
    </details>
  );
}

// "1 week / 1 hr" is the tick rate, not a sense of speed. What a player wants to
// know before committing months to a world is how fast a game YEAR goes past.
const paceHuman = (weeksPerDay) => {
  if (!(weeksPerDay > 0)) return null;
  const days = 52 / weeksPerDay;          // real days per game year
  if (days < 0.75) return `about ${Math.round(1 / days)} game years a day`;
  if (days < 1.4) return 'about a game year a day';
  if (days < 10.5) return `a game year every ${Math.round(days)} days`;
  return `a game year every ${Math.round(days / 7)} weeks`;
};

// Where the world's clock has got to, in words rather than "Y8/100".
const whenLabel = (w) => {
  if (w.status === 'LOBBY') {
    const sub = w.scheduledStartAt
      ? `Starts ${fmtStartTime(w.scheduledStartAt)}`
      : 'The clock starts on the first join';
    return { head: 'Not started', sub, line: sub };
  }
  const yr = w.progress?.year ?? 1;
  const total = w.progress?.totalYears ?? '—';
  return w.startYear != null
    ? { head: String(w.startYear + yr - 1), sub: `Year ${yr} of ${total}`, line: `${w.startYear + yr - 1} · year ${yr} of ${total}` }
    : { head: `Year ${yr}`, sub: `of ${total}`, line: `Year ${yr} of ${total}` };
};

function Meter({ pct, tone }) {
  return (
    <div className={`meter${tone ? ` meter-${tone}` : ''}`}>
      <div style={{ width: `${Math.max(2, Math.min(100, pct))}%` }} />
    </div>
  );
}

// ── One open world ───────────────────────────────────────────────────────────
export function WorldCard({ world: w }) {
  const open = () => goTo(`/w/${w.id}`);
  const when = whenLabel(w);
  const seatPct = w.maxPlayers ? (w.playerCount / w.maxPlayers) * 100 : 0;
  const seatTone = seatPct >= 95 ? 'hot' : seatPct >= 75 ? 'warm' : null;
  const tags = featuresOf(w);
  const pct = w.progress?.percent ?? 0;
  // Joining a world in its last years means starting from nothing against
  // fifty-year-old incumbents. Worth saying out loud before someone commits.
  const late = w.status !== 'LOBBY' && pct >= 80;

  return (
    <article className="wcard">
      <div className="wcard-top">
        <h3 className="wcard-name">
          <a href={`#/w/${w.id}`}>{w.name}</a>
        </h3>
        <StageChip stage={w.stage ?? 'beta'} />
      </div>
      {w.event && (
        <div className="small" style={{ color: '#ffc83d', fontWeight: 600, margin: '2px 0 6px' }}>
          🏆 {w.event.name ?? w.name}
          {w.event.endAt ? <span className="muted" style={{ fontWeight: 400 }}> · ends {fmtStartTime(w.event.endAt)}</span> : null}
          {w.visibility === 'PRIVATE' ? <span className="muted" style={{ fontWeight: 400 }}> · join code needed</span> : null}
        </div>
      )}

      <div className="wtags">
        {tags.length > 0
          ? tags.map((f) => <FeatureTag key={f.key} feature={f} world={w} />)
          : <span className="wtag wtag-plain">Standard rules</span>}
      </div>

      <div className="wcard-clock">
        <span className="wcard-year">{when.head}</span>
        <span className="muted small">{when.sub}</span>
        {w.status !== 'LOBBY' && <span className="wcard-pct muted small">{pct}%</span>}
      </div>
      {w.status !== 'LOBBY' && <Meter pct={pct} tone={late ? 'warm' : null} />}

      <dl className="wcard-facts">
        <dt>Seats</dt>
        <dd>
          <span className={seatTone === 'hot' ? 'wcard-hot' : undefined}>
            {w.playerCount} of {w.maxPlayers} taken{w.aiAirlineCount > 0 ? ` · plus ${w.aiAirlineCount} AI` : ''}
          </span>
          <Meter pct={seatPct} tone={seatTone} />
        </dd>
        <dt>Pace</dt>
        <dd className="wcard-pace">
          {paceHuman(w.weeksPerDay) ?? w.paceLabel}
          <span className="muted small">{w.paceLabel}</span>
        </dd>
      </dl>

      <div className="wcard-foot">
        {w.status === 'LOBBY'
          ? <span className="wcard-flag">Not started — join now</span>
          : late
            ? <span className="wcard-note">⚠ Final years</span>
            : <span />}
        <button className="btn primary small" onClick={open}>
          {w.status === 'LOBBY' ? 'Join world →' : 'View / join →'}
        </button>
      </div>
    </article>
  );
}

// ── One of your airlines ─────────────────────────────────────────────────────
// ♥ tag on a supporter world (created by a player for their group).
export function SupporterWorldTag({ lapsed = false }) {
  return (
    <span className="wtag" style={{ '--wtag': lapsed ? '245,166,35' : '255,94,145' }}
      title={lapsed
        ? 'Your ♥ SUPPORTER badge is no longer active — renew it on Ko-fi to get back into this world'
        : 'Supporter world: created by a player for their own group. Password to join, and the ♥ SUPPORTER badge to stay in.'}>
      <span aria-hidden="true">{lapsed ? '⚠' : '♥'}</span>{lapsed ? 'badge lapsed' : 'private'}
    </span>
  );
}

// A supporter world you own but have not founded an airline in yet.
export function OwnedWorldCard({ world: w }) {
  const when = whenLabel(w);
  return (
    <a className="wcard wcard-air" href={`#/w/${w.id}`}>
      <div className="wcard-top">
        <h3 className="wcard-name">{w.name}</h3>
        <SupporterWorldTag />
      </div>
      <p className="wcard-air-id muted small">Your world · no airline yet</p>
      <p className="wcard-cash">
        {w.playerCount ?? 0}<span className="muted small"> / {w.maxPlayers} players</span>
      </p>
      <div className="wcard-clock"><span className="muted small">{when.line}</span></div>
      {w.joinCode ? <p className="muted small">Password: <code className="join-code">{w.joinCode}</code></p> : null}
      <span className="wcard-resume">Found your airline →</span>
    </a>
  );
}

// The world's name leads, not the airline's: four airlines called "Austro" in
// four worlds are told apart by where they fly, and the old chip buried that in
// muted grey after an em-dash.
// ── Inactivity clock (inactive takeover, server lib/takeoverService.mjs) ──────
// Opening the GAME (not this lobby, not the world page) is what counts as
// activity; the server stamps it at most hourly, so the clock is honest to
// within an hour. From IDLE_WARN_DAYS it turns red and says how long is left.
export const IDLE_TAKEOVER_DAYS = 20;
export const IDLE_WARN_DAYS = 15;
const HOUR_MS = 3_600_000;

/** Pure: { days, hours, warn, daysLeft } since lastActiveAt, or null. */
export function idleClock(lastActiveAt, now = Date.now()) {
  if (!lastActiveAt) return null;
  const ms = Math.max(0, new Date(now).getTime() - new Date(lastActiveAt).getTime());
  if (!Number.isFinite(ms)) return null;
  const totalHours = Math.floor(ms / HOUR_MS);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return {
    days, hours,
    warn: days >= IDLE_WARN_DAYS,
    daysLeft: Math.max(0, IDLE_TAKEOVER_DAYS - days),
    claimable: days >= IDLE_TAKEOVER_DAYS,
  };
}

function IdleClock({ lastActiveAt, now: fixedNow }) {
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    if (fixedNow != null) return undefined;
    const id = setInterval(() => setTick(Date.now()), 60_000);
    return () => clearInterval(id);
  }, [fixedNow]);
  const c = idleClock(lastActiveAt, fixedNow ?? tick);
  if (!c) return null;
  const label = `${c.days}d ${c.hours}h`;
  return (
    <div className={`wcard-idle${c.warn ? ' warn' : ''}`} data-idle-warn={c.warn ? 'true' : 'false'}>
      <span className="small">⏱ Last opened {label} ago</span>
      {c.warn && (
        <span className="small wcard-idle-note">
          {c.claimable
            ? 'Inactive for 20+ days: a new player can take this airline over. Open the game to keep it.'
            : `Inactivity for 20 days can lead to a management takeover. Open the game within ${c.daysLeft} day${c.daysLeft === 1 ? '' : 's'} to keep it.`}
        </span>
      )}
    </div>
  );
}

export function AirlineCard({ airline: a, lapsed = false, now }) {
  const w = a.world;
  const when = w ? whenLabel(w) : null;
  const broke = a.cash != null && a.cash < 0;
  const dead = a.status && a.status !== 'ACTIVE';

  return (
    <a className={`wcard wcard-air${broke ? ' wcard-broke' : ''}`} href={`#/w/${a.worldId}`}>
      <div className="wcard-top">
        <h3 className="wcard-name">{w?.name ?? 'Your airline'}</h3>
        {w?.supporterWorld ? <SupporterWorldTag lapsed={lapsed} /> : null}
        {w && <StageChip stage={w.stage ?? 'beta'} />}
      </div>
      <p className="wcard-air-id muted small">
        {a.name} · hub {a.hub}
        {dead ? <> · <StatusChip status={a.status} /></> : null}
      </p>
      <p className={`wcard-cash${broke ? ' neg' : ''}`}>
        {fmtMoney(a.cash)}
        <span className="muted small"> cash</span>
      </p>
      {when && (
        <>
          <div className="wcard-clock">
            <span className="muted small">{when.line}</span>
            {w.status !== 'LOBBY' && <span className="wcard-pct muted small">{w.progress?.percent ?? 0}%</span>}
          </div>
          {w.status !== 'LOBBY' && <Meter pct={w.progress?.percent ?? 0} />}
        </>
      )}
      {!dead && w && ['LOBBY', 'RUNNING'].includes(w.status) && (
        <IdleClock lastActiveAt={a.lastActiveAt} now={now} />
      )}
      <span className="wcard-resume">Resume →</span>
    </a>
  );
}

function WorldsScreen({ token, me }) {
  const [worlds, setWorlds] = useState(null);
  // Live event worlds — private, but listed so players can find them (the
  // join code is still needed to get in).
  const [events, setEvents] = useState([]);
  const [error, setError] = useState(null);
  // Concluded seasons — the hall of fame. Fetched once (they don't change),
  // each stamped with its champion by the server.
  const [concluded, setConcluded] = useState(null);

  const load = useCallback(() => {
    api('/worlds').then((d) => { setWorlds(d.worlds); setEvents(d.events ?? []); }).catch(setError);
  }, []);
  useEffect(() => { load(); }, [load]);
  useVisibleInterval(load, 15000);
  useEffect(() => {
    api('/worlds?status=ENDED').then((d) => setConcluded(d.worlds)).catch(() => {});
  }, []);

  const myWorldIds = useMemo(
    () => new Set((me?.airlines ?? []).map((a) => a.worldId)),
    [me],
  );

  // Worlds you already fly are the section above, with better information in
  // them (your cash, your hub) — listing them again as "join" options was the
  // old table's worst habit. What's left is sorted by how good a place it is to
  // start: not-yet-running first, then youngest, because joining a world in its
  // final years means competing against fifty-year-old incumbents.
  const joinable = useMemo(() => {
    if (!worlds) return null;
    const rank = (w) => (w.status === 'LOBBY' ? -1 : (w.progress?.percent ?? 0));
    return worlds
      .filter((w) => !myWorldIds.has(w.id))
      .sort((a, b) => rank(a) - rank(b)
        || (b.maxPlayers - b.playerCount) - (a.maxPlayers - a.playerCount));
  }, [worlds, myWorldIds]);

  const airlines = me?.airlines ?? [];
  // Supporter worlds this account created but has not founded an airline in
  // yet (navigated away from the join form). Without this they would have no
  // way back to their own world — or its password.
  const ownedOnly = me?.ownedWorlds ?? [];
  const isSupporter = me?.account?.isSupporter === true;
  const canCreate = token && (me?.account?.isAdmin || isSupporter);

  return (
    <>
      {(airlines.length > 0 || ownedOnly.length > 0) && (
        <section>
          <div className="list-head">
            <h2>Your airlines</h2>
            <span className="muted small">{airlines.length} in play — pick up where you left off</span>
          </div>
          <div className="lobby-grid">
            {airlines.map((a) => (
              <AirlineCard key={a.id} airline={a}
                lapsed={a.world?.supporterWorld === true && !isSupporter && !me?.account?.isAdmin} />
            ))}
            {ownedOnly.map((w) => <OwnedWorldCard key={w.id} world={w} />)}
          </div>
        </section>
      )}

      {events.length > 0 && (
        <section>
          <div className="list-head">
            <h2>🏆 Events</h2>
          </div>
          <p className="muted small section-note">
            Competitions run by the Headwinds team, with trophies for the winners. Joining needs the
            event's join code — it's posted in the Discord.
          </p>
          <div className="lobby-grid">
            {events.map((w) => <WorldCard key={w.id} world={w} />)}
          </div>
        </section>
      )}

      <section>
        <div className="list-head">
          <h2>{airlines.length > 0 ? 'Start another airline' : 'Open worlds'}</h2>
          {/* Admins create operator worlds; ♥ SUPPORTERS create private worlds for
              their group. The server is the real gate (POST /worlds → 403). */}
          {canCreate && <CreateWorld token={token} me={me} />}
        </div>
        <p className="muted small section-note">
          Every world is a separate game with its own rules, its own clock and its own rivals. Join as
          many as you like — each airline keeps flying while you're away.
        </p>
        <ErrorNote error={error} />
        {!joinable ? <p className="muted">Loading worlds…</p> : joinable.length === 0 ? (
          <p className="muted">
            {airlines.length > 0
              ? "You're already in every open world. New ones spin up regularly — check back."
              : me?.account?.isAdmin
                ? 'No public worlds yet, create one, or wait for the spawner.'
                : 'No open worlds right now, a fresh one spins up shortly, check back in a minute.'}
          </p>
        ) : (
          <>
            <div className="lobby-grid">
              {joinable.map((w) => <WorldCard key={w.id} world={w} />)}
            </div>
            <FeatureLegend worlds={joinable} />
          </>
        )}
      </section>

      {concluded?.length > 0 && (
        <section>
          <div className="list-head" style={{ marginTop: 28 }}>
            <h2>Hall of fame</h2>
          </div>
          <p className="muted small section-note">
            Seasons that have run their course, and the airline left standing. Click through for the full honours roll.
          </p>
          <ul className="hof">
            {concluded.map((w) => (
              <li key={w.id}>
                <span className="hof-cup" aria-hidden="true">🏆</span>
                <span className="hof-body">
                  <span className="hof-title">
                    <a href={`#/w/${w.id}`}>{w.name}</a>
                    <StageChip stage={w.stage ?? 'beta'} />
                  </span>
                  <span className="hof-sub muted small">
                    {w.champion ? <>Won by <strong>{w.champion}</strong></> : 'No champion recorded'}
                    {w.progress?.totalYears ? ` · ${w.progress.totalYears} years` : ''}
                  </span>
                </span>
                <button className="btn small" onClick={() => goTo(`/w/${w.id}`)}>Results</button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {token && me?.account?.isAdmin && <AdminWorldsManager token={token} />}
    </>
  );
}

// ── Rival detail (public profile, expanded from the standings table) ─────────

const MOVE_LABELS = {
  ADD_ROUTE: (p) => `Opened route ${p.origin ?? '?'} → ${p.destination ?? '?'}`,
  CLOSE_ROUTE: (p) => `Closed route ${p.origin ?? '?'} → ${p.destination ?? '?'}`,
  ADD_CARGO_ROUTE: (p) => `Opened cargo route ${p.origin ?? '?'} → ${p.destination ?? '?'}`,
  CLOSE_CARGO_ROUTE: (p) => `Closed cargo route ${p.origin ?? '?'} → ${p.destination ?? '?'}`,
  // Fleet moves (orders, buys, disposals, cancellations) are worded by
  // describeFleetMove — shared with the in-game profile and the news feeds.
  ADD_GATE: (p) => `Added a gate at ${p.airportCode ?? '?'}`,
  UPGRADE_HUB: (p) => `Upgraded hub ${p.airportCode ?? ''}`.trim(),
  DESIGNATE_HUB: (p) => `Designated ${p.airportCode ?? 'a'} hub`,
  DESIGNATE_FOCUS_CITY: (p) => `Designated ${p.airportCode ?? 'a'} focus city`,
  BUILD_LOUNGE: (p) => `Started a lounge at ${p.code ?? p.airportCode ?? '?'}`,
  CLOSE_LOUNGE: (p) => `Closed the lounge at ${p.code ?? p.airportCode ?? '?'}`,
  BUILD_GROUND_STATION: (p) => `Started a ground handling station at ${p.code ?? p.airportCode ?? '?'}`,
  UPGRADE_GROUND_STATION: (p) => `Upgrading the ground station at ${p.code ?? p.airportCode ?? '?'}`,
  CLOSE_GROUND_STATION: (p) => `Closed the ground station at ${p.code ?? p.airportCode ?? '?'}`,
  SIGN_CATERING_CONTRACT: (p) => `Signed a ${p.years ?? '?'}-year catering contract`,
  BREAK_CATERING_CONTRACT: () => 'Broke a catering contract early',
  SIGN_TRAVEL_PARTNER: (p) => `Signed a travel partnership${travelPartnerNameOf(p.partnerId) ? ` with ${travelPartnerNameOf(p.partnerId)}` : ''}`,
  RENEW_TRAVEL_PARTNER: (p) => `Renewed${travelPartnerNameOf(p.partnerId) ? ` ${travelPartnerNameOf(p.partnerId)}` : ' a travel partnership'}`,
  BREAK_TRAVEL_PARTNER: (p) => `Ended${travelPartnerNameOf(p.partnerId) ? ` its partnership with ${travelPartnerNameOf(p.partnerId)}` : ' a travel partnership'} early`,
  SET_LOUNGE_POLICY: () => 'Changed lounge access',
  INSTALL_WIFI: (p) => {
    const n = p.aircraftIds?.length ?? 1;
    return n > 1 ? `Fitted Wi-Fi to ${n} aircraft` : 'Fitted Wi-Fi to an aircraft';
  },
  JOIN_ALLIANCE: (p) => `Joined the ${p.allianceId ?? ''} alliance`.replace('  ', ' '),
  LEAVE_ALLIANCE: () => 'Left their alliance',
};

function RivalDetail({ worldId, airlineId, airlineName, token, canReport }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [reporting, setReporting] = useState(false);

  useEffect(() => {
    let alive = true;
    api(`/worlds/${worldId}/rivals/${airlineId}`)
      .then((d) => alive && setData(d))
      .catch((e) => alive && setError(e));
    return () => { alive = false; };
  }, [worldId, airlineId]);

  if (error) return <div className="rival-detail"><ErrorNote error={error} /></div>;
  if (!data) return <div className="rival-detail"><p className="muted small">Loading rival intel…</p></div>;

  const acName = (typeId) => AIRCRAFT_TYPES.find((t) => t.id === typeId)?.name ?? typeId ?? 'aircraft';
  const ranks = data.rankHistory ?? [];
  const trend = ranks.length >= 2 ? ranks[0].rank - ranks[ranks.length - 1].rank : 0;

  const lastMove = fmtAgo(data.lastMoveAt);

  return (
    <div className="rival-detail">
      {(data.badges?.length > 0) && (
        <div className="row wrap" style={{ gap: 6, marginBottom: 6 }}>
          {data.badges.map((b) => (
            <span key={b.id} className="alliance-tag" title={b.description}>
              <span aria-hidden="true">{b.icon}</span> {b.label}
            </span>
          ))}
        </div>
      )}
      <div className="row wrap">
        {data.hubs.length > 0 && <span className="small">Hubs: <strong>{data.hubs.join(', ')}</strong></span>}
        {data.alliance && <span className="small">Alliance: <strong>{data.alliance}</strong></span>}
        {lastMove && (
          <span className="small">
            Last active: <strong className={lastMove.idle ? 'neg' : ''}>{lastMove.label}</strong>
          </span>
        )}
        {ranks.length >= 2 && (
          <span className="small">
            Rank trend: <strong className={trend > 0 ? 'pos' : trend < 0 ? 'neg' : ''}>
              {trend > 0 ? `▲ up ${trend}` : trend < 0 ? `▼ down ${-trend}` : '— steady'}
            </strong> <span className="muted">(last {ranks.length} wks)</span>
          </span>
        )}
        {canReport && (
          <button
            className="btn small" style={{ marginLeft: 'auto' }}
            onClick={() => setReporting(true)}
            title="Report this player to the admins"
          >⚠ Report</button>
        )}
      </div>
      {reporting && (
        <ReportDialog
          worldId={worldId} token={token} airlineId={airlineId}
          airlineName={airlineName} onClose={() => setReporting(false)}
        />
      )}

      <h5>Route network ({data.routeNetwork.length})</h5>
      {data.routeNetwork.length === 0 ? <p className="muted small">No routes open yet.</p> : (
        <div className="grid">
          {data.routeNetwork.map((r, i) => (
            <span key={i}>
              {r.origin} → {r.destination}
              <span className="muted"> · {r.weeklyFrequency}×/wk{r.economyFare ? ` · $${r.economyFare}` : ''}</span>
            </span>
          ))}
        </div>
      )}

      <h5>Fleet</h5>
      {Object.keys(data.fleetByType).length === 0 ? <p className="muted small">No aircraft yet.</p> : (
        <div className="grid">
          {Object.entries(data.fleetByType).map(([typeId, n]) => (
            <span key={typeId}>{n}× {acName(typeId)}</span>
          ))}
        </div>
      )}

      {data.recentMoves.length > 0 && (
        <>
          <h5>Recent moves</h5>
          {data.recentMoves.map((m, i) => (
            <div className="rival-move" key={i}>
              <span className="wk">W{m.week}</span>
              {describeFleetMove(m, acName) ?? (MOVE_LABELS[m.type] ?? (() => m.type))(m.payload ?? {}, acName)}
            </div>
          ))}
        </>
      )}
    </div>
  );
}

// ── World detail / lobby ──────────────────────────────────────────────────────

function WorldScreen({ worldId, token, me, refreshMe }) {
  const confirm = useConfirm();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [openRival, setOpenRival] = useState(null); // airlineId of expanded row
  const [pwDraft, setPwDraft] = useState(null);     // owner's new-password draft (null = closed)
  // Live player list sort (rankings rework) — remembered per browser.
  const [standingsSort, setStandingsSort] = useState(loadStandingsSort);
  const sortBy = (key) => setStandingsSort((cur) => {
    const next = nextSort(cur, key);
    saveStandingsSort(next);
    return next;
  });

  const load = useCallback(() => {
    api(`/worlds/${worldId}`, { token }).then((d) => { setData(d); setError(null); }).catch(setError);
  }, [worldId, token]);
  useEffect(() => { load(); }, [load]);
  // 15s is plenty for a lobby leaderboard — this endpoint reads every airline
  // row, so the poll rate is a direct multiplier on database egress. Paused
  // entirely while the tab is hidden.
  useVisibleInterval(load, 15000);

  // How many airlines are already based at each hub — so the join form can warn
  // a newcomer they're about to set up head-to-head at an occupied hub. Built
  // from the standings the screen already fetched; no extra request. MUST stay
  // above the early returns below: a hook after a conditional return renders a
  // different hook count once data arrives, and React tears the whole app down
  // (the 2026-08-24 black-screen outage — every world screen crashed).
  const hubCounts = useMemo(() => {
    const m = {};
    for (const a of data?.standings ?? []) if (a.hub) m[a.hub] = (m[a.hub] ?? 0) + 1;
    return m;
  }, [data]);

  if (error) return <div className="card"><ErrorNote error={error} /><a href="#/">← All worlds</a></div>;
  if (!data) return <p className="muted">Loading world…</p>;

  const { world, standings } = data;
  // Three distinct states, and conflating any two of them was the old bug: an
  // ABANDONED airline was filtered out of `mine`, which flipped `canJoin` true
  // and showed a join form that could only ever 409 — Airline is unique on
  // (worldId, accountId) and joinWorld's duplicate check is status-blind. A
  // BANKRUPT one was worse: it stayed in `mine`, so the only button offered
  // walked the player back into the overlay they were trying to escape.
  const myAirline = (me?.airlines ?? []).find((a) => a.worldId === world.id);
  const mine = myAirline && myAirline.status === 'ACTIVE' ? myAirline : null;
  const dead = myAirline && myAirline.status !== 'ACTIVE' ? myAirline : null;
  const restartsLeft = dead?.restartsLeft ?? 0;
  const canRestart = Boolean(token && dead && restartsLeft > 0
    && ['LOBBY', 'RUNNING'].includes(world.status));
  // Capacity is not re-checked for a restart: the row already exists and already
  // counts toward playerCount, so re-founding takes no new seat.
  const canJoin = token && !myAirline && ['LOBBY', 'RUNNING'].includes(world.status)
    && (world.playerCount ?? standings.length) < world.maxPlayers;
  // Supporter worlds (created by a player for their group): the badge is the
  // ticket. `supporterLapsed` comes from the server for a MEMBER whose badge has
  // gone — the card, no standings, no play. A non-member without the badge sees
  // why they can't join instead of a form that would only ever 403.
  const isAdminViewer = me?.account?.isAdmin === true;
  const hasBadge = me?.account?.isSupporter === true || isAdminViewer;
  const lapsed = data.supporterLapsed === true;
  const needsBadgeToJoin = canJoin && world.supporterWorld && !hasBadge;
  const isOwner = Boolean(me?.account?.id) && world.ownerAccountId === me.account.id;

  const changePassword = async (ev) => {
    ev.preventDefault();
    try {
      await api(`/worlds/${world.id}/password`, { method: 'POST', token, body: { password: pwDraft.trim() } });
      setPwDraft(null); refreshMe(); load();
    } catch (e) { setError(e); }
  };

  const leave = async () => {
    if (!(await confirm({ title: `Abandon ${mine.name} in ${world.name}?`, body: "This can't be undone.", danger: true, confirmLabel: 'Abandon airline' }))) return;
    try {
      await api(`/worlds/${world.id}/leave`, { method: 'POST', token });
      refreshMe(); load();
    } catch (e) { setError(e); }
  };

  const archive = async () => {
    if (!(await confirm({ title: `Archive "${world.name}"?`, body: "It'll be hidden from the lobby and stop ticking. You can unarchive it later.", confirmLabel: 'Archive world' }))) return;
    try { await api(`/worlds/${world.id}/archive`, { method: 'POST', token }); load(); } catch (e) { setError(e); }
  };
  const unarchive = async () => {
    try { await api(`/worlds/${world.id}/unarchive`, { method: 'POST', token }); load(); } catch (e) { setError(e); }
  };
  const del = async () => {
    const n = world.playerCount ?? standings.length;
    const body = n > 0
      ? `This removes the world and all ${n} player airline(s), standings and messages. This cannot be undone.`
      : `This cannot be undone.`;
    if (!(await confirm({ title: `Permanently delete "${world.name}"?`, body, danger: true, confirmLabel: 'Delete world' }))) return;
    try { await api(`/worlds/${world.id}`, { method: 'DELETE', token }); refreshMe(); goTo('/'); } catch (e) { setError(e); }
  };

  return (
    <>
      <a href="#/" className="muted">← All worlds</a>
      <div className="card world-head">
        <div>
          <h2>
            {world.name} <StatusChip status={world.status} />
            <StageChip stage={world.stage ?? 'beta'} size="md" />
            {world.supporterWorld && (
              <span title={isOwner ? 'Your supporter world — you chose the password and who gets it' : 'Supporter world: created by a player for their own group. Password to join, and the ♥ SUPPORTER badge to stay in.'}
                style={{ marginLeft: 8, fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 4, background: 'rgba(255,94,145,0.15)', color: '#ff5e91', border: '1px solid rgba(255,94,145,0.4)', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>
                ♥ {isOwner ? 'YOUR PRIVATE WORLD' : 'PRIVATE WORLD'}
              </span>
            )}
            {world.event && (
              <span title="Event world: an admin-run competition — trophies are awarded from the final ranking"
                style={{ marginLeft: 8, fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 4, background: 'rgba(255,200,61,0.15)', color: '#ffc83d', border: '1px solid rgba(255,200,61,0.45)', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>
                🏆 EVENT · {world.event.name ?? world.name}
              </span>
            )}
            {world.startYear != null && (
              <span title={`Era world: the calendar started in ${world.startYear} and moves through real time — aircraft appear when they entered service, and demand, fares and fuel loosely reflect history`}
                style={{ marginLeft: 8, fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 4, background: 'rgba(169,139,255,0.15)', color: '#a98bff', border: '1px solid rgba(169,139,255,0.4)', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>
                🕰 ERA · {world.startYear}
              </span>
            )}
            {world.newWorldRestrictions && (
              <span title="New world restrictions: lessors carry single-deck previous-generation aircraft only, and your lease order book is capped at 25% of the fleet you operate (minimum 5)"
                style={{ marginLeft: 8, fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 4, background: 'rgba(56,211,159,0.15)', color: '#38d39f', border: '1px solid rgba(56,211,159,0.4)', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>
                🔒 NEW WORLD RESTRICTIONS
              </span>
            )}
            {world.rivalItineraries && (
              <span title="Rival connections: every airline in this world sells one-stop itineraries over its hubs, in the same demand model that books your passengers"
                style={{ marginLeft: 8, fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 4, background: 'rgba(163,113,247,0.15)', color: '#a371f7', border: '1px solid rgba(163,113,247,0.35)' }}>
                ⇄ RIVAL CONNECTIONS
              </span>
            )}
            {world.gateScarcity && (
              <span title="Gate scarcity: finite airport gates, ownership caps, yearly auctions, use-it-or-lose-it, and a player gate market"
                style={{ marginLeft: 8, fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 4, background: 'rgba(245,166,35,0.15)', color: '#f5a623', border: '1px solid rgba(245,166,35,0.4)', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>
                ⛩ GATE SCARCITY
              </span>
            )}
          </h2>
          <p className="muted">
            {world.paceLabel} ·{' '}
            {world.status === 'LOBBY'
              ? (world.scheduledStartAt
                  ? `${world.startYear != null ? world.startYear : 'Year 1'}, starts ${fmtStartTime(world.scheduledStartAt)}`
                  : `${world.startYear != null ? world.startYear : 'Year 1'}, the clock starts when the first player joins`)
              : (world.startYear != null
                  ? `${world.startYear + world.progress.year - 1} · year ${world.progress.year} of ${world.progress.totalYears}`
                  : `Year ${world.progress.year} of ${world.progress.totalYears}`)} ·
            {' '}{world.playerCount ?? standings.length}/{world.maxPlayers} players{world.aiAirlineCount > 0 ? ` + ${world.aiAirlineCount} AI airlines` : ''}
            {world.seedCapital != null && <> · start with {fmtMoney(world.seedCapital)}</>}
            {world.event?.endAt && world.status !== 'ENDED' && <> · ends {fmtStartTime(world.event.endAt)}</>}
            {world.joinCode ? <> · {world.supporterWorld ? 'password' : 'join code'}: <code className="join-code">{world.joinCode}</code></> : null}
            {world.joinCode && (isOwner || isAdminViewer) && pwDraft == null
              ? <> · <button className="btn small" type="button" onClick={() => setPwDraft(world.joinCode ?? '')}>Change {world.supporterWorld ? 'password' : 'code'}</button></>
              : null}
          </p>
          {world.event && world.status !== 'ENDED' && world.status !== 'ARCHIVED' && (
            <p className="muted small" style={{ marginTop: 0 }}>
              🏆 Event world — trophies are awarded from the final ranking when it ends.
            </p>
          )}
          {['LOBBY', 'RUNNING'].includes(world.status) && (world.visibility !== 'PRIVATE' || myAirline || isOwner || isAdminViewer) && (
            <div className="row" style={{ marginBottom: 8 }}><InviteButton world={world} /></div>
          )}
          {pwDraft != null && (
            <form className="row wrap" onSubmit={changePassword}>
              <input required minLength={4} maxLength={32} autoFocus className="hub-input"
                placeholder="New password" value={pwDraft} onChange={(e) => setPwDraft(e.target.value)} />
              <button className="btn primary small" type="submit">Save</button>
              <button className="btn small" type="button" onClick={() => setPwDraft(null)}>Cancel</button>
              <span className="muted small">4–32 characters, not case-sensitive. Anyone already in stays in.</span>
            </form>
          )}
          {world.status !== 'LOBBY' && (
            <div className="progress"><div style={{ width: `${world.progress.percent}%` }} /></div>
          )}
        </div>
        {lapsed && (
          <div className="mine" style={{ borderLeft: '3px solid #f5a623', paddingLeft: 12 }}>
            <p><strong>⚠ Your ♥ SUPPORTER badge is no longer active.</strong></p>
            <p className="muted small">
              This is a supporter world, and the badge is what keeps you in it. Your airline
              {mine ? <> <strong>{mine.name}</strong></> : null} keeps flying on autopilot, exactly as if you
              were away — nothing is lost. Renew your monthly tip on Ko-fi and you're back in as soon as
              the badge is on (it's granted by hand, usually within a day — put your username in the Ko-fi message).
            </p>
            <div className="row">
              <a className="btn primary small" href={KOFI_URL} target="_blank" rel="noreferrer">♥ Renew on Ko-fi</a>
            </div>
          </div>
        )}
        {mine && !lapsed && (
          <div className="mine">
            <p>Flying as <strong>{mine.name}</strong> ({mine.hub}) — {fmtMoney(mine.cash)}</p>
            {world.status === 'LOBBY' && world.scheduledStartAt && (
              <p className="muted small">
                The world starts {fmtStartTime(world.scheduledStartAt)}. Open routes, lease aircraft and set
                fares now — nothing flies until the first week ticks.
              </p>
            )}
            {['LOBBY', 'RUNNING'].includes(world.status) && (
              <p className="muted small">
                Open the game at least once every 20 days. An airline nobody opens for 20 days or more
                is free for a new player to take over, and you'd lose it.
              </p>
            )}
            <div className="row">
              <button className="btn primary" onClick={() => goTo(`/w/${world.id}/play`)}>▶ Open the game</button>
              <button className="btn danger small" onClick={leave}>Abandon airline</button>
            </div>
          </div>
        )}
        {me?.account?.isAdmin && (
          <div className="mine">
            <p className="muted">Admin controls</p>
            <div className="row">
              {world.status === 'ARCHIVED'
                ? <button className="btn small" onClick={unarchive}>Unarchive</button>
                : <button className="btn small" onClick={archive}>Archive</button>}
              <button className="btn danger small" onClick={del}>Delete world</button>
            </div>
          </div>
        )}
      </div>

      <EventRulesCard world={world} token={token} isAdmin={isAdminViewer} onSaved={load} />

      {needsBadgeToJoin && (
        <div className="card">
          <p><strong>♥ This is a supporter world.</strong></p>
          <p className="muted small">
            It was created by a player for their own group, and everyone in it carries the
            ♥ SUPPORTER badge — the monthly tip that helps pay for the servers. Get the badge and
            come back with the password to join.
          </p>
          <a className="btn small" href={KOFI_URL} target="_blank" rel="noreferrer">♥ Support on Ko-fi</a>
        </div>
      )}
      {canJoin && !needsBadgeToJoin && (
        <div className="card">
          {world.supporterWorld && isOwner && (
            <p className="muted small">
              Your world is ready. Found your own airline below, then send friends the link to this page
              and the password <code className="join-code">{world.joinCode}</code> — they'll need the
              ♥ SUPPORTER badge too.
            </p>
          )}
          <JoinForm
            world={world} token={token} hubCounts={hubCounts}
            needsCode={world.visibility === 'PRIVATE' && !world.joinCode}
            onJoined={() => { refreshMe(); load(); }}
          />
        </div>
      )}
      {token && !myAirline && world.status === 'RUNNING' && !needsBadgeToJoin
        && !(world.supporterWorld && !hasBadge) && (
        <TakeoverPanel
          world={world} token={token}
          needsCode={world.visibility === 'PRIVATE' && !world.joinCode}
          onTakenOver={() => { refreshMe(); load(); }}
        />
      )}
      {dead && (
        <div className="card">
          <p className="muted">
            <strong>{dead.name}</strong> {dead.status === 'BANKRUPT' ? 'went under' : 'was abandoned'} in this world.
            {' '}
            {restartsLeft > 0
              ? `You have ${restartsLeft} ${restartsLeft === 1 ? 'restart' : 'restarts'} left here.`
              : 'You have used every restart available here.'}
          </p>
          {canRestart ? (
            <JoinForm
              world={world} token={token} mode="restart" hubCounts={hubCounts}
              onJoined={() => { refreshMe(); load(); }}
            />
          ) : (
            <p className="muted small">
              The world carries on without you — watch the standings below, or join another world.
            </p>
          )}
        </div>
      )}
      {!token && <div className="card"><p className="muted">Sign in above to join this world.</p></div>}

      {isAdminViewer && world.event && world.status === 'ENDED' && (
        <EventRankingPanel world={world} standings={standings} token={token} fallen={data.fallen ?? 0} allianceStandings={data.allianceStandings ?? null} />
      )}

      {world.status === 'ENDED' && (
        <SeasonResults
          worldId={world.id} token={token}
          myAirlineId={mine?.id ?? dead?.id ?? null}
          preloaded={data}
          me={me}
        />
      )}

      {isAdminViewer && world.event && world.status !== 'ENDED' && (
        <EventRankingPanel world={world} standings={standings} token={token} fallen={data.fallen ?? 0} allianceStandings={data.allianceStandings ?? null} />
      )}

      <StandingsTable
        world={world}
        standings={standings}
        ranking={data.ranking ?? null}
        fallen={data.fallen ?? 0}
        mineId={mine?.id ?? null}
        sort={standingsSort}
        onSort={sortBy}
        openRivalId={openRival}
        onToggleRival={(id) => setOpenRival(openRival === id ? null : id)}
        idleOf={(a) => (a.status === 'ACTIVE' && mine?.id !== a.id ? fmtAgo(a.lastMoveAt) : null)}
        renderDetail={(a) => (
          <RivalDetail
            worldId={world.id} airlineId={a.id} airlineName={a.name}
            token={token} canReport={!!(token && mine && mine.id !== a.id)}
          />
        )}
      />
    </>
  );
}

// ── Moderation panel (admins only) ────────────────────────────────────────────

const CATEGORY_LABEL = Object.fromEntries(REPORT_CATEGORIES.map((c) => [c.value, c.label]));

const fmtWhen = (t) => {
  if (!t) return '';
  const d = new Date(t);
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' })
    + ' ' + d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
};

function ModerationScreen({ token, me }) {
  const confirm = useConfirm();
  const [tab, setTab] = useState('OPEN'); // 'OPEN' | 'ALL' | 'BANS' | 'OGS' (badges)
  const [reports, setReports] = useState(null);
  const [bans, setBans] = useState(null);
  const [ogs, setOgs] = useState(null);
  const [supporters, setSupporters] = useState(null);
  const [ogQuery, setOgQuery] = useState('');
  const [ogResults, setOgResults] = useState(null); // account search results
  const [ogNote, setOgNote] = useState(null); // last grant/revoke confirmation
  const [error, setError] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [banTarget, setBanTarget] = useState(null); // { accountId, who } — BanDialog open
  const [banError, setBanError] = useState(null);

  const isAdmin = me?.account?.isAdmin;

  const load = useCallback(() => {
    if (!token || !isAdmin) return;
    setError(null);
    if (tab === 'BANS') {
      api('/admin/bans', { token }).then((d) => setBans(d.bans)).catch(setError);
    } else if (tab === 'TROPHIES') {
      // TrophyBank loads its own data.
    } else if (tab === 'OGS') {
      api('/admin/ogs', { token }).then((d) => setOgs(d.ogs)).catch(setError);
      api('/admin/supporters', { token }).then((d) => setSupporters(d.supporters)).catch(setError);
    } else {
      api(`/admin/reports?status=${tab}`, { token })
        .then((d) => setReports(d.reports)).catch(setError);
    }
  }, [token, isAdmin, tab]);
  useEffect(() => { load(); }, [load]);

  if (!token) return <div className="card"><p className="muted">Sign in to view the admin panel.</p><a href="#/">← All worlds</a></div>;
  if (!isAdmin) return <div className="card"><p className="error">This area is for game admins only.</p><a href="#/">← All worlds</a></div>;

  // Ban opens BanDialog (length + reason); submitBan posts it. durationDays
  // omitted = permanent (abandons their airlines); set = temporary suspension.
  const ban = (accountId, who) => { setBanError(null); setBanTarget({ accountId, who }); };

  const submitBan = async ({ reason, durationDays }) => {
    const { accountId, who } = banTarget;
    setBusyId(accountId); setBanError(null); setError(null);
    try {
      const res = await api(`/admin/accounts/${accountId}/ban`, {
        method: 'POST', token, body: { reason, ...(durationDays ? { durationDays } : {}) },
      });
      setOgResults((rs) => rs?.map((r) => (r.id === accountId
        ? { ...r, bannedAt: new Date().toISOString(), bannedUntil: res.bannedUntil ?? null, banReason: reason || null }
        : r)) ?? rs);
      setBanTarget(null);
      await confirm.alert(res.bannedUntil
        ? { title: `Suspended ${who}`, body: `Locked out until ${fmtBanUntil(res.bannedUntil)}. Their airlines keep flying. Closed ${res.reportsActioned} open report(s).` }
        : { title: `Banned ${who}`, body: `Abandoned ${res.airlinesAbandoned} airline(s) and closed ${res.reportsActioned} open report(s).` });
      load();
    } catch (e) { setBanError(e); }
    setBusyId(null);
  };

  const clearLogo = async (accountId, who) => {
    if (!(await confirm({
      title: `Clear ${who}'s uploaded logo?`,
      body: 'Removes the uploaded logo from all their airlines. Their preset mark shows instead, and they can upload a new one.',
      danger: true, confirmLabel: 'Clear logo',
    }))) return;
    setBusyId(accountId); setError(null); setOgNote(null);
    try {
      const res = await api(`/admin/accounts/${accountId}/clear-logo`, { method: 'POST', token });
      setOgNote(res.cleared ? `Cleared the uploaded logo on ${res.cleared} airline(s) for ${who}` : `${who} has no uploaded logo`);
    } catch (e) { setError(e); }
    setBusyId(null);
  };

  const dismiss = async (reportId) => {
    if (!(await confirm({ title: 'Dismiss this report?', body: 'Marks it as not actionable.', confirmLabel: 'Dismiss report' }))) return;
    setBusyId(reportId); setError(null);
    try {
      await api(`/admin/reports/${reportId}/dismiss`, { method: 'POST', token, body: {} });
      load();
    } catch (e) { setError(e); }
    setBusyId(null);
  };

  const unban = async (accountId, who) => {
    if (!(await confirm({ title: `Unban ${who}?`, body: "They'll be able to sign in and join worlds again. Airlines abandoned by a permanent ban stay abandoned; a suspended player's airlines are still there.", confirmLabel: 'Unban' }))) return;
    setBusyId(accountId); setError(null);
    try {
      await api(`/admin/accounts/${accountId}/unban`, { method: 'POST', token });
      setOgResults((rs) => rs?.map((r) => (r.id === accountId ? { ...r, bannedAt: null, bannedUntil: null, banReason: null } : r)) ?? rs);
      load();
    } catch (e) { setError(e); }
    setBusyId(null);
  };

  // Find the player's account — by display name (Discord players usually match
  // their Discord name), airline name, or email. Every account has an email
  // behind it (even Discord sign-ins), but the admin shouldn't need to know it.
  const searchAccounts = async (ev) => {
    ev?.preventDefault();
    const q = ogQuery.trim();
    if (q.length < 2) return;
    setError(null); setOgNote(null); setOgResults(null);
    try {
      const d = await api(`/admin/accounts/search?q=${encodeURIComponent(q)}`, { token });
      setOgResults(d.accounts);
    } catch (e) { setError(e); }
  };

  // Grant or revoke the OG veteran badge for a specific account.
  const setOg = async (account, og) => {
    if (!og && !(await confirm({ title: `Remove the OG badge from ${account.displayName}?`, danger: true, confirmLabel: 'Remove badge' }))) return;
    setBusyId(account.id); setError(null); setOgNote(null);
    try {
      const res = await api('/admin/og', { method: 'POST', token, body: { accountId: account.id, og } });
      setOgNote(`${og ? 'Granted' : 'Removed'} OG for ${res.account.displayName} (${res.account.email})`);
      setOgResults((rs) => rs?.map((r) => (r.id === account.id ? { ...r, isOG: og } : r)) ?? rs);
      load();
    } catch (e) { setError(e); }
    setBusyId(null);
  };

  // Grant or revoke the Ko-fi supporter badge. Same shape as setOg above —
  // cosmetic, account-wide, reversible. A revoke is confirmed because someone
  // paid for this one and taking it back is a thing you want to mean to do.
  const setSupporter = async (account, supporter) => {
    if (!supporter && !(await confirm({
      title: `Remove the supporter badge from ${account.displayName}?`,
      body: 'They chipped in on Ko-fi for this. Only do it if the donation was refunded or charged back.',
      danger: true, confirmLabel: 'Remove badge',
    }))) return;
    setBusyId(account.id); setError(null); setOgNote(null);
    try {
      const res = await api('/admin/supporter', { method: 'POST', token, body: { accountId: account.id, supporter } });
      setOgNote(`${supporter ? 'Granted' : 'Removed'} supporter for ${res.account.displayName} (${res.account.email})`);
      setOgResults((rs) => rs?.map((r) => (r.id === account.id ? { ...r, isSupporter: supporter } : r)) ?? rs);
      load();
    } catch (e) { setError(e); }
    setBusyId(null);
  };

  return (
    <>
      <a href="#/" className="muted">← All worlds</a>
      <div className="list-head">
        <h2>Moderation</h2>
        <div className="row">
          <button className={`btn small ${tab === 'OPEN' ? 'primary' : ''}`} onClick={() => setTab('OPEN')}>Open reports</button>
          <button className={`btn small ${tab === 'ALL' ? 'primary' : ''}`} onClick={() => setTab('ALL')}>All reports</button>
          <button className={`btn small ${tab === 'BANS' ? 'primary' : ''}`} onClick={() => setTab('BANS')}>Banned players</button>
          <button className={`btn small ${tab === 'OGS' ? 'primary' : ''}`} onClick={() => setTab('OGS')}>Players &amp; badges</button>
          <button className={`btn small ${tab === 'TROPHIES' ? 'primary' : ''}`} onClick={() => setTab('TROPHIES')}>🏆 Trophies</button>
        </div>
      </div>
      <ErrorNote error={error} />

      {tab === 'TROPHIES' ? (
        <TrophyBank token={token} />
      ) : tab === 'OPEN' || tab === 'ALL' ? (
        reports == null ? <p className="muted">Loading reports…</p> :
        reports.length === 0 ? <p className="muted">{tab === 'OPEN' ? 'No open reports, all clear.' : 'No reports yet.'}</p> : (
          <div className="mod-list">
            {reports.map((r) => (
              <div key={r.id} className={`card mod-report ${r.status !== 'OPEN' ? 'resolved' : ''}`}>
                <div className="mod-report-head">
                  <span className="mod-cat">{CATEGORY_LABEL[r.category] ?? r.category}</span>
                  <StatusChip status={r.status} />
                  {r.reported.openReportCount > 1 && (
                    <span className="chip chip-warn" title="Multiple open reports about this player">
                      {r.reported.openReportCount} open reports
                    </span>
                  )}
                  <span className="muted small" style={{ marginLeft: 'auto' }}>{fmtWhen(r.createdAt)}</span>
                </div>

                <p className="mod-line">
                  <strong>{r.reported.airline?.name ?? r.reported.displayName}</strong>
                  <span className="muted"> ({r.reported.email})</span>
                  {banLabel(r.reported) && <span className="chip chip-banned"> {banLabel(r.reported)}</span>}
                  {' '}reported by <strong>{r.reporter.airline?.name ?? r.reporter.displayName}</strong>
                  <span className="muted">{r.world ? ` in ${r.world.name ?? 'a world'}` : ' via account messages'}</span>
                </p>

                {r.details && <p className="mod-details">“{r.details}”</p>}

                {r.status !== 'OPEN' && (
                  <p className="muted small">
                    {r.status === 'ACTIONED' ? 'Actioned' : 'Dismissed'}
                    {r.resolvedByEmail ? ` by ${r.resolvedByEmail}` : ''}
                    {r.resolvedAt ? ` · ${fmtWhen(r.resolvedAt)}` : ''}
                    {r.resolutionNote ? ` · ${r.resolutionNote}` : ''}
                  </p>
                )}

                {r.status === 'OPEN' && (
                  <div className="row">
                    {banLabel(r.reported) ? (
                      <span className="muted small">This account is already {banLabel(r.reported)}.</span>
                    ) : (
                      <button className="btn danger small" disabled={busyId === r.reported.accountId}
                        onClick={() => ban(r.reported.accountId, r.reported.airline?.name ?? r.reported.displayName)}>
                        Ban this player
                      </button>
                    )}
                    <button className="btn small" disabled={busyId === r.id} onClick={() => dismiss(r.id)}>Dismiss</button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )
      ) : tab === 'BANS' ? (
        bans == null ? <p className="muted">Loading…</p> :
        bans.length === 0 ? <p className="muted">No banned players.</p> : (
          <table className="worlds">
            <thead><tr><th>Player</th><th>Email</th><th>Reason</th><th>Banned</th><th>Until</th><th /></tr></thead>
            <tbody>
              {bans.map((b) => (
                <tr key={b.id}>
                  <td>{b.displayName}</td>
                  <td className="muted">{b.email}</td>
                  <td>{b.banReason || <span className="muted">—</span>}</td>
                  <td className="muted small">{fmtWhen(b.bannedAt)}{b.bannedByEmail ? ` · by ${b.bannedByEmail}` : ''}</td>
                  <td className="small">{b.bannedUntil ? fmtBanUntil(b.bannedUntil) : <span className="muted">Permanent</span>}</td>
                  <td>
                    <button className="btn small" disabled={busyId === b.id} onClick={() => unban(b.id, b.displayName)}>Unban</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )
      ) : (
        <>
          <div className="card">
            <h3>Find a player</h3>
            <p className="muted small">
              Search by Discord/display name, airline name, or email (a domain such as
              <code> spambot.com.au</code> matches every account on it), then ban, unban, or
              grant a badge. A ban signs the player out of every world and abandons their
              airlines. To stop new sign-ups from a whole domain, add it to
              <code> BANNED_EMAIL_DOMAINS</code> on the server.
            </p>
            <p className="muted small">
              Two account-level badges. Both are purely cosmetic, and both are worn on every
              airline the account flies, in every world. <OgBadge /> is for players who have
              been flying since the original Tailwinds. <SupporterBadge /> is for players who
              have chipped in on Ko-fi toward the servers — Ko-fi emails you each donation, you
              find the player here. Search by Discord/display name, airline name, or email:
              every account has an email behind it (Discord sign-ins too), but you do not need
              to know it. Airline names containing bracketed look-alikes of either tag are
              rejected at join and at rename, so neither can be faked in plain text.
            </p>
            <form className="row" onSubmit={searchAccounts}>
              <input
                required minLength={2} placeholder="Discord name, airline, or email…"
                value={ogQuery} onChange={(e) => setOgQuery(e.target.value)}
              />
              <button className="btn primary" type="submit" disabled={ogQuery.trim().length < 2}>
                Search
              </button>
            </form>
            <AccountSearchResults
              accounts={ogResults} busyId={busyId}
              onSetOg={setOg} onSetSupporter={setSupporter} onBan={ban} onUnban={unban} onClearLogo={clearLogo}
            />
            {ogNote && <p className="muted small">✓ {ogNote}</p>}
          </div>

          <div className="list-head"><h3>OG veterans</h3></div>
          {ogs == null ? <p className="muted">Loading…</p> :
            ogs.length === 0 ? <p className="muted">No OG badges granted yet.</p> : (
            <table className="worlds">
              <thead><tr><th>Player</th><th>Email</th><th /></tr></thead>
              <tbody>
                {ogs.map((o) => (
                  <tr key={o.id}>
                    <td>{o.displayName} <OgBadge /></td>
                    <td className="muted">{o.email}</td>
                    <td>
                      <button className="btn danger small" disabled={busyId === o.id}
                        onClick={() => setOg(o, false)}>Remove</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <div className="list-head"><h3>Ko-fi supporters</h3></div>
          {supporters == null ? <p className="muted">Loading…</p> :
            supporters.length === 0 ? <p className="muted">No supporter badges granted yet.</p> : (
            <table className="worlds">
              <thead><tr><th>Player</th><th>Email</th><th /></tr></thead>
              <tbody>
                {supporters.map((sp) => (
                  <tr key={sp.id}>
                    <td>{sp.displayName} <SupporterBadge /></td>
                    <td className="muted">{sp.email}</td>
                    <td>
                      <button className="btn danger small" disabled={busyId === sp.id}
                        onClick={() => setSupporter(sp, false)}>Remove</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
      {banTarget && (
        <BanDialog who={banTarget.who} busy={busyId === banTarget.accountId} error={banError}
          onSubmit={submitBan} onClose={() => setBanTarget(null)} />
      )}
    </>
  );
}

// ── Report a player (standalone entry — deep-linked as #/report) ──────────────
// The static Rules page links here with "⚑ Report a player". Reporting is world-
// and target-scoped, so this walks a signed-in player through it: pick one of the
// worlds you're in, then pick who to report — funnelling into the very same
// POST /worlds/:id/report the in-game Report buttons use (ReportDialog).
function ReportScreen({ token, me }) {
  const active = (me?.airlines ?? []).filter((a) => a.status !== 'ABANDONED');
  const [worldId, setWorldId] = useState(active.length === 1 ? active[0].worldId : '');
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [target, setTarget] = useState(null); // { id, name } being reported

  // `me` (and thus `active`) loads async, so the useState initializer above runs
  // while active=[]. Once it resolves to exactly one world, auto-select it —
  // otherwise single-world players get no world <select> (it only renders for
  // active.length > 1) and the player list, gated on `worldId`, never appears.
  useEffect(() => {
    if (!worldId && active.length === 1) setWorldId(active[0].worldId);
  }, [active.length, active[0]?.worldId]);

  useEffect(() => {
    if (!worldId || !token) { setData(null); return; }
    let alive = true;
    setData(null); setError(null);
    api(`/worlds/${worldId}`, { token })
      .then((d) => alive && setData(d))
      .catch((e) => alive && setError(e));
    return () => { alive = false; };
  }, [worldId, token]);

  if (!token) {
    return (
      <div className="card">
        <h2>Report a player</h2>
        <p className="muted">Sign in above to report a player.</p>
        <a href="#/" className="muted">← All worlds</a>
      </div>
    );
  }
  if (active.length === 0) {
    return (
      <div className="card">
        <h2>Report a player</h2>
        <p className="muted">You can report players in the worlds you're competing in, you're not in any yet.</p>
        <a className="btn" href="#/">Browse worlds</a>
      </div>
    );
  }

  const myAirlineId = active.find((a) => a.worldId === worldId)?.id;
  const others = (data?.standings ?? [])
    .filter((a) => a.id !== myAirlineId && a.status !== 'ABANDONED');
  const worldName = active.find((a) => a.worldId === worldId)?.world?.name
    ?? data?.world?.name ?? 'your world';

  return (
    <>
      <a href="#/" className="muted">← All worlds</a>
      <div className="card">
        <h2>Report a player</h2>
        <p className="muted">
          Flag someone breaking the <a href="/rules.html">fair-play rules</a>. Pick the
          world and the player — it goes straight to the admins for review.
        </p>
        {active.length > 1 && (
          <label>World
            <select value={worldId} onChange={(e) => { setWorldId(e.target.value); setTarget(null); }}>
              <option value="">Select a world…</option>
              {active.map((a) => (
                <option key={a.worldId} value={a.worldId}>{a.world?.name ?? a.worldId}</option>
              ))}
            </select>
          </label>
        )}
        <ErrorNote error={error} />
      </div>

      {worldId && (
        <>
          <h3>Players in {worldName}</h3>
          {!data ? <p className="muted">Loading players…</p> :
            others.length === 0 ? <p className="muted">No other players to report in this world yet.</p> : (
            <table className="worlds">
              <thead><tr><th>Airline</th><th>Hub</th><th /></tr></thead>
              <tbody>
                {others.map((a) => (
                  <tr key={a.id}>
                    <td>
                      {a.name}{a.dev ? <DevBadge /> : null}{a.og ? <OgBadge /> : null}{a.sup ? <SupporterBadge /> : null}
                      {a.alliance ? <span className="alliance-tag" title={`Alliance: ${a.alliance}`}>🤝 {a.alliance}</span> : null}
                    </td>
                    <td>{a.hub}</td>
                    <td>
                      <button className="btn danger small" onClick={() => setTarget({ id: a.id, name: a.name })}>
                        ⚑ Report
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}

      {target && (
        <ReportDialog
          worldId={worldId} token={token} airlineId={target.id} airlineName={target.name}
          onClose={() => setTarget(null)}
        />
      )}
    </>
  );
}

// ── App shell ─────────────────────────────────────────────────────────────────

export default function App() {
  const { session, ready, token } = useSession();
  const route = useRoute();
  const [me, setMe] = useState(null);

  const refreshMe = useCallback(() => {
    if (!token) { setMe(null); return; }
    api('/me', { token }).then(setMe).catch(() => setMe(null));
  }, [token]);
  useEffect(() => { refreshMe(); }, [refreshMe]);

  // A profile's "✉ Message" button routes to the inbox widget through this
  // one-shot request (consumed by the widget once it opens the thread).
  const [messageTo, setMessageTo] = useState(null);

  const signOut = () => supabase?.auth.signOut();

  // Back from sign-in on the world list with an invite parked? Go to that world.
  useEffect(() => {
    const target = resumeAfterSignIn({ signedIn: Boolean(session), screen: route.screen, storage: safeLocalStorage() });
    if (target) goTo(target);
  }, [session]); // eslint-disable-line react-hooks/exhaustive-deps -- once per session change, not per navigation

  // The game owns the whole viewport — no lobby shell around it.
  if (route.screen === 'play') {
    if (!ready) return null;
    if (!session) return <div className="shell"><SignIn /></div>;
    return (
      <Suspense fallback={<div className="shell"><p className="muted">Loading the game…</p></div>}>
        {/* key by world: hopping between airlines/worlds (or back/forward nav) must
            remount the game, not reuse the instance. Without this the previous
            airline's state and refs linger, and the week-gated state guards drop the
            new airline's (lower-week) state — so you'd order your first aircraft and
            nothing happens until a full page refresh. */}
        <GamePlayScreen key={route.worldId} worldId={route.worldId} token={token} me={me} />
      </Suspense>
    );
  }

  return (
    <div className="shell">
      <header>
        <a href="#/" className="brand">
          <img src="/headwinds-wordmark.svg" alt="Headwinds" className="brand-mark" />
          <span className="muted"> · multiplayer</span>
        </a>
        {session ? (
          <div className="row">
            <AccountInboxWidget
              token={token}
              requestThread={messageTo}
              onConsumeRequest={() => setMessageTo(null)}
            />
            {me?.account?.isAdmin && <a href="#/admin" className="btn small">🛡 Admin</a>}
            <span className="muted">
              {me?.account?.username ?? me?.account?.displayName ?? session.user.email}
              {me?.account?.isAdmin ? <DevBadge /> : null}
              {me?.account?.isOG ? <OgBadge /> : null}
              {me?.account?.isSupporter ? <SupporterBadge /> : null}
            </span>
            <button className="btn small" onClick={signOut}>Sign out</button>
          </div>
        ) : null}
      </header>

      {!ready ? <p className="muted">Loading…</p> : (
        <>
          {!session && <SignIn />}
          {route.screen === 'worlds' && (
            <>
              {me && !me.account?.username && <UsernameCard me={me} token={token} refreshMe={refreshMe} />}
              <WorldsScreen token={token} me={me} />
              {me?.account?.username && <UsernameCard me={me} token={token} refreshMe={refreshMe} />}
              <CareerPanel career={me?.career} accountId={me?.account?.id} />
              {/* Supporters only — renders nothing for everyone else. */}
              <AiConnectorCard me={me} token={token} />
              {/* The ask lives HERE and at season end — never in the game loop. */}
              <SupportCard me={me} />
            </>
          )}
          {route.screen === 'world' && <WorldScreen worldId={route.worldId} token={token} me={me} refreshMe={refreshMe} />}
          {route.screen === 'player' && (
            <PlayerProfileScreen
              accountId={route.accountId} token={token}
              onMessage={me?.account?.id && me.account.id !== route.accountId
                ? (id) => setMessageTo(id) : null}
            />
          )}
          {route.screen === 'admin' && <ModerationScreen token={token} me={me} />}
          {route.screen === 'report' && <ReportScreen token={token} me={me} />}
        </>
      )}

      <footer className="muted small">
        <a href="/">Home</a> · <a href="/how-to-play.html">How to play</a> ·{' '}
        <a href="/strategy.html">Strategy</a> · <a href="/devlog.html">Devlog</a> ·{' '}
        <a href="/faq.html">FAQ</a> · <a href="/support.html">Support</a> —{' '}
        Headwinds is the multiplayer companion to{' '}
        <a href="https://www.tailwindsairlinegame.com" target="_blank" rel="noreferrer">Tailwinds</a>.
      </footer>
    </div>
  );
}
