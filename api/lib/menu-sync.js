/**
 * api/lib/menu-sync.js — the booking system's menu and team, kept in step with LolaDesk.
 * ════════════════════════════════════════════════════════════════
 * menu = { services:[{ id?, name, category?, price?, minutes?, staff?:[{ name, minutes?, price? }] }], team:[{ id?, name, role? }] }
 *   • a service already on the menu gets its real length (and price);
 *   • new services and stylists are added; nothing is ever deleted. retire:'all' hides what the booking system
 *     doesn't have, retire:'gone' only what it used to have and dropped (and brings it back if it returns);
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

export async function applySyncedMenu(c, tenantId, menu, { provider, dryRun = false, retire = false, freshSince = null, hidden = [] } = {}) {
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
  const mapRow = (type, localId, ext, metadata) => ({ tenant_id: tenantId, provider, entity_type: type, local_id: localId, external_id: ext, metadata });
  const saveMaps = async (rows) => { if (!dryRun && rows.length) await must(c.from('provider_mappings').upsert(rows, { onConflict: 'tenant_id,provider,entity_type,local_id' })); };
  const saveMap = (type, localId, ext, metadata) => saveMaps([mapRow(type, localId, ext, metadata)]);
  // Written from the website moments ago, in this same onboarding: a reading, not the owner's choice.
  const fresh = (row) => !!freshSince && Date.parse(row.created_at || '') >= freshSince;
  const later = [], inserts = [], returned = [];

  const used = new Set(), seen = new Set(), localOf = new Map();
  for (const s of src) {
    const ext = String(s.id || 'name:' + key(s.name));
    if (seen.has(ext)) continue; seen.add(ext);
    const minutes = mins(s.minutes), price = pos(s.price);
    let row = byExternal('service', ext, services);
    const back = (x) => x.is_active === false && (mapOf('service', x.id)?.metadata?.gone || hidden.includes(x.id)
      || (!mapOf('service', x.id) && key(x.name) === 'consultation' && !Number(x.price)));   // hidden by a sync or a starter stand-in, not by the owner
    if (!row) row = services.find((x) => back(x) && !used.has(x.id) && key(x.name) === key(s.name)) || null;
    const returning = !!row && back(row);
    if (returning) returned.push(row.id);
    if (row && row.is_active === false && !returning) { used.add(row.id); continue; }        // the owner switched it off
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
      inserts.push({ s, ext, minutes, price, row: { tenant_id: tenantId, name: String(s.name).trim().slice(0, 120), description: '', category: s.category || null,
        duration_minutes: minutes, active_duration_1_min: minutes, processing_duration_min: 0, active_duration_2_min: 0, price: price || 0, is_active: true } });
      continue;
    }
    used.add(row.id); localOf.set(s, row.id);
    const last = mapOf('service', row.id)?.metadata || {};
    const patch = returning ? { is_active: true } : {}, guess = fresh(row), wrote = { minutes: last.minutes ?? null, price: last.price ?? null };
    const now = Number(row.duration_minutes);
    if (!minutes) report.no_length.push(row.name);
    else if (now === minutes && !guess) wrote.minutes = minutes;
    else if (!guess && (Number(row.processing_duration_min) > 0 || Number(row.active_duration_2_min) > 0)) report.kept.push({ name: row.name, why: 'has its own processing time' });
    else if (guess || (last.minutes != null ? now === last.minutes : (!now || now === 60))) {
      Object.assign(patch, { duration_minutes: minutes, active_duration_1_min: minutes, processing_duration_min: 0, active_duration_2_min: 0 });
      wrote.minutes = minutes; if (now !== minutes) report.lengths.push({ name: row.name, from: now || null, to: minutes });
    } else report.kept.push({ name: row.name, why: `you have ${now} min`, source: minutes });
    const cost = Number(row.price) || 0;
    if (price && cost === price) wrote.price = price;
    else if (price && (guess || (last.price != null ? cost === Number(last.price) : !cost))) { patch.price = price; wrote.price = price; report.prices.push({ name: row.name, from: cost, to: price }); }
    else if (price) report.kept.push({ name: row.name, why: `your price is $${cost}`, source: price });
    if (!dryRun) {
      if (Object.keys(patch).length) await must(c.from('services').update(patch).eq('tenant_id', tenantId).eq('id', row.id));
      later.push(mapRow('service', row.id, ext, wrote));
    }
  }
  if (inserts.length) {
    const made = await must(c.from('services').insert(inserts.map((x) => x.row)).select());
    for (const x of inserts) {
      const row = made.find((m) => m.name === x.row.name && !used.has(m.id));
      if (!row) continue;
      used.add(row.id); localOf.set(x.s, row.id);
      later.push(mapRow('service', row.id, x.ext, { minutes: x.minutes, price: x.price }));
    }
  }
  await saveMaps(later);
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

  // ── retire: hidden, never deleted — and never one a client is already booked for. Once Lola has hidden a
  //    service and the owner shows it again, it stays. ──
  if (retire) {
    const gone = active.filter((s) => !used.has(s.id) && (retire === 'gone' ? mapOf('service', s.id) && !mapOf('service', s.id).metadata?.gone : true));
    const busy = gone.length ? await must(c.from('bookings').select('service_id,status').eq('tenant_id', tenantId).in('service_id', gone.map((s) => s.id)).gte('start_time', new Date().toISOString())) : [];
    const keepIds = new Set((busy || []).filter((b) => !/^cancel/i.test(b.status || '')).map((b) => b.service_id));
    const hide = gone.filter((s) => !keepIds.has(s.id));
    report.hidden = hide.map((s) => s.name);
    report.hidden_ids = hide.map((s) => s.id);
    if (!dryRun && hide.length) {
      await must(c.from('services').update({ is_active: false }).eq('tenant_id', tenantId).in('id', report.hidden_ids));
      await saveMaps(hide.map((s) => mapOf('service', s.id)).filter(Boolean).map((m) => mapRow('service', m.local_id, m.external_id, { ...(m.metadata || {}), gone: true })));
    }
  }
  report.returned_ids = returned;      // shown again: from here on, off means the owner switched it off
  report.services_total = used.size + (dryRun ? report.added.length : 0);
  report.team_total = [...people.values()].map((p) => p.name);
  return report;
}

/** The salon's booking link → its menu and team, in LolaDesk. */
export async function syncFromLink(c, tenant, opts = {}) {
  const link = await import('./connectors/boulevard-link.js');
  const slug = link.slugFrom(tenant?.booking_url);
  if (!slug) return { ok: false, error: 'link_not_supported' };
  const P = link.PROVIDER, ext = 'salon:' + slug.toLowerCase();
  const mine = (q) => q.eq('tenant_id', tenant.id).eq('provider', P).eq('entity_type', 'location').eq('local_id', tenant.id);
  try {
    const state = await must(mine(c.from('provider_mappings').select('*')).maybeSingle());
    const meta = state?.external_id === ext ? state.metadata || {} : {};
    const retire = opts.retire === 'auto' ? (meta.done_at ? 'gone' : 'all') : opts.retire;
    if (opts.dryRun) return await applySyncedMenu(c, tenant.id, await link.readMenu(tenant.booking_url), { ...opts, retire, hidden: meta.hidden || [], provider: P });
    // One sync at a time per salon (onboarding can save the link from two steps at once).
    const now = Date.now(), running = { ...meta, started: now };
    if (state && now - (Number(state.metadata?.started) || 0) < 90e3) return { ok: false, error: 'already_running' };
    if (state) await must(mine(c.from('provider_mappings').update({ external_id: ext, metadata: running })));
    else {
      const { error } = await c.from('provider_mappings').insert({ tenant_id: tenant.id, provider: P, entity_type: 'location', local_id: tenant.id, external_id: ext, metadata: running });
      if (error) return { ok: false, error: error.code === '23505' ? 'already_running' : 'sync_failed', message: error.message };
    }
    let r, done = { ...meta };
    try {
      r = await applySyncedMenu(c, tenant.id, await link.readMenu(tenant.booking_url), { ...opts, retire, hidden: meta.hidden || [], provider: P });
      if (r.ok) done = { ...done, done_at: new Date().toISOString(), hidden: [...new Set([...(meta.hidden || []).filter((id) => !r.returned_ids.includes(id)), ...(r.hidden_ids || [])])] };
      return { ...r, first: !meta.done_at };
    } finally { await mine(c.from('provider_mappings').update({ metadata: done })); }
  } catch (e) { return { ok: false, error: e?.code || 'sync_failed', message: String(e?.message || e).slice(0, 200) }; }
}

