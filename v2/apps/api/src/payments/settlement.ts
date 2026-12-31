import type { PaymentMethod, PaymentSummary } from '@confetti/contracts';
import { inferLagoInvoiceMethod, type LagoInvoice } from './lago-gateway.client';
import { normalizeLivePaymentCreatedAt } from './repository';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// A customer default is not transaction evidence. Use it only for the
// verified, fully settled C2B credit invoice without a separate transaction.
export function isSettledMpesaCredit(payload: unknown): boolean {
  if (!isRecord(payload) || payload.webhook_type !== 'invoice.payment_status_updated' || !isRecord(payload.invoice)) return false;
  const { invoice } = payload;
  if (typeof invoice.lago_id !== 'string' || !invoice.lago_id.trim()
    || invoice.invoice_type !== 'credit' || invoice.currency !== 'KES'
    || invoice.status !== 'finalized' || invoice.payment_status !== 'succeeded'
    || invoice.total_paid_amount_cents !== invoice.total_amount_cents) return false;

  const fee = Array.isArray(invoice.fees) ? invoice.fees[0] : null;
  if (!isRecord(fee) || !isRecord(fee.item) || fee.item.code !== 'credit') return false;
  const billing = isRecord(invoice.customer) ? invoice.customer.billing_configuration : null;
  if (!isRecord(billing) || billing.payment_provider !== 'mpesa' || billing.payment_provider_code !== 'mpesa') return false;

  for (const source of [payload, invoice]) {
    if (source.payment != null || (source.payments != null && (!Array.isArray(source.payments) || source.payments.length))) return false;
    for (const key of ['method', 'payment_method', 'payment_method_type', 'payment_type', 'provider', 'provider_type',
      'provider_code', 'provider_name', 'payment_provider', 'payment_provider_type', 'payment_provider_code', 'payment_provider_name']) {
      if (source[key] != null && source[key] !== 'mpesa') return false;
    }
  }
  return true;
}

const normalized = (value: unknown) => typeof value === 'string' ? value.trim().toLowerCase() : '';
export const successful = (status: unknown) => ['paid', 'succeeded'].includes(normalized(status));
export const invoiceReference = (invoice: LagoInvoice) => {
  const id = invoice.lago_id ?? invoice.lagoId ?? invoice.id;
  return typeof id === 'string' ? id.trim() : '';
};

type Verification = { reason: string } | { method: PaymentMethod; transaction?: string; settledAt?: string };

