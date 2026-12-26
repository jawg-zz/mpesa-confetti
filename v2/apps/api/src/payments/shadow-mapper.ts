import type { ShadowPaymentCandidate } from './shadow.repository';

/**
 * Pure mapper from a verified Lago event to a shadow-payment candidate.
 *
 * It never guesses: a non-success status, a missing/non-object invoice
 * (or a payment that cannot stand in for one), a missing provider
 * reference, an invalid amount, a missing currency, or an unsupported
 * currency all yield an `ignored` result carrying a machine-readable
 * reason instead of a candidate. Currency must be explicit: missing
 * currency is ignored as `missing-currency` rather than defaulting to
 * KES, and only an explicit KES (case-insensitive, trimmed) is mapped.
 *
 * Real `payment.succeeded` events carry a `payment` object (with
 * `payment_status`, `amount_cents`, `amount_currency`,
 * `lago_payable_id`/`invoice_ids`, and an object `payment_method`);
 * legacy payloads may carry `event.invoice` or `event.payment.payable`
 * instead. The payment object is the actual payment, so its status,
 * amount, and currency are preferred over the invoice's, while the
 * invoice/payable remains the provider-reference source when present.
 * `method` is normalized to `mpesa`/`card` only from a clear alias;
 * unknown or missing values (including a bare stripe/unknown provider)
 * leave it null so promotion stays blocked.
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

function isValidAmountMinor(value: unknown): value is number {
  return (
    typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= MIN_AMOUNT_MINOR
    && value <= MAX_AMOUNT_MINOR
  );
}

/**
 * The payment stands in for the invoice only when it is payable by an
 * invoice: `payable_type` absent or `Invoice` (case/whitespace aside).
 * Any other present payable_type (or a non-string one) is not eligible.
 */
function isInvoicePayableType(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'string') return false;
  return value.trim().toLowerCase().replace(/[^a-z0-9]/g, '') === 'invoice';
}

interface ExtractedSource {
  source: Record<string, unknown>;
  /** True when `source` is event.payment itself (no invoice/payable). */
  usingPaymentAsSource: boolean;
}

function extractSource(event: Record<string, unknown>): ExtractedSource | null {
  if (isRecord(event.invoice)) return { source: event.invoice, usingPaymentAsSource: false };
  const payment: unknown = event.payment;
  if (isRecord(payment) && isRecord(payment.payable)) {
    return { source: payment.payable, usingPaymentAsSource: false };
  }
  // No invoice/payable: the payment itself may be the source when it
  // names the payable invoice via a non-empty string lago_payable_id.
  if (
    isRecord(payment)
    && trimmedNonEmptyString(payment.lago_payable_id) !== null
    && isInvoicePayableType(payment.payable_type)
  ) {
    return { source: payment, usingPaymentAsSource: true };
  }
  return null;
}

function paymentStatusOf(
  event: Record<string, unknown>,
  invoice: Record<string, unknown>,
): unknown {
  // The payment's normalized status wins when present; only then fall
  // back to the invoice status, then a top-level event status.
  if (isRecord(event.payment) && event.payment.payment_status !== undefined) {
    return event.payment.payment_status;
  }
  if (invoice.payment_status !== undefined) return invoice.payment_status;
  if (event.payment_status !== undefined) return event.payment_status;
  return undefined;
}

function currencyOf(
  event: Record<string, unknown>,
  invoice: Record<string, unknown>,
): unknown {
  if (isRecord(event.payment) && event.payment.amount_currency !== undefined) {
    return event.payment.amount_currency;
  }
  if (invoice.currency !== undefined) return invoice.currency;
  if (event.currency !== undefined) return event.currency;
  // Legacy fallback only: a plain payment.currency (the shape used
  // before amount_currency existed) when nothing above is present.
  if (isRecord(event.payment) && event.payment.currency !== undefined) {
    return event.payment.currency;
  }
  return undefined;
}

