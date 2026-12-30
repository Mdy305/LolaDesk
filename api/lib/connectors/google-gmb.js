/**
 * api/lib/connectors/google-gmb.js — Google Business Profile reviews connector
 * ════════════════════════════════════════════════════════════════════════════
 * Pulls a salon's REAL Google reviews via the Business Profile API and feeds
 * them into the review syndication pipeline (review_queue → branded cards →
 * Facebook/Instagram). This is the compliant way to "use GMB reviews": Google
 * reviews are imported and re-published on channels where the salon owns the
 * feed. Yelp has no write API, so reviews can never be pushed to Yelp — but
 * real GMB reviews can populate the salon's Facebook/Instagram accounts.
 *
 *   OAuth: same Google OAuth shape as google-calendar.js, but with the
 *   business.manage scope (the Business Profile API permission).
 *   Read:   GET https://mybusiness.googleapis.com/v1/accounts/{a}/locations/{l}/reviews
 *
 * Note: accounts/locations discovery is optional — a tenant with one business
 * will have one account and one location, which listReviews resolves
 * automatically. Integrations row provider id: 'google_gmb'.
 */

export const META = {
  name: 'Google reviews (Business Profile)',
  description: 'Import real Google reviews and auto-publish them as branded cards.',
  status: 'available',
  docs: 'https://developers.google.com/my-business'
};

const SCOPE = 'https://www.googleapis.com/auth/business.manage';
const ACC = 'https://mybusinessaccountmanagement.googleapis.com/v1';
const INFO = 'https://mybusinessbusinessinformation.googleapis.com/v1';
// Reviews: the standalone Reviews API (v1alpha) is Google's current home for them; the v4.9 API still
// answers the same questions, so it is the fallback when the new one isn't switched on for the project.
const REVIEWS = 'https://businessprofilereviews.googleapis.com/v1alpha';
const V4 = 'https://mybusiness.googleapis.com/v4';

export function getAuthUrl(state){
  const redirect = `${process.env.APP_URL || 'https://www.loladesk.com'}/api/oauth/callback?provider=google_gmb`;
  const params = new URLSearchParams({
    client_id: (process.env.GOOGLE_CLIENT_ID || process.env.GOOGLE_OAUTH_CLIENT_ID),
    redirect_uri: redirect,
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    state
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

export async function exchangeCode(code){
  const redirect = `${process.env.APP_URL || 'https://www.loladesk.com'}/api/oauth/callback?provider=google_gmb`;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: (process.env.GOOGLE_CLIENT_ID || process.env.GOOGLE_OAUTH_CLIENT_ID),
      client_secret: (process.env.GOOGLE_CLIENT_SECRET || process.env.GOOGLE_OAUTH_CLIENT_SECRET),
      redirect_uri: redirect,
      grant_type: 'authorization_code'
    })
  });
  const data = await r.json();
  if(!r.ok) throw new Error(data.error_description || 'Google OAuth failed');
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: new Date(Date.now() + (data.expires_in || 3600) * 1000).toISOString(),
    raw: data
  };
}

export async function refreshToken(refresh_token){
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: (process.env.GOOGLE_CLIENT_ID || process.env.GOOGLE_OAUTH_CLIENT_ID),
      client_secret: (process.env.GOOGLE_CLIENT_SECRET || process.env.GOOGLE_OAUTH_CLIENT_SECRET),
      refresh_token,
      grant_type: 'refresh_token'
    })
  });
  const data = await r.json();
  if(!r.ok) throw new Error(data.error_description || 'Google refresh failed');
  return { access_token: data.access_token, expires_at: new Date(Date.now() + (data.expires_in || 3600) * 1000).toISOString() };
}

function authHeaders(integration){
  return { 'Content-Type': 'application/json', 'Authorization': `Bearer ${integration.access_token}` };
}

// Star rating is an enum on the Business Profile API: ONE..FIVE.
function ratingToNumber(r){
  const map = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };
  return map[r] || null;
}

/**
 * Resolve the tenant's account + location. A salon normally has one of each;
 * if there are several, the first account and first location are used (the
 * import endpoint reports counts so owners can tell).
 */
