/**
 * api/lib/service-length.js — how long a service really takes. One rule, every surface.
 * ════════════════════════════════════════════════════════════════
 * The `services` table gives active_duration_1_min a default of 45, so nearly every service carries a
 * stray 45 / 0 / 0. Phases therefore only count when there is a real processing gap (or a second
 * active part); otherwise duration_minutes — what the owner or the booking system says — is the length.
 */
const n0 = (v) => Math.max(0, Number(v ?? 0) || 0);

/** → { active1, processing, active2, total } in minutes. customMinutes: this stylist's own time. */
export function servicePhases(service, customMinutes = null) {
  const a1 = n0(service?.active_duration_1_min), p = n0(service?.processing_duration_min), a2 = n0(service?.active_duration_2_min);
  if (p || a2) return { active1: a1, processing: p, active2: a2, total: a1 + p + a2 };
  const total = Math.max(5, n0(customMinutes) || n0(service?.duration_minutes) || a1 || 60);
  return { active1: total, processing: 0, active2: 0, total };
}
export const serviceMinutes = (service, customMinutes = null) => servicePhases(service, customMinutes).total;
