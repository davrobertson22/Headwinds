// Temporary bans ("suspensions"): an admin can lock an account out for a set
// number of days instead of for good.
//
// 2026-11-29: two players in Old Metal reported each other. One had sent a
// "kys" DM; the other had only answered back. The only tool was a permanent
// ban that also abandons every airline the account owns, which is too heavy
// for a lot of what lands in the queue. A temporary ban:
//   - blocks sign-in until Account.bannedUntil, then lifts by itself (no job:
//     isBanned() compares against the clock on every request),
//   - leaves the account's airlines in play, so the player comes back to the
//     game they left,
//   - still closes the open reports about the account as ACTIONED,
//   - can be escalated to a permanent ban while it runs.
//
//   node --import ./tools/_register-loader.mjs tools/temp-ban-test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { generateKeyPairSync, sign as rawSign } from 'node:crypto';
import React from 'react';
import { renderToString } from 'react-dom/server';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${(e.stack || e.message).split('\n').slice(0, 4).join('\n      ')}`); failed++; }
}

const SUPABASE_URL = 'https://project-ref.supabase.co';
const ISSUER = `${SUPABASE_URL}/auth/v1`;
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://test:test@127.0.0.1:1/test';
process.env.SUPABASE_URL = SUPABASE_URL;
process.env.SUPABASE_ANON_KEY = 'anon';
process.env.ADMIN_EMAILS = 'dave@example.com';
process.env.BANNED_EMAIL_DOMAINS = '';

const DAY = 86_400_000;

// ── In-memory prisma ─────────────────────────────────────────────────────────
const accounts = new Map(); // id -> row
const airlines = [];
const reports = [];
const byAuth = (sub) => [...accounts.values()].find((a) => a.authUserId === sub) ?? null;
const matchBanWhere = (row, where) => {
  if (!where) return true;
  if (where.bannedAt?.not === null && !row.bannedAt) return false;
  if (where.OR) {
    return where.OR.some((c) => {
      if ('bannedUntil' in c && c.bannedUntil === null) return row.bannedUntil == null;
      if (c.bannedUntil?.gt) return row.bannedUntil != null && new Date(row.bannedUntil) > c.bannedUntil.gt;
      return false;
    });
  }
  return true;
};
globalThis.__headwindsPrisma = {
  account: {
    findUnique: async ({ where }) => (where.id ? accounts.get(where.id) ?? null : byAuth(where.authUserId)),
    update: async ({ where, data }) => {
      const id = where.id ?? byAuth(where.authUserId)?.id;
      const row = { ...accounts.get(id), ...data };
      accounts.set(id, row); return row;
    },
    findMany: async ({ where } = {}) => [...accounts.values()].filter((r) => matchBanWhere(r, where)),
    create: async ({ data }) => { const row = { id: `acct-${data.authUserId}`, bannedAt: null, ...data }; accounts.set(row.id, row); return row; },
  },
  airline: {
    updateMany: async ({ where, data }) => {
      let count = 0;
      for (const a of airlines) if (a.accountId === where.accountId && a.status === where.status) { Object.assign(a, data); count++; }
      return { count };
    },
  },
  report: {
    updateMany: async ({ where, data }) => {
      let count = 0;
      for (const r of reports) if (r.reportedAccountId === where.reportedAccountId && r.status === where.status) { Object.assign(r, data); count++; }
      return { count };
    },
  },
  $transaction: async (ops) => Promise.all(ops),
};

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const JWK = { ...publicKey.export({ format: 'jwk' }), kid: 'kid-1', alg: 'ES256', use: 'sig' };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  if (String(url).endsWith('/.well-known/jwks.json')) return { ok: true, status: 200, json: async () => ({ keys: [JWK] }) };
  throw new Error(`unexpected fetch ${url}`);
};
const b64url = (v) => Buffer.from(v).toString('base64url');
let subSeq = 0;
function tokenFor(email) {
  const sub = `00000000-0000-0000-0000-${String(++subSeq).padStart(12, '0')}`;
  const h = b64url(JSON.stringify({ alg: 'ES256', kid: 'kid-1', typ: 'JWT' }));
  const p = b64url(JSON.stringify({ iss: ISSUER, sub, aud: 'authenticated', role: 'authenticated', email, user_metadata: {}, exp: Math.floor(Date.now() / 1000) + 3600 }));
  const sig = rawSign('sha256', Buffer.from(`${h}.${p}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return { sub, token: `${h}.${p}.${b64url(sig)}` };
}
const req = (token) => ({ headers: { authorization: `Bearer ${token}` }, log: {} });

