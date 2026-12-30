CREATE TABLE IF NOT EXISTS confetti_v2.ops_business (slug text PRIMARY KEY);
INSERT INTO confetti_v2.ops_business VALUES ('spidmax-cyber'),('spidmax-wifi'),('spidmax-wallet') ON CONFLICT DO NOTHING;

-- Absence and conflict both mean owner-only. No backfill or customer mapping.
CREATE TABLE IF NOT EXISTS confetti_v2.ops_binding (
  payment_id uuid PRIMARY KEY REFERENCES confetti_v2.payments(id),
  business text REFERENCES confetti_v2.ops_business,
  source text NOT NULL CHECK (source IN ('metadata','manual','conflict')),
  CHECK ((source <> 'metadata' OR business IS NOT NULL) AND (source <> 'conflict' OR business IS NULL))
);
CREATE INDEX IF NOT EXISTS ops_scope ON confetti_v2.ops_binding(business,payment_id);
CREATE TABLE IF NOT EXISTS confetti_v2.ops_account (
  id uuid PRIMARY KEY, name text NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
  role text NOT NULL CHECK(role IN ('owner','manager','cashier','screen')),
  business text REFERENCES confetti_v2.ops_business,
  CHECK ((role='owner')=(business IS NULL)),
  code_hash bytea UNIQUE, code_until timestamptz,
  session_hash bytea UNIQUE, session_until timestamptz, revoked_at timestamptz
);
CREATE TABLE IF NOT EXISTS confetti_v2.ops_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_id uuid REFERENCES confetti_v2.ops_account, action text NOT NULL, target uuid, detail jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS confetti_v2.ops_shift (
  id uuid PRIMARY KEY, account_id uuid NOT NULL REFERENCES confetti_v2.ops_account,
  business text NOT NULL REFERENCES confetti_v2.ops_business,
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp(), closed_at timestamptz, report jsonb,
  CHECK ((closed_at IS NULL)=(report IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS ops_one_open_shift ON confetti_v2.ops_shift(account_id) WHERE closed_at IS NULL;

-- PostgreSQL delivers NOTIFY only after commit and folds duplicate keys within
-- one transaction. No customer data, payment IDs, references or credentials.
CREATE OR REPLACE FUNCTION confetti_v2.ops_invalidate() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE tenant text;
BEGIN
  IF TG_TABLE_NAME = 'ops_account' THEN
    PERFORM pg_notify('confetti_ops', 'account:' || OLD.id::text);
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'ops_binding' THEN
    IF TG_OP <> 'INSERT' AND OLD.business IS NOT NULL THEN
      PERFORM pg_notify('confetti_ops', OLD.business);
    END IF;
    IF TG_OP <> 'DELETE' THEN tenant := NEW.business; END IF;
  ELSE
    SELECT business INTO tenant FROM confetti_v2.ops_binding WHERE payment_id=NEW.id;
  END IF;
  IF tenant IS NOT NULL THEN PERFORM pg_notify('confetti_ops',tenant); END IF;
  PERFORM pg_notify('confetti_ops','owner');
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS ops_binding_changed ON confetti_v2.ops_binding;
CREATE TRIGGER ops_binding_changed AFTER INSERT OR UPDATE OF business OR DELETE ON confetti_v2.ops_binding
  FOR EACH ROW EXECUTE FUNCTION confetti_v2.ops_invalidate();
DROP TRIGGER IF EXISTS ops_settlement_changed ON confetti_v2.payments;
CREATE TRIGGER ops_settlement_changed AFTER UPDATE OF status,settled_at,first_confirmed_at,provider_transaction ON confetti_v2.payments
  FOR EACH ROW WHEN (NOT NEW.is_simulated AND
    (OLD.status,OLD.settled_at,OLD.first_confirmed_at,OLD.provider_transaction) IS DISTINCT FROM
    (NEW.status,NEW.settled_at,NEW.first_confirmed_at,NEW.provider_transaction))
  EXECUTE FUNCTION confetti_v2.ops_invalidate();
DROP TRIGGER IF EXISTS ops_access_changed ON confetti_v2.ops_account;
CREATE TRIGGER ops_access_changed AFTER UPDATE ON confetti_v2.ops_account
  FOR EACH ROW WHEN (OLD.session_hash IS NOT NULL AND
    (OLD.session_hash,OLD.session_until,OLD.revoked_at,OLD.role,OLD.business) IS DISTINCT FROM
    (NEW.session_hash,NEW.session_until,NEW.revoked_at,NEW.role,NEW.business))
  EXECUTE FUNCTION confetti_v2.ops_invalidate();
