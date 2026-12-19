# Deploying HotelBridge (prepared — not deployed)

Nothing has been deployed. This is what's ready and what the owner must supply.

## Decision: one container on Render + Supabase + Resend (recommended)

HotelBridge runs background work every minute (supplier reconciliation) and every 15 minutes (hotel chasers), and
receives email webhooks and Claude-connector calls around the clock. A single always-on container does all of that
natively, with no cron wiring, cold starts or function bundling. Render's `render.yaml` runs database migrations
before each deploy. Supabase stays the database (`DATABASE_SSL=require`) and Resend the email provider. Vercel
(Option A below) remains a working alternative, but frequent cron jobs need a paid Vercel plan.

## Option A — Vercel + Supabase + Resend (alternative)

| Piece | Prepared | Owner supplies |
|---|---|---|
| Web app | `vercel.json`: builds with `npm run build`, serves `dist/web`, SPA fallback | Vercel project (root directory `hotelbridge`), domain `app.hotelbridge.co` |
| API | `api/index.mjs` → compiled Express app (`dist/server/src/serverless.js`), verified locally against PostgreSQL in production mode | — |
| Background jobs | `JOBS_MODE=external` + Vercel Cron: `/api/cron/reconcile` every 5 min, `/api/cron/chase` hourly | `CRON_SECRET` (Vercel sends it automatically as a Bearer token) |
| Database | `DATABASE_SSL=require` for Supabase; `npm run migrate:prod` as a deploy step | Supabase project; use the **pooled** connection string as `DATABASE_URL`; set `DATABASE_POOL_MAX=1`–`3` on serverless |
| Email | Resend adapter, off until both switches are on | See docs/OUTREACH.md checklist |

Vercel specifics to confirm on first deploy (not testable here): function bundling of `dist/server/**`, and cron plan limits.

## Option B — one container (Render — recommended; also Fly.io, Railway, any Docker host)

`Dockerfile` (API + web + timers in one process) and `render.yaml` (runs migrations before each deploy).
Simpler operationally: no cron wiring, timers run in-process. **Verified:** the image builds (≈410 MB), the
pre-deploy migration runs, and the container starts in production mode against PostgreSQL, serves the web app and
API, passes `/api/health`, and runs as the unprivileged `node` user.

## Environment variables

| Variable | Required | Notes |
|---|---|---|
| `APP_ENV` | yes | `production` |
| `DATABASE_URL` | yes | Supabase pooled connection string (secret) |
| `DATABASE_SSL` | Supabase: yes | `require` (or `no-verify` only if the chain can't be verified) |
| `PUBLIC_APP_URL` | yes | `https://app.hotelbridge.co` — used in email links |
| `INTAKE_API_TOKEN` | for chat intake / MCP | long random string (secret) |
| `CRON_SECRET` | Vercel only | long random string (secret) |
| `JOBS_MODE` | Vercel only | `external` |
| `NOTIFICATIONS_FROM` | for emails | e.g. `no-reply@hotelbridge.co` (verified domain) |
| `EMAIL_PROVIDER`, `RESEND_API_KEY`, `OUTREACH_LIVE_SEND` | for real email | keep `disabled` until the go-ahead |
| `RESEND_WEBHOOK_SECRET`, `INBOUND_EMAIL_WEBHOOK_SECRET` | for delivery / reply tracking | secrets |
| `COMPANY_*` | for commission invoices | legal name, address, tax ID, bank details, billing email |

## First deploy, in order

1. Create Supabase project → set `DATABASE_URL`, `DATABASE_SSL=require`.
2. `npm run build && npm run migrate:prod` (or the platform's pre-deploy step).
3. `ADMIN_EMAIL=… ADMIN_NAME=… ADMIN_PASSWORD=… npm run create-admin:prod` — first administrator.
4. Deploy; check `GET /api/health` returns `{"ok":true,"environment":"production","database":"pg"}`.
5. Leave `EMAIL_PROVIDER=disabled` until the mailbox checklist in docs/OUTREACH.md is complete and approved.

## Claude connector (MCP)

Endpoint: `POST https://app.hotelbridge.co/api/mcp` with `Authorization: Bearer <INTAKE_API_TOKEN>`.
For clients that can't send headers, the token can be the last path segment: `/api/mcp/<token>` — treat that URL as a
secret. Claude Code: `claude mcp add --transport http hotelbridge https://app.hotelbridge.co/api/mcp --header "Authorization: Bearer <token>"`.
Tools: `add_enquiry`, `add_commission_booking`, `list_campaigns`, `campaign_status`, `get_request`,
`record_hotel_reply`, `commission_summary`. Creating requests never sends email unless the mailer is live and
`send: true` is passed.
