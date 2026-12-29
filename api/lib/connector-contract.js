/**
 * The connector contract — five verbs every booking platform is held to, declared honestly.
 *   see    read the real calendar           find   live open times
 *   book   create + read back               change move or cancel
 *   prove  (this file) a live test: "I can see your calendar" or "I'm blind right now"
 * `see` is never assumed from a connection row: a Boulevard Client API key books but cannot read
 * (its list returns []), and an empty list from such a connector must not read as "no bookings".
 */
import { getConnector } from './aggregator.js';

// What each connector truly does today. verified=false means written from the docs, never run
// against a real account. Edit here when a connector gains (or loses) a verb.
export const DECLARED = {
  square:           { see: true,  change: true,  verified: true  },
  boulevard_client: { see: false, change: false, verified: true,  note: 'Books live, cannot read the salon calendar (needs the Boulevard Admin API).' },
  boulevard:        { see: true,  change: false, verified: false, note: 'Admin API: needs Boulevard partner approval.' },
  vagaro:           { see: true,  change: false, verified: false },
  mindbody:         { see: true,  change: false, verified: false },
  fresha:           { see: true,  change: false, verified: false },
  booksy:           { see: true,  change: false, verified: false },
  cal_platform:     { see: true,  change: false, verified: false },
  google_calendar:  { see: true,  change: false, verified: false },
  email_sync:       { see: true,  change: false, verified: true,  note: 'Reads the platform booking emails sent to Lola.' },
  ical:             { see: true,  change: false, verified: true,  note: 'Read-only calendar feed.' },
};

/** The five verbs for one provider: find/book come from the code itself, the rest from DECLARED. */
export function capabilities(provider) {
  const d = DECLARED[provider] || {};
  let c = null; try { c = getConnector(provider); } catch { /* unknown provider */ }
  return {
    provider,
    see: !!(d.see && c && typeof c.listAppointments === 'function'),
    find: !!(c && (typeof c.liveAvailability === 'function' || typeof c.checkBoulevard === 'function')),
    book: !!(c && (typeof c.liveCreate === 'function' || typeof c.bookBoulevard === 'function')),
    change: !!d.change,
    verified: !!d.verified,
    note: d.note || null,
  };
}

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out after ' + ms / 1000 + 's')), ms))]);

/** Live test of "see": reads the next 24h. state is 'seeing' | 'blind' | 'unknown_provider'. */
export async function proveConnection(integration, { timeoutMs = 8000, now = Date.now() } = {}) {
  const provider = integration?.provider;
  const cap = capabilities(provider);
  const base = { provider, capabilities: cap, checked_at: new Date(now).toISOString() };
  let c;
  try { c = getConnector(provider); } catch { return { ...base, state: 'unknown_provider', reason: 'LolaDesk has no connector for ' + provider }; }
  if (!cap.see) return { ...base, state: 'blind', reason: cap.note || 'This connection cannot read the calendar, so Lola will take a message instead of promising a time.' };
  try {
    const rows = await withTimeout(c.listAppointments(integration, { from: new Date(now).toISOString(), to: new Date(now + 864e5).toISOString() }), timeoutMs);
    if (!Array.isArray(rows)) return { ...base, state: 'blind', reason: 'The platform answered without an appointment list.' };
    return { ...base, state: 'seeing', upcoming_24h: rows.length, reason: cap.verified ? null : 'Readable, but this connector has not been verified against a live account yet.' };
  } catch (e) {
    return { ...base, state: 'blind', reason: String(e?.message || e).slice(0, 200) };
  }
}
