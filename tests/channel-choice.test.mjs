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

process.env.TELNYX_API_KEY = 'KEY01_TESTKEY_NOT_REAL';
process.env.SUPABASE_URL = 'https://fake.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'fake-service-key';
const fake = new FakeSupabase();
globalThis.__LOLA_FAKE_SUPABASE__ = fake;


const { pickChannel } = await import('../api/lib/channel-choice.js');
const NOON = new Date('2026-08-22T16:00:00Z').getTime();
const T = '22222222-2222-2222-2222-222222222222';
const PHONE = '+15550007777';

test('pickChannel: WhatsApp only when opted in AND salon live AND window open; every other case is SMS', () => {
  assert.equal(pickChannel({ optedIn: true, waLive: true, windowOpen: true }).channel, 'whatsapp');
  assert.equal(pickChannel({ optedIn: false, waLive: true, windowOpen: true }).channel, 'sms');
  assert.equal(pickChannel({ optedIn: true, waLive: false, windowOpen: true }).channel, 'sms');
  assert.equal(pickChannel({ optedIn: true, waLive: true, windowOpen: false }).reason, 'whatsapp_window_closed');
  assert.equal(pickChannel({}).channel, 'sms');
});

function world({ optedIn, waLive, wroteMinutesAgo }) {
  for (const t of ['clients', 'conversations', 'messages', 'usage_events', 'tenant_channels', 'booking_settings']) fake.seed(t, []);
  fake.seed('clients', [{ id: 'c1', tenant_id: T, phone: PHONE, whatsapp_enabled: optedIn }]);
  if (waLive) fake.seed('tenant_channels', [{ tenant_id: T, channel: 'whatsapp', status: 'active', meta: { waba_id: 'w1' } }]);
  if (wroteMinutesAgo != null) {
    fake.seed('conversations', [{ id: 'cv1', tenant_id: T, client_id: 'c1', channel: 'whatsapp', status: 'open' }]);
    fake.seed('messages', [{ id: 'm1', conversation_id: 'cv1', tenant_id: T, role: 'user', content: 'hi', created_at: new Date(NOON - wroteMinutesAgo * 60000).toISOString() }]);
  }
}
async function send() {
  const bodies = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u, o = {}) => { try { bodies.push(JSON.parse(o.body || '{}')); } catch (_) { bodies.push({}); } return { ok: true, status: 200, json: async () => ({ data: { id: 'm' } }) }; };
  try {
    const { sendAutopilotSms } = await import('../api/lib/sms.js');
    const r = await sendAutopilotSms({ from: '+15550001111', to: PHONE, text: 'hello', tenantId: T, now: NOON, agent: 'rebooking' });
    return { r, bodies };
  } finally { globalThis.fetch = realFetch; }
}

test('a client who opted in and wrote on WhatsApp 2h ago is messaged on WhatsApp, and the touch records the channel', async () => {
  process.env.LOLA_CONDUCTOR = '1';
  world({ optedIn: true, waLive: true, wroteMinutesAgo: 120 });
  const { r, bodies } = await send();
  assert.equal(r.sent, true);
  assert.equal(bodies.length, 1);
  assert.equal(String(bodies[0].type).toUpperCase(), 'WHATSAPP');
  assert.equal(fake.all('usage_events').find(e => e.kind === 'autopilot_touch').metadata.channel, 'whatsapp');
});

test('window closed (wrote 30h ago), not opted in, or salon WhatsApp not live: plain SMS', async () => {
  for (const w of [{ optedIn: true, waLive: true, wroteMinutesAgo: 30 * 60 }, { optedIn: false, waLive: true, wroteMinutesAgo: 60 }, { optedIn: true, waLive: false, wroteMinutesAgo: 60 }]) {
    world(w);
    const { r, bodies } = await send();
    assert.equal(r.sent, true);
    assert.notEqual(String(bodies[0].type).toUpperCase(), 'WHATSAPP', JSON.stringify(w));
  }
});

test('the conductor still rules WhatsApp: one proactive message per client per day on any channel', async () => {
  world({ optedIn: true, waLive: true, wroteMinutesAgo: 60 });
  const first = await send();
  assert.equal(first.r.sent, true);
  const second = await send();
  assert.equal(second.r.sent, false);
  assert.equal(second.r.reason, 'daily_cap');
});
