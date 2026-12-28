/**
 * api/lib/owner-forward.js — every customer message reaches the owner.
 *
 * Lola answers clients on her own, but the owner sees every conversation:
 * a text from the salon line to the owner's phone plus an email, whichever works.
 * Never throws and never slows the client's reply. When neither the text nor the
 * email gets through, that is logged as `owner_forward_failed` so the dashboard
 * can show it instead of failing silently.
 */
import { notifyOwner } from './billing-enforce.js';
import { logUsage } from './db.js';

const LABEL = { sms: 'text', whatsapp: 'WhatsApp', web: 'website chat', voice: 'call', phone: 'call' };
const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

/** → { sent, texted, emailed, reason } */
export async function forwardToOwner(tenant, { channel = 'sms', who = '', phone = '', text = '', reply = '' } = {}) {
  if (!tenant?.id || !String(text || '').trim()) return { sent: false, reason: 'nothing_to_send' };
  const label = LABEL[channel] || channel;
  const name = who || phone || 'A client';
  const body = `${name} · ${label}: "${clip(text, 220)}"` + (reply ? `\nLola: "${clip(reply, 220)}"` : '');
  let r = { texted: false, emailed: false };
  try { r = await notifyOwner(tenant, body, { subject: `${label[0].toUpperCase() + label.slice(1)} from ${name}` }); } catch (_) {}
  const sent = !!(r.texted || r.emailed);
  try {
    await logUsage(tenant.id, sent ? 'owner_forward' : 'owner_forward_failed', 1,
      { channel, phone: phone || null, texted: !!r.texted, emailed: !!r.emailed, no_owner_phone: !tenant.operator_phone && !tenant.owner_phone });
  } catch (_) {}
  return { sent, texted: !!r.texted, emailed: !!r.emailed, reason: sent ? null : 'not_delivered' };
}
