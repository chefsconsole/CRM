import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import type { Queryable } from '../../db/pool.js';
import { AppError, badRequest, conflict, notFound } from '../../lib/errors.js';
import { isIsoDate } from '../../lib/dates.js';
import { nextReference } from '../../lib/refs.js';
import { audit } from '../../lib/audit.js';
import { EmailNotConfigured } from './mailer.js';

// ------------------------------------------------------------------ vocabulary

export type CampaignKind = 'group_rfq' | 'contract_request';
export const STATUS_LABEL: Record<string, string> = {
  draft: 'Draft — not sent', queued: 'Queued', sent: 'Sent', replied: 'Replied', offer_received: 'Offer received',
  declined: 'Declined', no_response: 'No response', closed: 'Closed',
  requested: 'Requested', rates_received: 'Rates received', negotiating: 'Negotiating', signed: 'Signed', lost: 'Lost',
};

/** Allowed status moves per campaign kind. Sending is done by sendRequest, not by these transitions. */
const TRANSITIONS: Record<CampaignKind, Record<string, string[]>> = {
  group_rfq: {
    draft: ['closed'], queued: ['closed'],
    sent: ['replied', 'offer_received', 'declined', 'no_response', 'closed'],
    replied: ['offer_received', 'declined', 'no_response', 'closed'],
    offer_received: ['closed', 'declined'],
    no_response: ['replied', 'offer_received', 'declined', 'closed'],
    declined: ['closed'], closed: [],
  },
  contract_request: {
    draft: ['lost'], queued: ['lost'],
    requested: ['rates_received', 'negotiating', 'declined', 'lost'],
    rates_received: ['negotiating', 'signed', 'declined', 'lost'],
    negotiating: ['rates_received', 'signed', 'declined', 'lost'],
    declined: ['negotiating', 'lost'], signed: [], lost: [],
  },
};
const SENT_STATUS: Record<CampaignKind, string> = { group_rfq: 'sent', contract_request: 'requested' };
const AWAITING_REPLY = ['sent', 'requested', 'no_response'];
const TERMINAL = ['closed', 'declined', 'signed', 'lost'];
const REF_PATTERN = /\b(RFQ|CRQ)-[23456789A-Z]{6}\b/;

export function canMove(kind: CampaignKind, from: string, to: string) { return TRANSITIONS[kind][from]?.includes(to) ?? false; }

// ------------------------------------------------------------------ templates

const DEFAULT_SUBJECT: Record<CampaignKind, string> = {
  group_rfq: 'Group rate request {{campaign}} — {{hotel}} [{{reference}}]',
  contract_request: 'Contract rate request {{campaign}} — {{hotel}} [{{reference}}]',
};
const DEFAULT_BODY: Record<CampaignKind, string> = {
  group_rfq: `Dear {{contact_name}},

HotelBridge Global would like to request a group rate from {{hotel}} for the following requirement:

{{requirement}}

Please include net rates per room type per night, taxes and city tax, cancellation and attrition terms, deposit and payment schedule, rooming-list deadline and offer validity.

Our reference for this request is {{reference}} — please keep it in the subject line when you reply.

{{signature}}`,
  contract_request: `Dear {{contact_name}},

HotelBridge Global is a B2B hotel distribution platform working with verified travel agencies, tour operators and DMCs. We would like to request your contract rates for B2B distribution at {{hotel}}:

{{requirement}}

Specifically: net (non-commissionable) rates by season and room type for single, double and twin occupancy, room only and with breakfast; child and extra-bed policy; city tax treatment; cancellation policy and release period; whether a small allocation is possible; group terms for 10+ rooms; payment terms.

These rates are sold only to registered travel businesses behind a login and are never published to the public.

Our reference is {{reference}} — please keep it in the subject line when you reply. If wholesale contracting is handled by a colleague, we would be grateful if you could forward this.

{{signature}}`,
};

export function formatRequirement(kind: CampaignKind, r: any): string {
  if (!r || typeof r !== 'object') return '';
  if (typeof r.text === 'string' && r.text.trim()) return r.text.trim();
  const lines: string[] = [];
  if (kind === 'contract_request') {
    if (r.seasonFrom && r.seasonTo) lines.push(`Contract period: ${r.seasonFrom} to ${r.seasonTo}`);
  } else {
    for (const leg of r.legs ?? []) lines.push(`Dates: ${leg.checkIn} to ${leg.checkOut}${leg.city ? ` (${leg.city})` : ''}`);
    if (r.passengers) lines.push(`Passengers: ${r.passengers}`);
    const rooms = Object.entries(r.rooming ?? {}).filter(([, v]) => Number(v) > 0).map(([k, v]) => `${v} × ${k}`);
    if (rooms.length) lines.push(`Rooms: ${rooms.join(', ')}`);
    if (r.mealPlan) lines.push(`Meal plan: ${r.mealPlan}`);
    if (r.coachParking) lines.push('Coach parking / drop-off required');
  }
  if (r.notes) lines.push(String(r.notes));
  return lines.join('\n');
}

export function render(tpl: string, vars: Record<string, string>) {
  return tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? '');
}

// ------------------------------------------------------------------ campaigns

