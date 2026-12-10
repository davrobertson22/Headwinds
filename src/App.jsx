import { useState, useEffect, useRef, Fragment } from 'react';
import { lazyPage, preloadPagesWhenIdle } from './utils/lazyPage.jsx';
import { createPortal } from 'react-dom';
import { useGame } from './store/GameContext.jsx';
import { ToastProvider, useToast } from './components/ToastSystem.jsx';
import { ConfirmProvider } from './components/ConfirmModal.jsx';
import WeeklyDebrief from './components/WeeklyDebrief.jsx';
import AwayDigest from './components/AwayDigest.jsx';
import SaveLoadModal from './components/SaveLoadModal.jsx';
import { formatMoney, formatGameDate, weekToGameDate } from './utils/simulation.js';
import SetupScreen from './components/SetupScreen.jsx';
import Dashboard from './components/Dashboard.jsx';
const Fleet = lazyPage(() => import('./components/Fleet.jsx'), 'Fleet');
const Routes = lazyPage(() => import('./components/Routes.jsx'), 'Routes');
const Marketplace = lazyPage(() => import('./components/Marketplace.jsx'), 'Marketplace');
const Finance = lazyPage(() => import('./components/Finance.jsx'), 'Finance');
import { ArrowLeftIcon, BellIcon, DashboardIcon, RoutesIcon, FleetIcon, MarketIcon, FinanceIcon, CompetitionIcon, PlannerIcon, GateIcon, OperationsIcon, RepIcon, HubIcon, LoyaltyIcon, PartnerIcon, PlaneIcon, SaveIcon, FolderOpenIcon, AlertIcon, SkullIcon, TrophyIcon, TrendUpIcon, NewsIcon,
  WrenchIcon, SearchIcon, GlobeIcon, BulbIcon,
} from './components/Icons.jsx';
const HubManagement = lazyPage(() => import('./components/HubManagement.jsx'), 'HubManagement');
const Reputation = lazyPage(() => import('./components/Reputation.jsx'), 'Reputation');
const Competition = lazyPage(() => import('./components/Competition.jsx'), 'Competition');
const StockMarket = lazyPage(() => import('./components/StockMarket.jsx'), 'StockMarket');
const News = lazyPage(() => import('./components/News.jsx'), 'News');
const UsedMarket = lazyPage(() => import('./components/UsedMarket.jsx'), 'UsedMarket');
const RoutePlanner = lazyPage(() => import('./components/RoutePlanner.jsx'), 'RoutePlanner');
const RouteFinderScreen = lazyPage(() => import('./components/RouteFinderScreen.jsx'), 'RouteFinderScreen');
const Airports = lazyPage(() => import('./components/Airports.jsx'), 'Airports');
import RouteMap from './components/RouteMap.jsx';
const Operations = lazyPage(() => import('./components/Operations.jsx'), 'Operations');
const Maintenance = lazyPage(() => import('./components/Maintenance.jsx'), 'Maintenance');
const Ancillaries = lazyPage(() => import('./components/Ancillaries.jsx'), 'Ancillaries');
const Loyalty = lazyPage(() => import('./components/Loyalty.jsx'), 'Loyalty');
const Partnerships = lazyPage(() => import('./components/Partnerships.jsx'), 'Partnerships');
const Alliances = lazyPage(() => import('./components/Alliances.jsx'), 'Alliances');
const Wiki = lazyPage(() => import('./components/Wiki.jsx'), 'Wiki');
const Advisor = lazyPage(() => import('./components/Advisor.jsx'), 'Advisor');
import AirportSelect from './components/AirportSelect.jsx';
import AirlineLogo from './components/AirlineLogo.jsx';
import OnboardingTour, { TOUR_KEY } from './components/OnboardingTour.jsx';
import BrandingModal from './components/BrandingModal.jsx';
import { BRANDING_OPEN_EVENT } from './utils/openBranding.js';
import { openAlertSettings, tagWeeklyBatch } from './utils/alertPrefs.js';
import { toggleUnits } from './utils/units.js';
import { useUnits } from './hooks/useUnits.js';
import { useNavKeys, reachable, cyclePage, keyHint, classicKey, CLASSIC_KEY_SETTINGS } from './utils/navKeys.js';
import { usePageHistory, useBackKey, BACK_KEY_LABEL } from './utils/pageHistory.js';
import { gameAdBreak } from './utils/ads.js';
import useIsMobile from './hooks/useIsMobile.js';
import MapShell, { readLayout, writeLayout, MAP_TAB, MAP_PAGES, readInviteOpen, closeInvite, resolveMapPage } from './components/MapShell.jsx';
import useNavFavourites from './hooks/useNavFavourites.js';
import { toggleNavFavourite, NAV_FAVOURITES_LIMIT } from './utils/navFavourites.js';
import { backdropDismiss } from './utils/backdropDismiss.js';
import TapTips from './components/TapTips.jsx';

// Build stamp — injected by vite.config.js `define`. Guarded so non-Vite contexts
// (e.g. node test harnesses that don't import App) never trip over the globals.
const BUILD_ID = typeof __BUILD_ID__ !== 'undefined' ? __BUILD_ID__ : 'dev';
const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0';
const BUILD_TIME = typeof __BUILD_TIME__ !== 'undefined' ? __BUILD_TIME__ : '';

// Show a full-screen interstitial every Nth week advance (never on the first).
const AD_EVERY_N_WEEKS = 3;

// Tailwinds brand mark — the real logo artwork (transparent, mark only).
function TailwindsMark({ size = 22 }) {
  return (
    <img
      src="/tailwinds-mark-color.png"
      alt="Tailwinds"
      width={Math.round(size * 1.27)}
      height={size}
      style={{ flexShrink: 0, display: 'block', objectFit: 'contain' }}
    />
  );
}

// Maturity chip in the top bar. Both games are in open beta by default; a
// Headwinds world can be set to alpha (a testbed — says ALPHA) or live (a
// settled production world — shows NO chip at all) from the admin panel.
export function StageTag({ stage = 'beta' }) {
  if (stage === 'live') return null;
  const alpha = stage === 'alpha';
  return (
    <span
      className="topbar-stage"
      title={alpha
        ? "Alpha world — a testbed for features that aren't finished. Expect rough edges, balance changes and the odd reset."
        : 'Open beta — the game is playable and live, but still changing week to week.'}
      style={{
        fontSize: 9,
        fontWeight: 800,
        letterSpacing: 0.8,
        lineHeight: 1,
        padding: '3px 5px',
        borderRadius: 3,
        textTransform: 'uppercase',
        flexShrink: 0,
        background: alpha ? 'rgba(255,92,92,0.15)' : 'rgba(255,255,255,0.08)',
        color: alpha ? '#ff5c5c' : 'var(--text-dim)',
        border: `1px solid ${alpha ? 'rgba(255,92,92,0.4)' : 'rgba(255,255,255,0.18)'}`,
      }}
    >
      {alpha ? 'Alpha' : 'Beta'}
    </span>
  );
}

