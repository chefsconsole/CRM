import { z } from 'zod';
import type { AppContext } from '../../context.js';
import type { Queryable } from '../../db/pool.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { addDays, isIsoDate, today } from '../../lib/dates.js';
import { applyBps } from '../../lib/money.js';
import { nextReference } from '../../lib/refs.js';
import { audit } from '../../lib/audit.js';
import { formatMoney } from '../../../../shared/domain.js';
import { postJournal } from '../finance/ledger.js';

/**
 * Commission tracker for direct-billed bookings: the hotel collects from the client and pays HotelBridge
 * a commission on ROOM revenue (default 10%) only after the hotel has been paid in full.
 *
 * Status is derived, never stored, so it cannot drift from the facts:
 *   upcoming_stay → awaiting_hotel_payment → ready_to_invoice → invoiced → (partially_received) → received
 *   invoiced past its due date and not fully received → overdue
 *   cancelled / written_off are explicit closures.
 */
export type CommissionStatus = 'upcoming_stay' | 'awaiting_hotel_payment' | 'ready_to_invoice' | 'invoiced' | 'partially_received' | 'overdue' | 'received' | 'cancelled' | 'written_off';
export const COMMISSION_STATUS_LABEL: Record<CommissionStatus, string> = {
  upcoming_stay: 'Upcoming stay', awaiting_hotel_payment: 'Awaiting hotel payment', ready_to_invoice: 'Ready to invoice',
  invoiced: 'Invoiced', partially_received: 'Partly received', overdue: 'Overdue', received: 'Received', cancelled: 'Cancelled', written_off: 'Written off',
};
/** Days after check-out before a missing hotel-payment confirmation is flagged. */
export const HOTEL_PAYMENT_CHECK_DAYS = 14;

export function commissionStatus(c: { closed_state: string | null; commission_due_minor: number; invoice_number: string | null; invoice_due_at: string | null; hotel_payment_status: string; check_out: string }, receivedMinor: number, todayIso: string): CommissionStatus {
  if (c.closed_state) return c.closed_state as CommissionStatus;
  if (c.invoice_number) {
    if (receivedMinor >= c.commission_due_minor) return 'received';
    if (c.invoice_due_at && c.invoice_due_at < todayIso) return 'overdue';
    return receivedMinor > 0 ? 'partially_received' : 'invoiced';
  }
  if (c.hotel_payment_status === 'paid_in_full') return 'ready_to_invoice';
  return todayIso < c.check_out ? 'upcoming_stay' : 'awaiting_hotel_payment';
}

const date = z.string().refine(isIsoDate, 'Use YYYY-MM-DD');
export const commissionSchema = z.object({
  hotelName: z.string().trim().min(2).max(160).optional(),
  outreachReference: z.string().trim().toUpperCase().regex(/^(RFQ|CRQ)-[A-Z0-9]{6}$/).optional(),
  hotelId: z.string().uuid().optional(),
  groupEnquiryId: z.string().uuid().optional(),
  contractId: z.string().uuid().optional(),
  hotelBookingRef: z.string().trim().max(80).optional(),
  guestOrGroup: z.string().trim().min(2).max(160),
  checkIn: date, checkOut: date,
  roomNights: z.number().int().positive().max(100_000).optional(),
  currency: z.string().trim().length(3).toUpperCase(),
  roomRevenueMinor: z.number().int().min(0),
  commissionRateBps: z.number().int().min(0).max(5000).default(1000),
  paymentTermsDays: z.number().int().min(0).max(180).default(30),
  notes: z.string().trim().max(4000).optional(),
});
export type CommissionInput = z.infer<typeof commissionSchema>;

