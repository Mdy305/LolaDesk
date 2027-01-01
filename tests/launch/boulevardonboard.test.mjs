// Onboarding syncs a salon's Boulevard by itself — from a link typed in, or only found on its website — for every salon.
process.env.SUPABASE_URL = 'https://fake.supabase.co'; process.env.SUPABASE_SERVICE_KEY = 'k'; process.env.TELNYX_API_KEY = 'tk'; process.env.CRON_SECRET = 'cs';
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.log('FAIL', m); } else console.log('ok  ', m); };
const { T } = await import('./fake-supabase.mjs');
const c = (await import('@supabase/supabase-js')).createClient();
const P = new URL('../../api/', import.meta.url).href;
const { ensureBookingBaseline } = await import(P + 'lib/booking-seed.js');
const { learnBusiness } = await import(P + 'lib/business-learn.js');
const { autoSync, syncLinkedMenus } = await import(P + 'lib/menu-sync.js');
const link = await import(P + 'lib/connectors/boulevard-link.js');
const { bookingMode } = await import(P + 'lib/link-booking.js');

const V = (n, d, p) => ({ id: 'v' + n + d, duration: d, price: p, staff: { id: 'st' + n, displayName: n } });
const I = (id, name, d, p, v) => ({ __typename: 'CartAvailableBookableItem', id, name, disabled: false, listDurationRange: { min: d, max: d }, listPriceRange: { min: p, max: p }, staffVariants: v });
const full = () => [I('s1', 'French Balayage', 90, 50000, [V('Meddy', 90, 50000)]), I('s2', 'Gloss', 30, 9500, [V('Meddy', 30, 9500), V('Jen', 45, 8000)])];
const free = () => I('s0', 'Consultation', 15, 0, [V('Jen', 15, 0)]);
let items = full(), down = false;
const filler = 'We are a color studio in Miami Beach with a small team of stylists who love what they do. '.repeat(5);
const html = (body) => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
const json = (d) => new Response(JSON.stringify(d), { status: 200, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url)), host = u.hostname.replace(/^www\./, '');
  if (host === 'joinblvd.com') {
    if (down) return new Response('x', { status: 503 });
    if (u.pathname.endsWith('/widget')) return html(`<meta name="blvd::currentBusiness" content="${encodeURIComponent(JSON.stringify({ id: 'BIZ', name: 'Glow', locations: [{ id: 'L1' }] }))}" />`);
    await new Promise((z) => setTimeout(z, 5));
    const q = JSON.parse(init.body).query;
    return json({ data: q.includes('createCart') ? { createCart: { cartToken: 't' } } : { cart: { location: { tz: 'America/New_York' }, availableCategories: [{ name: 'COLOR', disabled: false, availableItems: items }] } } });
  }
  if (host === 'glow.com' && u.pathname === '/') return html(`<html><title>Glow</title><body><p>${filler}</p><a href="https://blvd.app/@glow/login">Book</a></body></html>`);
  if (host === 'plain.com' && u.pathname === '/') return html(`<html><title>Plain</title><body><p>${filler}</p></body></html>`);
  if (['glow.com', 'plain.com', 'blvd.app'].includes(host)) return new Response('no', { status: 404 });
  return json({ data: [] });
};

for (const k of ['booking_settings', 'services', 'staff', 'staff_schedules', 'staff_services', 'bookings', 'clients', 'locations', 'business_hours', 'blocked_slots', 'staff_time_off', 'provider_mappings', 'integrations', 'tenant_onboarding']) T[k] = [];
T.tenants = [];
const salon = async (id, extra = {}) => { T.tenants.push({ id, name: 'Glow ' + id, slug: id, services: [], knowledge: null, booking_url: null, subscription_status: 'active', ...extra }); await ensureBookingBaseline(id); return T.tenants.at(-1); };
const row = (id) => T.tenants.find((x) => x.id === id);
const on = (id) => T.services.filter((s) => s.tenant_id === id && s.is_active !== false).map((s) => s.name).sort().join('|');
const crew = (id) => T.staff.filter((s) => s.tenant_id === id && s.is_active !== false).map((s) => s.name).sort().join('|');
const svc = (id, n) => T.services.find((s) => s.tenant_id === id && s.name === n);
// What the model reads off the website: a wrong length, a guessed price, an old service.
const llm = async () => ({ ok: true, text: JSON.stringify({ summary: 'Color studio.', services: [{ name: 'French Balayage', price: 350, duration_min: 210 }, { name: 'Perm', price: 120, duration_min: 90 }], team: [{ name: 'Meddy', role: 'Colorist' }], faq: [], policies: {}, marketing: {} }) });

