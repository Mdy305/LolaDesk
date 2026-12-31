/**
 * api/lib/call-insights.js — Telnyx post-call insights → Calls page
 * ═══════════════════════════════════════════════════════════════════
 * Telnyx AI Assistants generate post-conversation insights (summary, outcome,
 * transcript) for every LolaBrain call and deliver them as
 * `call.conversation_insights.generated` events to the insight group's webhook.
 *
 * The event payload carries only call ids (call_control_id / call_session_id /
 * call_leg_id) — no tenant. Tenant is resolved from the `call_sessions` map that
 * /api/agent-variables records at conversation start (it knows the dialed
 * number), falling back to an existing `calls` row that already carries the id.
 *
 * Exactly-once: a unique index on calls.insight_id means a redelivered event
 * (same event id) is skipped instead of double-applied.
 */

import { findCallRow, upsertCallRow } from './call-row.js';

// ── parse ───────────────────────────────────────────────────────────────────
export function parseInsightsEvent(body) {
  const data = body?.data || {};
  const payload = data.payload || {};
  return {
    eventType: data.event_type || body?.event_type || '',
    eventId: data.id || null,
    occurredAt: data.occurred_at || payload.occurred_at || null,
    callControlId: payload.call_control_id || null,
    callSessionId: payload.call_session_id || null,
    callLegId: payload.call_leg_id || null,
    durationSec: payload.duration_sec ?? null,   // a 0-second hang-up is 0, not unknown
    from: typeof payload.from === 'string' ? payload.from : (payload.from?.phone_number || null),
    to: typeof payload.to === 'string' ? payload.to : (payload.to?.phone_number || null),
    results: Array.isArray(payload.results)
      ? payload.results.map(r => ({ insightId: r?.insight_id || null, result: r?.result ?? null }))
      : []
  };
}

// ── classify ─────────────────────────────────────────────────────────────────
// Each insight result is a string or object. Shape-dispatch, so template order
// and ids never matter: the summary template returns { summary, outcome,
// booked, duration_seconds } and the transcript template returns
// { transcript: [{ role, content }] }.
export function classifyResults(results) {
  const out = { summary: null, outcome: null, booked: null, durationSeconds: null, transcript: null };
  for (const r of (results || [])) {
    let val = r?.result;
    if (typeof val === 'string') {
      const t = val.trim();
      if (t.startsWith('{') || t.startsWith('[')) {
        try { val = JSON.parse(t); } catch { /* keep the raw string */ }
      }
    }
    if (!val) continue;
    if (typeof val === 'object') {
      if (Array.isArray(val.transcript) && val.transcript.length) out.transcript = val.transcript;
      if (typeof val.summary === 'string') out.summary = val.summary;
      if (typeof val.outcome === 'string') out.outcome = val.outcome;
      if (typeof val.booked === 'boolean') out.booked = val.booked;
      if (Number.isFinite(Number(val.duration_seconds))) out.durationSeconds = Number(val.duration_seconds);
    } else if (typeof val === 'string') {
      if (!out.summary) out.summary = val;
    }
  }
  return out;
}

// ── persist ─────────────────────────────────────────────────────────────────
/** The transcript as the Calls screen reads it (recording_url carries "Caller:/Lola:" lines). */
export function transcriptText(transcript) {
  if (transcript == null) return null;
  if (typeof transcript === 'string') return transcript.trim() || null;
  if (!Array.isArray(transcript)) return null;
  const who = (r) => /^(assistant|agent|lola|ai|bot)$/i.test(String(r || '')) ? 'Lola' : 'Caller';
  const lines = transcript
    .map((t) => (t && typeof t === 'object') ? `${who(t.role)}: ${String(t.content ?? t.text ?? '').replace(/\s+/g, ' ').trim()}` : String(t || '').trim())
    .filter((l) => l && !/^(Lola|Caller):\s*$/.test(l));
  return lines.length ? lines.join('\n') + '\n' : null;
}
const q1 = (p) => Promise.resolve(p).then((r) => r, () => ({ data: null }));   // supabase builders have no .catch

