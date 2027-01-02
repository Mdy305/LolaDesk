/**
 * api/lib/memberships.js — paid client memberships for every salon.
 * ═══════════════════════════════════════════════════════════════════
 * The salon makes a plan (price, included visits each month, member discount). A client joins on the salon's
 * page, Stripe charges their card every month or year, and the money goes to the salon's own bank (destination
 * charges, LolaDesk's fee from lib/payments-fee.js). Checkout takes the benefits off by itself (lib/register.js).
 *
 *   • Members keep the price and benefits they bought (terms), even if the plan is edited later.
 *   • Included visits renew every month from the day they joined, also on yearly plans. They don't roll over.
 *   • Benefits work while the membership is paid. A failed payment pauses them until the card is fixed.
 *   • Each member has a private signed page: what's left, update card, cancel. Cancelling keeps what's paid for.
 */
import crypto from 'node:crypto';
import { db, e164 } from './db.js';
import { stripeApi, connectedDestination } from './stripe.js';
import { feeFor } from './payments-fee.js';
import { appBase } from './booking-link.js';
import { ensureCheckoutSchema } from './migrate.js';

const now_ = () => new Date().toISOString();
const iso = (sec) => (sec ? new Date(sec * 1000).toISOString() : null);
const clip = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
export const usd = (c) => { const n = (Number(c) || 0) / 100; return '$' + n.toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 }); };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isId = (v) => UUID.test(String(v || ''));
const LIVE = ['active', 'canceling', 'past_due'];

// ── Links ──
export const joinUrl = (tenant) => `${appBase()}/membership?s=${encodeURIComponent(tenant?.slug || tenant?.id || '')}`;
const keyRoot = () => String(process.env.STRIPE_SECRET_KEY || process.env.SUPABASE_SERVICE_KEY || '');
export const memberSig = (id) => crypto.createHmac('sha256', keyRoot() + ':membership').update(String(id)).digest('base64url').slice(0, 24);
export const memberSigOk = (id, sig) => { if (!sig || !keyRoot()) return false; const a = Buffer.from(String(sig)), b = Buffer.from(memberSig(id)); return a.length === b.length && crypto.timingSafeEqual(a, b); };
export const manageUrl = (id) => `${appBase()}/membership?m=${encodeURIComponent(id)}&k=${memberSig(id)}`;

// ── Plans ──
/** What the owner typed → a clean plan, or { error }. Included services must be this salon's. */
export function cleanPlan(input = {}, services = []) {
  const name = clip(input.name, 60);
  if (!name) return { error: 'Give the membership a name.' };
  const price_cents = Math.round(Number(String(input.price ?? '').replace(/[^\d.]/g, '')) * 100);
  if (!(price_cents >= 500 && price_cents <= 1000000)) return { error: 'Set a price between $5 and $10,000.' };
  const pct = (v) => Math.min(100, Math.max(0, Math.round(Number(v) || 0)));
  const byId = new Map(services.map((s) => [String(s.id), s]));
  const included = [];
  for (const x of Array.isArray(input.included) ? input.included : []) {
    const s = byId.get(String(x?.service_id)); const qty = Math.min(31, Math.max(0, Math.round(Number(x?.qty) || 0)));
    if (s && qty && !included.some((y) => y.service_id === s.id)) included.push({ service_id: s.id, name: clip(s.name, 80), qty });
  }
  const plan = { name, description: clip(input.description, 300) || null, price_cents, interval: input.interval === 'year' ? 'year' : 'month', included,
    service_discount_pct: pct(input.service_discount_pct), product_discount_pct: pct(input.product_discount_pct) };
  if (!included.length && !plan.service_discount_pct && !plan.product_discount_pct) return { error: 'Add at least one benefit: an included visit or a member discount.' };
  return { plan };
}
/** "2 × Blowout every month · 10% off services · 15% off products" */
export function benefitsLine(p = {}) {
  const b = (p.included || []).map((x) => `${x.qty} × ${x.name} every month`);
  if (p.service_discount_pct) b.push(`${p.service_discount_pct}% off ${b.length ? 'other ' : ''}services`);
  if (p.product_discount_pct) b.push(`${p.product_discount_pct}% off products`);
  return b.join(' · ');
}
export const priceLine = (p) => `${usd(p.price_cents)}/${p.interval === 'year' ? 'year' : 'month'}`;
export async function activePlans(c, tenantId) {
  try { const { data, error } = await c.from('membership_plans').select('*').eq('tenant_id', tenantId).eq('active', true).order('price_cents', { ascending: true }).limit(20); return error ? [] : data || []; } catch (_) { return []; }
}
/** One line for Lola: what this salon sells. '' when it sells nothing (or can't take the money yet). */
export async function plansForLola(c, tenant, { links = true } = {}) {
  const plans = await activePlans(c, tenant.id);
  if (!plans.length || !(await connectedDestination(tenant.id))) return '';
  return `MEMBERSHIPS the salon sells: ${plans.map((p) => `${p.name}, ${priceLine(p)} (${benefitsLine(p)})`).join('; ')}. Mention one only when it clearly fits what the client books or asks; never push, never invent a benefit.${links ? ` To join: ${joinUrl(tenant)}` : ' They join on the salon’s website or at the front desk.'}`;
}

