/**
 * api/lib/menu-sync.js — the booking system's menu and team, kept in step with LolaDesk.
 * ════════════════════════════════════════════════════════════════
 * menu = { services:[{ id?, name, category?, price?, minutes?, staff?:[{ name, minutes?, price? }] }], team:[{ id?, name, role? }] }
 *   • a service already on the menu gets its real length (and price);
 *   • new services and stylists are added; nothing is ever deleted or switched off;
 *   • what the owner changed by hand stays: a value is only replaced while it is still the untouched
 *     default, or exactly what the last sync wrote (kept in provider_mappings.metadata);
 *   • no length in the source → no guess: an existing service is left alone, a new one is reported.
 * dryRun:true returns the same report and writes nothing.
 */
import { ensureBookingBaseline, PLACEHOLDER_STAFF } from './booking-seed.js';

const key = (s) => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9+]+/g, ' ').replace(/\s+/g, ' ').trim();
const pos = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
const mins = (v) => { const n = pos(v); return n && n >= 5 && n <= 720 ? Math.round(n) : null; };
async function must(q) { const { data, error } = await q; if (error) throw new Error(error.message || 'database error'); return data; }

export async function applySyncedMenu(c, tenantId, menu, { provider, dryRun = false } = {}) {
  if (!c || !tenantId || !provider) return { ok: false, error: 'missing_input' };
  const src = (menu?.services || []).filter((s) => key(s?.name));
  const report = { ok: true, dry_run: dryRun, provider, lengths: [], prices: [], added: [], team_added: [], kept: [], no_length: [], not_in_source: [] };
  // An empty answer is a failed read, never "the salon has no services".
  if (!src.length) return { ok: false, error: 'empty_menu' };

  const [services, staff, maps] = await Promise.all([
    must(c.from('services').select('*').eq('tenant_id', tenantId)),
    must(c.from('staff').select('*').eq('tenant_id', tenantId)),
    must(c.from('provider_mappings').select('*').eq('tenant_id', tenantId).eq('provider', provider)),
  ]);
  const active = services.filter((s) => s.is_active !== false);
  const mapOf = (type, localId) => maps.find((m) => m.entity_type === type && m.local_id === localId) || null;
  const byExternal = (type, ext, rows) => { const m = maps.find((x) => x.entity_type === type && x.external_id === ext); return m ? rows.find((r) => r.id === m.local_id) || null : null; };
  const saveMap = async (type, localId, ext, metadata) => { if (!dryRun) await must(c.from('provider_mappings').upsert({ tenant_id: tenantId, provider, entity_type: type, local_id: localId, external_id: ext, metadata }, { onConflict: 'tenant_id,provider,entity_type,local_id' })); };

  const used = new Set(), seen = new Set(), localOf = new Map();
  for (const s of src) {
    const ext = String(s.id || 'name:' + key(s.name));
    if (seen.has(ext)) continue; seen.add(ext);
    const minutes = mins(s.minutes), price = pos(s.price);
    let row = byExternal('service', ext, services);
    if (row && row.is_active === false) { used.add(row.id); continue; }        // the owner switched it off
    if (!row) {
      const same = active.filter((x) => key(x.name) === key(s.name) && !used.has(x.id) && !mapOf('service', x.id));
      if (same.length > 1) { report.kept.push({ name: s.name, why: 'two services share this name' }); same.forEach((x) => used.add(x.id)); continue; }
      row = same[0] || null;
    }
    if (!row) {
      if (services.some((x) => x.is_active === false && key(x.name) === key(s.name))) continue;
      if (!minutes) { report.no_length.push(s.name); continue; }
      report.added.push({ name: s.name, minutes, price });
      if (dryRun) continue;
      const ins = await must(c.from('services').insert({ tenant_id: tenantId, name: String(s.name).trim().slice(0, 120), description: '', category: s.category || null,
        duration_minutes: minutes, active_duration_1_min: minutes, processing_duration_min: 0, active_duration_2_min: 0, price: price || 0, is_active: true }).select().single());
      used.add(ins.id); localOf.set(s, ins.id);
      await saveMap('service', ins.id, ext, { minutes, price });
      continue;
    }
    used.add(row.id); localOf.set(s, row.id);
    const last = mapOf('service', row.id)?.metadata || {};
    const patch = {}, wrote = { minutes: last.minutes ?? null, price: last.price ?? null };
    const now = Number(row.duration_minutes);
    if (!minutes) report.no_length.push(row.name);
    else if (now === minutes) wrote.minutes = minutes;
    else if (Number(row.processing_duration_min) > 0 || Number(row.active_duration_2_min) > 0) report.kept.push({ name: row.name, why: 'has its own processing time' });
    else if (last.minutes != null ? now === last.minutes : (!now || now === 60)) {
      Object.assign(patch, { duration_minutes: minutes, active_duration_1_min: minutes });
      wrote.minutes = minutes; report.lengths.push({ name: row.name, from: now || null, to: minutes });
    } else report.kept.push({ name: row.name, why: `set to ${now} min by hand`, source: minutes });
    const cost = Number(row.price) || 0;
    if (price && cost === price) wrote.price = price;
    else if (price && (last.price != null ? cost === Number(last.price) : !cost)) { patch.price = price; wrote.price = price; report.prices.push({ name: row.name, from: cost, to: price }); }
    else if (price) report.kept.push({ name: row.name, why: `priced $${cost} by hand`, source: price });
    if (!dryRun) {
      if (Object.keys(patch).length) await must(c.from('services').update(patch).eq('tenant_id', tenantId).eq('id', row.id));
      await saveMap('service', row.id, ext, wrote);
    }
  }
  report.not_in_source = active.filter((s) => !used.has(s.id)).map((s) => s.name);

  // ── the team ──
  const people = new Map();
  for (const p of [...(menu.team || []), ...src.flatMap((s) => s.staff || [])]) if (key(p?.name) && !people.has(key(p.name))) people.set(key(p.name), p);
  const staffId = new Map();
  for (const [k, p] of people) {
    const ext = String(p.id || 'name:' + k);
    let row = byExternal('staff', ext, staff) || staff.find((x) => key(x.name) === k) || null;
    // "Meddy" in LolaDesk is "Meddy T." there, when only one of each can be meant.
    if (!row) {
      const first = k.split(' ')[0], here = staff.filter((x) => key(x.name) === first), there = [...people.keys()].filter((x) => x.split(' ')[0] === first);
      if (here.length === 1 && there.length === 1) row = here[0];
    }
    if (!row) {
      report.team_added.push(p.name);
      if (dryRun) continue;
      row = await must(c.from('staff').insert({ tenant_id: tenantId, name: String(p.name).trim().slice(0, 80), role: p.role || 'Stylist', is_active: true }).select().single());
    }
    if (row.is_active === false) continue;
    staffId.set(k, row.id);
    await saveMap('staff', row.id, ext, {});
  }
  if (!dryRun && report.team_added.length) {
    await ensureBookingBaseline(tenantId);          // new stylists get the salon's opening hours
    for (const s of staff.filter((x) => x.name === PLACEHOLDER_STAFF && x.is_active !== false)) await must(c.from('staff').update({ is_active: false }).eq('tenant_id', tenantId).eq('id', s.id));
  }

  // ── who does what, and each stylist's own time — only for stylists whose services nobody has picked yet ──
  if (!dryRun && staffId.size) {
    const ids = [...staffId.values()];
    const links = await must(c.from('staff_services').select('*').in('staff_id', ids));
    const fresh = new Set(ids.filter((id) => !links.some((l) => l.staff_id === id)));
    const rows = new Map();
    for (const s of src) for (const p of s.staff || []) {
      const sid = staffId.get(key(p.name)), svc = localOf.get(s);
      if (!sid || !svc || !fresh.has(sid)) continue;
      const m = mins(p.minutes), pr = pos(p.price);
      rows.set(sid + svc, { tenant_id: tenantId, staff_id: sid, service_id: svc, custom_duration_minutes: m && m !== mins(s.minutes) ? m : null, custom_price: pr && pr !== pos(s.price) ? pr : null });
    }
    if (rows.size) { await must(c.from('staff_services').upsert([...rows.values()], { onConflict: 'staff_id,service_id' })); report.skills = rows.size; }
  }
  return report;
}
