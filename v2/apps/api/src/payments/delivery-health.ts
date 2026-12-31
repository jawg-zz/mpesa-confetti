import { routes } from '../fulfilment/delivery';
import type { DeliveryStore } from './delivery-store';

// Only aggregate or pseudonymous data may leave PostgreSQL. Missing invoice IDs
// are distinct events: two unrelated malformed payloads cannot cancel each other.
const groups = `WITH events AS (
  SELECT id,received_at,processed_at,locked_at,processing_result,
    nullif(trim(coalesce(payload#>>'{invoice,lago_id}',payload#>>'{invoice,id}',
      payload#>>'{payment,payable,lago_id}',payload#>>'{payment,payable,id}',payload#>>'{payment,lago_payable_id}')),'') AS ref,
    (webhook_type IN ('payment.succeeded','invoice.payment_succeeded') OR
      lower(trim(coalesce(payload#>>'{payment,payment_status}',payload#>>'{invoice,payment_status}',
      payload#>>'{payment,payable,payment_status}',payload->>'payment_status'))) IN ('paid','succeeded')) AS succeeded
  FROM confetti_v2.webhook_inbox WHERE provider='lago' AND
    (received_at >= now()-interval '24 hours' OR processed_at IS NULL OR processed_at >= now()-interval '24 hours')
), grouped AS (
  SELECT ref, CASE WHEN ref IS NULL THEN id END AS unlinked,
    min(received_at) FILTER (WHERE succeeded) AS receipt, max(received_at) AS latest,
    bool_or(processing_result IN ('live-payment-created','duplicate')) IS TRUE AS handled,
    bool_or(succeeded AND processed_at IS NULL) IS TRUE AS pending_success,
    bool_or(processing_result='error') IS TRUE AS failed,
    bool_or(processed_at IS NULL AND locked_at < now()-interval '1 minute') IS TRUE AS stalled,
    bool_or(succeeded AND processing_result LIKE 'ignored:%') IS TRUE AS ignored,
    bool_or(processing_result IN ('ignored:settlement-conflict','ignored:invoice-conflict','ignored:method-conflict','ignored:status-conflict','ignored:voided-success')) IS TRUE AS conflict
  FROM events GROUP BY ref, CASE WHEN ref IS NULL THEN id END
), relevant_payments AS (
  SELECT provider_reference,first_confirmed_at,settled_at,confirmation_source FROM confetti_v2.payments
   WHERE NOT is_simulated AND status='succeeded' AND first_confirmed_at >= now()-interval '24 hours'
  UNION ALL
  SELECT p.provider_reference,p.first_confirmed_at,p.settled_at,p.confirmation_source
   FROM grouped g JOIN confetti_v2.payments p ON p.provider_reference=g.ref
   WHERE NOT p.is_simulated AND p.status='succeeded' AND (p.first_confirmed_at IS NULL OR p.first_confirmed_at < now()-interval '24 hours')
), outcomes AS (
  SELECT coalesce(g.ref,p.provider_reference) AS invoice, g.unlinked, g.latest, g.receipt,
    g.failed,g.stalled,g.ignored,g.handled,g.conflict,p.first_confirmed_at,p.settled_at,p.confirmation_source,
    g.ignored AND NOT g.handled AND NOT g.pending_success AND (p.provider_reference IS NULL OR
      (p.first_confirmed_at >= now()-interval '24 hours' AND p.confirmation_source <> 'webhook')) AS unhandled,
    p.confirmation_source='reconciliation' AND p.first_confirmed_at >= now()-interval '24 hours'
      AND NOT coalesce(g.handled,false) AND NOT coalesce(g.pending_success,false) AS recovery
  FROM grouped g FULL JOIN relevant_payments p
    ON p.provider_reference=g.ref
  WHERE g.latest IS NOT NULL OR p.first_confirmed_at >= now()-interval '24 hours'
)`;

const metrics = `${groups}, backlog AS (
  SELECT count(*)::int AS pending, coalesce(floor(extract(epoch FROM now()-min(received_at))),0)::int AS oldest
  FROM confetti_v2.webhook_inbox WHERE processed_at IS NULL AND provider='lago'
), totals AS (
  SELECT count(*) FILTER (WHERE failed)::int AS failed, count(*) FILTER (WHERE stalled)::int AS stalled,
    count(*) FILTER (WHERE unhandled)::int AS ignored,
    count(*) FILTER (WHERE ignored AND handled)::int AS paired,
    count(*) FILTER (WHERE conflict)::int AS conflicts,
    count(*) FILTER (WHERE recovery)::int AS recoveries,
    count(*) FILTER (WHERE confirmation_source='reconciliation' AND first_confirmed_at >= now()-interval '24 hours')::int AS reconciled,
    max(receipt) AS receipt, max(first_confirmed_at) AS confirmed, max(settled_at) AS settled,
    max(extract(epoch FROM first_confirmed_at-settled_at)) FILTER (WHERE first_confirmed_at >= settled_at)::float AS settlement_lag,
    max(extract(epoch FROM first_confirmed_at-receipt)) FILTER (WHERE first_confirmed_at >= receipt)::float AS receipt_lag
  FROM outcomes
) SELECT backlog.*,totals.*,s.*,floor(extract(epoch FROM now()-last_success))::int AS age,
  floor(extract(epoch FROM now()-last_complete))::int AS complete_age,
  (SELECT count(*)::int FROM confetti_v2.delivery_exception) AS exceptions
  FROM backlog,totals,confetti_v2.delivery_scan s`;

