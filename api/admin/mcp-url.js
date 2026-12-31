/**
 * /api/admin/mcp-url — the operator's connection URL for Lola's MCP server (paste it into Telnyx → Tools → MCP Servers → HTTP).
 * Hard-gated like /api/admin (ADMIN_EMAILS). The URL carries the tool signing key, so it is only ever shown to the operator.
 */
import { bearer, getUserFromToken, isAdminEmail } from '../lib/auth.js';
import { toolKey } from '../lib/tool-key.js';
import { appUrl } from '../lib/telnyx-client.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'GET only' });
  const user = await getUserFromToken(bearer(req));
  if (!user) return res.status(401).json({ ok: false, error: 'Not signed in' });
  if (!isAdminEmail(user.email)) return res.status(403).json({ ok: false, error: 'Not authorized' });
  const k = toolKey();
  if (!k) return res.status(503).json({ ok: false, error: 'No signing secret configured' });
  return res.status(200).json({ ok: true, type: 'HTTP', url: `${appUrl()}/api/mcp?k=${k}&to={{telnyx_agent_target}}&from={{telnyx_end_user_target}}` });
}
