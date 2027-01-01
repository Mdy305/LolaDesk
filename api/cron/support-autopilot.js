/** /api/cron/support-autopilot — every 30 min: Lola triages open support tickets (close noise, answer plain questions, flag the rest). */
import { db } from '../lib/db.js';
import { cronAuthorized } from '../lib/cron-auth.js';
import { runSupportAutopilot } from '../lib/support-autopilot.js';
import { careState, SUPPORT_EMAIL } from '../lib/customer-care.js';

export default async function handler(req, res) {
  if (!cronAuthorized(req)) return res.status(401).json({ ok: false });
  const c = db(); if (!c) return res.status(200).json({ ok: false, error: 'db_not_configured' });
  const care = await careState(c).catch(() => null);
  const { sendSMS } = await import('../lib/sms.js');
  const sendEmail = async ({ to, subject, text }) => {
    const { SendEmail } = await import('../lib/lola-integrations.js');
    const esc = text.replace(/[&<>]/g, (x) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[x]));
    const r = await SendEmail({ to, subject, textContent: text, html: `<p>${esc}</p><p>— Lola, LolaDesk support</p>`, from: process.env.EMAIL_FROM || SUPPORT_EMAIL });
    return !!(r && (r.success === true || r.sent === true || r.id || r.messageId));
  };
  const { sendPlatformWhatsApp } = await import('../lib/platform-whatsapp.js');
  const sendWhatsApp = (t, text) => sendPlatformWhatsApp(c, { to: t.phone, text, name: String(t.name || '').split(' ')[0], template: 'support_reply' });
  const out = await runSupportAutopilot(c, { sendSms: sendSMS, sendEmail, sendWhatsApp, careNumber: care?.number || null });
  return res.status(200).json({ ok: true, ...out });
}
