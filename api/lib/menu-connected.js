/**
 * api/lib/menu-connected.js — the salon's real menu from a live booking connection.
 * ════════════════════════════════════════════════════════════════
 * When a salon has connected Square or Boulevard, that system's own menu is the
 * source of truth (it is what clients can actually book). Read-only, time-boxed,
 * and never throws: any failure just means onboarding uses the website instead.
 */
import { getTenantIntegrations } from './db.js';
import { readMenu as squareMenu } from './connectors/square.js';
import { readMenu as boulevardMenu, credsFromIntegration } from './connectors/boulevard-client.js';

const DEADLINE_MS = 12000;

export async function readConnectedMenu(tenantId) {
  if (!tenantId) return null;
  const work = (async () => {
    const rows = await getTenantIntegrations(tenantId);
    const sq = rows.find((r) => r.provider === 'square' && r.access_token);
    if (sq) { const m = await squareMenu(sq); return { ok: true, system: 'Square', ...m }; }
    const bl = rows.find((r) => r.provider === 'boulevard_client');
    const creds = bl ? credsFromIntegration(bl) : null;
    if (creds) { const m = await boulevardMenu(creds); return { ok: true, system: 'Boulevard', ...m }; }
    return null;
  })();
  const timer = new Promise((z) => setTimeout(() => z({ ok: false, error: 'timeout' }), DEADLINE_MS));
  try {
    return await Promise.race([work, timer]);
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 160) };
  }
}
