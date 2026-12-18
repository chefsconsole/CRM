import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, DEMO_USERS, login, startTestApp, type TestEnv } from './helpers.js';
import { createMailer, ResendMailer } from '../src/modules/outreach/mailer.js';
import { loadConfig } from '../src/config.js';

let env: TestEnv;
let ops: Client, agent: Client;
const TOKEN = 'test-intake-token-0123456789';
const INBOUND = 'inbound-secret-abc';
const RESEND_SECRET = 'whsec_' + Buffer.from('resend-signing-key').toString('base64');

beforeAll(async () => {
  env = await startTestApp({ INTAKE_API_TOKEN: TOKEN, INBOUND_EMAIL_WEBHOOK_SECRET: INBOUND, RESEND_WEBHOOK_SECRET: RESEND_SECRET });
  [ops, agent] = await Promise.all([login(env, DEMO_USERS.ops), login(env, DEMO_USERS.agent)]);
});
afterAll(async () => { await env.close(); });

const intake = (body: unknown, token = TOKEN) => fetch(`${env.base}/api/intake/enquiries`, {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, body: await r.json() }));

const inbound = (mail: unknown, secret = INBOUND) => fetch(`${env.base}/api/webhooks/email/inbound-email`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-secret': secret }, body: JSON.stringify(mail),
}).then(async (r) => ({ status: r.status, body: await r.json() }));

const SG_HOTELS = [
  { name: 'Test Harbour Hotel', city: 'Singapore', countryCode: 'SG', contact: { name: 'Mei Tan', email: 'sales@harbour.test', source: 'official site' } },
  { name: 'Test Garden Hotel', city: 'Singapore', countryCode: 'SG', contact: { email: 'groups@garden.test' } },
];

async function campaignId(code: string) {
  return (await env.db.one<{ id: string }>('SELECT id FROM outreach_campaigns WHERE code = $1', [code]))!.id;
}
async function requestByRef(ref: string) {
  return (await env.db.one<any>('SELECT * FROM outreach_requests WHERE reference = $1', [ref]))!;
}

describe('intake from a Claude chat', () => {
  it('requires the intake token', async () => {
    expect((await intake({}, 'wrong-token')).status).toBe(401);
  });

  it('creates the campaign and one coded request per hotel, without duplicates on resubmission', async () => {
    const payload = {
      campaign: { code: 'SG27', name: 'Singapore 2027 contracts', kind: 'contract_request', region: 'Singapore', requirement: { seasonFrom: '2027-01-01', seasonTo: '2027-12-31' } },
      hotels: SG_HOTELS,
    };
    const r = await intake(payload);
    expect(r.status).toBe(201);
    expect(r.body.campaignCreated).toBe(true);
    expect(r.body.requests).toHaveLength(2);
    for (const q of r.body.requests) expect(q.reference).toMatch(/^CRQ-[23456789A-Z]{6}$/);
    const again = await intake(payload);
    expect(again.body.requests.every((q: any) => q.created === false)).toBe(true);
    expect((await env.db.one<{ n: number }>(`SELECT count(*)::int AS n FROM outreach_requests`))!.n).toBe(2);
    const log = await env.db.query('SELECT ok FROM intake_log');
    expect(log.length).toBe(2);
    const req = await requestByRef(r.body.requests[0].reference);
    expect(req.status).toBe('draft');
    expect(req.source).toBe('chat');
    expect(req.body).toContain('2027-01-01 to 2027-12-31');
    expect(req.body).toContain(r.body.requests[0].reference);
  });

  it('refuses an unknown campaign without name and kind', async () => {
    const r = await intake({ campaign: { code: 'NOPE27' }, hotels: SG_HOTELS });
    expect(r.status).toBe(400);
    expect((await env.db.one<{ ok: boolean }>('SELECT ok FROM intake_log ORDER BY id DESC LIMIT 1'))!.ok).toBe(false);
  });
});

