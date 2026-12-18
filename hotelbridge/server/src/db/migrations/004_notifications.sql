-- Transactional email log (booking updates, group desk, account events). Best-effort: a failed or skipped
-- notification never blocks the business action, and every attempt is recorded here.
CREATE TABLE notifications (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL,
  to_email    text NOT NULL,
  subject     text NOT NULL,
  body        text NOT NULL,
  entity_type text,
  entity_id   text,
  status      text NOT NULL CHECK (status IN ('sent','failed','skipped')),
  provider    text,
  provider_message_id text,
  error       text,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_entity_idx ON notifications (entity_type, entity_id);

CREATE TABLE password_resets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
