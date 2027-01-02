// LolaDesk's own WhatsApp: it reaches salon owners and answers support — never mixed up with a salon's number.
process.env.SUPABASE_URL = 'https://fake.supabase.co'; process.env.SUPABASE_SERVICE_KEY = 'k'; process.env.TELNYX_API_KEY = 'tk'; process.env.TELNYX_MESSAGING_PROFILE_ID = 'mp-lola';
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.log('FAIL', m); } else console.log('ok  ', m); };
const CARE = '+17625550243', SALON = '+13055550100', SPARE = '+19295550001', OWNER = '+13055559999', GUEST = '+13055558888';
const META = '+15559385942'; let hook = {}, hookSaves = 0;
let numbers = [CARE, SALON, SPARE], live = [], refuse = false; const sent = [], made = [];
globalThis.fetch = async (url, init = {}) => {
  const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });
  const u = new URL(String(url)), m = init.method || 'GET'; let b = null; try { b = JSON.parse(init.body); } catch { /* none */ }
  if (u.hostname !== 'api.telnyx.com') return J({ data: [] });
  const p = u.pathname.replace('/v2', '');
  if (p === '/whatsapp/business_accounts') return J({ data: [{ id: 'w1', name: 'LolaDesk', status: 'ACTIVE' }] });
  if (p === '/whatsapp/business_accounts/w1/settings') { if (m === 'PATCH') { hook = { ...hook, ...b }; hookSaves++; } return J({ data: hook }); }
  if (p === '/whatsapp/phone_numbers') return J({ data: numbers.map((n) => ({ phone_number: n })) });
  if (p === '/whatsapp/message_templates') { if (m === 'POST') { made.push(b.name); const t = { id: 'tp-' + b.name, name: b.name, language: b.language, category: b.category, status: 'PENDING' }; live.push(t); return J({ data: t }); } return J({ data: live }); }
  if (p === '/phone_numbers/actions/verify_ownership') return J({ data: { found: b.phone_numbers.filter((n) => n !== META).map((n) => ({ phone_number: n, id: 'pn' + n.slice(-4) })) } });
  if (p.endsWith('/messaging')) return J({ data: { messaging_profile_id: 'mp-lola' } });
  if (p.startsWith('/messages')) { if (refuse && b.type === 'WHATSAPP') return J({ errors: [{ detail: 'refused' }] }, 400); sent.push(b); return J({ data: { id: 'm' + sent.length } }); }
  return J({ data: [] });
};
const { T } = await import('./fake-supabase.mjs');
const P = new URL('../../api/', import.meta.url).href;
const { db } = await import(P + 'lib/db.js'); const c = db();
T.tenants = [{ id: 't1', name: 'Glow', owner_name: 'Ana', owner_email: null, phone_number: SALON, operator_phone: OWNER, subscription_status: 'active' }];
T.tenant_numbers = [{ tenant_id: 't1', phone_number: SALON, kind: 'primary', status: 'active' }];
for (const k of ['tenant_channels', 'whatsapp_templates', 'support_tickets', 'opt_outs', 'usage_events', 'conversations', 'messages', 'telnyx_events']) T[k] = [];
T.platform_settings = [{ key: 'customer_care', value: { number: CARE, assistant_id: 'a1' } }];
const wa = await import(P + 'lib/whatsapp-setup.js');
const pw = await import(P + 'lib/platform-whatsapp.js');
const { handleCareText, publicCare } = await import(P + 'lib/customer-care.js');
const { notifyOwner } = await import(P + 'lib/billing-enforce.js');
const quiet = { send: async (m) => { sent.push({ ...m, care: true }); return {}; }, notify: async () => ({ sent: true }) };

ok((await pw.sendPlatformWhatsApp(c, { to: OWNER, text: 'hi' })).reason === 'whatsapp_not_connected', 'not connected yet → says so, sends nothing');
let r = await wa.syncWhatsApp(c);
ok(r.platform?.number === CARE && (await pw.platformWhatsApp(c)).number === CARE, 'LolaDesk’s support number is on WhatsApp → recognised as its own line');
ok(!T.tenant_channels.some((x) => x.account_id === CARE) && T.tenant_channels.some((x) => x.account_id === SALON && x.tenant_id === 't1'), 'the salon keeps its own number; LolaDesk’s goes to no salon');
ok(made.includes('support_reply') && made.includes('owner_update') && r.unmatched.length === 1 && r.unmatched[0].phone_number === SPARE, 'its templates go to Meta; a spare number is listed, not guessed');

