/**
 * api/lib/connectors/boulevard-link.js — a salon's Boulevard, from its public booking link alone (no keys).
 * ════════════════════════════════════════════════════════════════
 * https://www.joinblvd.com/b/<salon>/widget is the page clients book on. This reads what any visitor sees there:
 *   readMenu(url)        → services, real lengths, prices, and each stylist's own length and price
 *   liveAvailability()   → Boulevard's real open times for a service (and stylist)
 * It never reserves, books or pays: confirming on that page has a human check, and we don't go around it —
 * liveCreate() re-checks the time, then hands over to the salon's link ('link_required'), which Lola texts.
 * The page is not a documented API: any surprise is an error ("couldn't read"), never a guess.
 * For hands-free booking, connect Boulevard with an API key (boulevard-client.js), which always wins over this.
 */
import { BoulevardError, matchItem, matchStaff, pickOffers } from './boulevard-client.js';

export const PROVIDER = 'boulevard_link';
export const META = { name: 'Boulevard', description: 'From the booking link: menu, team and real open times.', status: 'available', live: true, connect: 'link' };
const ORIGIN = 'https://www.joinblvd.com';
const TIMEOUT = 8000;
const UA = 'Mozilla/5.0 (compatible; BookingSync/1.0)';

/** The salon's name in a Boulevard booking link, or null for any other link. */
export function slugFrom(url) {
  try {
    const u = new URL(String(url || '').trim());
    if (u.protocol !== 'https:') return null;
    // Salons' websites link the client sign-in page (blvd.app/@salon/login) as often as the booking page itself.
    if (/^(www\.)?blvd\.app$/i.test(u.hostname)) return (u.pathname.match(/^\/@([A-Za-z0-9_-]{1,80})(\/|$)/) || [])[1] || null;
    if (!/^(www\.)?joinblvd\.com$/i.test(u.hostname)) return null;
    return (u.pathname.match(/^\/b\/([A-Za-z0-9_-]{1,80})(\/|$)/) || [])[1] || null;
  } catch { return null; }
}

/** The page clients book on, whichever Boulevard link the salon gave. Other links come back as they are. */
export function bookingPageFor(url) {
  const slug = slugFrom(url);
  return slug && /blvd\.app$/i.test(new URL(String(url).trim()).hostname) ? `${ORIGIN}/b/${slug}/widget` : url;
}

async function get(url, init = {}) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), TIMEOUT);
  try {
    const r = await fetch(url, { ...init, signal: ac.signal, headers: { 'User-Agent': UA, ...(init.headers || {}) } });
    const text = await r.text();
    if (!r.ok) throw new BoulevardError('Boulevard answered HTTP ' + r.status, r.status === 404 ? 'not_found' : 'network');
    return text;
  } catch (e) {
    if (e instanceof BoulevardError) throw e;
    throw new BoulevardError(e?.name === 'AbortError' ? 'Boulevard didn’t answer in time' : 'Boulevard couldn’t be reached', e?.name === 'AbortError' ? 'timeout' : 'network');
  } finally { clearTimeout(t); }
}

