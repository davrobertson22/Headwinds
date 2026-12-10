// Inactive-airline takeover — no database, no network.
//
// Runs the REAL lib/takeoverService.mjs against an in-memory fake Prisma, plus
// source checks that the routes are wired: opening the world stamps activity,
// and a new owner's inbox hides the old owner's mail.
//
//   node tools/inactive-takeover-test.mjs

import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = join(ROOT, 'apps/headwinds-server');
const read = (p) => readFileSync(join(SERVER, p), 'utf8');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${(e.stack || e.message).split('\n').slice(0, 3).join('\n      ')}`); failed++; }
}

console.log('inactive takeover — wiring');

await test('schema has Airline.lastActiveAt and ownerSince, with a migration', () => {
  const schema = read('prisma/schema.prisma');
  assert.match(schema, /lastActiveAt\s+DateTime\s+@default\(now\(\)\)/);
  assert.match(schema, /ownerSince\s+DateTime\?/);
  const mig = 'prisma/migrations/20261210000000_inactive_takeover/migration.sql';
  assert.ok(existsSync(join(SERVER, mig)), 'migration missing');
  const sql = read(mig);
  assert.match(sql, /"lastActiveAt" TIMESTAMP\(3\) NOT NULL DEFAULT CURRENT_TIMESTAMP/);
  assert.match(sql, /"ownerSince" TIMESTAMP\(3\)/);
});

await test('GET /worlds/:id/airline stamps activity', () => {
  const src = read('src/routes/decisions.mjs');
  const route = src.slice(src.indexOf("fastify.get('/worlds/:id/airline'"));
  assert.match(route.slice(0, 3000), /touchActivity\(prisma, slim/);
  assert.match(route.slice(0, 1500), /lastActiveAt: true/);
});

await test('a new owner\'s inbox, threads and alliance channel hide pre-takeover mail', () => {
  const src = read('src/routes/messages.mjs');
  assert.match(src, /ownerSince: true/);
  assert.ok((src.match(/sinceOwner\(me\)/g) ?? []).length >= 4, 'inbox, thread, alliance feed and alliance unread must all filter');
});

await test('takeover routes exist', () => {
  const src = read('src/routes/worlds.mjs');
  assert.match(src, /fastify\.get\('\/worlds\/:id\/takeovers'/);
  assert.match(src, /fastify\.post\('\/worlds\/:id\/takeover'/);
});

let svc = null;
try { svc = await import('../apps/headwinds-server/src/lib/takeoverService.mjs'); }
catch (e) { console.log(`  ✗ takeoverService imports\n      ${e.message}`); failed++; }

if (svc) {
  const { isClaimable, shouldTouchActivity, takeOverAirline, listClaimable, INACTIVE_TAKEOVER_DAYS, ACTIVITY_TOUCH_MS } = svc;
  const DAY = 86_400_000;
  const NOW = new Date('2026-12-10T12:00:00Z');
  const ago = (ms) => new Date(NOW.getTime() - ms);
  const silent = { info() {}, warn() {}, error() {} };

  function fakePrisma({ airlines }) {
    const db = { airlines: airlines.map((a) => ({ ...a })), news: [] };
    const matches = (a, where) => Object.entries(where).every(([k, v]) => {
      if (k === 'account') return true;
      if (v && typeof v === 'object' && !(v instanceof Date) && 'lte' in v) return a[k] != null && new Date(a[k]) <= v.lte;
      return a[k] === v;
    });
    const humanFilter = (a, where) => !(where.account?.NOT) || !String(a.authUserId ?? '').startsWith(where.account.NOT.authUserId.startsWith);
    return {
      _db: db,
      airline: {
        findUnique: async ({ where }) => {
          const a = where.id
            ? db.airlines.find((x) => x.id === where.id)
            : db.airlines.find((x) => x.worldId === where.worldId_accountId.worldId && x.accountId === where.worldId_accountId.accountId);
          return a ? { ...a, account: { authUserId: a.authUserId } } : null;
        },
        findMany: async ({ where }) => db.airlines.filter((a) => matches(a, where) && humanFilter(a, where)).map((a) => ({ ...a })),
        updateMany: async ({ where, data }) => {
          const hit = db.airlines.filter((a) => matches(a, where));
          for (const a of hit) {
            if (db.airlines.some((x) => x !== a && x.worldId === a.worldId && x.accountId === data.accountId)) {
              throw Object.assign(new Error('unique'), { code: 'P2002' });
            }
            for (const [k, v] of Object.entries(data)) a[k] = v && typeof v === 'object' && 'increment' in v ? (a[k] ?? 0) + v.increment : v;
          }
          return { count: hit.length };
        },
        update: async ({ where, data }) => { const a = db.airlines.find((x) => x.id === where.id); Object.assign(a, data); return { ...a }; },
      },
      worldNews: { create: async ({ data }) => { db.news.push(data); return data; } },
      account: {
        upsert: async ({ where, create }) => {
          db.accounts ??= [];
          let a = db.accounts.find((x) => x.authUserId === where.authUserId);
          if (!a) { a = { id: `acct-${db.accounts.length}`, ...create }; db.accounts.push(a); }
          return { ...a };
        },
      },
      accountMessage: { create: async ({ data }) => { (db.mail ??= []).push(data); return data; } },
    };
  }

  const world = { id: 'w1', status: 'RUNNING', visibility: 'PUBLIC', joinCode: null, ownerAccountId: null, currentYear: 3, currentWeek: 10 };
  const idle = { id: 'a-idle', worldId: 'w1', accountId: 'old', authUserId: 'u-old', name: 'Sleepy Air', hub: 'SYD', status: 'ACTIVE', version: 5, lastActiveAt: ago(INACTIVE_TAKEOVER_DAYS * DAY + 1) };
  const busy = { id: 'a-busy', worldId: 'w1', accountId: 'busy', authUserId: 'u-busy', name: 'Busy Air', hub: 'MEL', status: 'ACTIVE', version: 1, lastActiveAt: ago(DAY) };
  const bot = { id: 'a-bot', worldId: 'w1', accountId: 'bot', authUserId: 'ai:qantas', name: 'Bot Air', hub: 'BNE', status: 'ACTIVE', version: 1, lastActiveAt: ago(400 * DAY) };
  const dead = { id: 'a-dead', worldId: 'w1', accountId: 'dead', authUserId: 'u-dead', name: 'Gone Air', hub: 'PER', status: 'BANKRUPT', version: 1, lastActiveAt: ago(400 * DAY) };
  const newbie = { id: 'newbie', isSupporter: false };

  console.log('inactive takeover — service');

  await test(`claimable exactly at ${INACTIVE_TAKEOVER_DAYS} days, not a minute sooner`, () => {
    assert.equal(isClaimable({ status: 'ACTIVE', lastActiveAt: ago(INACTIVE_TAKEOVER_DAYS * DAY) }, NOW), true);
    assert.equal(isClaimable({ status: 'ACTIVE', lastActiveAt: ago(INACTIVE_TAKEOVER_DAYS * DAY - 60_000) }, NOW), false);
    assert.equal(isClaimable({ status: 'BANKRUPT', lastActiveAt: ago(999 * DAY) }, NOW), false);
    assert.equal(isClaimable({ status: 'ABANDONED', lastActiveAt: ago(999 * DAY) }, NOW), false);
  });

  await test('activity touch is throttled to once an hour', () => {
    assert.equal(shouldTouchActivity(null, NOW), true);
    assert.equal(shouldTouchActivity(ago(ACTIVITY_TOUCH_MS - 1000), NOW), false);
    assert.equal(shouldTouchActivity(ago(ACTIVITY_TOUCH_MS), NOW), true);
  });

  await test('list shows cash, last week\'s profit, net assets and current rank', async () => {
    const rich = { ...busy, id: 'a-rich', rankScore: 900n, netAssets: 5_000_000n };
    const sleepy = { ...idle, cash: 1_250_000n, weeklyProfit: -40_000n, netAssets: -300_000n, fleetSize: 12, rankScore: 100n };
    const fresh = { ...busy, id: 'a-fresh', accountId: 'fresh', rankScore: null };
    const p = fakePrisma({ airlines: [sleepy, rich, fresh] });
    const [a] = await listClaimable(p, world, { now: NOW });
    assert.equal(a.cash, 1_250_000);
    assert.equal(a.weeklyProfit, -40_000);
    assert.equal(a.netAssets, -300_000);
    assert.equal(a.fleetSize, 12);
    assert.equal(a.rank, 2, 'behind the higher score, ahead of the airline with no score yet');
    assert.equal(a.of, 3);
  });

  await test('list shows idle human airlines only', async () => {
    const p = fakePrisma({ airlines: [idle, busy, bot, dead] });
    const list = await listClaimable(p, world, { now: NOW });
    assert.deepEqual(list.map((a) => a.id), ['a-idle']);
    assert.equal(list[0].daysIdle, INACTIVE_TAKEOVER_DAYS);
  });

  await test('a newcomer takes over: owner moves, mail cut-off set, version bumped, news posted', async () => {
    const p = fakePrisma({ airlines: [idle, busy] });
    const a = await takeOverAirline(p, { account: newbie, world, airlineId: 'a-idle', now: NOW, log: silent });
    assert.equal(a.accountId, 'newbie');
    assert.equal(a.ownerSince.getTime(), NOW.getTime());
    assert.equal(a.lastActiveAt.getTime(), NOW.getTime());
    assert.equal(a.version, 6);
    assert.equal(p._db.news.length, 1);
    assert.equal(p._db.news[0].kind, 'takeover');
    assert.equal(p._db.news[0].week, 2 * 52 + 10);
  });

  await test('the old owner gets an inbox message from Headwinds, which takes no replies', async () => {
    const p = fakePrisma({ airlines: [idle] });
    await takeOverAirline(p, { account: newbie, world: { ...world, name: 'Pacific Rim' }, airlineId: 'a-idle', now: NOW, log: silent });
    assert.equal(p._db.mail.length, 1);
    const m = p._db.mail[0];
    assert.equal(m.toAccountId, 'old');
    assert.match(m.body, /Sleepy Air in “Pacific Rim” has been taken over/);
    assert.match(m.body, new RegExp(`${INACTIVE_TAKEOVER_DAYS} days`));
    const sys = p._db.accounts.find((a) => a.id === m.fromAccountId);
    assert.equal(sys.displayName, 'Headwinds');
    assert.equal(sys.dmPolicy, 'NOBODY');
  });

  await test('a failed message never undoes the takeover', async () => {
    const p = fakePrisma({ airlines: [idle] });
    p.accountMessage.create = async () => { throw new Error('db down'); };
    const a = await takeOverAirline(p, { account: newbie, world, airlineId: 'a-idle', now: NOW, log: silent });
    assert.equal(a.accountId, 'newbie');
  });

  await test('the old owner can then join afresh (they no longer hold a row)', async () => {
    const p = fakePrisma({ airlines: [idle] });
    await takeOverAirline(p, { account: newbie, world, airlineId: 'a-idle', now: NOW, log: silent });
    assert.equal(await p.airline.findUnique({ where: { worldId_accountId: { worldId: 'w1', accountId: 'old' } } }), null);
  });

  const rejects = async (fn, code, re) => {
    await assert.rejects(fn, (e) => { assert.equal(e.statusCode, code, e.message); if (re) assert.match(e.message, re); return true; });
  };

  await test('refused: owner active within the window', async () => {
    const p = fakePrisma({ airlines: [busy] });
    await rejects(() => takeOverAirline(p, { account: newbie, world, airlineId: 'a-busy', now: NOW, log: silent }), 409, /active/);
  });

  await test('refused: a player who already has a row here, even a bankrupt one', async () => {
    const p = fakePrisma({ airlines: [idle, dead] });
    await rejects(() => takeOverAirline(p, { account: { id: 'dead' }, world, airlineId: 'a-idle', now: NOW, log: silent }), 409, /new to this world/);
    assert.equal(p._db.airlines.find((a) => a.id === 'a-idle').accountId, 'old');
  });

  await test('refused: AI airlines and bankrupt airlines', async () => {
    const p = fakePrisma({ airlines: [bot, dead] });
    await rejects(() => takeOverAirline(p, { account: newbie, world, airlineId: 'a-bot', now: NOW, log: silent }), 409, /AI/);
    await rejects(() => takeOverAirline(p, { account: newbie, world, airlineId: 'a-dead', now: NOW, log: silent }), 409);
  });

  await test('refused: wrong password on a private world, and worlds not running', async () => {
    const p = fakePrisma({ airlines: [idle] });
    await rejects(() => takeOverAirline(p, { account: newbie, world: { ...world, visibility: 'PRIVATE', joinCode: 'SECRET' }, airlineId: 'a-idle', joinCode: 'nope', now: NOW, log: silent }), 403);
    await rejects(() => takeOverAirline(p, { account: newbie, world: { ...world, status: 'ENDED' }, airlineId: 'a-idle', now: NOW, log: silent }), 409);
    await rejects(() => takeOverAirline(p, { account: newbie, world: { ...world, status: 'LOBBY' }, airlineId: 'a-idle', now: NOW, log: silent }), 409);
  });

  await test('two newcomers racing: exactly one wins', async () => {
    const p = fakePrisma({ airlines: [idle] });
    const results = await Promise.allSettled([
      takeOverAirline(p, { account: { id: 'n1' }, world, airlineId: 'a-idle', now: NOW, log: silent }),
      takeOverAirline(p, { account: { id: 'n2' }, world, airlineId: 'a-idle', now: NOW, log: silent }),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(results.find((r) => r.status === 'rejected').reason.statusCode, 409);
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
