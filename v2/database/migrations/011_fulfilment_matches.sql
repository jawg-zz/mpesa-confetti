-- No historical backfill. Record only the verified inbox identity and canonical facts.
CREATE TABLE IF NOT EXISTS confetti_v2.fulfilment_evidence (
  payment_id uuid PRIMARY KEY REFERENCES confetti_v2.payments,
  inbox_id bigint NOT NULL UNIQUE REFERENCES confetti_v2.webhook_inbox,
  inbox_key text NOT NULL,
  reference text NOT NULL UNIQUE,
  merchant text NOT NULL REFERENCES confetti_v2.ops_business,
  amount_minor bigint NOT NULL CHECK(amount_minor BETWEEN 100 AND 100000000),
  method text NOT NULL CHECK(method IN ('mpesa','card')),
  provider_transaction text,
  captured_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  UNIQUE(payment_id,merchant)
);
CREATE TABLE IF NOT EXISTS confetti_v2.fulfilment_match (
  payment_id uuid PRIMARY KEY,
  merchant text NOT NULL,
  account_id uuid NOT NULL,
  match_id uuid NOT NULL,
  product_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(payment_id,merchant) REFERENCES confetti_v2.fulfilment_evidence(payment_id,merchant),
  UNIQUE(merchant,match_id),
  CHECK ((merchant='spidmax-wallet')=(product_id IS NULL))
);
CREATE TABLE IF NOT EXISTS confetti_v2.fulfilment_access (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id text NOT NULL, merchant text NOT NULL, payment_id uuid,
  operation text NOT NULL CHECK(operation IN ('list','bind','revoke','invalidate')),
  outcome text NOT NULL, occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- Manual operations assignment, reassignment, revocation and changed canonical facts
-- cannot authorize new deliveries, including an expired lease or an admin retry.
CREATE OR REPLACE VIEW confetti_v2.fulfilment_valid AS
SELECT e.payment_id,e.reference,e.merchant,e.amount_minor,m.account_id::text,m.match_id::text,m.product_id::text
FROM confetti_v2.fulfilment_evidence e
JOIN confetti_v2.payments p ON p.id=e.payment_id AND p.provider_reference=e.reference
  AND p.amount_minor=e.amount_minor AND p.method=e.method AND p.currency='KES'
  AND p.provider_transaction IS NOT DISTINCT FROM e.provider_transaction
  AND p.status='succeeded' AND NOT p.is_simulated AND p.first_confirmed_at IS NOT NULL
  AND p.confirmation_source IN ('webhook','poll','reconciliation')
JOIN confetti_v2.webhook_inbox i ON i.id=e.inbox_id AND i.provider='lago' AND i.unique_key=e.inbox_key
JOIN confetti_v2.ops_binding b ON b.payment_id=e.payment_id AND b.source='metadata' AND b.business=e.merchant
JOIN confetti_v2.fulfilment_match m ON m.payment_id=e.payment_id AND m.merchant=e.merchant
WHERE e.revoked_at IS NULL;
CREATE OR REPLACE VIEW confetti_v2.fulfilment_dispatchable AS
SELECT j.id FROM confetti_v2.fulfilment_outbox j JOIN confetti_v2.fulfilment_valid v
ON j.payment_id=v.payment_id AND j.merchant=v.merchant AND j.account_id=v.account_id
AND j.match_id=v.match_id AND j.product_id IS NOT DISTINCT FROM v.product_id;
