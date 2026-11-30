// Onboarding keeps every raw source it reads (tenant_sources), so Lola can re-read and cite it later.
// Storing is best-effort: it never throws and never blocks learning.
process.env.SUPABASE_URL = 'https://fake.supabase.co'; process.env.SUPABASE_SERVICE_KEY = 'k'; process.env.TELNYX_API_KEY = 'tk';
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.log('FAIL', m); } else console.log('ok  ', m); };
const { T } = await import('./fake-supabase.mjs');
const { createClient } = await import('@supabase/supabase-js');
const { saveSources, contentHash, sourceKey, SOURCE_KINDS } = await import(new URL('../../api/lib/source-store.js', import.meta.url).href);
const TENANT = '11111111-2222-4333-8444-555555555555';
const c = createClient('https://fake.supabase.co', 'k');

// ── 1. keys and hashes are stable ──
ok(sourceKey('website_page', 'https://salon.example/menu') === 'https://salon.example/menu', 'a page is keyed by its URL');
ok(sourceKey('menu_notes', null) === 'menu_notes', 'a single source is keyed by its kind');
ok(contentHash('abc') === contentHash('abc') && contentHash('abc') !== contentHash('abd'), 'hash changes only when the text does');
ok(SOURCE_KINDS.includes('website_page') && !SOURCE_KINDS.includes('weird'), 'only known kinds are stored');

// ── 2. first save writes every usable source ──
const docs = [
  { kind: 'website_page', url: 'https://salon.example/', text: 'Balayage $180. Gloss $60. Open Tue to Sat.' },
  { kind: 'website_page', url: 'https://salon.example/team', text: 'Maria, senior colorist. Ana, nail artist.' },
  { kind: 'menu_notes', text: 'Essential hands manicure 45 min $35' },
  { kind: 'google_review', text: '(5★) Best balayage in Miami Beach' },
  { kind: 'bogus', text: 'should be skipped' },
  { kind: 'location', text: '' },
];
const first = await saveSources(c, TENANT, docs);
ok(first.saved === 4 && first.skipped === 2 && first.failed === 0, `first save: 4 saved, 2 skipped (unknown kind, empty) — got ${JSON.stringify(first)}`);
const rows = (T.tenant_sources || []).filter(r => r.tenant_id === TENANT);
ok(rows.length === 4, 'four rows stored for the tenant');
ok(rows.some(r => r.source_key === 'https://salon.example/' && r.raw_text.includes('Balayage $180')), 'the website text is kept in full, keyed by URL');
ok(rows.every(r => r.content_hash && r.bytes > 0 && r.fetched_at), 'each row has a hash, a size and a fetch time');

// ── 3. the same text again writes nothing ──
const again = await saveSources(c, TENANT, docs.slice(0, 4));
ok(again.saved === 0 && again.skipped === 4, `unchanged text is not rewritten — got ${JSON.stringify(again)}`);

// ── 4. changed text is updated in place (no duplicate rows) ──
const changed = await saveSources(c, TENANT, [{ kind: 'menu_notes', text: 'Essential hands manicure 45 min $40' }]);
const menuRows = (T.tenant_sources || []).filter(r => r.tenant_id === TENANT && r.source_key === 'menu_notes');
ok(changed.saved === 1 && menuRows.length === 1 && menuRows[0].raw_text.includes('$40'), 'changed text updates the one row');

// ── 5. storing never throws ──
ok((await saveSources(null, TENANT, docs)).saved === 0, 'no database client → nothing stored, no throw');
ok((await saveSources(c, null, docs)).saved === 0, 'no tenant → nothing stored, no throw');
ok((await saveSources(c, TENANT, null)).saved === 0, 'no sources → nothing stored, no throw');
const broken = { from: () => { throw new Error('relation "tenant_sources" does not exist'); } };
let threw = null, res = null;
try { res = await saveSources(broken, TENANT, docs); } catch (e) { threw = e; }
ok(!threw && res && res.failed >= 1, 'a missing table (migration not applied yet) is counted as failed, never thrown');

// ── 6. the website reader hands back every page separately ──
const page = (title, body) => `<html><head><title>${title}</title></head><body><h1>${title}</h1><p>${body.repeat(6)}</p></body></html>`;
const pages = {
  'https://salon.example/': page('Home', 'Welcome to Salon Example, the best balayage in Miami. '),
  'https://salon.example/services': page('Services', 'Balayage from $180. Full color from $120. Gloss $60. '),
  'https://salon.example/team': page('Team', 'Maria is our senior colorist and has 12 years of experience. '),
};
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const u = String(url).replace(/\/$/, '/');
  const body = pages[u] || pages[String(url)];
  if (!body) return new Response('not found', { status: 404, headers: { 'content-type': 'text/html' } });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
};
try {
  const bl = await import(new URL('../../api/lib/business-learn.js', import.meta.url).href);
  const site = await bl.readWebsite('https://salon.example/');
  ok(Array.isArray(site.docs) && site.docs.length >= 2, `the reader returns each page as its own document (got ${site.docs?.length})`);
  ok(site.docs.every(d => d.kind === 'website_page' && d.url && d.text.length > 20), 'each page document carries its URL and its text');
  ok(typeof site.text === 'string' && site.text.includes('Balayage from $180'), 'the combined text the model reads is unchanged');
} catch (e) {
  fails++; console.log('FAIL the website reader threw', String(e?.message || e).slice(0, 160));
} finally {
  globalThis.fetch = realFetch;
}

console.log(fails ? `${fails} FAILED` : 'ALL PASS');
process.exit(fails ? 1 : 0);
