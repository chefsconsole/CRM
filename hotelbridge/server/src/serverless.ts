import type { Express } from 'express';
import { loadConfig } from './config.js';
import { createPgDb } from './db/pool.js';
import { createContext } from './context.js';
import { createApp } from './app.js';

/**
 * Entry for serverless platforms (e.g. Vercel). One app per warm instance; no timers (JOBS_MODE=external —
 * jobs run through /api/cron) and no migrations at cold start (run `npm run migrate:prod` as a deploy step).
 */
let app: Express | null = null;
export function getApp(): Express {
  if (app) return app;
  const config = loadConfig();
  if (!config.databaseUrl) throw new Error('DATABASE_URL is required.');
  const db = createPgDb(config.databaseUrl, config.databaseSsl);
  app = createApp(createContext(config, db));
  return app;
}
