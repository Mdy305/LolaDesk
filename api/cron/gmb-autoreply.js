/** /api/cron/gmb-autoreply — hourly: Lola answers new Google reviews (4★+ now, lower ratings held for the owner). */
import { db } from '../lib/db.js';
import { runGmbAutoReply } from '../lib/gmb-autoreply.js';
import { cronAuthorized } from '../lib/cron-auth.js';

export default async function handler(req, res) {
  if (!cronAuthorized(req)) return res.status(401).json({ ok: false });
  const c = db(); if (!c) return res.status(200).json({ ok: false, error: 'db_not_configured' });
  return res.status(200).json({ ok: true, ...(await runGmbAutoReply(c)) });
}