export const campaignSchema = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{2,20}$/, 'Use 2–20 letters, digits or hyphens'),
  name: z.string().trim().min(3).max(120),
  kind: z.enum(['group_rfq', 'contract_request']),
  tracker: z.enum(['main', 'japan']).default('main'),
  region: z.string().trim().max(80).optional(),
  requirement: z.record(z.any()).default({}),
  mailbox: z.string().trim().toLowerCase().email().optional(),
  signature: z.string().trim().max(1000).optional(),
  subjectTemplate: z.string().trim().max(300).optional(),
  bodyTemplate: z.string().trim().max(10_000).optional(),
  chaseAfterDays: z.number().int().min(1).max(60).default(5),
  maxFollowUps: z.number().int().min(0).max(6).default(2),
  autoFollowUp: z.boolean().default(false),
  status: z.enum(['active', 'paused', 'closed']).default('active'),
});
export type CampaignInput = z.infer<typeof campaignSchema>;

export async function createCampaign(q: Queryable, input: CampaignInput, actor: string | null) {
  if (await q.one('SELECT 1 FROM outreach_campaigns WHERE code = $1', [input.code])) throw conflict('DUPLICATE_CODE', `Campaign ${input.code} already exists.`);
  const row = await q.one<{ id: string }>(
    `INSERT INTO outreach_campaigns (code, name, kind, tracker, region, requirement, mailbox, signature, subject_template, body_template,
       chase_after_days, max_follow_ups, auto_follow_up, status, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
    [input.code, input.name, input.kind, input.tracker, input.region ?? null, JSON.stringify(input.requirement), input.mailbox ?? null,
      input.signature ?? null, input.subjectTemplate ?? null, input.bodyTemplate ?? null, input.chaseAfterDays, input.maxFollowUps,
      input.autoFollowUp, input.status, actor]);
  await audit(q, { actorUserId: actor, entityType: 'outreach_campaign', entityId: row!.id, action: 'created', details: { code: input.code } });
  return row!.id;
}

export async function updateCampaign(q: Queryable, id: string, input: CampaignInput, actor: string | null) {
  const row = await q.one(
    `UPDATE outreach_campaigns SET name=$2, kind=$3, tracker=$4, region=$5, requirement=$6, mailbox=$7, signature=$8, subject_template=$9,
       body_template=$10, chase_after_days=$11, max_follow_ups=$12, auto_follow_up=$13, status=$14, updated_at=now() WHERE id = $1 RETURNING id`,
    [id, input.name, input.kind, input.tracker, input.region ?? null, JSON.stringify(input.requirement), input.mailbox ?? null,
      input.signature ?? null, input.subjectTemplate ?? null, input.bodyTemplate ?? null, input.chaseAfterDays, input.maxFollowUps,
      input.autoFollowUp, input.status]);
  if (!row) throw notFound('Campaign');
  await audit(q, { actorUserId: actor, entityType: 'outreach_campaign', entityId: id, action: 'updated' });
}

// ------------------------------------------------------------------ directory

export const hotelInputSchema = z.object({
  name: z.string().trim().min(2).max(160),
  city: z.string().trim().min(2).max(80),
  countryCode: z.string().trim().length(2).toUpperCase().optional(),
  website: z.string().trim().max(300).optional(),
  brandGroup: z.string().trim().max(120).optional(),
  hotelId: z.string().uuid().optional(),
  contact: z.object({
    name: z.string().trim().max(120).optional(),
    role: z.string().trim().max(80).optional(),
    email: z.string().trim().toLowerCase().email(),
    phone: z.string().trim().max(40).optional(),
    source: z.string().trim().max(300).optional(),
    verified: z.boolean().default(false),
  }).optional(),
});
export type HotelInput = z.infer<typeof hotelInputSchema>;

/** Find-or-create a directory hotel (unique by name + city) and, if given, its contact. */
export async function upsertHotel(q: Queryable, h: HotelInput) {
  let hotel = await q.one<{ id: string }>('SELECT id FROM outreach_hotels WHERE lower(name) = lower($1) AND lower(city) = lower($2)', [h.name, h.city]);
  if (!hotel) {
    hotel = await q.one<{ id: string }>(
      `INSERT INTO outreach_hotels (name, city, country_code, website, brand_group, hotel_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [h.name, h.city, h.countryCode ?? null, h.website ?? null, h.brandGroup ?? null, h.hotelId ?? null]);
  } else {
    await q.query(`UPDATE outreach_hotels SET country_code = COALESCE(country_code, $2), website = COALESCE(website, $3), brand_group = COALESCE(brand_group, $4),
                   hotel_id = COALESCE(hotel_id, $5), updated_at = now() WHERE id = $1`, [hotel.id, h.countryCode ?? null, h.website ?? null, h.brandGroup ?? null, h.hotelId ?? null]);
  }
  let contactId: string | null = null;
  if (h.contact) contactId = await upsertContact(q, hotel!.id, h.contact);
  return { hotelId: hotel!.id, contactId };
}

