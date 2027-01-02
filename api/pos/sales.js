// GET /api/pos/sales?since=<ISO> — end of day: what the register took, by way of payment, with each sale.
import { posAuth } from '../lib/pos-auth.js';
import { ensureCheckoutSchema } from '../lib/migrate.js';

export default async function handler(req, res) {
  const a = await posAuth(req, res, 'GET'); if (!a) return;
  const t = Date.parse(req.query?.since || ''), now = Date.now();
  const since = new Date(Number.isFinite(t) ? Math.max(t, now - 40 * 864e5) : now - 864e5).toISOString();
  await ensureCheckoutSchema();
  const { data, error } = await a.c.from('pos_transactions').select('id,payment_method,status,total_cents,tip_cents,tax_cents,discount_cents,client_name,items,paid_at,created_at').eq('tenant_id', a.tenant.id).in('status', ['paid', 'pending_link']).gte('created_at', since).order('created_at', { ascending: false }).limit(1000);
  if (error) return res.status(500).json({ ok: false, error: 'Today’s sales couldn’t be read. Try again.' });
  const paid = (data || []).filter((s) => s.status === 'paid'), by = {};
  for (const s of paid) { const b = (by[s.payment_method] ||= { count: 0, cents: 0 }); b.count++; b.cents += s.total_cents; }
  const sum = (k) => paid.reduce((n, s) => n + (s[k] || 0), 0);
  return res.json({ ok: true, totals: { count: paid.length, total_cents: sum('total_cents'), tip_cents: sum('tip_cents'), tax_cents: sum('tax_cents'), discount_cents: sum('discount_cents'), by },
    waiting: (data || []).filter((s) => s.status === 'pending_link').length,
    sales: paid.slice(0, 200).map((s) => ({ id: s.id, method: s.payment_method, total_cents: s.total_cents, client: s.client_name, what: (s.items || []).map((i) => i.name).slice(0, 3).join(', '), at: s.paid_at })) });
}
