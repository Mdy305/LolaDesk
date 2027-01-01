/**
 * POST /api/onboarding/learn   (Authorization: Bearer <owner token>)
 *   { website?, booking_link?, maps_url?, instagram?, notes?, city? }
 * → { ok, say, suggestions, profile, report }
 * Lola reads the salon's website and/or pasted menu and writes what she
 * learned into the real tables (see lib/business-learn.js). Runs to
 * completion before answering (serverless freezes work after a response).
 */
import { bearer, getUserFromToken } from '../lib/auth.js';
import { resolveTenantForUser } from '../lib/tenant-access.js';
import { db } from '../lib/db.js';
import { learnBusiness } from '../lib/business-learn.js';
import { normalizeBookingUrl, isOwnLink } from '../lib/booking-link.js';
import { bookingPageFor } from '../lib/connectors/boulevard-link.js';
import { forgetTenant } from '../lib/owner-awareness.js';
import { buildFillPlan, planSummary } from '../lib/fill-plan.js';
import { growthBrief } from '../lib/growth-brief.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'POST only' });
  const started = Date.now();
  try {
    const user = await getUserFromToken(bearer(req));
    if (!user) return res.status(401).json({ ok: false, error: 'not authenticated' });
    const tenant = await resolveTenantForUser(user);
    if (!tenant?.id) return res.status(404).json({ ok: false, error: 'no salon for this account' });
    const c = db();
    if (!c) return res.status(503).json({ ok: false, error: 'database not configured' });
    let body = req.body || {};
    if (typeof body === 'string') { try { body = JSON.parse(body || '{}'); } catch { body = {}; } }
    // The booking link the owner typed is the salon's booking link, whatever system it's on.
    const typed = normalizeBookingUrl(String(body.booking_link || body.booking || '').trim().slice(0, 300));
    if (typed.ok && typed.value && (!tenant.booking_url || isOwnLink(tenant.booking_url))) {
      const url = bookingPageFor(typed.value);
      const { error } = await c.from('tenants').update({ booking_url: url }).eq('id', tenant.id);
      if (!error) tenant.booking_url = url;
    }
    const out = await learnBusiness(c, tenant, {
      website: String(body.website || '').trim().slice(0, 300),
      notes: String(body.notes || '').slice(0, 20000),
      instagram: String(body.instagram || '').trim().slice(0, 80),
      city: String(body.city || '').trim().slice(0, 120),
      maps_url: String(body.maps_url || body.google_maps || '').trim().slice(0, 600),
      booking_link: typed.ok ? typed.value || '' : '',
    });
    // Right after learning the salon, Lola drafts her 30-day plan to fill the chairs.
    if (out.ok) {
      try {
        const { data: fresh } = await c.from('tenants').select('*').eq('id', tenant.id).maybeSingle();
        // Stay inside the 60s function limit: Lola writes the copy if there's
        // time, otherwise the plan starts from her safe templates.
        const left = 52000 - (Date.now() - started);
        const plan = await Promise.race([buildFillPlan(c, fresh || tenant, { reason: 'onboarding', copyTimeoutMs: Math.min(20000, left - 6000) }), new Promise(z => setTimeout(() => z(null), Math.max(3000, left)))]);
        if (plan?.ok) {
          out.fill_plan = planSummary(plan.plan);
          out.say = `${out.say} I also drafted your 30-day plan to keep the chairs full — it's waiting for your OK in Marketing.`;
          out.suggestions = ['Show my 30-day plan', ...(out.suggestions || [])].slice(0, 3);
        }
      } catch (_) { /* the plan never blocks learning */ }
      // Then her growth plan: Google Maps vs the neighbors, the money moves.
      try {
        const left = 55000 - (Date.now() - started);
        if (left > 5000) {
          const { data: fresh } = await c.from('tenants').select('*').eq('id', tenant.id).maybeSingle();
          const brief = await Promise.race([growthBrief(c, fresh || tenant, { refresh: true, llm: null }), new Promise(z => setTimeout(() => z(null), left - 2000))]);
          if (brief) out.growth = { headline: brief.headline, score: brief.score, upside_usd: brief.upside_usd, google: brief.google, instagram: brief.instagram, moves: (brief.moves || []).filter(m => !m.done).slice(0, 3) };
        }
      } catch (_) { /* the brief never blocks learning */ }
    }
    // What's ready to take bookings now (hours, services, team…), straight from the booking checklist.
    forgetTenant(tenant.id);   // Lola sees the synced setup on her very next word
    if (out.ok) { try { const { bookingReadiness } = await import('../lib/booking-readiness.js'); const r = await bookingReadiness(tenant.id); out.readiness = { ready: !!r.ready, steps: (r.steps || []).map(s => ({ id: s.id, label: s.label, done: !!s.done, href: s.href })), booking_url: r.booking_url || null }; } catch (_) {} }
    return res.status(out.ok ? 200 : 422).json(out);
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e), say: 'Something went wrong while I was reading. Try again in a moment.' });
  }
}