// ── What a member has left ──
/** Start of the member's current month, counted from the day they joined (31st → last day of shorter months). */
export function monthStart(startedAt, now = Date.now()) {
  const s = new Date(startedAt || now), n = new Date(now);
  const at = (k) => { const d = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + k, 1, s.getUTCHours(), s.getUTCMinutes(), s.getUTCSeconds())); const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate(); d.setUTCDate(Math.min(s.getUTCDate(), last)); return d; };
  let k = (n.getUTCFullYear() - s.getUTCFullYear()) * 12 + n.getUTCMonth() - s.getUTCMonth();
  if (at(k) > n) k--;
  return at(Math.max(0, k));
}
/** Paid up right now? (3 days of grace after the period end: Stripe renews within hours, not seconds.) */
export const entitled = (m, now = Date.now()) => !!m && ['active', 'canceling'].includes(m.status) && (!m.current_period_end || Date.parse(m.current_period_end) + (m.status === 'canceling' ? 0 : 3 * 864e5) > now);

export async function withLeft(c, m, now = Date.now()) {
  const inc = m?.terms?.included || [];
  if (!inc.length) return { ...m, left: [] };
  const { data, error } = await c.from('membership_uses').select('service_id,used_at').eq('membership_id', m.id).gte('used_at', monthStart(m.started_at, now).toISOString()).limit(500);
  if (error) throw new Error('membership_uses unreadable');   // never give a visit away because a read failed
  return { ...m, left: inc.map((x) => ({ ...x, left: Math.max(0, x.qty - (data || []).filter((u) => String(u.service_id) === String(x.service_id)).length) })) };
}
/** This client's membership at this salon (the paid one first), with what's left. null when none. */
export async function membershipOf(c, tenantId, clientId, now = Date.now()) {
  if (!c || !tenantId || !clientId) return null;
  const { data, error } = await c.from('client_memberships').select('*').eq('tenant_id', tenantId).eq('client_id', clientId).in('status', LIVE).order('created_at', { ascending: false }).limit(10);
  if (error || !data?.length) return null;
  const m = data.find((x) => entitled(x, now)) || data.find((x) => x.status === 'past_due');
  return m ? { ...(await withLeft(c, m, now)), entitled: entitled(m, now) } : null;
}
/** For Lola's short brief about a client. */
export function memberBrief(m) {
  if (!m) return '';
  if (!m.entitled) return `${m.terms.name} member, but the last payment failed (benefits paused until they update their card)`;
  const left = (m.left || []).map((x) => `${x.left} of ${x.qty} ${x.name} left this month`);
  const off = [m.terms.service_discount_pct && `${m.terms.service_discount_pct}% off ${left.length ? 'other ' : ''}services`, m.terms.product_discount_pct && `${m.terms.product_discount_pct}% off products`].filter(Boolean);
  return `${m.terms.name} member (${[...left, ...off].join(', ')}; applied at checkout)`;
}

