/**
 * api/lib/conductor.js — the contact conductor.
 * ═════════════════════════════════════════════
 * Seven autopilot agents each decide on their own to text a client. Alone, each is polite. Together they could
 * send one client a missed-call text, a rebooking nudge, a gap-fill offer and a review request in a single day.
 *
 * The conductor is the ONE place that decides whether a proactive text may go out right now. Every autopilot
 * text passes through sendAutopilotSms(), which asks decideTouch() first and calls recordTouch() after a send.
 * Replies to a client who just wrote in never come here: answering is always allowed.
 *
 * Rules (all conservative, all in one place):
 *   1. Quiet hours      — proactive texts only 8:00–21:00 in the salon's local time. Unknown zone → no.
 *   2. Daily cap        — at most 1 proactive text per client per rolling 24h.
 *   3. Weekly cap       — at most 3 per client per rolling 7 days.
 * Agents run in priority order (missed-call recovery first), so the highest-intent message takes the slot.
 * A refused touch is not lost: the agents' own look-back windows keep the client eligible for the next run.
 * Ledger: usage_events rows of kind 'autopilot_touch' (no new table). Kill switch: LOLA_CONDUCTOR=0.
 */
import { db, e164, logUsage } from './db.js';
import { getBookingSettings } from './booking-repository.js';
import { localHour } from './call-hours.js';

export const TOUCH_KIND = 'autopilot_touch';
export const TEXT_FROM_HOUR = 8;     // inclusive
export const TEXT_TO_HOUR = 21;      // exclusive
export const DAILY_CAP = 1;
export const WEEKLY_CAP = 3;
const DAY = 24 * 3600 * 1000;

export function conductorEnabled() { return String(process.env.LOLA_CONDUCTOR ?? '1') !== '0'; }

const digits = p => String(e164(p) || p || '').replace(/\D/g, '');

// Pure rule check — easy to test. `touches` = timestamps (ms) of this client's earlier proactive texts.
export function judgeTouch({ now, timeZone, touches = [] }) {
  const h = localHour(now, timeZone);
  if (h === null) return { allow: false, reason: 'unknown_time_zone' };
  if (h < TEXT_FROM_HOUR || h >= TEXT_TO_HOUR) return { allow: false, reason: 'quiet_hours' };
  const inDay = touches.filter(t => now - t < DAY).length;
  if (inDay >= DAILY_CAP) return { allow: false, reason: 'daily_cap' };
  const inWeek = touches.filter(t => now - t < 7 * DAY).length;
  if (inWeek >= WEEKLY_CAP) return { allow: false, reason: 'weekly_cap' };
  return { allow: true };
}

// Fails CLOSED: if the ledger can't be read we do not text.
export async function decideTouch({ tenantId, to, now = Date.now() } = {}) {
  if (!conductorEnabled()) return { allow: true, reason: 'conductor_off' };
  const c = db();
  if (!c || !tenantId || !to) return { allow: false, reason: 'missing_context' };
  try {
    const settings = await getBookingSettings(tenantId).catch(() => null);
    const timeZone = settings?.timezone || 'America/New_York';
    const { data, error } = await c.from('usage_events').select('metadata')
      .eq('tenant_id', tenantId).eq('kind', TOUCH_KIND)
      .order('created_at', { ascending: false }).limit(3000);
    if (error) return { allow: false, reason: 'ledger_unreadable' };
    const want = digits(to);
    const touches = (data || []).filter(r => digits(r?.metadata?.to) === want)
      .map(r => new Date(r.metadata?.at).getTime()).filter(t => Number.isFinite(t) && t <= now + 60000);
    return judgeTouch({ now, timeZone, touches });
  } catch (_) { return { allow: false, reason: 'ledger_unreadable' }; }
}

export async function recordTouch({ tenantId, to, agent = null, now = Date.now(), channel = 'sms' } = {}) {
  if (!conductorEnabled() || !tenantId || !to) return;
  try { await logUsage(tenantId, TOUCH_KIND, 1, { to: digits(to), agent, channel, at: new Date(now).toISOString() }); } catch (_) {}
}
