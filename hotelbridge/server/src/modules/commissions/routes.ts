import { Router } from 'express';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { h, parse, user } from '../../lib/http.js';
import { notFound } from '../../lib/errors.js';
import { isIsoDate } from '../../lib/dates.js';
import { requireStaff } from '../auth/middleware.js';
import { sendCsv, toCsv } from '../../lib/csv.js';
import {
  closeCommission, importCommissions, COMMISSION_STATUS_LABEL, commissionSchema, commissionStatus, createCommission, issueInvoice, listCommissions, receivedThisYear,
  recordPayment, renderCommissionInvoice, sendReminder, setHotelPayment, summarise, updateRevenue,
} from './service.js';

const date = z.string().refine(isIsoDate, 'Use YYYY-MM-DD');

export function commissionRoutes(ctx: AppContext) {
  const r = Router();
  r.use(requireStaff('hb_admin', 'hb_ops', 'hb_finance'));
  const finance = requireStaff('hb_admin', 'hb_finance');
  const me = (req: any) => user(req).id;

  r.get('/', h(async (_req, res) => {
    const rows = await listCommissions(ctx);
    res.json({ commissions: rows, summary: summarise(rows, ctx.now()), receivedThisYear: await receivedThisYear(ctx.db, ctx.now()), labels: COMMISSION_STATUS_LABEL, email: ctx.mailer.status() });
  }));
  r.post('/', h(async (req, res) => { res.status(201).json(await createCommission(ctx, parse(commissionSchema, req.body), me(req))); }));
  r.get('/export.csv', h(async (_req, res) => {
    const rows = await listCommissions(ctx);
    const m = (v: number) => (v / 100).toFixed(2);
    sendCsv(res, `hotelbridge-commissions-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(
      ['reference', 'hotel', 'guest_or_group', 'hotel_booking_ref', 'outreach_reference', 'check_in', 'check_out', 'room_nights', 'currency', 'room_revenue', 'commission_rate_pct',
        'commission_due', 'hotel_payment', 'hotel_paid_in_full_at', 'invoice_number', 'invoice_sent_at', 'invoice_due_at', 'received', 'outstanding', 'status', 'reminders', 'notes'],
      rows.map((c) => [c.reference, c.hotel_name, c.guest_or_group, c.hotel_booking_ref, c.outreach_reference, c.check_in, c.check_out, c.room_nights, c.currency, m(c.room_revenue_minor),
        (c.commission_rate_bps / 100).toFixed(2), m(c.commission_due_minor), c.hotel_payment_status, c.hotel_paid_in_full_at, c.invoice_number, c.invoice_sent_at, c.invoice_due_at,
        m(c.received_minor), m(c.outstanding_minor), COMMISSION_STATUS_LABEL[c.status as keyof typeof COMMISSION_STATUS_LABEL], c.reminder_count, c.notes])));
  }));
  r.post('/import', h(async (req, res) => {
    const b = parse(z.object({ csv: z.string().min(20).max(2_000_000), dryRun: z.boolean().default(true) }), req.body);
    res.json(await importCommissions(ctx, b.csv, { dryRun: b.dryRun, actor: me(req) }));
  }));
  r.get('/:id', h(async (req, res) => {
    const c = await ctx.db.one<any>(`SELECT c.*, r.reference AS outreach_reference FROM commissions c LEFT JOIN outreach_requests r ON r.id = c.outreach_request_id WHERE c.id = $1`, [req.params.id]);
    if (!c) throw notFound('Commission');
    const [payments, events, ledger] = await Promise.all([
      ctx.db.query('SELECT * FROM commission_payments WHERE commission_id = $1 ORDER BY received_at, created_at', [c.id]),
      ctx.db.query('SELECT e.*, u.name AS actor FROM commission_events e LEFT JOIN users u ON u.id = e.actor_user_id WHERE e.commission_id = $1 ORDER BY e.id', [c.id]),
      ctx.db.query('SELECT account, amount_minor, currency, kind, memo, created_at FROM ledger_entries WHERE commission_id = $1 ORDER BY id', [c.id]),
    ]);
    const received = payments.reduce((a: number, p: any) => a + p.amount_minor, 0);
    res.json({ commission: { ...c, received_minor: received, status: commissionStatus(c, received, new Date(ctx.now()).toISOString().slice(0, 10)), outstanding_minor: c.closed_state ? 0 : Math.max(0, c.commission_due_minor - received) }, payments, events, ledger, labels: COMMISSION_STATUS_LABEL });
  }));
  r.post('/:id/revenue', h(async (req, res) => {
    await updateRevenue(ctx, req.params.id, parse(z.object({ roomRevenueMinor: z.number().int().min(0), commissionRateBps: z.number().int().min(0).max(5000).optional(), roomNights: z.number().int().positive().optional(), note: z.string().trim().min(3).max(1000) }), req.body), me(req));
    res.json({ ok: true });
  }));
  r.post('/:id/hotel-payment', h(async (req, res) => {
    await setHotelPayment(ctx, req.params.id, parse(z.object({ status: z.enum(['not_paid', 'partially_paid', 'paid_in_full']), paidInFullAt: date.optional(), note: z.string().trim().max(1000).optional() }), req.body), me(req));
    res.json({ ok: true });
  }));
  r.post('/:id/invoice', finance, h(async (req, res) => {
    res.json(await issueInvoice(ctx, req.params.id, parse(z.object({ sentTo: z.string().trim().toLowerCase().email(), sentAt: date.optional(), sendEmail: z.boolean().default(false), mailbox: z.string().trim().toLowerCase().email().optional() }), req.body), me(req)));
  }));
  r.get('/:id/invoice-document', h(async (req, res) => {
    const c = await ctx.db.one<any>('SELECT * FROM commissions WHERE id = $1 AND invoice_number IS NOT NULL', [req.params.id]);
    if (!c) throw notFound('Commission invoice');
    res.type('html').send(renderCommissionInvoice(ctx, c));
  }));
  r.post('/:id/payments', finance, h(async (req, res) => {
    await recordPayment(ctx, req.params.id, parse(z.object({ amountMinor: z.number().int().positive(), receivedAt: date, reference: z.string().trim().min(2).max(120) }), req.body), me(req));
    res.status(201).json({ ok: true });
  }));
  r.post('/:id/reminder', finance, h(async (req, res) => {
    await sendReminder(ctx, req.params.id, parse(z.object({ sendEmail: z.boolean().default(false), mailbox: z.string().trim().toLowerCase().email().optional(), note: z.string().trim().max(1000).optional() }), req.body), me(req));
    res.json({ ok: true });
  }));
  r.post('/:id/close', finance, h(async (req, res) => {
    await closeCommission(ctx, req.params.id, parse(z.object({ state: z.enum(['cancelled', 'written_off']), reason: z.string().trim().min(3).max(1000) }), req.body), me(req));
    res.json({ ok: true });
  }));
  return r;
}