// ── Joining ──
/** Start a membership: our pending row, then Stripe's page. → { url } | { error } */
export async function startJoin(c, tenant, { planId, name, phone, email, clientId = null }) {
  if (!(await ensureCheckoutSchema())) return { error: 'Memberships aren’t ready yet. Try again in a minute.' };
  const { data: plan } = isId(planId) ? await c.from('membership_plans').select('*').eq('tenant_id', tenant.id).eq('id', planId).eq('active', true).maybeSingle() : { data: null };
  if (!plan) return { error: 'That membership isn’t available anymore.' };
  const nm = clip(name, 80), ph = e164(phone || ''), em = clip(email, 120).toLowerCase();
  if (nm.length < 2) return { error: 'Please add your name.' };
  if (!ph || !/^\+\d{10,15}$/.test(ph)) return { error: 'Please add a valid mobile number.' };
  if (em && !/^\S+@\S+\.\S+$/.test(em)) return { error: 'Please check the email address.' };
  const dest = await connectedDestination(tenant.id);
  if (!dest) return { error: 'This salon can’t take membership payments yet.' };
  const known = await findClient(c, tenant.id, { clientId, phone: ph });
  if (known) { const m = await membershipOf(c, tenant.id, known.id); if (m) return { already: m, client: known }; }
  const terms = { name: plan.name, description: plan.description, included: plan.included || [], service_discount_pct: plan.service_discount_pct, product_discount_pct: plan.product_discount_pct };
  const { data: row, error } = await c.from('client_memberships').insert({ tenant_id: tenant.id, plan_id: plan.id, contact: { name: nm, phone: ph, email: em || null, client_id: known?.id || null }, terms, price_cents: plan.price_cents, interval: plan.interval, status: 'pending' }).select().single();
  if (error || !row) return { error: 'Something went wrong. Please try again.' };
  const salon = clip(tenant.name, 60) || 'the salon';
  const fee = feeFor(plan.price_cents);
  const md = { kind: 'client_membership', tenant_id: tenant.id, membership_id: row.id };
  const s = await stripeApi('/checkout/sessions', 'POST', {
    mode: 'subscription', payment_method_types: ['card'], ...(em ? { customer_email: em } : {}),
    line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: plan.price_cents, recurring: { interval: plan.interval }, product_data: { name: `${plan.name} · ${salon}`, description: benefitsLine(plan).slice(0, 300) || undefined } } }],
    metadata: md,
    subscription_data: { metadata: md, description: `${plan.name} membership at ${salon}`, transfer_data: { destination: dest }, on_behalf_of: dest, ...(fee > 0 ? { application_fee_percent: +(fee / plan.price_cents * 100).toFixed(2) } : {}) },
    success_url: `${manageUrl(row.id)}&new=1`, cancel_url: joinUrl(tenant),
    custom_text: { submit: { message: `${usd(plan.price_cents)} now, then ${priceLine(plan)} until you cancel. Cancel anytime from the link we text you; you keep your benefits until the end of the paid ${plan.interval}.` } },
  }, { 'Idempotency-Key': 'membership_' + row.id });
  return { url: s.url, id: row.id };
}

export async function findClient(c, tenantId, { clientId = null, phone = null }) {
  if (isId(clientId)) { const { data } = await c.from('clients').select('*').eq('tenant_id', tenantId).eq('id', clientId).maybeSingle(); if (data) return data; }
  const ph = phone ? e164(phone) : null; if (!ph) return null;
  const { data } = await c.from('clients').select('*').eq('tenant_id', tenantId).eq('phone', ph).order('created_at', { ascending: true }).limit(1);
  return (data || [])[0] || null;
}
export async function findOrAddClient(c, tenantId, { clientId, name, phone, email }) {
  const hit = await findClient(c, tenantId, { clientId, phone }); if (hit) return hit;
  const ph = phone ? e164(phone) : null; if (!ph || !clip(name, 80)) return null;
  const [first, ...rest] = clip(name, 80).split(' ');
  const { data } = await c.from('clients').insert({ tenant_id: tenantId, first_name: first, last_name: rest.join(' ') || null, phone: ph, email: email || null, status: 'active', updated_at: now_() }).select().single();
  return data || null;
}

