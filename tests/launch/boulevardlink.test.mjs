// A Boulevard booking link, no keys: menu + team in, real open times live, and the client confirms on the salon's page.
process.env.SUPABASE_URL = 'https://fake.supabase.co'; process.env.SUPABASE_SERVICE_KEY = 'k'; process.env.TELNYX_API_KEY = 'tk';
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.log('FAIL', m); } else console.log('ok  ', m); };
const { T } = await import('./fake-supabase.mjs');
const { createClient } = await import('@supabase/supabase-js');
const link = await import('../../api/lib/connectors/boulevard-link.js');
const { syncFromLink, syncLinkedMenus } = await import('../../api/lib/menu-sync.js');
const live = await import('../../api/lib/live-booking.js');
const { SKILLS } = await import('../../api/lola-tools.js');
const c = createClient(), URL1 = 'https://www.joinblvd.com/b/glow/widget#/visit-type';
const day = new Date(Date.now() + 9 * 864e5).toISOString().slice(0, 10), next = new Date(Date.now() + 11 * 864e5).toISOString().slice(0, 10);
const V = (id, n, d, p) => ({ id: id + n, duration: d, price: p, staff: { id: 'st' + n, firstName: n, lastName: '', displayName: n } });
const I = (id, name, min, max, lo, hi, v) => ({ __typename: 'CartAvailableBookableItem', id, name, disabled: false, listDurationRange: { min, max }, listPriceRange: { min: lo, max: hi }, staffVariants: v });
let cats = [{ name: 'COLOR', disabled: false, availableItems: [I('s1', 'Balayage | Full', 90, 125, 40000, 50000, [V('a', 'Meddy', 90, 50000), V('a', 'Jen', 125, 40000)])] },
  { name: 'TREATMENT', disabled: false, availableItems: [I('s2', 'Hair Botox', 30, 30, 15000, 15000, [V('b', 'Meddy', 30, 15000)])] },
  { name: 'MEN', disabled: false, availableItems: [I('s3', 'Hair Botox', 65, 65, 7500, 7500, [V('c', 'Jen', 65, 7500)])] },
  { name: 'PRODUCTS', disabled: false, availableItems: [{ __typename: 'CartAvailablePurchasableItem', id: 'p1', name: 'Shampoo' }] }];
let locs = [{ id: 'L1' }], down = false; const ops = [], texts = [];
globalThis.fetch = async (u, init = {}) => {
  u = String(u); const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s });
  if (/api\.telnyx/.test(u)) { texts.push(JSON.parse(init.body || '{}')); return json({ data: { id: 'm1' } }); }
  if (!/^https:\/\/www\.joinblvd\.com\//.test(u)) throw new Error('unexpected host ' + u);
  if (down) return new Response('down', { status: 503 });
  if (/\/widget/.test(u)) return new Response(`<meta name="blvd::currentBusiness" content="${encodeURIComponent(JSON.stringify({ id: 'BIZ', name: 'Glow', locations: locs }))}" />`);
  const q = JSON.parse(init.body); ops.push(q.query.match(/(query|mutation) (\w+)/)[2]);
  if (/reserve|checkout|captcha/i.test(q.query)) throw new Error('must never reserve or check out');
  if (/createCart/.test(q.query)) return json({ data: { createCart: { cartToken: 'tok' } } });
  if (/query Menu/.test(q.query)) return json({ data: { cart: { location: { tz: 'America/New_York' }, availableCategories: cats } } });
  if (/mutation Pick/.test(q.query)) return json({ data: { cartAddSelectedBookableItem: { cart: { id: 'x' } } } });
  if (/query Dates/.test(q.query)) return json({ data: { cartBookableDates: [{ date: next }] } });
  return json({ data: { cartBookableTimes: q.variables.d === day || q.variables.d === next ? ['12:00', '13:15', '16:30'].map((t) => ({ id: t, startTime: `${q.variables.d}T${t}:00-05:00` })) : [] } });
};
ok(link.slugFrom(URL1) === 'glow' && !link.slugFrom('https://evil.com/b/glow/widget') && !link.slugFrom('https://www.joinblvd.com.evil.com/b/x') && !link.slugFrom('http://www.joinblvd.com/b/x'), 'only a real Boulevard booking link is opened');
const menu = await link.readMenu(URL1);
ok(menu.services.length === 3 && menu.services[0].name === 'Balayage – Full' && menu.services[0].price === 400 && menu.services[0].minutes === 125, 'menu read: cents → dollars, longest length when no stylist is chosen, products left out');
ok(menu.services[2].name === 'Hair Botox (Men)', 'two services with one name are told apart');

