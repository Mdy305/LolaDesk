/**
 * tests/number-lookup.test.mjs — Telnyx Number Lookup on a client's first contact.
 * Run: node tests/number-lookup.test.mjs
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
  '// Generated test double — see tests/number-lookup.test.mjs',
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

process.env.TELNYX_API_KEY = 'k';
const { parseLookup, lookupCaller, enrichNewClient } = await import('../api/lib/number-lookup.js');
const T = 't1';

test('parseLookup: carrier, line type and a usable name; junk CNAM is dropped', () => {
  assert.deepEqual(parseLookup({ data: { carrier: { name: 'T-Mobile', type: 'mobile' }, caller_name: { caller_name: 'MAYA COLE' } } }), { line_type: 'mobile', carrier: 'T-Mobile', caller_name: 'MAYA COLE' });
  assert.equal(parseLookup({ data: { caller_name: { caller_name: 'WIRELESS CALLER' } } }).caller_name, null);
});

test('lookupCaller never throws: bad status, network error, no key', async () => {
  assert.equal(await lookupCaller('+13055550001', { fetchImpl: async () => ({ ok: false, status: 500 }) }), null);
  assert.equal(await lookupCaller('+13055550001', { fetchImpl: async () => { throw new Error('down'); } }), null);
  const k = process.env.TELNYX_API_KEY; delete process.env.TELNYX_API_KEY;
  assert.equal(await lookupCaller('+13055550001', { fetchImpl: async () => { throw new Error('no call'); } }), null);
  process.env.TELNYX_API_KEY = k;
});

test('first contact: nameless client is named from the carrier, once; second contact does not look up again', async () => {
  fake.reset();
  fake.seed('clients', [{ id: 'c1', tenant_id: T, phone: '+13055550001', first_name: 'Client', last_name: null }]);
  fake.seed('client_memories', []);
  let looked = 0;
  const lookup = async () => { looked++; return { line_type: 'mobile', carrier: 'T-Mobile', caller_name: 'MAYA COLE' }; };
  const remember = async (t, ph, key, value) => { fake.seed('client_memories', [...fake.all('client_memories'), { tenant_id: t, client_phone: ph, key, value }]); };
  const client = { id: 'c1', first_name: 'Client', last_name: null };
  await enrichNewClient(T, '+13055550001', client, { c: fake, lookup, remember });
  assert.equal(client.first_name, 'Maya');
  assert.equal(fake.all('clients')[0].last_name, 'Cole');
  await enrichNewClient(T, '+13055550001', { id: 'c1', first_name: 'Maya' }, { c: fake, lookup, remember });
  assert.equal(looked, 1, 'one lookup per client, ever');
});

test('a name the client already gave is never overwritten, and business names are not people', async () => {
  fake.reset();
  fake.seed('clients', [{ id: 'c2', tenant_id: T, phone: '+13055550002', first_name: 'Dani', last_name: 'R' }, { id: 'c3', tenant_id: T, phone: '+13055550003', first_name: 'Client', last_name: null }]);
  fake.seed('client_memories', []);
  const remember = async () => {};
  const named = { id: 'c2', first_name: 'Dani', last_name: 'R' };
  await enrichNewClient(T, '+13055550002', named, { c: fake, lookup: async () => ({ caller_name: 'SOMEONE ELSE' }), remember });
  assert.equal(named.first_name, 'Dani');
  const biz = { id: 'c3', first_name: 'Client', last_name: null };
  await enrichNewClient(T, '+13055550003', biz, { c: fake, lookup: async () => ({ caller_name: 'ACME SALON LLC' }), remember });
  assert.equal(biz.first_name, 'Client');
});
