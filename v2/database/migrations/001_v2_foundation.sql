-- Additive v2-only objects. Never alter or rename legacy tables.
CREATE SCHEMA IF NOT EXISTS confetti_v2;
CREATE TABLE IF NOT EXISTS confetti_v2.payments (
  id uuid PRIMARY KEY,
  status text NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
  method text NOT NULL CHECK (method IN ('mpesa', 'card')),
  amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 100 AND 100000000),
  currency char(3) NOT NULL DEFAULT 'KES' CHECK (currency = 'KES'),
  payer_label text,
  is_simulated boolean NOT NULL DEFAULT true,
  provider_reference text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE confetti_v2.payments ADD COLUMN IF NOT EXISTS is_simulated boolean NOT NULL DEFAULT true;
CREATE UNIQUE INDEX IF NOT EXISTS payments_provider_reference_unique
  ON confetti_v2.payments (provider_reference) WHERE provider_reference IS NOT NULL;
CREATE INDEX IF NOT EXISTS payments_created_at_idx ON confetti_v2.payments (created_at DESC);
CREATE TABLE IF NOT EXISTS confetti_v2.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
