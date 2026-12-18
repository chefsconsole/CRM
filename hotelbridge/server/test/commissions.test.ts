import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, DEMO_USERS, futureDate, login, startTestApp, type TestEnv } from './helpers.js';
import { commissionStatus } from '../src/modules/commissions/service.js';

let env: TestEnv;
let ops: Client, finance: Client, agent: Client, admin: Client;
const TOKEN = 'test-intake-token-0123456789';
const past = (d: number) => futureDate(-d);

beforeAll(async () => {
  env = await startTestApp({ INTAKE_API_TOKEN: TOKEN });
  [ops, finance, agent, admin] = await Promise.all([login(env, DEMO_USERS.ops), login(env, DEMO_USERS.finance), login(env, DEMO_USERS.agent), login(env, DEMO_USERS.admin)]);
});
afterAll(async () => { await env.close(); });

const create = (c: Partial<Record<string, unknown>> = {}) => ops.post('/api/admin/commissions', {
  hotelName: 'Test Hotel Vienna', guestOrGroup: 'Spring tour group', hotelBookingRef: 'GRP-889', checkIn: past(40), checkOut: past(37),
  roomNights: 45, currency: 'EUR', roomRevenueMinor: 1_234_567, ...c,
});
const get = async (id: string) => (await ops.get(`/api/admin/commissions/${id}`)).body;

describe('derived status', () => {
  const base = { closed_state: null, commission_due_minor: 1000, invoice_number: null, invoice_due_at: null, hotel_payment_status: 'not_paid', check_out: '2027-05-10' };
  it('follows the facts', () => {
    expect(commissionStatus(base, 0, '2027-05-01')).toBe('upcoming_stay');
    expect(commissionStatus(base, 0, '2027-05-12')).toBe('awaiting_hotel_payment');
    expect(commissionStatus({ ...base, hotel_payment_status: 'paid_in_full' }, 0, '2027-05-12')).toBe('ready_to_invoice');
    const inv = { ...base, hotel_payment_status: 'paid_in_full', invoice_number: 'CI-X', invoice_due_at: '2027-06-10' };
    expect(commissionStatus(inv, 0, '2027-06-01')).toBe('invoiced');
    expect(commissionStatus(inv, 400, '2027-06-01')).toBe('partially_received');
    expect(commissionStatus(inv, 400, '2027-06-11')).toBe('overdue');
    expect(commissionStatus(inv, 1000, '2027-06-11')).toBe('received');
    expect(commissionStatus({ ...inv, closed_state: 'written_off' }, 0, '2027-06-11')).toBe('written_off');
  });
});

describe('commission lifecycle', () => {
  let id: string;

  it('computes 10% of room revenue, half-up, and starts awaiting the hotel payment', async () => {
    const r = await create();
    expect(r.status).toBe(201);
    expect(r.body.reference).toMatch(/^COM-/);
    expect(r.body.commissionDueMinor).toBe(123_457); // 12,345.67 × 10% = 1,234.567 → 1,234.57
    id = r.body.id;
    expect((await get(id)).commission.status).toBe('awaiting_hotel_payment');
  });

  it('refuses to invoice before the hotel has been paid in full', async () => {
    const r = await finance.post(`/api/admin/commissions/${id}/invoice`, { sentTo: 'accounts@hotel.test' });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('HOTEL_NOT_PAID');
    await ops.post(`/api/admin/commissions/${id}/hotel-payment`, { status: 'partially_paid', note: 'Deposit only' });
    expect((await finance.post(`/api/admin/commissions/${id}/invoice`, { sentTo: 'accounts@hotel.test' })).status).toBe(409);
  });

  it('lets room revenue change before invoicing, with a recorded reason', async () => {
    expect((await ops.post(`/api/admin/commissions/${id}/revenue`, { roomRevenueMinor: 1_000_000, note: 'Attrition: 5 rooms released' })).status).toBe(200);
    expect((await get(id)).commission.commission_due_minor).toBe(100_000);
  });

  it('flags a hotel payment that is unconfirmed 14 days after check-out', async () => {
    const issues = (await admin.get('/api/admin/overview')).body.issues;
    expect(issues.some((i: any) => i.kind === 'commission_check_hotel' && i.entityId === id)).toBe(true);
  });

  it('becomes ready to invoice once the hotel is paid in full, then invoices and posts revenue', async () => {
    expect((await ops.post(`/api/admin/commissions/${id}/hotel-payment`, { status: 'paid_in_full' })).status).toBe(400); // date needed
    await ops.post(`/api/admin/commissions/${id}/hotel-payment`, { status: 'paid_in_full', paidInFullAt: past(30) });
    expect((await get(id)).commission.status).toBe('ready_to_invoice');
    expect((await admin.get('/api/admin/overview')).body.issues.some((i: any) => i.kind === 'commission_ready' && i.entityId === id)).toBe(true);
    expect((await ops.post(`/api/admin/commissions/${id}/invoice`, { sentTo: 'accounts@hotel.test' })).status).toBe(403); // finance/admin only
    const inv = await finance.post(`/api/admin/commissions/${id}/invoice`, { sentTo: 'accounts@hotel.test', sentAt: past(35) });
    expect(inv.status).toBe(200);
    expect(inv.body.invoiceNumber).toMatch(/^CI-/);
    expect(inv.body.emailed).toBe(false);
    const d = await get(id);
    expect(d.commission.invoice_due_at).toBe(futureDate(-5)); // 30-day terms from 35 days ago
    expect(d.ledger.map((l: any) => [l.account, l.amount_minor])).toEqual([['commission_receivable', 100_000], ['net_revenue', -100_000]]);
    expect((await finance.post(`/api/admin/commissions/${id}/invoice`, { sentTo: 'x@hotel.test' })).status).toBe(409);
    expect((await ops.post(`/api/admin/commissions/${id}/revenue`, { roomRevenueMinor: 5, note: 'try' })).status).toBe(409);
  });

  it('shows as overdue past the due date and counts in the overdue totals', async () => {
    const d = await get(id);
    expect(d.commission.status).toBe('overdue');
    const list = (await ops.get('/api/admin/commissions')).body;
    const eur = list.summary.byCurrency.find((s: any) => s.currency === 'EUR');
    expect(eur.overdueMinor).toBe(100_000);
    expect(eur.overdueCount).toBe(1);
    expect((await admin.get('/api/admin/overview')).body.issues.some((i: any) => i.kind === 'commission_overdue' && i.entityId === id)).toBe(true);
  });

  it('records reminders and part payments, refuses overpayment, and settles to received', async () => {
    expect((await finance.post(`/api/admin/commissions/${id}/reminder`, { note: 'Called accounts' })).status).toBe(200);
    expect((await finance.post(`/api/admin/commissions/${id}/payments`, { amountMinor: 100_001, receivedAt: past(1), reference: 'BANK-1' })).status).toBe(400);
    await finance.post(`/api/admin/commissions/${id}/payments`, { amountMinor: 40_000, receivedAt: past(2), reference: 'BANK-1' });
    expect((await get(id)).commission.status).toBe('overdue'); // still past due with a balance
    await finance.post(`/api/admin/commissions/${id}/payments`, { amountMinor: 60_000, receivedAt: past(1), reference: 'BANK-2' });
    const d = await get(id);
    expect(d.commission.status).toBe('received');
    expect(d.commission.reminder_count).toBe(1);
    const recv = await env.db.one<{ s: number }>(`SELECT SUM(amount_minor)::bigint AS s FROM ledger_entries WHERE commission_id = $1 AND account = 'commission_receivable'`, [id]);
    expect(recv!.s).toBe(0);
    expect((await finance.post(`/api/admin/commissions/${id}/reminder`, {})).status).toBe(409);
  });

  it('renders a printable invoice that warns while company details are missing', async () => {
    const doc = await ops.get(`/api/admin/commissions/${id}/invoice-document`);
    expect(String(doc.body)).toContain('Not a valid tax invoice yet');
    expect(String(doc.body)).toContain('€1,000.00');
  });
});