describe('sending', () => {
  it('will not send without a mailbox and signature', async () => {
    const req = await requestByRef((await env.db.one<{ reference: string }>(`SELECT reference FROM outreach_requests ORDER BY reference LIMIT 1`))!.reference);
    const r = await ops.post(`/api/admin/outreach/requests/${req.id}/send`);
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(/mailbox/);
    expect(r.body.error.message).toMatch(/signature/);
  });

  it('sends once to the development outbox with a thread id, chase date and code in the subject', async () => {
    const id = await campaignId('SG27');
    const c = (await ops.get(`/api/admin/outreach/campaigns/${id}`)).body.campaign;
    await ops.req('PUT', `/api/admin/outreach/campaigns/${id}`, {
      code: c.code, name: c.name, kind: c.kind, tracker: c.tracker, region: c.region, requirement: c.requirement,
      mailbox: 'contracting@hotelbridge.test', signature: 'Test Sender\nHotelBridge Global', chaseAfterDays: 5, maxFollowUps: 1,
    });
    const { reference, id: reqId } = (await env.db.one<any>(`SELECT reference, id FROM outreach_requests WHERE campaign_id = $1 ORDER BY reference LIMIT 1`, [id]))!;
    const [a, b] = await Promise.all([ops.post(`/api/admin/outreach/requests/${reqId}/send`), ops.post(`/api/admin/outreach/requests/${reqId}/send`)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const sent = await requestByRef(reference);
    expect(sent.status).toBe('requested');
    expect(sent.provider).toBe('dev_outbox');
    expect(sent.thread_id).toMatch(new RegExp(`^<${reference}\\..+@hotelbridge\\.co>$`));
    expect(sent.subject).toContain(`[${reference}]`);
    expect(new Date(sent.next_chase_at).getTime() - new Date(sent.sent_at).getTime()).toBeCloseTo(5 * 86_400_000, -4);
    const outbox = await env.db.query<any>('SELECT * FROM dev_outbox');
    expect(outbox).toHaveLength(1);
    expect(outbox[0].headers['Message-ID']).toBe(sent.thread_id);
    expect((await ops.post(`/api/admin/outreach/requests/${reqId}/send`)).status).toBe(409);
  });

  it('chases in the same thread and stops at the follow-up limit', async () => {
    const { id, thread_id } = (await env.db.one<any>(`SELECT id, thread_id FROM outreach_requests WHERE status = 'requested' LIMIT 1`))!;
    const f = await ops.post(`/api/admin/outreach/requests/${id}/follow-up`);
    expect(f.status).toBe(200);
    const last = (await env.db.one<any>('SELECT headers, subject FROM dev_outbox ORDER BY id DESC LIMIT 1'))!;
    expect(last.headers['In-Reply-To']).toBe(thread_id);
    expect(last.subject).toMatch(/^Re: /);
    const after = (await env.db.one<any>('SELECT follow_up_count, next_chase_at FROM outreach_requests WHERE id = $1', [id]))!;
    expect(after.follow_up_count).toBe(1);
    expect(after.next_chase_at).toBeNull(); // limit (1) reached
    expect((await ops.post(`/api/admin/outreach/requests/${id}/follow-up`)).status).toBe(409);
  });

  it('real email requires both a Resend key and the live-send switch', () => {
    const db = env.db;
    const status = (e: Record<string, string>) => createMailer(loadConfig({ APP_ENV: 'test', ...e } as any), db).status();
    expect(status({ EMAIL_PROVIDER: 'resend' }).configured).toBe(false);
    expect(status({ EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_x' }).configured).toBe(false);
    expect(status({ EMAIL_PROVIDER: 'resend', OUTREACH_LIVE_SEND: 'true' }).configured).toBe(false);
    expect(status({ EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_x', OUTREACH_LIVE_SEND: 'true' }).live).toBe(true);
    expect(createMailer(loadConfig({ APP_ENV: 'production', DATABASE_URL: 'postgres://x' } as any), db).status().configured).toBe(false);
    expect(createMailer(loadConfig({ APP_ENV: 'production', DATABASE_URL: 'postgres://x', EMAIL_PROVIDER: 'dev_outbox' } as any), db).status().configured).toBe(false);
  });

  it('Resend adapter sends thread headers and an idempotency key (no network: fake fetch)', async () => {
    let captured: any;
    const fake = (async (_url: string, init: any) => { captured = init; return new Response(JSON.stringify({ id: 'em_1' }), { status: 200 }); }) as any;
    const m = new ResendMailer('re_test', fake);
    const out = await m.send({ from: 'a@hb.test', to: ['b@h.test'], subject: 'S', text: 'T', messageId: '<RFQ-X.1@hotelbridge.co>', inReplyTo: '<t@x>', references: ['<t@x>'], idempotencyKey: 'RFQ-X-initial' });
    expect(out.providerMessageId).toBe('em_1');
    expect(captured.headers['Idempotency-Key']).toBe('RFQ-X-initial');
    const body = JSON.parse(captured.body);
    expect(body.headers['Message-ID']).toBe('<RFQ-X.1@hotelbridge.co>');
    expect(body.headers['In-Reply-To']).toBe('<t@x>');
  });
});

describe('reply tracking', () => {
  it('rejects a wrong webhook secret', async () => {
    expect((await inbound({ from: 'x@y.test' }, 'nope')).status).toBe(401);
  });

  it('matches a reply by thread header and stops chasing', async () => {
    const r = (await env.db.one<any>(`SELECT * FROM outreach_requests WHERE status = 'requested' LIMIT 1`))!;
    const res = await inbound({ from: 'Mei Tan <sales@harbour.test>', subject: 'Re: whatever', text: 'Please find our 2027 rates attached.', inReplyTo: r.thread_id });
    expect(res.body).toMatchObject({ matched: true, method: 'thread', reference: r.reference });
    const after = (await env.db.one<any>('SELECT replied_at, next_chase_at, last_reply_snippet, status FROM outreach_requests WHERE id = $1', [r.id]))!;
    expect(after.replied_at).not.toBeNull();
    expect(after.next_chase_at).toBeNull();
    expect(after.last_reply_snippet).toContain('2027 rates');
    expect(after.status).toBe('requested'); // contract pipeline moves only on a person's decision
  });

  it('matches by the code in the subject, and keeps unmatched mail for triage', async () => {
    const r = (await env.db.one<any>(`SELECT * FROM outreach_requests WHERE status = 'draft' LIMIT 1`))!;
    const byRef = await inbound({ from: 'someone@else.test', subject: `Question about ${r.reference}`, text: 'Hi' });
    expect(byRef.body).toMatchObject({ matched: true, method: 'reference' });
    const none = await inbound({ from: 'stranger@nowhere.test', subject: 'Hello', text: 'Who are you?' });
    expect(none.body.matched).toBe(false);
    const admin = await login(env, DEMO_USERS.admin);
    const issues = (await admin.get('/api/admin/overview')).body.issues;
    expect(issues.some((i: any) => i.kind === 'inbox_unmatched')).toBe(true);
    expect((await ops.get('/api/admin/outreach/inbox/unmatched')).body).toHaveLength(1);
    const unmatched = (await ops.get('/api/admin/outreach/inbox/unmatched')).body[0];
    const assigned = await ops.post(`/api/admin/outreach/inbox/${unmatched.id}/assign`, { reference: r.reference });
    expect(assigned.body).toMatchObject({ matched: true, reference: r.reference });
  });
});

describe('contract pipeline', () => {
  it('moves requested → rates received → negotiating → signed, refusing invalid moves', async () => {
    const r = (await env.db.one<any>(`SELECT id FROM outreach_requests WHERE status = 'requested' LIMIT 1`))!;
    const move = (status: string, note?: string) => ops.post(`/api/admin/outreach/requests/${r.id}/status`, { status, note });
    expect((await move('signed')).status).toBe(409);
    expect((await move('rates_received')).status).toBe(200);
    expect((await move('negotiating')).status).toBe(200);
    expect((await move('lost')).status).toBe(400); // needs a reason
    expect((await move('signed', 'Signed 2027 contract')).status).toBe(200);
    expect((await move('negotiating')).status).toBe(409);
    const events = await env.db.query('SELECT to_status FROM outreach_events WHERE request_id = $1 ORDER BY id', [r.id]);
    expect(events.map((e: any) => e.to_status)).toEqual(['draft', 'requested', 'requested', 'requested', 'rates_received', 'negotiating', 'signed']);
  });
});

describe('import of requests already sent', () => {
  const header = 'campaign_code,hotel,city,country_code,contact_name,contact_email,sent_at,mailbox,subject,thread_id,status,follow_up_count,notes';
  it('validates everything first and imports nothing on any error', async () => {
    await ops.post('/api/admin/outreach/campaigns', { code: 'EU27', name: 'Europe 2027 groups', kind: 'group_rfq', region: 'Europe' });
    const bad = await ops.post('/api/admin/outreach/import', { dryRun: false, csv: `${header}\nEU27,Hotel A,Vienna,AT,,a@a.test,2026-12-01,me@hb.test,,,,,\nXX99,Hotel B,Paris,FR,,b@b.test,2026-12-01,me@hb.test,,,,,` });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details[0]).toMatch(/Row 3: no campaign/);
    expect((await env.db.one<{ n: number }>(`SELECT count(*)::int AS n FROM outreach_requests r JOIN outreach_campaigns c ON c.id = r.campaign_id WHERE c.code = 'EU27'`))!.n).toBe(0);
  });

  it('previews, then imports as sent with chase dates, and skips rows already present', async () => {
    const csv = `${header}\nEU27,"Hotel Alpha, Ringstrasse",Vienna,AT,Anna,anna@alpha.test,2026-12-01T09:00:00Z,groups@hb.test,Group request,<abc@mail.test>,,0,"Sent from Outlook"\nEU27,Hotel Beta,Prague,CZ,,beta@beta.test,2026-12-02,groups@hb.test,,,replied,1,`;
    const dry = await ops.post('/api/admin/outreach/import', { csv, dryRun: true });
    expect(dry.body.rows.map((r: any) => r.action)).toEqual(['create', 'create']);
    expect((await env.db.one<{ n: number }>(`SELECT count(*)::int AS n FROM outreach_requests WHERE source = 'import'`))!.n).toBe(0);
    const real = await ops.post('/api/admin/outreach/import', { csv, dryRun: false });
    expect(real.body.created).toBe(2);
    const alpha = (await env.db.one<any>(`SELECT r.* FROM outreach_requests r JOIN outreach_hotels h ON h.id = r.outreach_hotel_id WHERE h.name = 'Hotel Alpha, Ringstrasse'`))!;
    expect(alpha.reference).toMatch(/^RFQ-/);
    expect(alpha.status).toBe('sent');
    expect(alpha.thread_id).toBe('<abc@mail.test>');
    expect(alpha.next_chase_at).not.toBeNull();
    const beta = (await env.db.one<any>(`SELECT r.* FROM outreach_requests r JOIN outreach_hotels h ON h.id = r.outreach_hotel_id WHERE h.name = 'Hotel Beta'`))!;
    expect(beta.status).toBe('replied');
    expect(beta.next_chase_at).toBeNull();
    const again = await ops.post('/api/admin/outreach/import', { csv, dryRun: false });
    expect(again.body.created).toBe(0);
    // A reply to the imported thread is matched by its header.
    expect((await inbound({ from: 'anna@alpha.test', subject: 'Re: Group request', text: 'Offer attached', inReplyTo: '<abc@mail.test>' })).body.reference).toBe(alpha.reference);
  });
});

describe('trackers, directory and access', () => {
  it('keeps Japan in its own tracker', async () => {
    await ops.post('/api/admin/outreach/campaigns', { code: 'JP27', name: 'Japan 2027', kind: 'contract_request', tracker: 'japan' });
    const main = (await ops.get('/api/admin/outreach/campaigns')).body.map((c: any) => c.code);
    const japan = (await ops.get('/api/admin/outreach/campaigns?tracker=japan')).body.map((c: any) => c.code);
    expect(main).not.toContain('JP27');
    expect(japan).toEqual(['JP27']);
  });

  it('keeps one directory entry per hotel with its contacts and requests', async () => {
    const hotels = (await ops.get('/api/admin/outreach/hotels?q=Harbour')).body;
    expect(hotels).toHaveLength(1);
    expect(hotels[0].contacts[0]).toMatchObject({ email: 'sales@harbour.test', isPrimary: true });
    expect(hotels[0].requests[0].campaign).toBe('SG27');
  });

  it('is staff-only', async () => {
    expect((await agent.get('/api/admin/outreach/campaigns')).status).toBe(403);
    expect((await new Client(env.base).get('/api/admin/outreach/campaigns')).status).toBe(401);
  });
});

describe('delivery webhook', () => {
  const sign = (id: string, ts: string, body: string) =>
    'v1,' + createHmac('sha256', Buffer.from(RESEND_SECRET.replace('whsec_', ''), 'base64')).update(`${id}.${ts}.${body}`).digest('base64');
  const post = (body: string, headers: Record<string, string>) => fetch(`${env.base}/api/webhooks/email/resend`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body }).then((r) => r.status);

  it('accepts only correctly signed events and marks bounced contacts', async () => {
    const r = (await env.db.one<any>(`SELECT id, provider_message_id, contact_id FROM outreach_requests WHERE provider_message_id IS NOT NULL LIMIT 1`))!;
    const body = JSON.stringify({ type: 'email.bounced', data: { email_id: r.provider_message_id } });
    const ts = String(Math.floor(Date.now() / 1000));
    expect(await post(body, { 'svix-id': 'msg_1', 'svix-timestamp': ts, 'svix-signature': 'v1,forged' })).toBe(401);
    expect(await post(body, { 'svix-id': 'msg_1', 'svix-timestamp': ts, 'svix-signature': sign('msg_1', ts, body) })).toBe(200);
    expect((await env.db.one<any>('SELECT delivery_status FROM outreach_requests WHERE id = $1', [r.id]))!.delivery_status).toBe('bounced');
    expect((await env.db.one<any>('SELECT bounced_at FROM hotel_contacts WHERE id = $1', [r.contact_id]))!.bounced_at).not.toBeNull();
  });
});
