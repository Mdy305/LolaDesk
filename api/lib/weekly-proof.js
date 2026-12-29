/**
 * api/lib/weekly-proof.js — one honest Monday text: what Lola actually brought in.
 * ════════════════════════════════════════════════════════════════════════════
 * Counts ONLY bookings Lola made (same rule the booking fee uses: not typed in by the owner,
 * not synced from another platform), that are still on the calendar. Never takes credit for
 * bookings the owner entered. Says plainly when Lola can't see the platform's own calendar.
 */
import { isBillable, feePolicy } from './booking-fees.js';

const GONE = /^(cancel|no[-_ ]?show|noshow|declined|rejected|void)/i;
const money = (n) => '$' + Math.round(n).toLocaleString('en-US');

export async function weeklyProof(c, tenant, { now = new Date(), days = 7 } = {}) {
  const since = new Date(now.getTime() - days * 864e5).toISOString();
  const policy = { ...feePolicy(), scope: 'lola' };
  const { data: bk } = await c.from('bookings').select('id,client_id,source,status,start_time,total_amount,external_id,external_provider,created_at')
    .eq('tenant_id', tenant.id).gte('created_at', since).lte('created_at', now.toISOString()).limit(1000);
  const mine = (bk || []).filter((b) => isBillable(b, policy));
  const kept = mine.filter((b) => !GONE.test(String(b.status || '')));
  const sum = (a) => a.reduce((t, b) => t + (Number(b.total_amount) || 0), 0);
  const gap = kept.filter((b) => /gap/i.test(b.source || ''));
  const done = kept.filter((b) => new Date(b.start_time) <= now);
  const upcoming = kept.filter((b) => new Date(b.start_time) > now);

  // clients who came back after a long gap (45+ days since their last earlier booking)
  let returned = 0;
  const ids = [...new Set(kept.map((b) => b.client_id).filter(Boolean))];
  if (ids.length) {
    const { data: prior } = await c.from('bookings').select('client_id,start_time,status').eq('tenant_id', tenant.id).in('client_id', ids).lt('created_at', since).limit(2000);
    const last = new Map();
    for (const p of prior || []) { if (GONE.test(String(p.status || ''))) continue; const t = Date.parse(p.start_time); if (!last.has(p.client_id) || t > last.get(p.client_id)) last.set(p.client_id, t); }
    for (const b of kept) { const l = last.get(b.client_id); if (l && Date.parse(b.start_time) - l >= 45 * 864e5) returned++; }
  }
  const { count: offers } = await c.from('usage_events').select('id', { count: 'exact', head: true }).eq('tenant_id', tenant.id).eq('kind', 'gap_fill_offer').gte('created_at', since);
  const { count: cancels } = await c.from('bookings').select('id', { count: 'exact', head: true }).eq('tenant_id', tenant.id).gte('cancelled_at', since);
  const { count: emailSeen } = await c.from('usage_events').select('id', { count: 'exact', head: true }).eq('tenant_id', tenant.id).eq('kind', 'email_sync_applied').gte('created_at', since);
  const blind = !(await c.from('integrations').select('id').eq('tenant_id', tenant.id).limit(1)).data?.length && !emailSeen;
  return { kept: kept.length, value: sum(kept), done: done.length, upcoming: upcoming.length, gapFilled: gap.length, gapValue: sum(gap), returned,
    offers: offers || 0, cancels: cancels || 0, blind };
}

export function proofText(tenant, p) {
  const name = tenant.name || 'Your salon';
  if (!p.kept) return null;                                        // nothing to prove: say nothing
  const parts = [`${name}: this week Lola booked ${p.kept} appointment${p.kept === 1 ? '' : 's'}${p.value ? ` (about ${money(p.value)})` : ''}`];
  const bits = [];
  if (p.done) bits.push(`${p.done} already done`);
  if (p.upcoming) bits.push(`${p.upcoming} coming up`);
  if (bits.length) parts[0] += ` — ${bits.join(', ')}`;
  parts[0] += '.';
  if (p.gapFilled) parts.push(`${p.gapFilled} filled a cancelled spot${p.gapValue ? ` (${money(p.gapValue)})` : ''}.`);
  if (p.returned) parts.push(`${p.returned} client${p.returned === 1 ? '' : 's'} came back after 45+ days.`);
  if (p.blind) parts.push(`Note: I can't see your booking platform's calendar yet, so this is from LolaDesk's own record.`);
  return parts.join(' ').slice(0, 600);
}

export default { weeklyProof, proofText };