export async function upsertContact(q: Queryable, hotelId: string, c: NonNullable<HotelInput['contact']>) {
  const existing = await q.one<{ id: string }>('SELECT id FROM hotel_contacts WHERE outreach_hotel_id = $1 AND lower(email) = lower($2)', [hotelId, c.email]);
  if (existing) {
    await q.query(`UPDATE hotel_contacts SET name = COALESCE($2, name), role = COALESCE($3, role), phone = COALESCE($4, phone), source = COALESCE($5, source),
                   verified = verified OR $6 WHERE id = $1`, [existing.id, c.name ?? null, c.role ?? null, c.phone ?? null, c.source ?? null, c.verified]);
    return existing.id;
  }
  const hasPrimary = await q.one('SELECT 1 FROM hotel_contacts WHERE outreach_hotel_id = $1 AND is_primary', [hotelId]);
  const row = await q.one<{ id: string }>(
    `INSERT INTO hotel_contacts (outreach_hotel_id, name, role, email, phone, source, verified, is_primary) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [hotelId, c.name ?? null, c.role ?? null, c.email, c.phone ?? null, c.source ?? null, c.verified, !hasPrimary]);
  return row!.id;
}

// ------------------------------------------------------------------ requests

async function loadCampaign(q: Queryable, id: string) {
  const c = await q.one<any>('SELECT * FROM outreach_campaigns WHERE id = $1', [id]);
  if (!c) throw notFound('Campaign');
  return c;
}

async function loadRequest(q: Queryable, id: string) {
  const r = await q.one<any>(
    `SELECT r.*, c.kind, c.code AS campaign_code, c.name AS campaign_name, c.chase_after_days, c.max_follow_ups, c.auto_follow_up,
            c.mailbox AS campaign_mailbox, c.signature, h.name AS hotel_name, h.city AS hotel_city, hc.name AS contact_name
       FROM outreach_requests r JOIN outreach_campaigns c ON c.id = r.campaign_id JOIN outreach_hotels h ON h.id = r.outreach_hotel_id
       LEFT JOIN hotel_contacts hc ON hc.id = r.contact_id WHERE r.id = $1`, [id]);
  if (!r) throw notFound('Request');
  return r;
}

async function event(q: Queryable, requestId: string, from: string | null, to: string, note: string | null, actor: string | null) {
  await q.query('INSERT INTO outreach_events (request_id, from_status, to_status, note, actor_user_id) VALUES ($1,$2,$3,$4,$5)', [requestId, from, to, note, actor]);
}

/** Create draft requests for hotels in a campaign. Existing hotel+campaign pairs are returned, not duplicated. */
export async function addRequests(q: Queryable, campaignId: string, hotels: HotelInput[], opts: { actor: string | null; source: 'ui' | 'chat' | 'import'; groupEnquiryId?: string }) {
  const c = await loadCampaign(q, campaignId);
  const out: { reference: string; id: string; hotel: string; created: boolean }[] = [];
  for (const h of hotels) {
    const { hotelId, contactId } = await upsertHotel(q, h);
    const existing = await q.one<{ id: string; reference: string }>('SELECT id, reference FROM outreach_requests WHERE campaign_id = $1 AND outreach_hotel_id = $2', [campaignId, hotelId]);
    if (existing) { out.push({ ...existing, hotel: h.name, created: false }); continue; }
    const contact = contactId
      ? await q.one<{ id: string; email: string; name: string | null }>('SELECT id, email, name FROM hotel_contacts WHERE id = $1', [contactId])
      : await q.one<{ id: string; email: string; name: string | null }>('SELECT id, email, name FROM hotel_contacts WHERE outreach_hotel_id = $1 AND bounced_at IS NULL ORDER BY is_primary DESC, created_at LIMIT 1', [hotelId]);
    const reference = await nextReference(q, c.kind === 'group_rfq' ? 'RFQ' : 'CRQ');
    const vars = {
      hotel: h.name, city: h.city, reference, campaign: c.name, contact_name: contact?.name || `${h.name} Sales Team`,
      requirement: formatRequirement(c.kind, c.requirement), signature: c.signature ?? '',
    };
    const row = await q.one<{ id: string }>(
      `INSERT INTO outreach_requests (reference, campaign_id, outreach_hotel_id, contact_id, group_enquiry_id, to_email, subject, body, mailbox, source, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [reference, campaignId, hotelId, contact?.id ?? null, opts.groupEnquiryId ?? null, contact?.email ?? null,
        render(c.subject_template || DEFAULT_SUBJECT[c.kind as CampaignKind], vars), render(c.body_template || DEFAULT_BODY[c.kind as CampaignKind], vars),
        c.mailbox, opts.source, opts.actor]);
    await event(q, row!.id, null, 'draft', `Created (${opts.source})`, opts.actor);
    out.push({ reference, id: row!.id, hotel: h.name, created: true });
  }
  return out;
}

export const editRequestSchema = z.object({
  toEmail: z.string().trim().toLowerCase().email().optional(),
  ccEmails: z.array(z.string().trim().toLowerCase().email()).max(5).optional(),
  subject: z.string().trim().min(3).max(300).optional(),
  body: z.string().trim().min(10).max(20_000).optional(),
  notes: z.string().trim().max(4000).optional(),
});

export async function editDraft(q: Queryable, id: string, e: z.infer<typeof editRequestSchema>) {
  const r = await loadRequest(q, id);
  const contentChange = e.toEmail || e.ccEmails || e.subject || e.body;
  if (contentChange && !['draft', 'queued'].includes(r.status)) throw conflict('ALREADY_SENT', 'This request has been sent; its email can no longer be edited.');
  await q.query(`UPDATE outreach_requests SET to_email = COALESCE($2, to_email), cc_emails = COALESCE($3, cc_emails), subject = COALESCE($4, subject),
                 body = COALESCE($5, body), notes = COALESCE($6, notes), updated_at = now() WHERE id = $1`,
    [id, e.toEmail ?? null, e.ccEmails ?? null, e.subject ?? null, e.body ?? null, e.notes ?? null]);
}

function messageId(ctx: AppContext, reference: string) {
  return `<${reference}.${randomUUID().slice(0, 12)}@${ctx.config.email.messageIdDomain}>`;
}

