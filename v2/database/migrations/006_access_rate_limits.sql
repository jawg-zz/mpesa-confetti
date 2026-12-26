-- Additive v2 shared access rate limiting.
-- Never alter or rename legacy tables. One row per client_key holds the
-- current fixed window (window_start .. window_expires_at, both from the
-- database clock via now()) and the attempt count in that window, so all
-- API replicas share the same POST /api/access and failed read-guard
-- limits instead of keeping per-process counters. Blocked attempts do not
-- update the row (see PostgresAccessAttemptLimiter). Expired rows are
-- reset by the next attempt for that key and pruned opportunistically.
CREATE SCHEMA IF NOT EXISTS confetti_v2;
CREATE TABLE IF NOT EXISTS confetti_v2.access_rate_limits (
  client_key text PRIMARY KEY,
  window_start timestamptz NOT NULL DEFAULT now(),
  window_expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE confetti_v2.access_rate_limits ADD COLUMN IF NOT EXISTS window_start timestamptz NOT NULL DEFAULT now();
ALTER TABLE confetti_v2.access_rate_limits ADD COLUMN IF NOT EXISTS window_expires_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE confetti_v2.access_rate_limits ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 1;
ALTER TABLE confetti_v2.access_rate_limits ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS access_rate_limits_window_expires_at_idx
  ON confetti_v2.access_rate_limits (window_expires_at);
CREATE INDEX IF NOT EXISTS access_rate_limits_window_start_idx
  ON confetti_v2.access_rate_limits (window_start, client_key);
