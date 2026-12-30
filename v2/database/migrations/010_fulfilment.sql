CREATE TABLE IF NOT EXISTS confetti_v2.fulfilment_outbox (
  id uuid PRIMARY KEY,
  payment_id uuid NOT NULL REFERENCES confetti_v2.payments(id),
  merchant text NOT NULL,
  action text NOT NULL,
  account_id text NOT NULL CHECK (account_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  match_id text NOT NULL CHECK (match_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  product_id text CHECK (product_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  CHECK ((merchant='spidmax-wifi' AND action='wifi.activate' AND product_id IS NOT NULL)
      OR (merchant='spidmax-cyber' AND action='subscription.entitle' AND product_id IS NOT NULL)
      OR (merchant='spidmax-wallet' AND action='wallet.credited_notice' AND product_id IS NULL)),
  UNIQUE(payment_id,action),
  UNIQUE(payment_id), -- a canonical payment cannot change tenant/action on replay
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','leased','delivered','dead')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 6),
  due_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid, lease_until timestamptz,
  CHECK ((state='leased' AND lease_token IS NOT NULL AND lease_until IS NOT NULL)
      OR (state<>'leased' AND lease_token IS NULL AND lease_until IS NULL)),
  last_error text CHECK (last_error IN ('transport','http','lease_expired')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fulfilment_due ON confetti_v2.fulfilment_outbox(merchant,due_at) WHERE state='queued';
CREATE INDEX IF NOT EXISTS fulfilment_expired ON confetti_v2.fulfilment_outbox(lease_until) WHERE state='leased';
CREATE TABLE IF NOT EXISTS confetti_v2.fulfilment_admin_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id text NOT NULL, merchant text NOT NULL, job_id uuid NOT NULL,
  operation text NOT NULL CHECK (operation IN ('status','retry')),
  applied boolean NOT NULL, occurred_at timestamptz NOT NULL DEFAULT now()
);
