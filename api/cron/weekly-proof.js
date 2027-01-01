/**
 * /api/cron/weekly-proof — hourly; texts each owner their proof line on Monday ~8–10am salon time.
 * Skips weeks with nothing to prove, dedupes per week, and never texts a salon whose SMS isn't approved.
 */
import { db, e164 } from '../lib/db.js';
import { sendSms } from '../lib/sms.js';
import { salonTz } from '../lib/salon-time.js';
import { weeklyProof, proofText } from '../lib/weekly-proof.js';
import { smsApproved } from '../lib/auto-gap-fill.js';
import { cronAuthorized } from '../lib/cron-auth.js';

function localParts(now, tz) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(now);
  return { wd: f.find((x) => x.type === 'weekday')?.value, h: Number(f.find((x) => x.type === 'hour')?.value) % 24 };
}

export async function runWeeklyProof(c, { now = new Date(), send = sendSms, force = false, tzFor = salonTz } = {}) {
  const out = { sent: 0, skipped: {} };
  const skip = (r) => { out.skipped[r] = (out.skipped[r] || 0) + 1; };
  const { data: tenants } = await c.from('tenants').select('*').not('operator_phone', 'is', null).limit(2000);
  for (const t of tenants || []) {
    try {
      const tz = await tzFor(t.id);
      const lp = localParts(now, tz);
      if (!force && !(lp.wd === 'Mon' && lp.h >= 8 && lp.h < 10)) { skip('not_monday_morning'); continue; }
      const weekKey = new Date(now.getTime() - 3 * 3600e3).toISOString().slice(0, 10);
      const { data: sent } = await c.from('usage_events').select('id').eq('tenant_id', t.id).eq('kind', 'weekly_proof_sent').gte('created_at', new Date(now.getTime() - 5 * 864e5).toISOString()).limit(1);
      if (sent?.length) { skip('already_sent'); continue; }
      const text = proofText(t, await weeklyProof(c, t, { now }));
      if (!text) { skip('nothing_to_prove'); continue; }
      const to = e164(t.operator_phone); if (!to) { skip('no_phone'); continue; }
      const wa = await (await import('../lib/platform-whatsapp.js')).noticeOwner(c, t, to, text);
      const r = wa.sent ? wa : await send({ tenant: t, tenantId: t.id, to, body: text, text });
      if (!r || r.skipped || r.failed) { skip('sms_refused'); continue; }
      await c.from('usage_events').insert({ tenant_id: t.id, kind: 'weekly_proof_sent', units: 1, metadata: { week: weekKey, text } });
      out.sent++;
    } catch (e) { skip('error'); console.warn('[weekly-proof]', t?.id, String(e?.message || e)); }
  }
  return out;
}

export default async function handler(req, res) {
  if (!cronAuthorized(req)) return res.status(401).json({ ok: false });
  const c = db(); if (!c) return res.status(200).json({ ok: false, error: 'db_not_configured' });
  return res.status(200).json({ ok: true, ...(await runWeeklyProof(c)) });
}
