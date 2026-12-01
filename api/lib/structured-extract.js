/**
 * api/lib/structured-extract.js — read what a salon has already published as data.
 * ════════════════════════════════════════════════════════════════════════════
 * Many salon sites carry JSON-LD (schema.org) describing their services, prices,
 * team and opening hours. That is cleaner than page text, so it is read first and
 * sent to the model as facts. Every value keeps the URL it came from so Lola and
 * the marketer can cite it. Never throws: malformed markup is skipped.
 */

const SERVICE_TYPES = new Set(['service', 'product', 'menuitem', 'offer', 'offercatalog']);
const PERSON_TYPES = new Set(['person']);
const PLACE_TYPES = new Set(['localbusiness', 'hairsalon', 'beautysalon', 'daysspa', 'healthandbeautybusiness', 'organization', 'store']);

function typesOf(node) {
  const t = node?.['@type'];
  return (Array.isArray(t) ? t : [t]).filter(Boolean).map(x => String(x).toLowerCase());
}

function asList(v) {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

function toPrice(v) {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Walk every node in a JSON-LD document, including @graph and nested arrays. */
function* walk(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return;
  if (Array.isArray(node)) { for (const n of node) yield* walk(n, depth + 1); return; }
  yield node;
  if (Array.isArray(node['@graph'])) for (const n of node['@graph']) yield* walk(n, depth + 1);
}

/**
 * html → { services: [{name, price, currency, description, duration_min?}], team: [{name, role}],
 *          hours: [string], business: {name, telephone, address} | null }
 */
export function parseStructured(html, sourceUrl = null) {
  const out = { services: [], team: [], hours: [], business: null, source_url: sourceUrl };
  try {
    const blocks = [...String(html || '').matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1].trim()).filter(Boolean);
    const seenServices = new Set();
    for (const raw of blocks.slice(0, 20)) {
      let doc;
      try { doc = JSON.parse(raw); } catch { continue; }
      for (const node of walk(doc)) {
        const types = typesOf(node);
        if (!types.length) continue;
        if (types.some(t => PLACE_TYPES.has(t))) {
          if (!out.business && node.name) {
            out.business = {
              name: String(node.name).slice(0, 120),
              telephone: node.telephone ? String(node.telephone).slice(0, 40) : null,
              address: typeof node.address === 'string' ? node.address.slice(0, 200)
                : (node.address?.streetAddress ? [node.address.streetAddress, node.address.addressLocality].filter(Boolean).join(', ').slice(0, 200) : null),
            };
          }
          for (const h of asList(node.openingHours)) if (typeof h === 'string') out.hours.push(h.slice(0, 120));
          for (const s of asList(node.openingHoursSpecification)) {
            const days = asList(s?.dayOfWeek).map(d => String(d).replace(/^.*\//, '')).join(', ');
            if (days && s.opens && s.closes) out.hours.push(`${days} ${s.opens}-${s.closes}`.slice(0, 120));
          }
          // makesOffer: services the business lists in its own data.
          for (const o of asList(node.makesOffer)) addOffer(o, sourceUrl, out, seenServices);
        }
        if (types.some(t => SERVICE_TYPES.has(t))) addOffer(node, sourceUrl, out, seenServices);
        if (types.some(t => PERSON_TYPES.has(t)) && node.name) {
          out.team.push({ name: String(node.name).slice(0, 80), role: node.jobTitle ? String(node.jobTitle).slice(0, 80) : null });
        }
      }
    }
    out.hours = [...new Set(out.hours)].slice(0, 14);
    out.team = dedupeBy(out.team, t => t.name.toLowerCase()).slice(0, 12);
    out.services = out.services.slice(0, 30);
  } catch { /* structured data never blocks learning */ }
  return out;
}

function addOffer(node, sourceUrl, out, seen) {
  if (!node || typeof node !== 'object') return;
  // An Offer wraps the thing offered; a Service/Product carries its own price.
  const item = node.itemOffered && typeof node.itemOffered === 'object' ? node.itemOffered : node;
  const name = String(item.name || node.name || '').trim();
  if (!name || name.length > 120) return;
  const offer = asList(node.offers)[0] || (typesOf(node).includes('offer') ? node : null);
  const spec = offer ? asList(offer.priceSpecification)[0] : null;
  const price = toPrice(offer?.price ?? spec?.price ?? item.price);
  if (price == null && !typesOf(item).some(t => SERVICE_TYPES.has(t))) return;
  const key = name.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  out.services.push({
    name: name.slice(0, 120),
    price,
    currency: offer?.priceCurrency || spec?.priceCurrency || item.priceCurrency || null,
    description: item.description ? String(item.description).slice(0, 200) : null,
    source_url: sourceUrl,
  });
}

function dedupeBy(list, key) {
  const seen = new Set();
  return list.filter(x => { const k = key(x); if (seen.has(k)) return false; seen.add(k); return true; });
}

/** Lines the model reads as facts, each naming the page it came from. */
export function structuredFacts(s) {
  if (!s) return '';
  const lines = [];
  for (const v of s.services || []) lines.push(`- Service: ${v.name}${v.price != null ? ` — ${v.currency && v.currency !== 'USD' ? v.currency + ' ' : '$'}${v.price}` : ''} (from ${v.source_url || 'site data'})`);
  for (const t of s.team || []) lines.push(`- Team: ${t.name}${t.role ? ` — ${t.role}` : ''}`);
  for (const h of s.hours || []) lines.push(`- Hours: ${h}`);
  return lines.join('\n');
}
