# Outreach — hotel requests sent by HotelBridge

Tracks HotelBridge's **own** requests to hotels (no agency involved):

- **Group RFQs** (`RFQ-XXXXXX`): draft → sent → replied → offer received / declined / no response → closed
- **Contract requests** (`CRQ-XXXXXX`): draft → requested → rates received ⇄ negotiating → signed / declined / lost

Requests are grouped into **campaigns** (e.g. `EU27` Europe 2027 groups, `VIE27` Vienna 2027, `SG27` Singapore 2027
contracts). Campaigns marked `tracker: japan` appear only in the separate **Japan tracker** (`/admin/outreach/japan`).

Every request has its own code, recipient, sending mailbox, RFC 5322 thread id (Message-ID), send time,
delivery status, follow-up count, next-chase date, reply time and history. Hotels and their contacts live in one
**hotel directory**; a hotel is never duplicated within a campaign.

## How an enquiry gets in

| Route | Use |
|---|---|
| **Intake API** (`POST /api/intake/enquiries`) | A Claude chat (or any tool) adds an enquiry automatically. |
| Console → Outreach → *Add hotels* | Paste hotels, one per line. |
| Console → Outreach → *Import sent requests* | Requests already sent from a mailbox (CSV, preview first, all-or-nothing). |
| *Record sent elsewhere* on a request | A single email sent by hand. |

### Intake API

```
POST /api/intake/enquiries
Authorization: Bearer <INTAKE_API_TOKEN>
Content-Type: application/json

{
  "campaign": { "code": "SG27", "name": "Singapore 2027 contracts", "kind": "contract_request",
                "tracker": "main", "region": "Singapore",
                "requirement": { "seasonFrom": "2027-01-01", "seasonTo": "2027-12-31" } },
  "hotels": [
    { "name": "Hotel name", "city": "Singapore", "countryCode": "SG",
      "contact": { "name": "Sales Manager", "email": "sales@hotel.example", "source": "official website" } }
  ],
  "send": false,
  "notes": "optional"
}
```

Response: the campaign code, one `reference` per hotel (`created: false` if the hotel was already in the campaign),
and — with `"send": true` — per-request send results plus the email provider's status. `name` and `kind` are needed
only when the campaign does not exist yet. Requirement for group RFQs: `{ "legs": [{ "city", "checkIn", "checkOut" }],
"passengers", "rooming": { "single", "double", "twin", "triple" }, "mealPlan", "notes" }` or `{ "text": "…" }`.
Every call is stored in `intake_log`. Japan enquiries: create their campaigns with `"tracker": "japan"`.

A Claude chat can call this through any HTTP-capable connector, or a small MCP server wrapping this one endpoint.

### Import CSV

Required: `campaign_code, hotel, city, contact_email, sent_at, mailbox`.
Optional: `country_code, contact_name, subject, thread_id` (the sent email's Message-ID — replies then match
automatically), `status` (default sent/requested), `follow_up_count`, `notes`. Quoted fields may contain commas.

## Sending, replies and chasing

- **Send**: one email per request, exactly once (claim + provider idempotency key). The subject always carries the
  code. Nothing is marked sent unless the provider accepted it. A campaign needs a business-domain mailbox and a
  signature before anything can send.
- **Replies** are matched by thread headers (In-Reply-To/References), then by the code in the subject, then — only if
  unambiguous — by sender address. Unmatched mail goes to *Unmatched replies* for a person to assign. A reply stops
  chasing; group RFQs move to *Replied*, contract requests stay where a person put them.
- **Chasing**: `next_chase_at` = sent + `chase_after_days` (default 5), up to `max_follow_ups` (default 2), in the
  same thread. Follow-ups are manual unless a campaign turns on `auto_follow_up` **and** a mailbox is connected.
  Due chases, bounces and unmatched replies appear on the console's *Needs attention* list.

## Email providers (`EMAIL_PROVIDER`)

| Value | Behaviour |
|---|---|
| `dev_outbox` (default outside production) | Stored in the `dev_outbox` table. **Never leaves the server.** Refused in production. |
| `disabled` (default in production) | Sending refused with a clear message; record sends manually or import them. |
| `resend` | Real email via Resend — only when `RESEND_API_KEY` is set **and** `OUTREACH_LIVE_SEND=true`. |

## Go-live checklist (needs the owner)

1. **Domain & mailbox** — e.g. `contracting@hotelbridge.co` / `groups@hotelbridge.co`; never a personal account.
2. **Resend** — account, domain `hotelbridge.co` verified (SPF, DKIM, DMARC records in DNS), API key → `RESEND_API_KEY`.
3. **Delivery webhook** — Resend webhook to `https://app.hotelbridge.co/api/webhooks/email/resend` (events: delivered,
   bounced, complained); its signing secret → `RESEND_WEBHOOK_SECRET`.
4. **Inbound replies** — replies must reach the CRM: either an inbound route (e.g. Resend inbound / an MX forwarder)
   posting `{from,to,subject,text,messageId,inReplyTo,references}` to `/api/webhooks/email/inbound-email` with header
   `x-webhook-secret: <INBOUND_EMAIL_WEBHOOK_SECRET>`, or record replies by hand (*Record reply*).
5. **Intake token** — a long random `INTAKE_API_TOKEN` for the Claude-chat connector.
6. **Database** — Supabase Postgres connection string → `DATABASE_URL`; `npm run migrate`; `npm run create-admin`.
7. **Hosting** — the app is a long-running Node server (API + web + 1-minute and 15-minute background jobs). On
   Vercel this needs adapting (serverless functions + Vercel Cron for reconciliation and chasing); a Node host
   (Render, Fly.io, Railway) runs it as is. `app.hotelbridge.co` DNS points at whichever is chosen.
8. **Last switch** — `EMAIL_PROVIDER=resend` and `OUTREACH_LIVE_SEND=true` only after a test send to an internal address.
