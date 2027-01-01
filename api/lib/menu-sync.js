/**
 * api/lib/menu-sync.js — the booking system's menu and team, kept in step with LolaDesk.
 * ════════════════════════════════════════════════════════════════
 * menu = { services:[{ id?, name, category?, price?, minutes?, staff?:[{ name, minutes?, price? }] }], team:[{ id?, name, role? }] }
 *   • a service already on the menu gets its real length (and price);
 *   • new services and stylists are added; nothing is ever deleted, and nothing is hidden unless the owner asks (retire);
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

export async function applySyncedMenu(c, tenantId, menu, { provider, dryRun = false, retire = false } = {}) {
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
    } else report.kept.push({ name: row.name, why: `you have ${now} min`, source: minutes });
    const cost = Number(row.price) || 0;
    if (price && cost === price) wrote.price = price;
    else if (price && (last.price != null ? cost === Number(last.price) : !cost)) { patch.price = price; wrote.price = price; report.prices.push({ name: row.name, from: cost, to: price }); }
    else if (price) report.kept.push({ name: row.name, why: `your price is $${cost}`, source: price });
    if (!dryRun) {
      if (Object.keys(patch).length) await must(c.from('services').update(patch).eq('tenant_id', tenantId).eq('id', row.id));
      await saveMap('service', row.id, ext, wrote);
    }
  }
  report.not_in_source = active.filter((s) => !used.has(s.id)).map((s) => s.name);

  // ── the team ──
  const people = new Map();
  for (const p of [...(menu.team || []), ...src.flatMap((s) => s.staff || [])]) if (key(p?.name) && !people.has(key(p.name))) people.set(key(p.name), p);
  const staffId = new Map(), extOf = new Map();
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
    staffId.set(k, row.id); extOf.set(row.id, ext);
    if (!mapOf('staff', row.id)) await saveMap('staff', row.id, ext, {});
  }
  if (!dryRun && report.team_added.length) {
    await ensureBookingBaseline(tenantId);          // new stylists get the salon's opening hours
    for (const s of staff.filter((x) => x.name === PLACEHOLDER_STAFF && x.is_active !== false)) await must(c.from('staff').update({ is_active: false }).eq('tenant_id', tenantId).eq('id', s.id));
  }

  // ── who does what, and each stylist's own time and price. A stylist whose services were picked by hand
  //    is left alone; for the others only links still exactly as the last sync wrote them are changed. ──
  if (!dryRun && staffId.size) {
    const want = new Map();
    for (const s of src) for (const p of s.staff || []) {
      const sid = staffId.get(key(p.name)), svc = localOf.get(s);
      if (!sid || !svc) continue;
      const m = mins(p.minutes), pr = pos(p.price);
      if (!want.has(sid)) want.set(sid, {});
      want.get(sid)[svc] = [m && m !== mins(s.minutes) ? m : null, pr && pr !== pos(s.price) ? pr : null];
    }
    const links = await must(c.from('staff_services').select('*').in('staff_id', [...staffId.values()]));
    report.skills = 0;
    for (const [sid, next] of want) {
      const mine = links.filter((l) => l.staff_id === sid), sm = mapOf('staff', sid), last = sm?.metadata?.links || null;
      if (!last && mine.length) continue;
      const cur = new Map(mine.map((l) => [l.service_id, [l.custom_duration_minutes ?? null, l.custom_price == null ? null : Number(l.custom_price)]]));
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      const put = [], drop = [], keep = {};
      for (const [svc, v] of Object.entries(next)) {
        const have = cur.get(svc), was = last?.[svc];
        if (have ? (same(have, v) || (was && same(have, was))) : !was) { keep[svc] = v; if (!have || !same(have, v)) put.push({ tenant_id: tenantId, staff_id: sid, service_id: svc, custom_duration_minutes: v[0], custom_price: v[1] }); }
        else if (was) keep[svc] = was;
      }
      for (const [svc, was] of Object.entries(last || {})) if (!next[svc] && cur.has(svc) && same(cur.get(svc), was)) drop.push(svc);
      if (put.length) await must(c.from('staff_services').upsert(put, { onConflict: 'staff_id,service_id' }));
      if (drop.length) await must(c.from('staff_services').delete().eq('staff_id', sid).in('service_id', drop));
      await saveMap('staff', sid, extOf.get(sid), { links: keep });
      report.skills += put.length;
    }
  }

  // ── retire:true (the owner asked): services the booking system doesn't have are hidden, never deleted —
  //    unless a client is already booked for one. ──
  if (retire) {
    const gone = active.filter((s) => !used.has(s.id));
    const busy = gone.length ? await must(c.from('bookings').select('service_id,status').eq('tenant_id', tenantId).in('service_id', gone.map((s) => s.id)).gte('start_time', new Date().toISOString())) : [];
    const keepIds = new Set((busy || []).filter((b) => !/^cancel/i.test(b.status || '')).map((b) => b.service_id));
    const hide = gone.filter((s) => !keepIds.has(s.id));
    report.hidden = hide.map((s) => s.name);
    if (!dryRun && hide.length) await must(c.from('services').update({ is_active: false }).eq('tenant_id', tenantId).in('id', hide.map((s) => s.id)));
  }
  return report;
}

/** The salon's booking link → its menu and team, in LolaDesk. */
export async function syncFromLink(c, tenant, opts = {}) {
  const link = await import('./connectors/boulevard-link.js');
  if (!link.slugFrom(tenant?.booking_url)) return { ok: false, error: 'link_not_supported' };
  try { return await applySyncedMenu(c, tenant.id, await link.readMenu(tenant.booking_url), { ...opts, provider: link.PROVIDER }); }
  catch (e) { return { ok: false, error: e?.code || 'sync_failed', message: String(e?.message || e).slice(0, 200) }; }
}

/** Nightly: salons that have synced from their link once stay in step with it. */
export async function syncLinkedMenus(c, { budgetMs = 20000 } = {}) {
  const started = Date.now(), out = { synced: 0, failed: [] };
  const rows = await must(c.from('provider_mappings').select('tenant_id').eq('provider', 'boulevard_link').eq('entity_type', 'staff'));
  for (const id of new Set(rows.map((r) => r.tenant_id))) {
    if (Date.now() - started > budgetMs) { out.cut_short = true; break; }
    const t = await must(c.from('tenants').select('id,booking_url').eq('id', id).maybeSingle());
    const r = t ? await syncFromLink(c, t) : null;
    if (r?.ok) out.synced++; else if (r) out.failed.push({ tenant_id: id, error: r.error });
  }
  return out;
}