async function receivedOf(q: Queryable, id: string) {
  return (await q.one<{ s: number }>('SELECT COALESCE(SUM(amount_minor),0)::bigint AS s FROM commission_payments WHERE commission_id = $1', [id]))!.s;
}
async function load(q: Queryable, id: string) {
  const c = await q.one<any>('SELECT * FROM commissions WHERE id = $1', [id]);
  if (!c) throw notFound('Commission');
  return c;
}
async function event(q: Queryable, id: string, action: string, note: string | null, actor: string | null, details: unknown = {}) {
  await q.query('INSERT INTO commission_events (commission_id, action, note, details, actor_user_id) VALUES ($1,$2,$3,$4,$5)', [id, action, note, JSON.stringify(details), actor]);
}

export async function createCommission(ctx: AppContext, input: CommissionInput, actor: string | null, source: 'ui' | 'chat' | 'import' | 'outreach' = 'ui') {
  if (input.checkOut <= input.checkIn) throw badRequest('Check-out must be after check-in.');
  let hotelName = input.hotelName, outreachHotelId: string | null = null, outreachRequestId: string | null = null;
  if (input.outreachReference) {
    const r = await ctx.db.one<any>(`SELECT r.id, h.id AS hotel_id, h.name FROM outreach_requests r JOIN outreach_hotels h ON h.id = r.outreach_hotel_id WHERE r.reference = $1`, [input.outreachReference]);
    if (!r) throw notFound(`Request ${input.outreachReference}`);
    outreachRequestId = r.id; outreachHotelId = r.hotel_id; hotelName = hotelName ?? r.name;
  }
  if (!hotelName) throw badRequest('Give the hotel name or the outreach request code.');
  const due = applyBps(input.roomRevenueMinor, input.commissionRateBps);
  return ctx.db.tx(async (q) => {
    const reference = await nextReference(q, 'COM');
    const row = await q.one<{ id: string }>(
      `INSERT INTO commissions (reference, hotel_name, outreach_hotel_id, hotel_id, outreach_request_id, group_enquiry_id, contract_id, hotel_booking_ref, guest_or_group,
         check_in, check_out, room_nights, currency, room_revenue_minor, commission_rate_bps, commission_due_minor, payment_terms_days, notes, source, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
      [reference, hotelName, outreachHotelId, input.hotelId ?? null, outreachRequestId, input.groupEnquiryId ?? null, input.contractId ?? null, input.hotelBookingRef ?? null,
        input.guestOrGroup, input.checkIn, input.checkOut, input.roomNights ?? null, input.currency, input.roomRevenueMinor, input.commissionRateBps, due,
        input.paymentTermsDays, input.notes ?? null, source, actor]);
    await event(q, row!.id, 'created', null, actor, { roomRevenueMinor: input.roomRevenueMinor, rateBps: input.commissionRateBps, due, source });
    await audit(q, { actorUserId: actor, entityType: 'commission', entityId: row!.id, action: 'created', details: { reference, due, currency: input.currency } });
    return { id: row!.id, reference, commissionDueMinor: due };
  });
}

/** Room revenue changes (attrition, no-shows, extra nights) are allowed until the commission is invoiced. */
export async function updateRevenue(ctx: AppContext, id: string, b: { roomRevenueMinor: number; commissionRateBps?: number; roomNights?: number; note: string }, actor: string | null) {
  const c = await load(ctx.db, id);
  if (c.invoice_number) throw conflict('ALREADY_INVOICED', `${c.reference} has been invoiced (${c.invoice_number}); the amount can no longer change. Issue a credit note outside the system and write off the difference.`);
  if (c.closed_state) throw conflict('CLOSED', `${c.reference} is ${c.closed_state}.`);
  const rate = b.commissionRateBps ?? c.commission_rate_bps;
  const due = applyBps(b.roomRevenueMinor, rate);
  await ctx.db.tx(async (q) => {
    await q.query('UPDATE commissions SET room_revenue_minor = $2, commission_rate_bps = $3, commission_due_minor = $4, room_nights = COALESCE($5, room_nights), updated_at = now() WHERE id = $1',
      [id, b.roomRevenueMinor, rate, due, b.roomNights ?? null]);
    await event(q, id, 'revenue_updated', b.note, actor, { from: { revenue: c.room_revenue_minor, rateBps: c.commission_rate_bps, due: c.commission_due_minor }, to: { revenue: b.roomRevenueMinor, rateBps: rate, due } });
  });
}

export async function setHotelPayment(ctx: AppContext, id: string, b: { status: 'not_paid' | 'partially_paid' | 'paid_in_full'; paidInFullAt?: string; note?: string }, actor: string | null) {
  const c = await load(ctx.db, id);
  if (c.invoice_number && b.status !== 'paid_in_full') throw conflict('ALREADY_INVOICED', 'The commission has been invoiced on the basis that the hotel was paid in full.');
  if (b.status === 'paid_in_full') {
    if (!b.paidInFullAt) throw badRequest('Give the date the hotel received full payment.');
    if (b.paidInFullAt > today(ctx.now())) throw badRequest('That date is in the future.');
  }
  await ctx.db.tx(async (q) => {
    await q.query('UPDATE commissions SET hotel_payment_status = $2, hotel_paid_in_full_at = $3, hotel_payment_note = COALESCE($4, hotel_payment_note), updated_at = now() WHERE id = $1',
      [id, b.status, b.status === 'paid_in_full' ? b.paidInFullAt : null, b.note ?? null]);
    await event(q, id, 'hotel_payment', b.note ?? null, actor, { status: b.status, paidInFullAt: b.paidInFullAt });
  });
}

function invoiceText(ctx: AppContext, c: any, number: string, dueAt: string) {
  const co = ctx.config.company;
  return [
    `Dear ${c.hotel_name} Accounts Team,`, '',
    `Please find below HotelBridge's commission invoice ${number} for ${c.guest_or_group}${c.hotel_booking_ref ? ` (your reference ${c.hotel_booking_ref})` : ''}, stay ${c.check_in} to ${c.check_out}.`, '',
    `Room revenue: ${formatMoney(c.room_revenue_minor, c.currency)}`,
    `Commission (${(c.commission_rate_bps / 100).toFixed(2).replace(/\.00$/, '')}%): ${formatMoney(c.commission_due_minor, c.currency)}`,
    `Payment due by: ${dueAt}`, '',
    co.bankDetails ? `Bank details:\n${co.bankDetails}` : 'Bank details: to follow.', '',
    `Please quote ${number} with your payment.`, '',
    `${co.legalName ?? 'HotelBridge Global'}${co.address ? `\n${co.address}` : ''}${co.taxId ? `\nTax ID: ${co.taxId}` : ''}`,
  ].join('\n');
}

/** Invoice only after the hotel has been paid in full. Posts the commission as revenue. Optionally emails it. */
export async function issueInvoice(ctx: AppContext, id: string, b: { sentTo: string; sentAt?: string; sendEmail: boolean; mailbox?: string }, actor: string | null) {
  const c = await load(ctx.db, id);
  if (c.closed_state) throw conflict('CLOSED', `${c.reference} is ${c.closed_state}.`);
  if (c.invoice_number) throw conflict('ALREADY_INVOICED', `${c.reference} was invoiced as ${c.invoice_number}.`);
  if (c.hotel_payment_status !== 'paid_in_full') throw conflict('HOTEL_NOT_PAID', 'Commission is payable only after the hotel has received full payment. Record that first.');
  if (c.commission_due_minor <= 0) throw badRequest('There is no commission to invoice.');
  const sentDate = b.sentAt ?? today(ctx.now());
  if (sentDate > today(ctx.now())) throw badRequest('The sent date cannot be in the future.');
  const dueAt = addDays(sentDate, c.payment_terms_days);
  const number = await nextReference(ctx.db, 'CI');
  if (b.sendEmail) {
    if (!b.mailbox) throw badRequest('Choose the mailbox to send from.');
    await ctx.mailer.send({
      from: b.mailbox, to: [b.sentTo], replyTo: ctx.config.company.billingEmail ?? b.mailbox, subject: `Commission invoice ${number} — ${c.guest_or_group} [${c.reference}]`,
      text: invoiceText(ctx, c, number, dueAt), messageId: `<${number}@${ctx.config.email.messageIdDomain}>`, idempotencyKey: `${c.reference}-invoice`,
    });
  }
  await ctx.db.tx(async (q) => {
    const upd = await q.one(`UPDATE commissions SET invoice_number = $2, invoice_sent_at = $3, invoice_sent_to = $4, invoice_sent_via = $5, invoice_due_at = $6, updated_at = now()
                             WHERE id = $1 AND invoice_number IS NULL RETURNING id`, [id, number, `${sentDate}T12:00:00Z`, b.sentTo, b.sendEmail ? 'email' : 'manual', dueAt]);
    if (!upd) throw conflict('ALREADY_INVOICED', 'Invoiced by someone else just now.');
    await postJournal(q, {
      commissionId: id, kind: 'commission_invoiced', memo: `${number} ${c.hotel_name}`, createdBy: actor,
      lines: [{ account: 'commission_receivable', amountMinor: c.commission_due_minor, currency: c.currency }, { account: 'net_revenue', amountMinor: -c.commission_due_minor, currency: c.currency }],
    });
    await event(q, id, 'invoiced', null, actor, { number, sentTo: b.sentTo, via: b.sendEmail ? ctx.mailer.name : 'manual', dueAt });
  });
  return { invoiceNumber: number, dueAt, emailed: b.sendEmail, provider: b.sendEmail ? ctx.mailer.name : 'manual', live: b.sendEmail && ctx.mailer.status().live };
}

export async function recordPayment(ctx: AppContext, id: string, b: { amountMinor: number; receivedAt: string; reference: string }, actor: string) {
  const c = await load(ctx.db, id);
  if (!c.invoice_number) throw conflict('NOT_INVOICED', 'Record the commission invoice first (it can be recorded as sent manually).');
  if (c.closed_state) throw conflict('CLOSED', `${c.reference} is ${c.closed_state}.`);
  if (b.receivedAt > today(ctx.now())) throw badRequest('The received date cannot be in the future.');
  const outstanding = c.commission_due_minor - (await receivedOf(ctx.db, id));
  if (b.amountMinor > outstanding) throw badRequest(`That is more than the ${formatMoney(outstanding, c.currency)} outstanding.`);
  await ctx.db.tx(async (q) => {
    await q.query('INSERT INTO commission_payments (commission_id, amount_minor, currency, received_at, reference, recorded_by) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, b.amountMinor, c.currency, b.receivedAt, b.reference, actor]);
    await postJournal(q, {
      commissionId: id, kind: 'commission_received', memo: `${c.invoice_number} ${b.reference}`, createdBy: actor,
      lines: [{ account: 'cash', amountMinor: b.amountMinor, currency: c.currency }, { account: 'commission_receivable', amountMinor: -b.amountMinor, currency: c.currency }],
    });
    await q.query('UPDATE commissions SET updated_at = now() WHERE id = $1', [id]);
    await event(q, id, 'payment_received', null, actor, b);
  });
}

export async function sendReminder(ctx: AppContext, id: string, b: { sendEmail: boolean; mailbox?: string; note?: string }, actor: string | null) {
  const c = await load(ctx.db, id);
  const received = await receivedOf(ctx.db, id);
  if (!c.invoice_number || received >= c.commission_due_minor || c.closed_state) throw conflict('NOTHING_OUTSTANDING', `${c.reference} has nothing outstanding to chase.`);
  if (b.sendEmail) {
    if (!b.mailbox) throw badRequest('Choose the mailbox to send from.');
    await ctx.mailer.send({
      from: b.mailbox, to: [c.invoice_sent_to], replyTo: ctx.config.company.billingEmail ?? b.mailbox,
      subject: `Reminder: commission invoice ${c.invoice_number} — ${formatMoney(c.commission_due_minor - received, c.currency)} outstanding [${c.reference}]`,
      text: `Dear ${c.hotel_name} Accounts Team,\n\nA friendly reminder that commission invoice ${c.invoice_number} (due ${c.invoice_due_at}) has ${formatMoney(c.commission_due_minor - received, c.currency)} outstanding. If it has already been paid, please send us the payment reference.\n\n${invoiceText(ctx, c, c.invoice_number, c.invoice_due_at)}`,
      messageId: `<${c.invoice_number}.r${c.reminder_count + 1}@${ctx.config.email.messageIdDomain}>`, inReplyTo: `<${c.invoice_number}@${ctx.config.email.messageIdDomain}>`,
      idempotencyKey: `${c.reference}-reminder-${c.reminder_count + 1}`,
    });
  }
  await ctx.db.tx(async (q) => {
    await q.query('UPDATE commissions SET reminder_count = reminder_count + 1, last_reminder_at = now(), updated_at = now() WHERE id = $1', [id]);
    await event(q, id, 'reminder', b.note ?? null, actor, { via: b.sendEmail ? ctx.mailer.name : 'manual' });
  });
}

/** Cancel before invoicing; write off an invoiced balance that will not be paid (reverses the unpaid revenue). */
export async function closeCommission(ctx: AppContext, id: string, b: { state: 'cancelled' | 'written_off'; reason: string }, actor: string | null) {
  const c = await load(ctx.db, id);
  if (c.closed_state) throw conflict('CLOSED', `${c.reference} is already ${c.closed_state}.`);
  if (b.state === 'cancelled' && c.invoice_number) throw conflict('ALREADY_INVOICED', 'An invoiced commission cannot be cancelled; write off the outstanding balance instead.');
  if (b.state === 'written_off' && !c.invoice_number) throw conflict('NOT_INVOICED', 'Only an invoiced commission can be written off; cancel it instead.');
  const outstanding = c.commission_due_minor - (await receivedOf(ctx.db, id));
  await ctx.db.tx(async (q) => {
    await q.query('UPDATE commissions SET closed_state = $2, closed_reason = $3, updated_at = now() WHERE id = $1', [id, b.state, b.reason]);
    if (b.state === 'written_off' && outstanding > 0) {
      await postJournal(q, {
        commissionId: id, kind: 'commission_written_off', memo: b.reason, createdBy: actor,
        lines: [{ account: 'net_revenue', amountMinor: outstanding, currency: c.currency }, { account: 'commission_receivable', amountMinor: -outstanding, currency: c.currency }],
      });
    }
    await event(q, id, b.state, b.reason, actor, { outstanding });
  });
}

// ------------------------------------------------------------------ queries

export async function listCommissions(ctx: AppContext) {
  const rows = await ctx.db.query<any>(
    `SELECT c.*, COALESCE((SELECT SUM(amount_minor) FROM commission_payments p WHERE p.commission_id = c.id),0)::bigint AS received_minor,
            r.reference AS outreach_reference
       FROM commissions c LEFT JOIN outreach_requests r ON r.id = c.outreach_request_id ORDER BY c.check_in DESC, c.created_at DESC LIMIT 1000`);
  const t = today(ctx.now());
  return rows.map((c) => ({ ...c, status: commissionStatus(c, c.received_minor, t), outstanding_minor: c.closed_state ? 0 : Math.max(0, c.commission_due_minor - c.received_minor) }));
}

/** Per currency — amounts in different currencies are never added together. */
export function summarise(rows: Awaited<ReturnType<typeof listCommissions>>, now: Date) {
  const year = String(now.getUTCFullYear());
  const by = new Map<string, any>();
  for (const c of rows) {
    const s = by.get(c.currency) ?? { currency: c.currency, expectedMinor: 0, readyToInvoiceMinor: 0, invoicedOutstandingMinor: 0, overdueMinor: 0, overdueCount: 0, receivedThisYearMinor: 0, receivedAllTimeMinor: 0 };
    if (['upcoming_stay', 'awaiting_hotel_payment'].includes(c.status)) s.expectedMinor += c.commission_due_minor;
    if (c.status === 'ready_to_invoice') s.readyToInvoiceMinor += c.commission_due_minor;
    if (['invoiced', 'partially_received', 'overdue'].includes(c.status)) s.invoicedOutstandingMinor += c.outstanding_minor;
    if (c.status === 'overdue') { s.overdueMinor += c.outstanding_minor; s.overdueCount += 1; }
    s.receivedAllTimeMinor += c.received_minor;
    by.set(c.currency, s);
  }
  return { byCurrency: [...by.values()], year };
}

export async function receivedThisYear(q: Queryable, now: Date) {
  return q.query(`SELECT currency, SUM(amount_minor)::bigint AS minor FROM commission_payments WHERE received_at >= $1 GROUP BY currency`, [`${now.getUTCFullYear()}-01-01`]);
}

export async function commissionIssues(ctx: AppContext) {
  const rows = await listCommissions(ctx);
  const t = today(ctx.now());
  const out: { severity: 'high' | 'medium'; kind: string; title: string; detail: string; entityType: string; entityId: string; at: string | null }[] = [];
  for (const c of rows) {
    const amount = formatMoney(c.status === 'ready_to_invoice' ? c.commission_due_minor : c.outstanding_minor, c.currency);
    if (c.status === 'overdue') out.push({ severity: 'high', kind: 'commission_overdue', title: `${c.reference}: ${amount} commission overdue from ${c.hotel_name}`, detail: `Invoice ${c.invoice_number} was due ${c.invoice_due_at}; ${c.reminder_count} reminder(s) sent.`, entityType: 'commission', entityId: c.id, at: c.invoice_due_at });
    if (c.status === 'ready_to_invoice') out.push({ severity: 'medium', kind: 'commission_ready', title: `${c.reference}: invoice ${c.hotel_name} for ${amount}`, detail: 'The hotel has been paid in full; the commission can be invoiced.', entityType: 'commission', entityId: c.id, at: c.hotel_paid_in_full_at });
    if (c.status === 'awaiting_hotel_payment' && addDays(c.check_out, HOTEL_PAYMENT_CHECK_DAYS) < t) out.push({ severity: 'medium', kind: 'commission_check_hotel', title: `${c.reference}: confirm ${c.hotel_name} has been paid`, detail: `Stay ended ${c.check_out}; the hotel's full payment is not yet recorded.`, entityType: 'commission', entityId: c.id, at: null });
  }
  return out;
}

export function renderCommissionInvoice(ctx: AppContext, c: any) {
  const co = ctx.config.company;
  const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
  const missing = [!co.legalName && 'legal company name', !co.address && 'registered address', !co.taxId && 'tax registration', !co.bankDetails && 'bank details'].filter(Boolean);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Commission invoice ${esc(c.invoice_number)}</title>
<style>body{margin:0;font:15px/1.55 "Inter",system-ui,sans-serif;color:#0d1321;background:#f4f2ee}.page{max-width:800px;margin:32px auto;background:#fff;padding:48px 56px;border:1px solid #e4e0d8}
h1{font-size:26px;margin:24px 0 4px}table{width:100%;border-collapse:collapse;margin:24px 0}td{padding:10px 8px;border-bottom:1px solid #e4e0d8;font-variant-numeric:tabular-nums}td.r{text-align:right}
.muted{color:#5b6170}.wm{background:#fff4e0;border:1px solid #e8c98f;color:#7a5410;padding:10px 14px;font-size:13px;margin-bottom:16px}.label{font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:#5b6170}
@media print{body{background:#fff}.page{margin:0;border:0}}</style></head><body><div class="page">
${missing.length ? `<div class="wm"><strong>Not a valid tax invoice yet.</strong> Missing: ${missing.join(', ')}. Set them in the server configuration before issuing.</div>` : ''}
${ctx.config.appEnv !== 'production' ? '<div class="wm">Generated in a non-production environment.</div>' : ''}
<div style="display:flex;justify-content:space-between;border-bottom:1px solid #0d1321;padding-bottom:16px"><strong>${esc(co.legalName ?? 'HotelBridge Global')}</strong><div style="text-align:right"><div class="label">Commission invoice</div><strong>${esc(c.invoice_number)}</strong></div></div>
<h1>${esc(c.hotel_name)}</h1><div class="muted">Issued ${esc(String(c.invoice_sent_at).slice(0, 10))} · due ${esc(c.invoice_due_at)} · our reference ${esc(c.reference)}</div>
<table><tr><td>Booking</td><td>${esc(c.guest_or_group)}${c.hotel_booking_ref ? ` · hotel ref. ${esc(c.hotel_booking_ref)}` : ''}</td></tr>
<tr><td>Stay</td><td>${esc(c.check_in)} to ${esc(c.check_out)}${c.room_nights ? ` · ${c.room_nights} room nights` : ''}</td></tr>
<tr><td>Room revenue (excl. taxes and extras)</td><td class="r">${esc(formatMoney(c.room_revenue_minor, c.currency))}</td></tr>
<tr><td><strong>Commission ${(c.commission_rate_bps / 100).toFixed(2).replace(/\.00$/, '')}%</strong></td><td class="r"><strong>${esc(formatMoney(c.commission_due_minor, c.currency))}</strong></td></tr></table>
<p class="muted">Tax on commission (VAT/GST) is not included; confirm the applicable treatment with your accountant before issuing.</p>
${co.bankDetails ? `<p><span class="label">Bank details</span><br>${esc(co.bankDetails).replace(/\n/g, '<br>')}</p>` : ''}
<p class="muted">${esc([co.address, co.taxId && `Tax ID ${co.taxId}`, co.billingEmail].filter(Boolean).join(' · '))}</p>
</div></body></html>`;
}

// ------------------------------------------------------------------ CSV import

const importRow = z.object({
  hotel: z.string().trim().min(2).optional(),
  outreach_reference: z.string().trim().toUpperCase().optional(),
  guest_or_group: z.string().trim().min(2),
  check_in: date, check_out: date,
  currency: z.string().trim().length(3).toUpperCase(),
  room_revenue: z.string().trim().regex(/^\d+(\.\d{1,2})?$/, 'use a decimal like 12450.00'),
  commission_rate: z.string().trim().regex(/^\d+(\.\d{1,2})?$/, 'use a percentage like 10').optional(),
  room_nights: z.string().trim().regex(/^\d+$/).optional(),
  hotel_booking_ref: z.string().trim().optional(),
  payment_terms_days: z.string().trim().regex(/^\d+$/).optional(),
  hotel_paid_in_full_at: date.optional(),
  notes: z.string().trim().optional(),
});

const toMinor = (v: string) => { const [a, b = ''] = v.split('.'); return Number(a) * 100 + Number(b.padEnd(2, '0')); };

/** All-or-nothing commission import with a dry-run preview. Rows matching an existing booking are skipped. */
export async function importCommissions(ctx: AppContext, csv: string, opts: { dryRun: boolean; actor: string | null }) {
  const { parseCsv } = await import('../../lib/csv.js');
  const rows = parseCsv(csv);
  if (rows.length < 2) throw badRequest('The file needs a header row and at least one booking.');
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const missing = ['guest_or_group', 'check_in', 'check_out', 'currency', 'room_revenue'].filter((c) => !header.includes(c));
  if (missing.length) throw badRequest(`Missing columns: ${missing.join(', ')}`);
  if (!header.includes('hotel') && !header.includes('outreach_reference')) throw badRequest('Add a "hotel" or "outreach_reference" column.');
  const errors: string[] = [];
  const parsed: { line: number; input: CommissionInput; paidAt?: string; preview: any }[] = [];
  const t = today(ctx.now());
  rows.slice(1).forEach((cells, i) => {
    const line = i + 2;
    const obj = Object.fromEntries(header.map((h, k) => [h, (cells[k] ?? '').trim()]).filter(([, v]) => v !== ''));
    const p = importRow.safeParse(obj);
    if (!p.success) { errors.push(`Row ${line}: ${p.error.issues.map((x) => `${x.path.join('.')} ${x.message}`).join('; ')}`); return; }
    const d = p.data;
    if (!d.hotel && !d.outreach_reference) { errors.push(`Row ${line}: give hotel or outreach_reference`); return; }
    if (d.check_out <= d.check_in) { errors.push(`Row ${line}: check_out must be after check_in`); return; }
    if (d.hotel_paid_in_full_at && d.hotel_paid_in_full_at > t) { errors.push(`Row ${line}: hotel_paid_in_full_at is in the future`); return; }
    const rateBps = d.commission_rate ? Math.round(toMinor(d.commission_rate)) : 1000;
    if (rateBps > 5000) { errors.push(`Row ${line}: commission_rate above 50%`); return; }
    const input = commissionSchema.parse({
      hotelName: d.hotel, outreachReference: d.outreach_reference, guestOrGroup: d.guest_or_group, hotelBookingRef: d.hotel_booking_ref,
      checkIn: d.check_in, checkOut: d.check_out, roomNights: d.room_nights ? Number(d.room_nights) : undefined, currency: d.currency,
      roomRevenueMinor: toMinor(d.room_revenue), commissionRateBps: rateBps, paymentTermsDays: d.payment_terms_days ? Number(d.payment_terms_days) : 30, notes: d.notes,
    });
    parsed.push({ line, input, paidAt: d.hotel_paid_in_full_at, preview: { line, hotel: d.hotel ?? d.outreach_reference, guestOrGroup: d.guest_or_group, checkIn: d.check_in, commission: formatMoney(applyBps(input.roomRevenueMinor, rateBps), input.currency) } });
  });
  for (const p of parsed) {
    if (p.input.outreachReference && !(await ctx.db.one('SELECT 1 FROM outreach_requests WHERE reference = $1', [p.input.outreachReference]))) errors.push(`Row ${p.line}: no outreach request ${p.input.outreachReference}`);
  }
  if (errors.length) throw badRequest(`The import has ${errors.length} problem(s). Nothing was imported.`, errors);
  for (const p of parsed) {
    const dup = await ctx.db.one(`SELECT 1 FROM commissions WHERE lower(guest_or_group) = lower($1) AND check_in = $2 AND (lower(hotel_name) = lower($3) OR outreach_request_id = (SELECT id FROM outreach_requests WHERE reference = $4))`,
      [p.input.guestOrGroup, p.input.checkIn, p.input.hotelName ?? '', p.input.outreachReference ?? '']);
    p.preview.action = dup ? 'skip_existing' : 'create';
  }
  if (opts.dryRun) return { dryRun: true, rows: parsed.map((p) => p.preview), created: 0 };
  const references: string[] = [];
  for (const p of parsed.filter((x) => x.preview.action === 'create')) {
    const c = await createCommission(ctx, p.input, opts.actor, 'import');
    if (p.paidAt) await setHotelPayment(ctx, c.id, { status: 'paid_in_full', paidInFullAt: p.paidAt, note: 'Imported' }, opts.actor);
    references.push(c.reference);
  }
  return { dryRun: false, rows: parsed.map((p) => p.preview), created: references.length, references };
}