/** Never infer a full invoice from an uncorroborated transaction amount. */
export function checkSettlement(invoice: LagoInvoice | undefined, existing: PaymentSummary | null,
  reference: string, amount: unknown, eventPayment?: Record<string, unknown>, mappedMethod?: string): Verification {
  const rows = invoice?.payments;
  if ((rows != null && (!Array.isArray(rows) || rows.length > 1)) || (Array.isArray(rows) && rows.length && !isRecord(rows[0]))) {
    return { reason: 'ambiguous-transactions' };
  }
  const embedded = isRecord(invoice?.payment) ? invoice.payment : undefined;
  const listed = Array.isArray(rows) ? rows[0] as Record<string, unknown> | undefined : undefined;
  if ((invoice?.payment != null && !embedded) || [eventPayment, embedded, listed].filter(Boolean).length > 1) {
    return { reason: 'ambiguous-transactions' };
  }
  const payment = eventPayment ?? embedded ?? listed;
  const payable = isRecord(payment?.payable) ? payment.payable : undefined;
  const ids = payment?.invoice_ids;
  if (!reference || reference.length > 256 || (invoice && invoiceReference(invoice) !== reference)
    || (payment?.payable_type != null && normalized(payment.payable_type) !== 'invoice')
    || (payment?.lago_payable_id != null && (typeof payment.lago_payable_id !== 'string' || payment.lago_payable_id.trim() !== reference))
    || (payable && invoiceReference(payable) && invoiceReference(payable) !== reference)
    || (ids != null && (!Array.isArray(ids) || ids.length !== 1 || ids[0] !== reference))) return { reason: 'invoice-conflict' };
  if (normalized(invoice?.status) === 'voided' && successful(invoice?.payment_status)) {
    return { reason: 'voided-success' };
  }
  if ((invoice?.payment_status !== undefined && !successful(invoice.payment_status))
    || (invoice?.status !== undefined && normalized(invoice.status) !== 'finalized' && !successful(invoice.status))
    || (payable?.payment_status !== undefined && !successful(payable.payment_status))
    || (payment?.payment_status !== undefined && !successful(payment.payment_status))
    || (payment?.status !== undefined && !successful(payment.status))) return { reason: 'status-conflict' };
  const currencies = [invoice?.currency, invoice?.amount_currency, payment?.currency, payment?.amount_currency, payable?.currency, payable?.amount_currency].filter(c => c !== undefined);
  if (!currencies.length || currencies.some(c => normalized(c) !== 'kes')) return { reason: 'invalid-currency' };
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 100 || amount > 100_000_000) return { reason: 'invalid-amount' };
  if (existing && (existing.isSimulated || existing.amountMinor !== amount)) return { reason: 'settlement-conflict' };
  // A successful-looking invoice is still not a confirmed settlement unless
  // the invoice totals prove a full payment. Keep these reporting reasons
  // distinct; none of them authorizes a balance change.
  const total = invoice?.total_amount_cents;
  const paid = invoice?.total_paid_amount_cents;
  if (normalized(invoice?.status) === 'finalized' && successful(invoice?.payment_status)
    && typeof total === 'number' && Number.isSafeInteger(total) && total > 0
    && typeof paid === 'number' && Number.isSafeInteger(paid)) {
    if (paid === 0) return { reason: 'zero-paid' };
    if (paid > total) return { reason: 'overpayment' };
    if (paid > 0 && paid < total) return { reason: 'partial-payment' };
  }
  if ((!existing && invoice?.total_amount_cents === undefined) || [invoice?.total_amount_cents, invoice?.total_paid_amount_cents,
    payment?.amount_cents, payable?.total_amount_cents, payable?.total_paid_amount_cents].some(v => v !== undefined && v !== amount)
    || (invoice?.payment_due_amount_cents !== undefined && invoice.payment_due_amount_cents !== 0)) return { reason: 'partial-payment' };
  const methods = new Set([mappedMethod, existing?.method]);
  for (const source of [invoice, payment, payable]) {
    if (!source) continue;
    for (const key of ['method','payment_method','payment_provider_type','provider_type','payment_method_type']) {
      const method = inferLagoInvoiceMethod({ method: source[key] });
      if (method) methods.add(method);
    }
  }
  methods.delete(undefined);
  if (methods.size > 1) return { reason: 'method-conflict' };
  const c2b = !payment && isSettledMpesaCredit({ webhook_type: 'invoice.payment_status_updated', invoice });
  if (c2b && existing?.method === 'card') return { reason: 'method-conflict' };
  const method = [...methods][0] ?? (c2b ? 'mpesa' : null);
  if (method !== 'card' && method !== 'mpesa') return { reason: 'missing-method' };
  const tx = payment?.lago_id ?? payment?.id ?? payment?.provider_payment_id;
  if (tx != null && (typeof tx !== 'string' || !tx.trim() || tx.length > 256)) return { reason: 'invalid-transaction' };
  return { method, transaction: typeof tx === 'string' ? tx.trim() : undefined,
    settledAt: normalizeLivePaymentCreatedAt(invoice?.paid_at) ?? normalizeLivePaymentCreatedAt(invoice?.payment_succeeded_at) ?? normalizeLivePaymentCreatedAt(payment?.paid_at)
      ?? normalizeLivePaymentCreatedAt(payment?.succeeded_at) };
}
