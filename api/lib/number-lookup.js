// Telnyx Number Lookup — who is texting/calling? Carrier, line type and (when the carrier has it) the caller's name.
// One lookup per client, ever (cached in client_memories 'caller_lookup'). Never blocks or breaks a reply:
// every failure is silent and returns null.
import { db, e164, setClientMemory } from './db.js';

const NOISE = /^(wireless caller|unknown|unavailable|private|anonymous|toll free|out of area)/i;

/** Pure: Telnyx lookup JSON → { line_type, carrier, caller_name } */
export function parseLookup(json) {
  const d = json?.data || {};
  const name = String(d.caller_name?.caller_name || d.caller_identity?.name || '').trim();
  return {
    line_type: d.carrier?.type || d.line_type || null,
    carrier: d.carrier?.name || null,
    caller_name: name && !NOISE.test(name) ? name : null
  };
}

export async function lookupCaller(phone, { fetchImpl = fetch, timeoutMs = 2500 } = {}) {
  const key = process.env.TELNYX_API_KEY; const p = e164(phone);
  if (!key || !p) return null;
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs);
    const r = await fetchImpl(`https://api.telnyx.com/v2/number_lookup/${encodeURIComponent(p)}?type=carrier&type=caller-name`, { headers: { Authorization: `Bearer ${key}` }, signal: ctl.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    return parseLookup(await r.json());
  } catch { return null; }
}

/** "MAYA COLE" → "Maya Cole"; a business-looking CNAM is not a person's name. */
function personName(n) {
  if (!n || /\b(llc|inc|corp|co\.?|ltd|salon|spa|bank|pharmacy|school)\b/i.test(n)) return null;
  return n.toLowerCase().replace(/\b[a-z]/g, (m) => m.toUpperCase()).replace(/,/g, '').trim();
}

/**
 * First contact only: look the number up once, remember it, and if the client is still the nameless
 * default "Client", greet them by the carrier's name. Returns the lookup (or null).
 */
export async function enrichNewClient(tenantId, phone, client, deps = {}) {
  try {
    const c = (deps.c || db()); if (!c || !tenantId || !client?.id) return null;
    const p = e164(phone);
    const { data: seen } = await c.from('client_memories').select('id').eq('tenant_id', tenantId).eq('client_phone', p).eq('key', 'caller_lookup').limit(1);
    if (seen && seen.length) return null;
    const info = await (deps.lookup || lookupCaller)(p);
    await (deps.remember || setClientMemory)(tenantId, p, 'caller_lookup', { ...(info || {}), at: new Date().toISOString() });
    const nm = personName(info?.caller_name);
    if (nm && (!client.first_name || client.first_name === 'Client') && !client.last_name) {
      const parts = nm.split(/\s+/); const first = parts.shift(); const last = parts.join(' ') || null;
      await c.from('clients').update({ first_name: first, last_name: last }).eq('id', client.id).eq('tenant_id', tenantId);
      client.first_name = first; client.last_name = last;
    }
    return info;
  } catch { return null; }
}
