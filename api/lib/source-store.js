/**
 * api/lib/source-store.js — keep every raw source the onboarding reads.
 * ════════════════════════════════════════════════════════════════════
 * Onboarding used to keep only the model's summary of a salon's website, menu
 * and reviews, so nothing could be re-read, searched or cited later. This module
 * stores each source's text in `tenant_sources` (one row per tenant + source key,
 * with a content hash so unchanged text isn't rewritten).
 *
 * Contract: saveSources NEVER throws. Storing is best-effort bookkeeping — a
 * failure here must never fail onboarding (the learn flow already works without it).
 */
import { createHash } from 'node:crypto';

export const SOURCE_KINDS = ['website_page', 'booking_page', 'google_profile', 'google_review', 'instagram_profile', 'menu_notes', 'location'];
const MAX_TEXT = 200000;   // per source, characters — bounds row size
const MAX_SOURCES = 40;    // per call — bounds work per onboarding run

/** Stable key per source: the URL for pages, the kind for single-source items. */
export function sourceKey(kind, url) {
  return url ? String(url).trim().slice(0, 500) : String(kind);
}

export function contentHash(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

/**
 * docs: [{ kind, url?, text }] — kind must be one of SOURCE_KINDS.
 * → { saved, skipped, failed } (counts only; never throws).
 */
export async function saveSources(c, tenantId, docs = []) {
  const out = { saved: 0, skipped: 0, failed: 0 };
  try {
    if (!c || !tenantId || !Array.isArray(docs) || !docs.length) return out;
    const list = docs.slice(0, MAX_SOURCES);
    const rows = [];
    for (const d of list) {
      const kind = SOURCE_KINDS.includes(d?.kind) ? d.kind : null;
      const text = String(d?.text || '').replace(/\u0000/g, '').slice(0, MAX_TEXT);
      if (!kind || !text.trim()) { out.skipped++; continue; }
      rows.push({
        tenant_id: tenantId,
        source_key: sourceKey(kind, d.url),
        kind,
        url: d.url ? String(d.url).slice(0, 2000) : null,
        content_hash: contentHash(text),
        raw_text: text,
        bytes: Buffer.byteLength(text, 'utf8'),
        fetched_at: new Date().toISOString(),
      });
    }
    if (!rows.length) return out;
    // Same text as the last run → nothing to rewrite.
    const keys = rows.map(r => r.source_key);
    const { data: prior } = await c.from('tenant_sources').select('source_key, content_hash')
      .eq('tenant_id', tenantId).in('source_key', keys);
    const known = new Map((prior || []).map(p => [p.source_key, p.content_hash]));
    const changed = rows.filter(r => known.get(r.source_key) !== r.content_hash);
    out.skipped += rows.length - changed.length;
    if (!changed.length) return out;
    const { error } = await c.from('tenant_sources').upsert(changed, { onConflict: 'tenant_id,source_key' });
    if (error) { out.failed += changed.length; console.warn('[source-store] save failed:', String(error.message || error).slice(0, 160)); }
    else out.saved += changed.length;
  } catch (e) {
    out.failed += 1;
    console.warn('[source-store] save skipped:', String(e?.message || e).slice(0, 160));
  }
  return out;
}
