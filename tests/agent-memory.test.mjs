/** tests/agent-memory.test.mjs — Telnyx Agent Memory is off by default, salon-scoped, and never blocks. Run: node tests/agent-memory.test.mjs */
import { test } from 'node:test';
import assert from 'node:assert/strict';
const M = await import('../api/lib/agent-memory.js');
const on = () => { process.env.TELNYX_AGENT_MEMORY = '1'; process.env.TELNYX_API_KEY = 'k_test'; };
const off = () => { delete process.env.TELNYX_AGENT_MEMORY; };
const ok = body => async () => ({ ok: true, json: async () => body });

test('off by default: no network, no card, no write', async () => {
  off(); let calls = 0; const f = async () => { calls++; return { ok: true, json: async () => ({}) }; };
  assert.equal(await M.getCard('tenant_abc123', '+13055550001', { fetchImpl: f }), null);
  assert.equal(await M.ingestExchange('tenant_abc123', '+13055550001', { user: 'hi', assistant: 'hello' }, { fetchImpl: f }), false);
  assert.equal(calls, 0);
});
test('profile id carries the salon AND the caller; junk gets none', () => {
  assert.equal(M.profileId('tenant_abc123', '+13055550001'), 'salon:tenant_abc123:caller:+13055550001');
  assert.notEqual(M.profileId('tenant_abc123', '+13055550001'), M.profileId('tenant_zzz999', '+13055550001'));
  assert.equal(M.profileId('', '+13055550001'), null);
  assert.equal(M.profileId('tenant_abc123', 'anonymous'), null);
  assert.equal(M.profileId('a/../b', '+13055550001'), null);
});
test('card: reads summary text, trims, caps; null/empty/error/timeout give null', async () => {
  on(); let url;
  const f = async u => { url = u; return { ok: true, json: async () => ({ data: { text: '  Loves   balayage.  ' } }) }; };
  assert.equal(await M.getCard('tenant_abc123', '+13055550001', { fetchImpl: f }), 'Loves balayage.');
  assert.match(url, /\/profiles\/salon%3Atenant_abc123%3Acaller%3A%2B13055550001\/summary$/);
  assert.equal(await M.getCard('tenant_abc123', '+13055550001', { fetchImpl: ok({ data: { text: null } }) }), null);
  assert.equal(await M.getCard('tenant_abc123', '+13055550001', { fetchImpl: async () => ({ ok: false }) }), null);
  assert.equal(await M.getCard('tenant_abc123', '+13055550001', { fetchImpl: async () => { throw new Error('net'); } }), null);
  const hang = (u, o) => new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(new Error('aborted'))));
  const t0 = Date.now(); assert.equal(await M.getCard('tenant_abc123', '+13055550001', { fetchImpl: hang, timeoutMs: 50 }), null); assert.ok(Date.now() - t0 < 500);
  assert.equal((await M.getCard('tenant_abc123', '+13055550001', { fetchImpl: ok({ data: { text: 'x'.repeat(5000) } }), maxChars: 100 })).length, 100);
  off();
});
test('ingest: posts the exchange to this salon+caller profile with a fresh session id', async () => {
  on(); let url, body, method;
  const f = async (u, o) => { url = u; body = JSON.parse(o.body); method = o.method; return { ok: true }; };
  assert.equal(await M.ingestExchange('tenant_abc123', '+13055550001', { user: 'can I move my color?', assistant: 'Sure!' }, { fetchImpl: f }), true);
  assert.equal(method, 'POST'); assert.match(url, /salon%3Atenant_abc123%3Acaller%3A%2B13055550001\/ingest\?session_id=/);
  assert.deepEqual(body.messages.map(m => m.role), ['user', 'assistant']);
  assert.equal(await M.ingestExchange('tenant_abc123', '', { user: 'x' }, { fetchImpl: f }), false);
  assert.equal(await M.ingestExchange('tenant_abc123', '+13055550001', {}, { fetchImpl: f }), false);
  off();
});

test('remember: posts a plain fact to this salon+caller profile; off by default; junk refused', async () => {
  off(); let calls = 0; const f0 = async () => { calls++; return { ok: true }; };
  assert.equal(await M.rememberFact('tenant_abc123', '+13055550001', 'x', { fetchImpl: f0 }), false); assert.equal(calls, 0);
  on(); let url, body;
  const f = async (u, o) => { url = u; body = JSON.parse(o.body); return { ok: true }; };
  assert.equal(await M.rememberFact('tenant_abc123', '+13055550001', '  Phone call.\n Outcome: booked.  ', { fetchImpl: f }), true);
  assert.match(url, /salon%3Atenant_abc123%3Acaller%3A%2B13055550001\/remember$/);
  assert.deepEqual(body, { text: 'Phone call. Outcome: booked.' });
  assert.equal(await M.rememberFact('tenant_abc123', 'anonymous', 'x', { fetchImpl: f }), false);
  assert.equal(await M.rememberFact('tenant_abc123', '+13055550001', '   ', { fetchImpl: f }), false);
  off();
});
