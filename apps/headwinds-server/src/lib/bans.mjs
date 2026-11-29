// Account bans, permanent and temporary. One place decides whether an account
// is locked out, so auth, profiles, account DMs and the agent API agree.
//
// A ban is Account.bannedAt (+ banReason, bannedByEmail). A TEMPORARY ban — a
// suspension — also sets bannedUntil, and simply stops counting once that time
// passes: nothing clears the columns, so the admin panel can still see that a
// suspension happened until the next ban or an unban overwrites them.

const DAY_MS = 86_400_000;

// The lengths the moderation panel offers. The route accepts any whole number
// of days in [1, MAX_BAN_DAYS] so a future option needs no server change.
export const TEMP_BAN_DAYS = [1, 3, 7, 30];
export const MAX_BAN_DAYS = 365;

const ms = (t) => (t instanceof Date ? t.getTime() : typeof t === 'number' ? t : new Date(t).getTime());

export function isBanned(account, now = Date.now()) {
  if (!account?.bannedAt) return false;
  if (account.bannedUntil == null) return true;
  return ms(account.bannedUntil) > ms(now);
}

export function isTemporaryBan(account, now = Date.now()) {
  return isBanned(account, now) && account.bannedUntil != null;
}

export function banEndsAt(days, now = Date.now()) {
  return new Date(ms(now) + days * DAY_MS);
}

export function validBanDays(days) {
  return Number.isInteger(days) && days >= 1 && days <= MAX_BAN_DAYS;
}

// "6 Dec 2026, 18:20 UTC" — the server can't know the player's zone.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function fmtBanEnd(t) {
  const d = new Date(ms(t));
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${hh}:${mm} UTC`;
}

// What the locked-out player is told on their next request.
export function banMessage(account) {
  if (account?.bannedUntil != null) {
    const base = `Your account is suspended until ${fmtBanEnd(account.bannedUntil)}`;
    return account.banReason ? `${base}: ${account.banReason}` : `${base}.`;
  }
  return account?.banReason
    ? `Your account has been banned: ${account.banReason}`
    : 'Your account has been banned.';
}

// The ban columns as the admin panel should see them: a lapsed suspension
// reads as not banned.
export function activeBanFields(a, now = Date.now()) {
  if (!isBanned(a, now)) return { bannedAt: null, bannedUntil: null, banReason: null, bannedByEmail: null };
  return { bannedAt: a.bannedAt, bannedUntil: a.bannedUntil ?? null, banReason: a.banReason ?? null, bannedByEmail: a.bannedByEmail ?? null };
}
