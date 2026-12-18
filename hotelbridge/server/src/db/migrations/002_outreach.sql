-- Outreach: HotelBridge's own requests to hotels (group RFQs and yearly contract requests).
-- Unlike group_enquiries these have no agency: HotelBridge is the requester.

-- Hotel directory: prospects and partners, linked to the catalogue once a hotel is contracted.
CREATE TABLE outreach_hotels (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id     uuid REFERENCES hotels(id),
  name         text NOT NULL,
  city         text NOT NULL,
  country_code char(2),
  website      text,
  brand_group  text,                -- chain or management group, if any
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX outreach_hotels_name_city_uq ON outreach_hotels (lower(name), lower(city));

CREATE TABLE hotel_contacts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outreach_hotel_id uuid NOT NULL REFERENCES outreach_hotels(id) ON DELETE CASCADE,
  name         text,
  role         text,                -- e.g. Sales Manager, Groups, Reservations
  email        text NOT NULL,
  phone        text,
  is_primary   boolean NOT NULL DEFAULT false,
  source       text,                -- where the address came from (official site, reply, business card…)
  verified     boolean NOT NULL DEFAULT false,
  bounced_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX hotel_contacts_email_uq ON hotel_contacts (outreach_hotel_id, lower(email));

CREATE TABLE outreach_campaigns (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code         text NOT NULL UNIQUE,          -- e.g. EU27, VIE27, SG27, JP27
  name         text NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('group_rfq','contract_request')),
  tracker      text NOT NULL DEFAULT 'main' CHECK (tracker IN ('main','japan')),
  region       text,
  status       text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','closed')),
  requirement  jsonb NOT NULL DEFAULT '{}',   -- group dates/rooming, or contract season — shown on the request
  mailbox      text,                          -- sending address, e.g. contracting@hotelbridge.co
  signature    text,                          -- sign-off block; required before any email is sent
  subject_template text,
  body_template    text,
  chase_after_days int NOT NULL DEFAULT 5 CHECK (chase_after_days BETWEEN 1 AND 60),
  max_follow_ups   int NOT NULL DEFAULT 2 CHECK (max_follow_ups BETWEEN 0 AND 6),
  auto_follow_up   boolean NOT NULL DEFAULT false,  -- off by default: chasers need a human unless switched on
  created_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE outreach_requests (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference    text NOT NULL UNIQUE,          -- RFQ-XXXXXX (group) or CRQ-XXXXXX (contract)
  campaign_id  uuid NOT NULL REFERENCES outreach_campaigns(id),
  outreach_hotel_id uuid NOT NULL REFERENCES outreach_hotels(id),
  contact_id   uuid REFERENCES hotel_contacts(id),
  group_enquiry_id uuid REFERENCES group_enquiries(id),  -- optional: when sourcing for an agency enquiry
  to_email     text,
  cc_emails    text[] NOT NULL DEFAULT '{}',
  subject      text,
  body         text,
  status       text NOT NULL DEFAULT 'draft' CHECK (status IN (
                 'draft','queued','sent','replied','offer_received','declined','no_response','closed',  -- group RFQs
                 'requested','rates_received','negotiating','signed','lost')),                         -- contract requests
  mailbox      text,
  delivery     text CHECK (delivery IN ('email','manual','import')),
  provider     text,                          -- resend | dev_outbox | manual | import
  provider_message_id text,
  thread_id    text,                          -- RFC 5322 Message-ID of the first email; replies reference it
  sent_at      timestamptz,
  claimed_at   timestamptz,                   -- send-in-progress claim: one sender at a time, never a double send
  delivery_status text,                       -- delivered | bounced | complained | failed
  follow_up_count int NOT NULL DEFAULT 0,
  last_follow_up_at timestamptz,
  next_chase_at timestamptz,
  replied_at   timestamptz,
  last_reply_snippet text,
  contract_id  uuid REFERENCES contracts(id), -- set when a contract request is signed and loaded
  source       text NOT NULL DEFAULT 'ui' CHECK (source IN ('ui','chat','import')),
  notes        text,
  created_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, outreach_hotel_id)
);
CREATE INDEX outreach_requests_chase_idx ON outreach_requests (next_chase_at) WHERE next_chase_at IS NOT NULL;
CREATE INDEX outreach_requests_thread_idx ON outreach_requests (thread_id);

CREATE TABLE outreach_messages (
  id           bigserial PRIMARY KEY,
  request_id   uuid NOT NULL REFERENCES outreach_requests(id) ON DELETE CASCADE,
  direction    text NOT NULL CHECK (direction IN ('outbound','inbound')),
  kind         text NOT NULL CHECK (kind IN ('initial','follow_up','reply','note')),
  from_email   text,
  to_emails    text[] NOT NULL DEFAULT '{}',
  subject      text,
  body         text,
  message_id   text,                          -- RFC 5322 Message-ID
  in_reply_to  text,
  provider     text,
  provider_message_id text,
  status       text NOT NULL CHECK (status IN ('sent','failed','received','recorded')),
  error        text,
  at           timestamptz NOT NULL DEFAULT now(),
  created_by   uuid
);
CREATE INDEX outreach_messages_mid_idx ON outreach_messages (message_id);

CREATE TABLE outreach_events (
  id           bigserial PRIMARY KEY,
  request_id   uuid NOT NULL REFERENCES outreach_requests(id) ON DELETE CASCADE,
  from_status  text,
  to_status    text NOT NULL,
  note         text,
  actor_user_id uuid,
  at           timestamptz NOT NULL DEFAULT now()
);

-- Inbound emails that could not be matched to a request are kept for manual triage.
CREATE TABLE inbound_emails (
  id           bigserial PRIMARY KEY,
  from_email   text,
  to_emails    text[] NOT NULL DEFAULT '{}',
  subject      text,
  body         text,
  message_id   text,
  in_reply_to  text,
  references_header text,
  matched_request_id uuid REFERENCES outreach_requests(id),
  match_method text,
  received_at  timestamptz NOT NULL DEFAULT now()
);

-- Every enquiry fed in from a Claude chat (or another tool) via the intake API, as received.
CREATE TABLE intake_log (
  id           bigserial PRIMARY KEY,
  source       text NOT NULL,
  payload      jsonb NOT NULL,
  result       jsonb,
  ok           boolean NOT NULL,
  at           timestamptz NOT NULL DEFAULT now()
);

-- Sending emails from a Development outbox never leaves the server; it exists so the flow can be tested.
CREATE TABLE dev_outbox (
  id           bigserial PRIMARY KEY,
  from_email   text NOT NULL,
  to_emails    text[] NOT NULL,
  cc_emails    text[] NOT NULL DEFAULT '{}',
  subject      text NOT NULL,
  body         text NOT NULL,
  headers      jsonb NOT NULL DEFAULT '{}',
  at           timestamptz NOT NULL DEFAULT now()
);