export async function persistCallInsights(client, parsed, classified) {
  if (!client) return { mode: 'ignored', reason: 'no database' };
  const { callControlId, callSessionId, callLegId, eventId, occurredAt } = parsed;
  if (!callControlId && !callSessionId) return { mode: 'ignored', reason: 'no call identifiers' };

  // Exactly-once: same event id delivered again (Telnyx retry) → already applied.
  if (eventId) {
    const dup = await q1(client.from('calls').select('id').eq('insight_id', eventId).maybeSingle());
    if (dup?.data?.id) return { mode: 'duplicate', callId: dup.data.id };
  }

  // Resolve tenant: session map first (conversation start), then an existing
  // calls row that already carries the id.
  let tenantId = null, fromNumber = null, toNumber = null;
  if (callControlId) {
    const sess = await q1(client.from('call_sessions')
      .select('tenant_id,from_number,to_number')
      .eq('call_control_id', callControlId)
      .maybeSingle());
    if (sess?.data?.tenant_id) {
      tenantId = sess.data.tenant_id;
      fromNumber = sess.data.from_number || null;
      toNumber = sess.data.to_number || null;
    }
  }

  // ONE row per call: ALWAYS look for the row this call already has (the live row agent-variables
  // or the voice line wrote) — inside the session's salon when it is known.
  let existing = null;
  try {
    existing = await findCallRow(client, { tenantId, callControlId, callSessionId, select: 'id,tenant_id,from_number,to_number,status,recording_url' });
  } catch { existing = null; }
  if (existing && !tenantId) tenantId = existing.tenant_id;
  if (existing) {
    if (!fromNumber) fromNumber = existing.from_number || null;
    if (!toNumber) toNumber = existing.to_number || null;
  }
  if (!tenantId) return { mode: 'ignored', reason: 'no tenant resolvable' };

  // Canonical columns only (outcome/transcript are generated from status/recording_url).
  const patch = {};
  if (classified.summary != null) patch.summary = classified.summary;
  const outcome = classified.outcome != null ? String(classified.outcome).trim().toLowerCase().slice(0, 40) : (classified.booked === true ? 'booked' : null);
  const text = transcriptText(classified.transcript);
  if (text && !String(existing?.recording_url || '').trim()) patch.recording_url = text;
  if (classified.durationSeconds != null) patch.duration_seconds = classified.durationSeconds;
  if (callSessionId) patch.call_session_id = callSessionId;
  if (callLegId) patch.call_leg_id = callLegId;
  if (eventId) patch.insight_id = eventId;
  patch.insight_at = occurredAt ? new Date(occurredAt).toISOString() : new Date().toISOString();
  // The insights event fires at conversation end — a live row must be closed too, or the Lola Live
  // panel would stream it forever. A row the voice line already marked booked stays booked.
  const LIVE = ['ringing', 'in_progress', 'processing', 'dialing', 'connected', 'answered'];
  if (existing && existing.status === 'booked') { /* the voice line saw the booking happen: keep it */ }
  else if (outcome) patch.status = outcome;
  else if (!existing || !existing.status || LIVE.includes(String(existing.status))) patch.status = 'completed';

  let callId = null, mode = 'created';
  try {
    const r = await upsertCallRow(client, { tenantId, callControlId, callSessionId, patch,
      insert: { from_number: fromNumber, to_number: toNumber, direction: 'inbound', status: 'completed' } });
    if (r.mode === 'error') return { mode: 'error', error: r.error };
    callId = r.id; mode = r.mode;
  } catch (e) {
    return { mode: 'error', error: String(e && e.message || e) };
  }

  // ── INBOX: every call Lola handled is a thread the owner can read, next to texts and chats ──
  if (callId && fromNumber && classified.summary) {
    try {
      const { mirrorToInbox } = await import('./inbox-mirror.js');
      const o = classified.outcome ? ` (${String(classified.outcome).slice(0, 30)})` : '';
      await mirrorToInbox({ tenantId, phone: fromNumber, channel: 'voice', text: `Phone call${o}: ${classified.summary}` });
    } catch (_) { /* the call row is saved */ }
  }

  // ── LEARN: Lola remembers every call, per caller ──
  // The insight (summary/outcome) is written to client_memories keyed by the
  // caller's number, so the NEXT call's caller_brief (agent-variables) can
  // say "last call was ..." — she literally gets better every day. Tenant-
  // scoped, never touches another salon's memory. Best-effort: a memory
  // write failure must never fail the insights webhook itself.
  if (callId && fromNumber && (classified.summary != null || classified.outcome != null)) {
    try {
      const digits = String(fromNumber).replace(/\D/g, '');
      const phoneE = digits ? '+' + digits : fromNumber;
      const memory = {
        tenant_id: tenantId,
        client_phone: phoneE,
        key: 'last_call',
        value: {
          outcome: classified.outcome || null,
          summary: classified.summary || null,
          booked: classified.booked ?? null,
          duration_seconds: classified.durationSeconds || null,
          at: new Date().toISOString()
        }
      };
      await q1(client.from('client_memories').upsert(memory, { onConflict: 'tenant_id,client_phone,key' })
        .select().maybeSingle());
    } catch (e) {
      /* memory write is best-effort — never fail the webhook */
    }
    // Same call, into Telnyx Agent Memory (shared with texts). Off unless TELNYX_AGENT_MEMORY=1; never throws.
    try {
      const { rememberFact } = await import('./agent-memory.js');
      const digits2 = String(fromNumber).replace(/\D/g, '');
      const bits = [classified.outcome && `Outcome: ${classified.outcome}.`, classified.summary && `Summary: ${classified.summary}`, classified.booked ? 'They booked.' : ''].filter(Boolean).join(' ');
      if (bits) await rememberFact(tenantId, digits2 ? '+' + digits2 : fromNumber, `Phone call on ${new Date().toISOString().slice(0, 10)}. ${bits}`);
    } catch (_) { /* best-effort */ }
  }

  return { mode, callId };
}

