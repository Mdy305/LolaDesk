// LolaDesk's own WhatsApp: it reaches salon owners and answers support — never mixed up with a salon's number.
process.env.SUPABASE_URL = 'https://fake.supabase.co'; process.env.SUPABASE_SERVICE_KEY = 'k'; process.env.TELNYX_API_KEY = 'tk'; process.env.TELNYX_MESSAGING_PROFILE_ID = 'mp-lola';
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.log('FAIL', m); } else console.log('ok  ', m); };
const CARE = '+17625550243', SALON = '+13055550100', SPARE = '+19295550001', OWNER = '+13055559999', GUEST = '+13055558888';
let numbers = [CARE, SALON, SPARE], live = [], refuse = false; const sent = [], made = [];
globalThis.fetch = async (url, init = {}) => {
  const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });
  const u = new URL(String(url)), m = init.method || 'GET'; let b = null; try { b = JSON.parse(init.body); } catch { /* none */ }
  if (u.hostname !== 'api.telnyx.com') return J({ data: [] });
  const p = u.pathname.replace('/v2', '');
  if (p === '/whatsapp/business_accounts') return J({ data: [{ id: 'w1', name: 'LolaDesk', status: 'ACTIVE' }] });
  if (p === '/whatsapp/phone_numbers') return J({ data: numbers.map((n) => ({ phone_number: n })) });
  if (p === '/whatsapp/message_templates') { if (m === 'POST') { made.push(b.name); const t = { id: 'tp-' + b.name, name: b.name, language: b.language, category: b.category, status: 'PENDING' }; live.push(t); return J({ data: t }); } return J({ data: live }); }
  if (p === '/phone_numbers/actions/verify_ownership') return J({ data: { found: b.phone_numbers.map((n) => ({ phone_number: n, id: 'pn' + n.slice(-4) })) } });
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
ok(sent.length === 1 && sent[0].from === SALON, 'a client’s message still comes from the salon’s own line');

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
process.exit(fails ? 1 : 0);
