import type { PoolClient } from 'pg';
import { businesses, bindTrustedMetadata } from '../operations/store';
import { checkSettlement } from '../payments/settlement';
import { deriveUniqueKey } from '../webhooks/repository';
import { merchant, type Merchant, type Resolve } from './eligibility';

type Fields = Record<string, unknown>;
const record = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);

// Only transaction-specific codes. No customer defaults, fuzzy matching, or precedence.
export function signedBusiness(...sources: Fields[]): string | null {
  const codes = new Set<string>();
  const accept = (key: string, value: unknown) => {
    if (!['business_code','merchant_code','businessCode','merchantCode'].includes(key)
      || typeof value !== 'string' || !businesses.has(value)) return false;
    codes.add(value);
    return true;
  };
  for (const source of sources) {
    for (const [key,value] of Object.entries(source)) {
      if (/^(business|merchant|tenant)/i.test(key) && !accept(key,value)) return null;
      if (!['metadata','metadatas'].includes(key)) {
        if (/metadata/i.test(key)) return null;
        continue;
      }
      if (Array.isArray(value)) {
        for (const entry of value) {
          if (!record(entry) || typeof entry.key !== 'string' || Object.keys(entry).some(k => !['key','value','lago_id','display_in_invoice'].includes(k)) || !accept(entry.key,entry.value)) return null;
        }
      } else if (record(value)) {
        for (const [k,v] of Object.entries(value)) if (!accept(k,v)) return null;
      } else return null;
    }
  }
  return codes.size === 1 ? [...codes][0] : null;
}

interface Payment {
  id: string; provider_reference: string; amount_minor: string; method: 'card' | 'mpesa'; provider_transaction: string | null;
}
export function proof(event: unknown, p: Payment) {
  if (!record(event) || (event.webhook_type !== 'invoice.payment_status_updated' && event.webhook_type !== 'payment.succeeded')) return null;
  const payment = event.payment;
  if (payment != null && !record(payment)) return null;
  const invoice = event.invoice ?? payment?.payable;
  if (!record(invoice) || invoice.lago_id !== p.provider_reference || invoice.status !== 'finalized'
    || invoice.payment_status !== 'succeeded' || invoice.currency !== 'KES'
    || invoice.total_amount_cents !== Number(p.amount_minor) || invoice.total_paid_amount_cents !== invoice.total_amount_cents
    || (event.webhook_type === 'payment.succeeded' && !payment)) return null;
  if ((invoice.id != null && invoice.id !== p.provider_reference) || (invoice.lagoId != null && invoice.lagoId !== p.provider_reference)) return null;
  if (event.invoice && payment?.payable != null) return null; // two competing invoice sources
  if (invoice.payment != null || (invoice.payments != null && (!Array.isArray(invoice.payments) || invoice.payments.length))) return null;
  if (event.payments != null || [event, invoice, payment].some(x => x && ([x.test_mode,x.is_simulated,x.simulated,x.sandbox].some(v => v != null && v !== false)))) return null;
  const checked = checkSettlement(invoice, null, p.provider_reference, Number(p.amount_minor), payment ?? undefined, p.method);
  if ('reason' in checked || checked.method !== p.method || (checked.transaction && checked.transaction !== p.provider_transaction)) return null;
  const code = signedBusiness(event,invoice,...(payment ? [payment] : []));
  if (!code || (code === 'WL') !== (invoice.invoice_type === 'credit') || (code === 'CY' && invoice.invoice_type !== 'subscription')) return null;
  return code;
}

export async function audit(tx: PoolClient, actor: string, slug: Merchant, payment: string | null,
  operation: 'bind' | 'revoke' | 'invalidate', outcome: string) {
  await tx.query(`INSERT INTO confetti_v2.fulfilment_access(actor_id,merchant,payment_id,operation,outcome)
    VALUES ($1,$2,$3,$4,$5)`, [actor,slug,payment,operation,outcome]);
}

export async function revoke(tx: PoolClient, id: string) {
  await tx.query(`UPDATE confetti_v2.fulfilment_evidence SET revoked_at=clock_timestamp()
    WHERE payment_id=$1 AND revoked_at IS NULL`,[id]);
  await tx.query(`UPDATE confetti_v2.fulfilment_outbox SET state='dead',lease_token=NULL,lease_until=NULL,
    updated_at=now() WHERE payment_id=$1 AND state IN ('queued','leased')`, [id]);
}

