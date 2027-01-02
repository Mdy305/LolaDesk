// POST /api/pos/charge — take a card payment at checkout. The money always goes to the salon's own account.
// Body: { sale_id, payment_method: 'card' | 'saved' | 'link', reader_id?, client, booking_id?, items, tip_cents, tax_rate, total_cents, delivery? }
//   card   → the paired Stripe reader    saved → the client's card on file    link → a pay page sent by text
// The server works the total out again (membership, deposit) and refuses if it isn't what the screen showed.
import { posAuth } from '../lib/pos-auth.js';
import { openSale, settleSale } from '../lib/register.js';
import { connectedDestination, createPaymentLink } from '../lib/stripe.js';

export default async function handler(req, res) {
  const a = await posAuth(req, res, 'POST'); if (!a) return;
  const { c, tenant, user, body } = a;
  try {
    const method = String(body.payment_method || 'card').toLowerCase() === 'tap' ? 'card' : String(body.payment_method || 'card').toLowerCase();
    if (!['card', 'saved', 'link'].includes(method)) return res.status(400).json({ ok: false, error: 'Choose how the client is paying.' });
    if (!process.env.STRIPE_SECRET_KEY || !(await connectedDestination(tenant.id))) return res.status(400).json({ ok: false, error: 'Turn on payments first (Growth → Payments), so card money goes to your bank.', code: 'not_connected' });
    if (method === 'card' && !body.reader_id) return res.status(400).json({ ok: false, error: 'Pair a card reader first, or send a payment link.' });
    const phone = String(body.delivery?.phone || '').trim();
    if (method === 'link' && !phone) return res.status(400).json({ ok: false, error: 'Add the client’s mobile number to text the link.' });

    const o = await openSale(c, tenant, user, body, method);
    if (o.error) return res.status(o.code).json({ ok: false, error: o.error, quote: o.quote });
    const sale = o.sale, out = (x = {}) => res.json({ ok: true, data: { id: sale.id, stripe_id: sale.stripe_id, url: sale.payment_link_url, method, total_cents: sale.total_cents, reader_id: body.reader_id || null, ...x } });
    if (sale.status === 'paid') return out({ status: 'paid' });
    const save = (patch) => c.from('pos_transactions').update(patch).eq('id', sale.id);
    const description = sale.items.slice(0, 3).map((i) => i.name).join(', ') + (sale.items.length > 3 ? ` +${sale.items.length - 3}` : '');
    const md = { sale_id: sale.id, payment_method: method, client_id: sale.client_id || '', client_name: (sale.client_name || 'Walk-in').slice(0, 128), booking_id: sale.booking_id || '', tip_cents: String(sale.tip_cents) };

    if (method === 'card') {
      if (o.replay && sale.stripe_id) return out({ status: sale.status });
      const { startReaderSale } = await import('../lib/terminal.js');
      const r = await startReaderSale(tenant, { readerId: body.reader_id, amountCents: sale.total_cents, description, metadata: md });
      if (!r.ok) { await save({ status: 'failed' }); return res.status(400).json({ ok: false, error: r.say, retry: true }); }
      sale.stripe_id = r.payment_intent;
      await save({ stripe_id: r.payment_intent, status: 'pending_card' });
      return out({ status: 'pending_card' });
    }
    if (method === 'saved') {
      const { chargeSavedCard } = await import('../lib/card-on-file.js');
      const r = await chargeSavedCard({ tenantId: tenant.id, clientId: sale.client_id, amountCents: sale.total_cents, description, metadata: { ...md, pos_sale: 'true' }, idempotencyKey: 'pos_' + sale.id }, c);
      if (r.ok) { await settleSale(c, { saleId: sale.id, stripeId: r.id, patch: { card_last4: r.last4 || null } }); return out({ status: 'paid', stripe_id: r.id, last4: r.last4 }); }
      // Not sure it went through: keep the sale open. Trying again uses the same key, so it can't charge twice.
      if (r.uncertain) return res.status(202).json({ ok: false, uncertain: true, error: 'The bank hasn’t answered yet. Tap “Try again” to check: the client can’t be charged twice.' });
      await save({ status: 'failed' });
      return res.status(402).json({ ok: false, retry: true, error: r.reason === 'no_card' ? 'This client has no saved card.' : 'The bank declined the saved card. Use another way to pay.' });
    }
    if (!sale.payment_link_url) {
      const link = await createPaymentLink({ amountCents: sale.total_cents, description: description || 'Salon visit', tenantId: tenant.id, metadata: { ...md, kind: 'pos_link', pos_sale: 'true' }, successUrl: `${String(process.env.APP_URL || 'https://www.loladesk.com').replace(/\/+$/, '')}/paid?sale=1&salon=${encodeURIComponent(tenant.name || '')}` });
      Object.assign(sale, { payment_link_url: link.url, stripe_id: link.id });
      const w = await save({ stripe_id: link.id, payment_link_url: link.url, status: 'pending_link' });
      if (w.error) return res.status(500).json({ ok: false, error: 'The link couldn’t be saved, so it wasn’t sent. Try again.' });
    }
    const { sendSms } = await import('../lib/sms.js');
    const sent = await sendSms({ tenant, to: phone, text: `${tenant.name || 'Your salon'}: your total is $${(sale.total_cents / 100).toFixed(2)}. Pay securely here: ${sale.payment_link_url}` }).catch(() => null);
    const texted = !!sent && !sent.skipped && !sent.failed;
    return out({ status: 'pending_link', texted });
  } catch (e) {
    console.error('[pos/charge]', String(e?.message || e).slice(0, 200));
    return res.status(500).json({ ok: false, error: 'Something went wrong. Check Payments before charging again.' });
  }
}
