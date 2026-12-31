/**
 * api/lib/auto-gap-fill.js — a cancellation becomes a booking without anyone touching it.
 * ════════════════════════════════════════════════════════════════════════════
 * When a client cancels, the freed chair is offered by text — first to people who ASKED to be
 * told (the waitlist, with texting consent), then, only if the salon turns it on
 * (GAP_FILL_LAPSED=1), to regulars who are due back. The first YES wins: the slot is taken with
 * the same atomic hold every booking uses, so two people can never get the same chair.
 *
 * Guard rails (each one skips quietly with a reason, never errors):
 *   • texting must be approved by the carriers for this salon (10DLC) — otherwise nothing is sent
 *   • 9am–8pm salon time only; the slot must be 90 min – 72 h away
 *   • one offer round per slot, max 3 people, offers expire in 2 h (or 30 min before the slot)
 *   • never to anyone who opted out; the slot is re-checked free right before sending
 */
import { sendSms } from './sms.js';
import { fmtSalon } from './salon-time.js';
import { e164 } from './db.js';

export const GAP = { MIN_LEAD_MIN: 90, MAX_LEAD_H: 72, MAX_OFFERS: 3, TTL_MIN: 120, FROM_H: 9, TO_H: 20 };
const CANCELLED = /^(cancel|no[-_ ]?show|declined|rejected|void)/i;
export const YES = /^\s*(y|yes|yep|yeah|yup|sure|ok|okay|book it|i'?ll take it|take it)\b[\s!.]*$/i;

export function salonHour(now, tz) {
  try { return Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(now)); } catch { return now.getUTCHours(); }
}
export function inSendWindow(now, tz) { const h = salonHour(now, tz); return h >= GAP.FROM_H && h < GAP.TO_H; }

export function slotKey(tenantId, s) { return `${tenantId}|${new Date(s.startsAt).toISOString()}|${s.staffId || s.staffName || ''}`; }

export async function smsApproved(c, tenantId) {
  try {
    const { data } = await c.from('sms_10dlc_registrations').select('registration_status,campaign_status').eq('tenant_id', tenantId).order('created_at', { ascending: false }).limit(1);
    const r = data && data[0];
    return !!(r && /approved|active|registered|verified/i.test(String(r.registration_status || '')) && !/fail|reject|pending/i.test(String(r.campaign_status || '')));
  } catch { return false; }
}

export function offerText({ salon, when, stylist, service }) {
  const who = stylist ? ` with ${stylist}` : '';
  const what = service ? ` for ${service}` : '';
  return `${salon || 'The salon'}: A spot just opened ${when}${who}${what}. Want it? Reply YES to book it. Reply STOP to opt out.`.slice(0, 320);
}

async function slotIsFree(c, tenantId, s) {
  let q = c.from('bookings').select('id,status').eq('tenant_id', tenantId).lt('start_time', s.endsAt).gt('end_time', s.startsAt);
  if (s.staffId) q = q.eq('staff_id', s.staffId);
  const { data: b } = await q;
  if ((b || []).some((x) => !CANCELLED.test(String(x.status || '')))) return false;
  const { data: ext } = await c.from('cached_availability').select('id,status,staff_id').eq('tenant_id', tenantId).lt('starts_at', s.endsAt).gt('ends_at', s.startsAt);
  const clash = (ext || []).filter((x) => x.status !== 'cancelled' && (!s.staffName || !x.staff_id || String(x.staff_id).toLowerCase() === String(s.staffName).toLowerCase()));
  return clash.length === 0;
}

/** Phones (E.164) among `phones` that have sent this salon a text (SMS or WhatsApp) at least once. */
export async function textedFirstPhones(c, tenantId, phones) {
  const want = [...new Set((phones || []).map(e164).filter(Boolean))];
  if (!want.length) return new Set();
  const { data: cl } = await c.from('clients').select('id,phone').eq('tenant_id', tenantId).in('phone', want);
  const idToPhone = new Map((cl || []).map((x) => [x.id, e164(x.phone)]));
  if (!idToPhone.size) return new Set();
  const { data: convs } = await c.from('conversations').select('id,client_id,channel').eq('tenant_id', tenantId).in('client_id', [...idToPhone.keys()]).limit(2000);
  const textConvs = (convs || []).filter((v) => ['sms', 'text', 'whatsapp'].includes(String(v.channel || '').toLowerCase()));
  if (!textConvs.length) return new Set();
  const convClient = new Map(textConvs.map((v) => [v.id, v.client_id]));
  const { data: msgs } = await c.from('messages').select('conversation_id').eq('tenant_id', tenantId).eq('role', 'user').in('conversation_id', [...convClient.keys()]).limit(5000);
  const out = new Set();
  for (const m of msgs || []) { const ph = idToPhone.get(convClient.get(m.conversation_id)); if (ph) out.add(ph); }
  return out;
}

