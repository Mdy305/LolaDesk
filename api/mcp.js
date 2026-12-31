/**
 * api/mcp.js — Lola's booking tools as ONE MCP server (JSON-RPC over HTTP, stateless).
 * A Telnyx assistant connects once (Tools → MCP Servers → type HTTP) and gets the same tools every
 * channel uses. This is a THIN ADAPTER: every tool call is passed into api/lola-tools.js, so all of its
 * protections still apply (signed key, caller-ID checks for private actions, paid-account gate, lead capture).
 *
 * URL to give Telnyx:  https://www.loladesk.com/api/mcp?k=<tool key>&to={{telnyx_agent_target}}&from={{telnyx_end_user_target}}
 *   (or &salon=<signed salon id> for a single-salon assistant). The salon and the caller come ONLY from this URL,
 *   never from what the model types — and if the salon is not identified, EVERY tool refuses (fail closed).
 */
import { toolKeyOk } from './lib/tool-key.js';

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const str = (description) => ({ type: 'string', description });
const obj = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: true });

export const TOOLS = [
  { name: 'list_services', description: "The salon's real menu of services.", inputSchema: obj() },
  { name: 'get_pricing', description: 'Price and duration of a service, optionally for one stylist.', inputSchema: obj({ service: str('Service name'), stylist: str('Stylist name, optional') }, ['service']) },
  { name: 'recommend_service', description: 'Suggest a service from what the client wants to achieve.', inputSchema: obj({ goal: str('What the client wants, in their words') }, ['goal']) },
  { name: 'check_availability', description: 'Open times for a service on a day. Always check before offering a time.', inputSchema: obj({ service: str('Service name'), date: str('Day, e.g. 2026-01-08 or "next Friday"'), time: str('Preferred time, optional'), stylist: str('Stylist, optional') }, ['service', 'date']) },
  { name: 'book_appointment', description: 'Book an appointment. Collect the name and mobile first, then confirm a checked time.', inputSchema: obj({ client_name: str('Full name'), client_phone: str('Mobile number'), service: str('Service name'), date: str('Day'), time: str('Time'), stylist: str('Stylist, optional'), client_email: str('Email, optional') }, ['client_name', 'client_phone', 'service', 'date', 'time']) },
  { name: 'confirm_booking', description: "The caller's next booking, to confirm it. Only works for the verified caller's own number.", inputSchema: obj() },
  { name: 'reschedule_appointment', description: "Move the caller's booking. Only for the verified caller's own bookings.", inputSchema: obj({ booking_id: str('Booking id, optional'), new_date: str('New day'), new_time: str('New time') }, ['new_date', 'new_time']) },
  { name: 'cancel_appointment', description: "Cancel the caller's booking. Only for the verified caller's own bookings.", inputSchema: obj({ booking_id: str('Booking id, optional') }) },
  { name: 'detect_upsell_opportunity', description: "Real add-ons from this salon's menu that suit the booked service.", inputSchema: obj({ service: str('The service being booked') }, ['service']) },
  { name: 'waitlist_add', description: 'Put a client on the waitlist when nothing suits.', inputSchema: obj({ client_name: str('Name'), service: str('Service'), date: str('Day wanted'), time: str('Time wanted') }) },
  { name: 'rebook_next_visit', description: "Offer the caller's next visit at the right interval for their service. Verified caller only.", inputSchema: obj() },
  { name: 'capture_lead', description: 'Save a name, number and what they want when a booking cannot be finished now.', inputSchema: obj({ client_name: str('Name'), client_phone: str('Mobile number'), service_requested: str('What they want') }, ['client_phone']) },
  { name: 'take_message', description: 'Take a message for the salon.', inputSchema: obj({ message: str('The message') }, ['message']) },
  { name: 'escalate', description: 'Hand the conversation to a person at the salon.', inputSchema: obj({ message: str('Why, in one line'), client_name: str('Name, optional') }, ['message']) },
  { name: 'recall_client', description: 'What the salon knows about the verified caller (name, usual stylist, last visit).', inputSchema: obj() },
  { name: 'save_memory', description: "Save one lasting fact about the verified caller (e.g. 'allergic to ammonia', 'prefers Maria').", inputSchema: obj({ fact: str('The fact'), kind: str('preference | allergy | note, optional') }, ['fact']) }
];
const ALLOWED = new Set(TOOLS.map(t => t.name));