export async function discoverLocation(integration){
  const acc = await fetch(`${ACC}/accounts`, { headers: authHeaders(integration) });
  const accData = await acc.json().catch(() => ({}));
  if(!acc.ok) throw new Error(accData?.error?.message || 'Google accounts lookup failed');
  const account = (accData.accounts || [])[0];
  if(!account) throw new Error('No Google Business Profile account found for this Google account');
  const accountId = account.name.split('/').pop();

  const loc = await fetch(`${INFO}/accounts/${accountId}/locations?readMask=name,title&pageSize=50`, { headers: authHeaders(integration) });
  const locData = await loc.json().catch(() => ({}));
  if(!loc.ok) throw new Error(locData?.error?.message || 'Google locations lookup failed');
  const location = (locData.locations || [])[0];
  if(!location) throw new Error('No Google Business Profile location found for this account');

  return {
    accountId,
    locationId: location.name.split('/').pop(),
    accountName: account.accountName || null,
    locationName: location.title || location.locationName || null
  };
}

const mapReview = (rev, locationId) => ({
  // The review's full resource name: locations/L/reviews/R (Reviews API) or accounts/A/locations/L/reviews/R (v4).
  reviewId: rev.name || (rev.reviewId && locationId ? `locations/${locationId}/reviews/${rev.reviewId}` : null),
  rating: ratingToNumber(rev.starRating),
  author: rev.reviewer?.displayName || 'Google reviewer',
  body: rev.comment || '',
  created_at: rev.createTime || null,
  // The owner (or Lola) already answered on Google — never answer over it.
  replied: !!(rev.reviewReply?.comment || rev.reviewReply?.comment === ''),
  raw: rev
});

/**
 * List the tenant's Google reviews, newest first.
 * `where` ({ accountId, locationId } or gbpConnection's { account, location }) skips the lookup.
 * @returns {Promise<Array<{reviewId:string,rating:number,author:string,body:string,created_at:string|null,replied:boolean}>>}
 */
export async function listReviews(integration, where = {}){
  let accountId = where.accountId || (where.account ? String(where.account).split('/').pop() : null);
  let locationId = where.locationId || (where.location ? String(where.location).split('/').pop() : null);
  if(!accountId || !locationId) ({ accountId, locationId } = await discoverLocation(integration));

  let r = await fetch(`${REVIEWS}/locations/${locationId}/reviews?pageSize=50&orderBy=${encodeURIComponent('updateTime desc')}`, { headers: authHeaders(integration) });
  let data = await r.json().catch(() => ({}));
  if(!r.ok && (r.status === 403 || r.status === 404)){
    // New Reviews API not enabled for this Google project yet → the v4.9 API gives the same reviews.
    const r4 = await fetch(`${V4}/accounts/${accountId}/locations/${locationId}/reviews?pageSize=50&orderBy=${encodeURIComponent('updateTime desc')}`, { headers: authHeaders(integration) });
    const d4 = await r4.json().catch(() => ({}));
    if(r4.ok){ r = r4; data = d4; }
  }
  if(!r.ok) throw new Error(data?.error?.message || 'Google reviews lookup failed');
  return (data.reviews || []).map(rev => mapReview(rev, locationId));
}

/**
 * Post a public reply to a Google review. `reviewId` is the review's full resource name as returned
 * by listReviews. Replying to reviews is how Lola "answers" customers on Google — Google retired
 * Business Messages (chat from Maps) on 2024-07-31.
 */
export async function replyToReview(integration, reviewId, comment){
  const name = String(reviewId || '');
  const isV4 = name.startsWith('accounts/');
  const call = (url, method) => fetch(url, { method, headers: authHeaders(integration), body: JSON.stringify({ comment }) });
  let r = isV4 ? await call(`${V4}/${name}/reply`, 'PUT') : await call(`${REVIEWS}/${name}/reply`, 'PATCH');
  let data = await r.json().catch(() => ({}));
  if(!r.ok && !isV4 && (r.status === 403 || r.status === 404)){
    // Same fallback as listing: v4 wants accounts/…, which the caller's review name lacks — skip when unknown.
    const acct = integration?.accountId || (integration?.account ? String(integration.account).split('/').pop() : null);
    if(acct){
      const r4 = await call(`${V4}/accounts/${acct}/${name}/reply`, 'PUT');
      const d4 = await r4.json().catch(() => ({}));
      if(r4.ok){ r = r4; data = d4; }
    }
  }
  if(!r.ok) throw new Error(data?.error?.message || 'Google review reply failed');
  return data;
}

// Adapter-contract stubs so the aggregator registry never chokes if a tenant
// has a google_gmb integration listed alongside booking providers. GMB is a
// reviews-only connector: it never reads/writes appointments.
export async function listAppointments(){ return []; }
export async function createAppointment(){ throw new Error('google_gmb is a reviews connector — it does not manage appointments'); }
export async function listClients(){ return []; }

export default { META, getAuthUrl, exchangeCode, refreshToken, discoverLocation, listReviews, replyToReview };
