/** GET /api/connection-proof — can Lola actually SEE each connected booking platform right now? */
import { healthTenant, healthSend } from './lib/health-gate.js';
import { db } from './lib/db.js';
import { proveConnection } from './lib/connector-contract.js';

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'GET only' });
  const { tenant, error } = await healthTenant(req);
  if (error) return healthSend(res, { ok: false, error: error.message, __status: error.__status }, { cors: false });
  const c = db();
  if (!c) return healthSend(res, { __status: 503, ok: false, error: 'Database not configured' }, { cors: false });
  const { data, error: e } = await c.from('integrations').select('*').eq('tenant_id', tenant.id).eq('status', 'connected');
  if (e) return healthSend(res, { __status: 500, ok: false, error: e.message }, { cors: false });
  const booking = (data || []).filter((i) => i.provider !== 'whatsapp');
  const platforms = await Promise.all(booking.map((i) => proveConnection(i)));
  return healthSend(res, { ok: true, tenant: tenant.slug, seeing: platforms.filter((p) => p.state === 'seeing').length, blind: platforms.filter((p) => p.state === 'blind').length, platforms, checked_at: new Date().toISOString() }, { cors: false });
}
