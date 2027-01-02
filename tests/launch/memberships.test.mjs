// Paid client memberships + the register + the full Square history. Money only to the salon; a client is never
// charged twice; benefits come off by themselves; a membership is never mistaken for the salon's LolaDesk plan.
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
Object.assign(process.env, { SUPABASE_URL: 'https://fake.supabase.co', SUPABASE_SERVICE_KEY: 'k', TELNYX_API_KEY: 'k', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_a', APP_URL: 'https://www.loladesk.com', PAYMENTS_FEE_PERCENT: '3', PAYMENTS_FEE_CENTS: '30', INTEGRATION_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), SQUARE_ENV: 'production' });
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.log('FAIL', m); } else console.log('ok  ', m); };
const DAY = 864e5, sec = (d) => Math.floor((Date.now() + d * DAY) / 1000);
const calls = [], sms = []; let decline = false, flaky = 0, seq = 0; const SUB = {}, keys = {};
let square = null;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url), J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });
  if (u.startsWith('https://connect.squareup.com')) return J(square(new URL(u), init));
  if (u.includes('api.stripe.com')) {
    const path = u.replace('https://api.stripe.com/v1', ''), method = init.method || 'GET', body = decodeURIComponent(String(init.body || '')), key = init.headers?.['Idempotency-Key'];
    calls.push({ path, method, body, key });
    if (path === '/checkout/sessions') return J({ id: 'cs_' + ++seq, url: 'https://checkout.stripe.com/c/' + seq });
    if (path.startsWith('/subscriptions/')) { const s = SUB[path.split('/')[2].split('?')[0]]; if (method === 'DELETE') s.status = 'canceled'; if (/cancel_at_period_end=true/.test(body)) s.cancel_at_period_end = true; if (/cancel_at_period_end=false/.test(body)) s.cancel_at_period_end = false; return J(s); }
    if (path.startsWith('/setup_intents/')) return J({ id: 'seti', payment_method: 'pm_new' });
    if (path === '/payment_intents') {
      if (flaky > 0) { flaky--; return J({ error: { message: 'timeout', type: 'api_error' } }, 500); }
      if (decline) return J({ error: { message: 'declined', type: 'card_error', code: 'card_declined' } }, 402);
      if (key && keys[key]) return J(keys[key]);
      const pi = { id: 'pi_' + ++seq, status: /card_present/.test(body) ? 'requires_payment_method' : 'succeeded' }; if (key) keys[key] = pi; return J(pi);
    }
    if (path === '/payment_links') return J({ id: 'plink_' + ++seq, url: 'https://buy.stripe.com/' + seq });
    if (path.startsWith('/terminal/readers')) return J({ id: 'tmr_1', metadata: { tenant_id: T.tenants[0].id }, data: [{ id: 'tmr_1', metadata: { tenant_id: T.tenants[0].id }, status: 'online' }] });
    return J({ id: 'x' });
  }
  if (u.includes('/v2/messages')) { sms.push(JSON.parse(init.body)); return J({ data: { id: 'm' + sms.length } }); }
  return J({ data: [] });
};
const { T } = await import('./fake-supabase.mjs');
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TID = id(1), OTHER = id(2), BLOW = id(11), CUT = id(12), ANA = id(21), BK = id(31);
T.tenants = [{ id: TID, name: 'MMA Salon', slug: 'mma', plan: 'pro', subscription_status: 'active', stripe_subscription_id: 'sub_loladesk', phone_number: '+13055550100' }, { id: OTHER, name: 'Other', slug: 'other', phone_number: '+13055550200' }];
T.tenant_users = [{ user_id: 'u1', tenant_id: TID, role: 'owner' }, { user_id: 'u2', tenant_id: OTHER, role: 'owner' }, { user_id: 'u3', tenant_id: TID, role: 'stylist' }];
globalThis.__uuids = true;
globalThis.__authUsers = { t1: { id: 'u1', email: 'o@x.com' }, t2: { id: 'u2', email: 'p@x.com' }, t3: { id: 'u3', email: 's@x.com' } };
T.services = [{ id: BLOW, tenant_id: TID, name: 'Blowout', price: 50, is_active: true }, { id: CUT, tenant_id: TID, name: 'Haircut', price: 100, is_active: true }];
T.clients = [{ id: ANA, tenant_id: TID, first_name: 'Ana', last_name: 'Lopez', name: 'Ana Lopez', phone: '+13055551111', lifetime_value: 10, status: 'active', preferences: {} }];
T.bookings = [{ id: BK, tenant_id: TID, client_id: ANA, service_id: CUT, status: 'confirmed', start_time: new Date().toISOString(), total_amount: 100 }];
T.deposits = [{ id: 'd1', tenant_id: TID, booking_id: BK, amount: 25, status: 'paid' }];
T.stripe_connect_accounts = [{ tenant_id: TID, stripe_account_id: 'acct_salon', charges_enabled: true }];
T.client_cards = [{ id: 'cc', tenant_id: TID, client_id: ANA, stripe_customer_id: 'cus_ana', payment_method_id: 'pm_ana', status: 'active', last4: '4242', brand: 'visa' }];
for (const k of ['pos_transactions', 'membership_plans', 'client_memberships', 'membership_uses', 'payments', 'billing_events', 'usage_events', 'messages', 'conversations', 'opt_outs', 'tenant_numbers', 'integrations', 'platform_settings', 'public_rate_hits', 'booking_settings', 'client_memories', 'client_notes', 'staff', 'salon_sales', 'salon_sale_items', 'salon_payouts', 'salon_payout_entries']) T[k] = [];
const P = new URL('../../api/', import.meta.url).href;
const mod = async (p) => (await import(P + p)).default;
const run = async (p, { method = 'POST', body = {}, query = {}, token = 't1' } = {}) => { const h = await mod(p); return new Promise((resolve) => { const res = { statusCode: 200, headers: {}, setHeader() {}, status(s) { this.statusCode = s; return this; }, json(d) { resolve({ s: this.statusCode, ...d }); }, end(d) { resolve({ s: this.statusCode, raw: d }); } }; h({ method, body, query, headers: token ? { authorization: 'Bearer ' + token } : {}, url: '/' }, res); }); };
const event = async (type, object, evId = 'evt_' + ++seq) => { const raw = JSON.stringify({ id: evId, object: 'event', type, data: { object } }), t = Math.floor(Date.now() / 1000); const sig = `t=${t},v1=${crypto.createHmac('sha256', 'whsec_a').update(`${t}.${raw}`).digest('hex')}`; const h = await mod('stripe-webhook.js'); const req = Readable.from([Buffer.from(raw)]); req.method = 'POST'; req.headers = { 'stripe-signature': sig }; return new Promise((resolve) => { const res = { statusCode: 200, setHeader() {}, status(s) { this.statusCode = s; return this; }, json() { resolve(this.statusCode); }, end() { resolve(this.statusCode); } }; h(req, res); }); };
const item = (s, qty = 1) => ({ id: 'svc:' + s.id, name: s.name, kind: 'service', qty, price_cents: s.price * 100 });
const [blow, cut] = T.services, shampoo = { id: 'prd:1', name: 'Shampoo', kind: 'product', qty: 1, price_cents: 4000 };

