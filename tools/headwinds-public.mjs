#!/usr/bin/env node
// Build the Headwinds web client's public/ directory.
//
//   node tools/headwinds-public.mjs        (also runs automatically via the
//                                           predev/prebuild hooks in
//                                           apps/headwinds-web/package.json)
//
// WHY THIS EXISTS: the repo-root public/ is synced FROM Tailwinds (rsync
// --delete in tools/sync-from-tailwinds.mjs), so nothing Headwinds-specific may
// live there — it would be wiped on the next sync. Instead, this script
// generates apps/headwinds-web/public/ (gitignored) fresh on every build:
//
//   1. copies root public/ (shared game assets + info pages)
//   2. re-brands every .html page for Headwinds — teal palette, Headwinds
//      name/canonicals, Play links → /play, footer cross-link to Tailwinds
//   3. overlays apps/headwinds-web/brand/  (Headwinds logos, icons, og-image)
//   4. overlays apps/headwinds-web/pages/  (hand-written Headwinds pages that
//      fully replace their Tailwinds counterparts: devlog, about,
//      competition-and-alliances, …)
//   5. injects apps/headwinds-web/sections/ (Headwinds-only prose added to
//      shared pages that are generated upstream and can't be hand-written here)
//   6. splits the devlog into dated pages (tools/site-devlog.mjs): devlog.html
//      becomes an index, with devlog/YYYY-MM.html month pages and a page of its
//      own for each long entry
//   7. prints each page's real "last updated" date from
//      apps/headwinds-web/page-dates.json (tools/site-page-dates.mjs keeps it)
//   8. writes a Headwinds manifest.webmanifest, robots.txt and sitemap.xml
//
//   node tools/headwinds-public.mjs --out <dir>   build somewhere else and leave
//      apps/headwinds-web/public/ and index.html alone (tests and the date tool
//      use this, so they can run beside anything)
//
// Because steps 2's transforms re-run on every build, freshly synced Tailwinds
// page updates are picked up automatically — edit the SHARED pages in the
// Tailwinds repo, and the HEADWINDS-ONLY pages in apps/headwinds-web/pages/.
import { readFileSync, writeFileSync, existsSync, readdirSync, rmSync, mkdirSync, copyFileSync, statSync, cpSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { devlogPages, withLatest } from './site-devlog.mjs';
import { readManifest, dateFor, applyDate, listBuilt, todayIso } from './site-page-dates.mjs';

const HW    = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SRC   = path.join(HW, 'public');
const APP   = path.join(HW, 'apps/headwinds-web');
const BRAND = path.join(APP, 'brand');
const PAGES = path.join(APP, 'pages');
const SECTIONS = path.join(APP, 'sections');
const outArg = process.argv.indexOf('--out');
const CUSTOM_OUT = outArg > -1 ? path.resolve(process.argv[outArg + 1] || '') : null;
const OUT   = CUSTOM_OUT || path.join(APP, 'public');
// OUT is wiped first, so refuse anything that could be the repo or a parent of it.
if (CUSTOM_OUT && (outArg + 1 >= process.argv.length || HW.startsWith(CUSTOM_OUT) || CUSTOM_OUT.startsWith(HW + path.sep))) {
  console.error('headwinds-public: --out needs a directory outside the repo (it is deleted and rebuilt)');
  process.exit(1);
}

const DOMAIN = 'www.headwindsairlinegame.com';

// Pages whose canonical points at the Tailwinds original instead of at this
// domain, because they're still close enough to their Tailwinds source that
// Google would read the two sites as duplicates of each other.
//
// HISTORY — read this before adding anything back. From 2026-07-19 the set held
// nine pages: the seven aircraft guides, fleet-planning and faq. That removed
// ~19,600 words — about two thirds of this site's editorial content — from
// Google's index of this domain (a cross-canonicaled page is also excluded from
// sitemap.xml below), and on 2026-07-28 AdSense rejected
// headwindsairlinegame.com again, this time for LOW VALUE CONTENT: what was
// left to crawl was eight guide pages, five boilerplate/legal pages and a
// changelog. The mitigation had become the problem.
//
// The fix was to make those pages genuinely Headwinds pages rather than hide
// them. aircraft.html, faq.html and fleet-planning.html are now hand-written
// overrides in apps/headwinds-web/pages/; the six category guides are generated
// from game data in the Tailwinds repo, so they instead get a substantial
// multiplayer-only section injected from apps/headwinds-web/sections/ (see
// below) plus their own title and meta description.
//
// So: DON'T re-add a page here to solve a duplication worry. Cross-canonicaling
// costs the page's entire word count on this domain. Write the override or the
// section instead.
const CROSS_CANONICAL = new Set([]);

// Headwinds-only prose injected into the shared (rebranded) aircraft category
// guides, which are generated from game data upstream and so can't be
// hand-written here without going stale. Each file in apps/headwinds-web/
// sections/ is an HTML fragment inserted immediately before that page's first
// stats table — after the intro, ahead of the data. The filename must match the
// page it belongs to; a page with no section file is left alone.
const SECTION_ANCHOR = '    <div class="tablewrap">';

// Per-page <title> and <meta name="description"> for pages sharing a generator
// with Tailwinds. The mechanical rebrand alone leaves both sites with
// near-identical titles competing for the same queries; these give the
// Headwinds versions their own.
const META = {
  'aircraft-narrow-body.html': {
    title: 'Narrow-Body Guide — Single-Aisle Fleets for Contested Markets | Headwinds',
    description: 'Every narrow-body jet in Headwinds with real in-game seats, range, lease and fuel economics — plus why divisible capacity wins frequency wars, and how gate scarcity changes which size you should be buying.',
  },
  'aircraft-wide-body.html': {
    title: 'Wide-Body Guide — Long-Haul Twins on a Shared Map | Headwinds',
    description: 'Every wide-body in Headwinds with its real in-game economics, and how twin-aisle strategy changes when rivals see your order long before delivery and the hub has run out of gates.',
  },
  'aircraft-regional-jets.html': {
    title: 'Regional Jet Guide — Cheap Frequency, Cheap Territory | Headwinds',
    description: 'Every regional jet in Headwinds with real in-game stats, plus the multiplayer case for small jets: adding frequency without starting a fare war, feeding an alliance, and holding gates you would otherwise forfeit.',
  },
  'aircraft-turboprops.html': {
    title: 'Turboprop Guide — The Routes Nobody Contests | Headwinds',
    description: 'Every turboprop in Headwinds with real in-game economics, and why the cheapest aircraft on the map are the ones that hold territory and earn uncontested yield in a live multiplayer world.',
  },
  'aircraft-freighters.html': {
    title: 'Freighter Guide — Cargo Has No Fare War | Headwinds',
    description: 'Every freighter in Headwinds with payload, range, lease and fuel figures — plus why cargo is a simpler fight than passengers, and how it funds the week-40 gate auctions.',
  },
  'aircraft-flagships.html': {
    title: 'Flagship Guide — Double-Deckers, Concorde &amp; Contested Gates | Headwinds',
    description: 'The A380, 747-8 and Concorde in Headwinds with real in-game economics, and when a flagship is the right answer to a saturated mega-hub — or the most expensive mistake available in the game.',
  },
};

// Never copied from the shared public/ (Tailwinds-only concerns).
const EXCLUDE = new Set([
  'sw.js',                        // solo PWA service worker — Headwinds doesn't register one
  'googleb69adfd073bb3cd6.html',  // Tailwinds' Google Search Console verification
  'manifest.webmanifest',         // rewritten below for Headwinds
  'sitemap.xml',                  // regenerated below for this domain
  'robots.txt',                   // regenerated below for this domain
  'llms.txt',                     // regenerated below for this domain
]);
const isJunk = (f) => f === '.DS_Store' || f.startsWith('.fuse_hidden');

// Tailwinds page palette → Headwinds palette (same dark family as the app).
const PALETTE = [
  ['#1b1b1f', '#0b0e13'], // page bg
  ['#18181b', '#0b0e13'], // alt bg / theme-color
  ['#141416', '#0a0d12'], // deepest bg
  ['#26262d', '#141a23'], // panel
  ['#2f3037', '#1b2330'], // panel-2
  ['#3a3b40', '#263143'], // line
  ['#ededee', '#e8edf4'], // text
  ['#c7c7cd', '#c3cddb'], // text-soft
  ['#a1a1aa', '#8b98ab'], // muted
  ['#9a9aa2', '#8b98ab'], // muted alt
  ['#6e6f76', '#66748a'], // faint
  ['#c79a4b', '#38c9b4'], // gold      → teal
  ['#d3ad63', '#5fe0cc'], // gold-light → teal-bright
  ['#20180a', '#04211d'], // on-gold text → on-teal text
];

// Solo-game claims that survive the mechanical rebrand but are WRONG for
// multiplayer (local saves, no account, AI competitors). Applied AFTER the
// rebrand, so `find` strings are written post-rebrand ("Headwinds", teal).
// A missing anchor is a WARNING, not an error — it means Tailwinds rewrote the
// sentence; update the patch when convenient. Pages that diverge too much for
// string patches live in apps/headwinds-web/pages/ instead.
const CONTENT_PATCHES = [
  // NOTE: faq.html used to be patched here. It is now a hand-written override
  // in apps/headwinds-web/pages/faq.html, so those patches were removed.
  // how-to-play.html — sign-in + server saves; rivals are humans
  {
    file: 'how-to-play.html',
    find: 'There is nothing to download and no account to create. Everything runs in your browser, and your progress saves automatically on the device you play on.',
    replace: 'There is nothing to download — everything runs in your browser. Sign in with Google or an email link, join a world, and your airline lives on the server, advancing even while you are away.',
  },
  {
    file: 'how-to-play.html',
    find: 'When an AI carrier moves into your route',
    replace: 'When another player moves into your route',
  },
  // strategy.html — the rivals are people
  {
    file: 'strategy.html',
    find: 'You share the map with computer-controlled airlines, and they will move into your profitable routes.',
    replace: 'You share the map with other players’ airlines, and they will move into your profitable routes.',
  },
  // hub-strategy.html — encroachment comes from humans here
  {
    file: 'hub-strategy.html',
    find: "At mega-hubs you'll fight established AI carriers from day one.",
    replace: "At mega-hubs you're likelier to fight established rivals from day one.",
  },
  {
    file: 'hub-strategy.html',
    find: "Headwinds' AI competitors notice profitable markets and move in — the game models route encroachment directly.",
    replace: 'Your rivals are real players who notice profitable markets and move in — contested routes split demand between the airlines flying them.',
  },
  // route-economics.html — the demand pool is contested by real people
  {
    file: 'route-economics.html',
    find: "You're never pricing in a vacuum — you're competing for a finite pool.",
    replace: "You're never pricing in a vacuum — in Headwinds you're competing for that finite pool against real players, and they price back.",
  },
  // Aircraft category guides — the generator's fuel note predates the $1.45/L
  // base price its own figures already use (FUEL_PRICE_PER_LITRE, utils/fuel.js).
  {
    file: 'aircraft-flagships.html',
    find: 'base fuel price of $1.20/litre',
    replace: 'base fuel price of $1.45/litre',
  },
  {
    file: 'aircraft-freighters.html',
    find: 'base fuel price of $1.20/litre',
    replace: 'base fuel price of $1.45/litre',
  },
  {
    file: 'aircraft-narrow-body.html',
    find: 'base fuel price of $1.20/litre',
    replace: 'base fuel price of $1.45/litre',
  },
  {
    file: 'aircraft-regional-jets.html',
    find: 'base fuel price of $1.20/litre',
    replace: 'base fuel price of $1.45/litre',
  },
  {
    file: 'aircraft-turboprops.html',
    find: 'base fuel price of $1.20/litre',
    replace: 'base fuel price of $1.45/litre',
  },
  {
    file: 'aircraft-wide-body.html',
    find: 'base fuel price of $1.20/litre',
    replace: 'base fuel price of $1.45/litre',
  },
  // The six range patches (A350-900, 777X-8, 777-8F) were dropped on 2026-11-09:
  // the shared pages were regenerated with those figures, so the patches no
  // longer matched anything and only printed "content patch missed".
];

function rebrand(html) {
  let s = html;
  // 1. Domain: canonicals, og:url, sitemap refs all move to this site.
  s = s.replace(/(?:www\.)?tailwindsairlinegame\.com/g, DOMAIN);
  // 2. Palette (hex values appear in inline <style> blocks and style attrs).
  for (const [from, to] of PALETTE) s = s.replaceAll(from, to).replaceAll(from.toUpperCase(), to);
  // 3. Brand name — capital-T word only, so lowercase asset filenames like
  //    /tailwinds-mark-color.png keep pointing at the shared art they name.
  s = s.replace(/\bTailwinds\b/g, 'Headwinds');
  // 4. "Play" links point at the app, not the landing page.
  s = s.replace(/<a class="link" href="\/">Play<\/a>/g, '<a class="link" href="/play">Play</a>');
  s = s.replace(/class="cta" href="\/"/g, 'class="cta" href="/play"');
  // 5. Footer cross-link back to the solo game. The optional group also strips
  //    the reverse "Multiplayer: Headwinds" link the synced Tailwinds info pages
  //    now carry, so the live Headwinds pages never link to themselves.
  s = s.replace(
    /© Headwinds — free to play in your browser\.(?:\s*Multiplayer:\s*<a\b[^>]*>Headwinds<\/a>\.)?/g,
    '© Headwinds — multiplayer, free in your browser. Solo game: <a href="https://www.tailwindsairlinegame.com" target="_blank" rel="noopener noreferrer">Tailwinds</a>.'
  );
  return s;
}

// Surface the Headwinds-only Rules page in the shared nav + footer of EVERY page.
// The Rules page is multiplayer-specific (it has no Tailwinds counterpart), so
// the link can't live in the synced root public/ pages — it's injected here at
// build time instead. Idempotent: rules.html already carries its own links, and
// re-runs start from a clean OUT, so nothing double-links. A page missing the
// FAQ anchor simply keeps the link it does have.
function injectRulesLink(html) {
  if (html.includes('href="/rules.html"')) return html;   // e.g. rules.html itself
  let s = html;
  // Top nav (class="link") — Rules sits after FAQ, before Play.
  s = s.replace(
    '<a class="link" href="/faq.html">FAQ</a>',
    '<a class="link" href="/faq.html">FAQ</a>\n      <a class="link" href="/rules.html">Rules</a>',
  );
  // Footer list (plain anchors) — Rules after FAQ.
  s = s.replace(
    '<a href="/faq.html">FAQ</a>',
    '<a href="/faq.html">FAQ</a>\n      <a href="/rules.html">Rules</a>',
  );
  return s;
}

// Link the public world pages (/worlds — live standings, rendered by
// api/worlds.mjs) from every page. This is the one page on the site that shows
// the product itself — real people running real airlines — to a visitor who
// has not signed in, and it only counts if a reviewer or a crawler can reach it
// from wherever they land. Worlds sits after Rules, before Play. Idempotent by
// the same rule as injectRulesLink: a page that already links /worlds (the
// landing page, play.html and the world pages themselves) is left alone.
function injectWorldsLink(html) {
  if (html.includes('href="/worlds"')) return html;
  let s = html;
  s = s.replace(
    '<a class="link" href="/rules.html">Rules</a>',
    '<a class="link" href="/rules.html">Rules</a>\n      <a class="link" href="/worlds">Worlds</a>',
  );
  s = s.replace(
    '<a href="/rules.html">Rules</a>',
    '<a href="/rules.html">Rules</a>\n      <a href="/worlds">Worlds</a>',
  );
  return s;
}

// Link the Ko-fi support page from every page's nav and footer. support.html is
// a hand-written Headwinds page (apps/headwinds-web/pages/support.html) with a
// Tailwinds counterpart of its own, so the LINK can't live in the synced root
// public/ pages — same reasoning as injectRulesLink above, and same idempotence:
// the page already carries its own links, and re-runs start from a clean OUT.
//
// Placement is deliberate. In the nav it goes LAST, after Rules/Worlds and
// before Play: an ask should never outrank the way into the game. In the footer
// it sits next to Contact, which is where someone already goes looking for the
// person behind a free game.
function injectSupportLink(html) {
  if (html.includes('href="/support.html"')) return html;   // e.g. support.html itself
  let s = html;
  // Top nav — immediately before the Play button, whichever form it takes.
  for (const play of ['<a class="link" href="/play">Play</a>', '<a class="link" href="/">Play</a>']) {
    if (s.includes(play)) {
      s = s.replace(play, '<a class="link" href="/support.html">Support</a>\n      ' + play);
      break;
    }
  }
  // Footer list — after Contact.
  s = s.replace(
    '<a href="/contact.html">Contact</a>',
    '<a href="/contact.html">Contact</a>\n      <a href="/support.html">Support</a>',
  );
  return s;
}

// Link the community — Discord and the shared r/HeadwindsTailwinds subreddit —
// from every page's footer. Most hand-written and synced pages had no community
// link in the footer at all; the landing and play.html carry theirs by hand.
// Goes after Support (injectSupportLink runs first), else after Contact.
// Idempotent: a link the footer already has is skipped.
const DISCORD_URL = 'https://discord.com/invite/B7zP8X3YGm';
const REDDIT_URL = 'https://www.reddit.com/r/HeadwindsTailwinds/';
const COMMUNITY_LINKS = [
  [DISCORD_URL, 'Discord'],
  [REDDIT_URL, 'Reddit'],
];
function injectCommunityLinks(html) {
  return html.replace(/<footer class="site">[\s\S]*?<\/footer>/, (footer) => {
    const missing = COMMUNITY_LINKS.filter(([url]) => !footer.includes(`href="${url}"`));
    if (!missing.length) return footer;
    const after = ['<a href="/support.html">Support</a>', '<a href="/contact.html">Contact</a>'].find((x) => footer.includes(x));
    if (!after) return footer;
    return footer.replace(after, after + missing.map(([url, label]) => `\n      <a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`).join(''));
  });
}

// Link EVERY guide from every page's footer. Until 2026-11-10 the footers listed
// How to Play, Strategy, Aircraft, Glossary and FAQ only: hub strategy, route
// economics, fleet planning and competition & alliances were reachable from
// neither the landing page nor any footer, only from links inside other guides.
// Google had crawled such pages on Tailwinds and declined to index them. The
// links go in after Strategy, inside the footer only (the same anchor text can
// appear in a page's prose). Idempotent: a link the footer already has is skipped.
const FOOTER_GUIDES = [
  ['hub-strategy.html', 'Hub Strategy'],
  ['route-economics.html', 'Route Economics'],
  ['fleet-planning.html', 'Fleet Planning'],
  ['competition-and-alliances.html', 'Competition &amp; Alliances'],
];
// Articles explain real aviation with the game's data. They are linked from every
// footer after the guides (after the comparison page where a footer has one).
const FOOTER_ARTICLES = [
  ['airline-alliances-explained.html', 'How Airline Alliances Work'],
  ['airport-slots-explained.html', 'Airport Slots Explained'],
];
function injectArticleLinks(html) {
  return html.replace(/<footer class="site">[\s\S]*?<\/footer>/, (footer) => {
    const missing = FOOTER_ARTICLES.filter(([file]) => !footer.includes(`href="/${file}"`));
    if (!missing.length) return footer;
    const after = ['<a href="/best-airline-management-games.html">Best Airline Games</a>', '<a href="/competition-and-alliances.html">Competition &amp; Alliances</a>'].find((a) => footer.includes(a));
    if (!after) return footer;
    return footer.replace(after, after + missing.map(([file, label]) => `\n      <a href="/${file}">${label}</a>`).join(''));
  });
}

function injectGuideLinks(html) {
  return html.replace(/<footer class="site">[\s\S]*?<\/footer>/, (footer) => {
    const anchor = '<a href="/strategy.html">Strategy</a>';
    const missing = FOOTER_GUIDES.filter(([file]) => !footer.includes(`href="/${file}"`));
    if (!missing.length || !footer.includes(anchor)) return footer;
    return footer.replace(anchor, anchor + missing.map(([file, label]) => `\n      <a href="/${file}">${label}</a>`).join(''));
  });
}

// Put the Headwinds logo mark + teal wordmark in the header of EVERY page.
// The shared info pages (synced from Tailwinds) and the hand-written Headwinds
// pages both ship a text-only brand link — only the landing page (the app's own
// index.html) carries the mark. This makes the whole site consistent with it.
// Every generated page uses the identical `.brand` markup and CSS rule, so a
// single string swap covers all of them. Idempotent: after the swap the source
// strings are gone, and re-runs start from a clean OUT. Uses the literal teal
// hex (#38c9b4) rather than a CSS var because the shared pages name their accent
// var `--gold` (holding teal post-rebrand) while the hand-written pages use
// `--teal` — the hex works on both without depending on either name.
function injectBrandLogo(html) {
  let s = html;
  // 1. Restyle the brand link: horizontal lockup, mark sized to the wordmark,
  //    wordmark in Headwinds teal. Links stay on one line; on tablets and
  //    phones the less-used ones step out of the bar (all are in the footer)
  //    instead of the nav wrapping onto a second line (Dec 2026).
  s = s.replace(
    'nav.site .brand { font-family:\'Space Grotesk\',sans-serif; font-weight:700; font-size:1.15rem; color:var(--text); text-decoration:none; margin-right:auto; }',
    'nav.site .brand { display:inline-flex; align-items:center; gap:9px; font-family:\'Space Grotesk\',sans-serif; font-weight:700; font-size:1.15rem; letter-spacing:0.5px; color:#38c9b4; text-decoration:none; margin-right:auto; }\n    nav.site .brand img { height:28px; width:auto; display:block; }\n    nav.site a.link { white-space:nowrap; }\n    @media (max-width: 860px) { nav.site a.link[href="/aircraft.html"], nav.site a.link[href="/glossary.html"], nav.site a.link[href="/rules.html"] { display:none; } }\n    @media (max-width: 640px) { nav.site a.link[href="/strategy.html"], nav.site a.link[href="/faq.html"], nav.site a.link[href="/support.html"] { display:none; } }\n    @media (max-width: 440px) { nav.site a.link[href="/worlds"] { display:none; } nav.site { gap:16px; } }',
  );
  // 2. The Headwinds logo (wordmark with its wind swirls; Frederik B., Dec 2026)
  //    in place of the text. It names the link itself (alt="Headwinds").
  //    879x166 art (trimmed viewBox) → 148x28.
  s = s.replace(
    '<a class="brand" href="/">Headwinds</a>',
    '<a class="brand" href="/"><img src="/headwinds-wordmark.svg" alt="Headwinds" width="148" height="28" /></a>',
  );
  return s;
}

// The logo and UI design credit at the foot of EVERY page (Dec 2026), as the
// landing and the game carry it. Idempotent: a footer that has it is skipped.
const DESIGN_CREDIT = 'Logo Designs and UI Design support by Frederik B.';
function injectDesignCredit(html) {
  if (html.includes(DESIGN_CREDIT)) return html;
  return html.replace(/<footer class="site">[\s\S]*?<\/footer>/, (footer) => footer.replace(/<\/footer>$/,
    `  <p class="footcredit" style="max-width:880px;margin:0 auto;padding:0 24px 24px;color:var(--muted, #8b9099);font-size:0.8rem;">${DESIGN_CREDIT}</p>\n  </footer>`));
}


// Vercel Web Analytics on EVERY generated page. The tracking script route
// (/_vercel/insights/*) is added to the deployment by Vercel once Analytics is
// enabled on the project — without this tag no data is ever collected. The Vite
// entry pages (index.html, play.html) carry the same snippet directly; this
// covers the rebranded + hand-written info pages. Idempotent: skips any page
// that already has it.
// Open Graph + Twitter card meta on every generated page (rebranded + overrides).
// og:url always points at THIS domain — even on cross-canonicaled pages, because
// canonical is a signal for Google while og describes the Headwinds link people
// actually paste into Discord/Reddit. Idempotent: skips pages carrying og:title.
const OG_WEBSITE = new Set(['about.html', 'contact.html', 'privacy.html', 'terms.html', 'faq.html', 'rules.html']);
function injectSocialMeta(html, file) {
  if (html.includes('property="og:title"')) return html;
  const t = html.match(/<title>([\s\S]*?)<\/title>/);
  const d = html.match(/<meta name="description" content="([^"]*)"/);
  if (!t || !d || !html.includes('</head>')) return html;
  const title = t[1].trim().replace(/"/g, '&quot;');
  const type = OG_WEBSITE.has(file) ? 'website' : 'article';
  const block = `  <meta property="og:title" content="${title}" />
  <meta property="og:description" content="${d[1]}" />
  <meta property="og:type" content="${type}" />
  <meta property="og:url" content="https://${DOMAIN}/${file}" />
  <meta property="og:image" content="https://${DOMAIN}/og-image.png" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta name="twitter:card" content="summary_large_image" />
`;
  return html.replace('</head>', block + '</head>');
}

// Tailwinds-only editorial, stripped on the way in.
//
// The six aircraft category guides are generated in the Tailwinds repo
// (tools/generate-aircraft-pages.mjs) and synced here inside root public/. That
// generator wraps its hand-written "which of these to actually fly" section in
// TW-ONLY markers because the prose is single-player advice — fare wars with AI
// carriers, cash-constrained openings — and because publishing the same
// editorial on both domains is exactly the duplication that got these pages
// into trouble in the first place (see the CROSS_CANONICAL history above).
//
// Headwinds replaces it with its own multiplayer section from
// apps/headwinds-web/sections/, injected further down. Removing the markers
// here without adding a section leaves the page thinner, so keep the two in
// step: every page that carries a TW-ONLY block should have a section file.
const TW_ONLY = /[ \t]*<!-- TW-ONLY:START -->[\s\S]*?<!-- TW-ONLY:END -->\n?/g;

function stripTailwindsOnly(html, f) {
  if (!html.includes('TW-ONLY:START')) return html;
  const out = html.replace(TW_ONLY, '');
  if (out.includes('TW-ONLY:START') || out.includes('TW-ONLY:END')) {
    console.warn(`  \u26a0 ${f}: unbalanced TW-ONLY markers — Tailwinds-only prose may have shipped to this domain`);
  }
  return out;
}

// Google AdSense on EVERY generated page. Two parts, and BOTH are required:
// the google-adsense-account meta (site verification / ownership) and the
// adsbygoogle.js loader (what actually serves an ad). Until 2026-08-22 this
// domain carried the meta tag on exactly two pages and the loader on none, so
// there was no ad code anywhere on the site for a reviewer to find — which is
// part of why AdSense kept answering "Low value content". Tailwinds puts both
// on every public page; this mirrors it. Idempotent: skips a page that already
// has the loader, so a synced Tailwinds page arriving with its own tags is left
// alone rather than double-tagged.
const ADSENSE_CLIENT = 'ca-pub-5123198950074938';
const ADSENSE_SNIPPET = `  <meta name="google-adsense-account" content="${ADSENSE_CLIENT}" />
  <script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${ADSENSE_CLIENT}" crossorigin="anonymous"></script>
`;
function injectAdSense(html) {
  if (html.includes('adsbygoogle.js?client=')) return html;
  if (!html.includes('</head>')) { console.warn('  \u26a0 no </head> found; AdSense snippet not injected'); return html; }
  const meta = `  <meta name="google-adsense-account" content="${ADSENSE_CLIENT}" />\n`;
  const snippet = html.includes('google-adsense-account') ? ADSENSE_SNIPPET.replace(meta, '') : ADSENSE_SNIPPET;
  return html.replace('</head>', `${snippet}</head>`);
}

const ANALYTICS_SNIPPET = `  <!-- Vercel Web Analytics -->
  <script>
    window.va = window.va || function () { (window.vaq = window.vaq || []).push(arguments); };
  </script>
  <script defer src="/_vercel/insights/script.js"></script>
`;
function injectAnalytics(html) {
  if (html.includes('/_vercel/insights/script.js')) return html;
  if (!html.includes('</head>')) { console.warn('  \u26a0 no </head> found; analytics snippet not injected'); return html; }
  return html.replace('</head>', `${ANALYTICS_SNIPPET}</head>`);
}

// ── build ─────────────────────────────────────────────────────────────────────
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

let copied = 0, branded = 0, patchMisses = 0, metaMisses = 0;
for (const f of readdirSync(SRC)) {
  if (EXCLUDE.has(f) || isJunk(f) || statSync(path.join(SRC, f)).isDirectory()) continue;
  if (f.endsWith('.html')) {
    let html = stripTailwindsOnly(rebrand(readFileSync(path.join(SRC, f), 'utf8')), f);
    for (const p of CONTENT_PATCHES) {
      if (p.file !== f) continue;
      if (html.includes(p.find)) {
        html = html.replaceAll(p.find, p.replace);
      } else {
        patchMisses++;
        console.warn(`  ⚠ content patch missed in ${f}: "${p.find.slice(0, 60)}…"\n    (Tailwinds likely rewrote this passage — update CONTENT_PATCHES in tools/headwinds-public.mjs)`);
      }
    }
    // Own title + description where the page shares a generator with Tailwinds.
    // Runs before injectSocialMeta(), which reads <title> for the og:title.
    if (META[f]) {
      const { title, description } = META[f];
      const t = html.replace(/<title>[\s\S]*?<\/title>/, `<title>${title}</title>`);
      if (t === html) { metaMisses++; console.warn(`  ⚠ meta override missed in ${f}: no <title> tag`); }
      html = t.replace(/(<meta name="description" content=")[\s\S]*?(" \/>)/, `$1${description}$2`);
      if (html === t) { metaMisses++; console.warn(`  ⚠ meta override missed in ${f}: no <meta name="description"> tag`); }
    }
    if (CROSS_CANONICAL.has(f)) {
      const self = `<link rel="canonical" href="https://${DOMAIN}/${f}" />`;
      if (html.includes(self)) {
        html = html.replace(self, `<link rel="canonical" href="https://www.tailwindsairlinegame.com/${f}" />`);
      } else {
        console.warn(`  \u26a0 cross-canonical missed in ${f}: self-canonical tag not found`);
      }
    }
    writeFileSync(path.join(OUT, f), html);
    branded++;
  } else {
    copyFileSync(path.join(SRC, f), path.join(OUT, f));
    copied++;
  }
}

// Static asset trees that ship as-is. The loop above takes top-level files
// only (the shared pages and icons); these directories are copied whole.
//   tiles/bluemarble/ — the self-hosted NASA satellite basemap (mapCore.js).
// tiles/ is the satellite map; img/guide/ holds the screenshots in the guide pages;
// livery/ is the aircraft side views the livery editor paints (engine
// data/liveryTemplatesPack.js) — without it every template 404s.
const ASSET_DIRS = ['tiles', 'img', 'livery'];
let assetFiles = 0;
for (const d of ASSET_DIRS) {
  if (d === 'tiles' && process.argv.includes('--no-tiles')) continue; // 5,000 map tiles no page check needs
  const from = path.join(SRC, d);
  if (!existsSync(from)) { console.warn(`  \u26a0 ${d}/ missing from public/ — the satellite map would draw nothing`); continue; }
  cpSync(from, path.join(OUT, d), { recursive: true });
  const count = (dir) => readdirSync(dir).reduce((n, f) => n + (statSync(path.join(dir, f)).isDirectory() ? count(path.join(dir, f)) : 1), 0);
  assetFiles += count(from);
}

// Headwinds brand art (overwrites the recolorable shared bits: favicons, icons).
let brandFiles = 0;
if (existsSync(BRAND)) {
  for (const f of readdirSync(BRAND)) {
    if (isJunk(f)) continue;
    copyFileSync(path.join(BRAND, f), path.join(OUT, f));
    brandFiles++;
  }
}

// Hand-written Headwinds pages replace their rebranded counterparts wholesale.
let overrides = 0;
if (existsSync(PAGES)) {
  for (const f of readdirSync(PAGES)) {
    if (isJunk(f)) continue;
    copyFileSync(path.join(PAGES, f), path.join(OUT, f));
    overrides++;
  }
}

// Headwinds-only sections injected into the shared aircraft category guides.
// Runs AFTER the pages/ overlay so a full override always wins over a section,
// and before the link/meta pass so injected prose gets the same treatment.
let sectioned = 0, sectionMisses = 0;
if (existsSync(SECTIONS)) {
  for (const f of readdirSync(SECTIONS)) {
    if (isJunk(f) || !f.endsWith('.html')) continue;
    const target = path.join(OUT, f);
    if (!existsSync(target)) {
      sectionMisses++;
      console.warn(`  ⚠ section ${f}: no such page in ${path.relative(HW, OUT)}/ — rename the section file to match its page`);
      continue;
    }
    const html = readFileSync(target, 'utf8');
    const at = html.indexOf(SECTION_ANCHOR);
    if (at === -1) {
      sectionMisses++;
      console.warn(`  ⚠ section ${f}: anchor "${SECTION_ANCHOR.trim()}" not found — the page's markup changed upstream; update SECTION_ANCHOR in tools/headwinds-public.mjs`);
      continue;
    }
    const block = readFileSync(path.join(SECTIONS, f), 'utf8').trim();
    writeFileSync(target, `${html.slice(0, at)}${block}\n\n${html.slice(at)}`);
    sectioned++;
  }
}

// Inject the Rules link across every generated page (rebranded + overlaid).
// Runs after overlays land in OUT so hand-written Headwinds pages get it too.
let linked = 0;
for (const f of readdirSync(OUT)) {
  if (!f.endsWith('.html')) continue;
  const p = path.join(OUT, f);
  const before = readFileSync(p, 'utf8');
  const after = injectSocialMeta(injectAdSense(injectAnalytics(injectDesignCredit(injectBrandLogo(injectArticleLinks(injectGuideLinks(injectCommunityLinks(injectSupportLink(injectWorldsLink(injectRulesLink(before)))))))))), f);
  if (after !== before) { writeFileSync(p, after); linked++; }
}

// Split the devlog into dated pages. The source is still one hand-written page
// (apps/headwinds-web/pages/devlog.html); by now it has the site's nav, footer
// and tags, so it doubles as the template for every page made from it.
const SITE = `https://${DOMAIN}`;
const devlogSource = readFileSync(path.join(OUT, 'devlog.html'), 'utf8');
const devlog = devlogPages(devlogSource, SITE);
mkdirSync(path.join(OUT, 'devlog'), { recursive: true });
for (const [rel, html] of devlog.files) writeFileSync(path.join(OUT, rel), html);

// The landing page's "Latest updates" block comes from the same entries. A real
// build (no --out) brings apps/headwinds-web/index.html up to date before Vite
// reads it; commit the change it makes. tools/site-pages-test.mjs fails when the
// committed block is stale.
if (!CUSTOM_OUT) {
  const landingPath = path.join(APP, 'index.html');
  const landing = readFileSync(landingPath, 'utf8');
  const fresh = withLatest(landing, devlogSource);
  if (fresh !== landing) {
    writeFileSync(landingPath, fresh);
    console.log('headwinds-public: refreshed the Latest updates block in apps/headwinds-web/index.html — commit it');
  }
}

// Each page's real "last updated" date, from the committed record. Runs last, so
// it covers rebranded, hand-written and devlog pages alike.
const pageDates = readManifest();
const builtPages = listBuilt(OUT);
const dateOf = {};
for (const rel of builtPages) {
  const p = path.join(OUT, rel);
  const before = readFileSync(p, 'utf8');
  dateOf[rel] = dateFor(pageDates, rel, before);
  const after = applyDate(before, dateOf[rel]);
  if (after !== before) writeFileSync(p, after);
}

// PWA manifest — Headwinds identity, app lives at /play.
writeFileSync(path.join(OUT, 'manifest.webmanifest'), JSON.stringify({
  name: 'Headwinds — Multiplayer Airline Management',
  short_name: 'Headwinds',
  description: 'Build an airline against real people in persistent shared worlds. The multiplayer companion to Tailwinds.',
  start_url: '/play',
  scope: '/',
  display: 'standalone',
  orientation: 'any',
  background_color: '#0b0e13',
  theme_color: '#0b0e13',
  icons: [
    { src: '/pwa-icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/pwa-icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/pwa-icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
}, null, 2) + '\n');

// robots.txt + sitemap.xml for this domain.
// Two sitemaps: the static one written below, and /sitemap-worlds.xml, served
// by api/sitemap-worlds.mjs, which lists every public world page — those come
// and go with seasons, so a build-time list would be stale within weeks.
writeFileSync(path.join(OUT, 'robots.txt'), `User-agent: *\nAllow: /\n\nSitemap: https://${DOMAIN}/sitemap.xml\nSitemap: https://${DOMAIN}/sitemap-worlds.xml\n`);
// llms.txt for this domain — a plain-language map of the site for AI crawlers/agents.
writeFileSync(path.join(OUT, 'llms.txt'), `# Headwinds — Multiplayer Airline Management Game

> Headwinds is a free, browser-based multiplayer airline management game. Persistent shared worlds run on a server clock 24/7, and every rival airline is a real player — no AI carriers. Build routes across 2,000+ real airports with 190+ real aircraft, found player-run alliances, and compete to top the final standings, ranked on average weekly net profit. Built on the same engine as the solo game Tailwinds (https://www.tailwindsairlinegame.com).

Headwinds is free to play at https://${DOMAIN}/ — sign in with Google, Discord or an email link and join a world.

## Start here

- [How to Play](https://${DOMAIN}/how-to-play.html): joining a world, first aircraft, first routes
- [Fair Play Rules](https://${DOMAIN}/rules.html): multiplayer conduct, multi-accounting, enforcement
- [About](https://${DOMAIN}/about.html): what the game simulates and how it was made

## Guides

- [Strategy Guide](https://${DOMAIN}/strategy.html): competing against real players
- [Route Economics](https://${DOMAIN}/route-economics.html): demand, fares, and contested routes
- [Hub Strategy](https://${DOMAIN}/hub-strategy.html): building connecting banks under competition
- [Competition & Alliances](https://${DOMAIN}/competition-and-alliances.html): rivalry, diplomacy, player alliances
- [Glossary](https://${DOMAIN}/glossary.html): airline and multiplayer terms

## Aviation explained

- [How Airline Alliances Work](https://${DOMAIN}/airline-alliances-explained.html): Star Alliance, Oneworld and SkyTeam, codeshares and joint ventures, and player-founded alliances in Headwinds
- [Airport Slots Explained](https://${DOMAIN}/airport-slots-explained.html): how the busiest airports ration flights, the 80/20 rule, slot prices, and gate scarcity in Headwinds

## Comparisons

- [Best Multiplayer Airline Management Games in 2026](https://${DOMAIN}/best-airline-management-games.html): honest comparison of Headwinds, AirwaySim, AirlineSim, Airline Manager 4, Airline Mogul, and Tailwinds

## Updates

- [Devlog](https://${DOMAIN}/devlog.html): player-facing changelog
`);
const today = new Date().toISOString().slice(0, 10);
// /play used to be excluded here as "the JS app shell — thin, low-value to
// index". That was true of a 1,247-byte <div id="root"> and it is no longer:
// apps/headwinds-web/play.html now carries the site nav, a real description of
// what a world is and how a season runs, and the footer, all outside #root and
// so present before any JavaScript runs. Leaving the game's own URL out of the
// sitemap while it is the page every player uses is what made this site look
// like a landing page with no product behind it.
//
// Cross-canonicaled pages stay out of the sitemap — a sitemap should only list
// URLs whose canonical is on this domain.
//
// <lastmod> is each page's own date (see the dates step above), never the build
// date: stamping every URL with today on every deploy told Google nothing. The
// landing page and /play are dated from their source files; /worlds is live
// standings and really does change daily.
const pages = ['', 'play', 'worlds', ...builtPages.filter((f) => !CROSS_CANONICAL.has(f))];
const prio = (p) => p === '' ? '1.0' : p === 'play' ? '0.9' : p === 'worlds' ? '0.8' : p.startsWith('devlog/') ? '0.5' : /^(how-to-play|strategy|devlog|rules|best-)/.test(p) ? '0.8' : '0.6';
const lastmod = (p) =>
  p === '' ? (pageDates['index.html'] || {}).updated || todayIso()
  : p === 'play' ? (pageDates['play.html'] || {}).updated || todayIso()
  : p === 'worlds' ? today
  : dateOf[p];
writeFileSync(path.join(OUT, 'sitemap.xml'),
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
  pages.map((p) => `  <url>\n    <loc>https://${DOMAIN}/${p}</loc>\n    <lastmod>${lastmod(p)}</lastmod>\n    <changefreq>${p === 'worlds' ? 'hourly' : 'monthly'}</changefreq>\n    <priority>${prio(p)}</priority>\n  </url>`).join('\n') +
  `\n</urlset>\n`);

console.log(`headwinds-public: ${branded} pages rebranded, ${overrides} overridden, ${sectioned} sectioned, ${copied} assets copied, ${assetFiles} tile/asset files, ${brandFiles} brand files, ${linked} pages Rules/Worlds-linked${patchMisses ? `, ${patchMisses} content patch(es) MISSED` : ''}${sectionMisses ? `, ${sectionMisses} section insert(s) MISSED` : ''}${metaMisses ? `, ${metaMisses} meta override(s) MISSED` : ''} → ${path.relative(HW, OUT)}/`);