const issues = `${groups}, problems AS (
  SELECT left(encode(sha256(convert_to(coalesce(invoice,'event:'||unlinked::text),'UTF8')),'hex'),16) AS key,
    CASE WHEN conflict THEN 'conflict' WHEN failed THEN 'failed' WHEN stalled THEN 'stalled'
         WHEN recovery THEN 'reconciliation-only' ELSE 'ignored-success' END AS reason,
    coalesce(latest,first_confirmed_at) AS seen, receipt,settled_at,first_confirmed_at,confirmation_source
  FROM outcomes WHERE conflict OR failed OR stalled OR recovery OR unhandled
  UNION ALL
  SELECT left(fingerprint,16),reason,last_seen,NULL,NULL,NULL,NULL FROM confetti_v2.delivery_exception
) SELECT * FROM problems ORDER BY seen DESC, key LIMIT 50`;

const reasons = new Set(['conflict','failed','stalled','reconciliation-only','ignored-success','ambiguous-transactions',
  'invoice-conflict','status-conflict','invalid-currency','invalid-amount','settlement-conflict','partial-payment',
  'method-conflict','missing-method','invalid-transaction','overpayment','zero-paid','voided-success']);

export async function deliveryExceptions(store: DeliveryStore) {
  const rows = store.pool ? (await store.pool.query(issues)).rows : [];
  return { items: rows.map(row => ({
    key: /^[0-9a-f]{16}$/.test(row.key) ? row.key : null,
    reason: reasons.has(row.reason) ? row.reason : 'unknown', lastSeenAt: row.seen,
    receivedAt: row.receipt, settledAt: row.settled_at, firstConfirmedAt: row.first_confirmed_at,
    source: ['webhook','poll','reconciliation'].includes(row.confirmation_source) ? row.confirmation_source : null,
  })) };
}

// Match runOne's destination and evidence fences. A live lease is not a late job,
// and retry backoff is measured from due_at rather than from creation time.
const outboxMetrics = `SELECT
  count(*) FILTER (WHERE state='dead')::int AS dead,
  count(*) FILTER (WHERE coalesce(lease_until,due_at) <= now()-interval '2 minutes'
    AND state IN ('queued','leased'))::int AS overdue,
  count(*) FILTER (WHERE state IN ('queued','leased') AND
    (NOT (merchant=ANY($1::text[])) OR (state='queued' AND attempts>=6) OR
     NOT EXISTS (SELECT 1 FROM confetti_v2.fulfilment_dispatchable d WHERE d.id=j.id)))::int AS excluded
  FROM confetti_v2.fulfilment_outbox j WHERE state <> 'delivered'`;

export async function deliveryHealth(store: DeliveryStore, enabled: boolean, env: NodeJS.ProcessEnv = process.env) {
  if (!store.pool) return { enabled: false, storage: 'memory' };
  const [row] = (await store.pool.query(metrics)).rows;
  const destinations = [...routes(env).keys()];
  const summary = destinations.length ? (await store.pool.query(outboxMetrics, [destinations])).rows[0] : null;
  return {
    enabled, windowHours: 24,
    outbox: summary ? { enabled: true, dead: summary.dead, overdue: summary.overdue, excluded: summary.excluded }
      : { enabled: false },
    inbox: { pending: row.pending, oldestSeconds: Math.max(0,row.oldest), failed: row.failed, stalled: row.stalled,
      ignoredSucceeded: row.ignored, pairedIgnored: row.paired, conflicts: row.conflicts },
    delivery: { latestReceiptAt: row.receipt, latestSettlementAt: row.settled, latestFirstConfirmedAt: row.confirmed,
      maxSettlementLagSeconds: row.settlement_lag, maxReceiptLagSeconds: row.receipt_lag,
      reconciliationOnly: row.recoveries, reconciliationFirst: row.reconciled },
    reconciliation: { nextPage: row.next_page, lastSuccessAt: row.last_success, lastFailureAt: row.last_failure,
      lastCompleteAt: row.last_complete, completeAgeSeconds: row.complete_age, ageSeconds: row.age, failures: row.failures, exceptions: row.exceptions },
    lago: { reachable: row.last_contact ? !row.last_unreachable || row.last_contact > row.last_unreachable : row.last_unreachable ? false : null,
      lastContactAt: row.last_contact, lastUnreachableAt: row.last_unreachable },
  };
}
