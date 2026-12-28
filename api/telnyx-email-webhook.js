// POST /api/telnyx-email-webhook — delivery events for email sent through the Telnyx Email API
// (delivered, bounced, complained...). Verifies the Telnyx signature, records the outcome so a
// failed owner alert is visible instead of silent, and always answers 200 so Telnyx doesn't retry.
import { verifyTelnyxSig } from './lib/telnyx.js';
import { readRawBody } from './lib/telnyx-webhook-verify.js';
import { db } from './lib/db.js';

export const config = { api: { bodyParser: false } };

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  const raw = await readRawBody(req);
  if (!verifyTelnyxSig(req.headers || {}, raw)) return res.status(401).json({ ok: false, error: 'invalid_signature' });
  let payload;
  try { payload = JSON.parse(raw); } catch { return res.status(400).json({ ok: false, error: 'bad_json' }); }

  const event = payload?.data?.event_type || 'email.unknown';
  const p = payload?.data?.payload || {};
  const bad = /bounce|fail|reject|complain|drop|block/i.test(event);
  console.log('[telnyx-email]', event, p.id || '', p.to || p.recipient || '');
  if (bad) {
    try {
      const c = db();
      if (c) await c.from('usage_events').insert({ kind: 'email_delivery_failed', units: 1,
        metadata: { event, id: p.id || null, to: p.to || p.recipient || null, reason: p.reason || p.error || null } });
    } catch (_) {}
  }
  return res.status(200).json({ ok: true });
}
