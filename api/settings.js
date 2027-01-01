/**
 * GET /api/settings  (Authorization: Bearer <access_token>) → { tenant }
 * POST /api/settings (Authorization: Bearer <access_token>) → { tenant }
 * { name?, owner_name?, location?, hours?, booking_url?, website_url?, knowledge? }
 * Updates the AUTHENTICATED owner's own tenant only — never accepts
 * a tenant id/slug from the client, so there's no way to edit someone
 * else's salon by guessing an id. Returns { tenant } on success.
 */
import { getUserFromToken, bearer } from './lib/auth.js';
import { normalizeBookingUrl } from './lib/booking-link.js';
import { db, updateTenantFields } from './lib/db.js';
import { resolveTenantForUser } from './lib/tenant-access.js';

export default async function handler(req, res){
  res.setHeader('Access-Control-Allow-Origin','*');
  res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers','Content-Type, Authorization');
  if(req.method === 'OPTIONS') return res.status(200).end();

  try{
    const user = await getUserFromToken(bearer(req));
    if(!user) return res.status(401).json({ error:'not authenticated' });

    const c = db();
    if(!c) return res.status(503).json({ error:'database not configured' });
    const tenant = await resolveTenantForUser(user);
    if(!tenant) return res.status(404).json({ error:'no tenant found for this account' });

    // GET — the Settings page loads with this (it used to 405 and render blank).
    if(req.method === 'GET'){
      // Never expose the operator PIN hash back to the browser.
      const { operator_pin_hash, ...safe } = tenant;
      // Connected integrations (providers only — never tokens) so the
      // Integrations tab can show real connect state.
      let integrations = [];
      try{
        const { data: rows } = await c.from('integrations').select('provider,status,updated_at,metadata').eq('tenant_id', tenant.id);
        // Status only (never tokens): Square also says whether a reconnect is needed for full access.
        integrations = (rows || []).map(r => ({ provider:r.provider, status:r.status, updated_at:r.updated_at,
          ...(r.provider === 'square' ? { needs_reconnect: !Array.isArray(r.metadata?.scopes) || (Array.isArray(r.metadata?.missing_scopes) && r.metadata.missing_scopes.length > 0), location_name: r.metadata?.location_name || null } : {}) }));
      }catch{}
      return res.status(200).json({ ok:true, tenant: safe, settings: {}, integrations, lola_salon_ref: await (async () => { try { return (await import('./lib/tenant-resolver.js')).salonRef(safe?.id || tenant?.id) || null; } catch (_) { return null; } })(), lola_agent_id: await (async () => { try { const { resolveAssistant } = await import('./lib/assistant-wiring.js'); return (await resolveAssistant()).id || null; } catch (_) { return process.env.TELNYX_LOLA_BRAIN_ID || process.env.TELNYX_ASSISTANT_ID || null; } })() });
    }

    if(req.method !== 'POST') return res.status(405).json({ error:'POST only' });

    const body = typeof req.body === 'string' ? JSON.parse(req.body||'{}') : (req.body||{});
    // Only forward known-safe fields — updateTenantFields also allow-lists,
    // but being explicit here means a typo'd extra field in the client
    // can't silently slip through as a no-op instead of an error.
    const patch = {};
    // NOTE: voice_id is intentionally NOT in this list — Lola's voice is
    // canonical platform-wide and cannot be changed per tenant.
    const KNOWN = ['name','owner_name','location','hours','booking_url','website_url','gmb_url','knowledge','autopilot_enabled','yelp_review_url','google_review_url','instructions','missed_call_textback','review_requests'];
    for(const k of KNOWN){
      if(body[k] !== undefined) patch[k] = body[k];
    }
    if(patch.booking_url !== undefined){
      const b = normalizeBookingUrl(patch.booking_url);
      if(!b.ok) return res.status(400).json({ ok:false, error:b.error, field:'booking_url' });
      patch.booking_url = (await import('./lib/connectors/boulevard-link.js')).bookingPageFor(b.value);
    }
    // Report any posted fields we could not persist (e.g. the Settings page's
    // voice/capabilities/messaging toggles that have no backend column yet) so
    // the client NEVER tells the owner "Saved" for something that didn't land.
    const ignored = Object.keys(body).filter(k => !KNOWN.includes(k));
    if(Object.keys(patch).length === 0) return res.status(400).json({ ok:false, error:'no fields to update', ignored });

    const updated = await updateTenantFields(tenant.id, patch);
    // A new Boulevard booking link brings its menu, real lengths, prices and team with it.
    if(patch.booking_url && patch.booking_url !== tenant.booking_url){
      try{ const { autoSync } = await import('./lib/menu-sync.js'); const { afterResponse } = await import('./lib/booking-outbox.js');
        afterResponse(autoSync(c, tenant.id)); }catch(_){}
    }
    return res.status(200).json({ ok:true, saved:Object.keys(patch), ignored, tenant: updated });
  }catch(e){
    return res.status(500).json({ error:String(e&&e.message||e) });
  }
}
