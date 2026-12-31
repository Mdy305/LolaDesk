/**
 * api/lib/inbox-mirror.js — everything that reaches Lola shows up in the inbox.
 * ═══════════════════════════════════════════════════════════════════════════
 * Texts, WhatsApp, Instagram, Messenger and widget chats already create inbox threads. Two things did not:
 *   · a LEAD (take-a-message on a call, an unfinished booking, a widget form) — kept only in the alert log
 *   · a CALL handled by the Telnyx assistant — kept only on the Calls page
 * mirrorToInbox() files either one as a thread (client + conversation + message), so the owner sees ONE place.
 * Best-effort and tenant-scoped: it never throws, and never blocks the thing it mirrors.
 */
import { db, e164, upsertClient, getOrStartConversation, logMessage } from './db.js';

const clip = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

export async function mirrorToInbox({ tenantId, phone = '', name = '', channel = 'voice', text = '', role = 'user' } = {}) {
  try {
    const body = clip(text, 1000);
    if (!db() || !tenantId || !body) return { ok: false, reason: 'nothing_to_mirror' };
    const phoneE = phone ? e164(phone) : '';
    let client = null;
    if (phoneE) client = await upsertClient(tenantId, { phone: phoneE, name: name || undefined });
    const conv = await getOrStartConversation(tenantId, client?.id
      ? { clientId: client.id, channel }
      : { channel, participant: `lead:${clip(name, 40) || 'unknown'}` });
    if (!conv?.id) return { ok: false, reason: 'no_conversation' };
    await logMessage({ conversationId: conv.id, tenantId, role, content: body });
    return { ok: true, conversationId: conv.id };
  } catch (_) { return { ok: false, reason: 'error' }; }
}