// ── The owner makes a plan ──
let r = await run('memberships.js', { body: { action: 'save_plan', name: 'Blow Club', price: '$99', included: [] } });
ok(r.s === 400 && /benefit/.test(r.error), 'a plan with no benefit is refused, in plain words');
r = await run('memberships.js', { body: { action: 'save_plan', name: 'Blow Club', price: '$99', included: [{ service_id: BLOW, qty: 2 }, { service_id: id(99), qty: 5 }], service_discount_pct: 10, product_discount_pct: 15 } });
const plan = T.membership_plans[0];
ok(r.ok && plan.price_cents === 9900 && plan.included.length === 1 && plan.tenant_id === TID, 'plan saved; a service that isn’t this salon’s is left out');
ok((await run('memberships.js', { method: 'GET', token: 't3' })).s === 403 && (await run('memberships.js', { method: 'GET', token: null })).s === 401, 'stylists and strangers can’t open memberships');
ok((await run('memberships.js', { token: 't2', body: { action: 'retire_plan', id: plan.id } })).s === 404 && plan.active !== false, 'another salon can’t touch the plan');

// ── A client joins ──
plan.active = true;
r = await run('membership.js', { method: 'GET', query: { s: 'mma' }, token: null });
ok(r.ok && r.plans[0].price === '$99/month' && !JSON.stringify(r).includes('acct_'), 'the public page shows the plan');
r = await run('membership.js', { token: null, body: { action: 'join', s: 'mma', plan_id: plan.id, name: 'Ana Lopez', phone: '(305) 555-1111' } });
ok(r.s === 400 && !calls.length, 'no agreement to automatic payments → nothing starts');
r = await run('membership.js', { token: null, body: { action: 'join', s: 'mma', plan_id: plan.id, name: 'Ana Lopez', phone: '(305) 555-1111', agree: true } });
if (!r.url) console.log('JOIN', r);
const cs = calls.find((x) => x.path === '/checkout/sessions'), M = T.client_memberships[0];
ok(r.url && /mode=subscription/.test(cs.body) && /transfer_data\]\[destination\]=acct_salon/.test(cs.body) && /on_behalf_of\]=acct_salon/.test(cs.body) && /application_fee_percent\]=3\.3/.test(cs.body) && /unit_amount\]=9900/.test(cs.body), 'Stripe page: $99/month to the salon’s account, LolaDesk’s fee taken out');
ok(!/cus_ana/.test(cs.body), 'a typed phone number never opens that client’s saved card');
SUB.sub_1 = { id: 'sub_1', status: 'active', customer: 'cus_m', start_date: sec(0), current_period_end: sec(30), latest_invoice: 'in_9' };
const md = { kind: 'client_membership', tenant_id: TID, membership_id: M.id };
ok((await event('customer.subscription.created', { id: 'sub_1', status: 'active', metadata: md })) === 200 && T.client_memberships[0].status === 'pending', 'Stripe’s events in any order: the early one changes nothing');
await event('checkout.session.completed', { id: 'cs', mode: 'subscription', subscription: 'sub_1', customer: 'cus_m', metadata: md });
ok(M.status === 'active' && M.client_id === ANA && M.stripe_subscription_id === 'sub_1' && T.clients.length === 1, 'paid → member, tied to the client she already was');
ok(T.tenants[0].plan === 'pro' && T.tenants[0].stripe_subscription_id === 'sub_loladesk', 'the salon’s own LolaDesk plan is untouched');
const welcome = sms.find((x) => x.to === '+13055551111'); ok(welcome && /Welcome to Blow Club/.test(welcome.text) && welcome.from === '+13055550100' && /membership\?m=/.test(welcome.text), 'welcome text from the salon’s line, with her page');
await event('checkout.session.completed', { id: 'cs', mode: 'subscription', subscription: 'sub_1', metadata: md });
ok(sms.filter((x) => /Welcome/.test(x.text)).length === 1, 'the same event twice → one welcome');
await event('invoice.paid', { id: 'in_1', subscription: 'sub_1', amount_paid: 9900, payment_intent: 'pi_m1', lines: { data: [{ period: { end: sec(30) } }] } });
ok(T.payments.some((p) => p.stripe_id === 'pi_m1' && p.sub_kind === 'membership' && p.amount === 9900 && p.client_id === ANA), 'the payment shows in the salon’s payments');
const before = sms.length; r = await run('membership.js', { token: null, body: { action: 'join', s: 'mma', plan_id: plan.id, name: 'X Y', phone: '3055551111', agree: true } });
ok(r.s === 409 && !r.url && !JSON.stringify(r).includes('k=') && sms.length === before + 1 && sms.at(-1).to === '+13055551111', 'already a member: her page goes to her phone, never to the screen');

