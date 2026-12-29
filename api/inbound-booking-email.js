// POST /api/inbound-booking-email — the universal floor.
// A salon forwards its booking platform's notification emails to its private Lola address
// (bookings-<slug>-<token>@in.loladesk.com). Telnyx delivers each one here as an `email.received`
// event; Lola reads the appointment and puts it on her calendar as busy time. Read-only by design:
// no client text, no booking written back to the platform.
//
// Always answers 200 once the signature is good, so Telnyx never retries a message we chose to ignore.
import { verifyTelnyxSig } from './lib/telnyx.js';
import { readRawBody } from './lib/telnyx-webhook-verify.js';
import { db } from './lib/db.js';

export const config = { api: { bodyParser: false } };

const DAILY_CAP = Number(process.env.EMAIL_SYNC_DAILY_CAP || 60);

async function note(c, tenantId, kind, metadata) {
  try { await c.from('usage_events').insert({ tenant_id: tenantId || null, kind, units: 1, metadata }); } catch { /* the log must never break the webhook */ }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  const raw = await readRawBody(req);
  if (!verifyTelnyxSig(req.headers || {}, raw)) return res.status(401).json({ ok: false, error: 'invalid_signature' });
  let evt; try { evt = JSON.parse(raw); } catch { return res.status(400).json({ ok: false, error: 'bad_json' }); }
  if ((evt?.data?.event_type || '') !== 'email.received') return res.status(200).json({ ok: true, ignored: 'not_inbound' });

  const c = db();
  if (!c) return res.status(200).json({ ok: false, error: 'db_not_configured' });

  try {
    const { normalizeInbound, parseRecipient, tokenOk, senderAllowed } = await import('./lib/email-inbox.js');
    const { parseBookingEmail } = await import('./lib/booking-email-parse.js');
    const { applyEmailBooking } = await import('./lib/email-booking-apply.js');
    const { salonTz } = await import('./lib/salon-time.js');
    const { upsertClient } = await import('./lib/db.js');

    const mail = normalizeInbound(evt?.data?.payload || {});
    // support@ — a person emailing LolaDesk itself becomes a ticket Lola triages (support-autopilot).
    if (mail.to.some((a) => /^support@/i.test(String(a).trim().replace(/^.*</, '').replace(/>$/, '')))) {
      const { fileSupportEmail } = await import('./lib/support-email.js');
      const r = await fileSupportEmail(c, mail);
      return res.status(200).json({ ok: true, support: r.outcome });
    }
    const target = mail.to.map((a) => parseRecipient(a)).find(Boolean);
    if (!target) { await note(c, null, 'inbound_booking_email', { outcome: 'ignored', reason: 'no_lola_address', keys: mail.keys }); return res.status(200).json({ ok: true, ignored: 'no_lola_address' }); }

    const { data: tenant } = await c.from('tenants').select('*').eq('slug', target.slug).maybeSingle();
    if (!tenant || !(await tokenOk(target.slug, target.token))) {
      await note(c, null, 'inbound_booking_email', { outcome: 'ignored', reason: 'unknown_address' });
      return res.status(200).json({ ok: true, ignored: 'unknown_address' });
    }

    if (mail.messageId) {
      const { data: seen } = await c.from('usage_events').select('id').eq('tenant_id', tenant.id).eq('kind', 'inbound_booking_email').eq('metadata->>message_id', mail.messageId).limit(1);
      if (seen?.length) return res.status(200).json({ ok: true, ignored: 'duplicate' });
    }

    const who = senderAllowed(mail.from, tenant);
    if (!who.ok) { await note(c, tenant.id, 'inbound_booking_email', { message_id: mail.messageId, outcome: 'ignored', reason: who.reason }); return res.status(200).json({ ok: true, ignored: who.reason }); }

    const since = new Date(Date.now() - 864e5).toISOString();
    const cap = await c.from('usage_events').select('id', { count: 'exact', head: true }).eq('tenant_id', tenant.id).eq('kind', 'email_sync_applied').gte('created_at', since);
    if ((cap.count || 0) >= DAILY_CAP) { await note(c, tenant.id, 'inbound_booking_email', { message_id: mail.messageId, outcome: 'ignored', reason: 'daily_cap' }); return res.status(200).json({ ok: true, ignored: 'daily_cap' }); }

    const tz = await salonTz(tenant.id).catch(() => 'America/New_York');
    const parsed = await parseBookingEmail({ from: mail.from, subject: mail.subject, text: mail.text, html: mail.html }, { tz });
    if (!parsed.ok) {
      // keys tell us whether Telnyx put the body somewhere we did not look.
      await note(c, tenant.id, 'inbound_booking_email', { message_id: mail.messageId, outcome: 'unread', reason: parsed.reason, platform: parsed.platform, keys: mail.keys, via: who.via });
      return res.status(200).json({ ok: true, unread: parsed.reason });
    }

    const done = await applyEmailBooking(c, tenant, parsed, { upsertClient });
    await note(c, tenant.id, 'inbound_booking_email', { message_id: mail.messageId, outcome: done.ok ? 'applied' : 'failed', platform: parsed.platform, via: who.via, error: done.error || null });
    if (done.ok) await note(c, tenant.id, 'email_sync_applied', { action: done.action, platform: parsed.platform, external_id: done.id, starts_at: parsed.starts_at });
    return res.status(200).json({ ok: true, applied: !!done.ok, action: done.action || null });
  } catch (e) {
    console.warn('[inbound-booking-email]', String(e?.message || e));
    return res.status(200).json({ ok: false, error: 'handled_error' });
  }
}