/**
 * The automatic one — onboarding, a new link, every night. Nothing for the owner to press.
 * Uses the salon's booking link, or the Boulevard link found on its own website (which then becomes its booking link).
 * First time: LolaDesk takes Boulevard's menu, and what Boulevard can't book is hidden. After that it only follows changes.
 * An owner who chose to book in LolaDesk's own calendar, or set another booking link, is left alone.
 */
export async function autoSync(c, tenantId, { found = null, freshSince = null } = {}) {
  try {
    const link = await import('./connectors/boulevard-link.js');
    const { isOwnLink } = await import('./booking-link.js');
    const [t, bs] = await Promise.all([
      must(c.from('tenants').select('*').eq('id', tenantId).maybeSingle()),
      must(c.from('booking_settings').select('metadata').eq('tenant_id', tenantId).maybeSingle()),
    ]);
    if (!t) return { ok: false, error: 'no_salon' };
    if (bs?.metadata?.lola_booking === 'loladesk') return { ok: false, error: 'own_calendar' };
    let url = String(t.booking_url || '').trim();
    if (url && !isOwnLink(url) && !link.slugFrom(url)) return { ok: false, error: 'link_not_supported' };
    if (!link.slugFrom(url)) {
      let k = t.knowledge; if (typeof k === 'string') { try { k = JSON.parse(k); } catch { k = null; } }
      url = [found, k?.booking_link].find((u) => link.slugFrom(u)) || '';
      if (!url) return { ok: false, error: 'link_not_supported' };
    }
    url = link.bookingPageFor(url);
    const r = await syncFromLink(c, { id: tenantId, booking_url: url }, { retire: 'auto', freshSince });
    // Only a link that really opened the salon's menu becomes its booking link.
    if (r.ok && url !== t.booking_url) await must(c.from('tenants').update({ booking_url: url }).eq('id', tenantId));
    return r.ok ? { ...r, booking_url: url } : r;
  } catch (e) { return { ok: false, error: 'sync_failed', message: String(e?.message || e).slice(0, 200) }; }
}

