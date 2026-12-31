/**
 * /api/widget-chat — Lola on the TENANT'S OWN WEBSITE
 * ════════════════════════════════════════════════════════════════
 * Powers the embeddable widget (widget.js). Every salon gets a
 * copy-paste snippet; their site visitors chat with THEIR Lola —
 * same brain, same memory substrate, zero setup beyond the snippet.
 *
 * ISOLATION MODEL (public endpoint, so this is strict):
 *   · Tenant is resolved by slug + a per-tenant HMAC key
 *     (widgetKeyFor(slug)) minted at /api/widget-embed. Key must
 *     match the slug it was minted for — tenant A's key can never
 *     open tenant B's Lola.
 *   · NO demo fallback anywhere on this path. Bad key → 401.
 *   · Replies only ever draw on this tenant's own data (menu, hours,
 *     knowledge, this visitor's memory). Nothing cross-tenant.
 *   · Per-IP+visitor rate limit; message length capped.
 *
 * Visitors get durable identity: a visitor id minted by widget.js,
 * stored as clients row 'web:<id>' — so Lola REMEMBERS returning
 * website visitors exactly like callers and texters (client_memories,
 * conversations channel 'web').
 *
 *   GET  /api/widget-chat?slug&key            → public config {name, greeting}
 *   POST /api/widget-chat {slug,key,visitor_id,message} → {reply, visitor_id}
 *
 * ENV: WIDGET_EMBED_SECRET (falls back to OPERATOR_TOOLS_SECRET)
 */
import crypto from 'crypto';
import { bookingLinkFor } from './lib/booking-link.js';
import {
  getTenantBySlug, upsertWebVisitor, getClientMemory, setClientMemory,
  getOrStartConversation, getConversationHistory, logMessage, logUsage
} from './lib/db.js';
import { db as __db } from './lib/db.js';
import { isManual, holdForOwner } from './lib/manual-mode.js';
import { chat } from './lib/llm.js';
import { derivedSecret } from './lib/derived-secret.js';
import { allow as allowRate } from './lib/public-rate-limit.js';
import {
  detectLolaIntent, deterministicSkillReply, buildLolaSystemPrompt,
  extractPersonalizationSignals, mergeClientProfile, profileFromMemoryRows, buildClientMemoryBlock
} from './lib/lola-skills.js';

// Unchanged when WIDGET_EMBED_SECRET / OPERATOR_TOOLS_SECRET is set (every pasted embed key keeps working);
// the last resort is a secret derived from the server key, never a string in the source.
function secret(){ return process.env.WIDGET_EMBED_SECRET || process.env.OPERATOR_TOOLS_SECRET || derivedSecret('widget-embed'); }
export function widgetKeyFor(slug){
  if(!secret()) return '';
  return crypto.createHmac('sha256', secret()).update('widget|' + String(slug||'')).digest('hex').slice(0, 32);
}
// Keys pasted on salon websites before the server-derived secret keep working (an embed key is
// public page source anyway — it only names the salon; rate limits and signed tools do the guarding).
function legacyKeyFor(slug){
  if(process.env.WIDGET_EMBED_SECRET || process.env.OPERATOR_TOOLS_SECRET) return '';
  return crypto.createHmac('sha256', 'dev-only-secret-change-me').update('widget|' + String(slug||'')).digest('hex').slice(0, 32);
}
function keyOk(slug, key){
  const got = String(key||'');
  const same = (want) => !!want && got.length === want.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got));
  return same(widgetKeyFor(slug)) || same(legacyKeyFor(slug));
}

/* per-instance rate limit: 20 messages/min per ip+visitor */
const bucket = new Map();
function limited(id){
  const now = Date.now(), win = 60_000;
  const b = bucket.get(id) || [];
  const fresh = b.filter(t => now - t < win);
  if(fresh.length >= 20){ bucket.set(id, fresh); return true; }
  fresh.push(now); bucket.set(id, fresh);
  if(bucket.size > 5000) bucket.clear(); // crude memory cap
  return false;
}

// The widget's booking handoff: the salon's own booking_url when set, else
// LolaDesk's hosted booking page for this salon — so every tenant's chat
// widget always lands visitors on a working booking flow (book?t=slug).
function bookingUrlFor(tenant){
  return bookingLinkFor(tenant);
}

