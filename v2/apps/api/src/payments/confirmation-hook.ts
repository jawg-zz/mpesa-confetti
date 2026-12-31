import type { PoolClient } from 'pg';
import { checkSettlement } from './settlement';
import { mapLagoEvent } from './shadow-mapper';
import { paymentFromRow } from './repository';
import type { FulfilmentRuntime } from '../fulfilment/nest';
import { revoke } from '../fulfilment/resolver';
import { conflictEvidence, routingCodes } from './tenant-routing';
import { bindTrustedMetadata } from '../operations/store';
import { deriveUniqueKey } from '../webhooks/repository';
import type { ConfirmationHook } from './postgres.repository';

/** Same transaction and invoice lock as the canonical payment. No network I/O. */
export function confirmationHook(runtime: Pick<FulfilmentRuntime,'onSettlement'>): ConfirmationHook {
  return async (tx, id, inboxId) => {
    if (inboxId != null) {
      const { rows: [row] } = await tx.query(`SELECT p.id,p.provider_reference,p.amount_minor,p.method,p.provider_transaction,
          i.unique_key,i.payload,i.webhook_type,b.business FROM confetti_v2.payments p
        LEFT JOIN confetti_v2.ops_binding b ON b.payment_id=p.id
        JOIN confetti_v2.webhook_inbox i ON i.id=$2 AND i.provider='lago'
        WHERE p.id=$1 AND NOT p.is_simulated AND p.status='succeeded' AND p.currency='KES'
          AND p.first_confirmed_at IS NOT NULL AND p.confirmation_source IS NOT NULL
          AND i.locked_at IS NOT NULL AND i.processed_at IS NULL FOR SHARE OF i`,[id,inboxId]);
      if (!row || row.webhook_type !== row.payload?.webhook_type || deriveUniqueKey(row.payload) !== row.unique_key) return;
      const codes = routingCodes(row.payload,row,row.business);
      if (!codes.length) {
        if (conflictEvidence(row.payload,row)?.contradicts(row.business)) {
          await bindTrustedMetadata(tx,id,row.provider_reference,['routing-conflict']);
          await revoke(tx,id);
        } else {
          // The no-inbox overload can only enrich an existing, matching proof.
          // Never ask capture() to interpret an incomplete duplicate as a grant.
          await runtime.onSettlement(tx,id);
        }
        return;
      }
      await bindTrustedMetadata(tx,id,row.provider_reference,codes);
      const bound = await tx.query(`SELECT source FROM confetti_v2.ops_binding WHERE payment_id=$1`,[id]);
      if (bound.rows[0]?.source === 'conflict') {
        // Fence existing work even when outbound delivery has since been paused.
        await revoke(tx,id);
        return;
      }
    }
    // A non-webhook confirmation cannot manufacture signed evidence. The
    // runtime itself verifies the inbox, tenant and authoritative account match.
    await runtime.onSettlement(tx,id,inboxId);
  };
}

/** Re-read the claimed signed event, not a caller-supplied reason/reference. Never
 * upsert, enrich or publish from this path. Ambiguous identity cannot authorize
 * invalidating another invoice. Lock payment before inbox as on confirmation. */
export async function quarantineClaimedConflict(tx: PoolClient, inboxId: number | string): Promise<boolean> {
  const { rows:[p] } = await tx.query(`SELECT p.* FROM confetti_v2.payments p
    JOIN confetti_v2.webhook_inbox i ON i.id=$1 AND i.provider='lago'
      AND p.provider_reference=coalesce(i.payload#>>'{invoice,lago_id}',i.payload#>>'{payment,payable,lago_id}',i.payload#>>'{payment,lago_payable_id}')
    WHERE NOT p.is_simulated AND p.status='succeeded' AND p.currency='KES'
      AND p.first_confirmed_at IS NOT NULL AND p.confirmation_source IS NOT NULL FOR UPDATE OF p`,[inboxId]);
  if (!p) return false;
  const { rows:[row] } = await tx.query(`SELECT i.webhook_type,i.payload,i.unique_key,b.business
    FROM confetti_v2.webhook_inbox i LEFT JOIN confetti_v2.ops_binding b ON b.payment_id=$2
    WHERE i.id=$1 AND i.provider='lago' AND i.locked_at IS NOT NULL AND i.processed_at IS NULL FOR UPDATE OF i`,[inboxId,p.id]);
  const event = row?.payload;
  if (!event || event.webhook_type !== row.webhook_type || deriveUniqueKey(event) !== row.unique_key) return false;
  const evidence = conflictEvidence(event,p);
  if (!evidence) return false;
  const { payment, invoice } = evidence;
  const reference = p.provider_reference;
  const mapped = mapLagoEvent(event);
  const canonical = paymentFromRow(p);
  const checked = checkSettlement(invoice,canonical,reference,canonical.amountMinor,payment,
    mapped.candidate?.method ?? canonical.method);
  const wrongCurrency = [invoice?.currency,invoice?.amount_currency,payment?.currency,payment?.amount_currency]
    .some(value => typeof value === 'string' && value.trim() && value.trim().toUpperCase() !== 'KES');
  const mismatch = 'reason' in checked
    ? ['partial-payment','overpayment','zero-paid','voided-success','method-conflict','settlement-conflict'].includes(checked.reason)
      || (checked.reason === 'invalid-currency' && wrongCurrency)
    : !!checked.transaction && (p.provider_transaction != null ? checked.transaction !== p.provider_transaction
      : !!(await tx.query('SELECT 1 FROM confetti_v2.payments WHERE provider_transaction=$1 AND id<>$2', [checked.transaction,p.id])).rowCount);
  if (!mismatch && !evidence.contradicts(row.business)) return false;
  await bindTrustedMetadata(tx,p.id,reference,['settlement-conflict']);
  await revoke(tx,p.id);
  await tx.query(`UPDATE confetti_v2.webhook_inbox SET processed_at=now(),locked_at=NULL,
    processing_result='ignored:settlement-conflict',last_error='settlement-conflict' WHERE id=$1`,[inboxId]);
  return true;
}