const { isBanned, banMessage } = await import('../apps/headwinds-server/src/lib/bans.mjs');
const { resolveAccount } = await import('../apps/headwinds-server/src/auth.mjs');
const adminRoutes = (await import('../apps/headwinds-server/src/routes/admin.mjs')).default;

const routes = {};
await adminRoutes({
  get: (path, opts, h) => { routes[`GET ${path}`] = h; },
  post: (path, opts, h) => { routes[`POST ${path}`] = { h, opts }; },
});
const ADMIN = { id: 'acct-admin', email: 'dave@example.com' };
const banRoute = routes['POST /admin/accounts/:accountId/ban'];
const ban = (accountId, body) => banRoute.h({ params: { accountId }, body, account: ADMIN });
const unban = (accountId) => routes['POST /admin/accounts/:accountId/unban'].h({ params: { accountId }, body: {}, account: ADMIN });

function seed(id) {
  accounts.set(id, { id, authUserId: `auth-${id}`, email: `${id}@example.org`, displayName: id, bannedAt: null, bannedUntil: null, banReason: null, bannedByEmail: null, isOG: false, isSupporter: false });
  airlines.push({ id: `air-${id}`, accountId: id, status: 'ACTIVE' });
  reports.push({ id: `rep-${id}`, reportedAccountId: id, status: 'OPEN' });
}

console.log('\n── isBanned ─────────────────────────────────────────────');

await test('permanent ban, running suspension, lapsed suspension', () => {
  const now = Date.now();
  assert.equal(isBanned(null), false);
  assert.equal(isBanned({ bannedAt: null }), false);
  assert.equal(isBanned({ bannedAt: new Date(now - DAY), bannedUntil: null }, now), true);
  assert.equal(isBanned({ bannedAt: new Date(now - DAY), bannedUntil: new Date(now + DAY) }, now), true);
  assert.equal(isBanned({ bannedAt: new Date(now - 2 * DAY), bannedUntil: new Date(now - 1) }, now), false);
  assert.equal(isBanned({ bannedAt: '2026-11-01T00:00:00Z', bannedUntil: '2026-11-02T00:00:00Z' }, new Date('2026-11-01T12:00:00Z')), true);
});

await test('the message tells a suspended player when they can come back', () => {
  const m = banMessage({ bannedAt: new Date(), bannedUntil: new Date('2026-12-06T18:20:00Z'), banReason: 'abusive DM' });
  assert.match(m, /suspended until 6 Dec 2026/);
  assert.match(m, /abusive DM/);
  assert.match(banMessage({ bannedAt: new Date(), bannedUntil: null, banReason: 'spam' }), /banned: spam/);
});

console.log('\n── Sign-in gate ─────────────────────────────────────────');

await test('a running suspension is refused at sign-in; a lapsed one lets the player back in', async () => {
  const live = tokenFor('live@example.org');
  accounts.set('acct-live', { id: 'acct-live', authUserId: live.sub, email: 'live@example.org', displayName: 'live', bannedAt: new Date(Date.now() - DAY), bannedUntil: new Date(Date.now() + DAY), banReason: 'rude' });
  await assert.rejects(resolveAccount(req(live.token)), (e) => e.statusCode === 403 && /suspended until/.test(e.message));

  const lapsed = tokenFor('lapsed@example.org');
  accounts.set('acct-lapsed', { id: 'acct-lapsed', authUserId: lapsed.sub, email: 'lapsed@example.org', displayName: 'lapsed', bannedAt: new Date(Date.now() - 3 * DAY), bannedUntil: new Date(Date.now() - DAY), banReason: 'rude' });
  const a = await resolveAccount(req(lapsed.token));
  assert.equal(a.id, 'acct-lapsed');
});

