/**
 * api/lib/platform-whatsapp.js — LolaDesk's OWN WhatsApp line (not a salon's).
 * ════════════════════════════════════════════════════════════════════
 *   • LolaDesk → every salon's owner: client messages, account notices, support answers.
 *   • A salon owner → LolaDesk: their own Lola answers (whichSalon below). Anyone else: Customer Care Lola.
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
  const { error } = await c.from('platform_settings').upsert({ key: ownerKey(tenantId), value: { on: on === true, phone: phone || null, all: true, at }, updated_at: at }, { onConflict: 'key' });
  return !error;
}

/** A message from LolaDesk to this salon's owner — only after their yes, on that very number. */
export async function noticeOwner(c, tenant, to, text) {
  try {
    const yes = await ownerWhatsApp(c, tenant?.id);
    if (!yes?.on || !yes.all || yes.phone !== normalizeE164(to || '')) return { sent: false, reason: 'no_permission' };
    return await sendPlatformWhatsApp(c, { to, text, name: tenant.name });
  } catch (_) { return { sent: false, reason: 'error' }; }
}

// ── Which salon is this owner? One cell can own several: ask once, remember, "switch salon" asks again. ──
const salonKey = (phone) => 'owner_salon:' + phone;
const readKey = async (c, key) => { try { const { data } = await c.from('platform_settings').select('value').eq('key', key).maybeSingle(); return data?.value || null; } catch (_) { return null; } };
const writeKey = async (c, key, value) => { try { await c.from('platform_settings').upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: 'key' }); } catch (_) {} };
/** → null (not an owner) | { ask } (say this) | { tenant, text } (that salon's Lola answers this text) */
export async function whichSalon(c, from, text) {
  const { getTenantsByOperatorPhone } = await import('./db.js');
  const salons = await getTenantsByOperatorPhone(from);
  if (!salons.length) return null;
  if (salons.length === 1) return { tenant: salons[0], text };
  const key = salonKey(normalizeE164(from)), st = await readKey(c, key);
  const label = (t) => `${t.name || 'Salon'}${t.phone_number ? ' ' + String(t.phone_number).replace(/^\+1(\d{3})(\d{3})(\d{4})$/, '($1) $2-$3') : ''}`;
  const ask = async (waiting) => {
    await writeKey(c, key, { options: salons.map((t) => t.id), waiting });
    return { ask: `Which salon?\n${salons.map((t, i) => `${i + 1}. ${label(t)}`).join('\n')}\nReply with the number.` };
  };
  if (/^\s*(switch|change) salons?\s*[.!]?\s*$/i.test(text)) return ask('');
  if (st?.options) {
    const n = Number((/^\s*(\d{1,2})\s*[.)]?\s*$/.exec(text) || [])[1]);
    const pick = n ? salons.find((t) => t.id === st.options[n - 1]) : null;
    if (!pick) return ask(n ? st.waiting : text);
    await writeKey(c, key, { tenant_id: pick.id });
    return st.waiting ? { tenant: pick, text: st.waiting } : { ask: `You're with ${pick.name}. What do you need? Say "switch salon" any time.` };
  }
  const known = salons.find((t) => t.id === st?.tenant_id);
  return known ? { tenant: known, text } : ask(text);
}
/** Remember that they just wrote, so a normal message is allowed for 24 hours. */
export const sawOnWhatsApp = (c, phone, now = Date.now()) => writeKey(c, 'wa_seen:' + normalizeE164(phone), { at: new Date(now).toISOString() });

/** Did they write to LolaDesk on WhatsApp in the last 24 hours? */
async function windowOpen(c, phone, now) {
  const seen = Date.parse((await readKey(c, 'wa_seen:' + phone))?.at || '') || 0;
  if (now - seen < WINDOW_MS) return true;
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
    if (await windowOpen(c, phone, now)) r = await (send || sms.sendSMS)({ ...msg, text: (template === 'owner_update' && name && !String(text).includes(name) ? `${name}\n` : '') + String(text).trim() });
    else {
      const { data } = await c.from('whatsapp_templates').select('*').eq('waba_id', line.waba_id);
      const t = (data || []).find((x) => x.name === template && x.status === 'APPROVED');
      if (!t) return { sent: false, reason: 'template_not_approved' };
      r = await (send || sms.sendWhatsAppTemplate)({ ...msg, template: { name: t.name, language: t.language || 'en_US', template_id: t.telnyx_template_id || null, params: [clean(name, 60) || 'there', clean(text, 600)] } });
    }
    return r && !r.skipped && !r.failed && !r.error ? { sent: true } : { sent: false, reason: r?.reason || 'refused' };
  } catch (e) { return { sent: false, reason: String(e?.message || e).slice(0, 120) }; }
}
