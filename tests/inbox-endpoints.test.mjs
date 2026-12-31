/**
 * tests/inbox-endpoints.test.mjs — /api/inbox/threads + /api/inbox/messages read the real
 * `conversations` / `messages` tables, scoped to the signed-in salon.
 *
 * Run: node tests/inbox-endpoints.test.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert';
import { FakeSupabase } from './fake-supabase.js';

const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STUB_DIR = join(API_ROOT, 'node_modules', '@supabase', 'supabase-js');
mkdirSync(STUB_DIR, { recursive: true });
writeFileSync(join(STUB_DIR, 'package.json'), JSON.stringify({
  name: '@supabase/supabase-js', version: '0.0.0-test', type: 'module',
  main: 'index.js', exports: { '.': './index.js' }
}, null, 2));
writeFileSync(join(STUB_DIR, 'index.js'), [
  '// Generated test double — see tests/inbox-endpoints.test.mjs',
  'export function createClient() {',
  "  const fake = globalThis.__LOLA_FAKE_SUPABASE__;",
  "  if (!fake) throw new Error('No fake Supabase registered');",
  '  return fake;',
  '}', ''
].join('\n'));

const fake = new FakeSupabase();
globalThis.__LOLA_FAKE_SUPABASE__ = fake;
process.env.SUPABASE_URL = 'https://fake.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'fake-service-key';

const { runGmbAutoReply, autoReplyForTenant, decideHeld, MAX_PER_RUN } = await import('../api/lib/gmb-autoreply.js');

fake.auth.users.set('tok-owner', { id: 'u1', email: 'owner@x.com' });
const { default: threads } = await import('../api/inbox/threads.js');
const { default: messages } = await import('../api/inbox/messages.js');

function call(handler, query) {
  const out = { code: 200, body: null };
  const res = { setHeader() {}, status(c) { out.code = c; return res; }, json(o) { out.body = o; return res; }, end() { return res; } };
  return handler({ method: 'GET', query, headers: { authorization: 'Bearer tok-owner' } }, res).then(() => out);
}
function fresh() {
  fake.reset();
  fake.auth.users.set('tok-owner', { id: 'u1', email: 'owner@x.com' });
  fake.seed('tenants', [{ id: 't1', slug: 's1', name: 'S1', owner_email: 'owner@x.com' }, { id: 't2', slug: 's2', name: 'S2', owner_email: 'other@x.com' }]);
  fake.seed('tenant_users', [{ user_id: 'u1', tenant_id: 't1', role: 'owner' }]);
  fake.seed('clients', [{ id: 'c1', tenant_id: 't1', first_name: 'Maya', last_name: 'Cole', phone: '+13055550001' }]);
  fake.seed('conversations', [
    { id: 'v1', tenant_id: 't1', client_id: 'c1', channel: 'sms', unread: true, last_message: 'hi there', started_at: '2026-12-30T10:00:00Z', human_takeover_at: null },
    { id: 'v2', tenant_id: 't1', client_id: 'c1', channel: 'instagram', unread: false, last_message: 'dm', started_at: '2026-12-29T10:00:00Z', human_takeover_at: '2026-12-29T11:00:00Z' },
    { id: 'v9', tenant_id: 't2', client_id: 'cX', channel: 'sms', unread: true, last_message: 'other salon', started_at: '2026-12-30T09:00:00Z' }
  ]);
  fake.seed('messages', [
    { id: 'm1', tenant_id: 't1', conversation_id: 'v1', role: 'user', content: 'hi there', created_at: '2026-12-30T10:00:00Z' },
    { id: 'm2', tenant_id: 't1', conversation_id: 'v1', role: 'assistant', content: 'Hello Maya!', created_at: '2026-12-30T10:00:05Z' },
    { id: 'm9', tenant_id: 't2', conversation_id: 'v9', role: 'user', content: 'secret', created_at: '2026-12-30T09:00:00Z' }
  ]);
}

test('threads lists only this salon, with the manual/autopilot state and the client name', async () => {
  fresh();
  const all = await call(threads, {});
  assert.equal(all.code, 200);
  assert.deepEqual(all.body.threads.map(t => t.id), ['v1', 'v2']);
  assert.equal(all.body.threads[0].client_name, 'Maya Cole');
  assert.equal(all.body.threads[0].autopilot, true);
  assert.equal(all.body.threads[1].autopilot, false);
  assert.deepEqual((await call(threads, { filter: 'manual' })).body.threads.map(t => t.id), ['v2']);
  assert.deepEqual((await call(threads, { filter: 'unread' })).body.threads.map(t => t.id), ['v1']);
});

test('messages: a salon reads its own thread (and it is marked read), never another salon\'s', async () => {
  fresh();
  const mine = await call(messages, { thread_id: 'v1' });
  assert.equal(mine.code, 200);
  assert.deepEqual(mine.body.messages.map(m => m.direction), ['in', 'out']);
  assert.equal(fake.all('conversations').find(v => v.id === 'v1').unread, false);
  const theirs = await call(messages, { thread_id: 'v9' });
  assert.equal(theirs.code, 404);
});

test('messages by client: that client across channels, never another salon\'s messages', async () => {
  fresh();
  const r = await call(messages, { client_id: 'c1' });
  assert.equal(r.code, 200);
  assert.deepEqual(r.body.messages.map(m => m.id), ['m1', 'm2']);
  assert.equal((await call(messages, { client_id: 'cX' })).body.messages.length, 0);
});