function MapIcon({ size = 15 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
      <polygon points="1 6 1 22 8 18 16 22 23 18 23 2 16 6 8 2 1 6" />
      <line x1="8" y1="2" x2="8" y2="18" />
      <line x1="16" y1="6" x2="16" y2="22" />
    </svg>
  );
}

function AllianceIcon({ size = 15 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
      <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" />
    </svg>
  );
}

function AncillaryIcon({ size = 15 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
      <rect x="3" y="7" width="18" height="13" rx="2" />
      <path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <line x1="12" y1="11" x2="12" y2="16" />
    </svg>
  );
}

function HelpIcon({ size = 15 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
      <circle cx="12" cy="12" r="10" />
      <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </svg>
  );
}

const TABS = [
  { id: 'dashboard',   label: 'Dashboard',     Icon: DashboardIcon   },
  { id: 'map',         label: 'Map',           Icon: MapIcon         },
  { id: 'finder',      label: 'Route Finder',  Icon: SearchIcon      },
  { id: 'planner',     label: 'Route Planner', Icon: PlannerIcon     },
  { id: 'routes',      label: 'Routes',        Icon: RoutesIcon      },
  { id: 'fleet',       label: 'Fleet',         Icon: FleetIcon       },
  { id: 'market',      label: 'Market',        Icon: MarketIcon      },
  { id: 'used',        label: 'Used Market',   Icon: PlaneIcon       },
  { id: 'airports',    label: 'Gates',         Icon: GateIcon          },
  { id: 'hubs',        label: 'Hubs',          Icon: HubIcon           },
  { id: 'advisor',     label: 'Advisor',      Icon: BulbIcon          },
  { id: 'operations',  label: 'Operations',   Icon: OperationsIcon    },
  { id: 'maintenance', label: 'Maintenance',  Icon: WrenchIcon       },
  { id: 'ancillaries', label: 'Ancillaries',  Icon: AncillaryIcon     },
  { id: 'reputation',  label: 'Brand',         Icon: RepIcon         },
  { id: 'loyalty',     label: 'Loyalty',       Icon: LoyaltyIcon     },
  { id: 'partners',    label: 'Partnerships',  Icon: PartnerIcon     },
  { id: 'alliances',   label: 'Alliances',    Icon: AllianceIcon    },
  { id: 'competition', label: 'Competition',  Icon: CompetitionIcon   },
  { id: 'stocks',      label: 'Stocks',       Icon: TrendUpIcon       },
  { id: 'finance',     label: 'Finance',       Icon: FinanceIcon     },
  { id: 'news',        label: 'News',          Icon: NewsIcon        },
  { id: 'wiki',        label: 'Help',          Icon: HelpIcon        },
];

// Look up a tab's label/Icon by id.
const TABS_BY_ID = Object.fromEntries(TABS.map(t => [t.id, t]));

// Grouped navigation: Dashboard, Finance and Help stay one click away; the rest
// fold into four dropdown groups so the bar fits without cutting anything off.
const NAV_GROUPS = [
  { id: 'dashboard' },
  { id: 'news' },   // multiplayer only — filtered out in solo (see navGroups)
  { label: 'Network',  Icon: MapIcon,        children: ['map', 'finder', 'planner', 'routes'] },
  { label: 'Fleet',    Icon: FleetIcon,      children: ['fleet', 'market', 'used'] },
  { label: 'Airports', Icon: GateIcon,       children: ['airports', 'hubs'] },
  { label: 'Company',  Icon: OperationsIcon, children: ['advisor', 'operations', 'maintenance', 'ancillaries', 'reputation', 'loyalty', 'partners', 'alliances', 'competition', 'stocks'] },
  { id: 'finance' },
  { id: 'wiki' },
];

// Pages that can be pinned to the shortcuts bar (utils/navFavourites.js): the
// ones behind a dropdown. Dashboard, News, Finance and Help are already one
// click away — a shortcut to them would save nothing.
const PINNABLE = new Set(NAV_GROUPS.flatMap(g => g.children ?? []));

// Scroll a section of the tab we just switched to into view and flash it, so a
// deep link from the news feed lands ON the thing it was talking about rather
// than at the top of the page. The tab hasn't painted yet when we're called,
// so retry across a few frames until the element exists.
function focusSection(id, tries = 0) {
  requestAnimationFrame(() => {
    const el = document.getElementById(id);
    if (!el) {
      if (tries < 12) focusSection(id, tries + 1);
      return;
    }
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    el.classList.add('focus-flash');
    setTimeout(() => el.classList.remove('focus-flash'), 1800);
  });
}


// ── Second chances (multiplayer) ─────────────────────────────────────────────
// Bankruptcy used to be the end of your season in a world. The overlay said
// "head back to the world lobby" — over a topbar the overlay itself covered, so
// even that was unreachable, and the lobby then showed a join form that could
// only ever 409 on the one-airline-per-account constraint.
//
// A restart wipes the company (fleet, network, cash, objectives, alliance seat,
// gates, and any stock rivals held in you) and re-founds you at the world's
// current week on starting capital, up to `restartsLeft` times.
//
// `remoteApi.restartsLeft` is null against a server that predates the feature —
// treated as "unavailable" so an older API degrades to the old copy rather than
// offering a button that 404s.
function RestartPanel({ remoteApi, defaultHub }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [hub, setHub] = useState(defaultHub || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const left = remoteApi?.restartsLeft ?? null;
  const canRestart = typeof remoteApi?.restartAirline === 'function' && left != null && left > 0;
  const lobby = remoteApi?.lobbyHref ?? null;

  const submit = async (e) => {
    e.preventDefault();
    if (busy || !name.trim() || !hub) return;
    setBusy(true); setError(null);
    try {
      await remoteApi.restartAirline(name.trim(), hub);
      // No state juggling here: restartAirline reloads the authoritative blob
      // with { full: true }, which re-renders this whole tree with phase
      // 'playing' and tears the overlay down.
    } catch (err) {
      setError(String(err?.message || err));
      setBusy(false);
    }
  };

  if (!canRestart) {
    return (
      <>
        <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: '0 0 16px' }}>
          {left === 0
            ? 'You have used every restart available in this world. It carries on without you — head back to the lobby to watch the standings or join another world.'
            : 'This world carries on without you. Head back to the world lobby to spectate the standings or join another world.'}
        </p>
        {lobby && <a className="btn" style={{ width: '100%', padding: 12 }} href={lobby}>← Back to the world lobby</a>}
      </>
    );
  }

  if (!open) {
    return (
      <>
        <button
          className="btn btn-primary"
          style={{ width: '100%', padding: 12 }}
          onClick={() => setOpen(true)}
        >
          Found a new airline ({left} {left === 1 ? 'restart' : 'restarts'} left)
        </button>
        {lobby && (
          <a className="muted" style={{ display: 'block', marginTop: 12, fontSize: 13 }} href={lobby}>
            ← Back to the world lobby
          </a>
        )}
      </>
    );
  }

  return (
    <form onSubmit={submit} style={{ textAlign: 'left' }}>
      <p style={{ fontSize: 12, color: 'var(--text-dim)', margin: '0 0 14px', lineHeight: 1.6 }}>
        You start again at the world&apos;s current week on starting capital. Your fleet,
        network, cash and board objectives are gone for good, and so is any alliance seat
        or gate you held. Rivals holding your stock are paid out at the delisting rate.
      </p>
      <label style={{ display: 'block', fontSize: 12, marginBottom: 4 }}>Airline name</label>
      <input
        className="form-input"
        style={{ width: '100%', marginBottom: 12 }}
        value={name}
        maxLength={40}
        required
        autoFocus
        placeholder="New airline name"
        onChange={(e) => setName(e.target.value)}
      />
      <label style={{ display: 'block', fontSize: 12, marginBottom: 4 }}>Home hub</label>
      <div style={{ marginBottom: 14 }}>
        {/* Every airport is eligible: a re-founded airline holds no gates yet,
            so the usual requireGate filter would leave the list empty. */}
        <AirportSelect
          value={hub}
          onChange={setHub}
          gates={{}}
          hubs={{}}
          requireGate={false}
          showGates={false}
          placeholder="Choose a hub…"
        />
      </div>
      {error && <p className="error" style={{ fontSize: 12, marginBottom: 10 }}>{error}</p>}
      <button
        className="btn btn-primary"
        style={{ width: '100%', padding: 12 }}
        type="submit"
        disabled={busy || !name.trim() || !hub}
      >
        {busy ? 'Founding…' : 'Start flying again'}
      </button>
      <button
        className="btn"
        style={{ width: '100%', padding: 10, marginTop: 8 }}
        type="button"
        disabled={busy}
        onClick={() => { setOpen(false); setError(null); }}
      >
        Cancel
      </button>
    </form>
  );
}


