-- Additive v2 shadow payments + webhook processing bookkeeping.
-- Never alter or rename legacy tables. Shadow rows are separate from
-- live payments and are never exposed in the public payment feed.
CREATE TABLE IF NOT EXISTS confetti_v2.shadow_payments (
  id uuid PRIMARY KEY,
  provider text NOT NULL,
  provider_reference text NOT NULL,
  status text NOT NULL CHECK (status IN ('succeeded')),
  method text,
  amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 100 AND 100000000),
  currency char(3) NOT NULL DEFAULT 'KES' CHECK (currency = 'KES'),
  payer_label text,
  organization_id text,
  event_type text,
  source_webhook_id bigint REFERENCES confetti_v2.webhook_inbox(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(provider, provider_reference)
);
CREATE INDEX IF NOT EXISTS shadow_payments_created_at_idx ON confetti_v2.shadow_payments (created_at DESC);
ALTER TABLE confetti_v2.webhook_inbox ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
ALTER TABLE confetti_v2.webhook_inbox ADD COLUMN IF NOT EXISTS last_error text;
ALTER TABLE confetti_v2.webhook_inbox ADD COLUMN IF NOT EXISTS processing_result text;