async function pickCandidates(c, tenant, s, { includeLapsed, now }) {
  const out = []; const seen = new Set();
  const add = (x) => { const p = e164(x.phone); if (!p || seen.has(p)) return; seen.add(p); out.push({ ...x, phone: p }); };
  const nameMatch = String(s.serviceName || '').trim().toLowerCase();
  const day = String(new Date(s.startsAt).toISOString()).slice(0, 10);
  const { data: wait } = await c.from('booking_waitlist').select('*').eq('tenant_id', tenant.id).eq('status', 'active').order('created_at', { ascending: true }).limit(50);
  for (const w of wait || []) {
    if (!w.sms_consent) continue;                                              // they asked us to text them
    const ph = w.client_phone; if (!ph) continue;
    if (w.preferred_date && String(w.preferred_date).slice(0, 10) !== day && String(w.preferred_date).slice(0, 10) > day) { /* a later wish: still fine */ }
    if (w.service_id || w.service_name) {
      const ok = (w.service_id && s.serviceId && String(w.service_id) === String(s.serviceId))
        || (w.service_name && nameMatch && (w.service_name.toLowerCase().includes(nameMatch) || nameMatch.includes(w.service_name.toLowerCase())));
      if (!ok) continue;
    }
    add({ source: 'waitlist', phone: ph, name: w.client_name, clientId: w.client_id || null, waitlistId: w.id });
  }
  if (out.length < GAP.MAX_OFFERS && includeLapsed) {
    const cutoff = new Date(now.getTime() - 28 * 864e5).toISOString();
    const { data: cl } = await c.from('clients').select('id,first_name,name,phone,last_visit,visit_count,opted_out,rebook_nudge_opt_out,preferred_service,last_service').eq('tenant_id', tenant.id).limit(300);
    const pool = (cl || []).filter((x) => x.phone && !x.opted_out && !x.rebook_nudge_opt_out && Number(x.visit_count || 0) >= 1 && (!x.last_visit || x.last_visit < cutoff))
      .sort((a, b) => {
        const fit = (z) => (nameMatch && [z.preferred_service, z.last_service].some((v) => String(v || '').toLowerCase().includes(nameMatch)) ? 0 : 1);
        return fit(a) - fit(b) || String(a.last_visit || '').localeCompare(String(b.last_visit || ''));
      });
    for (const x of pool) { if (out.length >= GAP.MAX_OFFERS) break; add({ source: 'lapsed', phone: x.phone, name: x.first_name || x.name, clientId: x.id }); }
  }
  // Only people who have TEXTED THIS SALON FIRST (the carrier campaign's opt-in: "the client texts the
  // salon's number first"). A web-form waitlist entry alone is not enough.
  const first = await textedFirstPhones(c, tenant.id, out.map((x) => x.phone));
  for (let i = out.length - 1; i >= 0; i--) if (!first.has(out[i].phone)) out.splice(i, 1);
  // never anyone who opted out
  const { data: oo } = out.length ? await c.from('clients').select('phone,opted_out').eq('tenant_id', tenant.id).in('phone', out.map((x) => x.phone)) : { data: [] };
  const blocked = new Set((oo || []).filter((x) => x.opted_out).map((x) => x.phone));
  return out.filter((x) => !blocked.has(x.phone)).slice(0, GAP.MAX_OFFERS);
}

/**
 * autoGapFill({ c, tenant, slot, tz, now, send, includeLapsed })
 * slot: { startsAt, endsAt, staffId, staffName, serviceId, serviceName, durationMin }
 * → { ok:true, offered:n } | { ok:true, skipped:'reason' }
 */
