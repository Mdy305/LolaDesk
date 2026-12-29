/** /api/cron/gap-fill — every 10 minutes: offer freshly cancelled slots to people who asked to be told. */
import { db } from '../lib/db.js';
import { salonTz } from '../lib/salon-time.js';
import { runGapFill } from '../lib/auto-gap-fill.js';
import { cronAuthorized } from '../lib/cron-auth.js';

export default async function handler(req, res) {
  if (!cronAuthorized(req)) return res.status(401).json({ ok: false });
  const c = db(); if (!c) return res.status(200).json({ ok: false, error: 'db_not_configured' });
  return res.status(200).json({ ok: true, ...(await runGapFill(c, { tzFor: salonTz })) });
}
