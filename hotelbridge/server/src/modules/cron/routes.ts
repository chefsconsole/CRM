import { Router, type Request } from 'express';
import { timingSafeEqual } from 'node:crypto';
import type { AppContext } from '../../context.js';
import { h } from '../../lib/http.js';
import { AppError, unauthorized } from '../../lib/errors.js';
import { reconcileAll } from '../bookings/service.js';
import { chaseSweep } from '../outreach/service.js';

/**
 * Background jobs as HTTP endpoints, for hosts without long-running processes (e.g. Vercel Cron, which calls
 * GET with "Authorization: Bearer <CRON_SECRET>"). On a normal Node host the same jobs run on timers instead.
 */
const JOBS: Record<string, (ctx: AppContext) => Promise<unknown>> = {
  reconcile: async (ctx) => ({ checked: await reconcileAll(ctx) }),
  chase: (ctx) => chaseSweep(ctx),
};

export function cronRoutes(ctx: AppContext) {
  const r = Router();
  const run = h(async (req: Request, res) => {
    const secret = ctx.config.cronSecret;
    if (!secret) throw new AppError(503, 'CRON_NOT_CONFIGURED', 'Set CRON_SECRET to enable job endpoints.');
    const got = Buffer.from((req.get('authorization') ?? '').replace(/^Bearer\s+/i, '')), want = Buffer.from(secret);
    if (got.length !== want.length || !timingSafeEqual(got, want)) throw unauthorized('Invalid cron secret.');
    const job = JOBS[req.params.job];
    if (!job) throw new AppError(404, 'NOT_FOUND', 'Unknown job.');
    res.json({ job: req.params.job, result: await job(ctx) });
  });
  r.get('/:job', run);
  r.post('/:job', run);
  return r;
}
