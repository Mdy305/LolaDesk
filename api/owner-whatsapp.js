/**
 * /api/owner-whatsapp — may LolaDesk message this salon's owner on WhatsApp?
 *   GET                          → { ok, phone, on, decided, stopped, line }
 *   POST { on: bool, phone?: '…' } → saves the owner's choice (and their cell, when given)
 * Signed-in owners and admins only: the owner's cell also unlocks Lola's owner mode.
 * The choice belongs to one number: a new cell needs a new yes (lib/platform-whatsapp.js).
 */
import { bearer, getUserFromToken } from './lib/auth.js';
import { db } from './lib/db.js';
import { ensureMigrations } from './lib/migrate.js';
import { normalizeE164 } from './lib/telnyx-client.js';
import { resolveTenantAccessForUser } from './lib/tenant-access.js';
import { careOptedOut } from './lib/customer-care.js';
import { ownerWhatsApp, saveOwnerWhatsApp, platformWhatsApp } from './lib/platform-whatsapp.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ ok: false, error: 'GET/POST only' });
  const user = await getUserFromToken(bearer(req)).catch(() => null);
  if (!user) return res.status(401).json({ ok: false, error: 'Not signed in' });
  const c = db();
  if (!c) return res.status(503).json({ ok: false, error: 'Database not configured' });
  const access = await resolveTenantAccessForUser(user).catch(() => null);
  if (!access?.tenant) return res.status(404).json({ ok: false, error: 'No salon on this account yet.' });
  if (!['owner', 'admin'].includes(access.role)) return res.status(403).json({ ok: false, error: 'Only the salon’s owner can change this.' });
  const t = access.tenant;
  let phone = normalizeE164(t.operator_phone || '') || null;

  if (req.method === 'POST') {
    let b = {};
    try { b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}); } catch (_) {}
    if (typeof b.on !== 'boolean') return res.status(400).json({ ok: false, error: 'Choose on or off.' });
    if (b.phone) {
      const d = String(b.phone).replace(/\D/g, '');
      const next = d.length >= 10 && d.length <= 15 ? normalizeE164(String(b.phone)) : null;
      if (!next) return res.status(400).json({ ok: false, error: 'That doesn’t look like a full cell number.' });
      if (next !== phone) {
        const { error } = await c.from('tenants').update({ operator_phone: next }).eq('id', t.id);
        if (error) return res.status(500).json({ ok: false, error: 'Couldn’t save your number. Try again.' });
        phone = next;
      }
    }
    if (b.on && !phone) return res.status(400).json({ ok: false, error: 'Add your cell number first.' });
    try { await ensureMigrations(); } catch (_) {}
    if (!(await saveOwnerWhatsApp(c, t.id, { on: b.on, phone }))) return res.status(500).json({ ok: false, error: 'Couldn’t save. Try again.' });
  }
  const [pref, line, stopped] = await Promise.all([ownerWhatsApp(c, t.id), platformWhatsApp(c), phone ? careOptedOut(c, phone) : false]);
  const same = !!pref && (!pref.on || (pref.all && pref.phone === phone));
  return res.status(200).json({ ok: true, phone, on: same && pref.on === true, decided: same, stopped: !!stopped, line: line?.number || null });
}
