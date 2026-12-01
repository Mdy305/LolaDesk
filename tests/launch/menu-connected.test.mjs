// A salon connected to Square or Boulevard: that system's own menu is what Lola learns first.
// Read-only, time-boxed, and a failed connection never stops onboarding.
process.env.SUPABASE_URL = 'https://fake.supabase.co'; process.env.SUPABASE_SERVICE_KEY = 'k'; process.env.TELNYX_API_KEY = 'tk';
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.log('FAIL', m); } else console.log('ok  ', m); };
const { T } = await import('./fake-supabase.mjs');
const { createClient } = await import('@supabase/supabase-js');
const bl = await import(new URL('../../api/lib/business-learn.js', import.meta.url).href);
const { readConnectedMenu } = await import(new URL('../../api/lib/menu-connected.js', import.meta.url).href);

const SQUARE_TENANT = '44444444-0000-4000-8000-00000000000a';
const BOULEVARD_TENANT = '44444444-0000-4000-8000-00000000000b';
const NONE_TENANT = '44444444-0000-4000-8000-00000000000c';
const FAIL_TENANT = '44444444-0000-4000-8000-00000000000d';

T.integrations = [
  { id: 'i1', tenant_id: SQUARE_TENANT, provider: 'square', status: 'connected', access_token: 'sq-token', metadata: { location_id: 'L1' } },
  { id: 'i2', tenant_id: BOULEVARD_TENANT, provider: 'boulevard_client', status: 'connected', access_token: 'bl-key', metadata: { business_id: 'B1', location_id: 'L1', env: 'live' } },
  { id: 'i3', tenant_id: FAIL_TENANT, provider: 'square', status: 'connected', access_token: 'sq-bad', metadata: { location_id: 'L1' } },
];

const squareCatalog = {
  items: [{ item_data: { name: 'Balayage', variations: [{ id: 'v1', item_variation_data: { name: 'Regular', service_duration: 7200000, price_money: { amount: 18000, currency: 'USD' } } }] } },
          { item_data: { name: 'Gloss', variations: [{ id: 'v2', item_variation_data: { service_duration: 2700000, price_money: { amount: 6000, currency: 'USD' } } }] } }],
};
const squareTeam = { team_member_booking_profiles: [{ team_member_id: 'tm1', display_name: 'Maria', is_bookable: true }] };
const boulevardCats = {
  cart: { availableCategories: [{ id: 'c1', name: 'Color', disabled: false, availableItems: [
    { __typename: 'CartAvailableBookableItem', id: 'i1', name: 'Balayage', disabled: false, listPriceRange: { min: '180', max: '220' }, listDurationRange: { min: 120, max: 150 } }] }] },
};

const realFetch = globalThis.fetch;
let squareFails = false;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  if (/squareup|squareupsandbox/.test(u)) {
    if (squareFails) return json({ errors: [{ code: 'INTERNAL_SERVER_ERROR' }] }, 500);
    if (/search-catalog-items/.test(u)) return json(squareCatalog);
    if (/team-member-booking-profiles/.test(u)) return json(squareTeam);
    return json({ locations: [{ id: 'L1', status: 'ACTIVE' }] });
  }
  if (/boulevard/i.test(u)) {
    const body = String(init.body || '');
    if (/createCart/.test(body)) return json({ data: { createCart: { cart: { id: 'cart-1' } } } });
    if (/availableCategories|availableItems/.test(body)) return json({ data: boulevardCats });
    return json({ data: {} });
  }
  if (/\/menu|\/services|\/team|\/about|\/pricing/.test(u)) return new Response('<html><body><p>Balayage $999 on the website.</p></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
  return new Response('<html><body>site</body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
};

const llmDown = async () => ({ ok: false, error: 'model unavailable' });
try {
  // ── 1. Square connected: its catalog is the menu, with prices in dollars ──
  const sq = await readConnectedMenu(SQUARE_TENANT);
  ok(sq?.ok === true && sq.system === 'Square', 'a connected Square salon is read from Square');
  ok(sq.services.some(s => s.name === 'Balayage' && s.price === 180 && s.minutes === 120), 'Square prices come back in dollars with minutes');
  ok(sq.services.some(s => s.name === 'Gloss' && s.price === 60), 'a second Square service is read');
  ok(sq.team.some(t => t.name === 'Maria'), 'Square team is read');

  let out = null, err = null;
  try { out = await bl.learnBusiness(createClient('https://fake.supabase.co', 'k'), { id: SQUARE_TENANT, name: 'Square Salon', business_mode: 'salon' }, { llm: llmDown }); }
  catch (e) { err = e; }
  ok(!err, `learning from a connected menu alone runs${err ? ' — threw: ' + String(err.message).slice(0, 120) : ''}`);
  ok(out?.source?.connected_menu?.system === 'Square', 'the salon’s record says the menu came from Square');
  ok(JSON.stringify(out?.profile?.services || []).includes('Balayage'), 'Square’s services reach the profile without the model');

  // ── 2. Boulevard connected: its own menu, read through the same booking cart Boulevard uses ──
  const bl2 = await readConnectedMenu(BOULEVARD_TENANT);
  ok(bl2?.ok === true && bl2.system === 'Boulevard', 'a connected Boulevard salon is read from Boulevard');
  ok(bl2.services.some(s => s.name === 'Balayage' && s.price === 180 && s.minutes === 120 && s.category === 'Color'), 'Boulevard services keep price, duration and category');

  // ── 3. no connection: nothing is read, nothing breaks ──
  const none = await readConnectedMenu(NONE_TENANT);
  ok(none === null, 'a salon with no booking connection reads nothing from one');

  // ── 4. a failing connection: onboarding still learns from the website ──
  squareFails = true;
  let out2 = null, err2 = null;
  try { out2 = await bl.learnBusiness(createClient('https://fake.supabase.co', 'k'), { id: FAIL_TENANT, name: 'Flaky Salon', business_mode: 'salon', website: 'https://flaky.example/' }, { website: 'https://flaky.example/', llm: llmDown }); }
  catch (e) { err2 = e; }
  squareFails = false;
  ok(!err2, `a failing Square connection does not stop learning${err2 ? ' — threw: ' + String(err2.message).slice(0, 120) : ''}`);
  ok(out2?.source?.connected_menu?.error && !out2?.source?.connected_menu?.services, 'the failure is recorded on the salon, not hidden');
} finally {
  globalThis.fetch = realFetch;
}

console.log(fails ? `${fails} FAILED` : 'ALL PASS');
process.exit(fails ? 1 : 0);
