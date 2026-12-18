import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { book, Client, DEMO_PASSWORD, DEMO_USERS, findOffer, futureDate, login, startTestApp, type TestEnv } from './helpers.js';

let env: TestEnv;
beforeAll(async () => { env = await startTestApp(); });
afterAll(async () => { await env.close(); });

describe('transactional email', () => {
  it('emails the agent once per booking status change, to the development outbox only', async () => {
    const agent = await login(env, DEMO_USERS.agent);
    const { offer } = await findOffer(agent, { city: 'Amsterdam', slug: 'kade-house-amsterdam', checkIn: futureDate(30), checkOut: futureDate(32), rooms: [{ adults: 2 }] });
    const r = await book(agent, offer);
    expect(r.body.booking.status).toBe('confirmed');
    const n = await env.db.query<any>(`SELECT * FROM notifications WHERE entity_id = $1`, [r.body.booking.id]);
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ kind: 'booking_confirmed', to_email: DEMO_USERS.agent, status: 'sent', provider: 'dev_outbox' });
    await agent.post(`/api/agent/bookings/${r.body.booking.id}/cancel`, { acceptedPenaltyMinor: 0, reason: 'Plans changed' });
    const kinds = (await env.db.query<any>(`SELECT kind FROM notifications WHERE entity_id = $1 ORDER BY id`, [r.body.booking.id])).map((x) => x.kind);
    expect(kinds).toEqual(['booking_confirmed', 'booking_cancelled']);
  });

  it('acknowledges group requests by email', async () => {
    const agent = await login(env, DEMO_USERS.agent);
    const g = await agent.post('/api/agent/groups', {
      title: 'Email test group', groupType: 'leisure', legs: [{ city: 'Barcelona', checkIn: futureDate(80), checkOut: futureDate(83) }],
      totalPassengers: 10, rooming: { double: 5 }, quoteNeededBy: futureDate(10),
    });
    const n = await env.db.one<any>(`SELECT kind, status FROM notifications WHERE entity_id = $1`, [g.body.id]);
    expect(n).toMatchObject({ kind: 'group_received', status: 'sent' });
  });
});

describe('password reset', () => {
  const lastOutbox = () => env.db.one<any>(`SELECT * FROM dev_outbox ORDER BY id DESC LIMIT 1`);

  it('answers the same whether or not the account exists, and never logs the link', async () => {
    const c = new Client(env.base);
    const before = (await env.db.one<{ n: number }>('SELECT count(*)::int AS n FROM dev_outbox'))!.n;
    const a = await c.post('/api/auth/forgot', { email: 'nobody@nowhere.test' });
    const b = await c.post('/api/auth/forgot', { email: DEMO_USERS.creditAgent });
    expect(a.body).toEqual(b.body);
    expect((await env.db.one<{ n: number }>('SELECT count(*)::int AS n FROM dev_outbox'))!.n).toBe(before + 1);
    const logged = await env.db.one<any>(`SELECT body FROM notifications WHERE kind = 'password_reset' ORDER BY id DESC LIMIT 1`);
    expect(logged.body).toContain('[reset link withheld]');
    expect(logged.body).not.toContain('token=');
  });

  it('resets once, signs out existing sessions, and rejects reuse', async () => {
    const existing = await login(env, DEMO_USERS.creditAgent);
    await new Client(env.base).post('/api/auth/forgot', { email: DEMO_USERS.creditAgent });
    const token = /token=([A-Za-z0-9_-]+)/.exec((await lastOutbox()).body)![1];
    const c = new Client(env.base);
    expect((await c.post('/api/auth/reset', { token, password: 'short' })).status).toBe(400);
    expect((await c.post('/api/auth/reset', { token, password: 'a-new-passw0rd-2027' })).status).toBe(200);
    expect((await c.post('/api/auth/reset', { token, password: 'another-passw0rd-1' })).body.error.code).toBe('RESET_INVALID');
    expect((await existing.get('/api/agent/overview')).status).toBe(401);
    await expect(new Client(env.base).login(DEMO_USERS.creditAgent, DEMO_PASSWORD)).rejects.toThrow();
    expect((await new Client(env.base).login(DEMO_USERS.creditAgent, 'a-new-passw0rd-2027')).csrf).toBeTruthy();
  });

  it('expires links', async () => {
    await new Client(env.base).post('/api/auth/forgot', { email: DEMO_USERS.agent });
    const token = /token=([A-Za-z0-9_-]+)/.exec((await lastOutbox()).body)![1];
    await env.db.query(`UPDATE password_resets SET expires_at = now() - interval '1 minute' WHERE used_at IS NULL`);
    expect((await new Client(env.base).post('/api/auth/reset', { token, password: 'a-new-passw0rd-2027' })).body.error.code).toBe('RESET_INVALID');
  });
});
