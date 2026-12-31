/**
 * tests/auto-gap-fill.test.mjs — a freed slot is offered ONLY to clients who texted the salon first
 * (the carrier campaign's opt-in), never to a web-form waitlist entry alone.
 *
 * Run: node tests/auto-gap-fill.test.mjs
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
  '// Generated test double — see tests/auto-gap-fill.test.mjs',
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

const { autoGapFill, textedFirstPhones } = await import('../api/lib/auto-gap-fill.js');

const NOW = new Date('2026-12-30T15:00:00Z');           // 10:00 AM in New York: inside the send window
const T = 'tenant-gf';
const TENANT = { id: T, name: 'Gap Salon' };
const SLOT = { startsAt: new Date(NOW.getTime() + 5 * 3600e3).toISOString(), staffName: 'Gigi', serviceName: 'Balayage', durationMin: 90 };

function fresh() {
  fake.reset();
  fake.seed('sms_10dlc_registrations', [{ tenant_id: T, registration_status: 'approved', campaign_status: 'active', created_at: NOW.toISOString() }]);
  fake.seed('usage_events', []);
  fake.seed('bookings', []);
  fake.seed('booking_waitlist', [
    { id: 'w1', tenant_id: T, status: 'active', sms_consent: true, client_phone: '+13055550001', client_name: 'Texted First', service_name: 'Balayage', created_at: '2026-12-01T00:00:00Z' },
    { id: 'w2', tenant_id: T, status: 'active', sms_consent: true, client_phone: '+13055550002', client_name: 'Web Form Only', service_name: 'Balayage', created_at: '2026-12-02T00:00:00Z' }
  ]);
  fake.seed('clients', [
    { id: 'c1', tenant_id: T, phone: '+13055550001', first_name: 'Texted' },
    { id: 'c2', tenant_id: T, phone: '+13055550002', first_name: 'Web' }
  ]);
  fake.seed('conversations', [
    { id: 'v1', tenant_id: T, client_id: 'c1', channel: 'sms' },
    { id: 'v2', tenant_id: T, client_id: 'c2', channel: 'web' }
  ]);
  fake.seed('messages', [
    { id: 'm1', tenant_id: T, conversation_id: 'v1', role: 'user', content: 'hi, do you have anything this week?' },
    { id: 'm2', tenant_id: T, conversation_id: 'v2', role: 'user', content: 'website chat message' }
  ]);
}

test('textedFirstPhones: only people who sent the salon a text (SMS/WhatsApp), not website chat', async () => {
  fresh();
  const got = await textedFirstPhones(fake, T, ['+13055550001', '+13055550002', '+13055550009']);
  assert.deepEqual([...got], ['+13055550001']);
});

test('a salon-assistant reply alone is not "texted first"', async () => {
  fresh();
  fake.seed('messages', [{ id: 'm9', tenant_id: T, conversation_id: 'v1', role: 'assistant', content: 'Hello!' }]);
  assert.equal((await textedFirstPhones(fake, T, ['+13055550001'])).size, 0);
});

test('gap-fill offers the freed slot only to the client who texted first', async () => {
  fresh();
  const sent = [];
  const r = await autoGapFill({ c: fake, tenant: TENANT, slot: SLOT, now: NOW, send: async (m) => { sent.push(m); return { sent: true }; } });
  assert.equal(r.ok, true);
  assert.equal(r.offered, 1);
  assert.deepEqual(sent.map((m) => m.to), ['+13055550001']);
});

test('gap-fill with nobody who texted first sends nothing', async () => {
  fresh();
  fake.seed('messages', []);
  const sent = [];
  const r = await autoGapFill({ c: fake, tenant: TENANT, slot: SLOT, now: NOW, send: async (m) => { sent.push(m); return { sent: true }; } });
  assert.equal(r.skipped, 'nobody_waiting');
  assert.equal(sent.length, 0);
});