/**
 * Send the first request email. Exactly-once: a request is claimed before sending, a claimed or sent
 * request is refused, and the provider receives an idempotency key. Nothing is marked sent unless
 * the provider accepted the email.
 */
export async function sendRequest(ctx: AppContext, id: string, actor: string | null) {
  const r = await loadRequest(ctx.db, id);
  if (!['draft', 'queued'].includes(r.status) || r.sent_at) throw conflict('ALREADY_SENT', `${r.reference} has already been sent.`);
  const mailbox = r.mailbox || r.campaign_mailbox;
  const problems: string[] = [];
  if (!r.to_email) problems.push('no recipient email');
  if (!mailbox) problems.push('the campaign has no sending mailbox');
  if (!r.signature) problems.push('the campaign has no signature');
  if (!r.subject || !r.body) problems.push('subject or body is empty');
  if (problems.length) throw badRequest(`${r.reference} cannot be sent: ${problems.join(', ')}.`);
  const contact = r.contact_id ? await ctx.db.one<{ bounced_at: Date | null }>('SELECT bounced_at FROM hotel_contacts WHERE id = $1', [r.contact_id]) : null;
  if (contact?.bounced_at) throw badRequest(`${r.reference}: this address bounced before. Choose another contact.`);

  const claimed = await ctx.db.one(
    `UPDATE outreach_requests SET claimed_at = now(), updated_at = now()
      WHERE id = $1 AND sent_at IS NULL AND status IN ('draft','queued') AND (claimed_at IS NULL OR claimed_at < now() - interval '10 minutes') RETURNING id`, [id]);
  if (!claimed) throw conflict('SEND_IN_PROGRESS', `${r.reference} is already being sent.`);

  const mid = messageId(ctx, r.reference);
  const subject = REF_PATTERN.test(r.subject) ? r.subject : `${r.subject} [${r.reference}]`;
  let providerMessageId: string;
  try {
    ({ providerMessageId } = await ctx.mailer.send({
      from: mailbox, to: [r.to_email], cc: r.cc_emails, replyTo: mailbox, subject, text: r.body, messageId: mid, idempotencyKey: `${r.reference}-initial`,
    }));
  } catch (err) {
    await ctx.db.query('UPDATE outreach_requests SET claimed_at = NULL WHERE id = $1', [id]);
    await ctx.db.query(`INSERT INTO outreach_messages (request_id, direction, kind, from_email, to_emails, subject, message_id, provider, status, error, created_by)
                        VALUES ($1,'outbound','initial',$2,$3,$4,$5,$6,'failed',$7,$8)`, [id, mailbox, [r.to_email], subject, mid, ctx.mailer.name, (err as Error).message, actor]);
    throw err;
  }
  const sentStatus = SENT_STATUS[r.kind as CampaignKind];
  await ctx.db.tx(async (q) => {
    await q.query(
      `UPDATE outreach_requests SET status = $2, subject = $3, mailbox = $4, delivery = 'email', provider = $5, provider_message_id = $6, thread_id = $7,
         sent_at = now(), claimed_at = NULL, next_chase_at = now() + ($8 || ' days')::interval, updated_at = now() WHERE id = $1`,
      [id, sentStatus, subject, mailbox, ctx.mailer.name, providerMessageId, mid, String(r.chase_after_days)]);
    await q.query(`INSERT INTO outreach_messages (request_id, direction, kind, from_email, to_emails, subject, body, message_id, provider, provider_message_id, status, created_by)
                   VALUES ($1,'outbound','initial',$2,$3,$4,$5,$6,$7,$8,'sent',$9)`, [id, mailbox, [r.to_email, ...r.cc_emails], subject, r.body, mid, ctx.mailer.name, providerMessageId, actor]);
    await event(q, id, r.status, sentStatus, ctx.mailer.name === 'dev_outbox' ? 'Sent to the development outbox (not a real email)' : `Emailed via ${ctx.mailer.name}`, actor);
  });
  return { reference: r.reference, status: sentStatus, provider: ctx.mailer.name, live: ctx.mailer.status().live };
}

