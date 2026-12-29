/**
 * api/lib/support-email.js — an email to support@ becomes a support ticket.
 * Ignores automatic mail (bounces, no-reply, mailing lists, out-of-office) so Lola never ends up
 * answering a robot, dedupes by message id, and allows a few tickets per sender per day.
 */
import { bareAddress } from './email-inbox.js';

const ROBOT = /(^|[<\s.@_-])(no-?reply|donotreply|mailer-daemon|postmaster|bounce[sd]?|notifications?|auto-?(reply|submitted))([>\s.@_-]|$)/i;
const AUTO_SUBJECT = /^(auto(matic)? reply|out of office|undeliverable|delivery status|returned mail|automatic reply)/i;
const PER_SENDER_DAY = 4;

export async function fileSupportEmail(c, mail, { recordTicket = null, now = new Date() } = {}) {
  const from = bareAddress(mail.from || '');
  if (!from) return { outcome: 'no_sender' };
  if (ROBOT.test(from) || AUTO_SUBJECT.test(String(mail.subject || '').trim())) return { outcome: 'automatic_mail_ignored' };
  if (/@(in\.)?loladesk\.com$/i.test(from)) return { outcome: 'own_domain_ignored' };       // never answer ourselves in a loop

  if (mail.messageId) {
    const { data: seen } = await c.from('usage_events').select('id').eq('kind', 'support_email').eq('metadata->>message_id', mail.messageId).limit(1);
    if (seen?.length) return { outcome: 'duplicate' };
  }
  const since = new Date(now.getTime() - 864e5).toISOString();
  const { count } = await c.from('usage_events').select('id', { count: 'exact', head: true }).eq('kind', 'support_email').eq('metadata->>from', from).gte('created_at', since);
  if ((count || 0) >= PER_SENDER_DAY) return { outcome: 'rate_limited' };

  const text = String(mail.text || '').replace(/\r/g, '').replace(/\n>.*$/gm, '').trim() || String(mail.html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const issue = `${String(mail.subject || '(no subject)').slice(0, 160)}\n\n${text}`.slice(0, 1900);
  const rec = recordTicket || (await import('./customer-care.js')).recordTicket;
  const r = await rec(c, { name: String(mail.from || '').replace(/<.*$/, '').replace(/["']/g, '').trim() || null, email: from, channel: 'email', issue, urgency: 'normal' });
  try { await c.from('usage_events').insert({ kind: 'support_email', units: 1, metadata: { message_id: mail.messageId || null, from, saved: !!r?.saved } }); } catch { /* the ticket is what matters */ }
  return { outcome: r?.saved ? 'ticket_filed' : 'not_saved' };
}

export default { fileSupportEmail };