export default function App() {
  return (
    <ToastProvider>
      <ConfirmProvider>
        <AppInner />
        <TapTips />
      </ConfirmProvider>
    </ToastProvider>
  );
}

function AppInner() {
  // `remote` is set only by Headwinds' RemoteGameProvider (multiplayer): the
  // server owns time and persistence there, so solo-only chrome (Next Week,
  // Save/Load, New Game) is hidden. Always falsy in the solo game.
  // `remoteChrome` carries the multiplayer topbar extras (tick countdown,
  // lobby link, feed + messages) so the game renders ONE header.
  const { state, dispatch, remote, remoteChrome, remoteApi } = useGame();
  // Pages load on first open (utils/lazyPage.jsx); fetch the rest in the
  // background once the first screen is up, so a first click rarely waits.
  useEffect(() => { preloadPagesWhenIdle(); }, []);
  // Classic (top bar + tabs) or map-first (components/MapShell.jsx), per
  // browser. In map-first the 'map' tab means "no panel open".
  // Display units (metric / imperial). Re-keying the page below on a switch
  // redraws every figure on it through the units formatters.
  const units = useUnits();
  const [layout, setLayout] = useState(readLayout);
  // The map-first layout is opt-in: classic invites the player to try it until
  // they have, or have said no thanks.
  const [layoutInvite, setLayoutInvite] = useState(readInviteOpen);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const [activeTab, setActiveTab] = useState(() => (readLayout() === 'map' ? MAP_TAB : 'dashboard'));
  const [openGroup, setOpenGroup] = useState(null);
  const [menuPos, setMenuPos] = useState(null);
  const [showTour, setShowTour] = useState(false);
  const [saveLoadMode, setSaveLoadMode] = useState(null); // 'save' | 'load' | null
  const [showNewGameConfirm, setShowNewGameConfirm] = useState(false);
  const [showBranding, setShowBranding] = useState(false);
  const [brandingTab,  setBrandingTab]  = useState('identity');
  // "Edit livery" on the Fleet page (utils/openBranding.js) opens this modal
  // on the Livery tab without threading a callback through every screen.
  useEffect(() => {
    const open = (e) => { setBrandingTab(e.detail?.tab === 'livery' ? 'livery' : 'identity'); setShowBranding(true); };
    window.addEventListener(BRANDING_OPEN_EVENT, open);
    return () => window.removeEventListener(BRANDING_OPEN_EVENT, open);
  }, []);
  const isMobile = useIsMobile();
  const [showMobileMenu, setShowMobileMenu] = useState(false);
  // The shortcuts bar under the menus — pinned with the ☆ beside each page in a
  // dropdown (VodkaOnFire, Discord 2026-10-21; ported from Tailwinds). A pin for
  // a page that no longer exists is simply not drawn.
  const favourites = useNavFavourites().filter(id => PINNABLE.has(id));
  const favouritesFull = favourites.length >= NAV_FAVOURITES_LIMIT;
  const addToast = useToast();

  // Show tour automatically the first time a game starts
  useEffect(() => {
    if (state.phase === 'playing' && !localStorage.getItem(TOUR_KEY)) {
      setShowTour(true);
    }
  }, [state.phase]);

  // Fire pending toasts from the reducer.
  // A batch that arrives WITH a new game week came from the weekly tick: it is
  // tagged `alert` so the player's pop-up settings can hide it (ToastSystem /
  // utils/alertPrefs.js). A batch in the same week answers something the player
  // just did ("Not enough cash") and always shows. The first batch after the
  // screen mounts counts as weekly — it is what piled up while they were away.
  const toastWeekRef = useRef(null);
  const toastWeekKey = `${state.year}:${state.week}`;
  useEffect(() => {
    const prevWeekKey = toastWeekRef.current;
    toastWeekRef.current = toastWeekKey;
    if (!state.pendingToasts?.length) return;
    // Headwinds: the list is the server's and is left alone — the browser
    // remembers which pop-ups it has shown (remoteApi.unseenToasts). Emptying
    // it with CLEAR_TOASTS was a full server decision from every open tab the
    // moment a week landed. Solo drains its own queue as it always has.
    const keepsOwnRecord = typeof remoteApi?.unseenToasts === 'function';
    const toShow = keepsOwnRecord ? remoteApi.unseenToasts(state.pendingToasts) : state.pendingToasts;
    tagWeeklyBatch(prevWeekKey, toastWeekKey, toShow).forEach(t => addToast(t));
    if (!keepsOwnRecord) dispatch({ type: 'CLEAR_TOASTS' });
  }, [state.pendingToasts, toastWeekKey]);

  const WEEK_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
  const LS_KEY = 'airline_next_week_at';

  function loadNextWeekAt() {
    const saved = localStorage.getItem(LS_KEY);
    if (saved) {
      const ts = parseInt(saved, 10);
      if (ts > Date.now()) return ts;
    }
    return Date.now() + WEEK_INTERVAL_MS;
  }

  const nextWeekAt = useRef(loadNextWeekAt());
  const [timeUntilNextWeek, setTimeUntilNextWeek] = useState(() => Math.max(0, nextWeekAt.current - Date.now()));

  function resetTimer() {
    const ts = Date.now() + WEEK_INTERVAL_MS;
    nextWeekAt.current = ts;
    localStorage.setItem(LS_KEY, String(ts));
    setTimeUntilNextWeek(WEEK_INTERVAL_MS);
  }

  // Shared week-advance, used by both the manual button and the hourly timer so
  // the ad cadence is identical regardless of how the week advances. Kept in a
  // ref so the interval's closure always calls the latest version.
  const weeksSinceAd = useRef(0);
  const advanceWeek = useRef(() => {});
  advanceWeek.current = () => {
    if (remote) return; // multiplayer: the server owns time — never advance locally
    dispatch({ type: 'ADVANCE_WEEK' });
    // Classic jumps to the Dashboard; map-first leaves the player where they
    // are (the weekly debrief still opens over either).
    if (layoutRef.current !== 'map') setActiveTab('dashboard');
    resetTimer();

    weeksSinceAd.current += 1;
    if (weeksSinceAd.current >= AD_EVERY_N_WEEKS) {
      weeksSinceAd.current = 0;
      gameAdBreak('weekly_debrief');
    }
  };

  // Auto-advance every hour.
  // Multiplayer (Headwinds): time belongs to the SERVER world clock — the local
  // timer must never run (its ADVANCE_WEEK is swallowed, but it would still
  // yank the player to the Dashboard and fire ad breaks every hour).
  useEffect(() => {
    if (remote) return;
    if (state.phase !== 'playing') return;

    const tick = setInterval(() => {
      const remaining = nextWeekAt.current - Date.now();
      if (remaining <= 0) {
        advanceWeek.current();
      } else {
        setTimeUntilNextWeek(remaining);
      }
    }, 1000);

    return () => clearInterval(tick);
  }, [state.phase]);

  // Clear saved timer on reset/new game
  useEffect(() => {
    if (state.phase === 'setup') {
      localStorage.removeItem(LS_KEY);
    }
  }, [state.phase]);

  // Multiplayer chrome rendered by this shell (the 🌍 headlines ticker) sits
  // outside the tab system and has no handle on activeTab. It asks to navigate
  // by dispatching 'hw:navigate' — see apps/headwinds-web/src/Feed.jsx.
  //
  // THIS MUST STAY ABOVE the `state.phase === 'setup'` early return below, and
  // so must any hook added later. A hook placed after that return is only
  // called while the game is playing, so the first render after setup finishes
  // has one more hook than the render before it — React throws "Rendered more
  // hooks than during the previous render", unmounts the whole tree, and the
  // player gets a black screen. Only a NEW game crosses that boundary; loading
  // a save goes straight to 'playing' and the count never changes, which is why
  // this survived every test we had. tools/conditional-hooks-check.mjs now
  // fails the build if a hook drifts below a component's early return.
  //
  // It also sets the tab state directly rather than calling navigate(), which
  // is declared after the early return and would be in its temporal dead zone
  // during setup.
  useEffect(() => {
    const onNavigate = (e) => {
      // detail is either a tab id, or { tab, focus } to also scroll a named
      // section of that tab into view once it renders.
      const d = e?.detail;
      const id = typeof d === 'string' ? d : d?.tab;
      if (typeof id !== 'string' || !TABS_BY_ID[id]) return;
      // Map view: a classic tab id lands on its map page (MapShell).
      setActiveTab(layoutRef.current === 'map' ? resolveMapPage(id) : id);
      setOpenGroup(null);
      const focus = typeof d === 'object' && d ? d.focus : null;
      if (focus) focusSection(focus);
    };
    window.addEventListener('hw:navigate', onNavigate);
    return () => window.removeEventListener('hw:navigate', onNavigate);
  }, []);

  // Number keys for the classic nav bar (utils/navKeys.js). The handler is
  // filled in below, once the bar is known; the hook has to sit above the
  // early return. The map view's keys live in MapShell.
  const classicNavKeys = useRef(null);
  useNavKeys((d) => classicNavKeys.current?.(d) === true);

  // ← Back to the previous screen (utils/pageHistory.js): the button in the
  // classic nav bar and the map-view panel header, and the B key. Records every
  // page change; switching layout or leaving the game clears it. Above the
  // early return, like every hook here.
  const pageStillThere = (id) => {
    if (layout === 'map') {
      if (id === MAP_TAB) return true;
      const p = MAP_PAGES[id];
      return !!p && (!p.remoteOnly || remote) && (!p.when || p.when(state));
    }
    if (!TABS_BY_ID[id]) return false;
    if (id === 'news' && !remote) return false;
    if (id === 'partners' && state.partnershipsWorld !== true) return false;
    return true;
  };
  const pageHistory = usePageHistory(activeTab, setActiveTab, {
    resetKey: `${layout}|${state.phase}`,
    isValid: pageStillThere,
    onBack: () => setOpenGroup(null),
  });
  useBackKey(() => {
    if (state.phase === 'setup' || !pageHistory.canGoBack || typeof document === 'undefined') return false;
    if (!reachable(document.querySelector('[data-nav-back]'))) return false;
    return pageHistory.goBack();
  });

  if (state.phase === 'setup') { classicNavKeys.current = null; return <SetupScreen />; }

  function handleAdvanceWeek() {
    advanceWeek.current();
  }

  function formatCountdown(ms) {
    const totalSec = Math.ceil(ms / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
  }

  function handleReset() {
    setShowNewGameConfirm(true);
  }

  function confirmNewGame() {
    setShowNewGameConfirm(false);
    dispatch({ type: 'RESET' });
  }

  // In multiplayer the Competition tab shows the OTHER HUMANS in your world, so
  // "Rivals" is the accurate label there.
  const tabLabel = (id) => (remote && id === 'competition') ? 'Rivals' : TABS_BY_ID[id]?.label;

  // News is a multiplayer surface: it reports what OTHER players are doing, and
  // solo has no other players. Hidden entirely rather than shown empty.
  // Travel partnerships exist only in worlds created with them (new worlds from
  // 2026-10-29); everywhere else the page is hidden rather than shown empty.
  const navGroups = (remote ? NAV_GROUPS : NAV_GROUPS.filter((g) => g.id !== 'news'))
    .map((g) => (g.children && state.partnershipsWorld !== true
      ? { ...g, children: g.children.filter((c) => c !== 'partners') } : g));
  const navigate = (id) => { setActiveTab(layout === 'map' ? resolveMapPage(id) : id); setOpenGroup(null); };
  // 1, 2, 3 … the bar left to right; a group's key again moves to its next
  // page; 0 opens the pop-up alert settings.
  classicNavKeys.current = layout === 'map' ? null : (d) => {
    if (typeof document === 'undefined') return false;
    if (d === CLASSIC_KEY_SETTINGS) {
      if (!reachable(document.querySelector('.nav-tabs'))) return false;
      openAlertSettings();
      return true;
    }
    const grp = navGroups.find((_, i) => classicKey(i) === d);
    if (!grp || !reachable(document.querySelector(`[data-nav-key="${d}"]`))) return false;
    navigate(grp.children ? cyclePage(grp.children, activeTab) : grp.id);
    return true;
  };
  const switchLayout = (next) => {
    const l = writeLayout(next);
    setLayout(l);
    if (l === 'map') setLayoutInvite(false);
    setActiveTab(l === 'map' ? MAP_TAB : 'dashboard');
    setOpenGroup(null);
    setShowMobileMenu(false);
  };

  const tabContent = {
    dashboard:   <Dashboard onNavigate={navigate} />,
    map:         <RouteMap />,
    finder:      <RouteFinderScreen />,
    planner:     <RoutePlanner />,
    routes:      <Routes />,
    fleet:       <Fleet />,
    market:      <Marketplace />,
    used:        <UsedMarket />,
    airports:    <Airports />,
    hubs:        <HubManagement />,
    advisor:     <Advisor />,
    operations:  <Operations />,
    maintenance: <Maintenance />,
    ancillaries: <Ancillaries />,
    reputation:  <Reputation />,
    loyalty:     <Loyalty />,
    partners:    <Partnerships />,
    alliances:   <Alliances />,
    competition: <Competition />,
    stocks:      <StockMarket />,
    finance:     <Finance />,
    news:        <News />,
    wiki:        <Wiki />,
  };

  // Map view pages: the classic pages, plus the parts of Operations and Finance
  // the map view gives tabs of their own (see MapShell's MAP_GROUPS).
  const mapPages = layout === 'map' ? {
    ...tabContent,
    operations:       <Operations section="crew" />,
    departures:       <Operations section="board" />,
    catering:         <Operations section="catering" />,
    fuel:             <Finance group="fuel" />,
    'fin-statements': <Finance group="statements" />,
    'fin-planning':   <Finance group="planning" />,
    'fin-analysis':   <Finance group="analysis" />,
    'fin-breakdown':  <Finance group="breakdown" />,
  } : null;

  // The footer closes every page (classic) or panel (map-first).
  const footer = (
    <footer className="app-footer app-footer-inline">
      <div style={{ marginBottom: 8 }}>
        {[
          ['How to Play', '/how-to-play.html'],
          ['Strategy Guide', '/strategy.html'],
          ['Glossary', '/glossary.html'],
          // Headwinds-only: fair-play rules page (no Tailwinds counterpart).
          ...(remote ? [['Rules', '/rules.html']] : []),
          ['Devlog', '/devlog.html'],
          ['About', '/about.html'],
          ['Privacy', '/privacy.html'],
        ].map(([label, href]) => (
          <a
            key={href}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            style={{ color: 'var(--accent)', textDecoration: 'none', marginRight: 16, fontSize: 12, fontWeight: 500 }}
          >
            {label}
          </a>
        ))}
      </div>
      AI was used in the development of this game. While core mechanics were designed by humans,
      much of the coding and scaling of designs were done through the use of LLMs.
      <div
        title={BUILD_TIME ? `Built ${BUILD_TIME}` : undefined}
        style={{ marginTop: 8, fontSize: 11, color: 'var(--text-dim)', letterSpacing: '.02em' }}
      >
        {remote ? 'Headwinds' : 'Tailwinds'} v{APP_VERSION} · build {BUILD_ID}
      </div>
      <div style={{ marginTop: 4, fontSize: 11, color: 'var(--text-dim)' }}>
        Logo Designs and UI Design support by Frederik B.
      </div>
    </footer>
  );

  // Modals and overlays — the same in both layouts.
  const overlays = (
    <>
      {/* Weekly debrief modal — suppressed while an away digest is showing */}
      <WeeklyDebrief />

      {/* "While you were away" — the world does not stop when the tab closes */}
      <AwayDigest />

      {/* Advance-week error overlay — shows if reducer threw */}
      {state.advanceWeekError && (
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(0,0,0,.8)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 9999,
        }}>
          <div style={{
            background: 'var(--surface)', border: '1px solid var(--red)',
            borderRadius: 12, padding: 32, maxWidth: 500, width: '90%',
          }}>
            <div style={{ fontSize: 24, marginBottom: 8, display: 'flex', alignItems: 'center', gap: 8 }}><AlertIcon size={24} /> Advance Week Error</div>
            <p style={{ color: 'var(--text-muted)', fontSize: 13, marginBottom: 16 }}>
              An error occurred while advancing the week. Please copy this message and report it:
            </p>
            <pre style={{
              background: 'var(--surface2)', padding: 12, borderRadius: 6,
              fontSize: 11, overflowX: 'auto', color: 'var(--red)', whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
            }}>
              {state.advanceWeekError}
            </pre>
            <button
              className="btn btn-primary"
              style={{ marginTop: 16, width: '100%' }}
              onClick={() => dispatch({ type: 'CLEAR_ERROR' })}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Bankrupt overlay */}
      {state.phase === 'bankrupt' && (
        <div className="bankrupt-overlay">
          <div className="bankrupt-card">
            <div style={{ marginBottom: 16, color: 'var(--red)' }}><SkullIcon size={48} /></div>
            <h2 style={{ fontSize: 24, marginBottom: 8 }}>Bankruptcy</h2>
            <p style={{ color: 'var(--text-muted)', marginBottom: 8 }}>
              {state.airlineName} has been declared bankrupt.
            </p>
            <p style={{ color: 'var(--text-dim)', fontSize: 13, marginBottom: 24, lineHeight: 1.6 }}>
              {state.bankruptcyReason === 'missed_loans'
                ? '3 loan payments were missed. The bank has called in your debt and seized operations.'
                : state.bankruptcyReason === 'consecutive_negative'
                ? 'Your cash was negative for 6 consecutive weeks. Unable to sustain operations.'
                : 'Your airline ran out of cash.'}
            </p>
            <div style={{ fontSize: 12, color: 'var(--text-dim)', marginBottom: 24, padding: '10px 14px', background: 'var(--surface2)', borderRadius: 8 }}>
              Weeks survived: <strong style={{ color: 'var(--text)' }}>{((state.year - 1) * 52 + state.week)}</strong>
              {state.missedLoanPayments > 0 && <> · Missed payments: <strong style={{ color: 'var(--red)' }}>{state.missedLoanPayments}</strong></>}
            </div>
            {remote ? (
              /* Multiplayer: no local RESET (it isn't an allowed player action).
                 Re-founding is a server call — see RestartPanel. */
              <RestartPanel remoteApi={remoteApi} defaultHub={state.hub} />
            ) : (
              <button
                className="btn btn-primary"
                style={{ width: '100%', padding: 12 }}
                onClick={handleReset}
              >
                Start New Airline
              </button>
            )}
          </div>
        </div>
      )}

      {/* Victory overlay — all competitors acquired */}
      {state.gameWon && !state.victoryAcknowledged && (
        <VictoryOverlay
          stats={state.victoryStats}
          airlineName={state.airlineName}
          logoId={state.logoId}
          logoColor={state.logoColor}
          logoBg={state.logoBg}
          customLogo={state.customLogo}
          onContinue={() => dispatch({ type: 'ACKNOWLEDGE_VICTORY' })}
          onNewGame={handleReset}
        />
      )}

      {/* Onboarding tour */}
      {showTour && <OnboardingTour onClose={() => setShowTour(false)} />}

      {/* Save / Load modal */}
      {saveLoadMode && (
        <SaveLoadModal mode={saveLoadMode} onClose={() => setSaveLoadMode(null)} />
      )}

      {/* Edit branding modal */}
      {showBranding && <BrandingModal initialTab={brandingTab} onClose={() => { setShowBranding(false); setBrandingTab('identity'); }} />}

      {/* New Game confirmation */}
      {showNewGameConfirm && (
        <div className="saveload-overlay" {...backdropDismiss(() => setShowNewGameConfirm(false))}>
          <div className="confirm-modal">
            <h2 className="confirm-modal-title">Start a New Game?</h2>
            <p className="confirm-modal-body">
              Your current game is auto-saved and can be recovered via <strong>Load Game</strong> if you save it to a slot first.
              Starting a new game will reset everything.
            </p>
            <div className="confirm-modal-actions">
              <button className="btn btn-ghost" onClick={() => setShowNewGameConfirm(false)}>Cancel</button>
              <button className="btn btn-danger" onClick={confirmNewGame}>Start New Game</button>
            </div>
          </div>
        </div>
      )}
    </>
  );

  const DISCORD_HREF = 'https://discord.com/invite/B7zP8X3YGm';

  if (layout === 'map') {
    return (
      <div className="app-layout app-layout-map">
        <MapShell
          state={state}
          remote={remote}
          remoteChrome={remoteChrome}
          tabs={TABS_BY_ID}
          tabLabel={tabLabel}
          activeTab={activeTab}
          navigate={navigate}
          canGoBack={pageHistory.canGoBack}
          backTarget={pageHistory.backTarget}
          onBack={pageHistory.goBack}
          pages={mapPages}
          footer={footer}
          onAdvance={handleAdvanceWeek}
          countdown={formatCountdown(timeUntilNextWeek)}
          onBranding={() => setShowBranding(true)}
          onTour={() => setShowTour(true)}
          onSave={() => setSaveLoadMode('save')}
          onLoad={() => setSaveLoadMode('load')}
          onNewGame={handleReset}
          onClassic={() => switchLayout('classic')}
          discordHref={DISCORD_HREF}
        />
        {overlays}
      </div>
    );
  }

  return (
    <div className="app-layout">
      {/* Top bar */}
      <div className="topbar">
        <div className="topbar-logo">
          {remote ? (
            <a href="#/" title="Headwinds home" style={{
              display: 'inline-flex', alignItems: 'center', gap: 8,
              fontWeight: 800, letterSpacing: 2, color: 'var(--accent)', textDecoration: 'none',
            }}>
              <img src="/headwinds-wordmark.svg" alt="Headwinds" style={{ height: 22, width: 'auto', display: 'block' }} />
            </a>
          ) : (<>
            <span className="topbar-logo-icon"><TailwindsMark size={20} /></span>
            Tailwinds - Airline Manager
          </>)}
          <StageTag stage={remote ? (remoteChrome?.stage ?? 'beta') : 'beta'} />
        </div>
        <div className="topbar-sep" />
        <button
          type="button"
          onClick={() => setShowBranding(true)}
          title="Edit airline branding"
          style={{
            display: 'flex', alignItems: 'center', gap: 8,
            background: 'none', border: 'none', padding: 0, margin: 0,
            cursor: 'pointer', color: 'inherit', minWidth: 28, flexShrink: 4,   /* the badge never gets covered; the name gives way before the date box does */
          }}
        >
          <AirlineLogo id={state.logoId} customSrc={state.customLogo} size={28} radius={6} accentColor={state.logoColor} bgColor={state.logoBg} />
          <div className="topbar-airline">{state.airlineName}</div>
        </button>
        <div className="topbar-spacer" />
        <div className="topbar-kpis">
          <div className="topbar-kpi">
            <span className="topbar-kpi-label">DATE</span>
            <span className="topbar-kpi-value" style={{ fontSize: 13 }}>{formatGameDate(state)}</span>
            {remote && remoteChrome?.clock && (
              <span style={{ fontSize: 10, color: 'var(--text-dim)', lineHeight: 1, marginTop: 3, whiteSpace: 'nowrap', maxWidth: '100%', overflow: 'hidden' }}>
                {remoteChrome.clock}
              </span>
            )}
          </div>
          <div className="topbar-kpi-divider" />
          <div className="topbar-kpi">
            <span className="topbar-kpi-label">CASH</span>
            <span className={`topbar-cash ${state.cash < 0 ? 'negative' : ''}`}>
              {formatMoney(state.cash)}
            </span>
          </div>
        </div>
        {!remote && (
        <button className="btn-advance" onClick={handleAdvanceWeek} title="Advance now (auto-advances in the shown time)">
          Next Week › <span style={{ fontSize: 11, opacity: 0.7, marginLeft: 4 }}>{formatCountdown(timeUntilNextWeek)}</span>
        </button>
        )}
        {remote && remoteChrome?.right && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            {remoteChrome.right}
          </span>
        )}
        {!isMobile && (<>
        {!remote && (<>
        <button
          className="btn btn-ghost"
          style={{ fontSize: 12, padding: '5px 10px', display: 'inline-flex', alignItems: 'center', gap: 6 }}
          onClick={() => setSaveLoadMode('save')}
          title="Save game to a slot"
        >
          <SaveIcon size={13} /> Save
        </button>
        <button
          className="btn btn-ghost"
          style={{ fontSize: 12, padding: '5px 10px', display: 'inline-flex', alignItems: 'center', gap: 6 }}
          onClick={() => setSaveLoadMode('load')}
          title="Load a saved game"
        >
          <FolderOpenIcon size={13} /> Load
        </button>
        </>)}
        <button
          className="btn btn-ghost"
          data-layout-switch="map"
          style={{ fontSize: 12, padding: '5px 10px', display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', position: 'relative' }}
          onClick={() => switchLayout('map')}
          title="Try the map-first layout (beta) — the world map fills the screen and pages open over it. Switch back any time."
        >
          <GlobeIcon size={13} /> Map view
          {layoutInvite && <span className="new-dot new-dot-corner" aria-label="new" />}
        </button>
        <button
          className="btn btn-ghost"
          data-units-toggle
          style={{ fontSize: 11, padding: '5px 8px', fontWeight: 600 }}
          onClick={toggleUnits}
          title={units === 'imperial' ? 'Showing miles, feet, pounds and tons. Click for kilometres, metres, kilograms and tonnes' : 'Showing kilometres, metres, kilograms and tonnes. Click for miles, feet, pounds and tons'}
          aria-label={`Units: ${units}. Switch to ${units === 'imperial' ? 'metric' : 'imperial'}`}
        >
          {units === 'imperial' ? 'mi' : 'km'}
        </button>
        <button
          className="btn btn-ghost"
          data-alert-settings
          style={{ fontSize: 12, padding: '5px 9px', display: 'inline-flex', alignItems: 'center' }}
          onClick={openAlertSettings}
          title="Pop-up alerts — choose which weekly pop-ups show (key 0; Delete clears them all)"
          aria-label="Pop-up alerts"
        >
          <BellIcon size={13} />
        </button>
        <button
          className="btn btn-ghost"
          style={{ fontSize: 12, padding: '5px 10px' }}
          onClick={() => setShowTour(true)}
          title="How to play"
        >
          ?
        </button>
        <a
          className="btn btn-ghost"
          style={{ fontSize: 12, padding: '5px 10px', display: 'inline-flex', alignItems: 'center', gap: 5, textDecoration: 'none' }}
          href="https://discord.com/invite/B7zP8X3YGm"
          target="_blank"
          rel="noopener noreferrer"
          title="Join the Tailwinds community on Discord"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="#5865F2" aria-hidden="true"><path d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z"/></svg>
          Discord
        </a>
        {!remote && (
        <button
          className="btn btn-ghost"
          style={{ fontSize: 12, padding: '5px 10px' }}
          onClick={handleReset}
        >
          New Game
        </button>
        )}
        </>)}
        {isMobile && (
          <div className="topbar-menu-wrap">
            <button
              className="btn btn-ghost topbar-menu-btn"
              onClick={() => setShowMobileMenu(v => !v)}
              aria-label="More actions"
              aria-expanded={showMobileMenu}
            >
              ⋯
            </button>
            {showMobileMenu && (
              <>
                <div className="topbar-menu-backdrop" onClick={() => setShowMobileMenu(false)} />
                <div className="topbar-menu" role="menu">
                  <div className="topbar-menu-date" aria-hidden="true">
                    <span>{formatGameDate(state)}</span>
                    {remote && remoteChrome?.clock && (
                      <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>{remoteChrome.clock}</span>
                    )}
                  </div>
                  {!remote && (<>
                  <button role="menuitem" onClick={() => { setSaveLoadMode('save'); setShowMobileMenu(false); }}>
                    <SaveIcon size={14} /> Save game
                  </button>
                  <button role="menuitem" onClick={() => { setSaveLoadMode('load'); setShowMobileMenu(false); }}>
                    <FolderOpenIcon size={14} /> Load game
                  </button>
                  </>)}
                  <button role="menuitem" data-layout-switch="map" onClick={() => switchLayout('map')}>
                    <GlobeIcon size={14} /> Try map view <span className="beta-chip">Beta</span>
                  </button>
                  <button role="menuitem" data-units-toggle onClick={() => { toggleUnits(); }}>
                    <span style={{ width: 14, textAlign: 'center', fontWeight: 700, fontSize: 10 }}>{units === 'imperial' ? 'mi' : 'km'}</span> Units: {units === 'imperial' ? 'Imperial (mi, ft, lb)' : 'Metric (km, m, kg)'}
                  </button>
                  <button role="menuitem" data-alert-settings onClick={() => { setShowMobileMenu(false); openAlertSettings(); }}>
                    <BellIcon size={14} /> Pop-up alerts
                  </button>
                  <button role="menuitem" onClick={() => { setShowTour(true); setShowMobileMenu(false); }}>
                    <span style={{ width: 14, textAlign: 'center', fontWeight: 700 }}>?</span> How to play
                  </button>
                  <a
                    role="menuitem"
                    href="https://discord.com/invite/B7zP8X3YGm"
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={() => setShowMobileMenu(false)}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="#5865F2" aria-hidden="true"><path d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z"/></svg>
                    Discord
                  </a>
                  {!remote && (
                  <button role="menuitem" className="topbar-menu-danger" onClick={() => { setShowMobileMenu(false); handleReset(); }}>
                    New Game
                  </button>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Nav tabs (grouped) */}
      <div className="nav-tabs">
        <button
          type="button"
          data-nav-back
          className="nav-tab nav-back"
          onClick={pageHistory.goBack}
          disabled={!pageHistory.canGoBack}
          aria-label="Back to the previous screen"
          title={pageHistory.canGoBack
            ? `Back to ${tabLabel(pageHistory.backTarget) ?? 'the previous screen'}${keyHint(BACK_KEY_LABEL)}`
            : 'Back (nothing to go back to yet)'}
        >
          <ArrowLeftIcon size={14} />
          <span>Back</span>
        </button>
        {navGroups.map((grp, gi) => {
          const navKey = classicKey(gi);
          if (!grp.children) {
            const t = TABS_BY_ID[grp.id];
            const Icon = t.Icon;
            return (
              <button
                key={grp.id}
                data-nav-key={navKey ?? undefined}
                title={navKey ? `${tabLabel(grp.id)}${keyHint(navKey)}` : undefined}
                className={`nav-tab ${activeTab === grp.id ? 'active' : ''}`}
                onClick={() => navigate(grp.id)}
              >
                <Icon size={14} />
                <span>{tabLabel(grp.id)}</span>
              </button>
            );
          }
          const GroupIcon = grp.Icon;
          const activeChild = grp.children.includes(activeTab);
          const open = openGroup === grp.label;
          return (
            <div key={grp.label} className="nav-group">
              <button
                data-nav-key={navKey ?? undefined}
                title={navKey ? `${grp.label}: ${grp.children.map(tabLabel).join(' · ')}${keyHint(navKey)}, again for the next page` : undefined}
                className={`nav-tab ${activeChild ? 'active' : ''} ${open ? 'open' : ''}`}
                onClick={(e) => {
                  if (open) { setOpenGroup(null); return; }
                  const r = e.currentTarget.getBoundingClientRect();
                  // Clamp inside the viewport: a partially-scrolled nav tab can
                  // have r.left < 0 (menu clipped off the left edge on phones),
                  // and a right-edge tab can push the 190px menu off the right.
                  const menuW = 200;
                  const left = Math.max(8, Math.min(r.left, window.innerWidth - menuW - 8));
                  setMenuPos({ top: r.bottom + 4, left });
                  setOpenGroup(grp.label);
                }}
                aria-expanded={open}
              >
                <GroupIcon size={14} />
                <span>{grp.label}</span>
                <span className="nav-caret" aria-hidden="true">▾</span>
              </button>
              {open && menuPos && createPortal(
                <>
                  <div className="nav-group-backdrop" onClick={() => setOpenGroup(null)} />
                  <div
                    className="nav-group-menu"
                    role="menu"
                    style={{ top: menuPos.top, left: menuPos.left }}
                    // The 200px guess above is short once the pin stars are in
                    // (~280px): measure the real menu and pull it back inside.
                    ref={(el) => {
                      if (!el) return;
                      const over = el.getBoundingClientRect().right - (window.innerWidth - 8);
                      if (over > 0) el.style.left = `${Math.max(8, menuPos.left - over)}px`;
                    }}
                  >
                    {grp.children.map((cid) => {
                      const ct = TABS_BY_ID[cid];
                      const CIcon = ct.Icon;
                      const pinned = favourites.includes(cid);
                      return (
                        <div key={cid} className="nav-menu-row">
                          <button
                            role="menuitem"
                            className={activeTab === cid ? 'active' : ''}
                            onClick={() => navigate(cid)}
                          >
                            <CIcon size={14} />
                            <span>{tabLabel(cid)}</span>
                          </button>
                          <button
                            type="button"
                            data-nav-pin={cid}
                            className={`nav-fav-star${pinned ? ' on' : ''}`}
                            aria-pressed={pinned}
                            aria-label={pinned ? `Unpin ${tabLabel(cid)} from the shortcuts bar` : `Pin ${tabLabel(cid)} to the shortcuts bar`}
                            title={pinned
                              ? 'Unpin from the shortcuts bar'
                              : favouritesFull
                                ? `The shortcuts bar holds ${NAV_FAVOURITES_LIMIT} — unpin one first`
                                : 'Pin to the shortcuts bar under the menus'}
                            disabled={!pinned && favouritesFull}
                            onClick={(e) => { e.stopPropagation(); toggleNavFavourite(cid); }}
                          >
                            {pinned ? '★' : '☆'}
                          </button>
                        </div>
                      );
                    })}
                    {favourites.length === 0 && (
                      <div className="nav-fav-hint">☆ pins a page to a shortcuts bar under the menus</div>
                    )}
                  </div>
                </>,
                document.body
              )}
            </div>
          );
        })}
      </div>

      {/* Invitation to try the map-first layout (opt-in beta) */}
      {layoutInvite && (
        <div className="layout-invite" role="note">
          <GlobeIcon size={15} />
          <span className="layout-invite-text">
            <strong>New: Map view</strong> <span className="beta-chip">Beta</span>
            <span className="layout-invite-more"> — the world map fills the screen and every page opens over it. Switch back any time.</span>
          </span>
          <button type="button" className="btn btn-primary layout-invite-try" data-layout-switch="map" onClick={() => switchLayout('map')}>
            Try it
          </button>
          <button
            type="button"
            className="layout-invite-x"
            aria-label="No thanks — hide this"
            title="No thanks — you can still try it from the Map view button"
            onClick={() => { closeInvite('dismissed'); setLayoutInvite(false); }}
          >×</button>
        </div>
      )}

      {/* Shortcuts bar — the pages pinned with ☆ in the menus above */}
      {favourites.length > 0 && (
        <div className="nav-favs" role="toolbar" aria-label="Shortcuts">
          {favourites.map((id) => {
            const t = TABS_BY_ID[id];
            const Icon = t.Icon;
            return (
              <div key={id} className="nav-fav-wrap">
                <button
                  type="button"
                  data-nav-fav={id}
                  className={`nav-fav ${activeTab === id ? 'active' : ''}`}
                  onClick={() => navigate(id)}
                >
                  <Icon size={12} />
                  <span>{tabLabel(id)}</span>
                </button>
                <button
                  type="button"
                  className="nav-fav-x"
                  aria-label={`Unpin ${tabLabel(id)}`}
                  title={`Unpin ${tabLabel(id)}`}
                  onClick={() => toggleNavFavourite(id)}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Page content */}
      <div className="main-content">
        <Fragment key={units}>{tabContent[activeTab]}</Fragment>
        {/* Disclaimer lives at the end of the scrollable content (desktop +
            mobile) so it's reachable on scroll without permanently occupying
            screen space. */}
        {footer}
      </div>

      {overlays}
    </div>
  );
}

// ─── Victory screen ───────────────────────────────────────────────────────────

function VictoryStat({ label, value }) {
  return (
    <div style={{ textAlign: 'center', minWidth: 90 }}>
      <div style={{ fontSize: 22, fontWeight: 800, color: 'var(--text)' }}>{value}</div>
      <div style={{ fontSize: 11, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginTop: 2 }}>
        {label}
      </div>
    </div>
  );
}

function VictoryOverlay({ stats, airlineName, logoId, logoColor, logoBg, customLogo, onContinue, onNewGame }) {
  const s = stats ?? {};
  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 9998,
      background: 'radial-gradient(circle at 50% 30%, rgba(16,185,129,0.18), rgba(0,0,0,0.85))',
      display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
    }}>
      <div className="card" style={{
        width: '100%', maxWidth: 460, padding: '32px 28px 24px', textAlign: 'center',
        border: '1px solid rgba(16,185,129,0.5)',
      }}>
        <div style={{ marginBottom: 8, color: 'var(--accent)' }}><TrophyIcon size={52} /></div>
        <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 12 }}>
          <AirlineLogo id={logoId} customSrc={customLogo} size={44} radius={8} accentColor={logoColor} bgColor={logoBg} />
        </div>
        <h2 style={{ fontSize: 26, marginBottom: 6, color: 'var(--green)' }}>You Control the Skies</h2>
        <p style={{ color: 'var(--text-muted)', fontSize: 14, marginBottom: 4, lineHeight: 1.5 }}>
          {airlineName} has acquired every competitor{s.lastRival ? <> — {s.lastRival} was the last to fall</> : null}.
          The industry is yours.
        </p>

        <div style={{
          display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: '18px 24px',
          margin: '22px 0', padding: '18px 12px', background: 'var(--surface2)', borderRadius: 10,
        }}>
          {s.marketCap != null && <VictoryStat label="Market cap" value={formatMoney(s.marketCap)} />}
          <VictoryStat label="Cash" value={formatMoney(s.cash ?? 0)} />
          <VictoryStat label="Aircraft" value={s.fleetCount ?? 0} />
          <VictoryStat label="Routes" value={s.routeCount ?? 0} />
          <VictoryStat label="Airports" value={s.airports ?? 0} />
          <VictoryStat label="Years played" value={s.year ?? '–'} />
        </div>

        <div style={{ display: 'flex', gap: 8 }}>
          <button
            onClick={onContinue}
            style={{
              flex: 1, padding: '11px 0', borderRadius: 8, fontWeight: 700, fontSize: 14, cursor: 'pointer',
              background: 'var(--green)', border: 'none', color: '#fff',
            }}
          >
            Keep Playing
          </button>
          <button
            onClick={onNewGame}
            style={{
              flex: 1, padding: '11px 0', borderRadius: 8, fontWeight: 600, fontSize: 14, cursor: 'pointer',
              background: 'var(--surface2)', border: '1px solid var(--border)', color: 'var(--text)',
            }}
          >
            New Game
          </button>
        </div>
      </div>
    </div>
  );
}