// Only called inside the verified confirmation transaction holding the invoice lock.
// Poll/reconciliation can complete existing signed evidence but never create it.
export async function enrichTransaction(tx: PoolClient, id: string, enabled: readonly Merchant[]) {
  await tx.query(`UPDATE confetti_v2.fulfilment_evidence e SET provider_transaction=p.provider_transaction
    FROM confetti_v2.payments p, confetti_v2.ops_binding b, confetti_v2.webhook_inbox i
    WHERE e.payment_id=$1 AND e.revoked_at IS NULL AND e.provider_transaction IS NULL
      AND p.id=e.payment_id AND p.provider_reference=e.reference AND p.amount_minor=e.amount_minor
      AND p.method=e.method AND p.currency='KES' AND p.status='succeeded' AND NOT p.is_simulated
      AND p.first_confirmed_at IS NOT NULL AND p.confirmation_source IN ('webhook','poll','reconciliation')
      AND length(p.provider_transaction) BETWEEN 1 AND 256 AND btrim(p.provider_transaction)<>''
      AND b.payment_id=e.payment_id AND b.source='metadata' AND b.business=e.merchant
      AND e.merchant=ANY($2::text[]) AND i.id=e.inbox_id AND i.provider='lago' AND i.unique_key=e.inbox_key`,
    [id,enabled]);
}

// Caller passes the ID of the currently claimed signed Lago row, never an HTTP body.
export async function capture(tx: PoolClient, id: string, inboxId: number | string, enabled: readonly Merchant[]) {
  if (!/^[1-9]\d{0,18}$/.test(String(inboxId))) return false;
  const { rows:[p] } = await tx.query<Payment>(`SELECT id,provider_reference,amount_minor,method,provider_transaction
    FROM confetti_v2.payments WHERE id=$1 AND NOT is_simulated AND status='succeeded' AND currency='KES'
      AND first_confirmed_at IS NOT NULL AND confirmation_source IN ('webhook','poll','reconciliation')
      AND btrim(provider_reference)<>'' FOR UPDATE`,[id]);
  if (!p) return false;
  const { rows:[row] } = await tx.query(`SELECT payload,unique_key,webhook_type FROM confetti_v2.webhook_inbox
    WHERE id=$1 AND provider='lago' AND locked_at IS NOT NULL AND processed_at IS NULL FOR SHARE`,[inboxId]);
  if (!row || row.unique_key !== deriveUniqueKey(row.payload) || row.webhook_type !== row.payload?.webhook_type) return false;
  const code = proof(row.payload,p);
  const slug = code && businesses.get(code);
  const { rows:[old] } = await tx.query(`SELECT merchant,revoked_at FROM confetti_v2.fulfilment_evidence
    WHERE payment_id=$1 FOR UPDATE`,[id]);
  if (old?.revoked_at) return false;
  if (old && old.merchant !== slug) {
    await revoke(tx,id);
    await audit(tx,'signed-inbox',old.merchant,id,'invalidate','conflict');
    return false;
  }
  if (!code || !merchant(slug) || !enabled.includes(slug)) return false;
  await bindTrustedMetadata(tx,id,p.provider_reference,[code]);
  const bound = await tx.query(`SELECT 1 FROM confetti_v2.ops_binding WHERE payment_id=$1
    AND business=$2 AND source='metadata' FOR SHARE`,[id,slug]);
  if (!bound.rowCount) return false;
  if (old) {
    if (p.provider_transaction) await enrichTransaction(tx,id,enabled);
    return true;
  }
  await tx.query(`INSERT INTO confetti_v2.fulfilment_evidence
    (payment_id,inbox_id,inbox_key,reference,merchant,amount_minor,method,provider_transaction)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(payment_id) DO NOTHING`,
    [id,inboxId,row.unique_key,p.provider_reference,slug,p.amount_minor,p.method,p.provider_transaction]);
  return true;
}

export const resolveMatch: Resolve = async (tx,p) => {
  const { rows:[v] } = await tx.query(`SELECT * FROM confetti_v2.fulfilment_valid WHERE payment_id=$1
    AND reference=$2 AND amount_minor=$3 FOR SHARE`, [p.paymentId,p.reference,p.amountMinor]);
  if (!v || !merchant(v.merchant)) return null;
  const base = { trusted:true, status:'matched', merchant:v.merchant, reference:p.reference } as const;
  const match = { ...base, currency:'KES', amountMinor:p.amountMinor, accountId:v.account_id } as const;
  return { tenant:base, settlement:{ verified:true, reference:p.reference, currency:'KES', paidMinor:p.amountMinor, totalMinor:p.amountMinor },
    match: v.merchant === 'spidmax-wallet' ? { ...match, kind:'lago-topup', credited:true, creditId:v.match_id }
      : { ...match, kind:v.merchant === 'spidmax-wifi' ? 'wifi' : 'subscription', orderId:v.match_id, productId:v.product_id } };
};
