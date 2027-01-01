// The booking system's menu → LolaDesk: real lengths, prices and stylists; the owner's own edits stay.
process.env.SUPABASE_URL = 'https://fake.supabase.co'; process.env.SUPABASE_SERVICE_KEY = 'k';
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.log('FAIL', m); } else console.log('ok  ', m); };
const { T } = await import('./fake-supabase.mjs');
const { createClient } = await import('@supabase/supabase-js');
const { applySyncedMenu } = await import('../../api/lib/menu-sync.js');
const { servicePhases, serviceMinutes } = await import('../../api/lib/service-length.js');
const { getAvailability } = await import('../../api/lib/availability-engine-v2.js');

const junk = { active_duration_1_min: 45, processing_duration_min: 0, active_duration_2_min: 0 };
ok(serviceMinutes({ duration_minutes: 180, ...junk }) === 180, 'the stray 45-minute default never shortens a service');
ok(serviceMinutes({ duration_minutes: 180, ...junk }, 210) === 210, 'a stylist’s own time wins');
ok(servicePhases({ duration_minutes: 105, active_duration_1_min: 45, processing_duration_min: 30, active_duration_2_min: 30 }).processing === 30, 'real processing time still counts');

const TID = 't1', c = createClient();
const S = (id, name, d, price, extra = {}) => ({ id, tenant_id: TID, name, duration_minutes: d, price, is_active: true, ...junk, ...extra });
T.services = [S('a', 'Signature Balayage', 60, 250), S('b', 'Blowout', 50, 65), S('c', 'Root Refresh', 60, 0), S('d', 'Old Special', 60, 20),
  S('e', 'Color Melt', 105, 150, { processing_duration_min: 30, active_duration_2_min: 30 }), S('x', 'Retired Perm', 60, 90, { is_active: false }),
  { ...S('z', 'Signature Balayage', 60, 1), tenant_id: 'other' }];
T.staff = [{ id: 's1', tenant_id: TID, name: 'Meddy', is_active: true }];
T.staff_schedules = [1, 2, 3, 4, 5, 6, 0].map((d) => ({ id: 'h' + d, tenant_id: TID, staff_id: 's1', day_of_week: d, start_time: '12:00:00', end_time: '20:00:00' }));
T.staff_services = []; T.provider_mappings = []; T.tenants = [{ id: TID, name: 'Salon' }]; T.booking_settings = [{ tenant_id: TID, timezone: 'America/New_York', minimum_notice_minutes: 0, booking_horizon_days: 90, slot_interval_minutes: 15 }];
const menu = { services: [
  { id: 'B1', name: 'Signature  Balayage', price: 250, minutes: 180, staff: [{ name: 'Meddy T', minutes: 180 }, { name: 'Alice', minutes: 210 }] },
  { id: 'B2', name: 'Blowout', price: 65, minutes: 45 }, { id: 'B3', name: 'Root Refresh', price: 95, minutes: 90 },
  { id: 'B4', name: 'Scalp Facial', price: 80, minutes: 40 }, { id: 'B5', name: 'Mystery', price: 10 },
  { id: 'B6', name: 'Color Melt', price: 150, minutes: 120 }, { id: 'B7', name: 'Retired Perm', price: 90, minutes: 90 }], team: [] };
const before = JSON.stringify(T);
let r = await applySyncedMenu(c, TID, menu, { provider: 'booking_link', dryRun: true });
ok(r.ok && r.lengths.length === 2 && JSON.stringify(T) === before, 'a dry run reports and writes nothing');
r = await applySyncedMenu(c, TID, menu, { provider: 'booking_link' });
const g = (id) => T.services.find((s) => s.id === id);
ok(g('a').duration_minutes === 180 && g('a').active_duration_1_min === 180, 'Balayage gets its real 3 hours');
ok(g('b').duration_minutes === 50 && r.kept.some((k) => k.name === 'Blowout'), 'a length the owner set by hand stays');
ok(g('c').price === 95 && g('c').duration_minutes === 90, 'a missing price is filled');
ok(g('e').duration_minutes === 105, 'processing time the owner set up stays');
ok(T.services.some((s) => s.tenant_id === TID && s.name === 'Scalp Facial' && s.duration_minutes === 40), 'a new service is added');
ok(!T.services.some((s) => s.name === 'Mystery') && r.no_length.includes('Mystery'), 'no length → reported, never guessed');
ok(g('d').is_active && r.not_in_source.includes('Old Special'), 'nothing is deleted');
ok(g('x').is_active === false && T.services.filter((s) => s.name === 'Retired Perm').length === 1, 'a service the owner switched off stays off');
ok(g('z').duration_minutes === 60, 'another salon is never touched');
const alice = T.staff.find((s) => s.name === 'Alice');
ok(alice && T.staff.length === 2, 'Alice is added; Meddy T is matched to Meddy, not duplicated');
ok(T.staff_schedules.some((h) => h.staff_id === alice?.id), 'the new stylist has hours');
ok(T.staff_services.find((l) => l.staff_id === alice?.id)?.custom_duration_minutes === 210, 'Alice keeps her own balayage time');
const n = T.services.length; r = await applySyncedMenu(c, TID, menu, { provider: 'booking_link' });
ok(T.services.length === n && !r.lengths.length && !r.added.length && !r.team_added.length, 'running it again changes nothing');
menu.services[0].minutes = 195; r = await applySyncedMenu(c, TID, menu, { provider: 'booking_link' });
ok(g('a').duration_minutes === 195, 'a later change in the booking system comes through');
g('a').duration_minutes = 240; menu.services[0].minutes = 200; await applySyncedMenu(c, TID, menu, { provider: 'booking_link' });
ok(g('a').duration_minutes === 240, 'an owner edit after a sync stays');
ok((await applySyncedMenu(c, TID, { services: [] }, { provider: 'booking_link' })).ok === false, 'an empty read changes nothing');
g('a').duration_minutes = 180;
const day = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
const av = await getAvailability({ tenantId: TID, serviceId: 'a', date: day, staffId: 's1', limit: 500 });
const lastSlot = av.slots?.[av.slots.length - 1];
ok(lastSlot && new Date(lastSlot.starts_at).toLocaleTimeString('en-US', { timeZone: 'America/New_York' }).startsWith('5:00:00 PM'), 'a 3-hour balayage is never offered after 5 PM when closing is 8 PM');
process.exit(fails ? 1 : 0);