export async function autoGapFill({ c, tenant, slot, tz = 'America/New_York', now = new Date(), send = sendSms, includeLapsed = process.env.GAP_FILL_LAPSED === '1' } = {}) {
  if (!c || !tenant?.id || !slot?.startsAt) return { ok: false, error: 'bad_input' };
  const start = new Date(slot.startsAt).getTime();
  const s = { ...slot, endsAt: slot.endsAt || new Date(start + (slot.durationMin || 60) * 60000).toISOString() };
  const leadMin = (start - now.getTime()) / 60000;
  if (leadMin < GAP.MIN_LEAD_MIN || leadMin > GAP.MAX_LEAD_H * 60) return { ok: true, skipped: 'out_of_window' };
  if (!inSendWindow(now, tz)) return { ok: true, skipped: 'quiet_hours' };
  if (!(await smsApproved(c, tenant.id))) return { ok: true, skipped: 'sms_not_approved' };

  const key = slotKey(tenant.id, s);
  const { data: prior } = await c.from('usage_events').select('id').eq('tenant_id', tenant.id).eq('kind', 'gap_fill_offer').eq('metadata->>slot_key', key).limit(1);
  if (prior?.length) return { ok: true, skipped: 'already_offered' };
  if (!(await slotIsFree(c, tenant.id, s))) return { ok: true, skipped: 'slot_taken' };

  const people = await pickCandidates(c, tenant, s, { includeLapsed, now });
  if (!people.length) return { ok: true, skipped: 'nobody_waiting' };

  const when = fmtSalon(s.startsAt, tz);
  const expires = new Date(Math.min(now.getTime() + GAP.TTL_MIN * 60000, start - 30 * 60000)).toISOString();
  let offered = 0;
  for (const p of people) {
    const text = offerText({ salon: tenant.name, when, stylist: s.staffName, service: s.serviceName });
    const r = await send({ tenantId: tenant.id, tenant, to: p.phone, text }).catch((e) => ({ failed: true, reason: String(e?.message || e) }));
    if (!r || r.skipped || r.failed) continue;
    offered++;
    await c.from('usage_events').insert({ tenant_id: tenant.id, kind: 'gap_fill_offer', units: 1, metadata: {
      slot_key: key, phone: p.phone, client_id: p.clientId, source: p.source, waitlist_id: p.waitlistId || null,
      starts_at: s.startsAt, ends_at: s.endsAt, staff_id: s.staffId || null, staff_name: s.staffName || null,
      service_id: s.serviceId || null, service_name: s.serviceName || null, duration_min: s.durationMin || Math.round((new Date(s.endsAt) - start) / 60000), expires_at: expires } });
  }
  return { ok: true, offered };
}

/**
 * A client texted back. If it is a YES to a live gap-fill offer, book it (first yes wins) and answer.
 * → { booking_id, reply } | { reply } (taken) | null (not about an offer)
 */
export async function handleGapFillReply(c, tenant, fromPhone, text, { tz = 'America/New_York', now = new Date(), book = null, upsertClient = null } = {}) {
  if (!c || !YES.test(String(text || ''))) return null;
  const phone = e164(fromPhone); if (!phone) return null;
  const since = new Date(now.getTime() - 6 * 3600e3).toISOString();
  const { data: offers } = await c.from('usage_events').select('id,metadata,created_at').eq('tenant_id', tenant.id).eq('kind', 'gap_fill_offer').eq('metadata->>phone', phone).gte('created_at', since).order('created_at', { ascending: false }).limit(5);
  const live = (offers || []).find((o) => o.metadata?.expires_at && new Date(o.metadata.expires_at) > now);
  if (!live) return null;                                                      // "yes" belongs to the conversation
  const m = live.metadata;
  const { data: done } = await c.from('usage_events').select('id,metadata').eq('tenant_id', tenant.id).eq('kind', 'gap_fill_booked').eq('metadata->>slot_key', m.slot_key).limit(1);
  if (done?.length) {
    return { reply: done[0].metadata?.phone === phone ? `You're already booked for that spot, see you then! ✨` : `Sorry, that spot was just taken. Want me to find you another time?` };
  }
  let clientId = m.client_id;
  if (!clientId && upsertClient) { try { clientId = (await upsertClient(tenant.id, { phone })).id; } catch { /* below */ } }
  if (!clientId) return { reply: `Thanks! I'll have the salon confirm that spot with you shortly.` };
  if (!book) ({ bookGapFillSlot: book } = await import('./gap-fill-booking.js'));
  const r = await book({ tenantId: tenant.id, clientId, startsAt: m.starts_at, durationMin: m.duration_min || 60, serviceId: m.service_id || null,
    staffId: m.staff_id || null, stylist: m.staff_name || null, source: 'lola_gap_fill', notes: 'Filled from a cancellation by text', sendConfirmation: false });
  if (!r.ok) return { reply: r.taken ? `Sorry, that spot was just taken. Want me to find you another time?` : `Thanks! I'll have the salon confirm that spot with you shortly.` };
  const value = Number(r.booking?.total_amount) || 0;
  await c.from('usage_events').insert({ tenant_id: tenant.id, kind: 'gap_fill_booked', units: 1, metadata: { slot_key: m.slot_key, phone, booking_id: r.booking?.id || null, value, source: m.source || null } });
  const what = m.service_name ? `your ${m.service_name}` : 'your appointment';
  return { booking_id: r.booking?.id || null, reply: `You're booked ✨ ${what} on ${fmtSalon(m.starts_at, tz)}${m.staff_name ? ` with ${m.staff_name}` : ''}. See you then!` };
}