// ── At checkout ──
const quote = (b) => run('pos/quote.js', { body: b });
r = await quote({ items: [item(blow), item(cut), shampoo], client_id: ANA, tip_cents: 1000 });
ok(r.quote.subtotal_cents === 19000 && r.quote.discount_cents === 5000 + 1000 + 600 && r.quote.total_cents === 13400, 'one blowout free, 10% off the haircut, 15% off shampoo, tip on top → $134');
r = await quote({ items: [item(blow, 3)], client_id: ANA }); ok(r.quote.discount_cents === 10000 + 500, 'three blowouts: two included, the third 10% off');
ok((await run('pos/quote.js', { token: 't2', body: { items: [item(blow)], client_id: ANA } })).quote.discount_cents === 0, 'her membership means nothing at another salon');
const S1 = id(101);
r = await run('pos/cash.js', { body: { sale_id: S1, payment_method: 'covered', client: { id: ANA }, items: [item(blow)], total_cents: 0 } });
ok(r.ok && T.pos_transactions[0].status === 'paid' && T.membership_uses.length === 1, 'an included visit: nothing to pay, one visit used');
await run('pos/cash.js', { body: { sale_id: S1, payment_method: 'covered', client: { id: ANA }, items: [item(blow)], total_cents: 0 } });
ok(T.pos_transactions.length === 1 && T.membership_uses.length === 1, 'double tap → one sale, one visit');
r = await quote({ items: [item(blow)], client_id: ANA }); ok(r.quote.membership.left[0].left === 1, 'one blowout left this month');
r = await run('pos/cash.js', { body: { payment_method: 'cash', client: { id: ANA }, items: [item(cut)], total_cents: 10000 } });
ok(r.s === 409 && /\$90\.00/.test(r.error) && T.pos_transactions.length === 1, 'the screen’s total must match the server’s, or nothing is taken');

