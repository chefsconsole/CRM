import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_USERS, futureDate, login, startTestApp, type TestEnv, type Client } from './helpers.js';
import { parseCsv, toCsv } from '../src/lib/csv.js';

let env: TestEnv;
let ops: Client;
beforeAll(async () => { env = await startTestApp(); ops = await login(env, DEMO_USERS.ops); });
afterAll(async () => { await env.close(); });

const raw = async (path: string) => {
  const r = await fetch(env.base + path, { headers: { cookie: ops.cookie } });
  return { status: r.status, type: r.headers.get('content-type'), text: await r.text() };
};

describe('CSV', () => {
  it('round-trips quotes, commas and newlines, and neutralises formulas', () => {
    const csv = toCsv(['a', 'b'], [['He said "hi", ok', 'line1\nline2'], ['=HYPERLINK("x")', '+1']]);
    const rows = parseCsv(csv);
    expect(rows[1]).toEqual(['He said "hi", ok', 'line1\nline2']);
    expect(rows[2]).toEqual([`'=HYPERLINK("x")`, "'+1"]);
  });
});

describe('exports', () => {
  it('exports a tracker and a campaign, with hotel replies made safe for spreadsheets', async () => {
    await ops.post('/api/admin/outreach/campaigns', { code: 'JP27', name: 'Japan 2027', kind: 'contract_request', tracker: 'japan' });
    const c = await env.db.one<{ id: string }>(`SELECT id FROM outreach_campaigns WHERE code = 'JP27'`);
    await ops.post(`/api/admin/outreach/campaigns/${c!.id}/requests`, { hotels: [{ name: 'Kyoto, Test Ryokan', city: 'Kyoto', contact: { email: 'k@ryokan.test' } }] });
    await env.db.query(`UPDATE outreach_requests SET last_reply_snippet = '=cmd|calc' WHERE campaign_id = $1`, [c!.id]);
    const japan = await raw('/api/admin/outreach/export.csv?tracker=japan');
    expect(japan.status).toBe(200);
    expect(japan.type).toMatch(/text\/csv/);
    const rows = parseCsv(japan.text.replace(/^\uFEFF/, ''));
    expect(rows[1][0]).toBe('JP27');
    expect(rows[1][4]).toBe('Kyoto, Test Ryokan');
    expect(rows[1][17]).toBe("'=cmd|calc");
    expect(parseCsv((await raw('/api/admin/outreach/export.csv')).text.replace(/^\uFEFF/, ''))).toHaveLength(1); // main tracker: header only
  });

  it('imports commissions all-or-nothing, previews, skips duplicates, and exports them', async () => {
    const header = 'hotel,guest_or_group,check_in,check_out,currency,room_revenue,commission_rate,hotel_paid_in_full_at\n';
    const bad = await ops.post('/api/admin/commissions/import', { dryRun: false, csv: `${header}Hotel A,Group A,${futureDate(-20)},${futureDate(-17)},EUR,10000.00,,\nHotel B,Group B,${futureDate(-20)},${futureDate(-21)},EUR,5000,,` });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details[0]).toMatch(/Row 3/);
    const csv = `${header}Hotel A,Group A,${futureDate(-20)},${futureDate(-17)},EUR,10000.00,,${futureDate(-5)}\nHotel B,Group B,${futureDate(10)},${futureDate(12)},SGD,5000.5,8,`;
    const dry = await ops.post('/api/admin/commissions/import', { dryRun: true, csv });
    expect(dry.body.rows.map((r: any) => [r.commission.replace(/\s/g, ' '), r.action])).toEqual([['€1,000.00', 'create'], ['SGD 400.04', 'create']]);
    expect((await env.db.one<{ n: number }>('SELECT count(*)::int AS n FROM commissions'))!.n).toBe(0);
    expect((await ops.post('/api/admin/commissions/import', { dryRun: false, csv })).body.created).toBe(2);
    expect((await ops.post('/api/admin/commissions/import', { dryRun: false, csv })).body.created).toBe(0);
    const out = parseCsv((await raw('/api/admin/commissions/export.csv')).text.replace(/^\uFEFF/, ''));
    const a = out.find((r) => r[1] === 'Hotel A')!;
    expect(a[11]).toBe('1000.00');
    expect(a[19]).toBe('Ready to invoice');
  });
});
