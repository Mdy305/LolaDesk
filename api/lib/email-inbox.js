/**
 * api/lib/email-inbox.js — each salon's private Lola booking inbox.
 * ════════════════════════════════════════════════════════════════════════════
 * Address:  bookings-<slug>-<token>@<LOLA_INBOUND_EMAIL_DOMAIN>   (default in.loladesk.com)
 * The token is an HMAC of the slug, so the address cannot be guessed: anyone who can email it
 * has been given it. A sender check on top keeps strangers' mail off the calendar.
 *
 * Telnyx does not document the exact `email.received` payload, so normalizeInbound() is
 * deliberately tolerant about field names. The webhook records which keys it saw whenever it
 * cannot read a message, so the first real test email shows exactly what to adjust.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const inboundDomain = (env = process.env) => String(env.LOLA_INBOUND_EMAIL_DOMAIN || 'in.loladesk.com').toLowerCase();

let _key = null;
async function loadSecret() {
  if (_key) return _key;
  try {
    const m = await import('./derived-secret.js');
    const s = m.derivedSecret('lola-inbox');
    if (s) { _key = String(s); return _key; }
  } catch { /* fall back below */ }
  return String(process.env.LOLA_INBOX_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || '');
}

export async function inboxToken(slug) {
  const key = await loadSecret();
  if (!key) return null;
  return createHmac('sha256', key).update(String(slug || '').toLowerCase()).digest('hex').slice(0, 10);
}

export async function inboxAddress(slug, env = process.env) {
  const tok = await inboxToken(slug);
  return tok ? `bookings-${String(slug).toLowerCase()}-${tok}@${inboundDomain(env)}` : null;
}

/** 'Name <bookings-mma-ab12cd34ef@in.loladesk.com>' → { slug, token } | null */
export function parseRecipient(addr, env = process.env) {
  const a = bareAddress(addr);
  const m = /^bookings-([a-z0-9][a-z0-9-]*)-([0-9a-f]{10})@(.+)$/.exec(a);
  if (!m || m[3] !== inboundDomain(env)) return null;
  return { slug: m[1], token: m[2] };
}

export async function tokenOk(slug, token) {
  const want = await inboxToken(slug);
  if (!want || !token || want.length !== String(token).length) return false;
  try { return timingSafeEqual(Buffer.from(want), Buffer.from(String(token).toLowerCase())); } catch { return false; }
}

export function bareAddress(v) {
  if (!v) return '';
  if (typeof v === 'object') v = v.email || v.address || v.value || '';
  const s = String(v).trim();
  const m = /<([^>]+)>/.exec(s);
  return (m ? m[1] : s).trim().toLowerCase();
}

const pick = (o, keys) => { for (const k of keys) { const v = o?.[k]; if (v != null && v !== '') return v; } return undefined; };
const asList = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);

/** Tolerant reader for the Telnyx `email.received` payload. */
export function normalizeInbound(payload = {}) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const body = p.body && typeof p.body === 'object' ? p.body : {};
  const content = p.content && typeof p.content === 'object' ? p.content : {};
  const recipients = [
    ...asList(pick(p, ['to', 'recipients', 'recipient', 'envelope_to'])),
    ...asList(p.envelope?.to), ...asList(p.headers?.to),
  ].map(bareAddress).filter(Boolean);
  return {
    from: bareAddress(pick(p, ['from', 'sender', 'mail_from', 'envelope_from']) ?? p.envelope?.from ?? p.headers?.from),
    to: [...new Set(recipients)],
    subject: String(pick(p, ['subject']) ?? p.headers?.subject ?? '').slice(0, 300),
    text: String(pick(p, ['text', 'text_body', 'body_text', 'plain']) ?? body.text ?? content.text ?? (typeof p.body === 'string' ? p.body : '') ?? ''),
    html: String(pick(p, ['html', 'html_body', 'body_html']) ?? body.html ?? content.html ?? ''),
    messageId: String(pick(p, ['id', 'message_id', 'messageId']) ?? ''),
    keys: Object.keys(p).sort(),
  };
}

const PLATFORM_SENDERS = /(joinblvd|blvd|boulevard|vagaro|mindbody|fresha|booksy|squareup|square\.site|glossgenius|acuity|phorest|zenoti|meevo|schedulicity|setmore|calendly)/i;

/**
 * Who may put an appointment on a salon's calendar by email? The owner (forwarding the
 * platform's notice) or the platform itself. Anyone else is ignored.
 */
export function senderAllowed(from, tenant = {}) {
  const f = bareAddress(from);
  if (!f) return { ok: false, reason: 'no_sender' };
  const owners = [tenant.owner_email, tenant.email, tenant.contact_email].map(bareAddress).filter(Boolean);
  if (owners.includes(f)) return { ok: true, via: 'owner' };
  const domain = f.split('@')[1] || '';
  if (PLATFORM_SENDERS.test(domain)) return { ok: true, via: 'platform' };
  return { ok: false, reason: 'sender_not_allowed' };
}

export default { inboxAddress, inboxToken, parseRecipient, tokenOk, normalizeInbound, senderAllowed, bareAddress, inboundDomain };
