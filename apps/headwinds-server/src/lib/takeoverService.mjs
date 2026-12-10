// Inactive-airline takeover (Dave, 2026-12-09: "allow new joiners to take over
// abandoned airlines, say 20 days of no activity").
//
// An ACTIVE human airline whose owner has not opened the world for
// INACTIVE_TAKEOVER_DAYS real days may be claimed by a player who has NO airline
// in that world. The claimer gets the company as it stands — hub, fleet,
// routes, cash, debt, shares, alliance seat — and the old owner is simply out
// of that world (they may join again, fresh, if there is a seat).
//
// What it deliberately does NOT do:
//   • touch the state blob. Ownership is the row's accountId; the name, logo
//     and tail are changed afterwards with the ordinary SET_BRANDING decision.
//   • let a player whose own airline died here claim one. Their dead row still
//     holds their (worldId, accountId) slot, and ~24 tables point at airlines
//     by a bare id, so deleting it would orphan its history (Dave, 2026-12-09:
//     new joiners only for now; bankrupt players keep using Restart).
//   • offer airlines whose owner pressed "Leave world": those are ABANDONED,
//     tombstoned and stripped of their gates already — there is nothing left
//     to hand over. Only ACTIVE airlines are claimable.
//
// Activity is "opened the world at all" (Dave, 2026-12-09): the airline GET
// stamps Airline.lastActiveAt, at most once per ACTIVITY_TOUCH_MS so the
// client's poll does not write the row every 25 seconds.
import { joinCodeMatches, MAX_SUPPORTER_WORLD_MEMBERSHIPS } from './worldConfig.mjs';
import { isSupporterWorld, mayUseSupporterWorld } from './access.mjs';
import { AI_ACCOUNT_WHERE } from './aiAirlines.mjs';

export const INACTIVE_TAKEOVER_DAYS = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
export const ACTIVITY_TOUCH_MS = 60 * 60 * 1000;

function httpError(statusCode, message) {
  const e = new Error(message);
  e.statusCode = statusCode;
  return e;
}

/** The instant before which an owner's last visit makes their airline claimable. */
export const takeoverCutoff = (now = new Date()) =>
  new Date(new Date(now).getTime() - INACTIVE_TAKEOVER_DAYS * DAY_MS);

/** Whole real days since the owner last opened the world (null if unknown). */
export function daysIdle(airline, now = new Date()) {
  if (!airline?.lastActiveAt) return null;
  return Math.floor((new Date(now).getTime() - new Date(airline.lastActiveAt).getTime()) / DAY_MS);
}

/** Pure: may this airline be taken over at `now`? (AI-ness is checked by the queries.) */
export function isClaimable(airline, now = new Date()) {
  if (!airline || airline.status !== 'ACTIVE' || !airline.lastActiveAt) return false;
  return new Date(airline.lastActiveAt).getTime() <= takeoverCutoff(now).getTime();
}

/** Pure: should a visit at `now` re-stamp lastActiveAt? */
export const shouldTouchActivity = (lastActiveAt, now = new Date()) =>
  !lastActiveAt || new Date(now).getTime() - new Date(lastActiveAt).getTime() >= ACTIVITY_TOUCH_MS;

/** Stamp a visit. Best-effort and throttled; never throws. */
export async function touchActivity(prisma, airline, { now = new Date(), log = console } = {}) {
  if (!airline?.id || !shouldTouchActivity(airline.lastActiveAt, now)) return false;
  try {
    await prisma.airline.update({ where: { id: airline.id }, data: { lastActiveAt: now } });
    return true;
  } catch (err) {
    log.warn?.(`[takeover] activity touch ${airline.id} failed: ${err?.message ?? err}`);
    return false;
  }
}

