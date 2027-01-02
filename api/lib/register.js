/**
 * api/lib/register.js — one register for every way to pay (reader, saved card, cash, pay link).
 * ═══════════════════════════════════════════════════════════════════
 * quoteSale   what the client owes: membership visits and discounts off, booking deposit already paid off.
 * openSale    the sale is written down BEFORE any money moves; the same checkout can't be charged twice
 *             (the screen's own sale id is the row id and Stripe's idempotency key).
 * settleSale  paid, exactly once: visits used are counted, the appointment is completed, the client updated.
 */
import { membershipOf, findOrAddClient, isId } from './memberships.js';
import { ensureCheckoutSchema } from './migrate.js';

const int = (v, max = 5000000) => Math.min(max, Math.max(0, Math.round(Number(v) || 0)));
const OPEN = ['confirmed', 'checked_in', 'in_progress', 'pending'];
const clientName = (x) => x?.name || [x?.first_name, x?.last_name].filter(Boolean).join(' ') || 'Client';

/** The appointment a checkout started from: its service, client and paid deposit. */
export async function bookingFor(c, tenantId, bookingId) {
  if (!isId(bookingId)) return null;
  const { data: b } = await c.from('bookings').select('*').eq('tenant_id', tenantId).eq('id', bookingId).maybeSingle();
  if (!b) return null;
  const [svc, cl, deps, sold] = await Promise.all([
    b.service_id ? c.from('services').select('id,name,price,duration_minutes').eq('tenant_id', tenantId).eq('id', b.service_id).maybeSingle() : { data: null },
    b.client_id ? c.from('clients').select('*').eq('tenant_id', tenantId).eq('id', b.client_id).maybeSingle() : { data: null },
    c.from('deposits').select('amount,status').eq('tenant_id', tenantId).eq('booking_id', b.id).eq('status', 'paid'),
    c.from('pos_transactions').select('id,status').eq('tenant_id', tenantId).eq('booking_id', b.id).eq('status', 'paid').limit(1),
  ]);
  const paidAlready = !!(sold.data || []).length;
  const price = Number(b.total_amount) > 0 ? Number(b.total_amount) : Number(svc.data?.price) || 0;
  return {
    id: b.id, status: b.status, paid_already: paidAlready,
    // deposits.amount is dollars. A deposit counts once: not again on a second sale for the same visit.
    deposit_cents: paidAlready ? 0 : Math.round((deps.data || []).reduce((n, d) => n + (Number(d.amount) || 0), 0) * 100),
    client: cl.data ? { id: cl.data.id, name: clientName(cl.data), phone: String(cl.data.phone || '').includes(':') ? '' : cl.data.phone || '', email: cl.data.email || '' } : null,
    item: svc.data || b.service ? { id: 'svc:' + (svc.data?.id || b.id), name: svc.data?.name || b.service, sub: svc.data?.duration_minutes ? `${svc.data.duration_minutes} min` : '', kind: 'service', qty: 1, price_cents: Math.round(price * 100) } : null,
  };
}

export async function quoteSale(c, tenantId, { items = [], client_id = null, booking_id = null, tip_cents = 0, tax_rate = 0 } = {}) {
  const lines = (Array.isArray(items) ? items : []).slice(0, 60).map((i) => ({ id: String(i?.id || '').slice(0, 80), name: String(i?.name || 'Item').slice(0, 120), sub: String(i?.sub || '').slice(0, 80), kind: String(i?.kind || 'custom').slice(0, 20), qty: Math.max(1, int(i?.qty, 99)), price_cents: int(i?.price_cents, 2000000) }));
  const subtotal = lines.reduce((n, l) => n + l.qty * l.price_cents, 0);
  const m = isId(client_id) ? await membershipOf(c, tenantId, client_id) : null;
  const benefits = []; let discount = 0;
  if (m?.entitled) {
    const left = new Map((m.left || []).map((x) => [String(x.service_id), x.left]));
    for (const l of lines) {
      const sid = l.kind === 'service' ? l.id.replace(/^svc:/, '') : null;
      const free = sid && left.get(sid) ? Math.min(l.qty, left.get(sid)) : 0;
      if (free) { left.set(sid, left.get(sid) - free); discount += free * l.price_cents; benefits.push({ type: 'included', service_id: sid, name: l.name, qty: free, cents: free * l.price_cents }); }
      const pct = l.kind === 'service' ? m.terms.service_discount_pct : l.kind === 'product' ? m.terms.product_discount_pct : 0;
      const off = Math.round((l.qty - free) * l.price_cents * (Number(pct) || 0) / 100);
      if (off) { discount += off; benefits.push({ type: 'discount', name: `${l.name} · member ${pct}% off`, cents: off }); }
    }
  }
  const bk = booking_id ? await bookingFor(c, tenantId, booking_id) : null;
  const net = subtotal - discount;
  const tax = Math.round(net * Math.min(0.2, Math.max(0, Number(tax_rate) || 0)));
  const tip = int(tip_cents, 2000000);
  const due = net + tax + tip;
  const deposit = Math.min(bk?.deposit_cents || 0, due);
  return { items: lines, subtotal_cents: subtotal, discount_cents: discount, tax_cents: tax, tip_cents: tip, deposit_cents: deposit, total_cents: due - deposit, benefits,
    booking_id: bk?.id || null, membership: m ? { id: m.id, name: m.terms.name, entitled: m.entitled, left: m.left } : null };
}

