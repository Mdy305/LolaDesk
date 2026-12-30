/**
 * tests/gmb-autoreply.test.mjs — the hourly Google review auto-reply job (api/lib/gmb-autoreply.js).
 *
 * Run: node tests/gmb-autoreply.test.mjs
 *
 * Google, the LLM and the owner notification are injected. Covers:
 *   · only salons that opted in (tenants.auto_reply_gmb) are touched
 *   · 4★/5★ → public reply posted + logged;  1–3★ → HELD with a draft, owner told once, nothing public
 *   · a review already answered on Google, already logged, or older than 60 days is left alone
 *   · at most 5 public replies per salon per run; a second run does nothing new (idempotent)
 *   · Google trouble in one salon never stops the next
 *   · the owner approves (optionally edits) or skips a held draft → posted / dropped, once only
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
  '// Generated test double — see tests/gmb-autoreply.test.mjs',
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

const NOW = Date.parse('2026-12-30T15:00:00Z');
const daysAgo = (n) => new Date(NOW - n * 86400e3).toISOString();
const rev = (n, rating, extra = {}) => ({ reviewId: `locations/L1/reviews/R${n}`, rating, author: `Person ${n}`, body: `Review text number ${n}`, created_at: daysAgo(2), replied: false, ...extra });

function rig({ reviews = [], connectOk = true } = {}) {
  fake.reset();
  fake.seed('tenants', [
    { id: 't1', name: 'Salon A', phone_number: '+13055550100', auto_reply_gmb: true },
    { id: 't2', name: 'Salon B', phone_number: '+13055550200', auto_reply_gmb: false }
  ]);
  const calls = { posted: [], told: [], lists: 0 };
  const opts = {
    now: NOW,
    connect: async () => connectOk ? { ok: true, token: 'tok', account: 'accounts/A1', location: 'locations/L1' } : { ok: false, error: 'google_signin_expired', say: 'Google signed Lola out.' },
    list: async () => { calls.lists++; return reviews; },
    reply: async (_i, id, text) => { calls.posted.push({ id, text }); },
    draft: async (_t, r) => `Draft for ${r.author}: thank you, we hear you.`,
    notify: async (_t, m) => { calls.told.push(m); return { sent: true }; }
  };
  return { calls, opts };
}

test('only opted-in salons are processed', async () => {
  const r = rig({ reviews: [rev(1, 5)] });
  const out = await runGmbAutoReply(fake, r.opts);
  assert.equal(out.tenants, 1);
  assert.equal(r.calls.lists, 1);
});

test('5★ and 4★ get a public reply, logged forever', async () => {
  const r = rig({ reviews: [rev(1, 5), rev(2, 4)] });
  const out = await autoReplyForTenant(fake, fake.all('tenants')[0], r.opts);
  assert.equal(out.posted, 2);
  assert.equal(r.calls.posted.length, 2);
  assert.equal(fake.all('gmb_review_replies').length, 2);
  assert.equal(fake.all('gmb_reviews').length, 0);
});

test('1–3★ are HELD: drafted, owner told once, nothing public', async () => {
  const r = rig({ reviews: [rev(1, 2), rev(2, 3), rev(3, 1)] });
  const out = await autoReplyForTenant(fake, fake.all('tenants')[0], r.opts);
  assert.equal(out.posted, 0);
  assert.equal(out.held, 3);
  assert.equal(r.calls.posted.length, 0, 'no public reply without the owner');
  assert.equal(r.calls.told.length, 3);
  assert.match(r.calls.told[0].who, /held for your OK/);
  const held = fake.all('gmb_reviews');
  assert.equal(held.length, 3);
  assert.ok(held.every((h) => h.status === 'needs_approval' && /Draft for/.test(h.ai_reply_draft)));
});

test('second run is idempotent — no repeat replies, no repeat owner texts', async () => {
  const r = rig({ reviews: [rev(1, 5), rev(2, 2)] });
  const t = fake.all('tenants')[0];
  await autoReplyForTenant(fake, t, r.opts);
  const again = await autoReplyForTenant(fake, t, r.opts);
  assert.equal(again.posted, 0);
  assert.equal(again.held, 0);
  assert.equal(r.calls.posted.length, 1);
  assert.equal(r.calls.told.length, 1);
});

test('already answered on Google, too old, or unrated reviews are left alone', async () => {
  const r = rig({ reviews: [rev(1, 5, { replied: true }), rev(2, 5, { created_at: daysAgo(90) }), rev(3, null)] });
  const out = await autoReplyForTenant(fake, fake.all('tenants')[0], r.opts);
  assert.equal(out.posted + out.held, 0);
  assert.equal(r.calls.posted.length, 0);
});

test(`never more than ${MAX_PER_RUN} public replies per salon per run`, async () => {
  const many = Array.from({ length: 9 }, (_, i) => rev(i + 1, 5));
  const r = rig({ reviews: many });
  const t = fake.all('tenants')[0];
  const first = await autoReplyForTenant(fake, t, r.opts);
  assert.equal(first.posted, MAX_PER_RUN);
  const next = await autoReplyForTenant(fake, t, r.opts);
  assert.equal(next.posted, 4, 'the rest follow on the next hourly run');
});

test('Google not connected → skipped quietly with a reason, other salons keep going', async () => {
  const r = rig({ reviews: [rev(1, 5)], connectOk: false });
  const out = await runGmbAutoReply(fake, r.opts);
  assert.equal(out.skipped_salons, 1);
  assert.equal(out.posted, 0);
  assert.equal(out.errors, 0);
});

test('one salon throwing never stops the run', async () => {
  const r = rig({ reviews: [rev(1, 5)] });
  fake.seed('tenants', [...fake.all('tenants'), { id: 't3', name: 'Salon C', auto_reply_gmb: true }]);
  let n = 0;
  const out = await runGmbAutoReply(fake, { ...r.opts, list: async () => { if (n++ === 0) throw new Error('Google 500'); return [rev(7, 5)]; } });
  assert.equal(out.tenants, 2);
  assert.equal(out.errors, 1);
  assert.equal(out.posted, 1);
});

test('owner approves a held draft (with an edit): posted once, logged, no second approval', async () => {
  const r = rig({ reviews: [rev(1, 2)] });
  const t = fake.all('tenants')[0];
  await autoReplyForTenant(fake, t, r.opts);
  const id = 'locations/L1/reviews/R1';
  const done = await decideHeld(fake, t, id, 'approve', { text: 'We are so sorry, please call us at the salon.', now: NOW, connect: r.opts.connect, reply: r.opts.reply });
  assert.equal(done.ok, true);
  assert.equal(r.calls.posted.at(-1).text, 'We are so sorry, please call us at the salon.');
  assert.equal(fake.all('gmb_reviews')[0].status, 'replied');
  assert.equal(fake.all('gmb_review_replies').length, 1);
  const twice = await decideHeld(fake, t, id, 'approve', { now: NOW, connect: r.opts.connect, reply: r.opts.reply });
  assert.equal(twice.ok, false);
  assert.equal(twice.status, 409);
});

test('owner skips a held draft: nothing posted', async () => {
  const r = rig({ reviews: [rev(1, 1)] });
  const t = fake.all('tenants')[0];
  await autoReplyForTenant(fake, t, r.opts);
  const out = await decideHeld(fake, t, 'locations/L1/reviews/R1', 'skip', { now: NOW });
  assert.equal(out.ok, true);
  assert.equal(r.calls.posted.length, 0);
  assert.equal(fake.all('gmb_reviews')[0].status, 'skipped');
});

test('another salon cannot approve this salon’s held review', async () => {
  const r = rig({ reviews: [rev(1, 2)] });
  await autoReplyForTenant(fake, fake.all('tenants')[0], r.opts);
  const out = await decideHeld(fake, fake.all('tenants')[1], 'locations/L1/reviews/R1', 'approve', { now: NOW, connect: r.opts.connect, reply: r.opts.reply });
  assert.equal(out.ok, false);
  assert.equal(out.status, 404);
  assert.equal(r.calls.posted.length, 0);
});
