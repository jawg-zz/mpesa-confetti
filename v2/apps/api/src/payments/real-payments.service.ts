import { checkSettlement } from './settlement';
import { SettlementConflict } from './repository';
import { BadGatewayException, BadRequestException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { realPaymentsEnabled, type RuntimeEnv } from '../config/runtime';
import type { AccessAttemptResult, SharedAccessLimiter } from '../auth/access-attempt-limiter';
import type { PaymentEvents } from './events';
import {
  LagoGatewayError,
  inferLagoInvoiceMethod,
  isRawMpesaPayerName,
  maskEmail,
  maskPhone,
  normalizeEmail,
  normalizeMpesaPhone,
  payerLabelFromInvoice,
  type LagoAddOn,
  type LagoCustomer,
  type LagoGatewayClient,
  type LagoInvoice,
  type LagoPaymentRequestResult,
} from './lago-gateway.client';
import type { PaymentRepository } from './repository';
import type { PaymentMethod } from '@confetti/contracts';

/**
 * Real-payment bridge service (legacy POST /api/pay parity).
 *
 * initiatePay validates the legacy body {method, amount (whole KES
 * integer 1..150000), phone?, email?}, creates the Lago customer /
 * add-on invoice / payment request through the injected gateway,
 * persists a LIVE pending payment (is_simulated=false) keyed by the
 * Lago invoice id, publishes it on SSE, and returns the
 * legacy-compatible checkout payload. pollPay re-reads the Lago
 * invoice and converges the live payment through the idempotent
 * upsert. Everything is gated by realPaymentsEnabled (404
 * real-payments-disabled) and initiation is rate-limited through the
 * shared limiter under key "pay:<clientKey>".
 */

export type LagoPromiseResult = LagoPaymentRequestResult;

export interface RealPaymentGateway {
  configured?: () => boolean;
  ensureCustomer(phone: string): Promise<LagoCustomer>;
  ensureCardCustomer(email: string): Promise<LagoCustomer>;
  ensureAddOn(): Promise<LagoAddOn>;
  createInvoice(externalCustomerId: string, amountMinor: number): Promise<LagoInvoice>;
  requestPayment(invoiceId: string): Promise<LagoPromiseResult>;
  getInvoice(invoiceId: string): Promise<LagoInvoice>;
  listInvoices(): Promise<LagoInvoice[]>;
}


export interface LegacyPayInput {
  method?: unknown;
  amount?: unknown;
  phone?: unknown;
  email?: unknown;
  [key: string]: unknown;
}

export interface NormalizedLegacyPayInput {
  method: PaymentMethod;
  amountKes: number;
  amountMinor: number;
  phone?: string;
  email?: string;
  payerLabel: string | null;
}

export interface InitiatePayResult {
  checkoutRequestID: string;
  method: PaymentMethod;
  paybill: string | null;
  accountReference: string;
  customerMessage: string;
  paymentUrl: string | null;
}

export interface PollPayResult {
  status: 'confirmed' | 'pending' | 'failed';
  checkoutRequestID: string;
  method: PaymentMethod;
  amount: number | null;
  amountMinor: number | null;
  paybill: string | null;
  accountReference: string;
  customerMessage: string;
  paymentUrl: string | null;
}

export interface RealPaymentsServiceOptions {
  env?: RuntimeEnv;
  enabled?: boolean | (() => boolean);
}

export const MAX_LEGACY_AMOUNT_KES = 150_000;

/** 429 error carrying retryAfterSeconds for the controller header. */
export class PayRateLimitedError extends HttpException {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    const seconds = Math.max(1, Math.floor(retryAfterSeconds) || 1);
    super({ error: 'pay-rate-limited', message: 'Too many payment initiation attempts. Try again later.', retryAfterSeconds: seconds }, 429);
    this.retryAfterSeconds = seconds;
    (this as unknown as Record<string, unknown>).retryAfterSeconds = seconds;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseWholeKesAmount(value: unknown): number | null {
  let amount: number;
  if (typeof value === 'number') {
    amount = value;
  } else if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    amount = Number(value.trim());
  } else {
    return null;
  }
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > MAX_LEGACY_AMOUNT_KES) return null;
  return amount;
}

/**
 * Validate + normalize a legacy pay body. Pure: throws
 * BadRequestException with a stable error code, or returns the
 * normalized input (canonical phone, lower-cased email, minor units).
 */
export function validateLegacyPayInput(input: unknown): NormalizedLegacyPayInput {
  if (!isRecord(input)) {
    throw new BadRequestException({ error: 'invalid-payment', message: 'Provide a valid method, amount, and matching contact detail.' });
  }
  const methodRaw = typeof input.method === 'string' ? input.method.trim().toLowerCase() : '';
  if (methodRaw !== 'mpesa' && methodRaw !== 'card') {
    throw new BadRequestException({ error: 'invalid-payment', message: 'Method must be mpesa or card.' });
  }
  const amountKes = parseWholeKesAmount(input.amount);
  if (amountKes === null) {
    throw new BadRequestException({ error: 'invalid-payment', message: 'Amount must be a whole-KES integer between 1 and 150000.' });
  }
  const amountMinor = amountKes * 100;
  if (methodRaw === 'mpesa') {
    const phone = normalizeMpesaPhone(input.phone);
    if (!phone) {
      throw new BadRequestException({ error: 'invalid-phone', message: 'A valid M-Pesa phone number is required.' });
    }
    return { method: 'mpesa', amountKes, amountMinor, phone, payerLabel: maskPhone(phone) };
  }
  const email = normalizeEmail(input.email);
  if (!email) {
    throw new BadRequestException({ error: 'invalid-email', message: 'A valid email address is required for card payments.' });
  }
  return { method: 'card', amountKes, amountMinor, email, payerLabel: maskEmail(email) };
}

