/**
 * api/lib/channel-choice.js — which channel should a proactive message use for THIS client?
 * ═══════════════════════════════════════════════════════════════════════════════════════
 * Lola replies where a client wrote. For a message she starts herself, the safe options are SMS and WhatsApp:
 *   · WhatsApp  — only when ALL are true: the client opted in (clients.whatsapp_enabled), the salon's WhatsApp is
 *                 live, and the client wrote on WhatsApp in the last 24h (the window where free text is allowed).
 *   · SMS       — everything else. (Instagram, Messenger and web chat can't be started by a business outside
 *                 their own windows, so they never get proactive messages.)
 * Pure decision + one lookup. Never throws; any doubt → SMS.
 */
import { e164 } from './db.js';

export function pickChannel({ optedIn = false, waLive = false, windowOpen = false } = {}) {
  if (optedIn && waLive && windowOpen) return { channel: 'whatsapp', reason: 'client_active_on_whatsapp' };
  if (!optedIn) return { channel: 'sms', reason: 'not_opted_in_to_whatsapp' };
  if (!waLive) return { channel: 'sms', reason: 'salon_whatsapp_not_live' };
  return { channel: 'sms', reason: 'whatsapp_window_closed' };
}

export async function bestChannel(c, { tenantId, to, now = Date.now() } = {}) {
  try {
    if (!c || !tenantId || !to) return { channel: 'sms', reason: 'missing_context' };
    const { data: cl } = await c.from('clients').select('id,whatsapp_enabled').eq('tenant_id', tenantId).eq('phone', e164(to)).maybeSingle();
    if (!cl?.id) return { channel: 'sms', reason: 'unknown_client' };
    const wa = await import('./whatsapp-setup.js');
    const optedIn = cl.whatsapp_enabled === true;
    const waLive = optedIn ? await wa.tenantWhatsAppReady(c, tenantId) : false;
    const windowOpen = optedIn && waLive ? await wa.whatsappWindowOpen(c, tenantId, cl.id, now) : false;
    return pickChannel({ optedIn, waLive, windowOpen });
  } catch (_) { return { channel: 'sms', reason: 'error' }; }
}
