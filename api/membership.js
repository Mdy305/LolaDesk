/**
 * /api/membership — the public side of a salon's memberships.
 *   GET  ?s=<salon>                                     → what the salon offers
 *   POST { action:'join', s, plan_id, name, phone, email, agree:true } → { url } Stripe's secure page
 *   GET  ?m=<membership>&k=<signature>                  → the member's own page (what's left, next payment)
 *   POST { action:'cancel'|'resume'|'card', m, k }      → signed link only
 */
import { db } from './lib/db.js';
import { jsonBody } from './lib/cors.js';
import { limitPublicShared } from './lib/public-rate-limit.js';
import { connectedDestination } from './lib/stripe.js';
import { activePlans, benefitsLine, priceLine, startJoin, memberSigOk, withLeft, entitled, cancelMembership, startCardUpdate, manageUrl, isId } from './lib/memberships.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const c = db(); if (!c) return res.status(503).json({ ok: false, error: 'Please try again later.' });
  const q = req.query || {}, b = req.method === 'POST' ? jsonBody(req) || {} : {};
  try {
    const m = b.m || q.m;
    if (m) {
      if (!isId(m) || !memberSigOk(m, b.k || q.k)) return res.status(404).json({ ok: false, error: 'This link isn’t valid.' });
      const { data: row } = await c.from('client_memberships').select('*').eq('id', m).maybeSingle();
      if (!row) return res.status(404).json({ ok: false, error: 'This membership wasn’t found.' });
      const { data: tenant } = await c.from('tenants').select('id,name,slug').eq('id', row.tenant_id).maybeSingle();
      if (req.method === 'POST') {
        if (!(await limitPublicShared(req, 'membership_manage', row.id))) return res.status(429).json({ ok: false, error: 'Too many tries. Wait a few minutes.' });
        if (b.action === 'card') { const r = await startCardUpdate(row, tenant); return res.status(r.url ? 200 : 400).json({ ok: !!r.url, ...r }); }
        if (b.action === 'cancel' || b.action === 'resume') { const r = await cancelMembership(c, row, { resume: b.action === 'resume' }); return res.status(r.ok ? 200 : 400).json(r); }
        return res.status(400).json({ ok: false, error: 'unknown_action' });
      }
      const live = row.status === 'pending' || row.status === 'canceled' ? row : await withLeft(c, row);
      return res.json({ ok: true, salon: tenant?.name || '', member: { first: String(row.contact?.name || '').split(' ')[0], plan: row.terms.name, benefits: benefitsLine(row.terms), price: priceLine(row), status: row.status, entitled: entitled(row), renews: row.current_period_end, left: live.left || [] } });
    }
    const s = String(b.s || q.s || '').trim().slice(0, 80);
    if (!s) return res.status(400).json({ ok: false, error: 'Open the link your salon sent you.' });
    const { data: tenant } = await c.from('tenants').select('*').eq(isId(s) ? 'id' : 'slug', s).maybeSingle();
    if (!tenant) return res.status(404).json({ ok: false, error: 'We couldn’t find this salon.' });
    if (req.method === 'GET') {
      const open = !!(await connectedDestination(tenant.id));
      return res.json({ ok: true, salon: tenant.name, slug: tenant.slug || tenant.id, plans: open ? (await activePlans(c, tenant.id)).map((p) => ({ id: p.id, name: p.name, description: p.description, price: priceLine(p), interval: p.interval, included: p.included, service_discount_pct: p.service_discount_pct, product_discount_pct: p.product_discount_pct })) : [] });
    }
    if (req.method !== 'POST' || b.action !== 'join') return res.status(405).json({ ok: false, error: 'method_not_allowed' });
    if (!(await limitPublicShared(req, 'membership_join', tenant.id))) return res.status(429).json({ ok: false, error: 'Too many tries. Wait a few minutes.' });
    if (b.agree !== true) return res.status(400).json({ ok: false, error: 'Please agree to the automatic payments first.' });
    const r = await startJoin(c, tenant, { planId: b.plan_id, name: b.name, phone: b.phone, email: b.email });
    if (r.already) {
      // Typing a phone number proves nothing: the member's page goes to that phone, never to this screen.
      const { sendSms } = await import('./lib/sms.js');
      await sendSms({ tenant, to: r.client.phone, text: `${tenant.name}: here's your membership page: ${manageUrl(r.already.id)}` }).catch(() => null);
      return res.status(409).json({ ok: false, error: 'This number already has a membership here. We texted it a link to manage it.' });
    }
    return r.url ? res.json({ ok: true, url: r.url }) : res.status(400).json({ ok: false, error: r.error });
  } catch (e) {
    console.error('[membership]', String(e?.message || e).slice(0, 200));
    return res.status(500).json({ ok: false, error: 'Something went wrong. Please try again in a minute.' });
  }
}
