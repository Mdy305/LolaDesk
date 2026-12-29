// POST /api/onboarding/step2b-gmb-ingest
// Reads the owner's Google Business Profile with the Google sign-in they connected: location facts,
// up to 200 reviews, and what clients say. Fills the salon's empty basics, stores the raw text in
// tenant_sources, the reviews in gmb_reviews, and the "what clients love" read in marketing_intelligence
// — the table Lola reads on every call (lib/tenant-variables.js). Runs to the end inside the request,
// so nothing is lost when the function stops, and answers in plain words.
import { cors } from '../lib/cors.js';
import { bearer, getUserFromToken } from '../lib/auth.js';
import { resolveTenantForUser } from '../lib/tenant-access.js';
import { db } from '../lib/db.js';
import { chatJson } from '../lib/telnyx-inference.js';
import { gbpConnection, readProfile, hoursText, gbpReason } from '../lib/gbp.js';
import { saveSources } from '../lib/source-store.js';
import { forgetTenant } from '../lib/owner-awareness.js';

async function analyze(reviews, name) {
  const withText = reviews.filter((r) => r.comment && r.comment.trim());
  if (!withText.length) return null;
  const sample = withText.slice(0, 100).map((r) => `[${r.rating || '?'}★] ${r.comment.slice(0, 500)}`).join('\n---\n').slice(0, 30000);
  try {
    return await chatJson({
      system: 'You analyze Google reviews for a salon and return marketing intelligence. Return ONLY valid JSON, no prose, no fences.',
      user: `Analyze these ${withText.length} Google reviews for ${name}.
Return: {"top_strengths":[{"theme":"","mention_count":0,"sample_quote":""}],"top_concerns":[{"theme":"","mention_count":0,"sample_quote":""}],"hero_services":[{"name":"","mention_count":0}],"hero_staff":[{"name":"","mention_count":0}],"common_questions":[""],"sentiment_summary":"one sentence"}\n\nREVIEWS:\n${sample}`,
      max_tokens: 1800, temperature: 0.2,
    });
  } catch { return null; }
}

const addr = (a) => [ ...(a?.addressLines || []), a?.locality, a?.administrativeArea ].filter(Boolean).join(', ');

