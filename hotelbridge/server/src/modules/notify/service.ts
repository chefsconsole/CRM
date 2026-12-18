import type { AppContext } from '../../context.js';
import { BOOKING_STATUS_LABEL, formatMoney, GROUP_STAGE_LABEL, type BookingStatus, type GroupStage } from '../../../../shared/domain.js';
import { log } from '../../lib/log.js';

/**
 * Transactional email. Best-effort by design: a notification never blocks or rolls back the business action.
 * Every attempt is recorded in `notifications` (sent / failed / skipped with the reason).
 */
export async function notify(ctx: AppContext, n: { kind: string; to: string | null | undefined; subject: string; body: string; entityType?: string; entityId?: string; logBody?: string }) {
  const record = (status: 'sent' | 'failed' | 'skipped', extra: { provider?: string; providerMessageId?: string; error?: string } = {}) =>
    ctx.db.query(`INSERT INTO notifications (kind, to_email, subject, body, entity_type, entity_id, status, provider, provider_message_id, error) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      // logBody lets secrets (e.g. reset links) be sent without being stored.
      [n.kind, n.to ?? '', n.subject, n.logBody ?? n.body, n.entityType ?? null, n.entityId ?? null, status, extra.provider ?? null, extra.providerMessageId ?? null, extra.error ?? null]).catch(() => {});
  try {
    if (!n.to) return await record('skipped', { error: 'no recipient' });
    const from = ctx.config.email.notificationsFrom;
    if (!from) return await record('skipped', { error: 'NOTIFICATIONS_FROM is not set' });
    if (!ctx.mailer.status().configured) return await record('skipped', { provider: ctx.mailer.name, error: ctx.mailer.status().missing.join('; ') });
    const id = `${n.kind}.${n.entityId ?? 'x'}.${Date.now()}`;
    const { providerMessageId } = await ctx.mailer.send({
      from, to: [n.to], subject: n.subject, text: `${n.body}\n\n—\nHotelBridge Global · ${ctx.config.publicAppUrl}`,
      messageId: `<${id}@${ctx.config.email.messageIdDomain}>`, idempotencyKey: id,
    });
    await record('sent', { provider: ctx.mailer.name, providerMessageId });
  } catch (e) {
    log.warn('notification failed', { kind: n.kind, error: (e as Error).message });
    await record('failed', { provider: ctx.mailer.name, error: (e as Error).message });
  }
}

const BOOKING_COPY: Partial<Record<BookingStatus, (b: any) => [string, string]>> = {
  confirmed: (b) => [`Confirmed: ${b.reference} — ${b.hotel_name}`, `Your booking ${b.reference} at ${b.hotel_name} (${b.check_in} to ${b.check_out}) is confirmed. The voucher is available in the portal.`],
  pending_confirmation: (b) => [`Request sent to the hotel: ${b.reference}`, `Your request ${b.reference} at ${b.hotel_name} (${b.check_in} to ${b.check_out}) has been sent to the hotel. It is not confirmed yet; we will email you when the hotel responds.`],
  awaiting_payment: (b) => [`Payment needed: ${b.reference}`, `Booking ${b.reference} at ${b.hotel_name} is a non-refundable rate. Please pay ${formatMoney(b.total_sell_minor, b.currency)} by ${String(b.payment_due_at ?? '').slice(0, 16).replace('T', ' ')} UTC. It is sent to the hotel once payment is received.`],
  failed: (b) => [`Not confirmed: ${b.reference}`, `Booking ${b.reference} at ${b.hotel_name} could not be confirmed${b.failure_reason ? `: ${b.failure_reason}` : ''}. Nothing has been charged for it. Please choose another option in the portal.`],
  cancelled: (b) => [`Cancelled: ${b.reference}`, `Booking ${b.reference} at ${b.hotel_name} has been cancelled. Any charge and refund are shown on the booking in the portal.`],
  refund_pending: (b) => [`Refund due: ${b.reference}`, `A refund is due to your agency for booking ${b.reference}. HotelBridge finance will process it.`],
  refunded: (b) => [`Refund paid: ${b.reference}`, `The refund for booking ${b.reference} has been paid.`],
};

/** Email the agent who made the booking about its new status (where that status is worth an email). */
export async function notifyBooking(ctx: AppContext, bookingId: string) {
  try {
    const b = await ctx.db.one<any>(`SELECT b.*, h.name AS hotel_name, u.email FROM bookings b JOIN hotels h ON h.id = b.hotel_id JOIN users u ON u.id = b.created_by WHERE b.id = $1`, [bookingId]);
    if (!b) return;
    const copy = BOOKING_COPY[b.status as BookingStatus];
    if (!copy) return;
    const [subject, body] = copy(b);
    await notify(ctx, { kind: `booking_${b.status}`, to: b.email, subject, body: `${body}\n\nView: ${ctx.config.publicAppUrl}/app/bookings/${b.id}\nStatus: ${BOOKING_STATUS_LABEL[b.status as BookingStatus]}`, entityType: 'booking', entityId: b.id });
  } catch (e) { log.warn('booking notification failed', { bookingId, error: (e as Error).message }); }
}

export async function notifyGroup(ctx: AppContext, enquiryId: string, what: 'received' | 'proposal') {
  try {
    const e = await ctx.db.one<any>(`SELECT e.*, u.email FROM group_enquiries e JOIN users u ON u.id = e.created_by WHERE e.id = $1`, [enquiryId]);
    if (!e) return;
    const link = `${ctx.config.publicAppUrl}/app/groups/${e.id}`;
    if (what === 'received') {
      await notify(ctx, { kind: 'group_received', to: e.email, subject: `Group request received: ${e.reference}`, entityType: 'group_enquiry', entityId: e.id,
        body: `We have received your group request "${e.title}" (${e.reference}). The Group Desk will respond by ${new Date(e.target_response_at).toISOString().slice(0, 16).replace('T', ' ')} UTC.\n\n${link}` });
    } else {
      await notify(ctx, { kind: 'group_proposal', to: e.email, subject: `Proposal ready: ${e.reference}`, entityType: 'group_enquiry', entityId: e.id,
        body: `A proposal for "${e.title}" (${e.reference}) is ready for your review. Stage: ${GROUP_STAGE_LABEL[e.status as GroupStage]}.\n\n${link}` });
    }
  } catch (err) { log.warn('group notification failed', { enquiryId, error: (err as Error).message }); }
}

export async function notifyAgencyStatus(ctx: AppContext, agencyId: string, status: string) {
  try {
    const admins = await ctx.db.query<{ email: string }>(`SELECT email FROM users WHERE agency_id = $1 AND role = 'agency_admin' AND status = 'active'`, [agencyId]);
    for (const a of admins) {
      if (status === 'active') await notify(ctx, { kind: 'agency_verified', to: a.email, subject: 'Your HotelBridge account is verified', entityType: 'agency', entityId: agencyId, body: `Your agency has been verified. You can now search and book: ${ctx.config.publicAppUrl}/login` });
    }
  } catch (e) { log.warn('agency notification failed', { agencyId, error: (e as Error).message }); }
}

export async function notifySupportReply(ctx: AppContext, ticketId: string) {
  try {
    const t = await ctx.db.one<any>(`SELECT t.*, u.email FROM support_tickets t JOIN users u ON u.id = t.user_id WHERE t.id = $1`, [ticketId]);
    if (!t) return;
    await notify(ctx, { kind: 'support_reply', to: t.email, subject: `Reply to your request ${t.reference}: ${t.subject}`, entityType: 'support_ticket', entityId: t.id,
      body: `HotelBridge has replied to your support request ${t.reference}.\n\n${ctx.config.publicAppUrl}/app/support/${t.id}` });
  } catch (e) { log.warn('support notification failed', { ticketId, error: (e as Error).message }); }
}
