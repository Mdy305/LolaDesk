/**
 * api/lib/manual-mode.js — the Lola / Manual switch on an inbox thread.
 * ════════════════════════════════════════════════════════════════
 * The owner taps "Manual" on a conversation → Lola stays quiet on that client's
 * thread (on that channel) until the owner taps "Lola" again. The inbound text is
 * still saved and the thread is marked unread, so nothing is lost.
 *
 * State lives on `conversations.human_takeover_at` / `human_takeover_reason`
 * (columns that already exist). Conversations are short-lived (a new one opens
 * after an hour of silence), so the switch is applied to every conversation of
 * the same client + channel in the last 24h, and read the same way — a Manual
 * client stays Manual when their thread rolls over.
 */

const DAY = 24 * 3600e3;
export const MANUAL_REASON = 'owner_manual';

/** Owner flips the switch. manual=true → Lola stops; false → Lola resumes. */
export async function setManual(c, tenantId, conversationId, manual, { now = Date.now() } = {}) {
  const { data: conv } = await c.from('conversations').select('id, client_id, channel')
    .eq('id', conversationId).eq('tenant_id', tenantId).maybeSingle();
  if (!conv) return { ok: false, error: 'conversation_not_found' };
  const patch = manual
    ? { human_takeover_at: new Date(now).toISOString(), human_takeover_reason: MANUAL_REASON }
    : { human_takeover_at: null, human_takeover_reason: null };
  // The thread itself, plus this client's other recent threads on the same channel.
  let q = c.from('conversations').update(patch).eq('tenant_id', tenantId);
  if (conv.client_id) {
    q = q.eq('client_id', conv.client_id).eq('channel', conv.channel).gte('started_at', new Date(now - DAY).toISOString());
  } else {
    q = q.eq('id', conv.id);
  }
  const { error } = await q;
  if (error) return { ok: false, error: String(error.message || error) };
  if (conv.client_id) { try { await c.from('conversations').update(patch).eq('id', conv.id).eq('tenant_id', tenantId); } catch (_) {} }
  return { ok: true, manual: !!manual, conversation_id: conv.id };
}

/** Is Lola switched off for this person on this channel? Never throws: on any doubt, Lola answers. */
export async function isManual(c, conv, { tenantId, clientId, channel, now = Date.now() } = {}) {
  try {
    if (conv?.human_takeover_at && conv.human_takeover_reason === MANUAL_REASON) return true;
    if (!tenantId || !clientId || !channel) return false;
    const { data } = await c.from('conversations').select('id, human_takeover_at, human_takeover_reason')
      .eq('tenant_id', tenantId).eq('client_id', clientId).eq('channel', channel)
      .gte('started_at', new Date(now - DAY).toISOString())
      .order('started_at', { ascending: false }).limit(5);
    return (data || []).some((r) => r.human_takeover_at && r.human_takeover_reason === MANUAL_REASON);
  } catch (_) { return false; }
}

/** Manual thread: keep the client's words, flag the thread for the owner, say nothing. */
export async function holdForOwner(c, conv, text) {
  try {
    if (!conv?.id) return;
    await c.from('conversations').update({ last_message: String(text || '').slice(0, 500), unread: true, updated_at: new Date().toISOString() }).eq('id', conv.id);
  } catch (_) { /* best effort */ }
}
