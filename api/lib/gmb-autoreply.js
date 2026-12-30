/**
 * api/lib/gmb-autoreply.js — Lola answers Google reviews on her own (the one Google surface left).
 * ════════════════════════════════════════════════════════════════
 * Google retired chat from Maps/Search (2024-07-31), so reviews are where a customer talks to the
 * business on Google. Per salon, opt-in (`tenants.auto_reply_gmb`), every hour:
 *
 *   · 4★ and 5★  → Lola replies publicly, right away, in her own warm voice.
 *   · 1★–3★      → HELD. Lola drafts a reply, saves it for the owner and texts/emails the owner once.
 *                  Nothing public goes out until the owner approves it (or edits it, or skips it).
 *   · a review the owner (or Google) already answered is never touched.
 *   · only reviews from the last 60 days, and at most 5 public replies per salon per run, so turning
 *     it on never floods a profile with replies to years-old reviews.
 *
 * Replies are logged forever in `gmb_review_replies` (dedupe); held drafts live in `gmb_reviews`
 * (status 'needs_approval' → 'replied' | 'skipped'). Never throws: one salon's Google trouble never
 * stops the next salon.
 */
import { chat } from './llm.js';
import { gbpConnection } from './gbp.js';
import { listReviews, replyToReview } from './connectors/google-gmb.js';
import { forwardToOwner } from './owner-forward.js';
import { logUsage } from './db.js';

export const HOLD_BELOW = 4;            // rating < 4 → needs the owner
export const MAX_AGE_MS = 60 * 86400e3;
export const MAX_PER_RUN = 5;

export async function draftReply(tenant, review, { llm = chat } = {}) {
  const first = String(review.author || '').split(' ')[0] || 'friend';
  const system = [
    `You are Lola, the AI front desk manager for ${tenant.name || 'this salon'}.`,
    'Write a short, warm, human public reply to a Google review.',
    'Rules: under two sentences; thank a positive reviewer by name and invite them back; for a negative review, acknowledge their experience sincerely, never argue or sound defensive, and mention they can call the salon to make it right; never invent details not in the review; no corporate filler like "we appreciate your feedback".'
  ].join(' ');
  let text = '';
  try {
    const r = await llm({ system, messages: [{ role: 'user', content: review.body || 'Thank you!' }], maxTokens: 120, temperature: 0.6 });
    text = (r?.ok && r.text) ? String(r.text).trim() : '';
  } catch (_) { text = ''; }
  if (text && text.length >= 10) return text;
  // Deterministic fallback — Lola never goes silent on a review.
  return Number(review.rating) >= 4
    ? `Thank you so much for the kind words, ${first}! We're thrilled you loved your visit — come back and see us anytime. — Lola, front desk of ${tenant.name}`
    : `Thank you for your feedback — we're sorry this visit didn't meet your expectations. Please call ${tenant.phone_number || 'the salon'} and we'll make it right. — Lola, front desk of ${tenant.name}`;
}

const STAR_WORD = { 1: 'ONE', 2: 'TWO', 3: 'THREE', 4: 'FOUR', 5: 'FIVE' };

async function logPosted(c, tenant, review, reply, now) {
  await c.from('gmb_review_replies').insert({
    tenant_id: tenant.id, review_id: review.reviewId, rating: review.rating ?? null,
    reviewer: review.author || null, comment: review.body || null, reply, posted_at: new Date(now).toISOString()
  });
}

async function saveHeld(c, tenant, review, draft, now) {
  const row = {
    tenant_id: tenant.id, review_id: review.reviewId, reviewer_name: review.author || null,
    star_rating: STAR_WORD[review.rating] || null, comment: review.body || null,
    create_time: review.created_at || null, ai_reply_draft: draft, status: 'needs_approval',
    updated_at: new Date(now).toISOString()
  };
  const { data: had } = await c.from('gmb_reviews').select('id').eq('tenant_id', tenant.id).eq('review_id', review.reviewId).maybeSingle();
  if (had?.id) return false;                      // already held / decided — the owner has been told once
  const { error } = await c.from('gmb_reviews').insert(row);
  if (error) throw new Error(error.message);
  return true;
}

