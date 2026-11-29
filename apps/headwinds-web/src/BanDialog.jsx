// Ban dialog for the moderation panel (Admin → Open reports and Players &
// badges). Replaces the window.prompt the Ban buttons used to open, so an admin
// can pick a temporary suspension instead of a permanent ban.
//
// Presentational: the parent posts { reason, durationDays } to
// /admin/accounts/:id/ban (durationDays omitted = permanent). The server's rules
// live in apps/headwinds-server/src/lib/bans.mjs; the lengths here match
// TEMP_BAN_DAYS there. Kept in its own file so tools/temp-ban-test.mjs can
// SSR-render it.
import { useState } from 'react';

export const BAN_LENGTHS = [
  { value: '1', label: '1 day', days: 1 },
  { value: '3', label: '3 days', days: 3 },
  { value: '7', label: '7 days', days: 7 },
  { value: '30', label: '30 days', days: 30 },
  { value: 'perm', label: 'Permanent', days: null },
];

const ms = (t) => (t instanceof Date ? t.getTime() : new Date(t).getTime());

export function fmtBanUntil(t) {
  return new Date(ms(t)).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

// The chip text for an account row: "banned", "suspended until …", or null when
// it isn't banned (a suspension that has run out counts as not banned).
export function banLabel(a, now = Date.now()) {
  if (!a?.bannedAt) return null;
  if (a.bannedUntil == null) return 'banned';
  if (ms(a.bannedUntil) <= now) return null;
  return `suspended until ${fmtBanUntil(a.bannedUntil)}`;
}

export function BanDialog({ who, busy = false, error = null, initialLength = '7', onSubmit, onClose }) {
  const [length, setLength] = useState(initialLength);
  const [reason, setReason] = useState('');
  const picked = BAN_LENGTHS.find((l) => l.value === length);
  const permanent = picked.days == null;

  const submit = (ev) => {
    ev.preventDefault();
    onSubmit({ reason: reason.trim(), ...(permanent ? {} : { durationDays: picked.days }) });
  };

  return (
    <div className="hw-modal-overlay" onClick={onClose}>
      <div className="hw-modal" onClick={(e) => e.stopPropagation()}>
        <div className="hw-modal-head">
          <h3>Ban {who}</h3>
          <button className="hw-modal-close" onClick={onClose} title="Close">×</button>
        </div>
        <form className="hw-modal-body" onSubmit={submit}>
          <label>Length
            <select value={length} onChange={(e) => setLength(e.target.value)}>
              {BAN_LENGTHS.map((l) => <option key={l.value} value={l.value}>{l.label}</option>)}
            </select>
          </label>
          <p className="muted small">
            {permanent
              ? 'Permanent: they are signed out and blocked from every world, and their airlines are abandoned. Unbanning later does not bring the airlines back.'
              : `Suspended for ${picked.label}: they are signed out and blocked from every world until it ends, then let back in automatically. Their airlines keep flying while they're away.`}
          </p>
          <label>Reason <span className="muted small">(shown to them when they try to sign in)</span>
            <textarea rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Abusive messages to another player" />
          </label>
          {error && <p className="error">{String(error.message || error)}</p>}
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button className="btn" type="button" onClick={onClose}>Cancel</button>
            <button className="btn danger" type="submit" disabled={busy}>
              {busy ? 'Banning…' : permanent ? 'Ban permanently' : `Suspend for ${picked.label}`}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