// ── Appointment → checkout with the deposit taken off ──
r = await quote({ booking_id: BK, items: [] });
ok(r.booking.client.id === ANA && r.booking.item.price_cents === 10000 && r.booking.deposit_cents === 2500, 'the appointment opens with client, service and deposit');
const S2 = id(102), sale2 = { sale_id: S2, payment_method: 'saved', client: { id: ANA }, booking_id: BK, items: [item(cut)], total_cents: 6500 };
flaky = 2; r = await run('pos/charge.js', { body: sale2 }); ok(r.uncertain && T.pos_transactions.find((x) => x.id === S2).status === 'pending', 'the bank doesn’t answer → not called paid, not called failed');
r = await run('pos/charge.js', { body: sale2 }); const pis = calls.filter((x) => x.path === '/payment_intents');
ok(r.ok && r.data.status === 'paid' && new Set(pis.map((x) => x.key)).size === 1 && /amount=6500/.test(pis.at(-1).body) && /acct_salon/.test(pis.at(-1).body), '$100 − 10% − $25 deposit = $65 on her saved card; the retry can’t charge twice');
ok(T.bookings[0].status === 'completed' && T.clients[0].last_service === 'Haircut' && T.clients[0].lifetime_value === 10 + 90, 'the appointment is completed and her card updated');
ok((await quote({ booking_id: BK, items: [item(cut)] })).quote.deposit_cents === 0, 'the deposit only counts once');
decline = true; r = await run('pos/charge.js', { body: { ...sale2, sale_id: id(103), booking_id: null, total_cents: 9000 } }); decline = false;
ok(r.s === 402 && r.retry && T.pos_transactions.find((x) => x.id === id(103)).status === 'failed', 'declined → said plainly, sale marked failed');
// ── Pay link ──
const n0 = sms.length; r = await run('pos/charge.js', { body: { sale_id: id(104), payment_method: 'link', client: { name: 'Bo Lee', phone: '305-555-2222' }, items: [item(cut)], total_cents: 10000, delivery: { phone: '305-555-2222' } } });
const ln = calls.find((x) => x.path === '/payment_links');
ok(r.ok && r.data.texted && sms.length === n0 + 1 && /\$100\.00/.test(sms.at(-1).text) && /acct_salon/.test(ln.body) && T.clients.some((x) => x.phone === '+13055552222'), 'pay link texted with the amount, money to the salon, new client kept');
await event('checkout.session.completed', { id: 'cs2', mode: 'payment', payment_status: 'paid', payment_link: r.data.stripe_id, payment_intent: 'pi_link', metadata: { kind: 'pos_link', sale_id: id(104), tenant_id: TID } });
ok(T.pos_transactions.find((x) => x.id === id(104)).status === 'paid' && !calls.some((x) => x.path === '/refunds'), 'paid link → sale paid (never mistaken for an unknown deposit)');
// ── Reader ──
r = await run('pos/charge.js', { body: { sale_id: id(105), payment_method: 'card', reader_id: 'tmr_1', items: [item(cut)], total_cents: 10000 } });
ok(r.ok && T.pos_transactions.find((x) => x.id === id(105)).stripe_id === r.data.stripe_id, 'reader sale is written down before the tap');
await event('payment_intent.succeeded', { id: r.data.stripe_id, amount: 10000, metadata: { pos_sale: 'true', tenant_id: TID, sale_id: id(105) } });
ok(T.pos_transactions.find((x) => x.id === id(105)).status === 'paid', 'tap → paid, even if nobody watches the screen');
T.stripe_connect_accounts[0].charges_enabled = false; r = await run('pos/charge.js', { body: { payment_method: 'link', items: [item(cut)], total_cents: 10000, delivery: { phone: '3055552222' } } }); T.stripe_connect_accounts[0].charges_enabled = true;
ok(r.s === 400 && /Turn on payments/.test(r.error), 'payments off → no charge at all (money never lands at LolaDesk)');
r = await run('pos/sales.js', { method: 'GET', query: { since: new Date(Date.now() - DAY).toISOString() } });
ok(r.totals.count === 4 && r.totals.total_cents === 26500 && r.totals.by.saved.cents === 6500, 'end of day adds up by way of payment');
// refund gives the visit back
T.pos_transactions[0].stripe_id = 'pi_v'; await event('charge.refunded', { payment_intent: 'pi_v', refunded: true, amount: 1, amount_refunded: 1 });
ok(!T.membership_uses.length, 'a refunded sale gives the visit back');

