/**
 * /api/memberships — the salon's membership plans and members (owner and managers).
 *   GET                                         → plans, members, totals, services, join link, payments on?
 *   POST { action:'save_plan', id?, name, price, interval, included, service_discount_pct, product_discount_pct, description }
 *   POST { action:'retire_plan'|'restore_plan', id }   (members keep theirs; nobody new can join)
 *   POST { action:'text_link', client_id? | phone? }   → texts the join page
 *   POST { action:'cancel'|'resume', id }              → ends at the end of the paid period / keeps going
 */
import { posAuth } from './lib/pos-auth.js';
import { ensureCheckoutSchema } from './lib/migrate.js';
import { connectedDestination } from './lib/stripe.js';
import { paymentsFee, feeLabel } from './lib/payments-fee.js';
import { cleanPlan, benefitsLine, priceLine, joinUrl, manageUrl, membershipReport, withLeft, cancelMembership, findClient, isId } from './lib/memberships.js';

export default async function handler(req, res) {
  const a = await posAuth(req, res); if (!a) return;
  const { c, tenant, body } = a;
  if (a.staff) return res.status(403).json({ ok: false, error: 'Only the owner or a manager can see memberships.' });
  try {
    if (!(await ensureCheckoutSchema())) return res.status(503).json({ ok: false, error: 'Memberships are being set up. Try again in a minute.' });
    const T = tenant.id;
    const services = async () => (await c.from('services').select('id,name,price').eq('tenant_id', T).eq('is_active', true).order('name').limit(500)).data || [];
    if (req.method === 'GET') {
      const [plans, rep, svc, dest] = await Promise.all([c.from('membership_plans').select('*').eq('tenant_id', T).order('price_cents', { ascending: true }).limit(100), membershipReport(c, T), services(), connectedDestination(T)]);
      const shown = rep.members.slice(0, 200), ids = [...new Set(shown.map((m) => m.client_id).filter(Boolean))];
      const { data: cl } = ids.length ? await c.from('clients').select('id,name,first_name,last_name,phone').eq('tenant_id', T).in('id', ids) : { data: [] };
      const by = new Map((cl || []).map((x) => [x.id, x]));
      const members = await Promise.all(shown.map(async (m) => { const live = m.status !== 'canceled' ? await withLeft(c, m).catch(() => m) : m; const x = by.get(m.client_id);
        return { id: m.id, client_id: m.client_id, name: x ? x.name || [x.first_name, x.last_name].filter(Boolean).join(' ') : m.contact?.name, phone: m.contact?.phone, plan: m.terms.name, plan_id: m.plan_id, price: priceLine(m), status: m.status, since: m.started_at, until: m.current_period_end, left: live.left || [] }; }));
      return res.json({ ok: true, payments_on: !!dest, card_fee: feeLabel(paymentsFee()), join_url: joinUrl(tenant), services: svc, totals: { count: rep.count, monthly_cents: rep.monthly_cents, past_due: rep.past_due, leaving: rep.leaving },
        plans: (plans.data || []).map((p) => ({ ...p, benefits: benefitsLine(p), price: priceLine(p), members: rep.members.filter((m) => m.plan_id === p.id && m.status !== 'canceled').length })), members });
    }
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method_not_allowed' });
    if (body.action === 'save_plan') {
      const r = cleanPlan(body, await services()); if (r.error) return res.status(400).json({ ok: false, error: r.error });
      const now = new Date().toISOString();
      const w = body.id ? (isId(body.id) ? await c.from('membership_plans').update({ ...r.plan, updated_at: now }).eq('tenant_id', T).eq('id', body.id).select().maybeSingle() : { data: null }) : await c.from('membership_plans').insert({ ...r.plan, tenant_id: T }).select().single();
      if (w.error || !w.data) return res.status(w.error ? 500 : 404).json({ ok: false, error: w.error ? 'The membership couldn’t be saved. Try again.' : 'Membership not found.' });
      return res.json({ ok: true, plan: w.data });
    }
    if (body.action === 'retire_plan' || body.action === 'restore_plan') {
      const { data } = isId(body.id) ? await c.from('membership_plans').update({ active: body.action === 'restore_plan', updated_at: new Date().toISOString() }).eq('tenant_id', T).eq('id', body.id).select().maybeSingle() : { data: null };
      return data ? res.json({ ok: true }) : res.status(404).json({ ok: false, error: 'Membership not found.' });
    }
    if (body.action === 'text_link') {
      if (!(await connectedDestination(T))) return res.status(400).json({ ok: false, error: 'Turn on payments first, so the money goes to your bank.' });
      const cl = await findClient(c, T, { clientId: body.client_id, phone: body.phone }); const to = cl?.phone || body.phone;
      if (!to) return res.status(400).json({ ok: false, error: 'Add a mobile number.' });
      const { sendSms } = await import('./lib/sms.js');
      const s = await sendSms({ tenant, to, text: `${tenant.name}: here are our memberships. See what's included and join here: ${joinUrl(tenant)}` });
      return s && !s.skipped && !s.failed ? res.json({ ok: true }) : res.status(400).json({ ok: false, error: /opt/.test(s?.reason || '') ? 'This client asked not to get texts.' : 'The text didn’t go out. Check the number.' });
    }
    if (body.action === 'cancel' || body.action === 'resume') {
      const { data: m } = isId(body.id) ? await c.from('client_memberships').select('*').eq('tenant_id', T).eq('id', body.id).maybeSingle() : { data: null };
      if (!m) return res.status(404).json({ ok: false, error: 'Member not found.' });
      const r = await cancelMembership(c, m, { resume: body.action === 'resume' });
      return res.status(r.ok ? 200 : 400).json({ ...r, manage_url: manageUrl(m.id) });
    }
    return res.status(400).json({ ok: false, error: 'unknown_action' });
  } catch (e) {
    console.error('[memberships]', String(e?.message || e).slice(0, 200));
    return res.status(500).json({ ok: false, error: 'Something went wrong. Try again.' });
  }
}