sent.length = 0;
r = await notifyOwner(T.tenants[0], 'Your payment did not go through.', { email: false, platform: true });
ok(r.texted && !r.whatsapp && sent.length === 1 && sent[0].type !== 'WHATSAPP', 'Meta hasn’t approved the template yet → a normal text, once');
live = live.map((t) => ({ ...t, status: 'APPROVED' })); await wa.syncTemplateStatuses(c);
sent.length = 0;
r = await notifyOwner(T.tenants[0], 'Your payment did not go through.', { email: false, platform: true });
ok(r.texted && !r.whatsapp, 'the owner never said yes → no WhatsApp, a normal text');
await pw.saveOwnerWhatsApp(c, 't1', { on: true, phone: GUEST });
r = await notifyOwner(T.tenants[0], 'x', { email: false, platform: true });
ok(!r.whatsapp, 'a yes for another number does not count');
await pw.saveOwnerWhatsApp(c, 't1', { on: true, phone: OWNER });
sent.length = 0;
r = await notifyOwner(T.tenants[0], 'Your payment did not go through.\nTry again.', { email: false, platform: true });
ok(r.whatsapp && sent.length === 1 && sent[0].from === CARE && sent[0].to === OWNER && sent[0].type === 'WHATSAPP', 'approved → the owner gets it on WhatsApp from LolaDesk');
ok(!JSON.stringify(sent[0]).includes('\\n'), 'line breaks are removed (Meta refuses them)');
sent.length = 0;
await notifyOwner(T.tenants[0], 'Maya · text: "hi"', { email: false });
ok(sent.length === 1 && sent[0].from === CARE, 'after a yes, client messages come in the same LolaDesk chat');

sent.length = 0;
r = await handleCareText(c, { to: CARE, from: OWNER, text: 'My texts are not going out', channel: 'whatsapp' }, quiet);
const tk = T.support_tickets.at(-1);
ok(r.handled === 'care_text' && sent[0].from === CARE && tk.channel === 'whatsapp' && tk.tenant_id === 't1' && tk.business === 'Glow', 'an owner writes on WhatsApp → Lola answers, and the team sees which salon it is');
await handleCareText(c, { to: CARE, from: GUEST, text: 'What is LolaDesk?', channel: 'whatsapp' }, quiet);
ok(!T.support_tickets.at(-1).tenant_id, 'someone new is not tied to a salon');
ok((await handleCareText(c, { to: SALON, from: GUEST, text: 'hi', channel: 'whatsapp' }, quiet)) === null, 'a salon’s number is never answered as LolaDesk support');

sent.length = 0;
r = await pw.sendPlatformWhatsApp(c, { to: OWNER, text: 'Fixed.\nTry now.', name: 'Ana', template: 'support_reply' });
ok(r.sent && /Fixed\.\nTry now/.test(JSON.stringify(sent[0]).replace(/\\n/g, '\n')) && !JSON.stringify(sent[0]).includes('template'), 'they wrote today → a normal WhatsApp reply');
sent.length = 0;
r = await pw.sendPlatformWhatsApp(c, { to: OWNER, text: 'Fixed.', name: 'Ana', template: 'support_reply', now: Date.now() + 30 * 3600e3 });
ok(r.sent && JSON.stringify(sent[0]).includes('tp-support_reply'), 'a day later → the approved support template');
await handleCareText(c, { to: CARE, from: OWNER, text: 'STOP', channel: 'whatsapp' }, quiet);
sent.length = 0;
ok((await pw.sendPlatformWhatsApp(c, { to: OWNER, text: 'x' })).reason === 'opted_out' && !sent.length, 'STOP is respected');
await handleCareText(c, { to: CARE, from: OWNER, text: 'START', channel: 'whatsapp' }, quiet);
refuse = true; sent.length = 0;
r = await notifyOwner(T.tenants[0], 'Trial ends soon.', { email: false, platform: true });
ok(r.texted && !r.whatsapp && sent.length === 1, 'WhatsApp refuses → the owner still gets a text'); refuse = false;

ok((await wa.choosePlatformNumber(c, SALON)).ok === false && (await wa.choosePlatformNumber(c, '+15550001111')).ok === false, 'a salon’s number, or one not on WhatsApp, can’t be taken for LolaDesk');
r = await wa.choosePlatformNumber(c, SPARE);
ok(r.ok && (await publicCare(c)).whatsapp === SPARE && (await publicCare(c)).number === CARE, 'the operator can pick another number; the support page shows it');
ok((await handleCareText(c, { to: SPARE, from: GUEST, text: 'hello?', channel: 'whatsapp' }, quiet))?.handled === 'care_text', 'and Lola answers there too');
await wa.syncWhatsApp(c);
ok((await pw.platformWhatsApp(c)).number === SPARE, 'the nightly sync keeps the operator’s choice');