// ── Stripe events ──
const subIdOf = (o) => { const v = o?.subscription || o?.parent?.subscription_details?.subscription || o?.lines?.data?.[0]?.subscription || o?.lines?.data?.[0]?.parent?.subscription_item_details?.subscription || null; return v && typeof v === 'object' ? v.id : v; };
const periodEnd = (sub) => iso(sub?.current_period_end || sub?.items?.data?.[0]?.current_period_end);
const statusOf = (sub) => ['canceled', 'incomplete_expired'].includes(sub.status) ? 'canceled' : ['past_due', 'unpaid', 'incomplete', 'paused'].includes(sub.status) ? 'past_due' : (sub.cancel_at_period_end || sub.cancel_at) ? 'canceling' : 'active';
async function rowFor(c, { id, subId }) {
  if (subId) { const { data } = await c.from('client_memberships').select('*').eq('stripe_subscription_id', subId).maybeSingle(); if (data) return data; }
  if (isId(id)) { const { data } = await c.from('client_memberships').select('*').eq('id', id).maybeSingle(); if (data) return data; }
  return null;
}
async function text(tenant, to, body) { try { const { sendSms } = await import('./sms.js'); return await sendSms({ tenant, to, text: body }); } catch (_) { return null; } }
async function tellOwner(tenant, msg, subject) { try { const { notifyOwner } = await import('./billing-enforce.js'); await notifyOwner(tenant, msg, { subject }); } catch (_) {} }

/** pending → active, once. Links the client, texts them their page, tells the owner. */
async function activate(c, row, sub) {
  const patch = { status: statusOf(sub), stripe_subscription_id: sub.id, stripe_customer_id: typeof sub.customer === 'object' ? sub.customer?.id : sub.customer, started_at: iso(sub.start_date || sub.created) || now_(), current_period_end: periodEnd(sub), updated_at: now_() };
  const { data: won, error } = await c.from('client_memberships').update(patch).eq('id', row.id).eq('status', 'pending').select().maybeSingle();
  if (error) throw new Error('membership not activated: ' + error.message);
  const cur = won || (await rowFor(c, { id: row.id }));
  if (!cur) throw new Error('membership row missing');
  if (!cur.client_id) {
    const ct = cur.contact || {};
    const client = await findOrAddClient(c, cur.tenant_id, { clientId: ct.client_id, name: ct.name, phone: ct.phone, email: ct.email });
    if (!client) throw new Error('membership client not saved');
    await c.from('client_memberships').update({ client_id: client.id, updated_at: now_() }).eq('id', cur.id);
    await c.from('payments').update({ client_id: client.id }).eq('tenant_id', cur.tenant_id).eq('metadata->>membership_id', cur.id);
    cur.client_id = client.id;
  }
  if (won) {
    const { data: tenant } = await c.from('tenants').select('*').eq('id', cur.tenant_id).maybeSingle();
    if (tenant) {
      const first = clip(cur.contact?.name, 80).split(' ')[0];
      await text(tenant, cur.contact?.phone, `Welcome to ${cur.terms.name} at ${tenant.name}, ${first}! ${benefitsLine(cur.terms)}. It renews at ${priceLine(cur)} until you cancel. See what's left, update your card or cancel anytime: ${manageUrl(cur.id)}`);
      await tellOwner(tenant, `New member: ${cur.contact?.name} joined ${cur.terms.name} at ${priceLine(cur)}.`, 'You have a new member');
    }
  }
  return cur;
}

