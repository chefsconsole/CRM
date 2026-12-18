import { Router, type Request } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { AppContext } from '../../context.js';
import { AppError } from '../../lib/errors.js';
import { log } from '../../lib/log.js';
import { rateLimit } from '../../lib/rateLimit.js';
import { formatMoney } from '../../../../shared/domain.js';
import { handleInbound, intake, intakeSchema, STATUS_LABEL } from '../outreach/service.js';
import { COMMISSION_STATUS_LABEL, commissionSchema, createCommission, listCommissions, summarise } from '../commissions/service.js';

/**
 * Remote MCP server (streamable HTTP, stateless) so a Claude chat or Claude Code can feed enquiries and
 * commission bookings into the CRM and check their status. Authenticated with INTAKE_API_TOKEN, sent as
 * "Authorization: Bearer <token>" or, for clients that cannot set headers, as the last path segment.
 */
const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });
const fail = (e: unknown) => ({ isError: true, content: [{ type: 'text' as const, text: e instanceof AppError ? `${e.message}${Array.isArray(e.details) ? `\n${e.details.map((d: any) => (typeof d === 'string' ? d : `${d.path}: ${d.message}`)).join('\n')}` : ''}` : 'The CRM could not complete that request.' }] });
const safe = <A,>(fn: (a: A) => Promise<ReturnType<typeof text>>) => async (a: A) => { try { return await fn(a); } catch (e) { log.warn('mcp tool failed', { error: (e as Error).message }); return fail(e); } };