export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  try {
    const user = await getUserFromToken(bearer(req));
    if (!user) return res.status(401).json({ ok: false, error: 'not_authenticated' });
    const tenant = await resolveTenantForUser(user);
    if (!tenant?.id) return res.status(404).json({ ok: false, error: 'no_tenant' });
    const c = db();
    if (!c) return res.status(503).json({ ok: false, error: 'database_not_configured' });

    const conn = await gbpConnection(tenant.id);
    if (!conn.ok) return res.status(conn.error === 'google_not_connected' ? 400 : 200).json({ ok: false, error: conn.error, say: conn.say });

    let prof;
    try { prof = await readProfile(conn); }
    catch (e) { const r = gbpReason(e); return res.status(200).json({ ok: false, error: r.code, say: r.say }); }
    const loc = prof.location || {};
    const filled = [];

    // 1. Fill only what's empty — never overwrite what the owner set.
    const { data: t } = await c.from('tenants').select('hours,location,website_url,gmb_url').eq('id', tenant.id).maybeSingle();
    const patch = {};
    const h = hoursText(loc.regularHours);
    if (h && !(t?.hours || '').trim()) { patch.hours = h; filled.push('hours'); }
    const a = addr(loc.storefrontAddress);
    if (a && !(t?.location || '').trim()) { patch.location = a; filled.push('address'); }
    if (loc.websiteUri && !(t?.website_url || '').trim()) { patch.website_url = loc.websiteUri; filled.push('website'); }
    if (loc.metadata?.mapsUri && !(t?.gmb_url || '').trim()) { patch.gmb_url = loc.metadata.mapsUri; filled.push('Google listing'); }
    if (Object.keys(patch).length) await c.from('tenants').update(patch).eq('id', tenant.id);

    // 2. Raw text, kept for Lola and the marketer to re-read and cite.
    const profileText = [
      `GOOGLE BUSINESS PROFILE: ${loc.title || tenant.name}`,
      a && `Address: ${a}`,
      loc.phoneNumbers?.primaryPhone && `Phone: ${loc.phoneNumbers.primaryPhone}`,
      loc.websiteUri && `Website: ${loc.websiteUri}`,
      loc.categories?.primaryCategory?.displayName && `Category: ${loc.categories.primaryCategory.displayName}`,
      (loc.categories?.additionalCategories || []).length && `Also: ${loc.categories.additionalCategories.map((x) => x.displayName).join(', ')}`,
      h && `Hours: ${h}`,
      loc.profile?.description && `About: ${loc.profile.description}`,
    ].filter(Boolean).join('\n');
    const reviewText = prof.reviews.filter((r) => r.comment).map((r) => `[${r.rating || '?'}★] ${r.author}${r.created ? ' · ' + r.created.slice(0, 10) : ''}: ${r.comment}`).join('\n\n');
    await saveSources(c, tenant.id, [
      { kind: 'google_profile', url: loc.metadata?.mapsUri || null, text: profileText },
      reviewText ? { kind: 'google_review', url: loc.metadata?.mapsUri || null, text: reviewText } : null,
    ].filter(Boolean));

    // 3. Every review, by Google's own id.
    let stored = 0;
    for (const r of prof.reviews) {
      if (!r.id) continue;
      const { error } = await c.from('gmb_reviews').upsert({
        tenant_id: tenant.id, review_id: r.id, reviewer_name: r.author, star_rating: r.rating, comment: r.comment || null,
        create_time: r.created, update_time: r.updated, reply_text: r.reply, reply_time: r.replied,
      }, { onConflict: 'review_id' });
      if (!error) stored++;
    }

    // 4. What clients love → the row Lola reads on every call.
    const intel = await analyze(prof.reviews, tenant.name || 'the salon');
    const rated = prof.reviews.filter((r) => r.rating);
    const avg = rated.length ? Math.round((rated.reduce((s, r) => s + r.rating, 0) / rated.length) * 10) / 10 : null;
    if (intel) {
      await c.from('marketing_intelligence').delete().eq('tenant_id', tenant.id).eq('kind', 'gmb_review_analysis');
      const loves = (intel.top_strengths || []).slice(0, 4).map((x) => x.theme).filter(Boolean).join('; ');
      await c.from('marketing_intelligence').insert({
        tenant_id: tenant.id, kind: 'gmb_review_analysis', source_url: loc.metadata?.mapsUri || null,
        title: 'What clients say on Google',
        summary: [intel.sentiment_summary, loves && `Clients love: ${loves}.`, avg && `${avg}★ over ${rated.length} reviews.`].filter(Boolean).join(' ').slice(0, 900),
        data: { ...intel, avg_rating: avg, review_count: prof.reviews.length, read_at: new Date().toISOString() },
      });
      filled.push('what clients love');
    }
    forgetTenant(tenant.id);   // Lola uses it on her very next word

    const say = prof.reviews.length
      ? `I read ${prof.reviews.length} Google reviews${avg ? ` (${avg}★)` : ''}${filled.length ? ` and filled in your ${filled.join(', ')}` : ''}.`
      : prof.reviews_error ? `I read your Google profile${filled.length ? ` and filled in your ${filled.join(', ')}` : ''}. ${prof.reviews_error.say}`
      : `I read your Google profile${filled.length ? ` and filled in your ${filled.join(', ')}` : ''}. There are no reviews yet.`;
    return res.status(200).json({ ok: true, reviews: prof.reviews.length, stored, avg_rating: avg, filled, reviews_error: prof.reviews_error?.code || null, say });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e), say: 'Something went wrong reading Google. Try again in a moment.' });
  }
}
