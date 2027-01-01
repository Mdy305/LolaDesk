/**
 * TEMPORARY — preview deployments only. Makes a TEST COPY of a Telnyx assistant and attaches Lola's MCP
 * server to the copy. Never writes to the source assistant, to phone numbers, or deletes anything.
 * ?t=<one-time code>&do=inspect | do=create&src=<assistant id>&tenant=<uuid>&to=<+E164>
 */
import crypto from 'node:crypto';
import { telnyxRequest as tx, telnyxData as d, appUrl } from './lib/telnyx-client.js';
import { toolKey } from './lib/tool-key.js';
import { salonRef } from './lib/tenant-resolver.js';
import { variablesUrl, toolName, attachedToolIds } from './lib/assistant-wiring.js';
import { TOOLS } from './mcp.js';

const CODE = '15d86dff0220c09bd46f76bc534a429963db56a201ebf3475ed0b80ebf2c5869';
const NAME = 'MMA Salon – MCP TEST';
const SERVER = 'LolaDesk MCP (TEST copy only)';
const NAMES = TOOLS.map((t) => t.name);
const sha = (x) => crypto.createHash('sha256').update(typeof x === 'string' ? x : JSON.stringify(x)).digest('hex');
const redact = (x) => JSON.parse(JSON.stringify(x ?? null).replace(/([?&]k=)[^&"\\\s]+/g, '$1<redacted>').replace(/("name":"x-[\w-]*secret","value":")[^"]*/gi, '$1<redacted>').replace(/s_[0-9a-f-]{36}\.[\w-]{16}/gi, 's_<redacted>'));
const A = (id) => '/ai/assistants/' + encodeURIComponent(id);
const get = async (p, query) => d(await tx(p, { query, timeoutMs: 12000 }));
const numbers = async () => (await get('/phone_numbers', { 'page[size]': 250 }) || []).map((n) => ({ number: n.phone_number, status: n.status, connection_id: n.connection_id, connection: n.connection_name }));
// What must not change on the source: everything except read-time timestamps.
const stable = (a) => { const { updated_at, version_created_at, ...r } = a || {}; return sha(r); };

async function mcpToolCount() {
  const r = await fetch(`${appUrl()}/api/mcp?k=${toolKey()}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  const b = await r.json().catch(() => null);
  return { status: r.status, tools: (b?.result?.tools || []).map((t) => t.name) };
}

async function inspect(q) {
  const list = await get('/ai/assistants', { 'page[size]': 100 }) || [];
  const k = toolKey();
  return {
    assistants: list.map((a) => ({ id: a.id, name: a.name, model: a.model, created_at: a.created_at, texml: a.telephony_settings?.default_texml_app_id,
      web_calls: a.telephony_settings?.supports_unauthenticated_web_calls, tools: (a.tools || []).map((t) => (t.shared ? 'library:' : '') + (toolName(t) || t.type)),
      tool_ids: a.tool_ids, mcp_servers: redact(a.mcp_servers), signed_with_this_key: JSON.stringify(a.tools || []).includes('k=' + k), instructions_chars: (a.instructions || '').length, keys: Object.keys(a) })),
    numbers: await numbers(),
    mcp_servers: redact(await get('/ai/mcp_servers', { 'page[size]': 100 }).catch((e) => String(e.message))),
    live_mcp: await mcpToolCount(),
    detail: q.src ? redact({ ...(await get(A(q.src))), instructions: undefined }) : undefined,
  };
}

async function create(q) {
  const { src, tenant, to } = q;
  if (!/^assistant-[\w-]+$/.test(src || '') || !salonRef(tenant) || !/^\+\d{10,15}$/.test(to || '')) throw new Error('src, tenant and to are required');
  const steps = [];
  const before = { src: stable(await get(A(src))), numbers: sha(await numbers()) };
  const live = await mcpToolCount();
  if (live.tools.length !== 16) throw new Error('live MCP server did not list 16 tools: ' + JSON.stringify(live));
  const source = await get(A(src));

  // 1. The copy (re-used if this already ran).
  const all = await get('/ai/assistants', { 'page[size]': 100 }) || [];
  let copy = all.find((a) => a.name === NAME);
  if (!copy) { copy = d(await tx(A(src) + '/clone', { method: 'POST', timeoutMs: 20000 })); steps.push('cloned'); }
  const id = copy?.id;
  if (!id || id === src) throw new Error('no separate copy id returned');
  steps.push('copy ' + id);

  // 2. The MCP server entry, used by the copy only. The salon is fixed by its signed id.
  const url = `${appUrl()}/api/mcp?k=${toolKey()}&salon=${salonRef(tenant)}&from={{telnyx_end_user_target}}&ch={{telnyx_conversation_channel}}`;
  const servers = await get('/ai/mcp_servers', { 'page[size]': 100 }) || [];
  let server = servers.find((s) => s.name === SERVER);
  if (!server) { server = d(await tx('/ai/mcp_servers', { method: 'POST', body: { name: SERVER, type: 'http', url, allowed_tools: NAMES, tool_timeout_ms: 8000 }, timeoutMs: 15000 })); steps.push('mcp server created'); }

  // 3. Configure the COPY: drop its own versions of the 16 tools (names must be unique), attach the server.
  const cur = await get(A(id));
  const mine = new Set(NAMES);
  const keepTools = (cur.tools || []).filter((t) => t?.shared !== true && !mine.has(toolName(t))).map(({ shared, ...t }) => t);
  const sharedGone = new Set((cur.tools || []).filter((t) => t?.shared === true && mine.has(toolName(t))).map((t) => t.id || t.tool_id));
  const ids = attachedToolIds(cur);
  // Same call settings as the source, but NEVER its voice app (that is what the salon numbers ring).
  const { default_texml_app_id: srcApp, ...tel } = source.telephony_settings || {};
  const own = cur.telephony_settings?.default_texml_app_id;
  if (own && own === srcApp) throw new Error('the copy shares the source voice app; stopped before changing it');
  const body = { name: NAME, enabled_features: ['telephony'], tools: keepTools, mcp_servers: [{ id: server.id, allowed_tools: NAMES }],
    dynamic_variables_webhook_url: variablesUrl() + '&to=' + encodeURIComponent(to),
    telephony_settings: { ...tel, ...(own ? { default_texml_app_id: own } : {}), supports_unauthenticated_web_calls: true } };
  if (q.flow === 'clear') body.conversation_flow = null;
  if (ids) body.tool_ids = ids.filter((x) => !sharedGone.has(x));
  await tx(A(id), { method: 'POST', body, timeoutMs: 20000 });
  steps.push('copy configured');

  // 4. Read everything back.
  const done = await get(A(id));
  return { steps, copy: redact({ ...done, instructions: undefined }), same_instructions: done.instructions === source.instructions, same_voice: JSON.stringify(done.voice_settings) === JSON.stringify(source.voice_settings), same_model: done.model === source.model,
    server: redact(await get('/ai/mcp_servers/' + encodeURIComponent(server.id))),
    source_unchanged: before.src === stable(await get(A(src))), numbers_unchanged: before.numbers === sha(await numbers()) };
}

// A text chat with the COPY only, to prove the tools answer.
async function chat(q) {
  const copy = (await get('/ai/assistants', { 'page[size]': 100 }) || []).find((a) => a.name === NAME);
  if (!copy) throw new Error('no copy yet');
  const conv = q.conv || d(await tx('/ai/conversations', { method: 'POST', body: { name: 'MCP TEST check', metadata: {} } })).id;
  const reply = await tx(A(copy.id) + '/chat', { method: 'POST', body: { content: String(q.msg || 'What services do you offer?'), conversation_id: conv }, timeoutMs: 45000 });
  return redact({ conv, reply, messages: await get('/ai/conversations/' + encodeURIComponent(conv) + '/messages', { 'page[size]': 30 }).catch((e) => String(e.message)) });
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (process.env.VERCEL_ENV !== 'preview') return res.status(404).end();
  const q = req.query || {};
  if (sha(String(q.t || '')) !== CODE) return res.status(404).end();
  try { return res.status(200).json(q.do === 'create' ? await create(q) : q.do === 'chat' ? await chat(q) : await inspect(q)); }
  catch (e) { return res.status(500).json({ error: redact(String(e?.message || e)), details: redact(e?.details || null) }); }
}