// ── Lola knows ──
const { clientStory } = await import(P + 'lib/client-brain.js'); const { db } = await import(P + 'lib/db.js'); const ML = await import(P + 'lib/memberships.js');
ok(/Blow Club member \(2 of 2 Blowout left this month/.test((await clientStory(db(), T.tenants[0], T.clients[0])).brief), 'Lola knows she’s a member and what’s left');
const { buildTenantVariables } = await import(P + 'lib/tenant-variables.js');
ok(/MEMBERSHIPS the salon sells: Blow Club, \$99\/month/.test((await buildTenantVariables(T.tenants[0])).knowledge) && !/MEMBERSHIPS/.test((await buildTenantVariables(T.tenants[1])).knowledge), 'on the phone she can explain the plan, only for the salon that sells it');
const { runOwnerTool } = await import(P + 'lib/owner-tools.js'); const { routeOwnerIntent } = await import(P + 'lib/owner-intents.js');
ok(routeOwnerIntent('how many members do I have')?.tool === 'membership_report' && routeOwnerIntent('cancel my loladesk membership')?.tool !== 'membership_report', 'the owner can just ask');
ok(/You have 1 member, worth \$99 a month/.test((await runOwnerTool({ tenant: T.tenants[0], name: 'membership_report', args: {} })).say), 'and gets the numbers');

// ── Failed payment, new card, cancel ──
SUB.sub_1.status = 'past_due'; const n1 = sms.length;
await event('invoice.payment_failed', { id: 'in_2', subscription: 'sub_1' }); await event('invoice.payment_failed', { id: 'in_2', subscription: 'sub_1' });
ok(M.status === 'past_due' && sms.slice(n1).filter((x) => x.to === '+13055551111').length === 1, 'card fails → benefits pause, one text however often Stripe retries');
r = await quote({ items: [item(blow)], client_id: ANA }); ok(r.quote.discount_cents === 0 && r.quote.membership.entitled === false, 'no benefits while unpaid');
ok(T.tenants[0].subscription_status === 'active', 'a client’s failed card never marks the salon as unpaid');
const sig = ML.memberSig(M.id), mine = (b, k = sig) => run('membership.js', { token: null, body: { m: M.id, k, ...b } });
ok((await mine({ action: 'cancel' }, 'forged')).s === 404 && M.status === 'past_due', 'a forged link does nothing');
ok((await mine({ action: 'card' })).url, 'her page opens Stripe to change the card');
await event('checkout.session.completed', { id: 'cs3', mode: 'setup', setup_intent: 'seti', metadata: { kind: 'membership_card', tenant_id: TID, membership_id: M.id } });
ok(calls.some((x) => x.path === '/subscriptions/sub_1' && /default_payment_method=pm_new/.test(x.body)) && calls.some((x) => x.path === '/invoices/in_9/pay'), 'new card saved and the waiting payment tried right away');
SUB.sub_1.status = 'active'; await event('invoice.paid', { id: 'in_2', subscription: 'sub_1', amount_paid: 9900, payment_intent: 'pi_m2', lines: { data: [{ period: { end: sec(30) } }] } });
ok(M.status === 'active', 'paid → benefits back');
r = await mine({ action: 'cancel' }); ok(r.ok && M.status === 'canceling' && (await quote({ items: [item(blow)], client_id: ANA })).quote.discount_cents === 5000, 'cancelling keeps what’s paid for');
r = await mine({ action: 'resume' }); ok(M.status === 'active', 'she can change her mind');
await event('customer.subscription.deleted', { id: 'sub_1', metadata: md }); ok(M.status === 'canceled' && T.tenants[0].subscription_status === 'active' && (await quote({ items: [item(blow)], client_id: ANA })).quote.discount_cents === 0, 'ended → no benefits; the salon’s plan untouched');
const ms = (a, b) => ML.monthStart(a, Date.parse(b)).toISOString().slice(0, 10);
ok(ms('2026-01-31T10:00:00Z', '2026-02-28T12:00:00Z') === '2026-02-28' && ms('2026-01-31T10:00:00Z', '2026-03-30T12:00:00Z') === '2026-02-28' && ms('2026-01-15T10:00:00Z', '2026-06-14T12:00:00Z') === '2026-05-15', 'visits renew monthly from the join day, short months too');

// ── Square: every client, full history, no duplicates ──
const SQ = 2300, cust = Array.from({ length: SQ }, (_, i) => ({ id: 'Q' + i, given_name: 'C' + i, phone_number: '+1786' + String(2000000 + i) })); cust.push({ id: 'QDUP', given_name: 'Twin', phone_number: cust[0].phone_number });
const pay = [[40, 'Q1', 80], [500, 'Q1', 100], [900, 'Q1', 100], [1200, 'Q2', 300]].map(([d, c, a], i) => ({ id: 'SP' + i, status: 'COMPLETED', created_at: new Date(Date.now() - d * DAY).toISOString(), amount_money: { amount: a * 100 }, customer_id: c }));
square = (u, init) => { const q = u.searchParams, p = u.pathname; if (p === '/v2/locations') return { locations: [{ id: 'L', status: 'ACTIVE', timezone: 'America/New_York' }] };
  if (p === '/v2/customers') { const s = Number(q.get('cursor') || 0); return { customers: cust.slice(s, s + 100), ...(s + 100 < cust.length ? { cursor: String(s + 100) } : {}) }; }
  if (p === '/v2/payments') return { payments: pay.filter((x) => x.created_at >= q.get('begin_time') && x.created_at < q.get('end_time')) }; return {}; };
// the real database answers 1,000 rows at most per read
const { createClient } = await import('./fake-supabase.mjs'); const Qp = Object.getPrototypeOf(createClient().from('x')), run0 = Qp.run; Qp.range = function (a, b) { this._r = [a, b]; return this; };
Qp.run = function () { const o = run0.call(this); if (this.op === 'select' && Array.isArray(o.data)) { const [a, b] = this._r || [0, 999]; o.data = o.data.slice(a, Math.min(b + 1, a + 1000)); } return o; };
const SD = await import(P + 'lib/square-data.js');
const integ = { id: 'i', tenant_id: TID, provider: 'square', status: 'connected', access_token: 'tok', expires_at: new Date(Date.now() + 25 * DAY).toISOString(), metadata: { location_id: 'L', tz: 'America/New_York', scopes: ['PAYMENTS_READ', 'ORDERS_READ', 'CUSTOMERS_READ'] } };
const had = T.clients.length; r = await SD.syncEverything(db(), integ, { budgetMs: 60000 });
ok(r.clients?.created === SQ && T.clients.length === had + SQ && r.clients.shared === 1, `all ${SQ} Square clients came over; two profiles with one phone stay one client`);
const q1 = () => T.clients.find((x) => x.preferences?.square_id === 'Q1'), q2 = T.clients.find((x) => x.preferences?.square_id === 'Q2');
ok(r.history?.done && q1().lifetime_value === 280 && q1().visit_count === 3 && q2.lifetime_value === 300 && Math.abs(Date.parse(q2.last_visit) - (Date.now() - 1200 * DAY)) < 2 * DAY, 'years of history: $280 over 3 visits; a client last seen 3 years ago shows it');
r = await SD.syncEverything(db(), integ, { now: Date.now() + DAY, budgetMs: 60000 });
ok(T.clients.length === had + SQ && q1().lifetime_value === 280 && q1().visit_count === 3, 'the next day: nobody added twice, nothing counted twice');
await SD.syncEverything(db(), integ, { now: Date.now() + 400 * DAY, budgetMs: 60000 });
ok(q1().lifetime_value === 280 && q1().visit_count === 3, 'a year later, the same: still $280');
console.log(fails ? `\n${fails} FAILED` : '\nALL PASS'); process.exit(fails ? 1 : 0);
