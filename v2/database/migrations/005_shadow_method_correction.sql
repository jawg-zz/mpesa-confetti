-- Additive v2 shadow method correction bookkeeping.
-- Never alter or rename legacy tables. Correction is an audited,
-- admin-only fix to an unpromoted shadow row's method; it never
-- promotes the row or changes its amount.
ALTER TABLE confetti_v2.shadow_payments ADD COLUMN IF NOT EXISTS method_corrected_at timestamptz, ADD COLUMN IF NOT EXISTS method_corrected_from text, ADD COLUMN IF NOT EXISTS method_correction_note text;