/** One sweep (the cron): every cancellation of the last 24 h that still has a slot worth filling. */
export async function runGapFill(c, { now = new Date(), send = sendSms, budgetMs = 40000, tzFor = null } = {}) {
  const t0 = Date.now(); const out = { checked: 0, offered: 0, skipped: {} };
  const since = new Date(now.getTime() - 864e5).toISOString();
  const horizon = new Date(now.getTime() + GAP.MAX_LEAD_H * 3600e3).toISOString();
  const slots = [];
  const { data: bk } = await c.from('bookings').select('id,tenant_id,staff_id,service_id,start_time,end_time,status,cancelled_at,updated_at')
    .gte('start_time', now.toISOString()).lte('start_time', horizon).limit(300);
  for (const b of bk || []) {
    if (!CANCELLED.test(String(b.status || '')) || /^no/i.test(b.status)) continue;
    if ((b.cancelled_at || b.updated_at || '') < since) continue;
    slots.push({ tenantId: b.tenant_id, startsAt: b.start_time, endsAt: b.end_time, staffId: b.staff_id, serviceId: b.service_id });
  }
  const { data: ex } = await c.from('cached_availability').select('tenant_id,provider,staff_id,service,starts_at,ends_at,status,last_synced_at')
    .eq('provider', 'email_sync').eq('status', 'cancelled').gte('starts_at', now.toISOString()).lte('starts_at', horizon).gte('last_synced_at', since).limit(200);
  for (const e of ex || []) slots.push({ tenantId: e.tenant_id, startsAt: e.starts_at, endsAt: e.ends_at, staffName: e.staff_id, serviceName: e.service });

  const tenants = new Map();
  for (const s of slots) {
    if (Date.now() - t0 > budgetMs) { out.skipped.budget = (out.skipped.budget || 0) + 1; continue; }
    let tenant = tenants.get(s.tenantId);
    if (!tenant) { const { data } = await c.from('tenants').select('*').eq('id', s.tenantId).maybeSingle(); tenant = data || null; tenants.set(s.tenantId, tenant); }
    if (!tenant) continue;
    const slot = { ...s };
    if (slot.serviceId && !slot.serviceName) { const { data: sv } = await c.from('services').select('name').eq('id', slot.serviceId).maybeSingle(); slot.serviceName = sv?.name || null; }
    if (slot.staffId && !slot.staffName) { const { data: st } = await c.from('staff').select('name').eq('id', slot.staffId).maybeSingle(); slot.staffName = st?.name || null; }
    const tz = tzFor ? await tzFor(tenant.id) : 'America/New_York';
    const r = await autoGapFill({ c, tenant, slot, tz, now, send });
    out.checked++;
    if (r.offered) out.offered += r.offered; else if (r.skipped) out.skipped[r.skipped] = (out.skipped[r.skipped] || 0) + 1;
  }
  return out;
}

export default { autoGapFill, handleGapFillReply, runGapFill, inSendWindow, smsApproved, offerText, YES, GAP };
