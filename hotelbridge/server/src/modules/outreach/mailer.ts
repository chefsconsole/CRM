import type { Config } from '../../config.js';
import type { Db } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';

/**
 * Outbound email. Three providers:
 *   disabled    nothing can be sent (production default until a mailbox is connected)
 *   dev_outbox  stored in the dev_outbox table; never leaves the server (development/test only)
 *   resend      Resend's HTTP API — real email. Sends only when RESEND_API_KEY is set AND
 *               OUTREACH_LIVE_SEND=true. Either missing → refused, never silently "sent".
 */
export interface OutboundEmail {
  from: string;
  to: string[];
  cc?: string[];
  replyTo?: string;
  subject: string;
  text: string;
  messageId: string;          // RFC 5322 Message-ID we assign, e.g. <RFQ-ABC123.x@hotelbridge.co>
  inReplyTo?: string;
  references?: string[];
  idempotencyKey: string;     // provider-side dedupe for retries
}

export interface MailerStatus { provider: string; configured: boolean; live: boolean; label: string; missing: string[] }

export interface Mailer {
  name: 'disabled' | 'dev_outbox' | 'resend';
  status(): MailerStatus;
  send(msg: OutboundEmail): Promise<{ providerMessageId: string }>;
}

export class EmailNotConfigured extends AppError {
  constructor(message: string) { super(503, 'EMAIL_NOT_CONFIGURED', message); }
}

class DisabledMailer implements Mailer {
  name = 'disabled' as const;
  constructor(private reason: string[]) {}
  status() { return { provider: this.name, configured: false, live: false, label: 'Email sending is off', missing: this.reason }; }
  async send(): Promise<never> { throw new EmailNotConfigured(`Email sending is not configured: ${this.reason.join('; ')}.`); }
}

class DevOutboxMailer implements Mailer {
  name = 'dev_outbox' as const;
  constructor(private db: Db) {}
  status() { return { provider: this.name, configured: true, live: false, label: 'Development outbox — emails are stored locally and never sent', missing: [] }; }
  async send(m: OutboundEmail) {
    const row = await this.db.one<{ id: number }>(
      `INSERT INTO dev_outbox (from_email, to_emails, cc_emails, subject, body, headers) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [m.from, m.to, m.cc ?? [], m.subject, m.text, JSON.stringify({ 'Message-ID': m.messageId, 'In-Reply-To': m.inReplyTo, References: m.references?.join(' '), 'Reply-To': m.replyTo })]);
    return { providerMessageId: `dev-${row!.id}` };
  }
}

class ResendMailer implements Mailer {
  name = 'resend' as const;
  constructor(private apiKey: string, private fetchImpl: typeof fetch = fetch) {}
  status() { return { provider: this.name, configured: true, live: true, label: 'Resend — live email', missing: [] }; }
  async send(m: OutboundEmail) {
    const headers: Record<string, string> = { 'Message-ID': m.messageId };
    if (m.inReplyTo) headers['In-Reply-To'] = m.inReplyTo;
    if (m.references?.length) headers.References = m.references.join(' ');
    const res = await this.fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': m.idempotencyKey },
      body: JSON.stringify({ from: m.from, to: m.to, cc: m.cc?.length ? m.cc : undefined, reply_to: m.replyTo, subject: m.subject, text: m.text, headers }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = await res.json().catch(() => ({})) as { id?: string; message?: string };
    if (!res.ok || !body.id) throw new AppError(502, 'EMAIL_SEND_FAILED', `Resend refused the email (${res.status}): ${body.message ?? 'no detail'}`);
    return { providerMessageId: body.id };
  }
}

export function createMailer(config: Config, db: Db): Mailer {
  const e = config.email;
  if (e.provider === 'dev_outbox') {
    if (config.isProduction) return new DisabledMailer(['the development outbox cannot be used in production']);
    return new DevOutboxMailer(db);
  }
  if (e.provider === 'resend') {
    const missing: string[] = [];
    if (!e.resendApiKey) missing.push('RESEND_API_KEY is not set');
    if (!e.liveSendEnabled) missing.push('OUTREACH_LIVE_SEND is not true');
    if (missing.length) return new DisabledMailer(missing);
    return new ResendMailer(e.resendApiKey!);
  }
  return new DisabledMailer(['EMAIL_PROVIDER is "disabled"', 'connect a business mailbox (Resend with a verified domain) to enable sending']);
}

export { ResendMailer };