/** A polite chaser in the same thread. Refused once the hotel has replied or the follow-up limit is reached. */
export async function sendFollowUp(ctx: AppContext, id: string, actor: string | null) {
  const r = await loadRequest(ctx.db, id);
  if (!AWAITING_REPLY.includes(r.status) || r.replied_at) throw conflict('NOT_AWAITING', `${r.reference} is not awaiting a reply.`);
  if (r.follow_up_count >= r.max_follow_ups) throw conflict('FOLLOW_UP_LIMIT', `${r.reference} has reached its follow-up limit (${r.max_follow_ups}).`);
  if (!r.to_email || !r.mailbox) throw badRequest(`${r.reference} has no recipient or mailbox.`);
  if (r.delivery !== 'email' && !r.thread_id) throw badRequest(`${r.reference} was sent outside the system and has no thread id; chase it from the original mailbox.`);
  const n = r.follow_up_count + 1;
  const claimed = await ctx.db.one(`UPDATE outreach_requests SET follow_up_count = follow_up_count + 1, updated_at = now() WHERE id = $1 AND follow_up_count = $2 RETURNING id`, [id, r.follow_up_count]);
  if (!claimed) throw conflict('SEND_IN_PROGRESS', `${r.reference} is already being chased.`);
  const mid = messageId(ctx, r.reference);
  const subject = r.subject?.startsWith('Re: ') ? r.subject : `Re: ${r.subject}`;
  const body = `Dear ${r.contact_name || `${r.hotel_name} team`},\n\nI'm following up on our request ${r.reference} below. We would be grateful for your response, or the name of the right colleague if someone else handles these requests.\n\n${r.signature ?? ''}\n\n---\n${r.body}`;
  let providerMessageId: string;
  try {
    ({ providerMessageId } = await ctx.mailer.send({
      from: r.mailbox, to: [r.to_email], cc: r.cc_emails, replyTo: r.mailbox, subject, text: body, messageId: mid,
      inReplyTo: r.thread_id ?? undefined, references: r.thread_id ? [r.thread_id] : undefined, idempotencyKey: `${r.reference}-follow-up-${n}`,
    }));
  } catch (err) {
    await ctx.db.query('UPDATE outreach_requests SET follow_up_count = follow_up_count - 1 WHERE id = $1', [id]);
    throw err;
  }
  await ctx.db.tx(async (q) => {
    await q.query(`UPDATE outreach_requests SET last_follow_up_at = now(),
                   next_chase_at = CASE WHEN follow_up_count >= $2 THEN NULL ELSE now() + ($3 || ' days')::interval END, updated_at = now() WHERE id = $1`,
      [id, r.max_follow_ups, String(r.chase_after_days)]);
    await q.query(`INSERT INTO outreach_messages (request_id, direction, kind, from_email, to_emails, subject, body, message_id, in_reply_to, provider, provider_message_id, status, created_by)
                   VALUES ($1,'outbound','follow_up',$2,$3,$4,$5,$6,$7,$8,$9,'sent',$10)`, [id, r.mailbox, [r.to_email], subject, body, mid, r.thread_id, ctx.mailer.name, providerMessageId, actor]);
    await event(q, id, r.status, r.status, `Follow-up ${n} sent`, actor);
  });
  return { reference: r.reference, followUps: n };
}

/** For requests sent outside the system (e.g. from a mailbox by hand). */
export const manualSendSchema = z.object({
  sentAt: z.string().datetime(),
  mailbox: z.string().trim().toLowerCase().email(),
  toEmail: z.string().trim().toLowerCase().email().optional(),
  threadId: z.string().trim().max(300).optional(),
  subject: z.string().trim().max(300).optional(),
  note: z.string().trim().max(1000).optional(),
});
export async function recordManualSend(ctx: AppContext, id: string, m: z.infer<typeof manualSendSchema>, actor: string | null) {
  const r = await loadRequest(ctx.db, id);
  if (!['draft', 'queued'].includes(r.status)) throw conflict('ALREADY_SENT', `${r.reference} is already recorded as sent.`);
  if (new Date(m.sentAt) > ctx.now()) throw badRequest('Sent date cannot be in the future.');
  const to = SENT_STATUS[r.kind as CampaignKind];
  await ctx.db.tx(async (q) => {
    await q.query(`UPDATE outreach_requests SET status = $2, mailbox = $3, to_email = COALESCE($4, to_email), thread_id = $5, subject = COALESCE($6, subject),
                   delivery = 'manual', provider = 'manual', sent_at = $7, next_chase_at = $7::timestamptz + ($8 || ' days')::interval, updated_at = now() WHERE id = $1`,
      [id, to, m.mailbox, m.toEmail ?? null, m.threadId ?? null, m.subject ?? null, m.sentAt, String(r.chase_after_days)]);
    await q.query(`INSERT INTO outreach_messages (request_id, direction, kind, from_email, to_emails, subject, message_id, provider, status, at, created_by)
                   VALUES ($1,'outbound','initial',$2,$3,$4,$5,'manual','recorded',$6,$7)`, [id, m.mailbox, [m.toEmail ?? r.to_email].filter(Boolean), m.subject ?? r.subject, m.threadId ?? null, m.sentAt, actor]);
    await event(q, id, r.status, to, `Recorded as sent outside the system${m.note ? ` — ${m.note}` : ''}`, actor);
  });
}

export const statusSchema = z.object({ status: z.string(), note: z.string().trim().max(2000).optional(), contractId: z.string().uuid().optional() });

export async function setStatus(ctx: AppContext, id: string, input: z.infer<typeof statusSchema>, actor: string | null) {
  const r = await loadRequest(ctx.db, id);
  if (!canMove(r.kind, r.status, input.status)) throw conflict('INVALID_TRANSITION', `${r.reference}: cannot move from ${STATUS_LABEL[r.status] ?? r.status} to ${STATUS_LABEL[input.status] ?? input.status}.`);
  if (input.status === 'signed' && input.contractId) {
    const c = await ctx.db.one('SELECT 1 FROM contracts WHERE id = $1', [input.contractId]);
    if (!c) throw notFound('Contract');
  }
  if (['declined', 'lost', 'closed'].includes(input.status) && !input.note) throw badRequest('Record a reason when closing a request.');
  await ctx.db.tx(async (q) => {
    const done = TERMINAL.includes(input.status) || ['offer_received', 'rates_received', 'negotiating', 'replied'].includes(input.status);
    await q.query(`UPDATE outreach_requests SET status = $2, contract_id = COALESCE($3, contract_id), next_chase_at = CASE WHEN $4 THEN NULL ELSE next_chase_at END,
                   updated_at = now() WHERE id = $1 AND status = $5`, [id, input.status, input.contractId ?? null, done, r.status]);
    await event(q, id, r.status, input.status, input.note ?? null, actor);
  });
}

