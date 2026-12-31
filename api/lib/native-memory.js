// Telnyx native assistant memory: the assistant's own recall of this caller's recent conversations.
// Telnyx asks the variables webhook for `memory.conversation_query` at the start of each conversation
// (answer within 1s or it is skipped). SAFETY: one Lola assistant can serve many salons, so the query
// is ALWAYS filtered by BOTH the caller AND this salon's line — a caller's history with another salon
// can never surface. Anything that is not a clean E.164 number gets no memory (never a loose query).
const E164 = /^\+[1-9]\d{7,14}$/;

export function nativeMemory(from, to, { limit = 5 } = {}) {
  if (process.env.TELNYX_NATIVE_MEMORY === '0') return null;
  const f = String(from || '').trim(); const t = String(to || '').trim();
  if (!E164.test(f) || !E164.test(t)) return null;
  const n = Math.max(1, Math.min(10, Number(limit) || 5));
  return {
    conversation_query: `metadata->telnyx_end_user_target=eq.${f}&metadata->telnyx_agent_target=eq.${t}&limit=${n}&order=last_message_at.desc`
  };
}
