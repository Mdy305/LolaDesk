/**
 * GET /api/three-lights — the whole product in three questions, each answered green / amber / red:
 *   Answering   does Lola pick up calls, texts and web chat?
 *   Seeing      can Lola read the real calendar?
 *   Telling you does the owner hear about every client?
 * Plain words only: each light carries one sentence and (when it isn't green) one next step.
 */
import { healthTenant, healthSend } from './lib/health-gate.js';
import { db } from './lib/db.js';
import { proveConnection } from './lib/connector-contract.js';

const light = (state, line, fix = null) => ({ state, line, fix });

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'GET only' });
  const { tenant, error } = await healthTenant(req);
  if (error) return healthSend(res, { ok: false, error: error.message, __status: error.__status }, { cors: false });
  const c = db();
  const now = Date.now();

  // ANSWERING — a number + the phone provider; texts additionally need carrier registration.
  let answering;
  if (!tenant.phone_number || !process.env.TELNYX_API_KEY) {
    answering = light('red', 'Lola has no phone number yet, so she can’t answer calls or texts.', 'Get your Lola number');
  } else {
    let registered = false;
    try {
      const { data } = await c.from('sms_10dlc_registrations').select('*').eq('tenant_id', tenant.id).limit(1);
      const r0 = data && data[0];
      registered = !!(r0 && /approved|active|registered|verified/i.test(String(r0.registration_status || '')) && !/fail|reject|pending/i.test(String(r0.campaign_status || '')));
    } catch { /* table missing = not registered */ }
    answering = registered
      ? light('green', `Lola answers calls, texts and chat on ${tenant.phone_number}.`)
      : light('amber', `Lola answers calls and chat on ${tenant.phone_number}. Texts can’t be delivered until your number is registered with the carriers.`, 'Register for texting');
  }

  // SEEING — a live read of every connected booking system.
  let seeing;
  try {
    const { data } = await c.from('integrations').select('*').eq('tenant_id', tenant.id).eq('status', 'connected');
    const sys = (data || []).filter((i) => i.provider !== 'whatsapp');
    let mailSeen = 0;
    if (!sys.length) { try { const r = await c.from('usage_events').select('id', { count: 'exact', head: true }).eq('tenant_id', tenant.id).eq('kind', 'email_sync_applied').gte('created_at', new Date(now - 14 * 864e5).toISOString()); mailSeen = r.count || 0; } catch { /* none */ } }
    if (!sys.length && mailSeen) seeing = light('green', 'Lola is reading your booking emails, so she knows what’s booked. She can’t change those bookings.');
    else if (!sys.length) seeing = light('amber', 'No booking system is connected. Lola uses LolaDesk’s own calendar.', 'Connect your booking system');
    else {
      const proofs = await Promise.all(sys.map((i) => proveConnection(i)));
      const blind = proofs.filter((p) => p.state !== 'seeing');
      seeing = blind.length
        ? light('red', `Lola can’t see your ${blind[0].provider.replace(/_/g, ' ')} calendar. ${blind[0].reason || ''}`.trim(), 'Fix the connection')
        : light('green', `Lola can see your ${proofs.map((p) => p.provider.replace(/_/g, ' ')).join(' and ')} calendar.`);
    }
  } catch (e) { seeing = light('red', 'Couldn’t check your booking system just now.', 'Try again'); }

  // TELLING YOU — an alert phone, an email sender, and no recent failures.
  let telling;
  let failed = 0;
  try {
    const since = new Date(now - 7 * 864e5).toISOString();
    const r = await c.from('usage_events').select('id', { count: 'exact', head: true }).eq('tenant_id', tenant.id).in('kind', ['owner_forward_failed']).gte('created_at', since);
    failed = r.count || 0;
  } catch { /* none */ }
  const phone = tenant.operator_phone;
  const email = !!(process.env.TELNYX_API_KEY && process.env.TELNYX_EMAIL_FROM) || !!process.env.SENDGRID_API_KEY;
  if (!phone && !tenant.owner_email) telling = light('red', 'Lola has nowhere to send your messages.', 'Add your phone number');
  else if (failed) telling = light('red', `${failed} client message${failed > 1 ? 's' : ''} didn’t reach you this week.`, 'See what failed');
  else if (!phone) telling = light('amber', 'Add your cell number so Lola can text you each new client.', 'Add your phone number');
  else if (!email) telling = light('amber', 'You’ll get texts, but email copies are off.', 'Turn on email');
  else telling = light('green', 'You hear about every client by text and email.');

  const lights = { answering, seeing, telling };
  const reds = Object.values(lights).filter((l) => l.state === 'red').length;
  const ambers = Object.values(lights).filter((l) => l.state === 'amber').length;
  return healthSend(res, { ok: true, tenant: tenant.slug, overall: reds ? 'red' : ambers ? 'amber' : 'green', lights, checked_at: new Date(now).toISOString() }, { cors: false });
}
