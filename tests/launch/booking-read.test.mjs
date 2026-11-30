// Lola reads the page the salon's clients book on (typed link, or the one linked from the website),
// keeps it as a source, and only claims what the page actually says.
process.env.SUPABASE_URL = 'https://fake.supabase.co'; process.env.SUPABASE_SERVICE_KEY = 'k'; process.env.TELNYX_API_KEY = 'tk';
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.log('FAIL', m); } else console.log('ok  ', m); };
const { T } = await import('./fake-supabase.mjs');
const { createClient } = await import('@supabase/supabase-js');
const bl = await import(new URL('../../api/lib/business-learn.js', import.meta.url).href);
const TENANT = '99999999-8888-4777-8666-555555555555';

const html = (title, body, extra = '') => `<html><head><title>${title}</title>${extra}</head><body>${body}</body></html>`;
const LD = `<script type="application/ld+json">{"@type":"HairSalon","name":"MMA Salon","makesOffer":[{"name":"Balayage","price":"180"}]}</script>`;
const PROSE = 'Book your appointment online. Balayage from $180, full color from $120, gloss from $60, and our senior colorist Maria. '.repeat(4);
const pages = {
  'https://www.vagaro.com/mmasalon': html('MMA Salon | Vagaro', `<p>${PROSE}</p>`, LD),
  'https://squareup.example/app': html('Book', '<div id="root"></div><script src="/app.js"></script>'),
  'https://www.boulevard.example/shell': html('Book', `<script type="application/ld+json">{"@type":"BeautySalon","name":"MMA"}</script>`),
  'https://salon.example/': html('Home', `<p>${PROSE}</p><a href="https://www.vagaro.com/mmasalon">Book now</a>`),
};
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const u = String(url).replace(/\/$/, '');
  const body = pages[u] ?? pages[String(url)];
  if (!body) return new Response('not found', { status: 404, headers: { 'content-type': 'text/html' } });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
};

try {
  // ── 1. a readable booking page: text + structured data, system named ──
  const good = await bl.readBookingPage('https://www.vagaro.com/mmasalon');
  ok(good.ok === true && good.reason === null, 'a readable booking page is read');
  ok(good.system === 'Vagaro', `the booking system is named from the page (got ${good.system})`);
  ok(good.text.includes('STRUCTURED DATA') && good.text.includes('Balayage') && good.text.includes('Maria'), 'structured data and the visible text are both kept');
  ok(good.title.includes('Vagaro'), 'the page title is kept');

  // ── 2. a script-drawn booking app: no invented services ──
  const shell = await bl.readBookingPage('https://squareup.example/app');
  ok(shell.ok === false && shell.reason === 'script_rendered', `a script-only page is reported, not guessed (got ${shell.reason})`);
  ok(!shell.text, 'a script-only page yields no text to learn from');

  // ── 3. structured data only (short body) ──
  const ldOnly = await bl.readBookingPage('https://www.boulevard.example/shell');
  ok(ldOnly.ok === true && ldOnly.reason === 'structured_only', 'structured data alone still counts, marked as such');

  // ── 4. unreachable, private and garbage addresses never throw ──
  const gone = await bl.readBookingPage('https://nowhere.example/missing');
  ok(gone.ok === false && gone.reason === 'unreachable', 'a page that cannot be opened is reported');
  const priv = await bl.readBookingPage('http://10.0.0.5/book');
  ok(priv.ok === false && priv.reason === 'bad_url', 'a private-network address is refused');
  const junk = await bl.readBookingPage('::::');
  ok(junk.ok === false, 'a nonsense address never throws');

  // ── 5. learnBusiness: a typed booking link is read, stored, and becomes the salon's booking link ──
  const c = createClient('https://fake.supabase.co', 'k');
  const tenant = { id: TENANT, name: 'MMA Salon', business_mode: 'salon' };
  const llm = async () => JSON.stringify({ services: [{ name: 'Balayage', price: 180, minutes: 120 }], team: [], hours: null });
  let out = null, err = null;
  try { out = await bl.learnBusiness(c, tenant, { website: 'https://salon.example/', booking_link: 'https://www.vagaro.com/mmasalon', llm }); }
  catch (e) { err = e; }
  ok(!err, `learnBusiness runs with a booking link${err ? ' — threw: ' + String(err.message).slice(0, 120) : ''}`);
  ok(out?.source?.booking?.system === 'Vagaro' && out?.source?.booking?.readable === true, 'the booking page is recorded on the source (system, readable)');
  ok(out?.source?.links?.booking === 'https://www.vagaro.com/mmasalon', 'the typed booking link is the salon’s booking link');
  const stored = (T.tenant_sources || []).filter(r => r.tenant_id === TENANT && r.kind === 'booking_page');
  ok(stored.length === 1 && stored[0].raw_text.includes('Balayage'), 'the booking page text is stored as a raw source');

  // ── 6. a website-linked booking page is found and read without the owner typing it ──
  const TENANT2 = '99999999-8888-4777-8666-000000000002';
  let out2 = null;
  try { out2 = await bl.learnBusiness(createClient('https://fake.supabase.co', 'k'), { id: TENANT2, name: 'MMA Salon', business_mode: 'salon' }, { website: 'https://salon.example/', llm }); } catch (e) { out2 = { error: e }; }
  ok(out2?.source?.booking?.system === 'Vagaro', 'a booking link found on the website is read automatically');

  // ── 7. a script-only booking page does not break learning ──
  let out3 = null;
  try { out3 = await bl.learnBusiness(createClient('https://fake.supabase.co', 'k'), { id: '99999999-8888-4777-8666-000000000003', name: 'X', business_mode: 'salon' }, { website: 'https://salon.example/', booking_link: 'https://squareup.example/app', llm }); } catch (e) { out3 = { error: e }; }
  ok(out3?.source?.booking?.reason === 'script_rendered' && !out3?.error, 'a script-only booking page is recorded as unreadable and learning continues');
} finally {
  globalThis.fetch = realFetch;
}

console.log(fails ? `${fails} FAILED` : 'ALL PASS');
process.exit(fails ? 1 : 0);