console.log('\n── POST /admin/accounts/:id/ban ─────────────────────────');

await test('the route schema accepts durationDays', () => {
  const props = banRoute.opts.schema.body.properties;
  assert.ok(props.durationDays, 'durationDays in the body schema');
});

await test('a 7-day ban sets bannedUntil, keeps airlines flying, and actions the reports', async () => {
  seed('kys');
  const before = Date.now();
  const res = await ban('kys', { reason: 'abusive DM', durationDays: 7 });
  const row = accounts.get('kys');
  assert.ok(row.bannedAt);
  const until = new Date(row.bannedUntil).getTime();
  assert.ok(until >= before + 7 * DAY && until <= Date.now() + 7 * DAY, 'about 7 days out');
  assert.equal(airlines.find((a) => a.id === 'air-kys').status, 'ACTIVE', 'airline not abandoned');
  assert.equal(res.airlinesAbandoned, 0);
  const rep = reports.find((r) => r.id === 'rep-kys');
  assert.equal(rep.status, 'ACTIONED');
  assert.match(rep.resolutionNote, /Suspended 7 days: abusive DM/);
  assert.ok(res.bannedUntil, 'response carries the end date');
});

await test('a second suspension while one runs is refused; escalating to permanent is allowed', async () => {
  await assert.rejects(ban('kys', { durationDays: 3 }), (e) => e.statusCode === 409);
  const res = await ban('kys', { reason: 'kept going' });
  const row = accounts.get('kys');
  assert.equal(row.bannedUntil, null);
  assert.equal(row.banReason, 'kept going');
  assert.equal(airlines.find((a) => a.id === 'air-kys').status, 'ABANDONED');
  assert.equal(res.airlinesAbandoned, 1);
  await assert.rejects(ban('kys', { durationDays: 1 }), (e) => e.statusCode === 409);
});

await test('a permanent ban is unchanged: bannedUntil null, airlines abandoned', async () => {
  seed('spam');
  await ban('spam', { reason: 'spam' });
  assert.equal(accounts.get('spam').bannedUntil, null);
  assert.equal(airlines.find((a) => a.id === 'air-spam').status, 'ABANDONED');
});

await test('an odd duration is refused', async () => {
  seed('odd');
  await assert.rejects(ban('odd', { durationDays: 0 }), (e) => e.statusCode === 400);
  await assert.rejects(ban('odd', { durationDays: 2.5 }), (e) => e.statusCode === 400);
  await assert.rejects(ban('odd', { durationDays: 9999 }), (e) => e.statusCode === 400);
  assert.equal(accounts.get('odd').bannedAt, null);
});

await test('a lapsed suspension does not block a new ban', async () => {
  seed('again');
  Object.assign(accounts.get('again'), { bannedAt: new Date(Date.now() - 5 * DAY), bannedUntil: new Date(Date.now() - DAY), banReason: 'old' });
  await ban('again', { durationDays: 3, reason: 'again' });
  assert.ok(new Date(accounts.get('again').bannedUntil) > new Date(Date.now() + 2 * DAY));
});

console.log('\n── Ban list, search and unban ───────────────────────────');

await test('the ban list shows running bans with their end date and leaves out lapsed ones', async () => {
  seed('gone');
  Object.assign(accounts.get('gone'), { bannedAt: new Date(Date.now() - 5 * DAY), bannedUntil: new Date(Date.now() - DAY) });
  const { bans } = await routes['GET /admin/bans']({});
  const ids = bans.map((b) => b.id);
  assert.ok(ids.includes('again') && ids.includes('spam'), ids.join(','));
  assert.ok(!ids.includes('gone'), 'lapsed suspension not listed');
  assert.ok(bans.find((b) => b.id === 'again').bannedUntil);
  assert.equal(bans.find((b) => b.id === 'spam').bannedUntil, null);
});