// ── the owner's own switch (dashboard, Settings, onboarding) ──
T.tenant_users = [{ user_id: 'u1', tenant_id: 't1', role: 'owner' }, { user_id: 'u2', tenant_id: 't1', role: 'staff' }];
globalThis.__authUsers = { own: { id: 'u1', email: 'ana@x.test' }, staff: { id: 'u2', email: 'staff@x.test' } };
const ownerWa = (await import(P + 'owner-whatsapp.js')).default;
const hit = (method, user, body) => new Promise((done) => { let code = 200; const res = { setHeader() {}, status(n) { code = n; return res; }, json(o) { done({ code, ...o }); return res; }, end() { done({ code }); } }; ownerWa({ method, headers: user ? { authorization: 'Bearer ' + user } : {}, query: {}, body }, res); });
T.platform_settings = T.platform_settings.filter((x) => !x.key.startsWith('owner_whatsapp:'));
ok((await hit('GET', null)).code === 401 && (await hit('POST', 'staff', { on: true, phone: GUEST })).code === 403 && T.tenants[0].operator_phone === OWNER, 'only the signed-in owner can see or change it');
r = await hit('GET', 'own');
ok(r.ok && !r.on && !r.decided && r.phone === OWNER && r.line === SPARE, 'not asked yet; their cell is already filled in');
r = await hit('POST', 'own', { on: true, phone: '12' });
ok(r.code === 400 && T.tenants[0].operator_phone === OWNER, 'a half-typed number is refused and nothing changes');
r = await hit('POST', 'own', { on: true, phone: '(305) 555-7777' });
ok(r.on && r.decided && T.tenants[0].operator_phone === '+13055557777', 'yes → saved with their cell');
T.tenants[0].operator_phone = OWNER;
r = await hit('GET', 'own');
ok(!r.on && !r.decided, 'the cell changed elsewhere → a new yes is needed');
r = await hit('POST', 'own', { on: false });
ok(!r.on && r.decided, 'no → remembered, never asked again');

