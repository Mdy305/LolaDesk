// Telnyx Agent Memory (beta): one long-term profile per client PER SALON, shared by calls and texts.
// OFF unless TELNYX_AGENT_MEMORY=1. Every function is best-effort and never throws or blocks Lola.
// SAFETY: the profile id always carries the salon id AND the caller's number, so one salon's client
// history can never be read for another salon. Anything that is not a real salon id + E.164 number gets no profile.
const BASE = 'https://api.telnyx.com/v2/ai/memory/namespaces/default';
const E164 = /^\+[1-9]\d{7,14}$/;
const SAFE_ID = /^[A-Za-z0-9_-]{6,64}$/;

export const memoryEnabled = () => process.env.TELNYX_AGENT_MEMORY === '1' && !!process.env.TELNYX_API_KEY;

export function profileId(tenantId, phone) {
  const t = String(tenantId || '').trim(); const p = String(phone || '').trim();
  if (!SAFE_ID.test(t) || !E164.test(p)) return null;
  return `salon:${t}:caller:${p}`;
}

const headers = () => ({ Authorization: `Bearer ${process.env.TELNYX_API_KEY}`, 'Content-Type': 'application/json' });
const withTimeout = async (ms, run) => { const ac = new AbortController(); const t = setTimeout(() => ac.abort(), ms); try { return await run(ac.signal); } finally { clearTimeout(t); } };

// The precomputed profile card — fast, no query. Returns clean text or null (never a null/empty card).
export async function getCard(tenantId, phone, { fetchImpl = fetch, timeoutMs = 600, maxChars = 1200 } = {}) {
  try {
    if (!memoryEnabled()) return null;
    const id = profileId(tenantId, phone); if (!id) return null;
    const r = await withTimeout(timeoutMs, signal => fetchImpl(`${BASE}/profiles/${encodeURIComponent(id)}/summary`, { headers: headers(), signal }));
    if (!r || !r.ok) return null;
    const j = await r.json();
    const text = String(j?.data?.text || '').replace(/\s+/g, ' ').trim();
    return text ? text.slice(0, maxChars) : null;
  } catch (_) { return null; }
}

// Store one exchange. A fresh session id per exchange (re-sending an id would REPLACE that session).
export async function ingestExchange(tenantId, phone, { user, assistant, sessionId } = {}, { fetchImpl = fetch, timeoutMs = 1500 } = {}) {
  try {
    if (!memoryEnabled()) return false;
    const id = profileId(tenantId, phone); if (!id) return false;
    const messages = [];
    if (String(user || '').trim()) messages.push({ role: 'user', content: String(user).slice(0, 2000) });
    if (String(assistant || '').trim()) messages.push({ role: 'assistant', content: String(assistant).slice(0, 2000) });
    if (!messages.length) return false;
    const sid = String(sessionId || `x-${String(tenantId).slice(0, 12)}-${String(phone).replace(/\D/g, '')}-${Date.now()}`).slice(0, 128);
    const r = await withTimeout(timeoutMs, signal => fetchImpl(`${BASE}/profiles/${encodeURIComponent(id)}/ingest?session_id=${encodeURIComponent(sid)}`, { method: 'POST', headers: headers(), body: JSON.stringify({ messages }), signal }));
    return !!(r && r.ok);
  } catch (_) { return false; }
}

// Store one plain-language fact (e.g. a call summary). Same text twice writes the same memory, so retries are safe.
export async function rememberFact(tenantId, phone, text, { fetchImpl = fetch, timeoutMs = 1500 } = {}) {
  try {
    if (!memoryEnabled()) return false;
    const id = profileId(tenantId, phone); if (!id) return false;
    const t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 1500);
    if (!t) return false;
    const r = await withTimeout(timeoutMs, signal => fetchImpl(`${BASE}/profiles/${encodeURIComponent(id)}/remember`, { method: 'POST', headers: headers(), body: JSON.stringify({ text: t }), signal }));
    return !!(r && r.ok);
  } catch (_) { return false; }
}
