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
fake.seed('usage_events', []);
fake.seed('booking_settings', []);

const { judgeTouch, DAILY_CAP, WEEKLY_CAP } = await import('../api/lib/conductor.js');
const NOON = new Date('2026-08-22T16:00:00Z').getTime();   // noon New York
const H = 3600e3, D = 24 * H;

test('quiet hours: 8:00 to 20:59 local only; bad zone fails closed', () => {
  const at = iso => new Date(iso).getTime();
  assert.equal(judgeTouch({ now: at('2026-08-22T11:59:00Z'), timeZone: 'America/New_York' }).reason, 'quiet_hours'); // 7:59
  assert.equal(judgeTouch({ now: at('2026-08-22T12:00:00Z'), timeZone: 'America/New_York' }).allow, true);          // 8:00
  assert.equal(judgeTouch({ now: at('2026-08-23T00:59:00Z'), timeZone: 'America/New_York' }).allow, true);          // 8:59pm
  assert.equal(judgeTouch({ now: at('2026-08-23T01:00:00Z'), timeZone: 'America/New_York' }).reason, 'quiet_hours'); // 9:00pm
  assert.equal(judgeTouch({ now: NOON, timeZone: 'Not/AZone' }).reason, 'unknown_time_zone');
});

test('daily cap: one proactive text per client per 24h, free again after', () => {
  assert.equal(DAILY_CAP, 1);
  assert.equal(judgeTouch({ now: NOON, timeZone: 'America/New_York', touches: [NOON - 2 * H] }).reason, 'daily_cap');
  assert.equal(judgeTouch({ now: NOON, timeZone: 'America/New_York', touches: [NOON - 25 * H] }).allow, true);
});

test('weekly cap: three per client per 7 days', () => {
  assert.equal(WEEKLY_CAP, 3);
  const three = [NOON - 2 * D, NOON - 4 * D, NOON - 6 * D];
  assert.equal(judgeTouch({ now: NOON, timeZone: 'America/New_York', touches: three }).reason, 'weekly_cap');
  assert.equal(judgeTouch({ now: NOON, timeZone: 'America/New_York', touches: [NOON - 2 * D, NOON - 4 * D, NOON - 8 * D] }).allow, true);
});

test('no database or no tenant: no text (fails closed)', async () => {
  const { decideTouch } = await import('../api/lib/conductor.js');
  const r = await decideTouch({ tenantId: null, to: '+15550002222', now: NOON });
  assert.equal(r.allow, false);
});

test('kill switch LOLA_CONDUCTOR=0 lets everything through', async () => {
  const { decideTouch } = await import('../api/lib/conductor.js');
  process.env.LOLA_CONDUCTOR = '0';
  try { assert.equal((await decideTouch({ tenantId: null, to: null })).allow, true); }
  finally { delete process.env.LOLA_CONDUCTOR; }
});

test('real path: first text goes and is recorded; a second to the same client is refused; another client is fine', async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => { calls.push(String(u)); return { ok: true, status: 200, json: async () => ({ data: { id: 'm' } }) }; };
  try {
    const { sendAutopilotSms } = await import('../api/lib/sms.js');
    const T = '11111111-1111-1111-1111-111111111111';
    const a = await sendAutopilotSms({ from: '+15550001111', to: '+15550002222', text: 'one', tenantId: T, now: NOON, agent: 'rebooking' });
    assert.equal(a.sent, true);
    assert.equal(fake.all('usage_events').filter(e => e.kind === 'autopilot_touch').length, 1, 'touch recorded');
    const b = await sendAutopilotSms({ from: '+15550001111', to: '+15550002222', text: 'two', tenantId: T, now: NOON + 3600e3, agent: 'review-request' });
    assert.equal(b.sent, false);
    assert.equal(b.reason, 'daily_cap');
    const c = await sendAutopilotSms({ from: '+15550001111', to: '+15550003333', text: 'other client', tenantId: T, now: NOON + 3600e3 });
    assert.equal(c.sent, true);
    const night = await sendAutopilotSms({ from: '+15550001111', to: '+15550004444', text: 'late', tenantId: T, now: new Date('2026-08-23T04:00:00Z').getTime() });
    assert.equal(night.reason, 'quiet_hours');
    assert.equal(calls.length, 2, 'only the two allowed texts reached Telnyx');
  } finally { globalThis.fetch = realFetch; }
});
