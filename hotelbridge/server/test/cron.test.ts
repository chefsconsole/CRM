import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestApp, type TestEnv } from './helpers.js';

let env: TestEnv, off: TestEnv;
// Sequential: on a shared PostgreSQL test database each start resets the schema.
beforeAll(async () => { off = await startTestApp(); env = await startTestApp({ CRON_SECRET: 'cron-secret-for-tests' }); });
afterAll(async () => { await env?.close(); await off?.close(); });
const call = (e: TestEnv, path: string, auth?: string) => fetch(e.base + path, { headers: auth ? { authorization: `Bearer ${auth}` } : {} }).then(async (r) => ({ status: r.status, body: await r.json() }));

describe('cron endpoints (serverless hosts)', () => {
  it('are disabled without CRON_SECRET', async () => { expect((await call(off, '/api/cron/reconcile', 'x')).status).toBe(503); });
  it('require the secret', async () => { expect((await call(env, '/api/cron/reconcile', 'wrong')).status).toBe(401); });
  it('run the jobs', async () => {
    expect((await call(env, '/api/cron/reconcile', 'cron-secret-for-tests')).body).toEqual({ job: 'reconcile', result: { checked: 0 } });
    expect((await call(env, '/api/cron/chase', 'cron-secret-for-tests')).body.job).toBe('chase');
    expect((await call(env, '/api/cron/nope', 'cron-secret-for-tests')).status).toBe(404);
  });
});
