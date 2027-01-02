// POST /api/pos/cash — a sale with no card: cash, or nothing left to pay (covered by a membership or deposit).
// Body: same as /api/pos/charge, payment_method 'cash' | 'covered', plus given_cents for cash.
import { posAuth } from '../lib/pos-auth.js';
import { openSale, settleSale } from '../lib/register.js';

export default async function handler(req, res) {
  const a = await posAuth(req, res, 'POST'); if (!a) return;
  const { c, tenant, user, body } = a;
  try {
    const method = body.payment_method === 'covered' ? 'covered' : 'cash';
    const total = Math.round(Number(body.total_cents) || 0), given = Math.round(Number(body.given_cents) || 0) || total;
    if (method === 'cash' && given < total) return res.status(400).json({ ok: false, error: `That’s $${((total - given) / 100).toFixed(2)} short.` });
    const o = await openSale(c, tenant, user, body, method);
    if (o.error) return res.status(o.code).json({ ok: false, error: o.error, quote: o.quote });
    const sale = await settleSale(c, { saleId: o.sale.id, patch: method === 'cash' ? { cash_given_cents: given, cash_change_cents: given - total } : {} });
    return res.json({ ok: true, data: sale });
  } catch (e) {
    console.error('[pos/cash]', String(e?.message || e).slice(0, 200));
    return res.status(500).json({ ok: false, error: 'The sale couldn’t be saved. Try again.' });
  }
}