// Anything that names a salon, a caller or a tool belongs to the URL, never to the model.
const STRIP = /^(to|from|salon|__salon_ref|tool|function|function_name|skill|called_number|telnyx_agent_target|telnyx_end_user_target|data|caller_line|callback_number)$/i;
export function cleanArgs(args) {
  const out = {};
  for (const [k, v] of Object.entries(args && typeof args === 'object' && !Array.isArray(args) ? args : {})) if (!STRIP.test(k)) out[k] = v;
  return out;
}

const real = (v) => v && !/\{\{/.test(String(v));
const isPhone = (v) => !/^s_/.test(String(v || '')) && String(v || '').replace(/\D/g, '').length >= 8;
const first = (v) => Array.isArray(v) ? v[0] : v;

export function salonFromQuery(q = {}) {
  const to = first(q.to), salon = first(q.salon);
  return (real(to) && isPhone(to)) || (real(salon) && String(salon).length >= 4);
}

// Default invoker: the existing tools endpoint, called in-process with the SAME URL semantics.
async function viaTools(name, args, q) {
  const { default: handler } = await import('./lola-tools.js');
  const cap = { code: 200, body: undefined };
  const res = { setHeader() {}, status(c) { cap.code = c; return this; }, json(b) { cap.body = b; return this; }, end() { return this; }, write() {} };
  const query = { k: first(q.k), tool: name };
  for (const key of ['to', 'from', 'salon', 'ch', 'call']) if (real(first(q[key]))) query[key] = String(first(q[key]));
  await handler({ method: 'POST', query, body: args, headers: {} }, res);
  return cap.body;
}

const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const err = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const content = (obj, isError = false) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }], isError });

export async function handleRpc(msg, q, invoke = viaTools) {
  const id = msg && msg.id;
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return err(id ?? null, -32600, 'Invalid request');
  if (msg.id === undefined) return null; // a notification: nothing to answer
  switch (msg.method) {
    case 'initialize': {
      const want = String(msg.params?.protocolVersion || '');
      return ok(id, { protocolVersion: PROTOCOLS.includes(want) ? want : PROTOCOLS[1], capabilities: { tools: {} }, serverInfo: { name: 'lola', version: '1.0.0' } });
    }
    case 'ping': return ok(id, {});
    case 'tools/list': return ok(id, { tools: TOOLS });
    case 'tools/call': {
      const name = String(msg.params?.name || '');
      if (!ALLOWED.has(name)) return err(id, -32602, `Unknown tool: ${name}`);
      if (!salonFromQuery(q)) return ok(id, content({ ok: false, error: 'salon_unknown', speak: "I can't reach the salon's calendar from here right now, so nothing is done yet. I'll take your name and number and the salon will follow up." }, true));
      try {
        const result = await invoke(name, cleanArgs(msg.params?.arguments), q);
        return ok(id, content(result ?? { ok: false }, false));
      } catch (e) {
        return ok(id, content({ ok: false, speak: "I'm having a quick technical moment — let me take your number and have someone call you right back." }, true));
      }
    }
    default: return err(id, -32601, `Method not found: ${msg.method}`);
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const bearer = String(req.headers?.authorization || '').replace(/^Bearer\s+/i, '');
  if (!toolKeyOk(first(req.query?.k)) && !toolKeyOk(bearer)) return res.status(401).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } });
  let body; try { body = typeof req.body === 'string' ? JSON.parse(req.body || 'null') : req.body; } catch (_) { return res.status(400).json(err(null, -32700, 'Parse error')); }
  const q = { ...(req.query || {}), k: toolKeyOk(first(req.query?.k)) ? first(req.query?.k) : bearer };
  if (Array.isArray(body)) {
    if (!body.length || body.length > 10) return res.status(400).json(err(null, -32600, 'Invalid batch'));
    const out = (await Promise.all(body.map(m => handleRpc(m, q)))).filter(Boolean);
    return out.length ? res.status(200).json(out) : res.status(202).end();
  }
  const out = await handleRpc(body, q);
  return out ? res.status(200).json(out) : res.status(202).end();
}
