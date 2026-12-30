// POST /api/inbox-autopilot — flip Lola's autopilot on/off for a single thread.
// Called by inbox.html when the owner taps the Lola/Manual switch on a thread.
// { conversation_id, autopilot: true|false }  → Manual = Lola stays quiet on that client's thread.
// (State is kept on `conversations.human_takeover_*` — see lib/manual-mode.js.)
import { cors, jsonBody } from './lib/cors.js';
import { bearer, getUserFromToken } from './lib/auth.js';
import { resolveTenantForUser } from './lib/tenant-access.js';
import { db } from './lib/db.js';
import { setManual } from './lib/manual-mode.js';

export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  try {
    const user = await getUserFromToken(bearer(req));
    if (!user) return res.status(401).json({ ok: false, error: 'not_authenticated' });
    const tenant = await resolveTenantForUser(user);
    if (!tenant?.id) return res.status(404).json({ ok: false, error: 'no_tenant' });

    const { conversation_id, autopilot } = jsonBody(req);
    if (!conversation_id) return res.status(400).json({ ok: false, error: 'missing_conversation_id' });
    // A brand-new thread that has no conversation row yet ("new-…") has nothing to switch.
    if (/^new-/.test(String(conversation_id))) return res.json({ ok: true, autopilot: !!autopilot, pending: true });

    const r = await setManual(db(), tenant.id, String(conversation_id), !autopilot);
    if (!r.ok) return res.status(r.error === 'conversation_not_found' ? 404 : 500).json(r);
    return res.json({ ok: true, autopilot: !!autopilot, conversation_id: r.conversation_id });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
}
