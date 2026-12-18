-- Commission tracker: direct-billed bookings where the hotel collects payment from the client and pays
-- HotelBridge a commission on ROOM revenue (default 10%) only after the hotel has been paid in full.
-- (Platform bookings sold at net rates are accounted for in bookings/ledger instead.)

CREATE TABLE commissions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference          text NOT NULL UNIQUE,                 -- COM-XXXXXX
  hotel_name         text NOT NULL,
  outreach_hotel_id  uuid REFERENCES outreach_hotels(id),
  hotel_id           uuid REFERENCES hotels(id),
  outreach_request_id uuid REFERENCES outreach_requests(id),
  group_enquiry_id   uuid REFERENCES group_enquiries(id),
  contract_id        uuid REFERENCES contracts(id),
  hotel_booking_ref  text,                                 -- the hotel's own confirmation / group number
  guest_or_group     text NOT NULL,
  check_in           date NOT NULL,
  check_out          date NOT NULL,
  room_nights        int CHECK (room_nights IS NULL OR room_nights > 0),
  currency           char(3) NOT NULL,
  room_revenue_minor bigint NOT NULL CHECK (room_revenue_minor >= 0),   -- rooms only: excludes taxes, city tax, F&B, extras
  commission_rate_bps int NOT NULL DEFAULT 1000 CHECK (commission_rate_bps BETWEEN 0 AND 5000),
  commission_due_minor bigint NOT NULL CHECK (commission_due_minor >= 0),
  -- The hotel's collection from the client. Commission is payable only once this is 'paid_in_full'.
  hotel_payment_status text NOT NULL DEFAULT 'not_paid' CHECK (hotel_payment_status IN ('not_paid','partially_paid','paid_in_full')),
  hotel_paid_in_full_at date,
  hotel_payment_note text,
  -- Commission invoice from HotelBridge to the hotel.
  invoice_number     text UNIQUE,
  invoice_sent_at    timestamptz,
  invoice_sent_to    text,
  invoice_sent_via   text CHECK (invoice_sent_via IN ('email','manual')),
  invoice_due_at     date,
  payment_terms_days int NOT NULL DEFAULT 30 CHECK (payment_terms_days BETWEEN 0 AND 180),
  reminder_count     int NOT NULL DEFAULT 0,
  last_reminder_at   timestamptz,
  closed_reason      text,
  closed_state       text CHECK (closed_state IN ('cancelled','written_off')),
  notes              text,
  source             text NOT NULL DEFAULT 'ui' CHECK (source IN ('ui','chat','import','outreach')),
  created_by         uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (check_out > check_in),
  CHECK ((hotel_payment_status = 'paid_in_full') = (hotel_paid_in_full_at IS NOT NULL)),
  CHECK (invoice_number IS NULL OR hotel_payment_status = 'paid_in_full')
);
CREATE INDEX commissions_due_idx ON commissions (invoice_due_at) WHERE invoice_due_at IS NOT NULL;

CREATE TABLE commission_payments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  commission_id uuid NOT NULL REFERENCES commissions(id),
  amount_minor  bigint NOT NULL CHECK (amount_minor > 0),
  currency      char(3) NOT NULL,
  received_at   date NOT NULL,
  reference     text NOT NULL,                 -- bank reference
  recorded_by   uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER commission_payments_immutable BEFORE UPDATE OR DELETE ON commission_payments
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE commission_events (
  id            bigserial PRIMARY KEY,
  commission_id uuid NOT NULL REFERENCES commissions(id),
  action        text NOT NULL,
  note          text,
  details       jsonb NOT NULL DEFAULT '{}',
  actor_user_id uuid,
  at            timestamptz NOT NULL DEFAULT now()
);

-- Ledger: commissions become revenue when invoiced (Dr commission_receivable / Cr net_revenue)
-- and are settled on receipt (Dr cash / Cr commission_receivable).
ALTER TABLE ledger_entries DROP CONSTRAINT ledger_entries_account_check;
ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_account_check
  CHECK (account IN ('agent_receivable','supplier_payable','net_revenue','cash','commission_receivable'));
ALTER TABLE ledger_entries ADD COLUMN commission_id uuid REFERENCES commissions(id);
