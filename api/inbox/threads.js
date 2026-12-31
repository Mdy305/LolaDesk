// GET /api/inbox/threads?filter=all|unread|autopilot|manual&client_id=…
// A salon's conversations (every channel Lola answers), newest first — straight from `conversations`.
// "autopilot" = Lola is answering; "manual" = the owner took over (human_takeover_at set).
import { cors } from '../lib/cors.js';
import { bearer, getUserFromToken } from '../lib/auth.js';
import { resolveTenantForUser } from '../lib/tenant-access.js';
import { db } from '../lib/db.js';

export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  try {
    const user = await getUserFromToken(bearer(req));
    if (!user) return res.status(401).json({ ok: false, error: 'not_authenticated' });
    const tenant = await resolveTenantForUser(user);
    if (!tenant?.id) return res.status(404).json({ ok: false, error: 'no_tenant' });

    const filter = String(req.query?.filter || 'all');
    const limit = Math.min(500, Number(req.query?.limit) || 100);
    const clientId = String(req.query?.client_id || '');

    const c = db();
    let query = c.from('conversations')
      .select('id, client_id, channel, unread, human_takeover_at, last_message, started_at')
      .eq('tenant_id', tenant.id)
      .order('started_at', { ascending: false, nullsFirst: false })
      .limit(limit);
    if (clientId) query = query.eq('client_id', clientId);
    if (filter === 'unread') query = query.eq('unread', true);

    const { data, error } = await query;
    if (error) throw error;
    let rows = data || [];
    if (filter === 'autopilot') rows = rows.filter(t => !t.human_takeover_at);
    else if (filter === 'manual') rows = rows.filter(t => !!t.human_takeover_at);

    // Client names in one follow-up query, not per row.
    const ids = [...new Set(rows.map(t => t.client_id).filter(Boolean))];
    let clientMap = {};
    if (ids.length) {
      const { data: clients } = await c.from('clients').select('id, first_name, last_name, name, phone').eq('tenant_id', tenant.id).in('id', ids);
      clientMap = Object.fromEntries((clients || []).map(cl => [cl.id, {
        name: (cl.first_name || cl.last_name) ? [cl.first_name, cl.last_name].filter(Boolean).join(' ') : cl.name,
        phone: cl.phone || null
      }]));
    }

    return res.json({ ok: true, threads: rows.map(t => ({
      id: t.id,
      client_id: t.client_id,
      client_name: clientMap[t.client_id]?.name || null,
      client_phone: clientMap[t.client_id]?.phone || null,
      channel: t.channel,
      unread: !!t.unread,
      autopilot: !t.human_takeover_at,
      preview: t.last_message || null,
      when: t.started_at
    })) });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
}
