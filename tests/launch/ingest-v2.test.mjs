// Onboarding reads what a salon publishes as data first (JSON-LD), finds its menu and team pages
// through sitemap.xml, stays within a page budget, flags near-empty pages, and still learns services
// when the model is down.
process.env.SUPABASE_URL = 'https://fake.supabase.co'; process.env.SUPABASE_SERVICE_KEY = 'k'; process.env.TELNYX_API_KEY = 'tk';
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.log('FAIL', m); } else console.log('ok  ', m); };
const { T } = await import('./fake-supabase.mjs');
const { createClient } = await import('@supabase/supabase-js');
const { parseStructured, structuredFacts } = await import(new URL('../../api/lib/structured-extract.js', import.meta.url).href);
const bl = await import(new URL('../../api/lib/business-learn.js', import.meta.url).href);

const ld = (obj) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;
const html = (title, body, extra = '') => `<html><head><title>${title}</title>${extra}</head><body>${body}</body></html>`;
const PROSE = (n = 6) => 'Welcome to our salon in Miami Beach. Our team loves hair color and styling. '.repeat(n);

// ── 1. structured data: services, prices, team, hours, business ──
const graph = {
  '@context': 'https://schema.org',
  '@graph': [
    { '@type': 'HairSalon', name: 'MMA Salon', telephone: '+1 305 322 7442', address: { streetAddress: '1 Lincoln Rd', addressLocality: 'Miami Beach' },
      openingHoursSpecification: [{ '@type': 'OpeningHoursSpecification', dayOfWeek: ['https://schema.org/Monday', 'https://schema.org/Tuesday'], opens: '10:00', closes: '19:00' }],
      makesOffer: [{ '@type': 'Offer', priceCurrency: 'USD', itemOffered: { '@type': 'Service', name: 'Balayage', description: 'Hand-painted highlights' }, price: '180.00' }] },
    { '@type': 'Service', name: 'Gloss', offers: { '@type': 'Offer', price: '60', priceCurrency: 'USD' } },
    { '@type': 'Person', name: 'Maria', jobTitle: 'Senior colorist' },
  ],
};
const s1 = parseStructured(html('Home', '', ld(graph)), 'https://mmasalon.example/');
ok(s1.services.length === 2, `two services read from the data (got ${s1.services.length})`);
ok(s1.services.some(v => v.name === 'Balayage' && v.price === 180 && v.source_url === 'https://mmasalon.example/'), 'Balayage keeps its price and the page it came from');
ok(s1.services.some(v => v.name === 'Gloss' && v.price === 60), 'a service with its own offer keeps its price');
ok(s1.team.length === 1 && s1.team[0].name === 'Maria' && s1.team[0].role === 'Senior colorist', 'the team member and role are read');
ok(s1.hours.length === 1 && /Monday.*10:00-19:00|10:00-19:00/.test(s1.hours[0]), `opening hours are read (got ${JSON.stringify(s1.hours)})`);
ok(s1.business?.name === 'MMA Salon' && s1.business?.address?.includes('Lincoln'), 'the business name and address are read');

// ── 2. bad markup never throws; empty input is empty ──
let threw = false, s2;
try { s2 = parseStructured('<script type="application/ld+json">{not json</script><script type="application/ld+json">[1,2,3]</script>'); } catch { threw = true; }
ok(!threw && s2.services.length === 0, 'malformed JSON-LD is skipped without throwing');
ok(parseStructured(null).services.length === 0 && parseStructured('').team.length === 0, 'empty input gives empty results');

// ── 3. facts sent to the model name their page ──
const facts = structuredFacts(s1);
ok(facts.includes('Balayage') && facts.includes('$180') && facts.includes('https://mmasalon.example/'), 'the facts line names the service, price and page');

// ── 4. readWebsite: sitemap finds menu pages, budget caps the crawl, near-empty pages are flagged ──
const SITE = 'https://budget.example';
const menuUrls = Array.from({ length: 30 }, (_, i) => `${SITE}/menu-prices-${i}`);
const sitemap = `<?xml version="1.0"?><urlset>${menuUrls.map(u => `<url><loc>${u}</loc></url>`).join('')}<url><loc>${SITE}/team-maria</loc></url><url><loc>${SITE}/blog-news</loc></url></urlset>`;
const pages = {
  [SITE + '/']: html('Home', `<p>${PROSE()}</p>`),
  [SITE + '/sitemap.xml']: sitemap,
  [SITE + '/team-maria']: html('Team', `<p>${PROSE(4)}</p>`, ld({ '@type': 'Person', name: 'Maria', jobTitle: 'Colorist' })),
  [SITE + '/menu-prices-0']: html('Prices', '<div id="app"></div>'),   // a script shell: almost no text
};
for (const u of menuUrls.slice(1)) pages[u] = html('Prices', `<p>${PROSE(4)}</p>`);
const seen = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const u = String(url).replace(/\/$/, '');
  seen.push(u);
  const body = pages[u] ?? pages[String(url)];
  if (!body) return new Response('not found', { status: 404, headers: { 'content-type': 'text/html' } });
  return new Response(body, { status: 200, headers: { 'content-type': /xml/.test(body.slice(0, 40)) ? 'application/xml' : 'text/html; charset=utf-8' } });
};
try {
  const site = await bl.readWebsite(SITE + '/');
  const fetchedMenus = seen.filter(u => /menu-prices/.test(u)).length;
  ok(seen.some(u => u === SITE + '/team-maria'), 'a team page found through sitemap.xml is read');
  ok(!seen.some(u => /blog-news/.test(u)), 'a sitemap page that is not menu, team, pricing or FAQ is not read');
  ok(fetchedMenus <= 16, `the crawl stays within its page budget (menu pages fetched: ${fetchedMenus})`);
  ok(Array.isArray(site.shells) && site.shells.includes(SITE + '/menu-prices-0'), 'a near-empty page is flagged as a script shell');
  ok(site.structured.team.some(t => t.name === 'Maria'), 'team data from a page is kept');

  // ── 5. learnBusiness with the model down: the published services are used, not guessed ──
  const DATA = 'https://data.example';
  const dataPage = html('Home', `<p>${PROSE()}</p>`, ld({ '@type': 'HairSalon', name: 'Data Salon', makesOffer: [{ '@type': 'Offer', itemOffered: { '@type': 'Service', name: 'Balayage' }, price: '180' }] }));
  pages[DATA + '/'] = dataPage;
  const realFetch2 = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url).replace(/\/$/, '');
    const body = pages[u] ?? pages[String(url)];
    if (!body) return new Response('not found', { status: 404, headers: { 'content-type': 'text/html' } });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  };
  const down = async () => ({ ok: false, error: 'model unavailable' });
  let out = null, err = null;
  try { out = await bl.learnBusiness(createClient('https://fake.supabase.co', 'k'), { id: '77777777-0000-4000-8000-000000000001', name: 'Data Salon', business_mode: 'salon' }, { website: DATA + '/', llm: down }); }
  catch (e) { err = e; }
  ok(!err, `learning runs with the model down${err ? ' — threw: ' + String(err.message).slice(0, 120) : ''}`);
  ok(out?.used_brain === false, 'the model was indeed not used');
  const names = JSON.stringify(out?.profile?.services || []);
  ok(names.includes('Balayage') && names.includes('180'), `the published Balayage price is kept without the model (profile services: ${names.slice(0, 120)})`);
  globalThis.fetch = realFetch2;
} finally {
  globalThis.fetch = realFetch;
}

console.log(fails ? `${fails} FAILED` : 'ALL PASS');
process.exit(fails ? 1 : 0);