/** Check the money, then write the sale down. → { sale, replay } | { error, code } */
export async function openSale(c, tenant, user, body, method) {
  if (!(await ensureCheckoutSchema())) return { error: 'The register isn’t ready yet. Try again in a minute.', code: 503 };
  const id = isId(body.sale_id) ? String(body.sale_id).toLowerCase() : null;
  if (id) {
    const { data: old } = await c.from('pos_transactions').select('*').eq('id', id).maybeSingle();
    if (old) return old.tenant_id === tenant.id && old.payment_method === method && old.total_cents === int(body.total_cents) ? { sale: old, replay: true } : { error: 'This sale was already started. Refresh the register.', code: 409 };
  }
  const cl = body.client || {};
  const client = cl.id || cl.phone ? await findOrAddClient(c, tenant.id, { clientId: cl.id, name: cl.name, phone: cl.phone, email: cl.email }) : null;
  const q = await quoteSale(c, tenant.id, { items: body.items, client_id: client?.id, booking_id: body.booking_id, tip_cents: body.tip_cents, tax_rate: body.tax_rate });
  if (!q.items.length || !q.subtotal_cents) return { error: 'Add something to the sale first.', code: 400 };
  // The client pays what the screen showed, or nothing happens.
  if (q.total_cents !== int(body.total_cents)) return { error: `The total changed to $${(q.total_cents / 100).toFixed(2)}. Check it and try again.`, code: 409, quote: q };
  if (method === 'covered' ? q.total_cents !== 0 : method === 'cash' ? q.total_cents < 1 : q.total_cents < 50) return { error: q.total_cents ? 'The total is too small for a card payment.' : 'Nothing is left to pay. Finish the sale instead.', code: 400 };
  const { data: sale, error } = await c.from('pos_transactions').insert({
    ...(id ? { id } : {}), tenant_id: tenant.id, payment_method: method, status: 'pending', items: q.items, benefits: q.benefits, membership_id: q.benefits.length ? q.membership?.id || null : null, booking_id: q.booking_id,
    subtotal_cents: q.subtotal_cents, discount_cents: q.discount_cents, deposit_cents: q.deposit_cents, tax_cents: q.tax_cents, tip_cents: q.tip_cents, total_cents: q.total_cents,
    client_id: client?.id || null, client_name: client ? clientName(client) : cl.name || null, client_phone: client?.phone || cl.phone || null, client_email: client?.email || cl.email || null, cashier_user_id: user?.id || null,
  }).select().single();
  if (error || !sale) return { error: 'The sale couldn’t be saved, so nothing was charged. Try again.', code: 500 };
  return { sale };
}

/** Mark a sale paid (once) and do everything that follows. Finds it by id or Stripe id. Safe to call again. */
export async function settleSale(c, { saleId = null, stripeId = null, patch = {} } = {}) {
  const by = isId(saleId) ? ['id', saleId] : stripeId ? ['stripe_id', stripeId] : null;
  if (!by) return null;
  const r = await c.from('pos_transactions').update({ status: 'paid', paid_at: new Date().toISOString(), ...(stripeId ? { stripe_id: stripeId } : {}), ...patch }).eq(by[0], by[1]).in('status', ['pending', 'pending_card', 'pending_link', 'failed', 'canceled']).select().maybeSingle();
  if (r.error) throw new Error('sale not marked paid: ' + r.error.message);
  const sale = r.data || (await c.from('pos_transactions').select('*').eq(by[0], by[1]).maybeSingle()).data;
  if (!sale || sale.status !== 'paid') return sale || null;
  // Visits used: same rows however often this runs.
  const uses = [], count = {};
  if (sale.membership_id) for (const b of sale.benefits || []) if (b.type === 'included') for (let i = 0; i < b.qty; i++) uses.push({ tenant_id: sale.tenant_id, membership_id: sale.membership_id, sale_id: sale.id, service_id: b.service_id, used_at: sale.paid_at || new Date().toISOString(), n: count[b.service_id] = (count[b.service_id] || 0) + 1 });
  if (uses.length) { const u = await c.from('membership_uses').upsert(uses, { onConflict: 'sale_id,service_id,n', ignoreDuplicates: true }); if (u.error) throw new Error('membership visit not counted: ' + u.error.message); }
  if (!r.data) return sale;   // already settled before
  const now = new Date().toISOString();
  try { if (sale.booking_id) await c.from('bookings').update({ status: 'completed', updated_at: now }).eq('tenant_id', sale.tenant_id).eq('id', sale.booking_id).in('status', OPEN); } catch (_) {}
  try {
    if (sale.client_id) {
      const { data: cl } = await c.from('clients').select('id,lifetime_value,last_visit').eq('tenant_id', sale.tenant_id).eq('id', sale.client_id).maybeSingle();
      const visit = (sale.items || []).find((i) => i.kind === 'service');
      if (cl) await c.from('clients').update({ lifetime_value: Math.round((Number(cl.lifetime_value) || 0) * 100 + sale.total_cents + sale.deposit_cents) / 100, ...(visit ? { last_visit: now, last_service: visit.name } : {}), updated_at: now }).eq('tenant_id', sale.tenant_id).eq('id', cl.id);
    }
  } catch (_) {}
  return sale;
}

/** Refunded in full: the visits it used come back to the member. */
export async function unsettleSale(c, stripeId, amount = null) {
  try {
    const { data } = await c.from('pos_transactions').update({ status: 'refunded', refunded_at: new Date().toISOString(), ...(amount != null ? { refunded_amount_cents: amount } : {}) }).eq('stripe_id', stripeId).select().maybeSingle();
    if (data?.id) await c.from('membership_uses').delete().eq('sale_id', data.id);
  } catch (_) {}
}
