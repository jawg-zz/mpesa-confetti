-- Additive v2 webhook inbox. Never alter or rename legacy tables.
CREATE TABLE IF NOT EXISTS confetti_v2.webhook_inbox (
  id bigserial PRIMARY KEY,
  provider text NOT NULL,
  unique_key text NOT NULL,
  webhook_type text,
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  locked_at timestamptz,
  UNIQUE(provider, unique_key)
);
CREATE INDEX IF NOT EXISTS webhook_inbox_pending_idx ON confetti_v2.webhook_inbox (provider, received_at) WHERE processed_at IS NULL;
