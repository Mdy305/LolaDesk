/**
 * api/lib/email-booking-apply.js — put one parsed booking email on the salon's calendar.
 * ════════════════════════════════════════════════════════════════════════════
 * Writes ONLY to cached_availability under provider 'email_sync' — the same busy-time table
 * every connected platform uses, so Lola never double-books it. It never creates a LolaDesk
 * booking, never texts the client, and never pushes anything back to the platform: the email
 * floor is read-only by design, and Lola says so.
 *
 *   applyEmailBooking(c, tenant, parsed) → { ok, action: 'booked'|'moved'|'cancelled', id }
 */
export const EMAIL_PROVIDER = 'email_sync';

export async function applyEmailBooking(c, tenant, p, { now = new Date(), upsertClient = null } = {}) {
  if (!c || !tenant?.id || !p?.ok) return { ok: false, error: 'bad_input' };
  const base = {
    tenant_id: tenant.id,
    provider: EMAIL_PROVIDER,
    external_booking_id: p.external_id,
    starts_at: p.starts_at,
    ends_at: p.ends_at,
    duration_min: p.duration_min,
    staff_id: p.staff || null,
    service: p.service || null,
    client_name: p.client_name || null,
    last_synced_at: now.toISOString(),
  };

  let action = p.kind === 'cancelled' ? 'cancelled' : 'booked';

  if (p.kind === 'cancelled') {
    // Match the booking we saw earlier: by id, else by same start + client name.
    let { data: hit } = await c.from('cached_availability').select('id,external_booking_id')
      .eq('tenant_id', tenant.id).eq('provider', EMAIL_PROVIDER).eq('external_booking_id', p.external_id).limit(1);
    if (!hit?.length && p.client_name) {
      ({ data: hit } = await c.from('cached_availability').select('id,external_booking_id')
        .eq('tenant_id', tenant.id).eq('provider', EMAIL_PROVIDER).eq('starts_at', p.starts_at).ilike('client_name', p.client_name).limit(1));
    }
    if (hit?.length) {
      const { error } = await c.from('cached_availability').update({ status: 'cancelled', last_synced_at: now.toISOString() }).eq('id', hit[0].id);
      if (error) return { ok: false, error: error.message };
      return { ok: true, action, id: hit[0].external_booking_id, known: true };
    }
    // A cancellation of something we never saw still frees a slot worth filling.
    const { error } = await c.from('cached_availability').upsert({ ...base, status: 'cancelled' }, { onConflict: 'tenant_id,provider,external_booking_id' });
    if (error) return { ok: false, error: error.message };
    return { ok: true, action, id: p.external_id, known: false };
  }

  // booked / rescheduled: same confirmation id → the row moves; a new id → a new row.
  if (p.kind === 'rescheduled') {
    const { data: prev } = await c.from('cached_availability').select('id').eq('tenant_id', tenant.id).eq('provider', EMAIL_PROVIDER).eq('external_booking_id', p.external_id).limit(1);
    if (prev?.length) action = 'moved';
  }
  const { error } = await c.from('cached_availability').upsert({ ...base, status: 'booked' }, { onConflict: 'tenant_id,provider,external_booking_id' });
  if (error) return { ok: false, error: error.message };

  if (upsertClient && (p.client_phone || p.client_email)) {
    try { await upsertClient(tenant.id, { phone: p.client_phone || undefined, name: p.client_name || undefined, email: p.client_email || undefined }); } catch { /* the calendar write is what matters */ }
  }
  return { ok: true, action, id: p.external_id };
}

export default { applyEmailBooking, EMAIL_PROVIDER };