// ── end ─────────────────────────────────────────────────────────────────
// call.conversation.ended — the assistant's hangup signal. Payload carries the
// full id trio (call_control_id / call_session_id / call_leg_id) plus duration.
// Gracefully closes matching live calls rows so the operator's Lola Live panel
// returns to Standing by the moment the call ends. Never crashes and never
// rewrites rows that are already terminal (completed / answered / booked / …).
export async function markConversationEnded(client, parsed) {
  if (!client) return { mode: 'ignored', reason: 'no database' };
  const { callControlId, callSessionId, callLegId, durationSec } = parsed;
  if (!callControlId && !callSessionId) return { mode: 'ignored', reason: 'no call identifiers' };

  try {
    const q = client.from('calls').select('id,status');
    if (callControlId && callSessionId) q.or(`telnyx_call_control_id.eq.${callControlId},call_session_id.eq.${callSessionId}`);
    else if (callControlId) q.eq('telnyx_call_control_id', callControlId);
    else q.eq('call_session_id', callSessionId);
    const { data = [], error } = await q.limit(25);
    if (error) return { mode: 'error', error: String(error.message || error) };
    if (!data.length) return { mode: 'ignored', reason: 'no matching call row' };

    const LIVE_STATUS = ['ringing', 'in_progress', 'processing', 'dialing', 'connected'];
    const patch = { status: 'completed' };
    if (callSessionId) patch.call_session_id = callSessionId;
    if (callLegId) patch.call_leg_id = callLegId;
    if (durationSec != null) patch.duration_seconds = Number(durationSec) || null;

    let closed = 0;
    for (const row of data) {
      const st = String(row.status || '');
      if (st && !LIVE_STATUS.includes(st)) continue; // already terminal — never touch
      await client.from('calls').update(patch).eq('id', row.id);
      closed += 1;
    }
    return { mode: closed ? 'closed' : 'ignored', closed, reason: closed ? undefined : 'already terminal' };
  } catch (e) {
    return { mode: 'error', error: String(e && e.message || e) };
  }
}