function fallbackAnswer(tenant, text){
  const t = String(text||'').toLowerCase();
  let services = [];
  try{ services = Array.isArray(tenant.services) ? tenant.services : JSON.parse(tenant.services||'[]'); }catch{}
  if(/(service|menu|price|cost|how much|offer)/.test(t) && services.length)
    return `Here's our menu: ${services.map(s=>`${s.name}${s.price?` — $${s.price}`:''}`).join(', ')}. Want me to help you book one?`;
  if(/(hour|open|close|when)/.test(t) && tenant.hours) return `We're open ${tenant.hours}.`;
  if(/(where|location|address|find)/.test(t) && tenant.location) return `You'll find us at ${tenant.location}.`;
  if(/(book|appointment|schedule|come in)/.test(t)){
    const url = bookingUrlFor(tenant);
    return url
      ? `I'd love to get you in! Book right here: ${url} — or leave your number and we'll text you.`
      : `I'd love to get you in! Leave your number and the service you want, and we'll text you to confirm.`;
  }
  return `Hi! I'm Lola, ${tenant.name}'s assistant. Ask me about services, prices, hours — or let's get you booked in.`;
}

import { isHotLead, escalateLead, attachLeadPhone, PHONE_IN_TEXT } from './lib/lead-relay.js';
import { forwardToOwner } from './lib/owner-forward.js';
export default async function handler(req, res){
  res.setHeader('Access-Control-Allow-Origin', '*'); // embedded on tenant sites
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if(req.method === 'OPTIONS') return res.status(200).end();

  const url = new URL(req.url, 'http://x');
  const q = Object.fromEntries(url.searchParams.entries());
  const body = req.method === 'POST'
    ? (typeof req.body === 'string' ? JSON.parse(req.body||'{}') : (req.body||{}))
    : {};
  const slug = String(body.slug || q.slug || '').slice(0, 80);
  const key  = String(body.key  || q.key  || '');

  if(!slug || !keyOk(slug, key)) return res.status(401).json({ ok:false, error:'invalid widget key' });
  const tenant = await getTenantBySlug(slug);
  if(!tenant?.id) return res.status(401).json({ ok:false, error:'invalid widget key' });

  /* ── public config for the launcher ── */
  if(req.method === 'GET'){
    // Voice: LolaBrain (the one Telnyx assistant), told which salon this is by its Lola line —
    // the website never has to carry an assistant id or a phone number itself.
    let voice = null;
    try{
      const { resolveAssistant } = await import('./lib/assistant-wiring.js');
      const a = await resolveAssistant();
      // Named by its SIGNED salon id — a phone line can be shared by duplicate rows, the id never is.
      const { salonRef } = await import('./lib/tenant-resolver.js');
      const line = salonRef(tenant.id) || String(tenant.phone_number || '').trim();
      if(a?.id && line) voice = { agent_id: a.id, line, widget: '0.36.0' };
    }catch{}
    // The chat widget booting on a page IS the "installed on your site" signal (embed-status / Three lights read
    // usage_events 'widget_load'). Once per salon per UTC day, host from the page that loaded it; never blocks.
    try{
      const c = __db();
      if(c){
        const day = new Date(); day.setUTCHours(0, 0, 0, 0);
        const { data: seen } = await c.from('usage_events').select('id').eq('tenant_id', tenant.id).eq('kind', 'widget_load').gte('created_at', day.toISOString()).limit(1);
        if(!(seen && seen.length)){
          const page = String(req.headers?.origin || req.headers?.referer || '').slice(0, 300);
          let host = ''; try{ host = new URL(page).host; }catch(_){}
          await c.from('usage_events').insert({ tenant_id: tenant.id, kind: 'widget_load', units: 1, metadata: { origin: page, host, source: 'chat_widget' }, created_at: new Date().toISOString() });
        }
      }
    }catch(_){}
    return res.status(200).json({ ok:true, name: tenant.name, voice,
      greeting: `Hi! I'm Lola, ${tenant.name}'s assistant 💗 Ask me anything — or let's get you booked in.`,
      booking_url: bookingUrlFor(tenant) });
  }
  if(req.method !== 'POST') return res.status(405).json({ ok:false });

  const visitorId = String(body.visitor_id || crypto.randomUUID()).slice(0, 64);
  const message = String(body.message || '').slice(0, 800).trim();
  if(!message) return res.status(400).json({ ok:false, error:'empty message' });
  const ip = String(req.headers['x-forwarded-for']||'').split(',')[0] || 'noip';
  if(limited(`${ip}|${visitorId}`)) return res.status(429).json({ ok:false, error:'slow down a touch 💗' });
  // A new visitor_id per message must not dodge the brake: also per address and per salon.
  if(!allowRate(`widgetchat:ip:${ip}`, 30, 10 * 60e3)) return res.status(429).json({ ok:false, error:'slow down a touch 💗' });
  if(!allowRate(`widgetchat:tenant:${tenant.id}`, Math.max(1, Number(process.env.WIDGET_CHAT_TENANT_DAILY || 500)), 24 * 3600e3)) return res.status(429).json({ ok:false, error:'Lola is taking a short break here — please call or book online.' });

  /* ── identity + memory (web visitors remember like callers do) ── */
  let client = null, conv = null, history = [], profile = null;
  // A number typed here is never identity (anyone can type anyone's number): it's a contact number,
  // and for a client of this salon a code is texted to it. Only that code typed back links this
  // visitor to their phone client — then she knows them like on the phone.
  const webKey = 'web:' + visitorId;
  let verified = null, link = {};
  try{
    client = await upsertWebVisitor(tenant.id, visitorId, {});
    conv = await getOrStartConversation(tenant.id, { clientId: client?.id, channel: 'web', agent: 'lola' });
    if(conv?.id) history = await getConversationHistory(conv.id, 10);
  }catch{}
  try{
    const { linkedClient, linkTurn } = await import('./lib/identity-link.js');
    verified = await linkedClient(__db(), tenant.id, webKey);
    if(!verified){
      link = await linkTurn(__db(), tenant, { key: webKey, channelClient: client, text: message });
      if(link.linked && link.client) verified = { client: link.client, phone: link.linked };
    }
  }catch{ link = {}; }
  try{ profile = profileFromMemoryRows(await getClientMemory(tenant.id, verified?.phone || webKey)); }catch{}

  try{
    const signals = extractPersonalizationSignals(message);
    if(signals?.hasSignal){
      profile = mergeClientProfile(profile, signals);
      await setClientMemory(tenant.id, verified?.phone || webKey, 'profile', profile).catch(()=>{});
    }
  }catch{}

  /* ── the brain: the same Lola as the phone — real availability, real booking (full name, mobile,
     email), verified, in whatever booking system the salon uses (lib/client-brain → lola-tools) ── */
  const intent = detectLolaIntent(message);
  let reply = '';
  // Owner switched this visitor to Manual in the inbox: no AI answer; the visitor is told a person will reply.
  let manual = false;
  try{ manual = await isManual(__db(), conv, { tenantId: tenant.id, clientId: client?.id, channel: 'web' }); }catch{}
  if(manual){ reply = 'Got it — someone from the salon will reply to you here shortly.'; try{ await holdForOwner(__db(), conv, message); }catch{} }
  if(!manual) try{
    const { answerClient } = await import('./lib/client-brain.js');
    const { linkNote } = await import('./lib/identity-link.js');
    const out = await answerClient({ tenant, client: verified?.client || client, channel: 'web', text: message, history,
      phone: verified?.phone || null, contactPhone: verified ? null : (link.contactPhone || null), memoryKey: verified?.phone || webKey,
      tz: tenant.timezone || tenant.time_zone || 'America/New_York', extra: linkNote(link), budgetMs: 25000 });
    // Her brain unreachable → the grounded answer below (it always links a working booking page).
    reply = out?.ok ? String(out.reply || '').trim() : '';
  }catch(e){ console.warn('[widget-chat] brain:', String(e?.message || e).slice(0, 160)); }
  if(!reply && !manual){
    const memoryBlock = buildClientMemoryBlock(profile) || '';
    const system = buildLolaSystemPrompt({ tenant, channel: 'web', intent, memoryBlock })
      + '\nYou are chatting on the salon\'s website with a potential client. Be warm and brief (1–3 sentences). Your #1 goal is getting them booked: offer to take their name, number, service, and preferred time.'
      + ` Online booking link if useful: ${bookingUrlFor(tenant)}`;
    const r = await chat({ system, messages: [...history, { role:'user', content: message }], maxTokens: 260, temperature: 0.7, source: 'widget' }).catch(()=>({ ok:false }));
    reply = (r?.ok && String(r.text||'').trim()) ? String(r.text).trim() : fallbackAnswer(tenant, message);
  }

  // Hot lead on the website: the owner gets a text; Lola asks for a number if needed.
  try{
    const said = (message.match(PHONE_IN_TEXT) || [])[0] || '';
    if(said && conv?.id) await attachLeadPhone(__db(), tenant, { conversationId: conv.id, phone: said });
    if(isHotLead(message)){
      const alert = await escalateLead(__db(), tenant, { channel:'web', phone: said || profile?.phone || '', name: profile?.name || '', text: message, conversationId: conv?.id || null });
      if(alert && alert.texted && (said || profile?.phone)) reply = String(reply).trim() + ' I\u2019ve let the owner know; they\u2019ll text you personally.';
      else if(alert && alert.relayId && !(said || profile?.phone)) reply = String(reply).trim() + ' What\u2019s the best number for the owner to text you?';
    }
    // The owner sees every website chat message, hot or not.
    await forwardToOwner(tenant, { channel:'web', who: profile?.name || '', phone: said || profile?.phone || '', text: message, reply });
  }catch{}

  try{
    if(conv?.id){
      await logMessage({ conversationId: conv.id, tenantId: tenant.id, role:'user', agent:'lola', content: message });
      await logMessage({ conversationId: conv.id, tenantId: tenant.id, role:'assistant', agent:'lola', content: reply });
    }
    await logUsage(tenant.id, 'widget_message', 1);
  }catch{}

  return res.status(200).json({ ok:true, reply, visitor_id: visitorId });
}