describe('closing, intake and access', () => {
  it('cancels before invoicing and writes off after, reversing unpaid revenue', async () => {
    const a = (await create({ guestOrGroup: 'Cancelled group' })).body.id;
    expect((await finance.post(`/api/admin/commissions/${a}/close`, { state: 'written_off', reason: 'Not invoiced yet' })).status).toBe(409);
    expect((await finance.post(`/api/admin/commissions/${a}/close`, { state: 'cancelled', reason: 'Group cancelled with the hotel' })).status).toBe(200);
    expect((await get(a)).commission.status).toBe('cancelled');

    const b = (await create({ guestOrGroup: 'Unpaid group', roomRevenueMinor: 50_000 })).body.id;
    await ops.post(`/api/admin/commissions/${b}/hotel-payment`, { status: 'paid_in_full', paidInFullAt: past(20) });
    await finance.post(`/api/admin/commissions/${b}/invoice`, { sentTo: 'accounts@hotel.test' });
    expect((await finance.post(`/api/admin/commissions/${b}/close`, { state: 'cancelled', reason: 'Already invoiced' })).status).toBe(409);
    expect((await finance.post(`/api/admin/commissions/${b}/close`, { state: 'written_off', reason: 'Hotel insolvent' })).status).toBe(200);
    const sums = await env.db.query<any>(`SELECT account, SUM(amount_minor)::bigint AS s FROM ledger_entries WHERE commission_id = $1 GROUP BY account ORDER BY account`, [b]);
    expect(sums).toEqual([{ account: 'commission_receivable', s: 0 }, { account: 'net_revenue', s: 0 }]);
  });

  it('accepts commission bookings from a Claude chat via the intake token', async () => {
    const res = await fetch(`${env.base}/api/intake/commissions`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ hotelName: 'Chat Hotel', guestOrGroup: 'Chat group', checkIn: futureDate(60), checkOut: futureDate(63), currency: 'SGD', roomRevenueMinor: 900_000 }),
    });
    const body = await res.json();
    expect(res.status).toBe(201);
    expect(body.commissionDueMinor).toBe(90_000);
    const row = (await env.db.one<any>('SELECT source FROM commissions WHERE id = $1', [body.id]))!;
    expect(row.source).toBe('chat');
    expect((await get(body.id)).commission.status).toBe('upcoming_stay');
    const bad = await fetch(`${env.base}/api/intake/commissions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer nope' }, body: '{}' });
    expect(bad.status).toBe(401);
  });

  it('keeps currencies separate in the totals', async () => {
    const s = (await ops.get('/api/admin/commissions')).body.summary.byCurrency;
    expect(s.find((x: any) => x.currency === 'SGD').expectedMinor).toBe(90_000);
  });

  it('is staff-only', async () => {
    expect((await agent.get('/api/admin/commissions')).status).toBe(403);
  });
});
