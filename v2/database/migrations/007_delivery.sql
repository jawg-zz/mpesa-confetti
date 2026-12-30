-- Historical rows intentionally retain unknown provenance and confirmation times.
ALTER TABLE confetti_v2.payments
  ADD COLUMN IF NOT EXISTS first_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS confirmation_source text CHECK (confirmation_source IN ('webhook','poll','reconciliation')),
  ADD COLUMN IF NOT EXISTS settled_at timestamptz,
  ADD COLUMN IF NOT EXISTS provider_transaction text;
CREATE UNIQUE INDEX IF NOT EXISTS payments_transaction_unique ON confetti_v2.payments(provider_transaction)
  WHERE provider_transaction IS NOT NULL;
CREATE INDEX IF NOT EXISTS payments_confirmation_idx ON confetti_v2.payments(first_confirmed_at);
CREATE INDEX IF NOT EXISTS inbox_delivery_idx ON confetti_v2.webhook_inbox(received_at);
CREATE INDEX IF NOT EXISTS inbox_processed_idx ON confetti_v2.webhook_inbox(processed_at);
CREATE TABLE IF NOT EXISTS confetti_v2.delivery_scan (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  next_page integer NOT NULL DEFAULT 1 CHECK (next_page > 0),
  version bigint NOT NULL DEFAULT 0,
  last_success timestamptz, last_failure timestamptz, last_complete timestamptz,
  last_contact timestamptz, last_unreachable timestamptz,
  failures integer NOT NULL DEFAULT 0
);
-- Existing in-progress scans have an unknown cap and must restart at the head.
ALTER TABLE confetti_v2.delivery_scan
  ADD COLUMN IF NOT EXISTS page_size integer CHECK (page_size BETWEEN 1 AND 100);
INSERT INTO confetti_v2.delivery_scan(singleton) VALUES (true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS confetti_v2.delivery_exception (
  fingerprint text PRIMARY KEY, reason text NOT NULL,
  first_seen timestamptz NOT NULL DEFAULT now(), last_seen timestamptz NOT NULL DEFAULT now()
);
