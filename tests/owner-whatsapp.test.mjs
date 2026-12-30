/**
 * tests/owner-whatsapp.test.mjs — Lola tells the salon OWNER things by WhatsApp first, SMS second.
 *
 * Run: node tests/owner-whatsapp.test.mjs
 * Covers sendOwnerWhatsApp (api/lib/whatsapp-setup.js): not connected → not sent; template not approved
 * → not sent; approved → the owner_update template with the salon name + a cleaned one-line body;
 * a Telnyx refusal → not sent (so notifyOwner falls back to SMS). Also that the template is in the
 * set every salon's WhatsApp account gets.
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
writeFileSync(join(STUB_DIR, 'package.json'), JSON.stringify({ name: '@supabase/supabase-js', version: '0.0.0-test', type: 'module', main: 'index.js', exports: { '.': './index.js' } }, null, 2));
writeFileSync(join(STUB_DIR, 'index.js'), "export function createClient(){ const f = globalThis.__LOLA_FAKE_SUPABASE__; if(!f) throw new Error('No fake'); return f; }\n");

const fake = new FakeSupabase();
globalThis.__LOLA_FAKE_SUPABASE__ = fake;
process.env.SUPABASE_URL = 'https://fake.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'fake-service-key';

const { sendOwnerWhatsApp, TEMPLATES } = await import('../api/lib/whatsapp-setup.js');
const tenant = { id: 't1', name: 'MMA Salon' };

function seed({ connected = true, status = 'APPROVED' } = {}) {
  fake.reset();
  if (connected) fake.seed('tenant_channels', [{ tenant_id: 't1', channel: 'whatsapp', status: 'active', account_id: '+13055550100', meta: { waba_id: 'W1' } }]);
  fake.seed('whatsapp_templates', [{ waba_id: 'W1', name: 'owner_update', status, language: 'en_US', telnyx_template_id: 'tpl-1' }]);
}

test('every salon’s WhatsApp account gets the owner_update template', () => {
  const t = TEMPLATES.find((x) => x.name === 'owner_update');
  assert.ok(t);
  assert.equal(t.category, 'UTILITY');
  assert.ok(!/^\s*\{\{/.test(t.text) && !/\{\{\d\}\}\s*$/.test(t.text), 'Meta forbids a parameter at the very start or end');
});

test('salon not on WhatsApp → not sent (caller falls back to SMS)', async () => {
  seed({ connected: false });
  const r = await sendOwnerWhatsApp(fake, tenant, '+13053227442', 'hello', { send: async () => assert.fail('must not send') });
  assert.deepEqual(r, { sent: false, reason: 'whatsapp_not_connected' });
});

test('template still pending at Meta → not sent', async () => {
  seed({ status: 'PENDING' });
  const r = await sendOwnerWhatsApp(fake, tenant, '+13053227442', 'hello', { send: async () => assert.fail('must not send') });
  assert.equal(r.sent, false);
  assert.equal(r.reason, 'template_not_approved');
});

test('approved → sent with the salon name and a one-line, trimmed body', async () => {
  seed();
  let got;
  const r = await sendOwnerWhatsApp(fake, tenant, '+13053227442', 'Sarah · text: "Saturday?"\nLola: "Yes,\t2pm works."   ' + 'x'.repeat(900), { send: async (o) => { got = o; return { data: { id: 'm1' } }; } });
  assert.equal(r.sent, true);
  assert.equal(got.to, '+13053227442');
  assert.equal(got.template.name, 'owner_update');
  assert.equal(got.template.template_id, 'tpl-1');
  assert.equal(got.template.params[0], 'MMA Salon');
  assert.ok(!/[\n\t]/.test(got.template.params[1]), 'no newlines or tabs inside a parameter');
  assert.ok(got.template.params[1].length <= 600);
});

test('Telnyx refuses → not sent, with the reason', async () => {
  seed();
  const r = await sendOwnerWhatsApp(fake, tenant, '+13053227442', 'hello', { send: async () => ({ skipped: true, failed: true, reason: 'template paused' }) });
  assert.equal(r.sent, false);
  assert.equal(r.reason, 'template paused');
});

test('never throws, even when sending blows up', async () => {
  seed();
  const r = await sendOwnerWhatsApp(fake, tenant, '+13053227442', 'hello', { send: async () => { throw new Error('network down'); } });
  assert.equal(r.sent, false);
});
