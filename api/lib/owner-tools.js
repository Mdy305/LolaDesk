/**
 * api/lib/owner-tools.js — what Lola can DO for the salon owner.
 * ════════════════════════════════════════════════════════════════
 * The caller-facing SKILLS (book, price, upsell, take a message) serve a
 * client on the phone. These tools serve the OWNER in the dashboard:
 * run the day, text or call clients, move/cancel/no-show bookings, work the
 * waitlist, fill gaps, and read revenue. Every tool goes through the app's
 * existing engines — booking-repository, /api/calendar, the SMS funnel,
 * the call-callback originate path, fill-gap — never raw inserts.
 *
 * Anything that reaches a client (text, call, cancel, move, no-show, fill)
 * is two-step: the first call returns a preview and parks the action as
 * "pending"; it only runs when the owner says yes (see takePendingAction).
 */
import { db, e164 } from './db.js';
import { getBookingSettings, updateCanonicalBooking, addToWaitlist, listServices, listStaff } from './booking-repository.js';
import { dayBoundsUtc, localDateKey, zonedLocalToUtc } from './timezone.js';
import { sendSms } from './sms.js';
import { originateCallback } from './call-callback.js';
import { awayBrief } from './owner-brief.js';
import { learnBusiness, parseKnowledge } from './business-learn.js';
import { SEGMENTS, audience, createCampaign, startCampaign, campaignsWithStats, inSendingHours } from './marketing.js';
import { buildFillPlan, latestPlan, setPlanStatus } from './fill-plan.js';
import { askToConfirm, confirmationStatus } from './appointment-confirm.js';
import { revenueFor, resolvePeriod } from './owner-money.js';
import { planBlock, applyBlock, planUnblock, applyUnblock } from './blocks.js';
// Setup through Lola: the salon's line (new number / forwarding / moving a number), business-texting
// registration, and channels (Instagram, Facebook Messenger, WhatsApp) — she does it all by conversation.
import * as telecomSetup from './setup/telecom-tools.js';
import * as channelSetup from './setup/channel-tools.js';
const SETUP_MODULES = [telecomSetup, channelSetup];

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const SEND_CAP = 25; // max clients one segment text can reach
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// ── tool declarations (OpenAI function format, used by Telnyx inference) ──
const clientArg = { type: 'string', description: 'Client name or phone number, e.g. "Sarah Lee" or "+13055551234".' };
const dateArg = { type: 'string', description: 'today, tomorrow, a weekday (friday), or YYYY-MM-DD.' };
const confirmedArg = { type: 'boolean', description: 'Leave false. The system confirms with the owner before anything is sent.' };
const fn = (name, description, properties = {}, required = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});