/** Why world/account rules stop this account claiming here, or null. */
async function claimProblem(prisma, { account, world, joinCode }) {
  if (world.status !== 'RUNNING') {
    return [409, world.status === 'LOBBY' ? 'This world has not started yet' : 'This world has ended'];
  }
  if (world.visibility === 'PRIVATE' && world.joinCode && !joinCodeMatches(joinCode, world.joinCode)) {
    return [403, isSupporterWorld(world) ? 'Wrong password for this world' : 'Invalid join code for this private world'];
  }
  if (isSupporterWorld(world)) {
    if (!mayUseSupporterWorld(world, account)) {
      return [403, 'This is a supporter world — only ♥ SUPPORTER accounts can join it.'];
    }
    if (world.ownerAccountId !== account.id) {
      const { supporterWorldMemberships, supporterSlotProblem } = await import('./worldService.mjs');
      const p = supporterSlotProblem(await supporterWorldMemberships(prisma, account.id), MAX_SUPPORTER_WORLD_MEMBERSHIPS);
      if (p) return [409, p];
    }
  }
  const existing = await prisma.airline.findUnique({
    where: { worldId_accountId: { worldId: world.id, accountId: account.id } },
    select: { id: true },
  });
  if (existing) return [409, 'Takeovers are for players new to this world — you already have an airline here.'];
  return null;
}

/**
 * Airlines in this world a newcomer could take over right now, longest-idle
 * first, with what a buyer needs to judge them: a takeover hands over the
 * debt and the losses along with the fleet, so cash, last week's profit, net
 * assets and the current standing are shown up front. All are the live-stat
 * columns the tick writes every week (lib/liveStats.mjs), so this reads no
 * state blob.
 */
export async function listClaimable(prisma, world, { now = new Date() } = {}) {
  if (world?.status !== 'RUNNING') return [];
  const rows = await prisma.airline.findMany({
    where: {
      worldId: world.id,
      status: 'ACTIVE',
      lastActiveAt: { lte: takeoverCutoff(now) },
      account: { NOT: AI_ACCOUNT_WHERE },
    },
    select: {
      id: true, name: true, hub: true, status: true, lastActiveAt: true,
      fleetSize: true, rankScore: true, cash: true, weeklyProfit: true, netAssets: true,
    },
    orderBy: { lastActiveAt: 'asc' },
    take: 50,
  });
  const claimable = rows.filter((a) => isClaimable(a, now));
  if (!claimable.length) return [];

  // Standing among every airline still flying, ranked the way the standings
  // table ranks them (rankScore, then net assets). Airlines with no score yet
  // (not ticked since joining) sort last.
  const field = await prisma.airline.findMany({
    where: { worldId: world.id, status: 'ACTIVE' },
    select: { id: true, rankScore: true, netAssets: true },
  });
  const big = (v) => (v == null ? null : BigInt(v));
  field.sort((x, y) => {
    const xs = big(x.rankScore), ys = big(y.rankScore);
    if (xs !== ys) {
      if (xs == null) return 1;
      if (ys == null) return -1;
      return ys > xs ? 1 : -1;
    }
    const xn = big(x.netAssets) ?? 0n, yn = big(y.netAssets) ?? 0n;
    return yn > xn ? 1 : yn < xn ? -1 : 0;
  });
  const rankOf = new Map(field.map((a, i) => [a.id, i + 1]));
  const num = (v) => (v == null ? null : Number(v));

  return claimable.map((a) => ({
    id: a.id,
    name: a.name,
    hub: a.hub,
    fleetSize: a.fleetSize ?? null,
    cash: num(a.cash),
    weeklyProfit: num(a.weeklyProfit),
    netAssets: num(a.netAssets),
    rank: rankOf.get(a.id) ?? null,
    of: field.length,
    daysIdle: daysIdle(a, now),
  }));
}

/**
 * Hand an inactive airline to `account`.
 *
 * The ownership move is ONE compare-and-set: it only lands if the airline is
 * still ACTIVE, still the old owner's, and still idle past the cutoff — so two
 * newcomers racing for the same airline, or an owner who comes back at the
 * last second, can never both win.
 */
