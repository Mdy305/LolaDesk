/**
 * tests/public-booking.test.mjs — the open-source booking widget's API.
 *
 * Run:
 *   node tests/public-booking.test.mjs
 *   node --test tests/
 *
 * Drives the REAL handler chain (public-booking.js → calendar.js → the
 * availability/booking engines) against the in-memory fake Supabase.
 *
 * Regression covered: GET requests must carry their params (service_id,
 * staff_id, date) through to the handlers — the widget queries availability
 * via GET query strings, and before the fix those params were silently
 * dropped, so public web booking always fell into fuzzy name resolution
 * and returned `needs: service`.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeSupabase } from './fake-supabase.js';

// ── provision the @supabase/supabase-js test double ────────────────
const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STUB_DIR = join(API_ROOT, 'node_modules', '@supabase', 'supabase-js');
mkdirSync(STUB_DIR, { recursive: true });
writeFileSync(join(STUB_DIR, 'package.json'), JSON.stringify({
  name: '@supabase/supabase-js',
  version: '0.0.0-test',
  type: 'module',
  main: 'index.js',
  exports: { '.': './index.js' }
}, null, 2));
writeFileSync(join(STUB_DIR, 'index.js'), [
  '// Generated test double — see tests/public-booking.test.mjs',
  'export function createClient() {',
  "  const fake = globalThis.__LOLA_FAKE_SUPABASE__;",
  "  if (!fake) throw new Error('No fake Supabase registered');",
  '  return fake;',
  '}',
  ''
].join('\n'));

const fake = new FakeSupabase();
globalThis.__LOLA_FAKE_SUPABASE__ = fake;
process.env.SUPABASE_URL = 'https://fake.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'fake-service-key';

const handler = (await import('../api/public-booking.js')).default;

// ── seed a salon with a service, a stylist, and a weekly schedule ──
const TZ = 'America/New_York';
const target = new Date(Date.now() + 3 * 86400000);
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(
  new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short' }).format(target));
const DATE_KEY = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(target);

const TENANT = { id: 't1', slug: 'test-salon', name: 'Test Salon', phone_number: null };
const SERVICE = { id: 'svc-1', tenant_id: 't1', name: 'Haircut', duration_minutes: 60, active_duration_1_min: 60, price: 80, is_active: true };
const STAFF = { id: 'st-1', tenant_id: 't1', name: 'Alice', role: 'Stylist', is_active: true };
const SCHEDULE = { id: 'sc-1', tenant_id: 't1', staff_id: 'st-1', day_of_week: DOW, start_time: '09:00', end_time: '17:00' };

fake.seed('tenants', [TENANT]);
fake.seed('services', [SERVICE]);
fake.seed('staff', [STAFF]);
fake.seed('staff_schedules', [SCHEDULE]);
fake.seed('bookings', []);
fake.seed('holds', []);
fake.seed('clients', []);

function makeRes() {
  const out = { code: 200, body: null };
  const res = {
    setHeader() {},
    status(c) { out.code = c; return this; },
    json(o) { out.body = o; return o; }
  };
  return [res, out];
}
function getReq(query) {
  return {
    method: 'GET',
    url: '/api/public-booking?' + new URLSearchParams(query).toString(),
    query,
    headers: {},
    body: undefined
  };
}
function postReq(body) {
  return {
    method: 'POST',
    url: '/api/public-booking',
    query: {},
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  };
}

test('GET catalog resolves the tenant by slug and returns services', async () => {
  const req = getReq({ action: 'catalog', tenant: 'test-salon' });
  const [res, out] = makeRes();
  await handler(req, res);
  assert.equal(out.code, 200);
  assert.equal(out.body.ok, true);
  assert.equal(out.body.services.length, 1);
  assert.equal(out.body.services[0].id, 'svc-1');
});

test('GET availability via QUERY STRING returns real slots (regression fix)', async () => {
  const req = getReq({ action: 'availability', tenant: 'test-salon', service_id: 'svc-1', staff_id: 'st-1', date: DATE_KEY });
  const [res, out] = makeRes();
  await handler(req, res);
  assert.equal(out.code, 200);
  assert.equal(out.body.ok, true, 'availability should resolve by query-string service_id — got: ' + JSON.stringify(out.body).slice(0, 200));
  assert.ok(Array.isArray(out.body.slots) && out.body.slots.length > 0, 'expected slots for a scheduled day');
  const s = out.body.slots[0];
  assert.equal(s.service_id, 'svc-1');
  assert.equal(s.staff_id, 'st-1');
  assert.ok(new Date(s.starts_at) > new Date(), 'slots must be in the future');
});

test('POST book — full round trip: hold → canonical booking → hold released', async () => {
  // Grab a real slot from the availability engine so the hold is valid.
  const availReq = getReq({ action: 'availability', tenant: 'test-salon', service_id: 'svc-1', staff_id: 'st-1', date: DATE_KEY });
  const [availRes, availOut] = makeRes();
  await handler(availReq, availRes);
  const slot = availOut.body.slots[0].starts_at;

  const req = postReq({
    tenant: 'test-salon', action: 'book', channel: 'public_web',
    service_id: 'svc-1', staff_id: 'st-1', starts_at: slot,
    client_name: 'Jane Doe', client_phone: '+15551234567', client_email: 'jane@example.com',
    total_amount: 80
  });
  const [res, out] = makeRes();
  await handler(req, res);
  assert.equal(out.code, 200);
  assert.equal(out.body.ok, true, 'book should succeed — got: ' + JSON.stringify(out.body).slice(0, 200));
  assert.equal(out.body.status, 'confirmed');
  assert.ok(out.body.booking_id);

  const bookings = fake.all('bookings');
  assert.equal(bookings.length, 1);
  assert.equal(bookings[0].status, 'confirmed');
  assert.equal(bookings[0].client_id, fake.all('clients')[0].id, 'booking links the upserted client');

  const holds = fake.all('holds');
  assert.equal(holds.filter(h => h.status === 'active').length, 0, 'hold must be released after conversion');
});

test('booked appointment carries a confirmation code', async () => {
  // Re-run the booking setup so the code assertions are self-contained.
  const availReq = getReq({ action: 'availability', tenant: 'test-salon', service_id: 'svc-1', staff_id: 'st-1', date: DATE_KEY });
  const [availRes, availOut] = makeRes();
  await handler(availReq, availRes);
  const slot = availOut.body.slots[0].starts_at;
  const req = postReq({
    tenant: 'test-salon', action: 'book', channel: 'public_web',
    service_id: 'svc-1', staff_id: 'st-1', starts_at: slot,
    client_name: 'Jane Doe', client_phone: '+15551234567', total_amount: 80
  });
  const [res, out] = makeRes();
  await handler(req, res);
  assert.equal(out.body.ok, true);
  assert.ok(out.body.booking.confirmation_code, 'booking must return a confirmation_code');
  assert.match(out.body.booking.confirmation_code, /^[A-Z2-9]{6}$/, 'code is 6 unambiguous chars');
});

test('public cancel rejects a code/phone mismatch (no data leak)', async () => {
  const booking = fake.all('bookings')[0];
  const code = booking.confirmation_code;
  const req = postReq({
    tenant: 'test-salon', action: 'cancel', channel: 'public_widget',
    code, client_phone: '(555) 999-9999'
  });
  const [res, out] = makeRes();
  await handler(req, res);
  assert.equal(out.body.ok, false);
  assert.equal(out.body.error, 'code_phone_mismatch');
  assert.equal(fake.all('bookings')[0].status, 'confirmed', 'booking must survive a failed cancel');
});

test('public cancel with the right code + phone cancels the booking', async () => {
  const booking = fake.all('bookings')[0];
  const code = booking.confirmation_code;
  // Phone formats differ (formatted vs E.164) — must still match.
  const req = postReq({
    tenant: 'test-salon', action: 'cancel', channel: 'public_widget',
    code, client_phone: '(555) 123-4567'
  });
  const [res, out] = makeRes();
  await handler(req, res);
  assert.equal(out.body.ok, true);
  assert.equal(out.body.cancelled, true);
  assert.equal(fake.all('bookings')[0].status, 'cancelled');
  const history = fake.all('booking_status_history').filter(h => h.booking_id === booking.id);
  assert.equal(history.length, 2, 'create + cancel history rows for this booking');
  assert.equal(history[history.length - 1].to_status, 'cancelled');
  assert.equal(history[history.length - 1].reason, 'client_self_service');
});

test('cancelling the same booking again is rejected', async () => {
  const booking = fake.all('bookings')[0];
  const req = postReq({
    tenant: 'test-salon', action: 'cancel', channel: 'public_widget',
    code: booking.confirmation_code, client_phone: '(555) 123-4567'
  });
  const [res, out] = makeRes();
  await handler(req, res);
  assert.equal(out.body.ok, false);
  assert.equal(out.body.error, 'not_cancellable');
});

test('unknown tenant is a clean 404 — never real data', async () => {
  const req = getReq({ action: 'catalog', tenant: 'does-not-exist' });
  const [res, out] = makeRes();
  await handler(req, res);
  // An unknown slug is refused outright (it used to fall back to a demo tenant) and
  // must never surface any REAL tenant's catalog.
  assert.equal(out.code, 404);
  const names = (out.body.services || []).map(s => s.name);
  assert.ok(!names.includes('Haircut'), 'unknown slug must not leak the real tenant\'s catalog');
});

// ── the automation chain on the public book action ───────────────────
// The pasted route pattern (POST /api/bookings → insert → await
// scheduleAutomations) has two defect classes: a raw-body insert with no
// availability hold, and an awaited automation call that 500s AFTER the
// booking row already exists. These tests pin what main actually does.

test('a public booking fires the confirmation SMS with the add-to-calendar link', async () => {
  const availReq = getReq({ action: 'availability', tenant: 'test-salon', service_id: 'svc-1', staff_id: 'st-1', date: DATE_KEY });
  const [availRes, availOut] = makeRes();
  await handler(availReq, availRes);
  const slot = availOut.body.slots[0].starts_at;

  // This file's seed tenant has no from-number; give her one for this test
  // and restore it after (sendConfirmationSMS skips silently otherwise).
  fake.seed('tenants', [{ ...TENANT, phone_number: '+13055550100' }]);
  process.env.TELNYX_API_KEY = 'test-key';
  const smsCalls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (String(url).includes('/v2/messages')) {
      smsCalls.push(JSON.parse(opts.body || '{}'));
      return { ok: true, status: 200, json: async () => ({ data: {} }) };
    }
    return realFetch(url, opts);
  };
  try {
    const req = postReq({
      tenant: 'test-salon', action: 'book', channel: 'public_web',
      service_id: 'svc-1', staff_id: 'st-1', starts_at: slot,
      client_name: 'Jane Doe', client_phone: '+15551234567', total_amount: 80
    });
    const [res, out] = makeRes();
    await handler(req, res);
    assert.equal(out.body.ok, true, 'booking must succeed — got: ' + JSON.stringify(out.body).slice(0, 200));
    // The confirmation SMS is fire-and-forget: flush it while the stub is
    // still installed (the finally below restores the real fetch).
    await new Promise(r => setImmediate(r));
  } finally {
    global.fetch = realFetch;
    fake.seed('tenants', [TENANT]);
  }
  assert.equal(smsCalls.length, 1, 'exactly one confirmation text');
  const text = String(smsCalls[0].text);
  assert.ok(text.startsWith('Booked at'), 'confirmation verb: ' + text);
  assert.ok(text.includes('Haircut'), 'names the service');
  assert.ok(text.includes('/api/calendar.ics?code='), 'carries the live add-to-calendar link');
  assert.ok(!text.includes('bk-'), 'never an internal booking_id');
  assert.ok(/Reply STOP to opt out\.$/.test(text), 'opt-out last');
});

test('a raw body with an already-passed slot can never create a booking (no direct insert path)', async () => {
  const before = fake.all('bookings').length;
  const req = postReq({
    tenant: 'test-salon', action: 'book', channel: 'public_web',
    service_id: 'svc-1', staff_id: 'st-1', starts_at: '2020-01-01T10:00:00Z',
    client_name: 'Backdoor Betty', client_phone: '+15550000000'
  });
  const [res, out] = makeRes();
  await handler(req, res);
  assert.equal(out.body.ok, false, 'past slot is refused');
  assert.equal(fake.all('bookings').length, before, 'no row leaks in without a hold');
});

test('bookings are created through the hold pipeline even without a hold_token', async () => {
  const availReq = getReq({ action: 'availability', tenant: 'test-salon', service_id: 'svc-1', staff_id: 'st-1', date: DATE_KEY });
  const [availRes, availOut] = makeRes();
  await handler(availReq, availRes);
  const slot = availOut.body.slots[0].starts_at;

  const req = postReq({
    tenant: 'test-salon', action: 'book', channel: 'public_web',
    service_id: 'svc-1', staff_id: 'st-1', starts_at: slot,
    client_name: 'Hold Path', client_phone: '+15551239876'
  });
  const [res, out] = makeRes();
  await handler(req, res);
  assert.equal(out.body.ok, true);
  // Holds live in availability_holds (the double-booking fence).
  const holds = fake.all('availability_holds');
  assert.ok(holds.length >= 1, 'a hold was created');
  assert.equal(holds.filter(h => h.status === 'active').length, 0, 'and released on conversion');
  const booking = fake.all('bookings').at(-1);
  assert.ok(booking.hold_id, 'the booking row carries its hold_id');
});

console.log('\npublic-booking: GET params flow + hold/book round trip ✅');