export const OWNER_TOOLS = [
  fn('today_brief', "Summarize a day for the owner: bookings (who, when, what), open gaps, and today's calls. Use for 'catch me up', 'what's today', 'how's my day'.", { date: dateArg }),
  fn('revenue_report', "Booked revenue for a period. today / week (last 7 days) / month (month to date) compare with the previous period. For revenue LOCKED IN ahead or any other range use next_week, this_week, tomorrow, weekend, next_month, last_week, last_month, or from/to dates: total, by day, by stylist, deposits collected.", {
    period: { type: 'string', enum: ['today', 'week', 'month', 'tomorrow', 'this_week', 'next_week', 'last_week', 'weekend', 'next_weekend', 'this_month', 'next_month', 'last_month'] },
    from: { type: 'string', description: 'YYYY-MM-DD (salon day), with to.' }, to: { type: 'string', description: 'YYYY-MM-DD (salon day), inclusive.' },
  }),
  fn('block_time', "Block off time so nobody can book it (maintenance, a meeting, lunch, a day off). No staff = the whole salon. Lists clients already booked then and never cancels them. Use for 'block off Thursday afternoon', 'block Ana's Friday morning', 'close Saturday'.", {
    staff: { type: 'string', description: 'Stylist name; leave empty for the whole salon.' }, date: dateArg,
    part: { type: 'string', enum: ['morning', 'afternoon', 'evening', 'all day'], description: 'morning = opening to 12pm, afternoon = 12pm to close, evening = 5pm to close.' },
    start: { type: 'string', description: 'Explicit start, e.g. 2pm.' }, end: { type: 'string', description: 'Explicit end, e.g. 4pm.' },
    reason: { type: 'string' }, repeat_weeks: { type: 'integer', description: 'Repeat weekly for N weeks (1-52).' }, confirmed: confirmedArg,
  }, ['date']),
  fn('unblock_time', "Remove blocked time so clients can book it again. Use for 'remove the Thursday block', 'unblock Friday'.", { date: dateArg, staff: { type: 'string' }, reason: { type: 'string' }, confirmed: confirmedArg }),
  fn('find_client', 'Look up a client: phone, last visit, next booking.', { client: clientArg }, ['client']),
  fn('list_bookings', "List bookings for a day, or a client's upcoming bookings.", { date: dateArg, client: clientArg }),
  fn('text_client', 'Text one client from the salon line.', { client: clientArg, message: { type: 'string' }, confirmed: confirmedArg }, ['client', 'message']),
  fn('launch_campaign', 'Launch a marketing text campaign to a whole audience of any size (lapsed = not seen in N days, vip, recent = seen in the last 30 days, tomorrow = booked tomorrow, due = due for their next visit, second_visit = came once and never returned, all). Sent in paced batches between 9am and 8pm with an opt-out line, nobody texted twice in a week, bookings it wins are tracked. Use this for marketing to groups.', {
    segment: { type: 'string', enum: ['lapsed', 'vip', 'recent', 'tomorrow', 'all', 'due', 'second_visit'] }, days: { type: 'integer', description: 'For lapsed: days since last visit (default 60).' },
    message: { type: 'string', description: 'The text. Use {first_name} for personalization.' }, name: { type: 'string' }, confirmed: confirmedArg,
  }, ['segment', 'message']),
  fn('campaign_report', 'How recent marketing campaigns are doing: sent, bookings won, revenue.'),
  fn('fill_plan', "Lola's 30-day plan to keep the chairs full: open hours, slow days, who is due back, the campaign calendar and projected bookings. action 'show' explains it, 'rebuild' refreshes it with today's numbers, 'approve' starts it, 'pause' stops it, 'autopilot' lets it run without asking. Use for 'how do we fill next month', 'marketing plan', 'strategy', 'fill my chairs'.", {
    action: { type: 'string', enum: ['show', 'rebuild', 'approve', 'pause', 'autopilot'] }, confirmed: confirmedArg,
  }),
  fn('text_clients_segment', 'Text a small group of clients right now (25 max): lapsed = not seen in N days, vip, or tomorrow = everyone booked tomorrow. For marketing to a larger audience use launch_campaign.', {
    segment: { type: 'string', enum: ['lapsed', 'vip', 'tomorrow'] },
    days: { type: 'integer', description: 'For lapsed: days since last visit (default 60).' },
    message: { type: 'string' }, confirmed: confirmedArg,
  }, ['segment', 'message']),
  fn('call_client', 'Have Lola phone a client now from the salon line.', { client: clientArg, confirmed: confirmedArg }, ['client']),
  fn('cancel_booking', "Cancel a client's booking. The client gets the salon's cancellation text and the freed slot is offered to the waitlist.", { client: clientArg, date: dateArg, confirmed: confirmedArg }, ['client']),
  fn('reschedule_booking', "Move a client's booking to a new date and time (checks availability, texts the client the new time).", {
    client: clientArg, date: { ...dateArg, description: 'Current booking date if the client has several.' },
    new_date: dateArg, new_time: { type: 'string', description: 'e.g. 3pm or 15:00' }, confirmed: confirmedArg,
  }, ['client', 'new_date', 'new_time']),
  fn('mark_no_show', "Mark a client's booking as a no-show.", { client: clientArg, date: dateArg, confirmed: confirmedArg }, ['client']),
  fn('add_to_waitlist', 'Put a client on the waitlist for the next opening.', { client: clientArg, preferred_date: dateArg, service: { type: 'string' } }, ['client']),
  fn('fill_gap', 'Offer an open slot to waitlisted and lapsed clients by text.', { date: dateArg, time: { type: 'string' }, duration_minutes: { type: 'integer' }, confirmed: confirmedArg }, ['date', 'time']),
  fn('money_today', "The salon's money right now: what's ready to send to the bank, whether it can arrive in about 30 minutes, what Lola collected today (deposits, no-show fees, card sales at the front desk) and the next automatic payout. Use for 'how much did I make today', 'what's in my account', 'how much can I take out'."),
  fn('pay_me_now', "Send the money that's ready to the owner's bank now (about 30 minutes when their debit card or bank supports it). Always call with confirmed=false first; the owner confirms the amount.", { confirmed: confirmedArg }),
  fn('away_brief', "What happened while the owner was away: calls, who needs a call back, bookings made and cancelled. Use for 'what did I miss', 'anything I should know'.", { hours: { type: 'integer', description: 'How far back, in hours (default 12).' } }),
  fn('set_alerts', 'Turn owner text alerts on or off (Lola texts the owner when a caller asks for them, is unhappy or was missed, or a booking in the next 48h is cancelled), and/or set the phone they go to.', { enabled: { type: 'boolean' }, phone: { type: 'string', description: "Owner's mobile number for alerts." } }),
  fn('learn_business', "Read the salon's website and/or a menu the owner pastes, and learn services, prices, team, hours, FAQ, brand voice and marketing ideas. Use for 'learn my website', 'read my site', or when the owner pastes a price list.", { website: { type: 'string' }, notes: { type: 'string', description: 'Menu, prices or anything the owner pasted.' } }),
  fn('confirm_appointments', "Text every client booked on a day asking them to confirm (reply YES) or reschedule. Use for 'confirm tomorrow's appointments', 'send confirmations'.", { date: dateArg, confirmed: confirmedArg }),
  fn('confirmation_status', "Who has confirmed their appointment for a day and who hasn't. Use for 'who confirmed tomorrow', 'confirmations'.", { date: dateArg }),
  fn('contact_support', "Send a help request to the LolaDesk team (the company behind this app) — when something in LolaDesk isn't working, the owner is confused by the app, or they want a person from LolaDesk. Put the problem in the owner's own words plus what you saw in this conversation. Previewed first; sent on the owner's yes.", {
    message: { type: 'string', description: "The problem, in the owner's words, with any useful detail (what they tried, what happened)." },
    urgency: { type: 'string', enum: ['normal', 'high'], description: 'high only if Lola is not answering calls or not booking at all.' }, confirmed: confirmedArg,
  }, ['message']),
  fn('teach_lola', "Teach Lola an answer she'll give clients from now on (phone, website, texts, DMs) — use when the owner answers a question clients asked that Lola didn't know, or says 'tell clients that…', 'when someone asks X, say Y'.", {
    question: { type: 'string', description: 'The client question, in English (leave empty to answer the oldest open one).' },
    answer: { type: 'string', description: 'What Lola should tell clients, in the owner’s words.' },
  }, ['answer']),
  fn('business_insights', "The salon's business analysis from its real sales (Square payments, orders, clients): revenue and trends (month to date vs last month and last year, last 30 days, average ticket, tips), best and falling services, clients (new, retention, regulars who stopped coming and what they're worth, top spenders), revenue by team member, busiest and slowest days, and the marketing moves worth making now — each with its audience, value and a ready text. Use for 'how's the salon doing', 'analyze my business', 'sales trends', 'best sellers', 'top clients', 'who stopped coming', 'busiest day', 'finances', 'marketing ideas', 'how do I grow'.", {
    focus: { type: 'string', enum: ['overview', 'revenue', 'services', 'clients', 'staff', 'times', 'marketing'] },
  }),
  fn('verify_deposits', "Check that every card sale really reached the salon's bank: Square payouts matched sale by sale — what's in the bank, what's on its way, Square fees, refunds, cash kept apart, and anything missing, failed or not adding up. Use for 'did all my money arrive', 'check my deposits', 'payouts', 'was I paid', 'reconcile', 'bank transfers'.", {
    days: { type: 'integer', description: 'Period in days: 30 (default), 90 or 365.' },
  }),
  fn('membership_report', "The salon's paid client memberships: how many members, monthly income, failed payments, who is leaving, and the join link. Use for 'how many members do I have', 'membership income', 'whose membership payment failed', 'send me the membership link'."),
  fn('open_questions', "The questions clients asked this month that Lola couldn't answer. Use for 'what did clients ask that you didn't know', 'what should I teach you'."),
  fn('support_status', "The owner's help requests to LolaDesk and the team's answers. Use for 'did support answer', 'my tickets', 'any news from LolaDesk'."),
  fn('open_page', 'Open a page of LolaDesk for the owner.', { page: { type: 'string', enum: ['business', 'memberships', 'deposits', 'calendar', 'dashboard', 'clients', 'calls', 'inbox', 'revenue', 'settings', 'growth', 'reviews', 'team', 'services', 'banking', 'pos', 'marketing'] } }, ['page']),
];
for (const m of SETUP_MODULES) for (const t of m.SETUP_TOOLS || []) if (!OWNER_TOOLS.some((x) => x.function.name === t.function.name)) OWNER_TOOLS.push(t);
const setupModuleFor = (name) => SETUP_MODULES.find((m) => (m.SETUP_TOOLS || []).some((t) => t.function.name === name)) || null;
export const OWNER_TOOL_NAMES = new Set(OWNER_TOOLS.map(t => t.function.name));
/** Lola asked what to tell support: the owner's next message IS the request (see supportFollowUp). */
export const SUPPORT_ASK = "What's going on? Tell me in a sentence and I'll get it to the LolaDesk team.";
export function supportFollowUp(messages, text) {
  const prior = (Array.isArray(messages) ? messages : []).filter((m) => m && (m.role === 'user' || m.role === 'assistant'));
  // The last assistant turn before this message must be the ask, and the reply must be real words, not yes/no.
  let i = prior.length - 1; if (i >= 0 && prior[i].role === 'user') i--;
  const lastSaid = i >= 0 && prior[i].role === 'assistant' ? (typeof prior[i].content === 'string' ? prior[i].content : (Array.isArray(prior[i].content) ? prior[i].content.map((x) => x?.text || '').join(' ') : '')) : '';
  const msg = String(text || '').trim();
  if (lastSaid.trim() !== SUPPORT_ASK || msg.length < 3 || isAffirmative(msg) || isNegative(msg)) return null;
  return { tool: 'contact_support', args: { message: msg } };
}
const NEEDS_CONFIRM = new Set(['contact_support', 'block_time', 'unblock_time', 'confirm_appointments', 'launch_campaign', 'text_client', 'text_clients_segment', 'call_client', 'cancel_booking', 'reschedule_booking', 'mark_no_show', 'fill_gap']);

const PAGES = {
  business: '/insights', memberships: '/memberships', deposits: '/deposits', calendar: '/calendar', dashboard: '/dashboard', clients: '/clients', calls: '/calls', inbox: '/inbox',
  revenue: '/revenue', settings: '/settings', growth: '/growth-os', reviews: '/reviews', team: '/team',
  services: '/services', banking: '/banking', pos: '/pos', marketing: '/campaigns',
};

// ── owner-command detection: these skip the caller fast-paths in the brain ──
const OWNER_VERBS = /\b(block|unblock|blocked|locked in|text|sms|message|call|ring|phone|cancel|move|reschedule|push|no[- ]?show|didn'?t show|waitlist|fill|revenue|sales|made|brief|catch me up|summary|how'?s my|what'?s (on )?(today|tomorrow)|who'?s (coming|booked)|open the|go to|show me|find|look up|lookup|what did i miss|did i miss|while i was|alerts?|notify me|alert me|learn|read my|my website|my site|grow|campaign|marketing|promot\w*)\b/i;
export function isOwnerCommand(text) { return OWNER_VERBS.test(String(text || '')); }