/** Every Stripe event about a client membership. true = it was ours (nothing else may touch it). */
export async function membershipEvent(c, event) {
  const o = event.data?.object || {};
  const md = o.metadata || {}, sd = o.subscription_details?.metadata || o.parent?.subscription_details?.metadata || {};
  const isSub = event.type.startsWith('customer.subscription.'), isInv = event.type.startsWith('invoice.');
  if (event.type.startsWith('checkout.session.')) {
    if (md.kind === 'membership_card') {
      if (event.type === 'checkout.session.completed') await cardUpdated(c, o);
      return true;
    }
    if (md.kind !== 'client_membership') return false;
    if (event.type !== 'checkout.session.completed') return true;
    const row = await rowFor(c, { id: md.membership_id }); if (!row) throw new Error('unknown membership ' + md.membership_id);
    await activate(c, row, await stripeApi('/subscriptions/' + encodeURIComponent(subIdOf(o)), 'GET'));
    return true;
  }
  if (!isSub && !isInv) return false;
  const subId = isSub ? o.id : subIdOf(o);
  const ours = md.kind === 'client_membership' || sd.kind === 'client_membership';
  let row = ours || subId ? await rowFor(c, { id: md.membership_id || sd.membership_id, subId }) : null;
  if (!row) return ours;
  if (isSub) {
    if (row.status === 'pending') return true;   // the checkout event turns it on, with the latest state from Stripe
    // Events can arrive out of order: ask Stripe how it stands now.
    let sub = o; try { sub = await stripeApi('/subscriptions/' + encodeURIComponent(o.id), 'GET'); } catch (_) {}
    if (event.type === 'customer.subscription.deleted') sub = { ...sub, status: 'canceled' };
    const status = statusOf(sub);
    await c.from('client_memberships').update({ status, current_period_end: periodEnd(sub) || row.current_period_end, canceled_at: status === 'canceled' ? row.canceled_at || now_() : null, updated_at: now_() }).eq('id', row.id);
    return true;
  }
  if (event.type === 'invoice.paid' || event.type === 'invoice.payment_succeeded') {
    if (row.status === 'pending') row = await activate(c, row, await stripeApi('/subscriptions/' + encodeURIComponent(subId), 'GET'));
    const pi = o.payment_intent || o.payments?.data?.[0]?.payment?.payment_intent || o.id;
    if ((o.amount_paid || 0) > 0) await c.from('payments').upsert({ tenant_id: row.tenant_id, stripe_id: typeof pi === 'object' ? pi.id : pi, kind: 'charge', sub_kind: 'membership', status: 'succeeded', amount: o.amount_paid, currency: o.currency || 'usd', stripe_fee: o.application_fee_amount || 0,
      receipt_url: o.hosted_invoice_url || null, description: `${row.terms.name} membership`, client_id: row.client_id || null, metadata: { membership_id: row.id, invoice: o.id }, at_risk: false }, { onConflict: 'stripe_id' });
    const end = Math.max(0, ...(o.lines?.data || []).map((l) => Number(l.period?.end) || 0));
    await c.from('client_memberships').update({ ...(row.status === 'past_due' ? { status: 'active' } : {}), ...(end ? { current_period_end: iso(end) } : {}), updated_at: now_() }).eq('id', row.id).neq('status', 'canceled');
    return true;
  }
  if (event.type === 'invoice.payment_failed' && row.status !== 'pending' && row.status !== 'canceled') {
    const { data: first } = await c.from('client_memberships').update({ status: 'past_due', updated_at: now_() }).eq('id', row.id).neq('status', 'past_due').select().maybeSingle();
    if (first) {   // one text per problem, not one per Stripe retry
      const { data: tenant } = await c.from('tenants').select('*').eq('id', row.tenant_id).maybeSingle();
      if (tenant) {
        await text(tenant, row.contact?.phone, `${tenant.name}: your ${row.terms.name} payment didn't go through, so your benefits are paused. Update your card here and they come right back: ${manageUrl(row.id)}`);
        await tellOwner(tenant, `${row.contact?.name}'s ${row.terms.name} payment didn't go through. I texted them a link to update their card.`, 'A membership payment failed');
      }
    }
  }
  return true;
}

