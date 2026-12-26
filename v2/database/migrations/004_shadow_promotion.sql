-- Additive v2 shadow promotion bookkeeping.
-- Never alter or rename legacy tables. Promotion links a shadow row to
-- the live payment it was promoted into; it does not change shadow
-- rows that have not been promoted.
ALTER TABLE confetti_v2.shadow_payments ADD COLUMN IF NOT EXISTS promoted_at timestamptz, ADD COLUMN IF NOT EXISTS promoted_payment_id uuid REFERENCES confetti_v2.payments(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS shadow_payments_promoted_at_idx ON confetti_v2.shadow_payments (promoted_at);