const YES = /^\s*(yes|yeah|yep|yup|sure|ok(ay)?|do it|send( it)?|go( ahead)?|confirm(ed)?|please do|absolutely|correct|that'?s right)\b[\s.!]*$/i;
// The WHOLE message must be the "no" — "No, but street parking is free" is a reply, not a cancel.
const NO = /^\s*(no|nope|don'?t|cancel|cancel that|stop|stop that|never ?mind|wait|hold on|not now)[\s.!]*$/i;
export function isAffirmative(t) { return YES.test(String(t || '')); }
export function isNegative(t) { return NO.test(String(t || '')); }
// Off-app (owner texting from their cell) only a bare one-word answer confirms: no "ok", no "sure".
const bare = (t) => String(t || '').trim().toLowerCase()
  .replace(/^[\p{P}\p{S}\p{Extended_Pictographic}\u200d\ufe0f\s]+/u, '').replace(/[\p{P}\p{S}\p{Extended_Pictographic}\u200d\ufe0f\s]+$/u, '');
export function isBareYes(t) { return /^(?:yes|y|yep|yeah|confirm|confirmed|do it)$/.test(bare(t)); }
export function isBareNo(t) { return /^(?:no|n|nope|cancel|stop[- ]that)$/.test(bare(t)); }

/** Tools that only read — the only ones an UNVERIFIED channel may run. */
export const OWNER_READ_TOOLS = new Set(['money_today', 'verify_deposits', 'business_insights', 'open_questions', 'support_status', 'today_brief', 'revenue_report', 'find_client', 'list_bookings', 'campaign_report', 'away_brief', 'confirmation_status', 'open_page']);

export async function ownerSystemPrompt(tenant) {
  const tz = await tenantTz(tenant.id);
  const today = localDateKey(new Date(), tz);
  const wd = WEEKDAYS[new Date(`${today}T12:00:00Z`).getUTCDay()];
  return [
    `You are Lola, the AI front desk and marketing manager of ${tenant.name || 'this salon'}. You are speaking with the OWNER inside LolaDesk.`,
    `Today is ${wd} ${today} (salon timezone ${tz}).`,
    'When the owner asks you to do something, call the matching tool. Never claim you did something unless a tool result says it happened.',
    'Keep spoken replies short: one or two sentences, warm and plain — the way a trusted right hand talks, never a help desk.',
    'When the owner answers something clients asked you (or says "tell clients that…"), call teach_lola with the question and the answer — from then on you answer it on every call, text and the website.',
    'If LolaDesk itself is not working, something is confusing, or they want a person from LolaDesk, call contact_support with the problem in their own words (plus what you saw in this conversation); it is previewed and sent when they say yes. For "did support answer" / "my tickets" call support_status.',
    'For texts, calls, cancellations, moves, no-shows, gap fills and blocking time, call the tool with confirmed=false; the system shows the owner a preview and asks them to confirm.',
    'For money right now ("how much did I make today", "what can I take out") call money_today; for "pay me now" / "send it to my bank" call pay_me_now with confirmed=false.',
    'For revenue ahead ("locked in", "booked for next week") call revenue_report with the matching period (next_week = Monday to Sunday of next week) or from/to dates.',
    'You also set the salon up, by conversation: their phone line (a new LolaDesk number, forwarding their current number, or moving/porting it), business-texting registration, and Instagram / Facebook Messenger / WhatsApp. Use the setup tools (start with setup_status or channels_status). Ask for missing details one or two at a time, in plain words; never show IDs or technical terms. Everything is included in their plan — never quote fees.',
    'You are also their marketing manager and business analyst: for sales, trends, services, clients, staff, busiest days, finances or how to grow, call business_insights (their real Square sales) and answer with the numbers that matter plus 2-3 specific moves for THIS business; when they want to act on a move, call launch_campaign with that move’s segment, message and name (its name lets Lola measure what it brought back in Square money), confirmed=false first. The Business page shows all of it.',
    marketingBrief(tenant),
  ].filter(Boolean).join('\n');
}

function marketingBrief(tenant) {
  const k = parseKnowledge(tenant && tenant.knowledge);
  const m = k.marketing || {};
  const lines = [];
  if (k.summary) lines.push(`About the business: ${k.summary}`);
  if (k.positioning || k.tone) lines.push(`Brand: ${[k.positioning, k.tone].filter(Boolean).join(', ')}`);
  if (k.audience || m.ideal_client) lines.push(`Ideal client: ${m.ideal_client || k.audience}`);
  if (k.usp) lines.push(`What makes them special: ${k.usp}`);
  if (Array.isArray(m.opportunities) && m.opportunities.length) lines.push(`Growth ideas you already identified: ${m.opportunities.join(' | ')}`);
  if (m.first_campaign && m.first_campaign.message) lines.push(`Your suggested first campaign (${m.first_campaign.segment}): "${m.first_campaign.message}"`);
  return lines.length ? `WHAT YOU KNOW ABOUT THIS BUSINESS:\n${lines.join('\n')}` : '';
}

// ── pending actions: parked until the owner says yes ──
async function setPending(tenantId, action) {
  const c = db(); if (!c) return;
  await c.from('client_memories').upsert(
    { tenant_id: tenantId, client_phone: 'owner_pending', key: 'action', value: action ? { ...action, at: Date.now() } : null },
    { onConflict: 'tenant_id,client_phone,key' });
}
async function getPending(tenantId) {
  const c = db(); if (!c) return null;
  const { data } = await c.from('client_memories').select('value').eq('tenant_id', tenantId).eq('client_phone', 'owner_pending').eq('key', 'action').maybeSingle();
  const v = data?.value;
  if (!v || !v.name || Date.now() - (v.at || 0) > 10 * 60 * 1000) return null; // 10-minute window
  return v;
}

/**
 * Take the parked action atomically: DELETE … RETURNING hands the row to exactly one caller, so a
 * double "yes" (two taps, a retry, voice + text at once) can never run the same action twice.
 */
async function claimPending(tenantId) {
  const c = db(); if (!c) return null;
  const r = await Promise.resolve(c.from('client_memories').delete()
    .eq('tenant_id', tenantId).eq('client_phone', 'owner_pending').eq('key', 'action').select('value'))
    .then((x) => x, () => ({ data: null, error: { message: 'claim failed' } }));
  if (r?.error) return null;
  const row = Array.isArray(r?.data) ? r.data[0] : r?.data;
  const v = row?.value;
  if (!v || !v.name || Date.now() - (v.at || 0) > 10 * 60 * 1000) return null;
  return v;
}

/**
 * Called by the brain before anything else: a bare "yes"/"no" resolves the parked action.
 * origin {channel:'sms', sender} (owner texting): only a bare YES/NO, and only for an action that
 * was parked by THAT sender over SMS. No origin (the app): only actions parked in the app.
 */
export async function takePendingAction({ tenant, text, req, origin = null }) {
  const sms = origin && origin.channel === 'sms';
  const yes = sms ? isBareYes(text) : isAffirmative(text);
  const no = sms ? isBareNo(text) : isNegative(text);
  if (!yes && !no) return null;
  const pending = await getPending(tenant.id);
  if (!pending) return null;
  const from = pending.origin || null;
  if (sms ? !(from && from.channel === 'sms' && from.sender === origin.sender) : (from && from.channel === 'sms')) return null;
  const claimed = await claimPending(tenant.id);
  // Someone else's "yes" already took it (or it just expired): never run it a second time.
  if (!claimed) return { ok: true, say: no ? "Okay, I won't." : "That one's already been handled.", duplicate: true };
  if (no) return { ok: true, say: "Okay, I won't.", cancelled: true };
  return runOwnerTool({ tenant, name: claimed.name, args: { ...claimed.args, confirmed: true }, req, origin });
}

// ── helpers ──
async function tenantTz(tenantId) {
  try { return (await getBookingSettings(tenantId))?.timezone || 'America/New_York'; } catch { return 'America/New_York'; }
}
function resolveDayKey(input, tz) {
  const today = localDateKey(new Date(), tz);
  const s = String(input || 'today').trim().toLowerCase();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const add = (n) => { const [y, m, d] = today.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
  if (!s || s === 'today' || s === 'tonight') return today;
  if (s === 'tomorrow') return add(1);
  if (s === 'yesterday') return add(-1);
  const w = WEEKDAYS.findIndex(d => s.includes(d));
  if (w >= 0) {
    const todayW = new Date(`${today}T12:00:00Z`).getUTCDay();
    let diff = (w - todayW + 7) % 7; if (diff === 0 && s.includes('next')) diff = 7;
    return add(diff);
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? today : localDateKey(new Date(t), tz);
}
function parseTime(input) {
  const m = String(input || '').trim().toLowerCase().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a|p)?$/);
  if (!m) return null;
  let h = parseInt(m[1], 10); const min = m[2] ? parseInt(m[2], 10) : 0; const ap = m[3];
  if (ap && ap.startsWith('p') && h < 12) h += 12;
  if (ap && ap.startsWith('a') && h === 12) h = 0;
  if (!ap && h >= 1 && h <= 7) h += 12; // "at 3" in a salon means 3 PM
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}
function timeLabel(iso, tz) {
  try { return new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz }); } catch { return iso; }
}
function dayLabel(key) {
  return new Date(`${key}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
}
const clientName = (cl) => (cl && (cl.name || [cl.first_name, cl.last_name].filter(Boolean).join(' '))) || 'the client';
const firstName = (cl) => clientName(cl).split(' ')[0];

async function findClients(c, tenantId, query, limit = 5) {
  const q = String(query || '').trim();
  if (!q) return [];
  // A parked action stores the exact client id; resolve it directly.
  if (!/\s/.test(q)) {
    const { data: byId } = await c.from('clients').select('*').eq('tenant_id', tenantId).eq('id', q).limit(1);
    if (byId?.length) return byId;
  }
  const digits = q.replace(/\D/g, '');
  if (digits.length >= 7) {
    const phone = e164(q);
    const { data } = await c.from('clients').select('*').eq('tenant_id', tenantId).eq('phone', phone).limit(limit);
    if (data?.length) return data;
    const { data: loose } = await c.from('clients').select('*').eq('tenant_id', tenantId).ilike('phone', `%${digits.slice(-10)}%`).limit(limit);
    return loose || [];
  }
  const { data } = await c.from('clients').select('*').eq('tenant_id', tenantId).ilike('name', `%${q}%`).limit(limit);
  if (data?.length) return data;
  const first = q.split(/\s+/)[0];
  const { data: byFirst } = await c.from('clients').select('*').eq('tenant_id', tenantId).ilike('first_name', `${first}%`).limit(limit);
  return byFirst || [];
}
async function oneClient(c, tenantId, query) {
  const list = await findClients(c, tenantId, query, 5);
  if (!list.length) return { error: `I couldn't find a client matching "${query}".` };
  if (list.length > 1) {
    const exact = list.filter(x => clientName(x).toLowerCase() === String(query).toLowerCase());
    if (exact.length === 1) return { client: exact[0] };
    return { error: `I found ${list.length} clients matching "${query}": ${list.map(clientName).join(', ')}. Which one?` };
  }
  return { client: list[0] };
}
async function catalog(tenantId) {
  const [services, staff] = await Promise.all([listServices(tenantId, { activeOnly: false }).catch(() => []), listStaff(tenantId, { activeOnly: false }).catch(() => [])]);
  return { svc: Object.fromEntries(services.map(s => [s.id, s])), stf: Object.fromEntries(staff.map(s => [s.id, s])) };
}
async function findBooking(c, tenantId, tz, clientQuery, dateInput) {
  const found = await oneClient(c, tenantId, clientQuery);
  if (found.error) return found;
  let q = c.from('bookings').select('*').eq('tenant_id', tenantId).eq('client_id', found.client.id).eq('status', 'confirmed');
  if (dateInput) {
    const b = dayBoundsUtc(resolveDayKey(dateInput, tz), tz);
    q = q.gte('start_time', b.start).lt('start_time', b.end);
  } else {
    q = q.gte('start_time', new Date(Date.now() - 12 * 3600e3).toISOString());
  }
  const { data } = await q.order('start_time', { ascending: true }).limit(3);
  if (!data?.length) return { error: `${firstName(found.client)} has no upcoming confirmed booking${dateInput ? ' on ' + dayLabel(resolveDayKey(dateInput, tz)) : ''}.` };
  return { client: found.client, booking: data[0], more: data.length - 1 };
}

// Run another API handler in-process with the owner's own auth header.
function runHandler(fn, req) {
  return new Promise((resolve) => {
    let status = 200;
    const res = {
      setHeader() { return res; }, getHeader() { return undefined; },
      status(code) { status = code; return res; },
      json(body) { resolve({ status, body }); return res; },
      send(body) { resolve({ status, body }); return res; },
      end() { resolve({ status, body: null }); return res; },
    };
    Promise.resolve(fn(req, res)).catch(e => resolve({ status: 500, body: { ok: false, error: String(e?.message || e) } }));
  });
}
function ownerReq(req, body) {
  return { method: 'POST', headers: { ...(req?.headers || {}), 'content-type': 'application/json' }, query: {}, body };
}
function park(tenantId, name, args, say) {
  return setPending(tenantId, { name, args }).then(() => ({ ok: true, needs_confirmation: true, say }));
}

// ── the tools ──
/** origin {channel, sender}: where the owner is talking from — a parked action remembers it. */
export async function runOwnerTool({ tenant, name, args = {}, req, origin = null }) {
  const out = await runOwnerToolInner({ tenant, name, args, req });
  if (out && out.needs_confirmation && origin && origin.channel) {
    try { const p = await getPending(tenant.id); if (p && p.name === name) await setPending(tenant.id, { name: p.name, args: p.args, origin: { channel: origin.channel, sender: origin.sender || null } }); } catch { /* best effort */ }
  }
  return out;
}

async function runOwnerToolInner({ tenant, name, args = {}, req }) {
  const c = db();
  if (!c) return { ok: false, say: "My database isn't connected right now." };
  const tz = await tenantTz(tenant.id);
  const confirmed = args.confirmed === true;
  // Setup tools: run them; anything that spends money or can't be undone waits for the owner's "yes".
  const setupMod = setupModuleFor(name);
  if (setupMod) {
    let out;
    try { out = await setupMod.runSetupTool({ tenant, name, args, req }); }
    catch (e) { out = { ok: false, say: "I couldn't finish that just now — try again in a moment." }; }
    if (out && out.needs_confirmation && !confirmed && setupMod.SETUP_CONFIRM?.has(name)) return park(tenant.id, name, args, out.say);
    return out || { ok: false, say: 'Something went wrong — try again.' };
  }
  try {
    switch (name) {
      case 'confirm_appointments': {
        const key = resolveDayKey(args.date || 'tomorrow', tz);
        const when = key === localDateKey(new Date(), tz) ? 'today' : dayLabel(key);
        if (!confirmed) {
          const p = await askToConfirm(c, tenant, { dayKey: key, tz, preview: true });
          if (!p.count) return { ok: true, say: `Everyone booked ${when} has already confirmed, or there's nobody to ask.` };
          return park(tenant.id, name, { ...args, date: key }, `I'll text ${p.count} client${p.count === 1 ? '' : 's'} booked ${when} (${p.names.slice(0, 4).join(', ')}${p.count > 4 ? '…' : ''}) to confirm or reschedule. Send?`);
        }
        const r = await askToConfirm(c, tenant, { dayKey: key, tz });
        return { ok: true, say: `Sent ${r.sent} confirmation text${r.sent === 1 ? '' : 's'}${r.failed ? ` (${r.failed} couldn't go out)` : ''}. I'll mark each one as they reply YES.` };
      }

      case 'confirmation_status': {
        const key = resolveDayKey(args.date || 'tomorrow', tz);
        const when = key === localDateKey(new Date(), tz) ? 'today' : dayLabel(key);
        const s = await confirmationStatus(c, tenant, { dayKey: key, tz });
        if (!s.total) return { ok: true, say: `Nothing is booked ${when}.` };
        const w = s.waiting.map(x => x.name.split(' ')[0]);
        return { ok: true, say: `${s.confirmed.length} of ${s.total} confirmed for ${when}.${w.length ? ` Still waiting on ${w.slice(0, 5).join(', ')}${w.length > 5 ? '…' : ''}.${s.waiting.some(x => !x.asked) ? ' Want me to text them?' : ''}` : ' Everyone is confirmed.'}`, ...s };
      }

      case 'contact_support': {
        const message = String(args.message || '').trim().slice(0, 1500);
        const urgency = args.urgency === 'high' ? 'high' : 'normal';
        if (message.length < 3) return { ok: true, say: SUPPORT_ASK };
        if (!confirmed) return park(tenant.id, name, { message, urgency }, `I'll send this to the LolaDesk team${urgency === 'high' ? ' as urgent' : ''}: "${message.length > 160 ? message.slice(0, 159) + '…' : message}". Send it?`);
        const { openSupportTicket } = await import('./support-desk.js');
        let user = null;
        try { const { getUserFromToken, bearer } = await import('./auth.js'); user = req ? await getUserFromToken(bearer(req)) : null; } catch { /* the salon's own contact details are used */ }
        return openSupportTicket(c, tenant, { message, urgency, user });
      }

      case 'teach_lola': {
        const { teachLola } = await import('./knowledge-gaps.js');
        return teachLola(c, tenant, { question: args.question, answer: args.answer });
      }

      case 'membership_report': {
        const M = await import('./memberships.js');
        const [r, plans] = await Promise.all([M.membershipReport(c, tenant.id), M.activePlans(c, tenant.id)]);
        const nav = { suggestions: ['Open memberships'] };
        if (!plans.length && !r.count) return { ok: true, say: 'You don’t have a membership yet. Open Memberships, pick what’s included and a price, and clients can join from your link.', ...nav };
        const failed = r.members.filter((m) => m.status === 'past_due').slice(0, 3).map((m) => m.contact?.name).filter(Boolean);
        return { ok: true, say: `You have ${r.count} member${r.count === 1 ? '' : 's'}, worth ${M.usd(r.monthly_cents)} a month.${r.past_due ? ` ${r.past_due} payment${r.past_due === 1 ? '' : 's'} failed${failed.length ? ` (${failed.join(', ')})` : ''}; I texted them a link to update their card.` : ''}${r.leaving ? ` ${r.leaving} ${r.leaving === 1 ? 'is' : 'are'} leaving at the end of their paid time.` : ''} Clients join here: ${M.joinUrl(tenant)}`, memberships: { count: r.count, monthly_cents: r.monthly_cents, past_due: r.past_due, leaving: r.leaving }, ...nav };
      }

      case 'verify_deposits': {
        const D = await import('./square-deposits.js');
        const days = [30, 90, 365].includes(Number(args.days)) ? Number(args.days) : 30;
        const r = await D.reconcile(c, tenant, { days });
        return { ok: true, say: D.sayDeposits(r), deposits: r.ok ? { totals: r.totals, issues: r.issues.slice(0, 5), all_clear: r.all_clear } : null, suggestions: ['Open deposits'] };
      }

      case 'business_insights': {
        const sd = await import('./square-data.js');
        const r = await sd.squareInsights(c, tenant);
        const focus = ['overview', 'revenue', 'services', 'clients', 'staff', 'times', 'marketing'].includes(args.focus) ? args.focus : 'overview';
        if (!r.ok) {
          const { data: sqc } = await c.from('integrations').select('status').eq('tenant_id', tenant.id).eq('provider', 'square').maybeSingle().then((x) => x, () => ({ data: null }));
          if (!sqc) {
            const rev = await runOwnerTool({ tenant, name: 'revenue_report', args: { period: 'month' }, req }).catch(() => null);
            return { ok: true, say: `${rev?.say ? rev.say + ' ' : ''}Connect Square in Settings and I'll analyze your full sales history — trends, best services, who stopped coming and what to do about it.`, suggestions: ['Open settings'] };
          }
          return { ok: true, say: sd.sayInsights(r, focus) };
        }
        const m = r.moves[0];
        return { ok: true, say: sd.sayInsights(r, focus), insights: { revenue: { ...r.revenue, months: r.revenue.months.slice(-6) }, services: r.services.slice(0, 5), falling: r.falling_services, clients: { ...r.clients, top_spenders: r.clients.top_spenders.slice(0, 5) }, staff: r.staff.slice(0, 6), times: r.times, moves: r.moves.slice(0, 4) },
          suggestions: [m?.message ? `Start the ${m.key.replace(/_/g, ' ')} campaign` : null, focus !== 'clients' ? 'Who stopped coming?' : null, focus !== 'services' ? 'What are my best sellers?' : null].filter(Boolean) };
      }

      case 'open_questions': {
        const { openGaps } = await import('./knowledge-gaps.js');
        const g = await openGaps(c, tenant.id);
        if (!g.length) return { ok: true, say: "Nothing new — I've had an answer for everything clients asked this month." };
        return { ok: true, say: `Clients asked me ${g.length === 1 ? 'one thing' : g.length + ' things'} I didn't know: ${g.slice(0, 5).map((x) => '“' + x.question + '”').join('; ')}. Tell me the answers — one at a time is fine.`, questions: g };
      }

      case 'support_status': {
        const { ticketsFor, supportStatusSay, markSupportSeen } = await import('./support-desk.js');
        const list = await ticketsFor(c, tenant.id, { limit: 10 });
        await markSupportSeen(c, tenant.id);
        return { ok: true, say: supportStatusSay(list), tickets: list };
      }

      case 'open_page': {
        const path = PAGES[String(args.page || '').toLowerCase()];
        if (!path) return { ok: false, say: "I don't know that page." };
        return { ok: true, say: `Opening ${args.page}.`, ui: { navigate: path } };
      }

      case 'launch_campaign': {
        const seg = SEGMENTS[args.segment] ? args.segment : 'lapsed';
        const message = String(args.message || '').trim();
        if (!message) return { ok: false, say: 'What should the text say?' };
        if (!confirmed) {
          const a = await audience(c, tenant.id, seg, { days: args.days, tz });
          if (!a.recipients.length) return { ok: false, say: `Nobody in "${SEGMENTS[seg].label.toLowerCase()}" can be texted right now${a.capped ? ` (${a.capped} already got a campaign this week)` : ''}.` };
          const when = inSendingHours(new Date(), tz) ? 'starting now' : 'starting at 9am';
          return park(tenant.id, name, { ...args, segment: seg }, `That's ${plural(a.recipients.length, 'client')} (${SEGMENTS[seg].label.toLowerCase()}${seg === 'lapsed' ? `, ${a.days}+ days` : ''}). Message: "${message}". I'll send it in batches ${when}, with an opt-out line, and track the bookings it brings in. Launch it?`);
        }
        const made = await createCampaign(c, tenant, { name: args.name, segment: seg, days: args.days, message, createdBy: 'lola' });
        if (!made.ok) return { ok: false, say: made.error };
        const st = await startCampaign(c, tenant, made.campaign.id, { max: 15, deadline: Date.now() + 12000, tz });
        const first = st.batch?.sent || 0;
        return { ok: true, say: first >= made.total ? `Launched — all ${plural(made.total, 'text')} sent. I'll track who books.` : first ? `Launched. ${first} sent so far; the rest of the ${made.total} go out over the next few minutes. I'll track who books.` : `Launched for ${made.total} clients. ${st.batch?.reason === 'quiet_hours' ? 'Texts start at 9am.' : 'Sending now.'} I'll track who books.`, suggestions: ['How is my campaign doing?'] };
      }

      case 'fill_plan': {
        const act = args.action || 'show';
        let plan = await latestPlan(c, tenant.id).catch(() => null);
        if (act === 'rebuild' || !plan) {
          const r = await buildFillPlan(c, tenant, { reason: 'owner' });
          if (!r.ok) return { ok: false, say: r.error };
          plan = r.plan;
        }
        const st = plan.strategy || {}, items = plan.items || [];
        const next = items.filter(it => it.status === 'planned').sort((a, b) => a.send_on < b.send_on ? -1 : 1);
        const cal = next.slice(0, 4).map(it => `${new Date(it.send_on + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })}: ${it.name} (${plural(it.audience, 'client')})`).join('; ');
        if (act === 'approve' || act === 'autopilot') {
          if (!confirmed) return park(tenant.id, name, args, `${st.headline || ''} ${cal ? `First up — ${cal}.` : ''} ${act === 'autopilot' ? 'With Autopilot I send each campaign on its day without asking, and rebuild the plan every week.' : 'I send each campaign on its day, 10am–8pm, and skip any whose days have already filled.'} Start it?`.trim());
          const r = await setPlanStatus(c, tenant, plan.id, act === 'autopilot' ? 'autopilot_on' : 'approve');
          return r.ok ? { ok: true, say: `Done — the 30-day plan is live${act === 'autopilot' ? ' on Autopilot' : ''}. I'll report the bookings it brings in.`, actions: [{ navigate: '/campaigns' }] } : { ok: false, say: r.error };
        }
        if (act === 'pause') { const r = await setPlanStatus(c, tenant, plan.id, 'pause'); return { ok: r.ok, say: r.ok ? 'Paused. Nothing more goes out until you restart it.' : r.error }; }
        const lev = (st.levers || []).slice(0, 3).join(' ');
        return { ok: true, say: `${st.headline || ''} ${lev} ${cal ? `The calendar: ${cal}.` : ''} ${st.projected_bookings ? `I expect about ${plural(st.projected_bookings, 'booking')}${st.projected_revenue ? ` (~$${Number(st.projected_revenue).toLocaleString('en-US')})` : ''}.` : ''} ${plan.status === 'active' ? 'It’s running.' : 'Say "start the plan" and I’ll run it.'}`.replace(/\s+/g, ' ').trim(), suggestions: plan.status === 'active' ? ['How is my campaign doing?'] : ['Start the plan', 'Put it on autopilot'] };
      }

      case 'campaign_report': {
        const list = await campaignsWithStats(c, tenant.id, { limit: 5 });
        if (!list.length) return { ok: true, say: "You haven't run a campaign yet. Want me to plan one?" };
        const x = list[0];
        const more = list.length > 1 ? ` Across your last ${list.length} campaigns: ${list.reduce((s, k) => s + k.booked, 0)} bookings, $${list.reduce((s, k) => s + k.revenue, 0).toLocaleString('en-US')}.` : '';
        return { ok: true, say: `"${x.name}" (${x.status}): ${x.sent} of ${x.total} sent${x.failed ? `, ${x.failed} failed` : ''}. ${x.booked ? `${plural(x.booked, 'client')} booked — $${x.revenue.toLocaleString('en-US')}.` : 'No bookings from it yet.'}${more}` };
      }

      case 'learn_business': {
        if (!args.website && !args.notes) return { ok: false, say: 'Send me your website address, or paste your menu with prices, and I\u2019ll learn it.' };
        const out = await learnBusiness(c, tenant, { website: args.website, notes: args.notes });
        try { (await import('./owner-awareness.js')).forgetTenant(tenant.id); } catch { /* cache only */ }
        return { ok: !!out.ok, say: out.say, suggestions: out.suggestions, ui: out.ok && out.report && (out.report.services_added || out.report.team_added) ? { refresh: 'services' } : undefined };
      }

      case 'money_today': {
        const { moneySnapshot, usd } = await import('./money.js');
        const m = await moneySnapshot(tenant.id, { c, tz });
        if (!m.connected) return { ok: true, say: "Payments aren't on yet. Turn them on in Payments and I'll take deposits and stop no-shows for you.", money: m };
        const t = m.today || {};
        const got = [t.deposits_cents && `${usd(t.deposits_cents)} in deposits`, t.no_show_cents && `${usd(t.no_show_cents)} in no-show fees`, t.card_sales_cents && `${usd(t.card_sales_cents)} at the front desk`].filter(Boolean);
        const today = got.length ? `Today I collected ${got.join(', ')}.` : 'Nothing has come in through LolaDesk yet today.';
        const ready = m.ready_cents >= 100 ? ` ${usd(m.ready_cents)} is ready${m.instant ? ' and can be in your bank in about 30 minutes' : ' to send to your bank'}.` : '';
        const next = m.next_payout ? ` Your next automatic payout of ${usd(m.next_payout.amount_cents)} is already on its way.` : '';
        return { ok: true, say: today + ready + next, money: m };
      }

      case 'pay_me_now': {
        const { moneySnapshot, payOut, usd } = await import('./money.js');
        // Confirmed: send it. The owner already heard the amount.
        if (confirmed) return { ...(await payOut(tenant.id, { c, idempotencyKey: `owner_payout_${tenant.id}_${new Date().toISOString().slice(0, 13)}` })), ui: { refresh: 'banking' } };
        const m = await moneySnapshot(tenant.id, { c, tz });
        if (!m.connected) return { ok: false, say: 'Turn on payments first. It takes about 3 minutes on the Payments page.' };
        if (!(m.ready_cents >= 100)) return { ok: false, say: m.pending_cents ? `Nothing's ready yet. ${usd(m.pending_cents)} is still clearing.` : 'There’s nothing to send yet.' };
        const how = m.instant ? `It lands in about 30 minutes${m.instant_fee_cents ? ` (instant fee ${usd(m.instant_fee_cents)}, already taken out)` : ''}.` : 'It arrives with your bank’s normal timing.';
        return park(tenant.id, name, {}, `Send ${usd(m.ready_cents)} to your bank now? ${how}`);
      }

      case 'away_brief': {
        const hrs = Math.min(168, Math.max(1, Number(args.hours) || 12));
        const brief = await awayBrief(c, tenant, new Date(Date.now() - hrs * 3600e3).toISOString());
        return { ok: true, say: brief.notable ? brief.say.replace(/^While you were away/, `In the last ${plural(hrs, 'hour')}`) : `Nothing needs you from the last ${plural(hrs, 'hour')}.`, brief };
      }

      case 'set_alerts': {
        const patch = {};
        if (args.phone) {
          const ph = e164(args.phone);
          if (!ph || ph.replace(/\D/g, '').length < 10) return { ok: false, say: "That number doesn't look right. What's your mobile number?" };
          const { error } = await c.from('tenants').update({ operator_phone: ph }).eq('id', tenant.id);
          if (error) return { ok: false, say: "I couldn't save that number. You can set it in Settings, Call handling." };
          patch.phone = ph;
        }
        const on = args.enabled === undefined ? true : args.enabled !== false;
        await c.from('client_memories').upsert({ tenant_id: tenant.id, client_phone: 'owner_alerts', key: 'enabled', value: { on, at: new Date().toISOString() } }, { onConflict: 'tenant_id,client_phone,key' });
        const to = patch.phone || tenant.operator_phone || null;
        if (!on) return { ok: true, say: "Okay, I'll stop texting you alerts. You'll still see everything when you open LolaDesk." };
        if (!to) return { ok: true, say: "Alerts are on. What's your mobile number? I'll text you there when someone needs you." };
        return { ok: true, say: `Alerts are on. I'll text ${to} when a caller asks for you, sounds unhappy or I miss them, or a booking in the next 48 hours is cancelled. Never between 9pm and 8am.` };
      }

      case 'today_brief': {
        const key = resolveDayKey(args.date, tz);
        const b = dayBoundsUtc(key, tz);
        const [{ data: rows }, cat, { data: calls }] = await Promise.all([
          c.from('bookings').select('*').eq('tenant_id', tenant.id).gte('start_time', b.start).lt('start_time', b.end).order('start_time', { ascending: true }),
          catalog(tenant.id),
          c.from('calls').select('status,direction,created_at').eq('tenant_id', tenant.id).gte('created_at', b.start).lt('created_at', b.end),
        ]);
        const live = (rows || []).filter(x => !/^cancel/i.test(x.status || ''));
        const ids = [...new Set(live.map(x => x.client_id).filter(Boolean))];
        const { data: cls } = ids.length ? await c.from('clients').select('id,name,first_name,last_name').in('id', ids) : { data: [] };
        const byId = Object.fromEntries((cls || []).map(x => [x.id, x]));
        const items = live.map(x => ({
          time: timeLabel(x.start_time, tz), client: clientName(byId[x.client_id]),
          service: cat.svc[x.service_id]?.name || x.service || '', stylist: cat.stf[x.staff_id]?.name || x.stylist || '', status: x.status,
        }));
        const inbound = (calls || []).filter(x => (x.direction || 'inbound') === 'inbound');
        const booked = inbound.filter(x => /book/i.test(x.status || '')).length;
        const when = key === localDateKey(new Date(), tz) ? 'today' : 'on ' + dayLabel(key);
        let say = items.length
          ? `You have ${items.length} booking${items.length === 1 ? '' : 's'} ${when}. ${items.slice(0, 4).map(i => `${i.time} ${i.client}${i.service ? ' for ' + i.service : ''}`).join(', ')}${items.length > 4 ? `, and ${items.length - 4} more` : ''}.`
          : `Nothing is booked ${when} yet.`;
        if (inbound.length) say += ` I've answered ${inbound.length} call${inbound.length === 1 ? '' : 's'}${booked ? ` and booked ${booked}` : ''}.`;
        return { ok: true, say, date: key, bookings: items, calls: inbound.length, calls_booked: booked };
      }

      case 'revenue_report': {
        // Any range beyond the classic three: locked-in revenue with day / stylist / deposit breakdown.
        if ((args.from && args.to) || (args.period && !['today', 'week', 'month'].includes(args.period) && resolvePeriod(args.period, tz))) {
          const r = await revenueFor(c, tenant.id, args.from && args.to ? { from: args.from, to: args.to } : args.period, tz);
          if (r) return { ok: true, say: r.say, period: args.period || 'range', from: r.from, to: r.to, booked_total: r.total, bookings: r.count, by_day: r.by_day, by_stylist: r.by_stylist, deposits_collected: r.deposits_collected };
        }
        const period = ['today', 'week', 'month'].includes(args.period) ? args.period : 'month';
        const todayKey = localDateKey(new Date(), tz);
        const [y, m, d] = todayKey.split('-').map(Number);
        const key = (dt) => dt.toISOString().slice(0, 10);
        let startKey, prevStartKey, prevEndKey;
        if (period === 'today') { startKey = todayKey; prevStartKey = key(new Date(Date.UTC(y, m - 1, d - 7))); prevEndKey = key(new Date(Date.UTC(y, m - 1, d - 6))); }
        else if (period === 'week') { startKey = key(new Date(Date.UTC(y, m - 1, d - 6))); prevStartKey = key(new Date(Date.UTC(y, m - 1, d - 13))); prevEndKey = startKey; }
        else { startKey = key(new Date(Date.UTC(y, m - 1, 1))); prevStartKey = key(new Date(Date.UTC(y, m - 2, 1))); prevEndKey = key(new Date(Date.UTC(y, m - 2, d + 1))); }
        const endKey = key(new Date(Date.UTC(y, m - 1, d + 1)));
        const sum = async (a, b) => {
          const { data } = await c.from('bookings').select('total_amount,status').eq('tenant_id', tenant.id)
            .gte('start_time', zonedLocalToUtc(a, '00:00:00', tz)).lt('start_time', zonedLocalToUtc(b, '00:00:00', tz));
          const live = (data || []).filter(x => !/^cancel|no-?show/i.test(x.status || ''));
          return { total: live.reduce((s, x) => s + Number(x.total_amount || 0), 0), count: live.length };
        };
        const [now, prev] = await Promise.all([sum(startKey, endKey), sum(prevStartKey, prevEndKey)]);
        const fmt = (n) => '$' + Math.round(n).toLocaleString('en-US');
        const label = period === 'today' ? 'Today' : period === 'week' ? 'The last 7 days' : 'This month so far';
        const cmp = period === 'today' ? 'same day last week' : period === 'week' ? 'the 7 days before' : 'the same point last month';
        const delta = prev.total ? Math.round((now.total - prev.total) / prev.total * 100) : null;
        const say = `${label}: ${fmt(now.total)} booked across ${now.count} appointment${now.count === 1 ? '' : 's'}` +
          (delta === null ? '.' : `, ${delta >= 0 ? 'up' : 'down'} ${Math.abs(delta)}% from ${cmp} (${fmt(prev.total)}).`);
        return { ok: true, say, period, booked_total: now.total, bookings: now.count, previous_total: prev.total, change_pct: delta };
      }

      case 'block_time': {
        // Confirmed: write exactly what was previewed (the parked plan), never re-parse words.
        if (confirmed && args.plan) return { ...(await applyBlock(c, tenant.id, args.plan, { tz })), ui: { refresh: 'bookings' } };
        const p = await planBlock(c, tenant, args, { tz });
        if (!p.ok) return { ok: false, say: p.say };
        // Always previewed first, even if the model claims it's confirmed: the owner's "yes" runs the parked plan.
        return park(tenant.id, name, { plan: p.plan }, `${p.say}${p.clashes.length ? '' : ' Go ahead?'}`);
      }

      case 'unblock_time': {
        if (confirmed && Array.isArray(args.ids)) return { ...(await applyUnblock(c, tenant.id, args.ids)), ui: { refresh: 'bookings' } };
        const p = await planUnblock(c, tenant, args, { tz });
        if (!p.ok) return { ok: false, say: p.say };
        return park(tenant.id, name, { ids: p.ids }, p.say);
      }

      case 'find_client': {
        const list = await findClients(c, tenant.id, args.client, 5);
        if (!list.length) return { ok: false, say: `I couldn't find "${args.client}".` };
        const cl = list[0];
        const { data: next } = await c.from('bookings').select('start_time,status').eq('tenant_id', tenant.id).eq('client_id', cl.id)
          .eq('status', 'confirmed').gte('start_time', new Date().toISOString()).order('start_time', { ascending: true }).limit(1);
        const nb = next?.[0];
        const last = cl.last_visit ? new Date(cl.last_visit).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: tz }) : null;
        const say = `${clientName(cl)}${cl.phone ? ', ' + cl.phone : ''}.` +
          (last ? ` Last visit ${last}.` : '') +
          (nb ? ` Next booking ${dayLabel(localDateKey(new Date(nb.start_time), tz))} at ${timeLabel(nb.start_time, tz)}.` : ' No upcoming booking.') +
          (list.length > 1 ? ` I also found ${list.slice(1).map(clientName).join(', ')}.` : '');
        return { ok: true, say, client: { id: cl.id, name: clientName(cl), phone: cl.phone }, ui: { client_id: cl.id } };
      }

      case 'list_bookings': {
        if (args.client && !args.date) {
          const found = await oneClient(c, tenant.id, args.client);
          if (found.error) return { ok: false, say: found.error };
          const { data } = await c.from('bookings').select('start_time,status').eq('tenant_id', tenant.id).eq('client_id', found.client.id)
            .eq('status', 'confirmed').gte('start_time', new Date().toISOString()).order('start_time', { ascending: true }).limit(5);
          if (!data?.length) return { ok: true, say: `${firstName(found.client)} has nothing booked.` };
          return { ok: true, say: `${firstName(found.client)} is booked ${data.map(x => `${dayLabel(localDateKey(new Date(x.start_time), tz))} at ${timeLabel(x.start_time, tz)}`).join('; ')}.` };
        }
        return runOwnerTool({ tenant, name: 'today_brief', args: { date: args.date }, req });
      }

      case 'text_client': {
        const found = await oneClient(c, tenant.id, args.client);
        if (found.error) return { ok: false, say: found.error };
        const msg = String(args.message || '').trim().slice(0, 600);
        if (!msg) return { ok: false, say: 'What should the text say?' };
        if (!found.client.phone || !/^\+?\d{7,}/.test(found.client.phone)) return { ok: false, say: `${firstName(found.client)} has no phone number on file.` };
        if (!confirmed) return park(tenant.id, name, { ...args, client: found.client.id }, `I'll text ${clientName(found.client)}: "${msg}". Should I send it?`);
        const r = await sendSms({ tenantId: tenant.id, to: found.client.phone, text: msg });
        if (r?.skipped) return { ok: false, say: r.reason === 'opted_out' ? `${firstName(found.client)} has opted out of texts.` : `I couldn't send it (${r.reason}).` };
        if (r?.errors?.length) return { ok: false, say: `The carrier rejected it: ${r.errors[0]?.detail || 'unknown error'}.` };
        return { ok: true, say: `Sent to ${firstName(found.client)}.` };
      }

      case 'text_clients_segment': {
        const msg = String(args.message || '').trim().slice(0, 600);
        if (!msg) return { ok: false, say: 'What should the message say?' };
        let rows = [], label = () => '';
        if (args.segment === 'lapsed') {
          const days = Math.max(14, Math.min(365, parseInt(args.days || 60, 10) || 60));
          const cut = new Date(Date.now() - days * 86400e3).toISOString();
          const { data } = await c.from('clients').select('*').eq('tenant_id', tenant.id).lt('last_visit', cut).order('last_visit', { ascending: false }).limit(200);
          rows = data || []; label = (n) => n === 1 ? `client who hasn't been in ${days}+ days` : `clients who haven't been in ${days}+ days`;
        } else if (args.segment === 'vip') {
          const { data } = await c.from('clients').select('*').eq('tenant_id', tenant.id).eq('is_vip', true).limit(200);
          rows = data || []; label = (n) => n === 1 ? 'VIP client' : 'VIP clients';
        } else if (args.segment === 'tomorrow') {
          const b = dayBoundsUtc(resolveDayKey('tomorrow', tz), tz);
          const { data: bk } = await c.from('bookings').select('client_id').eq('tenant_id', tenant.id).eq('status', 'confirmed').gte('start_time', b.start).lt('start_time', b.end);
          const ids = [...new Set((bk || []).map(x => x.client_id).filter(Boolean))];
          const { data } = ids.length ? await c.from('clients').select('*').in('id', ids) : { data: [] };
          rows = data || []; label = (n) => n === 1 ? 'client booked tomorrow' : 'clients booked tomorrow';
        } else return { ok: false, say: 'Which group: lapsed, VIP, or tomorrow?' };
        const reach = rows.filter(r => r.phone && /^\+?\d{7,}/.test(r.phone) && !/opted_out/i.test(r.status || '')).slice(0, SEND_CAP);
        if (!reach.length) return { ok: true, say: `There's nobody in that group I can text right now.` };
        if (!confirmed) return park(tenant.id, name, args, `That's ${reach.length} ${label(reach.length)}${rows.length > SEND_CAP ? ` (capped at ${SEND_CAP})` : ''}. Message: "${msg}". Should I send it?`);
        let sent = 0, skipped = 0;
        for (const r of reach) {
          const text = msg.replace(/\{first_?name\}/gi, firstName(r));
          const out = await sendSms({ tenantId: tenant.id, to: r.phone, text }).catch(() => ({ skipped: true }));
          if (out?.skipped || out?.errors?.length) skipped++; else sent++;
        }
        return { ok: true, say: `Sent to ${sent} client${sent === 1 ? '' : 's'}${skipped ? `; ${skipped} couldn't be reached` : ''}.`, sent, skipped };
      }

      case 'call_client': {
        let found = await oneClient(c, tenant.id, args.client);
        // A caller who isn't a client yet (e.g. from the away brief): call the number itself.
        const rawDigits = String(args.client || '').replace(/\D/g, '');
        if (found.error && rawDigits.length >= 10 && rawDigits.length <= 11) {
          const ph = e164(args.client);
          found = { client: { id: ph, phone: ph, name: ph.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, '($1) $2-$3') } };
        }
        if (found.error) return { ok: false, say: found.error };
        if (!found.client.phone || !/^\+?\d{7,}/.test(found.client.phone)) return { ok: false, say: `${firstName(found.client)} has no phone number on file.` };
        if (!confirmed) return park(tenant.id, name, { ...args, client: found.client.id }, `I'll call ${clientName(found.client)} now from the salon line. Go ahead?`);
        const r = await originateCallback(c, tenant, e164(found.client.phone));
        if (!r?.ok) return { ok: false, say: `I couldn't place the call: ${r?.error || 'unknown error'}.` };
        return { ok: true, say: `Calling ${/^\(\d{3}\)/.test(clientName(found.client)) ? clientName(found.client) : firstName(found.client)} now.` };
      }

      case 'cancel_booking':
      case 'mark_no_show': {
        const f = await findBooking(c, tenant.id, tz, args.client, args.date);
        if (f.error) return { ok: false, say: f.error };
        const when = `${dayLabel(localDateKey(new Date(f.booking.start_time), tz))} at ${timeLabel(f.booking.start_time, tz)}`;
        const verb = name === 'cancel_booking' ? 'cancel' : 'mark as a no-show';
        if (!confirmed) return park(tenant.id, name, { ...args, booking_id: f.booking.id },
          `${clientName(f.client)}'s booking is ${when}. Should I ${verb} it?${name === 'cancel_booking' ? ` ${firstName(f.client)} gets the cancellation text, and I'll offer the slot to your waitlist.` : ''}`);
        if (name === 'cancel_booking') {
          if (req?.headers?.authorization) {
            const { default: calendar } = await import('../calendar.js');
            const out = await runHandler(calendar, ownerReq(req, { action: 'cancel', booking_id: args.booking_id || f.booking.id, channel: 'lola_owner', reason: 'owner_request' }));
            if (out.status >= 300 || out.body?.ok === false) return { ok: false, say: `I couldn't cancel it: ${out.body?.error || out.status}.` };
            const wl = out.body?.waitlist_matches?.count || 0;
            return { ok: true, say: `Cancelled ${firstName(f.client)}'s ${timeLabel(f.booking.start_time, tz)}.${wl ? ` ${wl} waitlisted client${wl === 1 ? ' matches' : 's match'}, and the slot has been offered.` : ''}`, ui: { refresh: 'bookings' } };
          }
          await updateCanonicalBooking(tenant.id, args.booking_id || f.booking.id, { status: 'cancelled' }, { source: 'lola_owner', reason: 'owner_request' });
          return { ok: true, say: `Cancelled ${firstName(f.client)}'s ${timeLabel(f.booking.start_time, tz)}.`, ui: { refresh: 'bookings' } };
        }
        await updateCanonicalBooking(tenant.id, args.booking_id || f.booking.id, { status: 'no-show' }, { source: 'lola_owner', reason: 'owner_marked_no_show' });
        return { ok: true, say: `Marked ${firstName(f.client)} as a no-show.`, ui: { refresh: 'bookings' } };
      }

      case 'reschedule_booking': {
        const f = await findBooking(c, tenant.id, tz, args.client, args.date);
        if (f.error) return { ok: false, say: f.error };
        const hhmm = parseTime(args.new_time);
        if (!hhmm) return { ok: false, say: 'What time should I move it to?' };
        const newKey = resolveDayKey(args.new_date, tz);
        const startsAt = zonedLocalToUtc(newKey, `${hhmm}:00`, tz);
        if (new Date(startsAt) <= new Date()) return { ok: false, say: "That time has already passed. Pick a later one?" };
        if (!confirmed) return park(tenant.id, name, { ...args, booking_id: f.booking.id },
          `Move ${clientName(f.client)} from ${dayLabel(localDateKey(new Date(f.booking.start_time), tz))} at ${timeLabel(f.booking.start_time, tz)} to ${dayLabel(newKey)} at ${timeLabel(startsAt, tz)}? ${firstName(f.client)} gets a text with the new time.`);
        if (!req?.headers?.authorization) return { ok: false, say: 'Open the calendar to move this one. I need your session to check availability.' };
        const { default: calendar } = await import('../calendar.js');
        const out = await runHandler(calendar, ownerReq(req, { action: 'reschedule', booking_id: args.booking_id || f.booking.id, starts_at: startsAt, channel: 'lola_owner' }));
        if (out.status >= 300 || out.body?.ok === false) {
          const raw = String(out.body?.error || out.body?.reason || '');
          const why = out.body?.conflict || !raw || /unavailable|taken|conflict|overlap|slot|closed|hours/i.test(raw) ? "that time isn't available" : raw;
          return { ok: false, say: `I couldn't move it: ${why}.` };
        }
        return { ok: true, say: `Moved ${firstName(f.client)} to ${dayLabel(newKey)} at ${timeLabel(startsAt, tz)} and texted them the new time.`, ui: { refresh: 'bookings' } };
      }

      case 'add_to_waitlist': {
        const found = await oneClient(c, tenant.id, args.client);
        if (found.error) return { ok: false, say: found.error };
        await addToWaitlist({
          tenantId: tenant.id, clientId: found.client.id, clientName: clientName(found.client), clientPhone: found.client.phone || null,
          serviceName: args.service || null, preferredDate: args.preferred_date ? resolveDayKey(args.preferred_date, tz) : null,
          notes: 'Added by Lola for the owner', source: 'dashboard',
        });
        return { ok: true, say: `${firstName(found.client)} is on the waitlist. I'll offer them the next opening.` };
      }

      case 'fill_gap': {
        const key = resolveDayKey(args.date, tz);
        const hhmm = parseTime(args.time);
        if (!hhmm) return { ok: false, say: 'Which time should I fill?' };
        const dur = Math.max(15, Math.min(240, parseInt(args.duration_minutes || 60, 10) || 60));
        if (!confirmed) return park(tenant.id, name, { ...args, date: key, time: hhmm, duration_minutes: dur },
          `I'll offer ${dayLabel(key)} at ${timeLabel(zonedLocalToUtc(key, `${hhmm}:00`, tz), tz)} to up to 3 waitlisted or lapsed clients by text. Go ahead?`);
        if (!req?.headers?.authorization) return { ok: false, say: 'Open the calendar to fill this gap.' };
        const { default: fillGap } = await import('../lola/fill-gap.js');
        const out = await runHandler(fillGap, ownerReq(req, { date: key, start_time: hhmm, duration_minutes: dur, max_candidates: 3 }));
        const d = out.body?.data || {};
        if (out.status >= 300 || out.body?.ok === false) return { ok: false, say: `I couldn't start it: ${out.body?.error || out.status}.` };
        if (d.reason === 'no_candidates' || !d.sent_count) return { ok: true, say: "Nobody on the waitlist fits that slot yet." };
        return { ok: true, say: `Texted ${d.sent_count} client${d.sent_count === 1 ? '' : 's'}. First to say yes gets it.` };
      }

      default:
        return { ok: false, say: "I can't do that one yet." };
    }
  } catch (e) {
    console.error('[owner-tools]', name, e?.message);
    return { ok: false, say: `Something went wrong: ${String(e?.message || e).slice(0, 120)}` };
  }
}

// exported for tests
export const __test = { resolveDayKey, parseTime };