// ── The member's own page ──
export async function cancelMembership(c, row, { resume = false } = {}) {
  if (!row?.stripe_subscription_id || !LIVE.includes(row.status)) return { ok: false, error: 'This membership isn’t active.' };
  const path = '/subscriptions/' + encodeURIComponent(row.stripe_subscription_id);
  // Unpaid: nothing is left to use, so cancelling ends it now and stops the retries.
  const sub = !resume && row.status === 'past_due' ? await stripeApi(path, 'DELETE') : await stripeApi(path, 'POST', { cancel_at_period_end: resume ? 'false' : 'true' });
  const status = statusOf(sub);
  await c.from('client_memberships').update({ status, current_period_end: periodEnd(sub) || row.current_period_end, canceled_at: status === 'canceled' ? now_() : null, updated_at: now_() }).eq('id', row.id);
  return { ok: true, status, ends: status === 'canceling' ? periodEnd(sub) : null };
}
export async function startCardUpdate(row, tenant) {
  if (!row?.stripe_customer_id || !LIVE.includes(row.status)) return { error: 'This membership isn’t active.' };
  const dest = await connectedDestination(row.tenant_id);
  const md = { kind: 'membership_card', tenant_id: row.tenant_id, membership_id: row.id };
  const s = await stripeApi('/checkout/sessions', 'POST', { mode: 'setup', customer: row.stripe_customer_id, currency: 'usd', payment_method_types: ['card'], metadata: md, setup_intent_data: { metadata: md, ...(dest ? { on_behalf_of: dest } : {}) },
    success_url: `${manageUrl(row.id)}&card=1`, cancel_url: manageUrl(row.id), custom_text: { submit: { message: `This card will pay for your ${row.terms.name} membership at ${clip(tenant?.name, 60) || 'the salon'} (${priceLine(row)}).` } } });
  return { url: s.url };
}
async function cardUpdated(c, session) {
  const row = await rowFor(c, { id: session.metadata.membership_id }); if (!row?.stripe_subscription_id) return;
  const si = typeof session.setup_intent === 'object' ? session.setup_intent : await stripeApi('/setup_intents/' + encodeURIComponent(session.setup_intent), 'GET');
  const pm = typeof si?.payment_method === 'object' ? si.payment_method?.id : si?.payment_method; if (!pm) throw new Error('no card on setup');
  const sub = await stripeApi('/subscriptions/' + encodeURIComponent(row.stripe_subscription_id), 'POST', { default_payment_method: pm });
  // A payment was waiting: try it now with the new card (invoice.paid brings the benefits back).
  const inv = typeof sub.latest_invoice === 'object' ? sub.latest_invoice?.id : sub.latest_invoice;
  if (['past_due', 'unpaid'].includes(sub.status) && inv) { try { await stripeApi(`/invoices/${encodeURIComponent(inv)}/pay`, 'POST', { payment_method: pm }); } catch (e) { console.warn('[membership] retry:', String(e?.message || e).slice(0, 120)); } }
}

/** For the owner: members, monthly income (yearly ÷ 12), what needs attention. */
export async function membershipReport(c, tenantId) {
  const { data, error } = await c.from('client_memberships').select('*').eq('tenant_id', tenantId).neq('status', 'pending').order('created_at', { ascending: false }).limit(1000);
  if (error) return { ok: false, members: [], count: 0, monthly_cents: 0, past_due: 0, leaving: 0 };
  const rows = data || [], paying = rows.filter((m) => m.status === 'active' || m.status === 'canceling');
  return { ok: true, members: rows, count: paying.length, past_due: rows.filter((m) => m.status === 'past_due').length, leaving: rows.filter((m) => m.status === 'canceling').length,
    monthly_cents: rows.filter((m) => m.status === 'active').reduce((n, m) => n + (m.interval === 'year' ? Math.round(m.price_cents / 12) : m.price_cents), 0) };
}