const TID = 'tl'; const tenant = { id: TID, name: 'Glow', booking_url: URL1, services: [], phone_number: '+13055550100' };
T.tenants = [tenant]; T.services = [{ id: 'old', tenant_id: TID, name: 'Mystery Wrap', duration_minutes: 60, active_duration_1_min: 45, price: 50, is_active: true }, { id: 'bk', tenant_id: TID, name: 'Brow Tint', duration_minutes: 60, price: 20, is_active: true }];
T.staff = []; T.staff_services = []; T.staff_schedules = []; T.provider_mappings = []; T.integrations = []; T.clients = []; T.booking_settings = [{ tenant_id: TID, timezone: 'America/New_York', metadata: {} }];
T.bookings = [{ id: 'f1', tenant_id: TID, service_id: 'bk', status: 'confirmed', start_time: new Date(Date.now() + 5 * 864e5).toISOString() }];
const snap = JSON.stringify([T.services, T.staff]);
let r = await syncFromLink(c, tenant, { dryRun: true, retire: true });
ok(r.ok && r.added.length === 3 && r.hidden.join() === 'Mystery Wrap' && JSON.stringify([T.services, T.staff]) === snap, 'preview: shows everything, saves nothing');
r = await syncFromLink(c, tenant, { retire: true });
const svc = (n) => T.services.find((s) => s.name === n), stf = (n) => T.staff.find((s) => s.name === n);
const lk = (s, v) => T.staff_services.find((l) => l.staff_id === stf(s)?.id && l.service_id === svc(v)?.id);
ok(svc('Mystery Wrap').is_active === false && svc('Brow Tint').is_active === true, 'hidden on request — but never one a client is booked for');
ok(lk('Meddy', 'Balayage – Full')?.custom_duration_minutes === 90 && lk('Meddy', 'Balayage – Full')?.custom_price === 500 && lk('Jen', 'Balayage – Full')?.custom_duration_minutes === null, 'each stylist keeps their own time and price');
ok(!lk('Jen', 'Hair Botox') && lk('Jen', 'Hair Botox (Men)'), 'stylists only get what they do');
const jenMen = cats[2].availableItems[0].staffVariants;
cats[0].availableItems[0].staffVariants[0].duration = 100; cats[2].availableItems[0].staffVariants = []; lk('Jen', 'Balayage – Full').custom_price = 450;
r = await syncLinkedMenus(c);
ok(r.synced === 1 && lk('Meddy', 'Balayage – Full').custom_duration_minutes === 100, 'the nightly sync brings a stylist’s new time');
ok(!lk('Jen', 'Hair Botox (Men)') && lk('Jen', 'Balayage – Full').custom_price === 450, 'a dropped service goes; a price the owner set stays');

cats[2].availableItems[0].staffVariants = jenMen;
const lp = await live.liveProviderFor(TID);
ok(lp?.provider === 'boulevard_link', 'Lola checks the salon’s Boulevard page, with no keys');
r = await SKILLS.check_availability(tenant, { service: 'balayage', date: day, time: '12:00 PM', stylist: 'Meddy' });
ok(r.exact && r.source === 'boulevard_link' && /12 PM/.test(r.speak), 'open in Boulevard → yes: ' + r.speak);
r = await SKILLS.check_availability(tenant, { service: 'hair botox', date: day, stylist: 'Jen' });
ok(r.service === 'Hair Botox (Men)' && !/isn't showing/.test(r.speak), 'a service listed twice → the one that stylist does');
r = await SKILLS.check_availability(tenant, { service: 'balayage', date: day, time: '2:00 PM' });
ok(!r.exact && r.slots.length === 3 && /1:15 PM/.test(r.speak), 'not open → Boulevard’s own times: ' + r.speak);
r = await SKILLS.check_availability(tenant, { service: 'balayage', date: new Date(Date.now() + 10 * 864e5).toISOString().slice(0, 10) });
ok(r.rolled_days === 1 && r.slots[0].startsWith(next), 'a full day → the next open day');
const B = { service: 'balayage', date: day, time: '12:00 PM', stylist: 'Meddy', client_name: 'Ana Cruz', client_phone: '+13055550199', no_email: true, channel: 'web', collect_details: true };
const nb = T.bookings.length; r = await SKILLS.book_appointment(tenant, B);
ok(r.booked === false && r.link === URL1 && /not booked until/.test(r.speak) && /with Meddy/.test(r.speak), 'booking: the link, and she says it isn’t booked yet: ' + r.speak);
ok(T.bookings.length === nb, 'no phantom booking in LolaDesk');
r = await SKILLS.book_appointment(tenant, { ...B, time: '2:00 PM' });
ok(r.booked === false && r.conflict && r.slots.length, 'a time that’s gone → other times, no link');
T.booking_settings[0].metadata = { lola_booking: 'loladesk' };
ok((await live.liveProviderFor(TID)) === null, 'the owner’s choice of LolaDesk’s calendar is respected');
T.booking_settings[0].metadata = {}; down = true; link.forgetLinks();
r = await SKILLS.book_appointment(tenant, B);
ok(r.booked === false && r.link === URL1 && /not booked until/.test(r.speak) && T.bookings.length === nb, 'Boulevard down → the link, and still nothing claimed or booked');
ok((await syncFromLink(c, tenant)).ok === false && svc('Hair Botox').is_active, 'a failed read changes nothing');
down = false; link.forgetLinks(); locs = [{ id: 'L1' }, { id: 'L2' }];
ok((await live.liveProviderFor(TID)) === null && (await syncFromLink(c, tenant)).error === 'many_locations', 'several locations → asks, never guesses');
ok(!ops.some((o) => /reserve|checkout/i.test(o)), 'nothing was ever reserved in Boulevard');
process.exit(fails ? 1 : 0);
