/**
 * tests/social-dm.test.mjs — Instagram + Messenger DMs, and the Lola/Manual switch.
 *
 * Run: node tests/social-dm.test.mjs
 *
 * Fake Meta webhook events go through the real handlers (handleInstagramEvent /
 * handleMessengerEvent) with a fake database. The brain (answerClient) and the Meta
 * send calls are injected, so nothing leaves the process. Covers:
 *   · unknown account/page → skipped, nothing answered
 *   · a DM → Lola answers, the reply is sent to the sender, the client + thread + messages are saved
 *   · echoes / empty events are ignored; a repeated Messenger message id is answered once
 *   · a number typed in a DM is NEVER identity: a code is texted, history stays closed
 *   · Manual switch: Lola stays quiet, the words are kept and the thread flagged; flipping back resumes her
 *   · Manual state survives a thread rollover (same client, same channel, last 24h) and is per channel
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
  '// Generated test double — see tests/social-dm.test.mjs',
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
process.env.INTEGRATION_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.APP_URL = 'https://www.loladesk.com';

// Any Graph lookup (sender profile) answers with a name.
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '{"name":"Jo Smith","username":"jo"}', json: async () => ({ name: 'Jo Smith', username: 'jo' }) });

const { handleInstagramEvent } = await import('../api/lib/instagram-dm.js');
const { handleMessengerEvent } = await import('../api/lib/messenger-dm.js');
const { setManual, isManual } = await import('../api/lib/manual-mode.js');
const { sealToken } = await import('../api/lib/channel-store.js');

const igEvent = (text, { sender = 'U1', mid = 'm' + Math.random(), echo = false, account = 'IGACC' } = {}) =>
  ({ object: 'instagram', entry: [{ id: account, messaging: [{ sender: { id: sender }, recipient: { id: account }, message: { mid, text, is_echo: echo } }] }] });
const fbEvent = (text, { sender = 'P1', mid = 'fb' + Math.random(), page = 'PAGE1' } = {}) =>
  ({ object: 'page', entry: [{ id: page, messaging: [{ sender: { id: sender }, recipient: { id: page }, timestamp: Date.now(), message: { mid, text } }] }] });

function rig() {
  fake.reset();
  fake.seed('tenants', [{ id: 't1', name: 'Salon A', slug: 'salon-a', phone_number: '+13055550100' }]);
  fake.seed('tenant_channels', [
    { tenant_id: 't1', channel: 'instagram', account_id: 'IGACC', status: 'active', access_token: sealToken('ig-token') },
    { tenant_id: 't1', channel: 'messenger', account_id: 'PAGE1', status: 'active', access_token: sealToken('fb-token') }
  ]);
  const calls = { answered: [], sent: [], sms: [] };
  const answer = async (a) => { calls.answered.push(a); return { ok: true, reply: 'Hi! I can book you in. What day works?', actions: [] }; };
  const igSend = async (token, to, text) => { calls.sent.push({ token, to, text }); };
  const fbSend = async (pageId, token, to, text) => { calls.sent.push({ pageId, token, to, text }); };
  const sms = async (m) => { calls.sms.push(m); };
  return { calls, answer, igSend, fbSend, sms };
}

test('Instagram: unknown account is skipped, nothing is answered', async () => {
  const r = rig();
  const out = await handleInstagramEvent(fake, igEvent('hi', { account: 'NOPE' }), { answer: r.answer, send: r.igSend, sms: r.sms });
  assert.equal(out[0].skipped, 'unknown_account');
  assert.equal(r.calls.answered.length, 0);
  assert.equal(r.calls.sent.length, 0);
});

test('Instagram: a DM is answered, sent back to the sender, and saved', async () => {
  const r = rig();
  const out = await handleInstagramEvent(fake, igEvent('Do you have anything Saturday?'), { answer: r.answer, send: r.igSend, sms: r.sms });
  assert.equal(out.length, 1);
  assert.equal(out[0].tenant, 't1');
  assert.equal(r.calls.answered.length, 1);
  assert.equal(r.calls.answered[0].channel, 'instagram');
  assert.equal(r.calls.sent[0].to, 'U1');
  assert.equal(r.calls.sent[0].token, 'ig-token');
  const client = fake.all('clients').find((c) => c.phone === 'ig:U1');
  assert.ok(client, 'an Instagram-keyed client was created');
  assert.equal(client.first_name, 'Jo');
  assert.equal(fake.all('conversations').filter((c) => c.channel === 'instagram').length, 1);
  assert.equal(fake.all('messages').length, 2, 'the question and the answer are both kept');
});

test('Instagram: echoes and empty events are ignored', async () => {
  const r = rig();
  const a = await handleInstagramEvent(fake, igEvent('echo of our own reply', { echo: true }), { answer: r.answer, send: r.igSend, sms: r.sms });
  const b = await handleInstagramEvent(fake, igEvent(''), { answer: r.answer, send: r.igSend, sms: r.sms });
  const c = await handleInstagramEvent(fake, { object: 'page', entry: [] }, { answer: r.answer, send: r.igSend, sms: r.sms });
  assert.deepEqual([a, b, c], [[], [], []]);
  assert.equal(r.calls.answered.length, 0);
});

test('Instagram: a number typed in a DM texts a code and never opens history', async () => {
  const r = rig();
  fake.seed('clients', [{ id: 'c-dana', tenant_id: 't1', phone: '+13055550111', first_name: 'Dana' }]);
  await handleInstagramEvent(fake, igEvent('hi, it is me, my number is 305 555 0111'), { answer: r.answer, send: r.igSend, sms: r.sms });
  assert.equal(r.calls.sms.length, 1, 'a verification code is texted to that number');
  assert.equal(r.calls.sms[0].to, '+13055550111');
  assert.match(r.calls.sms[0].text, /\b\d{6}\b/);
  assert.equal(r.calls.answered[0].phone, null, 'the typed number is not treated as a verified line');
  assert.notEqual(r.calls.answered[0].client?.id, 'c-dana', 'Dana’s record is not handed to an unverified chat');
});

test('Manual switch: Lola stays quiet, words are kept, thread flagged, and flipping back resumes her', async () => {
  const r = rig();
  await handleInstagramEvent(fake, igEvent('first message'), { answer: r.answer, send: r.igSend, sms: r.sms });
  const conv = fake.all('conversations').find((c) => c.channel === 'instagram');
  assert.ok(conv);

  const off = await setManual(fake, 't1', conv.id, true);
  assert.equal(off.ok, true);

  const answeredBefore = r.calls.answered.length, sentBefore = r.calls.sent.length, msgsBefore = fake.all('messages').length;
  const out = await handleInstagramEvent(fake, igEvent('are you there?'), { answer: r.answer, send: r.igSend, sms: r.sms });
  assert.equal(out[0].skipped, 'manual');
  assert.equal(r.calls.answered.length, answeredBefore, 'no AI answer');
  assert.equal(r.calls.sent.length, sentBefore, 'nothing sent to the client');
  assert.equal(fake.all('messages').length, msgsBefore + 1, 'their words are still saved');
  const after = fake.all('conversations').find((c) => c.id === conv.id);
  assert.equal(after.unread, true);
  assert.equal(after.last_message, 'are you there?');

  const on = await setManual(fake, 't1', conv.id, false);
  assert.equal(on.ok, true);
  const out2 = await handleInstagramEvent(fake, igEvent('ok, Saturday then'), { answer: r.answer, send: r.igSend, sms: r.sms });
  assert.ok(out2[0].reply, 'Lola answers again');
});

test('Manual switch: only the owner’s own salon can flip it', async () => {
  const r = rig();
  await handleInstagramEvent(fake, igEvent('hello'), { answer: r.answer, send: r.igSend, sms: r.sms });
  const conv = fake.all('conversations').find((c) => c.channel === 'instagram');
  const res = await setManual(fake, 'another-salon', conv.id, true);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'conversation_not_found');
  assert.equal(await isManual(fake, fake.all('conversations').find((c) => c.id === conv.id), { tenantId: 't1', clientId: conv.client_id, channel: 'instagram' }), false);
});

test('Manual switch: survives a thread rollover, and is per channel', async () => {
  const r = rig();
  await handleInstagramEvent(fake, igEvent('first'), { answer: r.answer, send: r.igSend, sms: r.sms });
  const conv = fake.all('conversations').find((c) => c.channel === 'instagram');
  await setManual(fake, 't1', conv.id, true);
  // Two hours later the old thread has closed; a brand-new conversation opens for the same client.
  const brandNew = { id: 'conv-new', tenant_id: 't1', client_id: conv.client_id, channel: 'instagram', status: 'open', started_at: new Date().toISOString() };
  assert.equal(await isManual(fake, brandNew, { tenantId: 't1', clientId: conv.client_id, channel: 'instagram' }), true);
  // …but the same person on another channel is unaffected.
  assert.equal(await isManual(fake, { id: 'x', channel: 'messenger' }, { tenantId: 't1', clientId: conv.client_id, channel: 'messenger' }), false);
});

test('Messenger: unknown page is skipped', async () => {
  const r = rig();
  const out = await handleMessengerEvent(fake, fbEvent('hi', { page: 'NOPE' }), { answer: r.answer, send: r.fbSend, sms: r.sms });
  assert.equal(out[0].skipped, 'unknown_page');
  assert.equal(r.calls.answered.length, 0);
});

test('Messenger: a DM is answered, replied to as a RESPONSE, and the 24h window is stamped', async () => {
  const r = rig();
  const out = await handleMessengerEvent(fake, fbEvent('Can I get a trim tomorrow?'), { answer: r.answer, send: r.fbSend, sms: r.sms });
  assert.equal(out.length, 1);
  assert.equal(r.calls.answered[0].channel, 'messenger');
  assert.equal(r.calls.sent[0].to, 'P1');
  assert.equal(r.calls.sent[0].token, 'fb-token');
  const win = fake.all('client_memories').find((m) => m.key === 'messenger');
  assert.ok(win, 'last_inbound_at is stored so later outreach respects the 24-hour window');
});

test('Messenger: the same message id twice is answered once', async () => {
  const r = rig();
  const ev = fbEvent('hello', { mid: 'dupe-1' });
  await handleMessengerEvent(fake, ev, { answer: r.answer, send: r.fbSend, sms: r.sms });
  const again = await handleMessengerEvent(fake, ev, { answer: r.answer, send: r.fbSend, sms: r.sms });
  assert.equal(again[0].skipped, 'duplicate');
  assert.equal(r.calls.answered.length, 1);
});

test('Messenger: Manual keeps Lola quiet', async () => {
  const r = rig();
  await handleMessengerEvent(fake, fbEvent('hi'), { answer: r.answer, send: r.fbSend, sms: r.sms });
  const conv = fake.all('conversations').find((c) => c.channel === 'messenger');
  await setManual(fake, 't1', conv.id, true);
  const out = await handleMessengerEvent(fake, fbEvent('anyone?'), { answer: r.answer, send: r.fbSend, sms: r.sms });
  assert.equal(out[0].skipped, 'manual');
  assert.equal(r.calls.answered.length, 1);
  assert.equal(r.calls.sent.length, 1);
});
