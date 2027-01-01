/**
 * api/lib/platform-whatsapp.js — LolaDesk's OWN WhatsApp line (not a salon's).
 * ════════════════════════════════════════════════════════════════════
 *   • LolaDesk → salon owners: trial, payment and phone-number notices, support answers.
 *   • Anyone → LolaDesk: questions land with Customer Care Lola (customer-care.js handleCareText).
 * The number is LolaDesk's support number as soon as it is on a WhatsApp Business Account, or the one the
 * operator picks in Admin → Channels. Never a number a salon owns. Kept in platform_settings.
 * WhatsApp's rule: free text within 24h of their last message, otherwise an approved template.
 * Nothing here throws: { sent:false, reason } → the caller sends a text or an email instead.
 */
import { normalizeE164 } from './telnyx-client.js';

export const PLATFORM_KEY = 'platform_whatsapp';
const WINDOW_MS = 24 * 3600e3;
const clean = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);   // Meta refuses line breaks inside a template value

export async function platformWhatsApp(c) {
  if (!c) return null;
  try { const { data } = await c.from('platform_settings').select('value').eq('key', PLATFORM_KEY).maybeSingle(); return data?.value?.number ? data.value : null; }
  catch (_) { return null; }
}
export async function savePlatformWhatsApp(c, value) {
  const { error } = await c.from('platform_settings').upsert({ key: PLATFORM_KEY, value, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (error) throw new Error('Could not save LolaDesk’s WhatsApp number: ' + String(error.message || error).slice(0, 160));
}

/** The owner's own yes or no to WhatsApp from LolaDesk: { on, phone, at }. WhatsApp requires the yes. */
const ownerKey = (tenantId) => 'owner_whatsapp:' + tenantId;
export async function ownerWhatsApp(c, tenantId) {
  if (!c || !tenantId) return null;
  try { const { data } = await c.from('platform_settings').select('value').eq('key', ownerKey(tenantId)).maybeSingle(); return data?.value || null; }
  catch (_) { return null; }
}
export async function saveOwnerWhatsApp(c, tenantId, { on, phone }) {
  const at = new Date().toISOString();
  const { error } = await c.from('platform_settings').upsert({ key: ownerKey(tenantId), value: { on: on === true, phone: phone || null, at }, updated_at: at }, { onConflict: 'key' });
  return !error;
}

/** Did they write to LolaDesk on WhatsApp in the last 24 hours? (every message is kept as a support ticket) */
async function windowOpen(c, phone, now) {
  try {
    const { data } = await c.from('support_tickets').select('id').eq('channel', 'whatsapp').eq('phone', phone).gte('created_at', new Date(now - WINDOW_MS).toISOString()).limit(1);
    return !!data?.length;
  } catch (_) { return false; }
}

/**
 * From LolaDesk to one person. name = the salon (owner_update) or the person (support_reply).
 * → { sent, reason? }
 */
export async function sendPlatformWhatsApp(c, { to, text, name = '', template = 'owner_update', now = Date.now(), send = null } = {}) {
  try {
    const phone = normalizeE164(to || '');
    if (!phone || !String(text || '').trim()) return { sent: false, reason: 'nothing_to_send' };
    const line = await platformWhatsApp(c);
    if (!line) return { sent: false, reason: 'whatsapp_not_connected' };
    const { careOptedOut } = await import('./customer-care.js');
    if (await careOptedOut(c, phone)) return { sent: false, reason: 'opted_out' };
    const sms = await import('./sms.js');
    const msg = { from: line.number, to: phone, type: 'WHATSAPP', skipOptOut: true };
    let r;
    if (await windowOpen(c, phone, now)) r = await (send || sms.sendSMS)({ ...msg, text: String(text).trim() });
    else {
      const { data } = await c.from('whatsapp_templates').select('*').eq('waba_id', line.waba_id);
      const t = (data || []).find((x) => x.name === template && x.status === 'APPROVED');
      if (!t) return { sent: false, reason: 'template_not_approved' };
      r = await (send || sms.sendWhatsAppTemplate)({ ...msg, template: { name: t.name, language: t.language || 'en_US', template_id: t.telnyx_template_id || null, params: [clean(name, 60) || 'there', clean(text, 600)] } });
    }
    return r && !r.skipped && !r.failed && !r.error ? { sent: true } : { sent: false, reason: r?.reason || 'refused' };
  } catch (e) { return { sent: false, reason: String(e?.message || e).slice(0, 120) }; }
}
