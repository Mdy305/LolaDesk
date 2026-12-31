/**
 * tests/inbox-everything.test.mjs — every text, call and widget/phone lead shows up in the inbox.
 * Run: node tests/inbox-everything.test.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeSupabase } from './fake-supabase.js';

const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STUB_DIR = join(API_ROOT, 'node_modules', '@supabase', 'supabase-js');
mkdirSync(STUB_DIR, { recursive: true });
writeFileSync(join(STUB_DIR, 'package.json'), JSON.stringify({ name: '@supabase/supabase-js', version: '0.0.0-test', type: 'module', main: 'index.js', exports: { '.': './index.js' } }, null, 2));
writeFileSync(join(STUB_DIR, 'index.js'), "export function createClient(){ const f=globalThis.__LOLA_FAKE_SUPABASE__; if(!f) throw new Error('no fake'); return f; }\n");

const fake = new FakeSupabase();
globalThis.__LOLA_FAKE_SUPABASE__ = fake;
process.env.SUPABASE_URL = 'https://fake.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'fake-service-key';
process.env.LOLA_CONDUCTOR = '0';

const T = { id: '11111111-1111-1111-1111-111111111111', name: 'Salon A', slug: 'salon-a' };
const reset = () => { for (const t of ['clients', 'conversations', 'messages', 'usage_events', 'tenants']) fake.seed(t, []); fake.seed('tenants', [{ ...T }]); };

test('logMessage keeps the inbox row current: preview text, and unread only when the client spoke', async () => {
  reset();
  const { startConversation, logMessage } = await import('../api/lib/db.js');
  const conv = await startConversation(T.id, { clientId: null, channel: 'sms' });
  await logMessage({ conversationId: conv.id, tenantId: T.id, role: 'user', content: '  Can I come in\n  tomorrow?  ' });
  let row = fake.all('conversations').find(c => c.id === conv.id);
  assert.equal(row.last_message, 'Can I come in tomorrow?');
  assert.equal(row.unread, true);
  row.unread = false;
  await logMessage({ conversationId: conv.id, tenantId: T.id, role: 'assistant', content: 'Yes! 2pm works.' });
  row = fake.all('conversations').find(c => c.id === conv.id);
  assert.equal(row.last_message, 'Yes! 2pm works.');
  assert.equal(row.unread, false, "Lola's own reply must not light the unread dot");
});

test('a lead (take-a-message) becomes an inbox thread with the person, preview and unread dot', async () => {
  reset();
  const { saveLead } = await import('../api/lib/lead-inbox.js');
  const r = await saveLead({ tenant: T, name: 'Dana Cruz', phone: '+13055550177', message: 'Needs a bridal trial in March', channel: 'phone', trusted: true, alert: false });
  assert.equal(r.ok, true);
  const convs = fake.all('conversations');
  assert.equal(convs.length, 1);
  assert.equal(convs[0].channel, 'voice');
  assert.match(convs[0].last_message, /bridal trial/i);
  assert.equal(convs[0].unread, true);
  assert.equal(fake.all('messages').length, 1);
  assert.ok(fake.all('clients').some(c => c.phone === '+13055550177'));
});

test('a widget lead lands as a web thread; the same lead twice does not pile up duplicates', async () => {
  reset();
  const { saveLead } = await import('../api/lib/lead-inbox.js');
  await saveLead({ tenant: T, name: 'Mia', phone: '+13055550188', service: 'Balayage', channel: 'web', reason: 'unfinished', trusted: true, alert: false });
  for (const r of fake.all('usage_events')) r.created_at = new Date().toISOString(); // the real DB stamps this
  await saveLead({ tenant: T, name: 'Mia', phone: '+13055550188', service: 'Balayage', channel: 'web', reason: 'unfinished', trusted: true, alert: false });
  assert.equal(fake.all('conversations').filter(c => c.channel === 'web').length, 1);
  assert.equal(fake.all('messages').length, 1, 'duplicate lead mirrored once');
});

test('an unverified (untrusted) lead is NOT put in a salon inbox — no forged-lead spam', async () => {
  reset();
  const { saveLead } = await import('../api/lib/lead-inbox.js');
  await saveLead({ tenant: T, name: 'Spam', phone: '+13055550199', message: 'buy now', channel: 'web', trusted: false, alert: false });
  assert.equal(fake.all('conversations').length, 0);
});

test('mirrorToInbox never throws and refuses empty content', async () => {
  reset();
  const { mirrorToInbox } = await import('../api/lib/inbox-mirror.js');
  assert.equal((await mirrorToInbox({ tenantId: T.id, phone: '+13055550100', text: '   ' })).ok, false);
  assert.equal((await mirrorToInbox({ tenantId: null, text: 'x' })).ok, false);
});
