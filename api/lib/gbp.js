/**
 * api/lib/gbp.js — the owner's Google Business Profile, read with the Google sign-in they gave
 * (Settings → Integrations, or "Connect Google" in onboarding; provider 'google_gmb').
 * Accounts and locations come from Google's current APIs; reviews are only on the v4 API.
 * Every failure is returned as a reason, never thrown, so the caller can say what to do next.
 */
import { getTenantIntegrations, upsertIntegration } from './db.js';
import { refreshToken } from './connectors/google-gmb.js';

const ACC = 'https://mybusinessaccountmanagement.googleapis.com/v1';
const INFO = 'https://mybusinessbusinessinformation.googleapis.com/v1';
const V4 = 'https://mybusiness.googleapis.com/v4';
export const LOCATION_MASK = 'name,title,storefrontAddress,categories,regularHours,phoneNumbers,websiteUri,profile,metadata';

export async function gcall(url, token) {
  const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j?.error?.message || r.statusText || 'Google request failed'); e.status = r.status; throw e; }
  return j;
}

/** Plain-words reason for a Google failure. */
export function gbpReason(e) {
  const m = String(e?.message || e || '');
  if (e?.status === 401) return { code: 'google_signin_expired', say: 'Google signed Lola out. Connect Google again.' };
  if (e?.status === 403 || /has not been used|disabled|not been enabled|quota|permission/i.test(m)) return { code: 'google_access_pending', say: 'Google hasn’t turned on Business Profile access for LolaDesk yet, so I can’t read your reviews. I still have your Maps listing.' };
  if (e?.status === 429) return { code: 'google_busy', say: 'Google is busy. Try again in a minute.' };
  return { code: 'google_error', say: 'I couldn’t read your Google profile just now.' };
}

/** → { ok, token, account, location } or { ok:false, error, say } */
export async function gbpConnection(tenantId) {
  const rows = await getTenantIntegrations(tenantId);
  const row = rows.find((i) => i.provider === 'google_gmb');
  if (!row?.access_token) return { ok: false, error: 'google_not_connected', say: 'Connect your Google account and I’ll read every review.' };
  let token = row.access_token;
  try {
    const exp = row.expires_at ? new Date(row.expires_at).getTime() : 0;
    if (exp && exp < Date.now() + 60000) {
      if (!row.refresh_token) return { ok: false, error: 'google_signin_expired', say: 'Google signed Lola out. Connect Google again.' };
      const t = await refreshToken(row.refresh_token);
      token = t.access_token;
      try { await upsertIntegration(tenantId, { provider: 'google_gmb', accessToken: t.access_token, refreshToken: row.refresh_token, expiresAt: t.expires_at, metadata: row.metadata || {} }); } catch { /* next call refreshes again */ }
    }
    const accounts = (await gcall(`${ACC}/accounts`, token)).accounts || [];
    if (!accounts.length) return { ok: false, error: 'no_business_profile', say: 'That Google account doesn’t manage a business profile. Connect the one that does.' };
    for (const a of accounts) {
      const locs = (await gcall(`${INFO}/${a.name}/locations?readMask=name,title&pageSize=50`, token).catch(() => ({}))).locations || [];
      if (locs.length) return { ok: true, token, account: a.name, location: locs[0].name, locations: locs.length };
    }
    return { ok: false, error: 'no_business_profile', say: 'I found your Google account but no business location in it.' };
  } catch (e) {
    const r = gbpReason(e);
    return { ok: false, error: r.code, say: r.say, detail: String(e?.message || e).slice(0, 200) };
  }
}

const STAR = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };
const DAY = { MONDAY: 'Mon', TUESDAY: 'Tue', WEDNESDAY: 'Wed', THURSDAY: 'Thu', FRIDAY: 'Fri', SATURDAY: 'Sat', SUNDAY: 'Sun' };
const hm = (t) => (t ? `${String(t.hours || 0).padStart(2, '0')}:${String(t.minutes || 0).padStart(2, '0')}` : '');

/** "Mon 10:00-19:00; Tue 10:00-19:00" from Google's regularHours. */
export function hoursText(regularHours) {
  const p = regularHours?.periods;
  if (!Array.isArray(p) || !p.length) return '';
  return p.map((x) => `${DAY[x.openDay] || x.openDay} ${hm(x.openTime)}-${hm(x.closeTime)}`).join('; ').slice(0, 400);
}

/** Location facts + up to 200 reviews. Reviews failing never loses the profile. */
export async function readProfile(conn) {
  const out = { location: null, reviews: [], reviews_error: null };
  out.location = await gcall(`${INFO}/${conn.location}?readMask=${LOCATION_MASK}`, conn.token);
  const name = `${conn.account}/${conn.location}`;
  let page = null;
  try {
    for (let i = 0; i < 4 && out.reviews.length < 200; i++) {
      const j = await gcall(`${V4}/${name}/reviews?pageSize=50${page ? '&pageToken=' + encodeURIComponent(page) : ''}`, conn.token);
      out.reviews.push(...(j.reviews || []));
      page = j.nextPageToken;
      if (!page) break;
    }
  } catch (e) { out.reviews_error = gbpReason(e); }
  out.reviews = out.reviews.map((r) => ({
    id: r.reviewId || (r.name || '').split('/').pop() || null,
    author: r.reviewer?.displayName || 'Google reviewer',
    rating: STAR[r.starRating] || null,
    comment: r.comment || '',
    created: r.createTime || null,
    updated: r.updateTime || null,
    reply: r.reviewReply?.comment || null,
    replied: r.reviewReply?.updateTime || null,
  }));
  return out;
}