// ── one LolaDesk number, each salon its own Lola ──
T.conversations = []; T.platform_settings = T.platform_settings.filter((x) => !/^(wa_seen|owner_salon)/.test(x.key));
const turns = []; const mine = { ...quiet, owner: async (t, text) => { turns.push([t.id, text]); } };
const wrote = (from, text, channel = 'whatsapp') => handleCareText(c, { to: SPARE, from, text, channel }, mine);
const tickets = T.support_tickets.length;
r = await wrote(OWNER, 'How much did I make today?');
ok(r.handled === 'care_owner' && turns[0][0] === 't1' && T.support_tickets.length === tickets, 'an owner gets their own salon’s Lola, not a support ticket');
r = await wrote(GUEST, 'What does it cost?');
ok(r.handled === 'care_text' && turns.length === 1, 'someone else gets Customer Care and never a salon’s Lola');
await wrote(OWNER, 'cancel');
ok(turns.at(-1)[1] === 'cancel' && !(await import(P + 'lib/customer-care.js').then((m) => m.careOptedOut(c, OWNER))), '“cancel” on WhatsApp answers Lola; it does not unsubscribe');
r = await handleCareText(c, { to: SPARE, from: OWNER, text: 'hi', channel: 'whatsapp' }, { ...quiet, owner: async () => { throw new Error('down'); } });
ok(r.handled === 'care_text', 'if their Lola fails, Customer Care still answers');
T.tenants.push({ id: 't2', name: 'Shine', phone_number: '+13055550200', operator_phone: OWNER, created_at: '2099-01-01T00:00:00Z' });
turns.length = 0; sent.length = 0;
r = await wrote(OWNER, 'Who is next?');
ok(r.handled === 'care_which_salon' && /Which salon\?\n1\. Glow.*\n2\. Shine/.test(sent.at(-1).text) && !turns.length, 'two salons on one cell → Lola asks which, and answers nothing yet');
await wrote(OWNER, '2');
ok(turns[0][0] === 't2' && turns[0][1] === 'Who is next?', 'picks 2 → that salon’s Lola answers the original question');
await wrote(OWNER, 'and after that?');
ok(turns[1][0] === 't2', 'she remembers the salon');
r = await wrote(OWNER, 'switch salon'); await wrote(OWNER, '1'); await wrote(OWNER, 'Who is next?');
ok(r.handled === 'care_which_salon' && turns.at(-1)[0] === 't1', '“switch salon” changes it');
r = await wrote(OWNER, 'Who is next?', 'sms');
ok(r.handled === 'care_text' && turns.at(-1)[0] === 't1' && turns.length === 3, 'by plain text a shared cell gets no salon data (a text’s sender can be faked)');
T.tenants.pop();
await pw.saveOwnerWhatsApp(c, 't1', { on: true, phone: OWNER });
sent.length = 0;
r = await notifyOwner(T.tenants[0], 'Maya · text: "hi"', { email: false });
ok(r.whatsapp && sent.length === 1 && sent[0].from === SPARE && /^Glow\n/.test(JSON.stringify(sent[0]).includes('"Glow') ? (sent[0].text || sent[0].whatsapp_message?.text?.body || '') : ''), 'client messages come in the same chat, with the salon’s name');
await pw.saveOwnerWhatsApp(c, 't1', { on: false });
sent.length = 0;
r = await notifyOwner(T.tenants[0], 'Maya · text: "hi"', { email: false });
ok(sent.length === 1 && sent[0].from === SALON, 'an owner who said no still hears it from the salon’s own line');
const { routeOwnerIntent } = await import(P + 'lib/owner-intents.js');
ok(routeOwnerIntent('tell support my texts are not arriving')?.tool === 'contact_support', '“tell support …” goes to the LolaDesk team');
// ── Meta's WhatsApp-only number (+1 555…): not a Telnyx phone number, so nothing about it can be taken for granted ──
T.platform_settings = T.platform_settings.filter((x) => x.key !== 'platform_whatsapp'); numbers = [CARE, SALON, META]; hook = { webhook_url: 'https://someone-else.example/wa', webhook_enabled: true };
r = await wa.ensureWabaWebhook('w1');
ok(!r.ok && r.reason === 'goes_elsewhere' && hook.webhook_url.includes('someone-else'), 'the nightly check never replaces an address someone else set');
r = await wa.choosePlatformNumber(c, META);
ok(r.ok && r.messaging_profile.whatsapp_only && r.webhook.ok && /\/api\/telnyx-sms$/.test(hook.webhook_url) && hook.webhook_enabled === true, '“Use for LolaDesk” points its WhatsApp messages at Lola');
let line = await pw.platformWhatsApp(c);
ok(line.number === META && line.hears && line.sends && line.ready && !line.problem, 'and it shows as fully connected');
const saves = hookSaves; await wa.syncWhatsApp(c, { force: true }); ok(hookSaves === saves, 'checking again changes nothing');
numbers = [CARE, SALON];
const { handleVerifiedText } = await import(P + 'telnyx-sms.js');
const arrive = async (id, body, to = META) => { let out; const res = { status: () => res, json: (o) => { out = o; return res; }, setHeader() {}, end: () => res }; await handleVerifiedText({ data: { id: 'e' + id, event_type: 'message.received', payload: { id, type: 'WHATSAPP', from: { phone_number: GUEST }, to, body } } }, res, { signed: true }); return out; };
sent.length = 0;
r = await arrive('wa1', { type: 'text', text: { body: 'How much is LolaDesk?' } });
const back = sent.find((x) => x.to === GUEST);
ok(r.handled === 'care_text' && back?.from === META && back.type === 'WHATSAPP' && back.messaging_profile_id === 'mp-lola', 'a real WhatsApp message arrives → Lola answers from the same number, with the messaging profile Telnyx needs');
ok(JSON.stringify([T.messages, T.support_tickets, T.conversations]).includes('How much is LolaDesk?') , 'and she read the words');
sent.length = 0;
for (const type of ['edit', 'revoke', 'reaction']) await arrive('wa-' + type, { type, [type]: {} });
ok(!sent.length, 'edits, deletions and reactions get no answer');
await wa.syncTemplateStatuses(c); await pw.saveOwnerWhatsApp(c, 't1', { on: true, phone: OWNER });
T.platform_settings = T.platform_settings.filter((x) => !x.key.startsWith('wa_seen')); T.messages = []; T.conversations = []; T.support_tickets = []; sent.length = 0;
r = await notifyOwner(T.tenants[0], 'Your payment did not go through.', { email: false, platform: true });
ok(sent.at(-1)?.whatsapp_message?.type === 'template' && sent.at(-1).messaging_profile_id === 'mp-lola', 'notices by template carry the profile too');
process.exit(fails ? 1 : 0);