/** What Lola tells the owner after an automatic sync. */
export function syncSay(r) {
  if (!r?.ok) return '';
  const n = r.services_total, team = r.team_total || [];
  return `I synced your Boulevard: ${n} service${n === 1 ? '' : 's'} with their real lengths and prices${team.length ? `, and ${team.slice(0, 4).join(', ')}${team.length > 4 ? ` and ${team.length - 4} more` : ''}` : ''}. I check your real open times there, and I’ll keep it in step every night.`;
}

/** Every night, every salon with a Boulevard link — including any whose onboarding sync didn't finish. */
export async function syncLinkedMenus(c, { budgetMs = 20000 } = {}) {
  const started = Date.now(), out = { synced: 0, failed: [] };
  const link = await import('./connectors/boulevard-link.js');
  const rows = await must(c.from('tenants').select('id,booking_url,knowledge'));
  const maps = await must(c.from('provider_mappings').select('tenant_id,metadata').eq('provider', link.PROVIDER).eq('entity_type', 'location'));
  const last = new Map(maps.map((m) => [m.tenant_id, Date.parse(m.metadata?.done_at || '') || 0]));
  const due = rows.filter((t) => link.slugFrom(t.booking_url) || /blvd\.app\/@|joinblvd\.com\/b\//i.test(typeof t.knowledge === 'string' ? t.knowledge : JSON.stringify(t.knowledge || '')))
    .sort((a, b) => (last.get(a.id) || 0) - (last.get(b.id) || 0));      // longest-waiting first, so nobody is always cut off
  for (const t of due) {
    if (Date.now() - started > budgetMs) { out.cut_short = true; break; }
    const r = await autoSync(c, t.id);
    if (r.ok) out.synced++; else if (!['link_not_supported', 'own_calendar'].includes(r.error)) out.failed.push({ tenant_id: t.id, error: r.error });
  }
  return out;
}
