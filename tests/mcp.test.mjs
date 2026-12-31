/** tests/mcp.test.mjs — Lola's MCP server: protocol, fail-closed salon scoping, and that the existing tool rules still apply. Run: node tests/mcp.test.mjs */
import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.LOLA_TOOLS_SECRET = 'test-secret-for-mcp';
const { default: handler, handleRpc, TOOLS, cleanArgs, salonFromQuery } = await import('../api/mcp.js');
const { toolKey } = await import('../api/lib/tool-key.js');
const { SKILLS } = await import('../api/lola-tools.js');
const K = toolKey();
const call = (name, args, q) => handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, q, async (n, a, qq) => { call.seen = { n, a, qq }; return { speak: 'ok' }; });
const post = async (body, query = { k: K }, headers = {}) => { let r = { code: 0 }; await handler({ method: 'POST', query, body, headers }, { setHeader() {}, status(c) { r.code = c; return this; }, json(b) { r.body = b; return this; }, end() { return this; } }); return r; };

test('every advertised tool is a real skill in lola-tools', () => {
  for (const t of TOOLS) assert.ok(SKILLS[t.name] || (t.name === 'take_message' && SKILLS.take_message), t.name);
  assert.ok(TOOLS.every(t => t.inputSchema.type === 'object' && t.description));
});
test('no key → 401; key in URL or as Bearer → ok', async () => {
  assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, {})).code, 401);
  assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { k: 'wrong' })).code, 401);
  assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'ping' })).code, 200);
  assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, {}, { authorization: 'Bearer ' + K })).code, 200);
});
test('initialize, tools/list, notifications, unknown method', async () => {
  const i = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }, {});
  assert.equal(i.result.protocolVersion, '2024-11-05'); assert.ok(i.result.capabilities.tools);
  assert.equal((await handleRpc({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999' } }, {})).result.protocolVersion, '2025-03-26');
  assert.equal((await handleRpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, {})).result.tools.length, TOOLS.length);
  assert.equal(await handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, {}), null);
  assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).code, 202);
  assert.equal((await handleRpc({ jsonrpc: '2.0', id: 4, method: 'nope' }, {})).error.code, -32601);
  assert.equal((await handleRpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'drop_table' } }, { to: '+13057034132' })).error.code, -32602);
});
test('FAIL CLOSED: salon not identified in the URL → every tool refuses, nothing is invoked', async () => {
  call.seen = null;
  for (const q of [{}, { to: '{{telnyx_agent_target}}' }, { to: '12' }, { salon: '{{loladesk_salon}}' }]) {
    const r = await call('book_appointment', { client_name: 'A', client_phone: '+13055550001' }, q);
    assert.equal(r.result.isError, true); assert.match(r.result.content[0].text, /salon_unknown/);
  }
  assert.equal(call.seen, null);
});
test('the model cannot pick the salon or the caller: to/from/tool args are dropped', async () => {
  assert.deepEqual(cleanArgs({ to: '+19998887777', From: '+1', salon: 's_x', __salon_ref: 'x', tool: 'cancel', caller_line: '+1', service: 'Balayage' }), { service: 'Balayage' });
  await call('check_availability', { service: 'Balayage', date: 'friday', to: '+19998887777', from: '+15550000000' }, { to: '+13057034132', from: '+13055550001', k: K });
  assert.deepEqual(call.seen.a, { service: 'Balayage', date: 'friday' });
  assert.equal(call.seen.qq.to, '+13057034132');
  assert.equal(salonFromQuery({ to: '+13057034132' }), true);
});
test('existing protections apply through the adapter: private action with no verified caller line is refused', async () => {
  const r = await handleRpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'cancel_appointment', arguments: { booking_id: 'b1', client_phone: '+13055550001' } } }, { k: K, to: '+13057034132' });
  const text = JSON.parse(r.result.content[0].text).speak;
  assert.match(text, /privacy/i);
});
test('a tool that throws never leaks the error', async () => {
  const r = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_services', arguments: {} } }, { to: '+13057034132' }, async () => { throw new Error('secret db url'); });
  assert.equal(r.result.isError, true); assert.doesNotMatch(r.result.content[0].text, /secret db url/);
});