export async function takeOverAirline(prisma, { account, world, airlineId, joinCode, now = new Date(), log = console }) {
  const problem = await claimProblem(prisma, { account, world, joinCode });
  if (problem) throw httpError(...problem);

  const target = await prisma.airline.findUnique({
    where: { id: airlineId },
    include: { account: { select: { authUserId: true } } },
  });
  if (!target || target.worldId !== world.id) throw httpError(404, 'No such airline in this world');
  if (String(target.account?.authUserId ?? '').startsWith(AI_ACCOUNT_WHERE.authUserId.startsWith)) {
    throw httpError(409, 'AI airlines cannot be taken over');
  }
  if (!isClaimable(target, now)) {
    throw httpError(409, `This airline's owner has been active in the last ${INACTIVE_TAKEOVER_DAYS} days`);
  }

  let res;
  try {
    res = await prisma.airline.updateMany({
      where: {
        id: target.id,
        status: 'ACTIVE',
        accountId: target.accountId,
        lastActiveAt: { lte: takeoverCutoff(now) },
      },
      data: { accountId: account.id, lastActiveAt: now, ownerSince: now, version: { increment: 1 } },
    });
  } catch (e) {
    if (e?.code === 'P2002') throw httpError(409, 'You already have an airline in this world');
    throw e;
  }
  if (!res?.count) throw httpError(409, 'Someone else took this airline over, or its owner came back');

  try {
    await prisma.worldNews.create({
      data: {
        worldId: world.id,
        week: (world.currentYear - 1) * 52 + world.currentWeek,
        category: 'standings',
        kind: 'takeover',
        tier: 2,
        airlineId: target.id,
        payload: { name: target.name ?? null, hub: target.hub ?? null },
      },
    });
  } catch (err) {
    log.warn?.(`[takeover] news for ${target.id} failed: ${err?.message ?? err}`);
  }

  await notifyOldOwner(prisma, { accountId: target.accountId, world, airlineName: target.name, log });

  return prisma.airline.findUnique({ where: { id: target.id } });
}

// ── The message the old owner finds in their inbox ─────────────────────────
// Sent from a "Headwinds" system account (created on first use, the way AI
// airlines get theirs) that accepts no replies: dmPolicy NOBODY, so the reply
// box answers "not accepting messages" rather than posting into the void.
export const SYSTEM_AUTH_USER_ID = 'system:headwinds';
const SYSTEM_EMAIL = 'headwinds@system.headwinds.invalid';

export function takeoverMessageBody({ airlineName, worldName }) {
  const a = airlineName || 'Your airline';
  const w = worldName ? `“${worldName}”` : 'this world';
  return `${a} in ${w} has been taken over by another player. Nobody had opened the airline in that world for ${INACTIVE_TAKEOVER_DAYS} days, and in every Headwinds world an airline left that long is free for a new player to claim. `
    + `You're welcome back: open ${w} from the worlds list and found a new airline if there's a seat. `
    + `(This is an automatic message — replies aren't read.)`;
}

export async function notifyOldOwner(prisma, { accountId, world, airlineName, log = console }) {
  if (!accountId) return false;
  try {
    const system = await prisma.account.upsert({
      where: { authUserId: SYSTEM_AUTH_USER_ID },
      update: {},
      create: { authUserId: SYSTEM_AUTH_USER_ID, email: SYSTEM_EMAIL, displayName: 'Headwinds', dmPolicy: 'NOBODY' },
    });
    await prisma.accountMessage.create({
      data: { fromAccountId: system.id, toAccountId: accountId, body: takeoverMessageBody({ airlineName, worldName: world?.name }) },
    });
    return true;
  } catch (err) {
    log.warn?.(`[takeover] message to ${accountId} failed: ${err?.message ?? err}`);
    return false;
  }
}
