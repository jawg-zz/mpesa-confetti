import type { ShadowPaymentCandidate } from './shadow.repository';

/**
 * Pure mapper from a verified Lago event to a shadow-payment candidate.
 *
 * It never guesses: a non-success status, a missing/non-object invoice,
 * a missing provider reference, an invalid amount, a missing currency,
 * or an unsupported currency all yield an `ignored` result carrying a
 * machine-readable reason instead of a candidate. Currency must be
 * explicit: missing currency is ignored as `missing-currency` rather
 * than defaulting to KES, and only an explicit KES (case-insensitive,
 * trimmed) is mapped. `method` stays null unless a clear string
 * payment method is present on the event/invoice.
 */
export type LagoShadowMappingResult =
  | {
      kind: 'mapped';
      status: 'mapped';
      mapped: true;
      ignored: false;
      reason: null;
      candidate: ShadowPaymentCandidate;
      shadowPayment: ShadowPaymentCandidate;
      value: ShadowPaymentCandidate;
    }
  | {
      kind: 'ignored';
      status: 'ignored';
      mapped: false;
      ignored: true;
      reason: string;
      candidate: null;
      shadowPayment: null;
      value: null;
    };

export type ShadowMappingResult = LagoShadowMappingResult;
export type LagoShadowMapping = LagoShadowMappingResult;
export type MapLagoEventResult = LagoShadowMappingResult;

const MIN_AMOUNT_MINOR = 100;
const MAX_AMOUNT_MINOR = 100_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ignored(reason: string): LagoShadowMappingResult {
  return { kind: 'ignored', status: 'ignored', mapped: false, ignored: true, reason, candidate: null, shadowPayment: null, value: null };
}

function mapped(candidate: ShadowPaymentCandidate): LagoShadowMappingResult {
  return { kind: 'mapped', status: 'mapped', mapped: true, ignored: false, reason: null, candidate, shadowPayment: candidate, value: candidate };
}

function trimmedNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function extractInvoice(event: Record<string, unknown>): Record<string, unknown> | null {
  if (isRecord(event.invoice)) return event.invoice;
  const payment: unknown = event.payment;
  if (isRecord(payment) && isRecord(payment.payable)) return payment.payable;
  return null;
}

function paymentStatusOf(
  event: Record<string, unknown>,
  invoice: Record<string, unknown>,
): unknown {
  if (invoice.payment_status !== undefined) return invoice.payment_status;
  if (isRecord(event.payment) && event.payment.payment_status !== undefined) return event.payment.payment_status;
  if (event.payment_status !== undefined) return event.payment_status;
  return undefined;
}

function currencyOf(
  event: Record<string, unknown>,
  invoice: Record<string, unknown>,
): unknown {
  if (invoice.currency !== undefined) return invoice.currency;
  if (isRecord(event.payment) && event.payment.currency !== undefined) return event.payment.currency;
  if (event.currency !== undefined) return event.currency;
  return undefined;
}

function clearMethodOf(event: Record<string, unknown>, invoice: Record<string, unknown>): string | null {
  const candidates: unknown[] = [
    invoice.payment_method,
    invoice.method,
    isRecord(event.payment) ? event.payment.payment_method : undefined,
    isRecord(event.payment) ? event.payment.method : undefined,
    event.payment_method,
    event.method,
  ];
  for (const candidate of candidates) {
    const method = trimmedNonEmptyString(candidate);
    if (method !== null) return method;
  }
  return null;
}

export function mapLagoEventToShadowPayment(event: unknown): LagoShadowMappingResult {
  if (!isRecord(event)) return ignored('invalid-event');

  const invoice = extractInvoice(event);
  if (invoice === null) return ignored('missing-invoice');

  const rawStatus = paymentStatusOf(event, invoice);
  const status = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
  if (status !== 'succeeded' && status !== 'paid') return ignored('payment-not-succeeded');

  const providerReference = trimmedNonEmptyString(invoice.lago_id) ?? trimmedNonEmptyString(invoice.id);
  if (providerReference === null) return ignored('missing-provider-reference');

  const amount = invoice.total_amount_cents;
  if (
    typeof amount !== 'number'
    || !Number.isSafeInteger(amount)
    || amount < MIN_AMOUNT_MINOR
    || amount > MAX_AMOUNT_MINOR
  ) {
    return ignored('invalid-amount');
  }

  const rawCurrency = currencyOf(event, invoice);
  if (
    rawCurrency === undefined
    || rawCurrency === null
    || (typeof rawCurrency === 'string' && rawCurrency.trim() === '')
  ) {
    return ignored('missing-currency');
  }
  if (typeof rawCurrency !== 'string' || rawCurrency.trim().toUpperCase() !== 'KES') {
    return ignored('unsupported-currency');
  }

  const invoiceCustomer = isRecord(invoice.customer) ? invoice.customer : null;
  const eventCustomer = isRecord(event.customer) ? event.customer : null;
  const payerLabel = trimmedNonEmptyString(invoiceCustomer?.name) ?? trimmedNonEmptyString(eventCustomer?.name);

  const organizationId = stringOrNull(event.organization_id) ?? stringOrNull(invoice.organization_id);
  const eventType = stringOrNull(event.webhook_type) ?? stringOrNull(event.webhookType) ?? stringOrNull(invoice.webhook_type) ?? stringOrNull(invoice.webhookType);

  const candidate: ShadowPaymentCandidate = {
    provider: 'lago',
    providerReference,
    status: 'succeeded',
    method: clearMethodOf(event, invoice),
    amountMinor: amount,
    currency: 'KES',
    payerLabel,
    organizationId,
    eventType,
    sourceWebhookId: null,
  };
  return mapped(candidate);
}

export const mapLagoEvent = mapLagoEventToShadowPayment;
export const mapLagoShadowPayment = mapLagoEventToShadowPayment;
export const mapLagoInvoiceEvent = mapLagoEventToShadowPayment;
export const mapLagoEventToShadowCandidate = mapLagoEventToShadowPayment;
export const toShadowPaymentCandidate = mapLagoEventToShadowPayment;
