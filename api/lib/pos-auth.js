// Who is at the register: a signed-in member of the salon. Answers the request itself (and returns null) when not.
import { bearer, getUserFromToken } from './auth.js';
import { resolveTenantAccessForUser } from './tenant-access.js';
import { db } from './db.js';
export async function posAuth(req, res, method) {
  res.setHeader('Cache-Control', 'no-store');
  if (method && req.method !== method) { res.status(405).json({ ok: false, error: 'method_not_allowed' }); return null; }
  const user = await getUserFromToken(bearer(req));
  if (!user) { res.status(401).json({ ok: false, error: 'not_authenticated' }); return null; }
  const access = await resolveTenantAccessForUser(user), tenant = access?.tenant;
  if (!tenant?.id) { res.status(404).json({ ok: false, error: 'no_tenant' }); return null; }
  const c = db(); if (!c) { res.status(503).json({ ok: false, error: 'database_not_configured' }); return null; }
  let body = req.body || {}; if (typeof body === 'string') { try { body = JSON.parse(body || '{}'); } catch { body = {}; } }
  return { c, tenant, user, body, staff: /staff|stylist|front/.test(access.role) };
}
