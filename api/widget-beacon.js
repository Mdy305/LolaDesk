// POST /api/widget-beacon { tenant, kind, snippet, source }
// Fire-and-forget telemetry from the onboarding flow (embed copy, previews, etc.)
// and the booking widget's load ping. The widget sends navigator.sendBeacon()
// with URL params (?tenant=&kind=&origin=&host=) and an empty body, so fields
// are read from the JSON body first, then the query string.
// No auth — this is a metric ping, not user data.
import { cors, jsonBody } from './lib/cors.js';
import { db } from './lib/db.js';

const str = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));

export function beaconFields(req) {
  const b = jsonBody(req) || {};
  const q = req.query || {};
  let url = {};
  try { const u = new URL(req.url || '', 'http://x'); url = Object.fromEntries(u.searchParams.entries()); } catch (_) {}
  const get = (k) => (b[k] != null && b[k] !== '' ? b[k] : (q[k] != null && q[k] !== '' ? q[k] : url[k]));
  return {
    tenant: str(get('tenant'), 120),
    kind: str(get('kind'), 60) || 'unknown',
    snippet: str(get('snippet'), 500),
    // The widget reports where it was loaded (origin/host); onboarding sends `source`.
    source: str(get('source') || get('host') || get('origin'), 300),
  };
}

// Kinds that feed the dashboard (usage_events): the widget booted on a page, or the owner copied the embed code.
const USAGE_KINDS = new Set(['widget_load', 'embed_copied']);

export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== 'POST' && req.method !== 'GET') return res.status(204).end();
  try {
    const f = beaconFields(req);
    const c = db();
    if (!c) return res.status(200).json({ ok: true });
    const ip = req.headers?.['x-forwarded-for']?.split(',')[0]?.trim() || null;

    // Raw telemetry for every kind (onboarding previews, etc.) — never blocks the response.
    try {
      await Promise.resolve(c.from('telemetry_events').insert({
        tenant_slug: f.tenant, kind: f.kind, snippet: f.snippet, source: f.source,
        ip, user_agent: req.headers?.['user-agent'] || null, created_at: new Date().toISOString()
      })).catch(() => {});
    } catch (_) {}

    // The dashboard's "is the widget installed on the salon's site?" reads usage_events (api/embed-status.js,
    // api/admin/embed.js). Only a REAL salon is recorded — an unknown slug is silent, never the demo tenant.
    if (USAGE_KINDS.has(f.kind) && f.tenant) {
      const { data: t } = await c.from('tenants').select('id').eq('slug', f.tenant).maybeSingle();
      if (t?.id) {
        if (f.kind === 'widget_load') {
          // One row per salon per UTC day: a busy website must not flood the table.
          const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
          const { data: seen } = await c.from('usage_events').select('id').eq('tenant_id', t.id).eq('kind', 'widget_load').gte('created_at', dayStart.toISOString()).limit(1);
          if (seen && seen.length) return res.status(200).json({ ok: true, deduped: true });
        }
        const q = req.query || {};
        await c.from('usage_events').insert({
          tenant_id: t.id, kind: f.kind, units: 1,
          metadata: { origin: str(q.origin, 300) || f.source, host: str(q.host, 200), snippet: f.snippet, source: f.source === 'settings' || f.kind === 'embed_copied' ? (f.source || 'settings') : f.source },
          created_at: new Date().toISOString()
        });
      }
    }
    return res.status(200).json({ ok: true });
  } catch {
    return res.status(200).json({ ok: true });
  }
}
