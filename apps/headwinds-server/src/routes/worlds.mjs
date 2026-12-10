// /worlds — browse, view, create, join, and leave worlds.
import { aiCountsFor } from '../lib/aiAirlines.mjs';
import { requireAuth, requireAdmin, optionalAccount, isAdmin } from '../auth.mjs';
import { prisma } from '../db.mjs';
import { createWorld, joinWorld } from '../lib/worldService.mjs';
import { restartAirline, MAX_RESTARTS } from '../lib/restartService.mjs';
import { listClaimable, takeOverAirline, INACTIVE_TAKEOVER_DAYS } from '../lib/takeoverService.mjs';
import { isDevEmail, isAiEmail } from '../lib/humanRivals.mjs';
import { logoPathOf, tailPathOf } from '../lib/logoColumn.mjs';
// The public-move allowlist and payload scrubber are shared with the news feed
// (lib/newsService.mjs) — one definition of "what a rival may see", not two.
import { publicPayload, isPublicDecision } from '../lib/publicDecisions.mjs';
// Private worlds are members-only on every per-world READ, not just in the lobby.
import { assertWorldReadable, mayReadWorld, isWorldMember, mayUseSupporterWorld, isOwner } from '../lib/access.mjs';
import { RIVAL_PROFILE_SELECT, loadRivalProfileState } from '../lib/rivalProfile.mjs';
import { normalizeCareer, publicCareer } from '../lib/career.mjs';
import { allianceStandings } from '@tailwinds/engine/data/eventRules.js';
import { buildNews } from '../lib/newsService.mjs';
import { allow } from '../lib/rateLimit.mjs';
// Signed-out visitors see airlines, never the people behind them.
import { forViewer } from '../lib/publicView.mjs';

// Join/leave are rare, deliberate actions — 20 per minute per account is far
// above any real use and stops join/leave churn from spamming inserts/deletes.
const MEMBERSHIP_LIMIT   = 20;
const MEMBERSHIP_WINDOWMS = 60_000;
import {
  serializeWorld, serializeAirline,
  MIN_LENGTH_YEARS, MAX_LENGTH_YEARS, MIN_WEEKS_PER_DAY, MAX_WEEKS_PER_DAY,
  MIN_STARTING_CAPITAL, MAX_STARTING_CAPITAL, MIN_DEMAND_MULT, MAX_DEMAND_MULT,
  WORLD_STAGES, DEFAULT_WORLD_STAGE, MIN_START_YEAR, MAX_START_YEAR,
  PASSWORD_MIN_LENGTH, PASSWORD_MAX_LENGTH, validatePassword,
  rankingSinceOf, worldTotalWeeks, MIN_EVENT_LENGTH_YEARS, EVENT_NAME_MAX_LENGTH, eventOf,
  eventRulesOfWorld, normalizeEventInput,
} from '../lib/worldConfig.mjs';
import { compareStandings, finalStretchOf, RANKING_WINDOW_WEEKS } from '@tailwinds/engine/utils/standings.js';
import { weeksFlownOf } from '../lib/liveStats.mjs';