let t = await salon('web');
let r = await learnBusiness(c, t, { website: 'https://glow.com', llm });
ok(r.ok && r.booking_sync?.ok, 'only the website typed → Boulevard found and synced: ' + (r.booking_sync?.message || r.booking_sync?.error || r.error || 'ok'));
ok(on('web') === 'French Balayage|Gloss', 'the menu is Boulevard’s: ' + on('web'));
const fb = svc('web', 'French Balayage');
ok(fb?.duration_minutes === 90 && Number(fb?.price) === 500 && !fb?.processing_duration_min, `Boulevard’s length and price win over what the website suggested (${fb?.duration_minutes} min, $${fb?.price})`);
ok(crew('web') === 'Jen|Meddy', 'the team is in: ' + crew('web'));
ok(row('web').booking_url === 'https://www.joinblvd.com/b/glow/widget', 'the link found becomes the salon’s booking link');
ok(/synced your Boulevard: 2 services/.test(r.say) && !/connect it in Settings/.test(r.say), 'Lola says so: ' + r.say);
ok((await bookingMode(row('web'), c)).mode === 'link', 'she books by that link');

items = [...full(), free()]; t = await salon('free');
r = await learnBusiness(c, t, { website: 'https://glow.com', llm });
ok(on('free') === 'Consultation|French Balayage|Gloss' && svc('free', 'Consultation').duration_minutes === 15, 'a free consultation in Boulevard is kept: ' + on('free'));
svc('free', 'Consultation').is_active = false; await autoSync(c, 'free');
ok(!on('free').includes('Consultation'), 'and stays off once the owner switches it off');
items = full();

t = await salon('typed');
r = await learnBusiness(c, t, { booking_link: 'https://www.joinblvd.com/b/glow/widget#/visit-type', llm });
ok(r.ok && on('typed') === 'French Balayage|Gloss', 'only the booking link typed → that is enough');

await salon('twice', { booking_url: 'https://www.joinblvd.com/b/glow/widget' });
const two = await Promise.all([autoSync(c, 'twice'), autoSync(c, 'twice')]);
ok(T.services.filter((s) => s.tenant_id === 'twice' && s.name === 'Gloss').length === 1, 'two onboarding steps at once → the menu lands once (' + two.map((x) => x.error || 'ok').join(', ') + ')');

t = await salon('plain');
r = await learnBusiness(c, t, { website: 'https://plain.com', llm });
ok(r.ok && !r.booking_sync?.ok && /Perm/.test(on('plain')) && !row('plain').booking_url, 'no Boulevard → onboarding as before');

t = await salon('down'); down = true; link.forgetLinks();
r = await learnBusiness(c, t, { website: 'https://glow.com', llm });
ok(r.ok && /Perm/.test(on('down')) && !row('down').booking_url, 'Boulevard down during onboarding → she still learns the website, hides nothing');
down = false; link.forgetLinks();

await salon('old', { booking_url: 'https://www.joinblvd.com/b/glow/widget' });
T.services.push({ id: 'oldsvc', tenant_id: 'old', name: 'Root Melt', duration_minutes: 60, price: 90, is_active: true });
await salon('own', { booking_url: 'https://www.joinblvd.com/b/glow/widget' });
T.booking_settings.find((b) => b.tenant_id === 'own').metadata = { lola_booking: 'loladesk' };
await salon('vagaro', { booking_url: 'https://www.vagaro.com/x', knowledge: JSON.stringify({ booking_link: 'https://blvd.app/@glow/login' }) });
const own = on('own'), vag = on('vagaro');
r = await syncLinkedMenus(c);
ok(on('old') === 'French Balayage|Gloss', 'a salon already here is synced that night, with no one pressing anything');
ok(on('down') === 'French Balayage|Gloss', 'the salon whose onboarding sync missed is caught up that night');
ok(on('own') === own && on('vagaro') === vag, 'owners who keep LolaDesk’s calendar, or book elsewhere, are left alone');

// After the first time Lola only follows Boulevard's own changes.
svc('old', 'Root Melt').is_active = true;
items = full().slice(0, 1); await syncLinkedMenus(c);
ok(on('old') === 'French Balayage|Root Melt', 'dropped from Boulevard → hidden; a service the owner brought back stays: ' + on('old'));
items = full(); await syncLinkedMenus(c);
ok(on('old') === 'French Balayage|Gloss|Root Melt' && T.services.filter((s) => s.tenant_id === 'old' && s.name === 'Gloss').length === 1, 'back in Boulevard → back in LolaDesk, not twice: ' + on('old'));
svc('old', 'Gloss').is_active = false; await syncLinkedMenus(c);
ok(!on('old').includes('Gloss'), 'a service the owner switched off stays off: ' + on('old'));
process.exit(fails ? 1 : 0);