export function buildMcpServer(ctx: AppContext) {
  const server = new McpServer({ name: 'hotelbridge-crm', version: '1.0.0' });
  // The SDK's generic tool typings are very expensive to type-check with large zod shapes. Arguments are still
  // validated at runtime against inputSchema by the SDK, and again by each service.
  type Cfg = { title: string; description: string; inputSchema: Record<string, z.ZodTypeAny> };
  const tool = server.registerTool.bind(server) as unknown as (name: string, cfg: Cfg, cb: (args: any) => Promise<unknown>) => void;

  tool('add_enquiry', {
    title: 'Add hotel enquiry',
    description: 'Add HotelBridge hotel requests to the CRM: a campaign (group RFQ or contract request, e.g. EU27, VIE27, SG27; Japan campaigns use tracker "japan") and one coded request per hotel. Hotels already in the campaign are not duplicated. Emails are only sent if "send" is true AND the CRM has a live mailbox; otherwise requests stay as drafts.',
    inputSchema: intakeSchema.shape,
  }, safe(async (input: any) => text(await intake(ctx, intakeSchema.parse(input), 'mcp'))));

  tool('add_commission_booking', {
    title: 'Add commission booking',
    description: 'Record a direct-billed booking that earns HotelBridge commission on room revenue (default 10%), payable once the hotel is paid in full. Amounts are in minor units (cents). Link to an outreach request with outreachReference (RFQ-/CRQ- code) or give hotelName.',
    inputSchema: commissionSchema.shape,
  }, safe(async (input: any) => text(await createCommission(ctx, commissionSchema.parse(input), null, 'chat'))));

  tool('list_campaigns', {
    title: 'List outreach campaigns', description: 'Campaigns with counts of hotels, sent, replied, in progress, signed and chases due.',
    inputSchema: { tracker: z.enum(['main', 'japan']).default('main') },
  }, safe(async ({ tracker }: { tracker: 'main' | 'japan' }) => text(await ctx.db.query(
    `SELECT c.code, c.name, c.kind, c.region, c.status, count(r.id)::int AS hotels, count(r.id) FILTER (WHERE r.sent_at IS NOT NULL)::int AS sent,
            count(r.id) FILTER (WHERE r.replied_at IS NOT NULL)::int AS replied, count(r.id) FILTER (WHERE r.status = 'signed')::int AS signed,
            count(r.id) FILTER (WHERE r.next_chase_at <= now() AND r.replied_at IS NULL)::int AS chase_due
       FROM outreach_campaigns c LEFT JOIN outreach_requests r ON r.campaign_id = c.id WHERE c.tracker = $1 GROUP BY c.id ORDER BY c.code`, [tracker]))));

  tool('campaign_status', {
    title: 'Campaign status', description: 'Every hotel request in a campaign with its code, status, send date, follow-ups, next chase and reply.',
    inputSchema: { code: z.string().trim().toUpperCase() },
  }, safe(async ({ code }: { code: string }) => {
    const c = await ctx.db.one('SELECT id, code, name, kind, tracker FROM outreach_campaigns WHERE code = $1', [code]);
    if (!c) throw new AppError(404, 'NOT_FOUND', `No campaign ${code}.`);
    const rows = await ctx.db.query<any>(
      `SELECT r.reference, h.name AS hotel, h.city, r.status, r.to_email, r.sent_at, r.follow_up_count, r.next_chase_at, r.replied_at, r.last_reply_snippet
         FROM outreach_requests r JOIN outreach_hotels h ON h.id = r.outreach_hotel_id WHERE r.campaign_id = $1 ORDER BY h.city, h.name`, [c.id]);
    return text({ campaign: c, requests: rows.map((r) => ({ ...r, status: STATUS_LABEL[r.status] ?? r.status })) });
  }));

  tool('get_request', {
    title: 'Get hotel request', description: 'One request by its code (RFQ-XXXXXX or CRQ-XXXXXX): tracking fields, conversation and history.',
    inputSchema: { reference: z.string().trim().toUpperCase() },
  }, safe(async ({ reference }: { reference: string }) => {
    const r = await ctx.db.one<any>(`SELECT r.*, h.name AS hotel, h.city, c.code AS campaign FROM outreach_requests r JOIN outreach_hotels h ON h.id = r.outreach_hotel_id
                                     JOIN outreach_campaigns c ON c.id = r.campaign_id WHERE r.reference = $1`, [reference]);
    if (!r) throw new AppError(404, 'NOT_FOUND', `No request ${reference}.`);
    const [messages, events] = await Promise.all([
      ctx.db.query('SELECT direction, kind, from_email, subject, left(body, 1500) AS body, status, at FROM outreach_messages WHERE request_id = $1 ORDER BY at, id', [r.id]),
      ctx.db.query('SELECT from_status, to_status, note, at FROM outreach_events WHERE request_id = $1 ORDER BY id', [r.id]),
    ]);
    return text({ request: { reference: r.reference, campaign: r.campaign, hotel: r.hotel, city: r.city, status: STATUS_LABEL[r.status] ?? r.status, to: r.to_email, mailbox: r.mailbox, sentAt: r.sent_at, threadId: r.thread_id, followUps: r.follow_up_count, nextChase: r.next_chase_at, repliedAt: r.replied_at }, messages, events });
  }));

  tool('record_hotel_reply', {
    title: 'Record hotel reply', description: 'Record a reply received from a hotel against its request code. Stops chasing for that request.',
    inputSchema: { reference: z.string().trim().toUpperCase(), from: z.string().trim().min(3), text: z.string().trim().min(1).max(100_000), subject: z.string().default('') },
  }, safe(async (a: { reference: string; from: string; text: string; subject: string }) =>
    text(await handleInbound(ctx, { from: a.from, to: [], subject: `${a.subject} [${a.reference}]`, text: a.text }))));

  tool('commission_summary', {
    title: 'Commission summary', description: 'Commission totals per currency (expected, ready to invoice, outstanding, overdue) and the bookings that need action.',
    inputSchema: {},
  }, safe(async () => {
    const rows = await listCommissions(ctx);
    const action = rows.filter((c) => ['overdue', 'ready_to_invoice', 'awaiting_hotel_payment'].includes(c.status)).map((c) => ({
      reference: c.reference, hotel: c.hotel_name, guestOrGroup: c.guest_or_group, status: COMMISSION_STATUS_LABEL[c.status as keyof typeof COMMISSION_STATUS_LABEL],
      commission: formatMoney(c.commission_due_minor, c.currency), outstanding: formatMoney(c.outstanding_minor, c.currency), invoiceDue: c.invoice_due_at,
    }));
    return text({ summary: summarise(rows, ctx.now()).byCurrency, needsAction: action });
  }));

  return server;
}

const tokenOf = (req: Request) => (req.get('authorization') ?? '').replace(/^Bearer\s+/i, '') || req.params.token || '';
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

export function mcpRoutes(ctx: AppContext) {
  const r = Router();
  r.use(rateLimit({ windowMs: 60_000, max: ctx.config.appEnv === 'test' ? 10_000 : 120 }));
  const handle = async (req: Request, res: any) => {
    const token = ctx.config.intakeApiToken;
    if (!token) return res.status(503).json({ error: { code: 'MCP_NOT_CONFIGURED', message: 'Set INTAKE_API_TOKEN to enable the MCP endpoint.' } });
    if (!same(tokenOf(req), token)) return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid token.' } });
    const server = buildMcpServer(ctx);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      log.error('mcp request failed', { error: (e as Error).message });
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  };
  const notAllowed = (_req: Request, res: any) => res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  r.post('/', handle);
  r.post('/:token', handle);
  r.get(['/', '/:token'], notAllowed);
  r.delete(['/', '/:token'], notAllowed);
  return r;
}