const warm = new Map();
/** Business and location behind the link (kept warm for 10 minutes). */
export async function openLink(url) {
  const slug = slugFrom(url);
  if (!slug) throw new BoulevardError('Not a Boulevard booking link', 'bad_link');
  const hit = warm.get(slug);
  if (hit && Date.now() - hit.at < 600e3) return hit.v;
  const html = await get(`${ORIGIN}/b/${slug}/widget`);
  let biz = null;
  try { biz = JSON.parse(decodeURIComponent(html.match(/name="blvd::currentBusiness"\s+content="([^"]+)"/)[1])); } catch { /* changed page */ }
  if (!biz?.id || !Array.isArray(biz.locations) || !biz.locations.length) throw new BoulevardError('Boulevard’s booking page couldn’t be read', 'unreadable');
  if (biz.locations.length > 1) throw new BoulevardError('This link covers several locations', 'many_locations');
  const v = { businessId: biz.id, name: biz.name || null, locationId: biz.locations[0].id };
  warm.set(slug, { at: Date.now(), v });
  return v;
}
export const forgetLinks = () => warm.clear();

async function gql(salon, query, variables) {
  let j;
  try { j = JSON.parse(await get(`${ORIGIN}/b/.api/graph`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-blvd-bid': salon.businessId }, body: JSON.stringify({ query, variables }) })); }
  catch (e) { if (e instanceof BoulevardError) throw e; throw new BoulevardError('Boulevard’s answer couldn’t be read', 'unreadable'); }
  if (Array.isArray(j.errors) && j.errors.length) throw new BoulevardError(String(j.errors[0]?.message || 'Boulevard error').slice(0, 200), 'unreadable');
  return j.data || {};
}

const MENU = `query Menu($c: ID!) { cart(idOrToken: $c) { location { tz } availableCategories { name disabled availableItems { __typename id name disabled
  ... on CartAvailableBookableItem { listPriceRange { min max } listDurationRange { min max } staffVariants { id duration price staff { id firstName lastName displayName } } } } } } }`;
const clean = (s) => String(s || '').replace(/\s*\|\s*/g, ' – ').replace(/\s+/g, ' ').trim();
const title = (s) => clean(s).toLowerCase().replace(/(^|\s)\S/g, (x) => x.toUpperCase());
const person = (s) => clean(s?.displayName || [s?.firstName, s?.lastName].filter(Boolean).join(' '));

/** An empty cart (what opening the page makes) and the services bookable in it. */
async function openCart(url) {
  const salon = await openLink(url);
  const cart = (await gql(salon, 'mutation Open($l: ID!) { createCart(locationId: $l, cart: { clientInformation: {} }) { cartToken } }', { l: salon.locationId })).createCart?.cartToken;
  if (!cart) throw new BoulevardError('Boulevard didn’t open its menu', 'unreadable');
  const d = (await gql(salon, MENU, { c: cart })).cart;
  const items = [], names = new Set();
  for (const cat of d?.availableCategories || []) {
    if (!cat || cat.disabled) continue;
    for (const i of cat.availableItems || []) {
      if (!i || i.disabled || i.__typename !== 'CartAvailableBookableItem') continue;
      let name = clean(i.name);
      if (!name) continue;
      if (names.has(name.toLowerCase())) name += ` (${title(cat.name)})`;      // "Hair Botox" under Treatment and under Men
      names.add(name.toLowerCase());
      items.push({ ...i, name, category: title(cat.name) || null });
    }
  }
  return { salon, cart, items, tz: d?.location?.tz || null };
}

/** The whole menu. Boulevard speaks in cents; LolaDesk in dollars. */
export async function readMenu(url) {
  const { items, tz, salon } = await openCart(url);
  const usd = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n / 100 : null; };
  const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
  const services = items.map((i) => ({
    id: i.id, name: i.name, category: i.category, price: usd(i.listPriceRange?.min),
    minutes: num(i.listDurationRange?.max),      // no stylist chosen yet → the longest, so it always fits
    staff: (i.staffVariants || []).filter((v) => person(v.staff)).map((v) => ({ id: v.staff.id, name: person(v.staff), minutes: num(v.duration), price: usd(v.price) })),
  }));
  return { business: salon.name, tz, services, team: [] };
}

// ═══ The live contract (lib/live-booking.js) ═══
export async function liveReady(integration) {
  try { await openLink(integration?.metadata?.url); return true; }
  // Down for a moment ≠ not connected: stay on Boulevard and say so, rather than book somewhere it can't see.
  catch (e) { return !['bad_link', 'many_locations', 'not_found'].includes(e?.code); }
}
export async function liveAvailability(integration, { service, date, wantAt = null, stylist = null, tz }) {
  const o = await openCart(integration?.metadata?.url);
  const zone = o.tz || tz || 'America/New_York';
  let item = matchItem(o.items, service);
  // The same service can be listed twice ("Men Cut" under Cut and under Men) with different stylists: take the one they do.
  const bare = (n) => String(n).replace(/ \([^)]*\)$/, '').toLowerCase();
  if (item && stylist && !matchStaff(item.staffVariants, stylist)) item = o.items.find((i) => bare(i.name) === bare(item.name) && matchStaff(i.staffVariants, stylist)) || item;
  if (!item) return { ok: false, error: 'service_not_found', menu: o.items.map((i) => i.name).slice(0, 12) };
  const asked = stylist && !/any|anyone|no preference|whoever/i.test(String(stylist)) ? matchStaff(item.staffVariants, stylist) : null;
  await gql(o.salon, 'mutation Pick($in: CartAddSelectedBookableItemInput!) { cartAddSelectedBookableItem(input: $in) { cart { id } } }',
    { in: { idOrToken: o.cart, itemId: item.id, ...(asked ? { itemStaffVariantId: asked.id } : {}) } });
  const timesOn = async (d) => ((await gql(o.salon, 'query Times($c: ID!, $d: Date!, $tz: Tz) { cartBookableTimes(idOrToken: $c, searchDate: $d, tz: $tz) { id startTime } }', { c: o.cart, d, tz: zone })).cartBookableTimes || []).filter((t) => t?.startTime);
  const times = await timesOn(date);
  let nextDate = null, nextTimes = [];
  if (!times.length) {
    const to = new Date(Date.parse(date + 'T12:00:00Z') + 21 * 864e5).toISOString().slice(0, 10);
    const ds = (await gql(o.salon, 'query Dates($c: ID!, $f: Date, $t: Date, $tz: Tz) { cartBookableDates(idOrToken: $c, limit: 3, searchRangeLower: $f, searchRangeUpper: $t, tz: $tz) { date } }', { c: o.cart, f: date, t: to, tz: zone })).cartBookableDates || [];
    nextDate = ds.map((x) => x.date).find((d) => d > date) || null;
    if (nextDate) nextTimes = await timesOn(nextDate);
  }
  return { ok: true, service: item.name, duration: asked?.duration || item.listDurationRange?.max || null,
    staffName: asked ? person(asked.staff) : null, staffMissing: !!(stylist && !asked && !/any|anyone|no preference|whoever/i.test(String(stylist))),
    exact: wantAt ? times.find((t) => Math.abs(Date.parse(t.startTime) - Date.parse(wantAt)) < 60e3) || null : null, times, nextDate, nextTimes };
}
/** Still open? Then the client confirms on the salon's own page. Nothing is ever booked from here. */
export async function liveCreate(integration, p) {
  const r = await liveAvailability(integration, { service: p.service, date: p.date, wantAt: p.starts_at, stylist: p.stylist, tz: p.timezone });
  const fail = (msg, code, extra) => Object.assign(new BoulevardError(msg, code), extra);
  if (!r.ok) throw fail('service not found', 'service_not_found', { menu: r.menu });
  if (!r.exact) throw fail('that time is gone', 'conflict', { offers: pickOffers(r.times, p.starts_at) });
  throw fail('the client confirms on the booking page', 'link_required', { service: r.service, staffName: r.staffName });
}
