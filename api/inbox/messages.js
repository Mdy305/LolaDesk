// GET /api/inbox/messages?thread_id=…   (or ?client_id=… for that client's recent messages across channels)
// Loads the messages of a conversation and marks it read. Straight from `conversations` + `messages`.
import { cors } from '../lib/cors.js';
import { bearer, getUserFromToken } from '../lib/auth.js';
import { resolveTenantForUser } from '../lib/tenant-access.js';
import { db } from '../lib/db.js';

const shape = (m) => ({ id: m.id, conversation_id: m.conversation_id, direction: m.role === 'user' ? 'in' : 'out', text: m.content, created_at: m.created_at });

export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  try {
    const user = await getUserFromToken(bearer(req));
    if (!user) return res.status(401).json({ ok: false, error: 'not_authenticated' });
    const tenant = await resolveTenantForUser(user);
    if (!tenant?.id) return res.status(404).json({ ok: false, error: 'no_tenant' });

    const thread_id = String(req.query?.thread_id || '');
    const client_id = String(req.query?.client_id || '');
    if (!thread_id && !client_id) return res.status(400).json({ ok: false, error: 'missing_thread_id' });
    const c = db();

    if (thread_id) {
      // The salon must own the conversation.
      const { data: conv } = await c.from('conversations').select('id, human_takeover_at, client_id').eq('id', thread_id).eq('tenant_id', tenant.id).maybeSingle();
      if (!conv) return res.status(404).json({ ok: false, error: 'thread_not_found' });
      const { data: messages, error } = await c.from('messages').select('id, conversation_id, role, content, created_at')
        .eq('conversation_id', thread_id).eq('tenant_id', tenant.id).order('created_at', { ascending: true }).limit(500);
      if (error) throw error;
      await c.from('conversations').update({ unread: false }).eq('id', thread_id).eq('tenant_id', tenant.id);
      return res.json({ ok: true, thread: { id: conv.id, autopilot: !conv.human_takeover_at }, messages: (messages || []).map(shape) });
    }

    // A client's recent messages across all their conversations (the client page).
    const { data: convs } = await c.from('conversations').select('id').eq('tenant_id', tenant.id).eq('client_id', client_id).limit(50);
    const ids = (convs || []).map(v => v.id);
    if (!ids.length) return res.json({ ok: true, messages: [] });
    const { data: messages, error } = await c.from('messages').select('id, conversation_id, role, content, created_at')
      .eq('tenant_id', tenant.id).in('conversation_id', ids).order('created_at', { ascending: false }).limit(200);
    if (error) throw error;
    return res.json({ ok: true, messages: (messages || []).map(shape).reverse() });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
}