export async function addNote(q: Queryable, id: string, body: string, actor: string | null) {
  await loadRequest(q, id);
  await q.query(`INSERT INTO outreach_messages (request_id, direction, kind, body, status, created_by) VALUES ($1,'outbound','note',$2,'recorded',$3)`, [id, body, actor]);
}

// ------------------------------------------------------------------ inbound replies & delivery events

export const inboundSchema = z.object({
  from: z.string().trim().min(3).max(320),
  to: z.array(z.string()).default([]),
  subject: z.string().max(1000).default(''),
  text: z.string().max(200_000).default(''),
  messageId: z.string().max(500).optional(),
  inReplyTo: z.string().max(500).optional(),
  references: z.string().max(5000).optional(),
});
export type InboundEmail = z.infer<typeof inboundSchema>;

const emailOf = (s: string) => (/<([^>]+)>/.exec(s)?.[1] ?? s).trim().toLowerCase();

/**
 * Match a hotel's reply to its request: by thread headers first (most reliable), then by the request
 * code in the subject, then — only if unambiguous — by the sender's address. Unmatched mail is kept for triage.
 */
export async function handleInbound(ctx: AppContext, mail: InboundEmail) {
  const from = emailOf(mail.from);
  const ids = [mail.inReplyTo, ...(mail.references ?? '').split(/\s+/)].map((x) => x?.trim()).filter(Boolean) as string[];
  let requestId: string | null = null, method: string | null = null;
  if (ids.length) {
    const hit = await ctx.db.one<{ request_id: string }>(
      `SELECT request_id FROM outreach_messages WHERE message_id = ANY($1::text[]) UNION SELECT id FROM outreach_requests WHERE thread_id = ANY($1::text[]) LIMIT 1`, [ids]);
    if (hit) { requestId = hit.request_id; method = 'thread'; }
  }
  if (!requestId) {
    const ref = REF_PATTERN.exec(mail.subject)?.[0];
    if (ref) { const hit = await ctx.db.one<{ id: string }>('SELECT id FROM outreach_requests WHERE reference = $1', [ref]); if (hit) { requestId = hit.id; method = 'reference'; } }
  }
  if (!requestId && from) {
    const hits = await ctx.db.query<{ id: string }>(
      `SELECT r.id FROM outreach_requests r JOIN hotel_contacts c ON c.outreach_hotel_id = r.outreach_hotel_id
        WHERE lower(c.email) = $1 AND r.status = ANY($2::text[]) AND r.sent_at IS NOT NULL`, [from, AWAITING_REPLY]);
    const unique = [...new Set(hits.map((h) => h.id))];
    if (unique.length === 1) { requestId = unique[0]; method = 'sender'; }
  }
  await ctx.db.query(`INSERT INTO inbound_emails (from_email, to_emails, subject, body, message_id, in_reply_to, references_header, matched_request_id, match_method)
                      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [from, mail.to, mail.subject, mail.text, mail.messageId ?? null, mail.inReplyTo ?? null, mail.references ?? null, requestId, method]);
  if (!requestId) return { matched: false as const };
  const r = await loadRequest(ctx.db, requestId);
  const snippet = mail.text.replace(/\s+/g, ' ').trim().slice(0, 280);
  await ctx.db.tx(async (q) => {
    await q.query(`INSERT INTO outreach_messages (request_id, direction, kind, from_email, to_emails, subject, body, message_id, in_reply_to, status)
                   VALUES ($1,'inbound','reply',$2,$3,$4,$5,$6,$7,'received')`, [requestId, from, mail.to, mail.subject, mail.text, mail.messageId ?? null, mail.inReplyTo ?? null]);
    const next = r.kind === 'group_rfq' && ['sent', 'no_response'].includes(r.status) ? 'replied' : r.status;
    await q.query(`UPDATE outreach_requests SET replied_at = now(), last_reply_snippet = $2, next_chase_at = NULL, status = $3, updated_at = now() WHERE id = $1`, [requestId, snippet, next]);
    await event(q, requestId!, r.status, next, `Reply received from ${from} (matched by ${method})`, null);
  });
  return { matched: true as const, reference: r.reference, method };
}

/** Delivery events from the provider (delivered, bounced, complained). */
export async function handleDeliveryEvent(ctx: AppContext, type: string, providerMessageId: string) {
  const map: Record<string, string> = { 'email.delivered': 'delivered', 'email.bounced': 'bounced', 'email.complained': 'complained', 'email.failed': 'failed' };
  const status = map[type];
  if (!status) return { updated: false };
  const r = await ctx.db.one<{ id: string; contact_id: string | null }>(
    `UPDATE outreach_requests SET delivery_status = $2, updated_at = now() WHERE provider_message_id = $1 RETURNING id, contact_id`, [providerMessageId, status]);
  if (!r) {
    const m = await ctx.db.one<{ request_id: string }>('SELECT request_id FROM outreach_messages WHERE provider_message_id = $1', [providerMessageId]);
    if (!m) return { updated: false };
    if (status === 'bounced') await ctx.db.query(`UPDATE outreach_requests SET delivery_status = 'bounced' WHERE id = $1`, [m.request_id]);
    return { updated: true };
  }
  if (status === 'bounced' && r.contact_id) await ctx.db.query('UPDATE hotel_contacts SET bounced_at = now() WHERE id = $1', [r.contact_id]);
  if (status === 'bounced' || status === 'failed') await ctx.db.query('UPDATE outreach_requests SET next_chase_at = NULL WHERE id = $1', [r.id]);
  return { updated: true };
}

// ------------------------------------------------------------------ chasing

/** Due chasers: auto-sent only for campaigns that opted in AND only when a mailer is configured; otherwise left for a person. */
export async function chaseSweep(ctx: AppContext) {
  const due = await ctx.db.query<{ id: string }>(
    `SELECT r.id FROM outreach_requests r JOIN outreach_campaigns c ON c.id = r.campaign_id
      WHERE r.next_chase_at <= now() AND r.replied_at IS NULL AND r.status = ANY($1::text[]) AND c.auto_follow_up AND c.status = 'active'
        AND r.follow_up_count < c.max_follow_ups AND r.delivery = 'email'`, [AWAITING_REPLY]);
  if (!ctx.mailer.status().configured) return { sent: 0, skipped: due.length };
  let sent = 0;
  for (const d of due) {
    try { await sendFollowUp(ctx, d.id, null); sent += 1; } catch { /* left for ops */ }
  }
  return { sent, skipped: due.length - sent };
}

// ------------------------------------------------------------------ import of requests already sent

const importRow = z.object({
  campaign_code: z.string().trim().toUpperCase().min(2),
  hotel: z.string().trim().min(2),
  city: z.string().trim().min(2),
  country_code: z.string().trim().length(2).toUpperCase().optional().or(z.literal('').transform(() => undefined)),
  contact_name: z.string().trim().optional(),
  contact_email: z.string().trim().toLowerCase().email(),
  sent_at: z.string().trim().refine((s) => !Number.isNaN(Date.parse(s)), 'sent_at must be a date, e.g. 2026-12-10 or 2026-12-10T09:30:00Z'),
  mailbox: z.string().trim().toLowerCase().email(),
  subject: z.string().trim().optional(),
  thread_id: z.string().trim().optional(),
  status: z.string().trim().optional(),
  follow_up_count: z.string().trim().optional(),
  notes: z.string().trim().optional(),
});

function parseCsv(text: string): string[][] {
  // RFC 4180-style: quoted fields may contain commas, quotes ("") and newlines.
  const rows: string[][] = [];
  let row: string[] = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; } else if (ch === '"') quoted = false; else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

/**
 * Import requests that were already sent from a mailbox (all-or-nothing). With dryRun, nothing is
 * written and the preview shows what would happen to each row.
 */
export async function importSent(ctx: AppContext, csv: string, opts: { dryRun: boolean; actor: string | null }) {
  const rows = parseCsv(csv);
  if (rows.length < 2) throw badRequest('The file needs a header row and at least one request.');
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const required = ['campaign_code', 'hotel', 'city', 'contact_email', 'sent_at', 'mailbox'];
  const missing = required.filter((r) => !header.includes(r));
  if (missing.length) throw badRequest(`Missing columns: ${missing.join(', ')}`);
  const errors: string[] = [];
  const parsed: (z.infer<typeof importRow> & { line: number; campaign: any })[] = [];
  const campaigns = new Map<string, any>((await ctx.db.query('SELECT * FROM outreach_campaigns')).map((c: any) => [c.code, c]));
  rows.slice(1).forEach((cells, i) => {
    const line = i + 2;
    const obj = Object.fromEntries(header.map((h, k) => [h, (cells[k] ?? '').trim()]).filter(([, v]) => v !== ''));
    const p = importRow.safeParse(obj);
    if (!p.success) { errors.push(`Row ${line}: ${p.error.issues.map((x) => `${x.path.join('.')} ${x.message}`).join('; ')}`); return; }
    const c = campaigns.get(p.data.campaign_code);
    if (!c) { errors.push(`Row ${line}: no campaign with code ${p.data.campaign_code} — create it first`); return; }
    if (Date.parse(p.data.sent_at) > ctx.now().getTime()) { errors.push(`Row ${line}: sent_at is in the future`); return; }
    if (p.data.status && !TRANSITIONS[c.kind as CampaignKind][p.data.status]) { errors.push(`Row ${line}: status "${p.data.status}" is not valid for a ${c.kind === 'group_rfq' ? 'group request' : 'contract request'}`); return; }
    if (p.data.follow_up_count && !/^\d+$/.test(p.data.follow_up_count)) { errors.push(`Row ${line}: follow_up_count must be a whole number`); return; }
    parsed.push({ ...p.data, line, campaign: c });
  });
  const seen = new Set<string>();
  for (const p of parsed) {
    const k = `${p.campaign_code}|${p.hotel.toLowerCase()}|${p.city.toLowerCase()}`;
    if (seen.has(k)) errors.push(`Row ${p.line}: duplicate of an earlier row for the same hotel and campaign`);
    seen.add(k);
  }
  if (errors.length) throw badRequest(`The import has ${errors.length} problem(s). Nothing was imported.`, errors);

  const preview: { line: number; campaign: string; hotel: string; city: string; action: 'create' | 'skip_existing' }[] = [];
  for (const p of parsed) {
    const exists = await ctx.db.one(`SELECT 1 FROM outreach_requests r JOIN outreach_hotels h ON h.id = r.outreach_hotel_id
                                     WHERE r.campaign_id = $1 AND lower(h.name) = lower($2) AND lower(h.city) = lower($3)`, [p.campaign.id, p.hotel, p.city]);
    preview.push({ line: p.line, campaign: p.campaign_code, hotel: p.hotel, city: p.city, action: exists ? 'skip_existing' : 'create' });
  }
  if (opts.dryRun) return { dryRun: true, rows: preview, created: 0 };

  const created: string[] = [];
  await ctx.db.tx(async (q) => {
    for (const p of parsed) {
      if (preview.find((x) => x.line === p.line)?.action === 'skip_existing') continue;
      const [res] = await addRequests(q, p.campaign.id, [{ name: p.hotel, city: p.city, countryCode: p.country_code, contact: { name: p.contact_name, email: p.contact_email, source: 'imported', verified: false } }], { actor: opts.actor, source: 'import' });
      const status = p.status ?? SENT_STATUS[p.campaign.kind as CampaignKind];
      const followUps = p.follow_up_count ? Number(p.follow_up_count) : 0;
      const awaiting = AWAITING_REPLY.includes(status);
      await q.query(`UPDATE outreach_requests SET status = $2, mailbox = $3, to_email = $4, thread_id = $5, subject = COALESCE($6, subject), body = NULL,
                       delivery = 'import', provider = 'import', sent_at = $7, follow_up_count = $8, notes = $9,
                       next_chase_at = CASE WHEN $10 THEN $7::timestamptz + ($11 || ' days')::interval ELSE NULL END, updated_at = now() WHERE id = $1`,
        [res.id, status, p.mailbox, p.contact_email, p.thread_id ?? null, p.subject ?? null, new Date(p.sent_at).toISOString(), followUps, p.notes ?? null,
          awaiting && followUps < p.campaign.max_follow_ups, String(p.campaign.chase_after_days * (followUps + 1))]);
      await q.query(`INSERT INTO outreach_messages (request_id, direction, kind, from_email, to_emails, subject, message_id, provider, status, at, created_by)
                     VALUES ($1,'outbound','initial',$2,$3,$4,$5,'import','recorded',$6,$7)`, [res.id, p.mailbox, [p.contact_email], p.subject ?? null, p.thread_id ?? null, new Date(p.sent_at).toISOString(), opts.actor]);
      await event(q, res.id, 'draft', status, 'Imported: already sent outside the system', opts.actor);
      created.push(res.reference);
    }
  });
  return { dryRun: false, rows: preview, created: created.length, references: created };
}

// ------------------------------------------------------------------ intake (from a Claude chat or another tool)

export const intakeSchema = z.object({
  campaign: z.object({
    code: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{2,20}$/),
    name: z.string().trim().min(3).max(120).optional(),
    kind: z.enum(['group_rfq', 'contract_request']).optional(),
    tracker: z.enum(['main', 'japan']).optional(),
    region: z.string().trim().max(80).optional(),
    requirement: z.record(z.any()).optional(),
  }),
  hotels: z.array(hotelInputSchema).min(1).max(200),
  send: z.boolean().default(false),
  notes: z.string().trim().max(4000).optional(),
});
export type IntakeInput = z.infer<typeof intakeSchema>;

/**
 * Add an enquiry to the CRM: creates the campaign if new, upserts hotels and contacts, and creates one
 * coded request per hotel. With send=true each request is emailed — which succeeds only when a mailer is
 * configured; otherwise the requests stay as drafts and the response says why.
 */
export async function intake(ctx: AppContext, input: IntakeInput, source = 'chat') {
  try {
    const created = await ctx.db.tx(async (q) => {
      let c = await q.one<{ id: string; kind: CampaignKind }>('SELECT id, kind FROM outreach_campaigns WHERE code = $1', [input.campaign.code]);
      let campaignCreated = false;
      if (!c) {
        if (!input.campaign.name || !input.campaign.kind) throw badRequest(`Campaign ${input.campaign.code} does not exist; give its name and kind to create it.`);
        const id = await createCampaign(q, campaignSchema.parse({ ...input.campaign, requirement: input.campaign.requirement ?? {} }), null);
        c = { id, kind: input.campaign.kind };
        campaignCreated = true;
      } else if (input.campaign.kind && input.campaign.kind !== c.kind) {
        throw badRequest(`Campaign ${input.campaign.code} is a ${c.kind === 'group_rfq' ? 'group request' : 'contract request'} campaign.`);
      }
      const reqs = await addRequests(q, c.id, input.hotels, { actor: null, source: 'chat' });
      if (input.notes) for (const r of reqs.filter((x) => x.created)) await q.query('UPDATE outreach_requests SET notes = $2 WHERE id = $1', [r.id, input.notes]);
      return { campaignId: c.id, campaignCreated, requests: reqs };
    });
    const sends: { reference: string; sent: boolean; error?: string }[] = [];
    if (input.send) {
      for (const r of created.requests.filter((x) => x.created)) {
        try { await sendRequest(ctx, r.id, null); sends.push({ reference: r.reference, sent: true }); }
        catch (e) { sends.push({ reference: r.reference, sent: false, error: e instanceof EmailNotConfigured || e instanceof AppError ? e.message : 'send failed' }); }
      }
    }
    const result = {
      campaignCode: input.campaign.code, campaignCreated: created.campaignCreated,
      requests: created.requests.map(({ reference, hotel, created: isNew }) => ({ reference, hotel, created: isNew })),
      sends, emailProvider: ctx.mailer.status(),
    };
    await ctx.db.query('INSERT INTO intake_log (source, payload, result, ok) VALUES ($1,$2,$3,true)', [source, JSON.stringify(input), JSON.stringify(result)]);
    return result;
  } catch (err) {
    await ctx.db.query('INSERT INTO intake_log (source, payload, result, ok) VALUES ($1,$2,$3,false)', [source, JSON.stringify(input), JSON.stringify({ error: (err as Error).message })]);
    throw err;
  }
}

export { isIsoDate };
