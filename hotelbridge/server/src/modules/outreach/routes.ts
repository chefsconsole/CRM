import express, { Router, type Request } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { h, parse, user } from '../../lib/http.js';
import { AppError, notFound, unauthorized } from '../../lib/errors.js';
import { rateLimit } from '../../lib/rateLimit.js';
import { log } from '../../lib/log.js';
import { requireStaff } from '../auth/middleware.js';
import { sendCsv, toCsv } from '../../lib/csv.js';
import { commissionSchema, createCommission } from '../commissions/service.js';
import {
  addNote, addRequests, campaignSchema, createCampaign, editDraft, editRequestSchema, handleDeliveryEvent, handleInbound, hotelInputSchema,
  importSent, inboundSchema, intake, intakeSchema, manualSendSchema, recordManualSend, sendFollowUp, sendRequest, setStatus, statusSchema,
  STATUS_LABEL, updateCampaign, upsertContact,
} from './service.js';

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const bearer = (req: Request) => (req.get('authorization') ?? '').replace(/^Bearer\s+/i, '');

/** Staff console API for campaigns, requests and the hotel directory. */
export function outreachAdminRoutes(ctx: AppContext) {
  const r = Router();
  r.use(requireStaff('hb_admin', 'hb_ops'));
  const me = (req: any) => user(req).id;

  r.get('/status', h(async (_req, res) => {
    res.json({ email: ctx.mailer.status(), intakeConfigured: !!ctx.config.intakeApiToken, inboundWebhookConfigured: !!ctx.config.email.inboundWebhookSecret, deliveryWebhookConfigured: !!ctx.config.email.resendWebhookSecret, labels: STATUS_LABEL });
  }));

  r.get('/campaigns', h(async (req, res) => {
    const tracker = req.query.tracker === 'japan' ? 'japan' : 'main';
    res.json(await ctx.db.query(
      `SELECT c.id, c.code, c.name, c.kind, c.tracker, c.region, c.status, c.mailbox, c.updated_at,
              count(r.id)::int AS requests,
              count(r.id) FILTER (WHERE r.sent_at IS NOT NULL)::int AS sent,
              count(r.id) FILTER (WHERE r.replied_at IS NOT NULL)::int AS replied,
              count(r.id) FILTER (WHERE r.status IN ('offer_received','rates_received','negotiating'))::int AS in_progress,
              count(r.id) FILTER (WHERE r.status = 'signed')::int AS signed,
              count(r.id) FILTER (WHERE r.next_chase_at <= now() AND r.replied_at IS NULL)::int AS chase_due,
              count(r.id) FILTER (WHERE r.status = 'draft')::int AS drafts
         FROM outreach_campaigns c LEFT JOIN outreach_requests r ON r.campaign_id = c.id
        WHERE c.tracker = $1 GROUP BY c.id ORDER BY c.status, c.code`, [tracker]));
  }));
  r.post('/campaigns', h(async (req, res) => { res.status(201).json({ id: await createCampaign(ctx.db, parse(campaignSchema, req.body), me(req)) }); }));
  r.get('/campaigns/:id', h(async (req, res) => {
    const c = await ctx.db.one('SELECT * FROM outreach_campaigns WHERE id = $1', [req.params.id]);
    if (!c) throw notFound('Campaign');
    const requests = await ctx.db.query(
      `SELECT r.id, r.reference, r.status, r.to_email, r.mailbox, r.delivery, r.provider, r.thread_id, r.sent_at, r.delivery_status, r.follow_up_count,
              r.next_chase_at, r.replied_at, r.last_reply_snippet, r.source, r.contract_id, h.name AS hotel_name, h.city, h.country_code, hc.name AS contact_name
         FROM outreach_requests r JOIN outreach_hotels h ON h.id = r.outreach_hotel_id LEFT JOIN hotel_contacts hc ON hc.id = r.contact_id
        WHERE r.campaign_id = $1 ORDER BY h.city, h.name`, [req.params.id]);
    res.json({ campaign: c, requests });
  }));
  r.put('/campaigns/:id', h(async (req, res) => { await updateCampaign(ctx.db, req.params.id, parse(campaignSchema, req.body), me(req)); res.json({ ok: true }); }));
  r.post('/campaigns/:id/requests', h(async (req, res) => {
    const { hotels } = parse(z.object({ hotels: z.array(hotelInputSchema).min(1).max(200) }), req.body);
    res.status(201).json({ requests: await ctx.db.tx((q) => addRequests(q, req.params.id, hotels, { actor: me(req), source: 'ui' })) });
  }));
  r.post('/campaigns/:id/send-drafts', h(async (req, res) => {
    const drafts = await ctx.db.query<{ id: string; reference: string }>(`SELECT id, reference FROM outreach_requests WHERE campaign_id = $1 AND status IN ('draft','queued') ORDER BY reference`, [req.params.id]);
    const results = [];
    for (const d of drafts) {
      try { results.push({ ...(await sendRequest(ctx, d.id, me(req))), ok: true }); }
      catch (e) { results.push({ reference: d.reference, ok: false, error: (e as Error).message }); }
    }
    res.json({ results, email: ctx.mailer.status() });
  }));

  r.get('/requests/:id', h(async (req, res) => {
    const reqRow = await ctx.db.one(
      `SELECT r.*, c.code AS campaign_code, c.name AS campaign_name, c.kind, c.max_follow_ups, h.name AS hotel_name, h.city, h.country_code, h.website,
              hc.name AS contact_name, hc.role AS contact_role
         FROM outreach_requests r JOIN outreach_campaigns c ON c.id = r.campaign_id JOIN outreach_hotels h ON h.id = r.outreach_hotel_id
         LEFT JOIN hotel_contacts hc ON hc.id = r.contact_id WHERE r.id = $1`, [req.params.id]);
    if (!reqRow) throw notFound('Request');
    const [messages, events, contacts] = await Promise.all([
      ctx.db.query('SELECT * FROM outreach_messages WHERE request_id = $1 ORDER BY at, id', [req.params.id]),
      ctx.db.query(`SELECT e.*, u.name AS actor FROM outreach_events e LEFT JOIN users u ON u.id = e.actor_user_id WHERE e.request_id = $1 ORDER BY e.at, e.id`, [req.params.id]),
      ctx.db.query('SELECT * FROM hotel_contacts WHERE outreach_hotel_id = $1 ORDER BY is_primary DESC, created_at', [reqRow.outreach_hotel_id]),
    ]);
    res.json({ request: reqRow, messages, events, contacts });
  }));
  r.patch('/requests/:id', h(async (req, res) => { await editDraft(ctx.db, req.params.id, parse(editRequestSchema, req.body)); res.json({ ok: true }); }));
  r.post('/requests/:id/send', h(async (req, res) => { res.json(await sendRequest(ctx, req.params.id, me(req))); }));
  r.post('/requests/:id/follow-up', h(async (req, res) => { res.json(await sendFollowUp(ctx, req.params.id, me(req))); }));
  r.post('/requests/:id/manual-send', h(async (req, res) => { await recordManualSend(ctx, req.params.id, parse(manualSendSchema, req.body), me(req)); res.json({ ok: true }); }));
  r.post('/requests/:id/status', h(async (req, res) => { await setStatus(ctx, req.params.id, parse(statusSchema, req.body), me(req)); res.json({ ok: true }); }));
  r.post('/requests/:id/notes', h(async (req, res) => {
    const { body } = parse(z.object({ body: z.string().trim().min(1).max(4000) }), req.body);
    await addNote(ctx.db, req.params.id, body, me(req)); res.status(201).json({ ok: true });
  }));
  r.post('/requests/:id/reply', h(async (req, res) => {
    // A reply that arrived in a mailbox not yet connected: paste it in to record it against this request.
    const b = parse(z.object({ from: z.string().trim().min(3), subject: z.string().default(''), text: z.string().trim().min(1).max(200_000) }), req.body);
    const r2 = await ctx.db.one<{ reference: string }>('SELECT reference FROM outreach_requests WHERE id = $1', [req.params.id]);
    if (!r2) throw notFound('Request');
    res.json(await handleInbound(ctx, { from: b.from, to: [], subject: `${b.subject} [${r2.reference}]`, text: b.text }));
  }));

  r.get('/export.csv', h(async (req, res) => {
    // One sheet per tracker (main or japan), or one campaign with ?campaign=CODE.
    const tracker = req.query.tracker === 'japan' ? 'japan' : 'main';
    const code = typeof req.query.campaign === 'string' ? req.query.campaign.toUpperCase() : null;
    const rows = await ctx.db.query<any>(
      `SELECT c.code, c.name AS campaign, c.kind, r.reference, h.name AS hotel, h.city, h.country_code, hc.name AS contact, r.to_email, r.status, r.mailbox,
              r.delivery, r.sent_at, r.delivery_status, r.follow_up_count, r.next_chase_at, r.replied_at, r.last_reply_snippet, r.thread_id, r.notes
         FROM outreach_requests r JOIN outreach_campaigns c ON c.id = r.campaign_id JOIN outreach_hotels h ON h.id = r.outreach_hotel_id
         LEFT JOIN hotel_contacts hc ON hc.id = r.contact_id
        WHERE ${code ? 'c.code = $1' : 'c.tracker = $1'} ORDER BY c.code, h.city, h.name`, [code ?? tracker]);
    sendCsv(res, `hotelbridge-${code ?? tracker}-requests-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(
      ['campaign_code', 'campaign', 'type', 'request_code', 'hotel', 'city', 'country', 'contact', 'email', 'status', 'mailbox', 'sent_via', 'sent_at', 'delivery', 'follow_ups', 'next_chase', 'replied_at', 'last_reply', 'thread_id', 'notes'],
      rows.map((r) => [r.code, r.campaign, r.kind === 'group_rfq' ? 'Group RFQ' : 'Contract request', r.reference, r.hotel, r.city, r.country_code, r.contact, r.to_email, STATUS_LABEL[r.status] ?? r.status,
        r.mailbox, r.delivery, r.sent_at, r.delivery_status, r.follow_up_count, r.next_chase_at, r.replied_at, r.last_reply_snippet, r.thread_id, r.notes])));
  }));
  r.post('/import', h(async (req, res) => {
    const b = parse(z.object({ csv: z.string().min(20).max(2_000_000), dryRun: z.boolean().default(true) }), req.body);
    res.json(await importSent(ctx, b.csv, { dryRun: b.dryRun, actor: me(req) }));
  }));

  r.get('/hotels', h(async (req, res) => {
    const q = typeof req.query.q === 'string' ? `%${req.query.q}%` : '%';
    res.json(await ctx.db.query(
      `SELECT h.*, (SELECT json_agg(json_build_object('id',c.id,'name',c.name,'role',c.role,'email',c.email,'phone',c.phone,'isPrimary',c.is_primary,'verified',c.verified,'source',c.source,'bouncedAt',c.bounced_at) ORDER BY c.is_primary DESC)
                      FROM hotel_contacts c WHERE c.outreach_hotel_id = h.id) AS contacts,
              (SELECT json_agg(json_build_object('reference',r.reference,'status',r.status,'campaign',oc.code)) FROM outreach_requests r JOIN outreach_campaigns oc ON oc.id = r.campaign_id WHERE r.outreach_hotel_id = h.id) AS requests
         FROM outreach_hotels h WHERE h.name ILIKE $1 OR h.city ILIKE $1 ORDER BY h.city, h.name LIMIT 500`, [q]));
  }));
  r.post('/hotels/:id/contacts', h(async (req, res) => {
    const c = parse(hotelInputSchema.shape.contact.unwrap(), req.body);
    if (!await ctx.db.one('SELECT 1 FROM outreach_hotels WHERE id = $1', [req.params.id])) throw notFound('Hotel');
    res.status(201).json({ id: await upsertContact(ctx.db, req.params.id, c) });
  }));
  r.post('/contacts/:id/primary', h(async (req, res) => {
    const c = await ctx.db.one<{ outreach_hotel_id: string }>('SELECT outreach_hotel_id FROM hotel_contacts WHERE id = $1', [req.params.id]);
    if (!c) throw notFound('Contact');
    await ctx.db.tx(async (q) => {
      await q.query('UPDATE hotel_contacts SET is_primary = false WHERE outreach_hotel_id = $1', [c.outreach_hotel_id]);
      await q.query('UPDATE hotel_contacts SET is_primary = true WHERE id = $1', [req.params.id]);
    });
    res.json({ ok: true });
  }));

  r.get('/inbox/unmatched', h(async (_req, res) => {
    res.json(await ctx.db.query('SELECT id, from_email, subject, left(body, 400) AS snippet, received_at FROM inbound_emails WHERE matched_request_id IS NULL ORDER BY received_at DESC LIMIT 100'));
  }));
  r.post('/inbox/:id/assign', h(async (req, res) => {
    const { reference } = parse(z.object({ reference: z.string().trim().toUpperCase().regex(/^(RFQ|CRQ)-[A-Z0-9]{6}$/, 'Use the request code, e.g. RFQ-ABC234') }), req.body);
    const m = await ctx.db.one<any>('SELECT * FROM inbound_emails WHERE id = $1 AND matched_request_id IS NULL', [req.params.id]);
    if (!m) throw notFound('Unmatched email');
    const r2 = await ctx.db.one<{ reference: string }>('SELECT reference FROM outreach_requests WHERE reference = $1', [reference]);
    if (!r2) throw notFound('Request');
    await ctx.db.query('DELETE FROM inbound_emails WHERE id = $1', [req.params.id]);
    res.json(await handleInbound(ctx, { from: m.from_email, to: m.to_emails, subject: `${m.subject ?? ''} [${r2.reference}]`, text: m.body ?? '', messageId: m.message_id ?? undefined }));
  }));

  r.get('/dev-outbox', h(async (_req, res) => {
    if (ctx.config.isProduction) throw notFound('Outbox');
    res.json(await ctx.db.query('SELECT * FROM dev_outbox ORDER BY id DESC LIMIT 100'));
  }));

  return r;
}

/** Machine-to-machine: enquiries from a Claude chat (or another tool), authenticated with INTAKE_API_TOKEN. */
export function intakeRoutes(ctx: AppContext) {
  const r = Router();
  r.use(rateLimit({ windowMs: 60_000, max: ctx.config.appEnv === 'test' ? 1000 : 30 }));
  r.post('/enquiries', h(async (req, res) => {
    const token = ctx.config.intakeApiToken;
    if (!token) throw new AppError(503, 'INTAKE_NOT_CONFIGURED', 'Intake is not configured (INTAKE_API_TOKEN is not set).');
    if (!safeEqual(bearer(req), token)) throw unauthorized('Invalid intake token.');
    const input = parse(intakeSchema, req.body);
    res.status(201).json(await intake(ctx, input, String(req.get('x-intake-source') ?? 'chat').slice(0, 40)));
  }));
  // Confirmed direct-billed bookings that earn commission (e.g. a group that went ahead with the hotel).
  r.post('/commissions', h(async (req, res) => {
    const token = ctx.config.intakeApiToken;
    if (!token) throw new AppError(503, 'INTAKE_NOT_CONFIGURED', 'Intake is not configured (INTAKE_API_TOKEN is not set).');
    if (!safeEqual(bearer(req), token)) throw unauthorized('Invalid intake token.');
    const input = parse(commissionSchema, req.body);
    try {
      const out = await createCommission(ctx, input, null, 'chat');
      await ctx.db.query('INSERT INTO intake_log (source, payload, result, ok) VALUES ($1,$2,$3,true)', ['chat:commission', JSON.stringify(input), JSON.stringify(out)]);
      res.status(201).json(out);
    } catch (e) {
      await ctx.db.query('INSERT INTO intake_log (source, payload, result, ok) VALUES ($1,$2,$3,false)', ['chat:commission', JSON.stringify(input), JSON.stringify({ error: (e as Error).message })]);
      throw e;
    }
  }));
  return r;
}

/** Svix-style signature used by Resend webhooks: HMAC-SHA256 over "id.timestamp.body" with the base64 secret after "whsec_". */
export function verifySvix(secret: string, id: string, timestamp: string, body: string, signatures: string, nowSec = Math.floor(Date.now() / 1000)) {
  if (!id || !timestamp || !signatures) return false;
  if (Math.abs(nowSec - Number(timestamp)) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
  return signatures.split(' ').some((s) => { const [v, sig] = s.split(','); return v === 'v1' && !!sig && safeEqual(sig, expected); });
}

/** Mounted BEFORE the JSON body parser: signature checks need the raw body. */
export function emailWebhookRoutes(ctx: AppContext) {
  const r = Router();
  r.use(express.raw({ type: '*/*', limit: '2mb' }));

  // Inbound replies, normalised to {from,to,subject,text,messageId,inReplyTo,references} by the inbound provider/forwarder.
  r.post('/inbound-email', h(async (req, res) => {
    const secret = ctx.config.email.inboundWebhookSecret;
    if (!secret) throw new AppError(503, 'INBOUND_NOT_CONFIGURED', 'Inbound email is not configured.');
    if (!safeEqual(req.get('x-webhook-secret') ?? '', secret)) throw unauthorized('Invalid webhook secret.');
    const body = parse(inboundSchema, JSON.parse((req.body as Buffer).toString('utf8') || '{}'));
    res.json(await handleInbound(ctx, body));
  }));

  // Resend delivery events (delivered, bounced, complained).
  r.post('/resend', h(async (req, res) => {
    const secret = ctx.config.email.resendWebhookSecret;
    if (!secret) throw new AppError(503, 'WEBHOOK_NOT_CONFIGURED', 'Delivery webhook is not configured.');
    const raw = (req.body as Buffer).toString('utf8');
    if (!verifySvix(secret, req.get('svix-id') ?? '', req.get('svix-timestamp') ?? '', raw, req.get('svix-signature') ?? '')) throw unauthorized('Invalid signature.');
    const evt = JSON.parse(raw) as { type?: string; data?: { email_id?: string } };
    if (!evt.type || !evt.data?.email_id) return res.json({ ignored: true });
    const out = await handleDeliveryEvent(ctx, evt.type, evt.data.email_id);
    log.info('delivery event', { type: evt.type, updated: out.updated });
    res.json(out);
  }));
  return r;
}