export const normalizeLegacyPayInput = validateLegacyPayInput;

export function publicPaybill(env: RuntimeEnv | null | undefined = process.env): string | null {
  const value = (env ?? process.env).MPESA_SHORTCODE?.trim();
  return value ? value : null;
}

/** Public GET /api/config payload. No secrets. */
export function publicPayConfig(env: RuntimeEnv | null | undefined = process.env): {
  merchant: string;
  paybill: string;
  realPayments: boolean;
  sandbox: boolean;
} {
  const source = env ?? process.env;
  const real = realPaymentsEnabled(source);
  return {
    merchant: source.MERCHANT_NAME?.trim() || 'Spidmax',
    paybill: source.MPESA_SHORTCODE?.trim() || '615395',
    realPayments: real,
    sandbox: !real,
  };
}

function invoiceIdOf(invoice: LagoInvoice): string | null {
  const raw = invoice.lago_id ?? invoice.lagoId ?? invoice.id;
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return null;
}

function invoiceStatusOf(invoice: LagoInvoice): string {
  const raw = invoice.payment_status ?? invoice.status;
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function validInvoiceAmountMinor(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 100 && value <= 100_000_000 ? value : null;
}

function paymentUrlOf(result: LagoPaymentRequestResult | null | undefined): string | null {
  if (!result || typeof result !== 'object') return null;
  const nested = isRecord(result.invoice_payment_details) ? result.invoice_payment_details : null;
  if (typeof nested?.payment_url === 'string' && nested.payment_url) return nested.payment_url;
  if (typeof nested?.paymentUrl === 'string' && nested.paymentUrl) return nested.paymentUrl;
  if (typeof result.payment_url === 'string' && result.payment_url) return result.payment_url;
  if (typeof result.paymentUrl === 'string' && result.paymentUrl) return result.paymentUrl;
  return null;
}

function gatewayFailure(error: unknown): HttpException {
  if (error instanceof HttpException) return error;
  const code = error instanceof LagoGatewayError ? error.code : undefined;
  return new BadGatewayException({
    error: 'lago-gateway-error',
    ...(code ? { code } : {}),
    message: 'Lago payment gateway request failed.',
  });
}

@Injectable()
export class RealPaymentsService {
  private readonly payments: PaymentRepository;
  private readonly events: PaymentEvents;
  private readonly gateway: RealPaymentGateway;
  private readonly limiter: SharedAccessLimiter;
  private readonly options: RealPaymentsServiceOptions;

  constructor(
    payments: PaymentRepository,
    events: PaymentEvents,
    gateway: RealPaymentGateway | LagoGatewayClient,
    limiter: SharedAccessLimiter,
    options: RealPaymentsServiceOptions = {},
  ) {
    this.payments = payments;
    this.events = events;
    this.gateway = gateway as RealPaymentGateway;
    this.limiter = limiter;
    this.options = options;
  }

  private enabled(): boolean {
    if (typeof this.options.enabled === 'function') return this.options.enabled();
    if (typeof this.options.enabled === 'boolean') return this.options.enabled;
    return realPaymentsEnabled(this.options.env ?? process.env);
  }

  private env(): RuntimeEnv {
    return this.options.env ?? process.env;
  }

  private assertEnabled(): void {
    if (!this.enabled()) throw new NotFoundException({ error: 'real-payments-disabled' });
  }

  async initiatePay(input: unknown, clientKey: string): Promise<InitiatePayResult> {
    this.assertEnabled();

    const attempt: AccessAttemptResult = await this.limiter.tryAcquire(`pay:${clientKey?.trim() ? clientKey.trim() : 'unknown'}`);
    if (!attempt.allowed) throw new PayRateLimitedError(attempt.retryAfterSeconds);

    const validated = validateLegacyPayInput(input);

    let invoice: LagoInvoice;
    let paymentRequest: LagoPaymentRequestResult;
    try {
      if (typeof this.gateway.configured === 'function' && !this.gateway.configured()) {
        throw new LagoGatewayError(0, 'lago-not-configured', 'Lago gateway is not configured.');
      }
      const customer = validated.method === 'mpesa'
        ? await this.gateway.ensureCustomer(validated.phone as string)
        : await this.gateway.ensureCardCustomer(validated.email as string);
      const externalCustomerId =
        (typeof customer.external_id === 'string' && customer.external_id) ||
        (typeof (customer as Record<string, unknown>).externalId === 'string'
          ? String((customer as Record<string, unknown>).externalId)
          : validated.method === 'mpesa'
            ? `confetti-${validated.phone}`
            : '');
      await this.gateway.ensureAddOn();
      invoice = await this.gateway.createInvoice(externalCustomerId, validated.amountMinor);
      const invoiceId = invoiceIdOf(invoice);
      if (!invoiceId) throw new LagoGatewayError(0, 'lago-invalid-response', 'Lago gateway returned an invoice without an id.');
      paymentRequest = await this.gateway.requestPayment(invoiceId);
    } catch (error) {
      throw gatewayFailure(error);
    }

    const invoiceId = invoiceIdOf(invoice) as string;
    const payment = await this.payments.createLivePending({
      providerReference: invoiceId,
      method: validated.method,
      amountMinor: validated.amountMinor,
      payerLabel: validated.payerLabel,
    });
    this.publish(payment);

    const paybill = publicPaybill(this.env());
    return {
      checkoutRequestID: invoiceId,
      method: validated.method,
      paybill,
      accountReference: typeof invoice.number === 'string' && invoice.number ? invoice.number : invoiceId,
      customerMessage: validated.method === 'mpesa'
        ? 'Check your phone and enter your M-Pesa PIN to complete payment.'
        : 'Complete your card payment to finish checkout.',
      paymentUrl: paymentUrlOf(paymentRequest),
    };
  }

  async pollPay(id: string): Promise<PollPayResult> {
    this.assertEnabled();
    const checkoutRequestID = typeof id === 'string' ? id.trim() : '';
    if (!checkoutRequestID) throw new BadRequestException({ error: 'invalid-payment', message: 'A payment id is required.' });

    let invoice: LagoInvoice;
    try {
      if (typeof this.gateway.configured === 'function' && !this.gateway.configured()) {
        throw new LagoGatewayError(0, 'lago-not-configured', 'Lago gateway is not configured.');
      }
      invoice = await this.gateway.getInvoice(checkoutRequestID);
    } catch (error) {
      throw gatewayFailure(error);
    }

    const status = invoiceStatusOf(invoice);
    const local = typeof this.payments.findByProviderReference === 'function'
      ? await this.payments.findByProviderReference(checkoutRequestID)
      : null;
    const checked = checkSettlement(invoice, local, checkoutRequestID, invoice.total_amount_cents);
    const method = local?.method ?? inferLagoInvoiceMethod(invoice) ?? ('method' in checked ? checked.method : null);
    if (!method || invoiceIdOf(invoice) !== checkoutRequestID) throw new BadGatewayException({ error: 'unverified-invoice' });
    const localLabel = local?.payerLabel && !isRawMpesaPayerName(local.payerLabel) ? local.payerLabel : null;
    const payerLabel = localLabel ?? payerLabelFromInvoice(invoice);
    const invoiceAmount = validInvoiceAmountMinor(invoice.total_amount_cents);
    const amountMinor = invoiceAmount ?? local?.amountMinor ?? null;
    const accountReference = typeof invoice.number === 'string' && invoice.number ? invoice.number : checkoutRequestID;
    const paymentUrl = paymentUrlOf(invoice as unknown as LagoPaymentRequestResult);
    const paybill = publicPaybill(this.env());

    const base = {
      checkoutRequestID: invoiceIdOf(invoice) ?? checkoutRequestID,
      method,
      amount: amountMinor === null ? null : Math.floor(amountMinor / 100),
      amountMinor,
      paybill,
      accountReference,
      paymentUrl,
    };

    if (status === 'succeeded' || status === 'paid') {
      if ('reason' in checked || invoiceAmount === null) throw new BadGatewayException({ error: 'unverified-invoice' });
      try {
        const upserted = await this.payments.upsertLivePayment({
          providerReference: checkoutRequestID, ...checked, source: 'poll', amountMinor: invoiceAmount, status: 'succeeded', payerLabel,
        });
        if (upserted.created || upserted.changed) this.publish(upserted.payment);
      } catch (error) {
        if (error instanceof SettlementConflict) throw new BadGatewayException({ error: 'unverified-invoice' });
        throw error;
      }
      return { status: 'confirmed', ...base, customerMessage: 'Payment confirmed.' };
    }

    if (status === 'failed' || status === 'failure' || status === 'cancelled' || status === 'canceled') {
      if (local && invoiceAmount === local.amountMinor && invoice.currency === 'KES' && amountMinor !== null) {
        const upserted = await this.payments.upsertLivePayment({
          providerReference: checkoutRequestID,
          method,
          amountMinor,
          status: 'failed',
          payerLabel,
        });
        if (upserted.created || upserted.changed) this.publish(upserted.payment);
      }
      return { status: 'failed', ...base, customerMessage: 'Payment failed.' };
    }

    return { status: 'pending', ...base, customerMessage: 'Payment pending confirmation.' };
  }

  private publish(payment: Parameters<PaymentEvents['publish']>[0]): void {
    try { this.events?.publish?.(payment); } catch { /* live row already persisted */ }
  }
}

export { RealPaymentsService as RealPaymentService };
