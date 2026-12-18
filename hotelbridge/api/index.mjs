// Vercel serverless entry: every /api/* request is handled by the compiled Express app.
// Build first with `npm run build` (vercel.json sets this); the web app is served from dist/web.
import { getApp } from '../dist/server/src/serverless.js';

export default function handler(req, res) {
  return getApp()(req, res);
}