export default async function worldRoutes(fastify) {
  // ── List public worlds (with optional tier filters) ───────────────────────
  fastify.get('/worlds', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['LOBBY', 'RUNNING', 'ENDED', 'ARCHIVED'] },
          length: { type: 'integer', minimum: MIN_EVENT_LENGTH_YEARS, maximum: MAX_LENGTH_YEARS },
          pace: { type: 'integer', minimum: MIN_WEEKS_PER_DAY, maximum: MAX_WEEKS_PER_DAY },
        },
      },
    },
  }, async (request) => {
    const { status, length, pace } = request.query;
    const where = {
      visibility: 'PUBLIC',
      status: status ?? { in: ['LOBBY', 'RUNNING'] },
      ...(length ? { lengthYears: length } : {}),
      ...(pace ? { weeksPerDay: pace } : {}),
    };
    const worlds = await prisma.world.findMany({
      where,
      // Seats are held by the living: bankrupt and abandoned airlines are out of
      // the game (and out of the standings), so they neither pad the lobby's
      // player count nor block a newcomer from joining.
      include: { _count: { select: { airlines: { where: { status: 'ACTIVE' } } } } },
      // Concluded seasons read best newest-ended first; live worlds newest-started.
      orderBy: status === 'ENDED' ? { endedAt: 'desc' } : { startedAt: 'desc' },
      take: 100,
    });
    // Concluded-seasons list (hall of fame): stamp each world with its champion,
    // read from the durable world_ended news row in one batched query. Only for
    // an explicit ENDED request, so the live lobby list pays nothing.
    let championByWorld = new Map();
    if (status === 'ENDED' && worlds.length > 0) {
      const rows = await prisma.worldNews.findMany({
        where: { worldId: { in: worlds.map((w) => w.id) }, kind: 'world_ended' },
        select: { worldId: true, payload: true },
      });
      championByWorld = new Map(rows.map((r) => [r.worldId, r.payload?.championName ?? null]));
    }
    // Live EVENT worlds, listed for everyone in the lobby's Events section even
    // though they are private (Dave, 2026-10-17: "why can't I see my event
    // worlds in my central worlds list?"). Only the card: joining still needs
    // the code and the standings stay members-only (GET /worlds/:id). Kept OUT
    // of `worlds`, which the public pages and the sitemap also read.
    let events;
    if (!status && !length && !pace) {
      const privateLive = await prisma.world.findMany({
        where: { visibility: 'PRIVATE', ownerAccountId: null, status: { in: ['LOBBY', 'RUNNING'] } },
        include: { _count: { select: { airlines: { where: { status: 'ACTIVE' } } } } },
        orderBy: { createdAt: 'desc' },
        take: 50,
      });
      const eventWorlds = privateLive.filter((w) => eventOf(w.tickConfig));
      const aiInEvents = await aiCountsFor(prisma, eventWorlds);
      events = eventWorlds.map((w) => serializeWorld(w, { playerCount: w._count.airlines, aiCount: aiInEvents.get(w.id) ?? 0 }));
    }
    const aiIn = await aiCountsFor(prisma, worlds);
    return {
      worlds: worlds.map((w) => ({
        ...serializeWorld(w, { playerCount: w._count.airlines, aiCount: aiIn.get(w.id) ?? 0 }),
        ...(status === 'ENDED' ? { champion: championByWorld.get(w.id) ?? null } : {}),
      })),
      ...(events ? { events } : {}),
    };
  });

  // ── World detail + standings ──────────────────────────────────────────────
  fastify.get('/worlds/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  }, async (request, reply) => {
    const world = await prisma.world.findUnique({
      where: { id: request.params.id },
      // Seats are held by the living: bankrupt and abandoned airlines are out of
      // the game (and out of the standings), so they neither pad the lobby's
      // player count nor block a newcomer from joining.
      include: { _count: { select: { airlines: { where: { status: 'ACTIVE' } } } } },
    });
    if (!world) return reply.code(404).send({ error: 'No such world' });
    // AI airlines fly here but hold no seat: the card counts people (asks nothing in a world without them).
    const aiCount = (await aiCountsFor(prisma, [world])).get(world.id) ?? 0;

    // ── Private worlds: the CARD is public, the STANDINGS are not ────────────
    // This page is where the join form lives, so a 404 here would make a private
    // world unjoinable from its own invite link (the join code, checked in
    // worldService.joinWorld, is what actually protects entry). What a
    // non-member no longer gets is the standings table — every player's name,
    // hub, cash, market cap, fleet, network size and rank — which was readable
    // by anyone who had ever seen the world id. Every other per-world read
    // (rivals, news, feed, gates, used market) is gated outright.
    const viewer = await optionalAccount(request);
    // The owner of a supporter world counts as a member before their first
    // join (lib/access.mjs mayReadWorld) — the password shows on their page.
    // An ADMIN reads every world in full — standings and join code included —
    // so an operator-run private world (an event, say) can be watched and its
    // code re-found without founding an airline in it.
    const viewerIsMember = viewer
      ? (isAdmin(viewer) || isOwner(world, viewer) || await isWorldMember(prisma, world.id, viewer.id))
      : false;
    if (!mayReadWorld(world, { account: viewer, isMember: viewerIsMember })) {
      return {
        world: serializeWorld(world, { playerCount: world._count.airlines, aiCount, includeJoinCode: false }),
        standings: [],
        private: true,
      };
    }
    // A member of a supporter world whose badge has lapsed: the card, so they
    // can see what they are locked out of and why, but no standings and no
    // password. `supporterLapsed` is what the web client keys its warning on.
    if (!mayUseSupporterWorld(world, viewer, { admin: isAdmin(viewer) })) {
      return {
        world: serializeWorld(world, { playerCount: world._count.airlines, aiCount, includeJoinCode: false }),
        standings: [],
        private: true,
        supporterLapsed: true,
      };
    }

    // Egress-aware: the lobby polls this endpoint, and the state blob is by far
    // the heaviest thing on an airline row — but standings only need two counts
    // from it. Compute those counts IN the database (jsonb_array_length) so the
    // blobs never leave Supabase. OG + DEV badges ride on the ACCOUNT, never the
    // name string; the email is only compared against ADMIN_EMAILS server-side —
    // never emitted.
    const airlines = await prisma.$queryRaw`
      SELECT a.id, a."worldId", a."accountId", a.name, a.hub, a.cash, a."marketCap",
             a.shares, a.svps,
             a."rankScore", a."weeklyProfit", a."netAssets", a."paxWeek",
             a."flightsWeek", a."fleetSize",
             a.week, a.status::text AS status, a."joinedWeek",
             CASE WHEN jsonb_typeof(a.state->'routes') = 'array'
                  THEN jsonb_array_length(a.state->'routes') ELSE 0 END AS routes,
             CASE WHEN jsonb_typeof(a.state->'fleet') = 'array'
                  THEN jsonb_array_length(a.state->'fleet') ELSE 0 END AS fleet,
             acc."isOG" AS og, acc."isSupporter" AS sup, acc.email AS email,
             COALESCE(acc.username, acc."displayName") AS "playerName",
             -- Branding for the logo beside each name: three short strings off
             -- the rival projection (a filled row never touches "state"), and
             -- the uploaded logo as a hash for its cache-forever URL — the same
             -- projection loadRivalRows uses, never the bytes.
             COALESCE(a."rivalState", a.state)->>'logoId'    AS "logoId",
             COALESCE(a."rivalState", a.state)->>'logoColor' AS "logoColor",
             COALESCE(a."rivalState", a.state)->>'logoBg'    AS "logoBg",
             COALESCE(a."rivalState", a.state)->'livery'     AS livery,
             left(md5(a."customLogo"), 12) AS "logoHash",
             left(md5(a."customTail"), 12) AS "tailHash"
      FROM "Airline" a
      JOIN "Account" acc ON acc.id = a."accountId"
      WHERE a."worldId" = ${world.id}
        AND a.status = 'ACTIVE'
      ORDER BY a."rankScore" DESC NULLS LAST, a."svps" DESC
      LIMIT 100`;
    // The SQL order picks the top 100; this puts them in exactly the order the
    // tick ranked them (same comparator, same tie-breaks). A world no
    // post-rework tick has reached — one that ENDED before 2026-10-15, or a
    // running one between the deploy and its next week — keeps the SVPS order
    // its standings were actually decided on.
    const nOrNull = (v) => (v == null ? null : Number(v));
    const legacyRanking = rankingSinceOf(world) == null;
    airlines.sort(legacyRanking
      ? (x, y) => Number(y.svps) - Number(x.svps)
      : (x, y) => compareStandings(
        { rankScore: nOrNull(x.rankScore), netAssets: nOrNull(x.netAssets), name: x.name },
        { rankScore: nOrNull(y.rankScore), netAssets: nOrNull(y.netAssets), name: y.name },
      ));

    // Last week's rank per airline, for the ▲/▼ beside each rank. The tick
    // snapshots the order into Standing at the week it lands on, so this
    // week's rows are at the clock index and last week's one below it — a
    // single indexed read ([worldId, week, rank]) of at most one row per
    // airline. Not across the rankings rework: a rank from before
    // `rankingSince` is an SVPS order, and the move between them is no move.
    const thisWeek = (world.currentYear - 1) * 52 + world.currentWeek;
    const since = rankingSinceOf(world);
    const prevWeek = thisWeek - 1;
    const prevRankById = new Map(
      (since != null && prevWeek < since) || prevWeek < 1 ? [] : (await prisma.standing.findMany({
        where: { worldId: world.id, week: prevWeek },
        select: { airlineId: true, rank: true },
      })).map((r) => [r.airlineId, r.rank]),
    );

    // The fallen are a count, not a list. Nineteen bankrupt rows drowning nine
    // live airlines made a mature world read as a graveyard, and every one of
    // those rows cost a blob detoast on every lobby poll. Your OWN dead airline
    // still reaches you through /me — that is what the restart card reads.
    const fallen = await prisma.airline.count({
      where: { worldId: world.id, NOT: { status: 'ACTIVE' } },
    });

    // Alliance tags for the standings (ACTIVE memberships only).
    const worldAlliances = await prisma.alliance.findMany({
      where: { worldId: world.id },
      include: { members: { where: { status: 'ACTIVE' } } },
    });
    const allianceNameByAirline = new Map();
    for (const al of worldAlliances) {
      for (const m of al.members) allianceNameByAirline.set(m.airlineId, al.name);
    }

    // Last-active per airline: the most recent player decision, one grouped
    // query for the whole world (never per-row). Lets the lobby distinguish a
    // live rival from one that has been coasting on autopilot for weeks. The
    // state blobs stay in Postgres — this touches only the small Decision table.
    const lastMoves = await prisma.decision.groupBy({
      by: ['airlineId'],
      where: { worldId: world.id },
      _max: { createdAt: true },
    });
    const lastMoveByAirline = new Map(
      lastMoves.map((m) => [m.airlineId, m._max.createdAt]),
    );

    // Optional auth: members of a private world get its join code back (so the
    // creator can re-find it to share); everyone else never sees it. Reuses the
    // account resolved for the visibility gate above rather than verifying the
    // token a second time.
    // `airlines` is the ACTIVE list, so a member with a dead airline, and the
    // owner of a supporter world who has not joined yet, come from the gate's
    // answer instead — both are entitled to the code.
    const isMember = viewerIsMember || (viewer ? airlines.some((a) => a.accountId === viewer.id) : false);

    // Season honours roll — served alongside the (now final) standings so the
    // end-of-season screen renders from one fetch. Read from the durable
    // world_ended news row the last tick wrote; null on a world that ended
    // before this feature, in which case the screen falls back to the podium
    // it can derive from standings.
    let seasonAwards = null;
    if (world.status === 'ENDED') {
      const row = await prisma.worldNews.findFirst({
        where: { worldId: world.id, kind: 'world_ended' },
        orderBy: { createdAt: 'desc' },
        select: { payload: true },
      });
      seasonAwards = row?.payload ?? null;
    }

    // Event worlds with "alliances are ranked": the team table, from the same
    // average-weekly-profit figures the airline standings use (engine
    // data/eventRules.js allianceStandings). No alliance = a team of one.
    const evRules = eventRulesOfWorld(world.tickConfig);
    const allianceTable = evRules?.allianceRanking
      ? allianceStandings(airlines.map((a) => ({
        id: a.id, accountId: a.accountId, name: a.name, hub: a.hub,
        playerName: a.playerName ?? null,
        alliance: allianceNameByAirline.get(a.id) ?? null,
        avgProfit: nOrNull(a.rankScore),
      })), { score: evRules.allianceRanking.score })
      : null;

    return forViewer(viewer, {
      world: serializeWorld(world, {
        playerCount: world._count.airlines,
        aiCount,
        includeJoinCode: isMember,
      }),
      ...(allianceTable ? { allianceStandings: allianceTable } : {}),
      seasonAwards,
      // How the standings are ranked, and where the world is in its season —
      // the player list's header reads this. The title goes to the best
      // average weekly net profit over the final 52 weeks.
      ranking: {
        metric: legacyRanking ? 'svps' : 'avgWeeklyNetProfit',
        windowWeeks: RANKING_WINDOW_WEEKS,
        since: rankingSinceOf(world),
        ...finalStretchOf({ totalWeeks: worldTotalWeeks(world), weeksFlown: weeksFlownOf(world) }),
        // The season bar over the standings: weeks flown out of the length.
        totalWeeks: worldTotalWeeks(world),
        weeksFlown: weeksFlownOf(world),
      },
      // How many airlines went bankrupt or walked away here — flavour and fair
      // warning, without parading the corpses.
      fallen,
      standings: airlines.map((a, i) => ({
        rank: i + 1,
        id: a.id,
        worldId: a.worldId,
        // Profile link target (#/players/:accountId) — the raw SQL above has
        // always fetched it; emitting it is what makes names clickable.
        accountId: a.accountId,
        // The player behind the airline — the same name their public profile
        // shows (username ?? displayName). The event ranking needs it to award.
        playerName: a.playerName ?? null,
        name: a.name,
        hub: a.hub,
        cash: Number(a.cash),
        marketCap: Number(a.marketCap),
        shares: Number(a.shares),
        // Per-share shareholder value in dollars — the rank metric until the
        // 2026-10-15 rankings rework; still shown as a stat.
        svps: Number(a.svps) / 10_000,
        // Live standings stats (null until the airline's first tick after the
        // rework). `avgProfit` is what `rank` is ordered by: average weekly
        // net profit over the last 52 weeks.
        avgProfit: nOrNull(a.rankScore),
        weeklyProfit: nOrNull(a.weeklyProfit),
        netAssets: nOrNull(a.netAssets),
        paxWeek: nOrNull(a.paxWeek),
        flightsWeek: nOrNull(a.flightsWeek),
        fleetSize: nOrNull(a.fleetSize),
        week: a.week,
        status: a.status,
        joinedWeek: a.joinedWeek,
        // Public network-size signals for the rivals view (computed in-DB).
        routes: Number(a.routes),
        fleet: Number(a.fleet),
        alliance: allianceNameByAirline.get(a.id) ?? null,
        // Last week's official rank (null: not ranked then — new, or first
        // week after the rework). The client draws the move against `rank`.
        prevRank: prevRankById.get(a.id) ?? null,
        // Logo beside the name (Rankings, season podium): the AirlineLogo
        // fields, with an upload as its /logos URL (lib/logoColumn.mjs).
        logoId: a.logoId ?? 'compass',
        logoColor: a.logoColor ?? null,
        logoBg: a.logoBg ?? null,
        customLogo: logoPathOf(a.id, a.logoHash),
        // Their paint scheme, for the tail fin on the season podium — and an
        // uploaded tail as its /tails URL.
        livery: a.livery ?? null,
        customTail: tailPathOf(a.id, a.tailHash),
        og: a.og === true,
        sup: a.sup === true,
        dev: isDevEmail(a.email),
        ai: isAiEmail(a.email),
        // Most recent player move (null if none yet this generation).
        lastMoveAt: lastMoveByAirline.get(a.id) ?? null,
      })),
    });
  });

  // ── Rival profile: an airline's PUBLIC view ────────────────────────────────
  // What any player (or spectator) can see about a rival: their passenger route
  // network with fares and frequencies and their freight lanes with published
  // rates (public information at any real airport), fleet composition, rank
  // history, and recent visible moves. Never exposes private
  // internals like cash-flow detail, loans, hedges, or marketing budgets.
  fastify.get('/worlds/:id/rivals/:airlineId', {
    schema: {
      params: {
        type: 'object',
        properties: { id: { type: 'string' }, airlineId: { type: 'string' } },
        required: ['id', 'airlineId'],
      },
    },
  }, async (request, reply) => {
    // Explicit column list — see lib/rivalProfile.mjs. This used to be an
    // `include` with no `select`, which dragged the airline's whole ~523 kB
    // state blob out of Postgres on every hit of an endpoint that needed a few
    // kB of it, with no authentication at all.
    const airline = await prisma.airline.findUnique({
      where: { id: request.params.airlineId },
      select: RIVAL_PROFILE_SELECT,
    });
    if (!airline || airline.worldId !== request.params.id) {
      return reply.code(404).send({ error: 'No such airline in this world' });
    }
    // A private world's rivals are visible to its members only.
    const viewer = await optionalAccount(request);
    await assertWorldReadable(prisma, airline.world, viewer);

    // The public half of the blob, projected in Postgres.
    const s = await loadRivalProfileState(prisma, airline.id);

    const routes = (s.routes ?? []).map((r) => {
      const key = [r.origin, r.destination].sort().join('-');
      return {
        origin: r.origin,
        destination: r.destination,
        weeklyFrequency: r.weeklyFrequency ?? 0,
        economyFare: Math.round(s.routePricing?.[key]?.economy ?? r.ticketPrice ?? 0) || null,
      };
    });

    // Freight lanes are public for the same reason passenger schedules are — a
    // freighter turning at a ramp is not a secret. Tonnes carried, load factor
    // and per-lane margin stay private and are deliberately absent.
    const cargoNetwork = (s.cargoRoutes ?? []).map((r) => ({
      origin: r.origin,
      destination: r.destination,
      weeklyFrequency: r.weeklyFrequency ?? 0,
      yieldPrice: r.yieldPrice ?? null,
    }));

    const fleetByType = {};
    for (const a of s.fleet ?? []) {
      fleetByType[a.typeId] = (fleetByType[a.typeId] ?? 0) + 1;
    }

    // Cross-world career badges (Champion / Podium / Veteran / Million flyer /
    // Phoenix). publicCareer recomputes totals + badges from the PUBLIC subset
    // and fails closed on any world it can't resolve, so a championship won in
    // a private world never shows here. Worlds whose visibility the stored blob
    // doesn't carry are resolved by primary key in one query (same pattern as
    // /players/:accountId).
    const storedCareer = normalizeCareer(airline.account?.careerStats);
    const unresolvedWorldIds = Object.values(storedCareer.worlds)
      .filter((w) => w?.visibility == null)
      .map((w) => w.worldId);
    let careerVisibility = new Map();
    if (unresolvedWorldIds.length) {
      const rows = await prisma.world.findMany({
        where: { id: { in: unresolvedWorldIds } },
        select: { id: true, visibility: true },
      });
      careerVisibility = new Map(rows.map((r) => [r.id, r.visibility]));
    }
    const careerBadgeList = publicCareer(airline.account?.careerStats, careerVisibility).badges;

    // A re-founded airline reuses its database row, so its Standing and Decision
    // rows still carry everything the company it replaced ever did. Unfiltered,
    // the rank chart would splice the dead carrier's curve onto the new one
    // (with a gap for the weeks it spent bankrupt) and "recent moves" would
    // attribute its route openings and fleet orders to a player who was not
    // flying at the time. Scope both to this generation. Never restarted →
    // restartedWeek is null → joinedWeek → the whole history, as before.
    const generationStart = airline.restartedWeek ?? airline.joinedWeek ?? 0;

    const [rankHistory, recentDecisions, membership] = await Promise.all([
      prisma.standing.findMany({
        // From the rankings rework on: older ranks were an SVPS order, and a
        // chart spanning the switch would show a jump no airline made.
        where: { worldId: airline.worldId, airlineId: airline.id, week: { gte: Math.max(generationStart, rankingSinceOf(airline.world) ?? 0) } },
        orderBy: { week: 'desc' },
        take: 26,
        select: { week: true, rank: true },
      }),
      prisma.decision.findMany({
        where: { worldId: airline.worldId, airlineId: airline.id, week: { gte: generationStart } },
        orderBy: { createdAt: 'desc' },
        take: 60,
      }),
      prisma.allianceMember.findUnique({
        where: { airlineId: airline.id },
        include: { alliance: true },
      }),
    ]);

    return forViewer(viewer, {
      airline: {
        ...serializeAirline(airline),
        routes: routes.length,
        fleet: (s.fleet ?? []).length,
        accountId: airline.accountId,
        og: airline.account?.isOG === true,
        sup: airline.account?.isSupporter === true,
        dev: isDevEmail(airline.account?.email),
        ai: isAiEmail(airline.account?.email),
      },
      hubs: Object.keys(s.hubs ?? {}),
      alliance: membership?.status === 'ACTIVE' ? membership.alliance.name : null,
      // Cross-world career badges — who you are actually up against.
      badges: careerBadgeList,
      // Last time a human touched this airline: the most recent player decision
      // in this generation (the list is already ordered createdAt desc). Null
      // for an airline that has made no moves since (re)joining. Lets the client
      // tell a live rival from one coasting on autopilot.
      lastMoveAt: recentDecisions[0]?.createdAt ?? null,
      routeNetwork: routes,
      cargoNetwork,
      fleetByType,
      rankHistory: rankHistory.reverse(),
      recentMoves: recentDecisions
        // isPublicDecision, not PUBLIC_DECISIONS.has: a journalled decision the
        // reducer REFUSED is marked `noop` and is not a move.
        .filter(isPublicDecision)
        .slice(0, 12)
        .map((d) => ({ week: d.week, type: d.type, payload: publicPayload(d) })),
    });
  });

  // ── World activity ticker (legacy alias) ───────────────────────────────────
  // Superseded by GET /worlds/:id/news, which composes the same sources but
  // rolls related moves into one item, tiers them by importance, and adds the
  // world economy, the used-aircraft market, bankruptcies, rank changes and the
  // share tape. This endpoint stays so a browser tab left open on an older build
  // keeps working; it returns the top headlines under the legacy `events` key.
  fastify.get('/worlds/:id/feed', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      querystring: {
        type: 'object',
        properties: {
          before: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
      },
    },
  }, async (request, reply) => {
    const world = await prisma.world.findUnique({ where: { id: request.params.id } });
    if (!world) return reply.code(404).send({ error: 'No such world' });
    // Same gate as /worlds/:id/news — this alias serves the same content.
    const viewer = await optionalAccount(request);
    await assertWorldReadable(prisma, world, viewer);
    const { items, nextBefore } = await buildNews(prisma, {
      world,
      before: request.query.before,
      limit: request.query.limit ?? 40,
    });
    return forViewer(viewer, { events: items, nextBefore });
  });

  // ── Create a world (ADMINS, and SUPPORTERS for their own group) ──────────
  // Two callers, one form, one code path:
  //   • an admin creates an operator world exactly as before (any visibility,
  //     generated join code unless they pass a password);
  //   • a ♥ SUPPORTER creates a SUPPORTER WORLD: forced PRIVATE, their own
  //     password, owned by them, capped at MAX_SUPPORTER_WORLD_MEMBERSHIPS
  //     live ones, and joinable by supporters only (lib/worldService.mjs).
  // Everyone else gets a 403. The auto-spawner was removed 2026-07-19; this is
  // the first non-admin create path since, and it is paid for by the badge
  // because every extra world is extra compute and egress.
  //
  // The rule flags and knobs are the same set the admin form offers (Dave,
  // 2026-09-19: "same form as admin") — a supporter may run a 96-week-a-day
  // world if they like; the cap on how many they can be in bounds the cost.
  fastify.post('/worlds', {
    preHandler: requireAuth,
    schema: {
      body: {
        type: 'object',
        required: ['lengthYears', 'weeksPerDay'],
        properties: {
          name: { type: 'string', maxLength: 60 },
          // The world's password (supporter worlds: required; admin: optional,
          // replaces the generated join code). Bounds re-checked in worldConfig.
          password: { type: 'string', maxLength: 200 },
          // Event worlds may be as short as MIN_EVENT_LENGTH_YEARS; everything
          // else is held to MIN_LENGTH_YEARS by validateWorldConfig.
          lengthYears: { type: 'integer', minimum: MIN_EVENT_LENGTH_YEARS, maximum: MAX_LENGTH_YEARS },
          weeksPerDay: { type: 'integer', minimum: MIN_WEEKS_PER_DAY, maximum: MAX_WEEKS_PER_DAY },
          visibility: { type: 'string', enum: ['PUBLIC', 'PRIVATE'] },
          maxPlayers: { type: 'integer', minimum: 1, maximum: 500 },
          // Admin-only per-world knobs (server also re-validates in worldConfig).
          startingCapital: { type: 'integer', minimum: MIN_STARTING_CAPITAL, maximum: MAX_STARTING_CAPITAL },
          demandMultiplier: { type: 'number', minimum: MIN_DEMAND_MULT, maximum: MAX_DEMAND_MULT },
          // Optional scheduled start (ISO date-time string); real validation in worldConfig.
          scheduledStartAt: { type: 'string', maxLength: 40 },
          // Optional gate scarcity (finite airport capacity, auctions, gate market).
          gateScarcity: { type: 'boolean' },
          newWorldRestrictions: { type: 'boolean' },
          crewPipeline: { type: 'boolean' },
          // Shared production lines (default ON; false = classic private queues).
          productionLines: { type: 'boolean' },
          // Travel partnerships (default ON; false = a world without them).
          partnerships: { type: 'boolean' },
          // Demand model (default the latest, 3; 1 = classic gravity model).
          demandModel: { type: 'integer', enum: [1, 2, 3, 4] },
          // Market development (default ON; false = fixed markets).
          marketDev: { type: 'boolean' },
          // Loyalty pools (default ON; false = the budget-and-tier program).
          loyaltyPools: { type: 'boolean' },
          // Hub banks (default ON; false = the timetable stays cosmetic).
          hubBanks: { type: 'boolean' },
          // Peak hours (default ON; false = the clock changes nothing).
          peakHours: { type: 'boolean' },
          // Custom catering (default ON; false = the five classic levels only).
          customCatering: { type: 'boolean' },
          // AI airlines (lib/aiAirlines.mjs) — admin only; createWorld refuses anyone else.
          aiAirlines: { type: 'string', maxLength: 12 },
          // Per-world frames a week: { classes: {cls: n}, lines: {lineId: n} }.
          // Contents validated in worldConfig (lineRatesProblem).
          productionLineRates: { type: 'object' },
          // Cosmetic maturity label: alpha | beta | live (default beta).
          stage: { type: 'string', enum: WORLD_STAGES },
          // Era world: real calendar year of week 1 (omit for a classic world).
          startYear: { type: 'integer', minimum: MIN_START_YEAR, maximum: MAX_START_YEAR },
          // Admin-only event world: { name } (the trophy's name; empty = the
          // world's own name). Omit for an ordinary world.
          event: {
            type: 'object',
            properties: {
              name: { type: 'string', maxLength: EVENT_NAME_MAX_LENGTH },
              // The weird rules — validated by the engine (data/eventRules.js).
              rules: { type: ['object', 'null'] },
            },
          },
          // Event worlds: end at this instant instead of after lengthYears
          // (needs scheduledStartAt; real validation in createWorld).
          endAt: { type: 'string', maxLength: 40 },
        },
      },
    },
  }, async (request, reply) => {
    const admin = isAdmin(request.account);
    if (!admin && request.body.event != null) {
      return reply.code(403).send({ error: 'Event worlds are run by the game admins.' });
    }
    if (!admin && request.account.isSupporter !== true) {
      return reply.code(403).send({
        error: 'Creating a world is for ♥ SUPPORTER accounts — support the game on Ko-fi to open one for your group.',
      });
    }
    const world = await createWorld(prisma, {
      ...request.body,
      // An admin never becomes an owner: operator worlds stay unowned so the
      // supporter rules (badge to enter, 2-world cap) never touch them.
      ownerAccountId: admin ? null : request.account.id,
    });
    return reply.code(201).send({
      world: serializeWorld(world, { playerCount: 0, includeJoinCode: true }),
    });
  });

  // ── Event worlds: edit the event's name and rules (admin, LOBBY only) ──────
  // Rules are fixed once the clock starts — changing them mid-event would
  // strand fleets and networks built under the old ones. Before that, an admin
  // may add or change rules freely; airlines that already joined are re-stamped
  // (and their version bumped, so open tabs pick the new rules up).
  fastify.post('/worlds/:id/event-rules', {
    preHandler: requireAdmin,
    schema: {
      params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      body: {
        type: 'object',
        properties: {
          name: { type: 'string', maxLength: EVENT_NAME_MAX_LENGTH },
          rules: { type: ['object', 'null'] },
        },
      },
    },
  }, async (request, reply) => {
    const world = await prisma.world.findUnique({ where: { id: request.params.id } });
    if (!world) return reply.code(404).send({ error: 'No such world' });
    const current = eventOf(world.tickConfig);
    if (!current) return reply.code(409).send({ error: 'This is not an event world' });
    if (world.status !== 'LOBBY') {
      return reply.code(409).send({ error: 'Event rules are locked once the world has started' });
    }
    const prevSeed = world.tickConfig?.event?.rules?.bonusAirports?.seed ?? world.worldSeed;
    const nextEvent = normalizeEventInput({
      name: request.body?.name ?? current.name ?? '',
      rules: request.body?.rules ?? null,
    }, { seed: prevSeed });
    const tickConfig = { ...(world.tickConfig ?? {}), event: nextEvent };
    const updated = await prisma.world.update({ where: { id: world.id }, data: { tickConfig } });

    // Re-stamp anyone already in (a lobby holds a handful of airlines at most).
    const rules = nextEvent.rules ?? null;
    const members = await prisma.airline.findMany({ where: { worldId: world.id }, select: { id: true, state: true, hub: true } });
    for (const m of members) {
      const { eventRules: old, ...rest } = m.state ?? {};
      const home = rest.hub ?? m.hub;
      const state = {
        ...rest,
        ...(rules ? { eventRules: rules } : {}),
        // "No hubs" takes the base's hub status away; lifting it gives it back.
        ...(rules?.hubs?.mode === 'none' ? { hubs: {} } : {}),
        ...(old?.hubs?.mode === 'none' && rules?.hubs?.mode !== 'none' && home
          ? { hubs: { [home]: { tier: 1 } } } : {}),
      };
      await prisma.airline.update({ where: { id: m.id }, data: { state, version: { increment: 1 } } });
    }
    return { world: serializeWorld(updated, { includeJoinCode: true }), restamped: members.length };
  });

  // ── Change a private world's password (OWNER or admin) ────────────────────
  // Sets the join code. Members already in the world are unaffected — the code
  // is only ever checked at join — so this is how an owner shuts the door after
  // the last friend is in, or re-opens it for a newcomer.
  fastify.post('/worlds/:id/password', {
    preHandler: requireAuth,
    schema: {
      params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      body: {
        type: 'object',
        required: ['password'],
        properties: { password: { type: 'string', minLength: PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_LENGTH } },
      },
    },
  }, async (request, reply) => {
    const world = await prisma.world.findUnique({ where: { id: request.params.id } });
    if (!world) return reply.code(404).send({ error: 'No such world' });
    const admin = isAdmin(request.account);
    if (!admin && world.ownerAccountId !== request.account.id) {
      // Same 404 a stranger gets from every other private-world read.
      return reply.code(404).send({ error: 'No such world' });
    }
    if (world.visibility !== 'PRIVATE') {
      return reply.code(409).send({ error: 'Only a private world has a password' });
    }
    if (!admin && !mayUseSupporterWorld(world, request.account)) {
      return reply.code(403).send({ error: 'Your ♥ SUPPORTER badge is no longer active — renew it to manage this world.' });
    }
    const password = validatePassword(request.body.password);
    const updated = await prisma.world.update({ where: { id: world.id }, data: { joinCode: password } });
    return { world: serializeWorld(updated, { includeJoinCode: true }) };
  });

  // ── Join a world (creates your airline) ───────────────────────────────────
  fastify.post('/worlds/:id/join', {
    preHandler: requireAuth,
    schema: {
      params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      body: {
        type: 'object',
        required: ['airlineName', 'hub'],
        properties: {
          airlineName: { type: 'string', minLength: 1, maxLength: 40 },
          hub: { type: 'string', minLength: 3, maxLength: 4 },
          joinCode: { type: 'string' },
        },
      },
    },
  }, async (request, reply) => {
    if (!allow(`join:${request.account.id}`, MEMBERSHIP_LIMIT, MEMBERSHIP_WINDOWMS)) {
      return reply.code(429).send({ error: 'Too many join/leave attempts — try again shortly.' });
    }
    const world = await prisma.world.findUnique({ where: { id: request.params.id } });
    if (!world) return reply.code(404).send({ error: 'No such world' });

    const airline = await joinWorld(prisma, {
      account: request.account,
      world,
      airlineName: request.body.airlineName,
      hub: request.body.hub.toUpperCase(),
      joinCode: request.body.joinCode,
    });
    return reply.code(201).send({ airline: serializeAirline(airline) });
  });

  // ── Take over an inactive airline (lib/takeoverService.mjs) ───────────────
  // Airlines whose owner has not opened the world for INACTIVE_TAKEOVER_DAYS.
  // Listed to signed-in players with no airline here: the list names airlines
  // in a world that may be private, so it asks the same password as joining.
  fastify.get('/worlds/:id/takeovers', {
    preHandler: requireAuth,
    schema: {
      params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      querystring: { type: 'object', properties: { joinCode: { type: 'string', maxLength: 64 } } },
    },
  }, async (request, reply) => {
    const world = await prisma.world.findUnique({ where: { id: request.params.id } });
    if (!world) return reply.code(404).send({ error: 'No such world' });
    const mine = await prisma.airline.findUnique({
      where: { worldId_accountId: { worldId: world.id, accountId: request.account.id } },
      select: { id: true },
    });
    const { joinCodeMatches } = await import('../lib/worldConfig.mjs');
    const locked = world.visibility === 'PRIVATE' && world.joinCode
      && !joinCodeMatches(request.query.joinCode, world.joinCode);
    const airlines = mine || locked ? [] : await listClaimable(prisma, world);
    return { days: INACTIVE_TAKEOVER_DAYS, eligible: !mine, airlines };
  });

  fastify.post('/worlds/:id/takeover', {
    preHandler: requireAuth,
    schema: {
      params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      body: {
        type: 'object',
        required: ['airlineId'],
        properties: { airlineId: { type: 'string', maxLength: 64 }, joinCode: { type: 'string' } },
      },
    },
  }, async (request, reply) => {
    if (!allow(`join:${request.account.id}`, MEMBERSHIP_LIMIT, MEMBERSHIP_WINDOWMS)) {
      return reply.code(429).send({ error: 'Too many join/leave attempts — try again shortly.' });
    }
    const world = await prisma.world.findUnique({ where: { id: request.params.id } });
    if (!world) return reply.code(404).send({ error: 'No such world' });
    const airline = await takeOverAirline(prisma, {
      account: request.account,
      world,
      airlineId: request.body.airlineId,
      joinCode: request.body.joinCode,
      log: request.log ?? console,
    });
    return reply.code(200).send({ airline: serializeAirline(airline) });
  });

  // ── Restart: re-found a bankrupt or abandoned airline ─────────────────────
  // Going under used to end your season in that world. It now costs you the
  // company — fleet, network, cash, board objectives, alliance seat, gates and
  // any stock rivals held in you — but not your seat at the table, up to
  // MAX_RESTARTS times.
  //
  // Deliberately a SEPARATE endpoint from join rather than a status-aware
  // branch inside it. Join creates; this one demolishes and rewrites, and the
  // demolition (restartService.purgeAirlineFootprint) is the entire risk of the
  // feature — folding it into join would put an irreversible teardown one bad
  // conditional away from running on a healthy airline.
  fastify.post('/worlds/:id/restart', {
    preHandler: requireAuth,
    schema: {
      params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      body: {
        type: 'object',
        required: ['airlineName', 'hub'],
        properties: {
          airlineName: { type: 'string', minLength: 1, maxLength: 40 },
          hub: { type: 'string', minLength: 3, maxLength: 4 },
        },
      },
    },
  }, async (request, reply) => {
    // Shares the join/leave bucket on purpose: a restart is the same class of
    // rare, deliberate membership action, and it is far more expensive to serve.
    if (!allow(`join:${request.account.id}`, MEMBERSHIP_LIMIT, MEMBERSHIP_WINDOWMS)) {
      return reply.code(429).send({ error: 'Too many join/leave attempts — try again shortly.' });
    }
    const world = await prisma.world.findUnique({ where: { id: request.params.id } });
    if (!world) return reply.code(404).send({ error: 'No such world' });

    const airline = await prisma.airline.findUnique({
      where: { worldId_accountId: { worldId: world.id, accountId: request.account.id } },
    });

    const updated = await restartAirline(prisma, {
      account: request.account,
      world,
      airline,
      airlineName: request.body.airlineName,
      hub: request.body.hub.toUpperCase(),
      log: request.log ?? console,
    });

    // No explicit rival-view invalidation needed. The world stamp is DERIVED
    // (a sum of airline versions, memoised for 2.5s in routes/decisions.mjs),
    // and the restart increments this airline's version — so the stamp moves on
    // its own well inside the client's ~25s poll, and every open client picks up
    // the re-founded airline without a cross-route import of the cache handle.
    return reply.code(200).send({ airline: serializeAirline(updated), maxRestarts: MAX_RESTARTS });
  });

  // ── Leave / abandon your airline in a world ───────────────────────────────
  fastify.post('/worlds/:id/leave', {
    preHandler: requireAuth,
    schema: { params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  }, async (request, reply) => {
    if (!allow(`join:${request.account.id}`, MEMBERSHIP_LIMIT, MEMBERSHIP_WINDOWMS)) {
      return reply.code(429).send({ error: 'Too many join/leave attempts — try again shortly.' });
    }
    const airline = await prisma.airline.findUnique({
      where: { worldId_accountId: { worldId: request.params.id, accountId: request.account.id } },
      include: { world: true },
    });
    if (!airline) return reply.code(404).send({ error: 'You are not in this world' });

    await prisma.airline.update({
      where: { id: airline.id },
      data: { status: 'ABANDONED' },
    });
    // An abandoned airline is as dead as a bankrupt one: shed its blob's
    // weight now rather than carrying half a megabyte of final reports for a
    // player who walked away. Best-effort — leaving must never fail over it.
    try {
      const { tombstoneAirline } = await import('../lib/tombstone.mjs');
      await tombstoneAirline(prisma, { airlineId: airline.id, log: request.log ?? console });
    } catch (err) {
      request.log?.warn?.({ err }, 'tombstone on leave failed');
    }
    // Gate scarcity: an abandoned airline's gates return to every airport's
    // pool (and its open listings are withdrawn).
    if (airline.world?.tickConfig?.gateScarcity === true) {
      const { releaseAllFor } = await import('../lib/gateService.mjs');
      await releaseAllFor(prisma, airline.worldId, airline.id);
    }
    return { ok: true };
  });

  // ── Set a world's maturity stage (ADMIN — reversible) ─────────────────────
  // Cosmetic only: alpha shows a loud ⚗ ALPHA chip, beta a muted BETA one, live
  // no chip at all. No rule depends on it, so unlike gateScarcity and
  // newWorldRestrictions it is safe to change on a world that's already running.
  fastify.post('/worlds/:id/stage', {
    preHandler: requireAdmin,
    schema: {
      params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      body: { type: 'object', required: ['stage'], properties: { stage: { type: 'string', enum: WORLD_STAGES } } },
    },
  }, async (request, reply) => {
    const world = await prisma.world.findUnique({ where: { id: request.params.id } });
    if (!world) return reply.code(404).send({ error: 'No such world' });
    const tc = { ...(world.tickConfig ?? {}) };
    const { stage } = request.body;
    // Drop the key at the default rather than storing it, so tickConfig stays a
    // record of what was actually changed. The legacy `alpha` boolean goes too —
    // leave it and worldStageOf() would fall back to it and undo this write.
    if (stage === DEFAULT_WORLD_STAGE) delete tc.stage; else tc.stage = stage;
    delete tc.alpha;
    const updated = await prisma.world.update({
      where: { id: world.id },
      data: { tickConfig: tc },
    });
    return { world: serializeWorld(updated, {}) };
  });

  // ── Switch rival one-stop itineraries on a running world (ADMIN) ──────────
  // HUB_CONNECTIVITY_PLAN.md: every world created since 2026-09-07 is on, and
  // since 2026-10-17 creation offers no opt-out. This route stores an explicit
  // true/false (overriding the stage default for keyless pre-feature worlds).
  // The tick reads the flag live and re-stamps every airline blob, so it
  // lands at the world's next tick.
  fastify.post('/worlds/:id/rival-itineraries', {
    preHandler: requireAdmin,
    schema: {
      params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      body: { type: 'object', required: ['enabled'], properties: { enabled: { type: 'boolean' } } },
    },
  }, async (request, reply) => {
    const world = await prisma.world.findUnique({ where: { id: request.params.id } });
    if (!world) return reply.code(404).send({ error: 'No such world' });
    const tc = { ...(world.tickConfig ?? {}) };
    tc.rivalItineraries = request.body.enabled === true;   // explicit either way — overrides the stage default
    const updated = await prisma.world.update({ where: { id: world.id }, data: { tickConfig: tc } });
    return { world: serializeWorld(updated, {}) };
  });

  // ── Set a world's visibility (ADMIN — reversible) ─────────────────────────
  // The create form defaults to PRIVATE and the lobby lists PUBLIC only, so a
  // world made public here appears in "Open worlds" on the next load. Private
  // worlds keep their join code; making one public does not clear it.
  fastify.post('/worlds/:id/visibility', {
    preHandler: requireAdmin,
    schema: {
      params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      body: { type: 'object', required: ['visibility'], properties: { visibility: { type: 'string', enum: ['PUBLIC', 'PRIVATE'] } } },
    },
  }, async (request, reply) => {
    const world = await prisma.world.findUnique({ where: { id: request.params.id } });
    if (!world) return reply.code(404).send({ error: 'No such world' });
    const updated = await prisma.world.update({
      where: { id: world.id },
      data: { visibility: request.body.visibility },
    });
    return { world: serializeWorld(updated, {}) };
  });

  // ── Archive a world (ADMIN — reversible) ──────────────────────────────────
  // Hides it from the lobby and stops ticks (the scheduler only advances RUNNING
  // worlds). Remembers the prior status + archive instant in tickConfig so
  // unarchive can restore it and resume a paused RUNNING world at the same
  // game-week (no phantom catch-up for the paused span).
  fastify.post('/worlds/:id/archive', {
    preHandler: requireAdmin,
    schema: { params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  }, async (request, reply) => {
    const world = await prisma.world.findUnique({ where: { id: request.params.id } });
    if (!world) return reply.code(404).send({ error: 'No such world' });
    if (world.status === 'ARCHIVED') return reply.code(409).send({ error: 'World is already archived' });
    const updated = await prisma.world.update({
      where: { id: world.id },
      data: {
        status: 'ARCHIVED',
        tickConfig: { ...(world.tickConfig ?? {}), _prevStatus: world.status, _archivedAt: new Date().toISOString() },
      },
    });
    return { world: serializeWorld(updated, {}) };
  });

  // ── Unarchive / restore a world (ADMIN) ───────────────────────────────────
  fastify.post('/worlds/:id/unarchive', {
    preHandler: requireAdmin,
    schema: { params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  }, async (request, reply) => {
    const world = await prisma.world.findUnique({ where: { id: request.params.id } });
    if (!world) return reply.code(404).send({ error: 'No such world' });
    if (world.status !== 'ARCHIVED') return reply.code(409).send({ error: 'World is not archived' });
    const tc = { ...(world.tickConfig ?? {}) };
    const prev = tc._prevStatus;
    const archivedAt = tc._archivedAt ? new Date(tc._archivedAt) : null;
    delete tc._prevStatus; delete tc._archivedAt;
    const restored = (prev && prev !== 'ARCHIVED') ? prev : (world.startedAt ? 'RUNNING' : 'LOBBY');
    let startedAt = world.startedAt;
    let endsAt = world.endsAt;
    if (restored === 'RUNNING' && startedAt && archivedAt) {
      const delta = Date.now() - archivedAt.getTime();
      if (delta > 0) {
        startedAt = new Date(new Date(startedAt).getTime() + delta);
        endsAt = endsAt ? new Date(new Date(endsAt).getTime() + delta) : endsAt;
      }
    }
    const updated = await prisma.world.update({
      where: { id: world.id },
      data: { status: restored, tickConfig: tc, startedAt, endsAt },
    });
    return { world: serializeWorld(updated, {}) };
  });

  // ── Delete a world PERMANENTLY (ADMIN) ────────────────────────────────────
  // Hard delete. The schema cascades (onDelete: Cascade) so every airline,
  // standing, tick log, decision, alliance, message and report in this world is
  // removed too. Irreversible — the UI shows the player count and double-confirms.
  fastify.delete('/worlds/:id', {
    preHandler: requireAdmin,
    schema: { params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  }, async (request, reply) => {
    const world = await prisma.world.findUnique({ where: { id: request.params.id } });
    if (!world) return reply.code(404).send({ error: 'No such world' });
    await prisma.world.delete({ where: { id: world.id } });
    return { ok: true, deleted: world.id, name: world.name };
  });
}
