// Quiet hours for outbound calls. Lola only phones people between 9:00 and 20:00 in the SALON's local time.
// (Texts and WhatsApp have their own rules.) Anything outside the window is skipped, not dropped: the 24h look-back
// keeps the caller eligible until the window opens.
export const CALL_FROM_HOUR = 9;   // inclusive
export const CALL_TO_HOUR = 20;    // exclusive — the last call can start at 19:59

export function localHour(nowMs, timeZone) {
  try {
    const h = new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: timeZone || 'America/New_York' }).format(new Date(nowMs));
    const n = parseInt(h, 10);
    return Number.isFinite(n) ? n % 24 : null;
  } catch (_) { return null; }
}

// Fails CLOSED: an unreadable time zone or clock means "not allowed", never "call anyway".
export function withinCallHours(nowMs, timeZone) {
  const h = localHour(nowMs, timeZone);
  return h !== null && h >= CALL_FROM_HOUR && h < CALL_TO_HOUR;
}