/**
 * Normalizes one string candidate by lowercasing and stripping
 * non-alphanumerics, then maps only the clear aliases: every mpesa
 * spelling (mpesa / m-pesa / m_pesa / ...) to `mpesa`, and the card
 * spellings (card / creditcard / debitcard) to `card`. Anything else
 * -- `stripe`, an unknown provider, free text -- is not a method.
 */
function normalizedMethod(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (normalized === 'mpesa') return 'mpesa';
  if (normalized === 'card' || normalized === 'creditcard' || normalized === 'debitcard') return 'card';
  return null;
}

/**
 * Extracts a method from a `payment_method` object by inspecting its
 * provider type/code/name and its method/type string fields, in that
 * order. Unknown values (e.g. a bare `stripe` provider with no clear
 * type) do not abort the search and are never guessed into a method;
 * `provider_method_id` is an opaque identifier and is never inspected.
 * Returns null when no field carries a clear mpesa/card alias.
 */
function methodFromPaymentMethodObject(value: Record<string, unknown>): string | null {
  const candidates: unknown[] = [
    value.payment_provider_type,
    value.provider_type,
    value.payment_provider_code,
    value.provider_code,
    value.payment_provider_name,
    value.provider_name,
    value.payment_method_type,
    value.provider_method_type,
    value.payment_provider_method_type,
    value.method_type,
    value.payment_provider_method_code,
    value.provider_method_code,
    value.type,
    value.method,
    value.payment_type,
    value.payment_method,
    value.name,
    value.code,
  ];
  for (const candidate of candidates) {
    const method = normalizedMethod(candidate);
    if (method !== null) return method;
  }
  return null;
}

function methodFromCandidate(candidate: unknown): string | null {
  if (typeof candidate === 'string') return normalizedMethod(candidate);
  if (isRecord(candidate)) return methodFromPaymentMethodObject(candidate);
  return null;
}

function clearMethodOf(event: Record<string, unknown>, invoice: Record<string, unknown>): string | null {
  // Existing field precedence is kept; each candidate may now be a
  // string or a payment_method object, and a candidate with no clear
  // alias yields null for that candidate rather than a guessed method.
  const candidates: unknown[] = [
    invoice.payment_method,
    invoice.method,
    isRecord(event.payment) ? event.payment.payment_method : undefined,
    isRecord(event.payment) ? event.payment.method : undefined,
    event.payment_method,
    event.method,
  ];
  for (const candidate of candidates) {
    const method = methodFromCandidate(candidate);
    if (method !== null) return method;
  }
  return null;
}

export function mapLagoEventToShadowPayment(event: unknown): LagoShadowMappingResult {
  if (!isRecord(event)) return ignored('invalid-event');

  const extracted = extractSource(event);
  if (extracted === null) return ignored('missing-invoice');
  // `invoice` is the source record: event.invoice, payment.payable, or
  // (when neither exists) event.payment itself.
  const invoice = extracted.source;

  const rawStatus = paymentStatusOf(event, invoice);
  const status = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
  if (status !== 'succeeded' && status !== 'paid') return ignored('payment-not-succeeded');

  const providerReference = extracted.usingPaymentAsSource
    ? trimmedNonEmptyString(invoice.lago_payable_id)
    : (trimmedNonEmptyString(invoice.lago_id) ?? trimmedNonEmptyString(invoice.id));
  if (providerReference === null) return ignored('missing-provider-reference');

  // The actual payment amount wins when event.payment carries a safe
  // integer amount_cents in range. When event.payment is an object with
  // an amount_cents property present at all (even null/string/zero/too
  // large), it must be valid -- there is no fallback to the invoice
  // total. Only when event.payment is absent or lacks amount_cents may
  // invoice.total_amount_cents be used.
  const paymentRecord = isRecord(event.payment) ? event.payment : null;
  let amount: unknown;
  if (
    paymentRecord !== null
    && Object.prototype.hasOwnProperty.call(paymentRecord, 'amount_cents')
  ) {
    if (!isValidAmountMinor(paymentRecord.amount_cents)) {
      return ignored('invalid-amount');
    }
    amount = paymentRecord.amount_cents;
  } else {
    amount = invoice.total_amount_cents;
  }
  if (!isValidAmountMinor(amount)) {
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
