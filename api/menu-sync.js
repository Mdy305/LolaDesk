/**
 * /api/menu-sync — bring services, real lengths, prices and stylists in from the salon's booking link.
 *   GET   → what would change (writes nothing)
 *   POST  { retire?: true } → do it; retire also hides services the booking system doesn't have
 * Owner-authenticated; always the owner's own salon and its own saved link.
 */
import { getUserFromToken, bearer } from './lib/auth.js';
import { resolveTenantForUser } from './lib/tenant-access.js';
import { db } from './lib/db.js';
import { syncFromLink } from './lib/menu-sync.js';

const SAY = { link_not_supported: 'Save your Boulevard booking link first (it starts with https://www.joinblvd.com/b/…).', already_running: 'Lola is syncing your menu right now. Look again in a minute.', many_locations: 'This link covers several locations. Connect Boulevard below and pick one.', not_found: 'Boulevard doesn’t know that booking link. Check it and try again.' };

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ ok: false, error: 'GET or POST' });
  const user = await getUserFromToken(bearer(req)).catch(() => null);
  if (!user) return res.status(401).json({ ok: false, error: 'not signed in' });
  const tenant = await resolveTenantForUser(user).catch(() => null);
  const c = db();
  if (!tenant?.id || !c) return res.status(404).json({ ok: false, error: 'no salon for this account' });
  let b = {}; try { b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {}; } catch { /* no options */ }
  const r = await syncFromLink(c, tenant, req.method === 'GET' ? { dryRun: true, retire: 'all' } : { retire: b.retire === true ? 'all' : false });
  if (!r.ok) return res.status(SAY[r.error] ? 400 : 502).json({ ok: false, code: r.error, error: SAY[r.error] || 'Boulevard’s booking page couldn’t be read just now. Nothing was changed.' });
  return res.json(r);
}
