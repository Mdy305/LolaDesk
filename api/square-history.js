// GET /api/square-history — how much of the salon's Square history Lola has: clients, sales, how far back.
import { posAuth } from './lib/pos-auth.js';
export default async function handler(req, res) {
  const a = await posAuth(req, res, 'GET'); if (!a) return;
  const { c, tenant } = a, T = tenant.id, none = () => ({ data: null, count: 0 });
  const { data: i } = await c.from('integrations').select('status,metadata').eq('tenant_id', T).eq('provider', 'square').maybeSingle().then((x) => x, none);
  if (!i || i.status !== 'connected') return res.json({ ok: true, connected: false, status: i?.status || 'not_connected', owner: !a.staff });
  const [s, h, cl, sales] = await Promise.all([
    c.from('platform_settings').select('value').eq('key', 'square_sales:' + T).maybeSingle().then((x) => x, none),
    c.from('platform_settings').select('value').eq('key', 'square_history:' + T).maybeSingle().then((x) => x, none),
    c.from('clients').select('id', { count: 'exact', head: true }).eq('tenant_id', T).not('preferences->>square_id', 'is', null).then((x) => x, none),
    c.from('salon_sales').select('id', { count: 'exact', head: true }).eq('tenant_id', T).eq('provider', 'square').then((x) => x, none),
  ]);
  const scopes = i.metadata?.scopes, hv = h.data?.value;
  return res.json({ ok: true, connected: true, owner: !a.staff, needs_reconnect: Array.isArray(scopes) && !scopes.includes('PAYMENTS_READ'),
    clients: cl.count || 0, sales: sales.count || 0, done: !!hv?.done, back_to: hv?.lo ? new Date(hv.lo).toISOString().slice(0, 10) : null, updated_at: s.data?.value?.updated_at || null });
}
