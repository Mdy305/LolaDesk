// POST /api/pos/quote — what this client owes right now (membership, deposit), their saved card, and the appointment
// a checkout started from. Body: { items, client_id?, booking_id?, tip_cents, tax_rate }
import { posAuth } from '../lib/pos-auth.js';
import { quoteSale, bookingFor } from '../lib/register.js';
import { savedCard } from '../lib/card-on-file.js';
import { ensureCheckoutSchema } from '../lib/migrate.js';

export default async function handler(req, res) {
  const a = await posAuth(req, res, 'POST'); if (!a) return;
  const { c, tenant, body } = a;
  try {
    await ensureCheckoutSchema();
    const [quote, card, booking] = await Promise.all([
      quoteSale(c, tenant.id, body),
      body.client_id ? savedCard(tenant.id, body.client_id, c) : null,
      body.booking_id ? bookingFor(c, tenant.id, body.booking_id) : null,
    ]);
    return res.json({ ok: true, quote, booking, card: card ? { brand: card.brand, last4: card.last4 } : null });
  } catch (e) {
    console.error('[pos/quote]', String(e?.message || e).slice(0, 200));
    return res.status(500).json({ ok: false, error: 'The total couldn’t be checked. Try again.' });
  }
}