await test('unban clears a suspension, end date included', async () => {
  await unban('again');
  const row = accounts.get('again');
  assert.equal(row.bannedAt, null);
  assert.equal(row.bannedUntil, null);
});

await test('every other ban check goes through isBanned (profiles, account DMs, API tokens)', () => {
  for (const f of ['src/routes/players.mjs', 'src/routes/accountMessages.mjs', 'src/lib/agentApi.mjs']) {
    const src = readFileSync(new URL(`../apps/headwinds-server/${f}`, import.meta.url), 'utf8');
    assert.ok(/isBanned\(/.test(src), `${f} uses isBanned`);
    assert.ok(!/\.bannedAt\)/.test(src) && !/\|\| \w+\.bannedAt/.test(src), `${f} has no bare bannedAt check`);
  }
});

console.log('\n── Ban dialog and labels (SSR) ──────────────────────────');

globalThis.window = globalThis.window ?? {};
const { BanDialog, banLabel } = await import('../apps/headwinds-web/src/BanDialog.jsx');
const AccountSearchResults = (await import('../apps/headwinds-web/src/AccountSearchResults.jsx')).default;
const strip = (h) => h.replace(/<!-- -->/g, '');

await test('the dialog offers temporary lengths and permanent, and says what each does', () => {
  const dialog = (initialLength) => strip(renderToString(React.createElement(BanDialog, { who: 'KYS', initialLength, onSubmit: () => {}, onClose: () => {} })));
  const temp = dialog(undefined);
  for (const label of ['1 day', '3 days', '7 days', '30 days', 'Permanent']) assert.ok(temp.includes(label), label);
  assert.match(temp, /airlines keep flying/i);
  assert.ok(temp.includes('Suspend for 7 days'), 'defaults to a 7-day suspension');
  assert.ok(temp.includes('KYS'));
  const perm = dialog('perm');
  assert.match(perm, /airlines are abandoned/i);
  assert.ok(perm.includes('Ban permanently'));
});

await test('labels: "banned" for permanent, "suspended until …" for a running suspension, nothing once lapsed', () => {
  assert.equal(banLabel({ bannedAt: '2026-11-01T00:00:00Z', bannedUntil: null }), 'banned');
  assert.match(banLabel({ bannedAt: new Date(), bannedUntil: new Date(Date.now() + DAY) }), /^suspended until /);
  assert.equal(banLabel({ bannedAt: new Date(Date.now() - 3 * DAY), bannedUntil: new Date(Date.now() - DAY) }), null);
});

await test('search results label a suspension and still offer Unban', () => {
  const html = strip(renderToString(React.createElement(AccountSearchResults, {
    accounts: [{ id: 'x', email: 'x@e.org', displayName: 'X', airlines: [], bannedAt: new Date().toISOString(), bannedUntil: new Date(Date.now() + DAY).toISOString(), banReason: 'rude' }],
    busyId: null, onSetOg: () => {}, onSetSupporter: () => {}, onBan: () => {}, onUnban: () => {},
  })));
  assert.match(html, /suspended until/);
  assert.ok(html.includes('>Unban<'));
});

await test('ModerationScreen opens BanDialog instead of a window.prompt', () => {
  const src = readFileSync(new URL('../apps/headwinds-web/src/App.jsx', import.meta.url), 'utf8');
  const mod = src.slice(src.indexOf('function ModerationScreen'));
  assert.match(mod, /<BanDialog/);
  assert.match(mod, /durationDays/);
  assert.ok(!/window\.prompt\(`Ban/.test(mod), 'no prompt-based ban');
});

globalThis.fetch = realFetch;
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