/** One salon. → { posted, held, skipped, note } */
export async function autoReplyForTenant(c, tenant, { now = Date.now(), connect = gbpConnection, list = listReviews, reply = replyToReview, draft = draftReply, notify = forwardToOwner } = {}) {
  const out = { posted: 0, held: 0, skipped: 0, note: null };
  const conn = await connect(tenant.id);
  if (!conn?.ok) { out.note = conn?.error || 'google_not_connected'; return out; }
  const integration = { access_token: conn.token, account: conn.account, accountId: String(conn.account || '').split('/').pop() };
  const reviews = await list(integration, { account: conn.account, location: conn.location });

  const [{ data: done }, { data: held }] = await Promise.all([
    c.from('gmb_review_replies').select('review_id').eq('tenant_id', tenant.id),
    c.from('gmb_reviews').select('review_id').eq('tenant_id', tenant.id)
  ]);
  const known = new Set([...(done || []), ...(held || [])].map((r) => r.review_id));

  for (const rv of reviews) {
    if (!rv.reviewId || rv.replied || known.has(rv.reviewId)) { out.skipped++; continue; }
    const age = rv.created_at ? now - new Date(rv.created_at).getTime() : 0;
    if (age > MAX_AGE_MS) { out.skipped++; continue; }
    if (!rv.rating) { out.skipped++; continue; }

    if (rv.rating < HOLD_BELOW) {
      const text = await draft(tenant, rv);
      if (await saveHeld(c, tenant, rv, text, now)) {
        out.held++;
        try {
          await notify(tenant, { channel: 'google review', who: `${rv.rating}★ from ${rv.author} — held for your OK`, text: rv.body || '(no comment)', reply: text });
        } catch (_) {}
      }
      known.add(rv.reviewId);
      continue;
    }
    if (out.posted >= MAX_PER_RUN) { out.skipped++; continue; }
    const text = await draft(tenant, rv);
    await reply(integration, rv.reviewId, text);
    await logPosted(c, tenant, rv, text, now);
    known.add(rv.reviewId);
    out.posted++;
  }
  return out;
}

/** Every salon that switched it on. */
export async function runGmbAutoReply(c, opts = {}) {
  const res = { tenants: 0, posted: 0, held: 0, errors: 0, skipped_salons: 0 };
  let rows = [];
  try { const { data } = await c.from('tenants').select('*').eq('auto_reply_gmb', true); rows = data || []; } catch (_) { return res; }
  for (const t of rows) {
    res.tenants++;
    try {
      const r = await autoReplyForTenant(c, t, opts);
      if (r.note) res.skipped_salons++;
      res.posted += r.posted; res.held += r.held;
      if (r.posted || r.held) { try { await logUsage(t.id, 'gmb_autoreply', r.posted + r.held, { posted: r.posted, held: r.held }); } catch (_) {} }
    } catch (e) {
      res.errors++;
      console.warn('[gmb-autoreply]', t.id, String(e?.message || e).slice(0, 160));
    }
  }
  return res;
}

/** Owner decides on a held draft. action: 'approve' (optionally with edited text) | 'skip'. */
export async function decideHeld(c, tenant, reviewId, action, { text = '', now = Date.now(), connect = gbpConnection, reply = replyToReview } = {}) {
  const { data: row } = await c.from('gmb_reviews').select('*').eq('tenant_id', tenant.id).eq('review_id', reviewId).maybeSingle();
  if (!row) return { ok: false, status: 404, error: 'That review isn’t waiting for approval.' };
  if (row.status !== 'needs_approval') return { ok: false, status: 409, error: 'That review was already handled.' };
  if (action === 'skip') {
    await c.from('gmb_reviews').update({ status: 'skipped', updated_at: new Date(now).toISOString() }).eq('id', row.id);
    return { ok: true, status: 'skipped' };
  }
  const final = String(text || row.ai_reply_draft || '').trim();
  if (final.length < 5) return { ok: false, status: 400, error: 'Write a reply first.' };
  if (final.length > 4000) return { ok: false, status: 400, error: 'That reply is too long for Google.' };
  const conn = await connect(tenant.id);
  if (!conn?.ok) return { ok: false, status: 400, error: conn?.say || 'Connect Google first.' };
  await reply({ access_token: conn.token, account: conn.account, accountId: String(conn.account || '').split('/').pop() }, reviewId, final);
  await c.from('gmb_reviews').update({ status: 'replied', reply_text: final, reply_time: new Date(now).toISOString(), updated_at: new Date(now).toISOString() }).eq('id', row.id);
  await logPosted(c, tenant, { reviewId, rating: row.star_rating ? ({ ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 }[row.star_rating] || null) : null, author: row.reviewer_name, body: row.comment }, final, now);
  return { ok: true, status: 'replied' };
}
