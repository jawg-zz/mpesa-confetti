import { createHash } from 'node:crypto';

/**
 * Lago payment-gateway client (real-payment bridge).
 *
 * Legacy parity contract (see the real-payments service for the
 * public HTTP shape):
 * - base URL taken from LAGO_URL (default https://api-pay.spidmax.win)
 *   with trailing slashes and a trailing "/api" stripped;
 * - bearer auth from LAGO_API_KEY (never logged or returned);
 * - LAGO_ADD_ON_CODE defaults to "confetti-payment";
 * - M-Pesa customers are keyed by external_id "confetti-<phone>"
 *   (canonical 254... phone), card customers by a hashed-email
 *   external_id so raw emails never become provider identifiers;
 * - invoices carry fees with unit_amount_cents; requestPayment
 *   yields a payment_url; 422 value_already_exist refetches the
 *   customer by external_id.
 *
 * All network access goes through an injectable fetchImpl (global
 * fetch by default) with an AbortSignal-backed timeout, so tests use
 * fakes and no real Lago endpoint is ever called in tests/smoke.
 */

export const DEFAULT_LAGO_BASE_URL = 'https://api-pay.spidmax.win';
export const DEFAULT_LAGO_ADD_ON_CODE = 'confetti-payment';
export const DEFAULT_LAGO_TIMEOUT_MS = 10_000;

export interface LagoFetchResponseLike {
  ok?: boolean;
  status?: number;
  json?: () => Promise<unknown>;
  text?: () => Promise<string>;
}

export interface LagoFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export type LagoFetchImpl = (url: string, init?: LagoFetchInit) => Promise<LagoFetchResponseLike>;

export interface LagoGatewayOptions {
  baseUrl?: string;
  LAGO_URL?: string;
  apiKey?: string;
  LAGO_API_KEY?: string;
  addOnCode?: string;
  LAGO_ADD_ON_CODE?: string;
  fetchImpl?: LagoFetchImpl;
  fetch?: LagoFetchImpl;
  timeoutMs?: number;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface LagoCustomer {
  lago_id?: string;
  lagoId?: string;
  external_id?: string;
  externalId?: string;
  [key: string]: unknown;
}

export interface LagoAddOn {
  code?: string;
  lago_id?: string;
  [key: string]: unknown;
}

export interface LagoInvoice {
  lago_id?: string;
  lagoId?: string;
  id?: string;
  number?: string | null;
  status?: string;
  payment_status?: string;
  total_amount_cents?: unknown;
  created_at?: string;
  paid_at?: string | null;
  currency?: string;
  payment_url?: string | null;
  customer?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface LagoPaymentRequestResult {
  payment_url?: string | null;
  paymentUrl?: string | null;
  invoice_payment_details?: LagoPaymentRequestResult | null;
  lago_id?: string;
  id?: string;
  [key: string]: unknown;
}

/** Typed gateway failure. Never carries the API key or request headers. */
export class LagoGatewayError extends Error {
  readonly status: number;
  readonly code: string;
  readonly errorMessage: string;
  readonly details?: unknown;

  constructor(status: number, code: string, errorMessage: string, details?: unknown) {
    super(errorMessage);
    this.name = 'LagoGatewayError';
    this.status = status;
    this.code = code;
    this.errorMessage = errorMessage;
    this.details = details;
  }
}

export const LagoError = LagoGatewayError;
export type LagoGatewayClientError = LagoGatewayError;

/** Strip trailing slashes and one trailing "/api" segment from a Lago base URL. */
export function normalizeLagoBaseUrl(value: string | undefined | null): string {
  const raw = (value ?? '').trim();
  const fallback = DEFAULT_LAGO_BASE_URL;
  let url = (raw || fallback).replace(/\/+$/, '');
  if (url.endsWith('/api')) url = url.slice(0, -'/api'.length).replace(/\/+$/, '');
  return url || fallback;
}

export const resolveLagoBaseUrl = normalizeLagoBaseUrl;

/**
 * Normalize an M-Pesa phone to canonical 254[17]XXXXXXXX, accepting
 * legacy forms: 07.../01..., 2547.../2541..., bare 7.../1..., and
 * "+254 ..." spellings (spaces/dashes/parentheses ignored).
 * Returns null for anything else.
 */
export function normalizeMpesaPhone(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let cleaned = value.trim().replace(/[\s()-]/g, '');
  if (cleaned.startsWith('+')) cleaned = cleaned.slice(1);
  if (!/^\d+$/.test(cleaned)) return null;
  if (/^254[17]\d{8}$/.test(cleaned)) return cleaned;
  if (/^0[17]\d{8}$/.test(cleaned)) return `254${cleaned.slice(1)}`;
  if (/^[17]\d{8}$/.test(cleaned)) return `254${cleaned}`;
  return null;
}

export const normalizePhone = normalizeMpesaPhone;

export function isValidMpesaPhone(value: unknown): boolean {
  return normalizeMpesaPhone(value) !== null;
}

/** "+254 7••• •••678" style masked label; never exposes the full number. */
export function maskPhone(value: unknown): string | null {
  const phone = normalizeMpesaPhone(value);
  if (!phone) return null;
  return `+254 ${phone[3]}••• •••${phone.slice(-3)}`;
}

export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

export function isValidEmail(value: unknown): boolean {
  return normalizeEmail(value) !== null;
}

/** Masked email label such as "a•••@example.test". */
export function maskEmail(value: unknown): string | null {
  const email = normalizeEmail(value);
  if (!email) return null;
  const [local, domain] = email.split('@');
  const first = local.charAt(0) || '*';
  return `${first}•••@${domain}`;
}

/** Stable hashed external_id for card customers (raw email is never used). */
export function cardCustomerExternalId(email: unknown): string | null {
  const normalized = normalizeEmail(email);
  if (!normalized) return null;
  const hash = createHash('sha256').update(normalized).digest('hex');
  return `confetti-card-${hash.slice(0, 16)}`;
}

export const hashedEmailExternalId = cardCustomerExternalId;
export const emailExternalId = cardCustomerExternalId;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizedMethodAlias(value: unknown): 'mpesa' | 'card' | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (normalized === 'mpesa') return 'mpesa';
  if (normalized === 'card' || normalized === 'creditcard' || normalized === 'debitcard') return 'card';
  return null;
}

function methodFromCandidate(candidate: unknown): 'mpesa' | 'card' | null {
  const direct = normalizedMethodAlias(candidate);
  if (direct) return direct;
  if (!isRecord(candidate)) return null;
  const fields: unknown[] = [
    candidate.payment_provider_type,
    candidate.provider_type,
    candidate.payment_provider_code,
    candidate.provider_code,
    candidate.payment_provider_name,
    candidate.provider_name,
    candidate.payment_method_type,
    candidate.provider_method_type,
    candidate.method_type,
    candidate.type,
    candidate.method,
    candidate.payment_type,
    candidate.payment_method,
    candidate.name,
    candidate.code,
  ];
  for (const field of fields) {
    const method = normalizedMethodAlias(field);
    if (method) return method;
  }
  return null;
}

/** Infer a clear mpesa/card method from an invoice-like record, else null. */
export function inferLagoInvoiceMethod(invoice: unknown): 'mpesa' | 'card' | null {
  if (!isRecord(invoice)) return null;
  const payment = isRecord(invoice.payment) ? invoice.payment : null;
  const candidates: unknown[] = [
    invoice.payment_method,
    invoice.method,
    payment?.payment_method,
    payment?.method,
    invoice.payment_provider_type,
    invoice.provider_type,
  ];
  for (const candidate of candidates) {
    const method = methodFromCandidate(candidate);
    if (method) return method;
  }
  return null;
}

export const inferInvoiceMethod = inferLagoInvoiceMethod;

/** True for legacy M-Pesa customer names embedding a raw phone ("M-Pesa 2547..."). */
export function isRawMpesaPayerName(value: unknown): boolean {
  return typeof value === 'string' && /^M-Pesa\s+\+?\d[\d\s]*$/.test(value.trim());
}

export const isMpesaPhonePayerName = isRawMpesaPayerName;

/** Legacy-format payer label for an invoice: customer name, else masked contact. */
export function payerLabelFromInvoice(invoice: unknown): string | null {
  if (!isRecord(invoice)) return null;
  const customer = isRecord(invoice.customer) ? invoice.customer : null;
  const rawName = typeof customer?.name === 'string' ? customer.name.trim() : '';
  const name = rawName && !isRawMpesaPayerName(rawName) ? rawName : '';
  if (name) return name;
  const maskedEmail = maskEmail(customer?.email);
  if (maskedEmail) return maskedEmail;
  const maskedPhone = maskPhone(customer?.phone);
  if (maskedPhone) return maskedPhone;
  const directName = typeof invoice.payer === 'string' ? invoice.payer.trim() : '';
  return directName || null;
}

export const payerLabelForInvoice = payerLabelFromInvoice;

function unwrap(body: unknown, key: string): Record<string, unknown> {
  if (isRecord(body) && isRecord(body[key])) return body[key] as Record<string, unknown>;
  if (isRecord(body)) return body;
  return {};
}

function errorDetails(status: number, body: unknown): { code: string; message: string; details?: unknown } {
  const fallbackCode = status === 422 ? 'unprocessable-entity' : 'lago-request-failed';
  const fallbackMessage = 'Lago gateway request failed.';
  if (!isRecord(body)) return { code: fallbackCode, message: fallbackMessage };
  const nested = isRecord(body.error) ? body.error : null;
  const details = body.error_details ?? body.details ?? body.errors ?? undefined;
  const codeRaw =
    nested?.code ?? body.code ?? nested?.type ?? body.type ?? null;
  const messageRaw =
    nested?.message ?? body.message ?? body.error_message ?? nested?.error_message ??
    (typeof body.error === 'string' ? body.error : null);
  return {
    code: typeof codeRaw === 'string' && codeRaw.trim() ? codeRaw.trim() : fallbackCode,
    message: typeof messageRaw === 'string' && messageRaw.trim() ? messageRaw.trim() : fallbackMessage,
    details,
  };
}

function isValueAlreadyExist(error: LagoGatewayError): boolean {
  if (error.status !== 422) return false;
  let detailsText = '';
  try { detailsText = error.details !== undefined ? JSON.stringify(error.details) : ''; } catch { detailsText = ''; }
  return (
    error.code === 'value_already_exist' ||
    error.errorMessage.includes('value_already_exist') ||
    detailsText.includes('value_already_exist') ||
    error.errorMessage.toLowerCase().includes('already exist')
  );
}

export class LagoGatewayClient {
  readonly baseUrl: string;
  readonly addOnCode: string;
  readonly timeoutMs: number;
  private readonly apiKey: string;
  private readonly fetchImpl: LagoFetchImpl;

  constructor(options: LagoGatewayOptions = {}) {
    const env = options.env ?? process.env;
    this.baseUrl = normalizeLagoBaseUrl(options.baseUrl ?? options.LAGO_URL ?? env.LAGO_URL);
    this.apiKey = (options.apiKey ?? options.LAGO_API_KEY ?? env.LAGO_API_KEY ?? '').trim();
    this.addOnCode = (options.addOnCode ?? options.LAGO_ADD_ON_CODE ?? env.LAGO_ADD_ON_CODE ?? '').trim() || DEFAULT_LAGO_ADD_ON_CODE;
    const timeout = options.timeoutMs ?? DEFAULT_LAGO_TIMEOUT_MS;
    this.timeoutMs = Number.isFinite(timeout) && timeout > 0 ? Math.floor(timeout) : DEFAULT_LAGO_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? options.fetch ?? (((url: string, init?: LagoFetchInit) => fetch(url, init)) as LagoFetchImpl);
  }

  configured(): boolean {
    return Boolean(this.apiKey) && Boolean(this.baseUrl);
  }

  async ensureCustomer(phone: unknown): Promise<LagoCustomer> {
    const normalized = normalizeMpesaPhone(phone);
    if (!normalized) throw new LagoGatewayError(400, 'invalid-phone', 'A valid M-Pesa phone number is required.');
    const externalId = `confetti-${normalized}`;
    const customer = await this.createCustomer({
      external_id: externalId,
      name: `M-Pesa ${normalized}`,
      phone: normalized,
      currency: 'KES',
      billing_configuration: {
        payment_provider: 'mpesa',
        payment_provider_code: 'mpesa',
        provider_customer_id: normalized,
        sync_with_provider: true,
      },
    });
    return { ...customer, external_id: typeof customer.external_id === 'string' ? customer.external_id : externalId };
  }

  async ensureCardCustomer(email: unknown): Promise<LagoCustomer> {
    const normalizedEmail = normalizeEmail(email);
    const externalId = cardCustomerExternalId(normalizedEmail);
    if (!normalizedEmail || !externalId) throw new LagoGatewayError(400, 'invalid-email', 'A valid email address is required.');
    const customer = await this.createCustomer({
      external_id: externalId,
      name: `Card ${normalizedEmail}`,
      email: normalizedEmail,
      currency: 'KES',
      billing_configuration: {
        payment_provider: 'paystack',
        payment_provider_code: 'paystack',
        provider_customer_id: externalId,
        sync_with_provider: true,
      },
    });
    return { ...customer, external_id: typeof customer.external_id === 'string' ? customer.external_id : externalId };
  }

  async ensureAddOn(): Promise<LagoAddOn> {
    try {
      const body = await this.request<unknown>('POST', '/add_ons', {
        add_on: {
          name: 'Confetti Payment',
          code: this.addOnCode,
          amount_cents: 100,
          amount_currency: 'KES',
        },
      });
      return unwrap(body, 'add_on') as LagoAddOn;
    } catch (error) {
      if (error instanceof LagoGatewayError && error.status === 422) {
        return { code: this.addOnCode };
      }
      throw error;
    }
  }

  async createInvoice(externalCustomerId: string, amountMinor: number): Promise<LagoInvoice> {
    if (!externalCustomerId || !externalCustomerId.trim()) {
      throw new LagoGatewayError(400, 'invalid-customer', 'An external customer id is required to create an invoice.');
    }
    if (!Number.isSafeInteger(amountMinor) || amountMinor < 100 || amountMinor > 100_000_000) {
      throw new LagoGatewayError(400, 'invalid-amount', 'Invoice amount must be a valid minor-unit amount.');
    }
    const body = await this.request<unknown>('POST', '/invoices', {
      invoice: {
        external_customer_id: externalCustomerId.trim(),
        currency: 'KES',
        fees: [{ add_on_code: this.addOnCode, quantity: 1, unit_amount_cents: amountMinor }],
      },
    });
    return unwrap(body, 'invoice') as LagoInvoice;
  }

  async requestPayment(invoiceId: string): Promise<LagoPaymentRequestResult> {
    if (!invoiceId || !String(invoiceId).trim()) {
      throw new LagoGatewayError(400, 'invalid-invoice', 'An invoice id is required to request payment.');
    }
    const body = await this.request<unknown>('POST', `/invoices/${encodeURIComponent(String(invoiceId).trim())}/payment_url`, {});
    if (isRecord(body) && isRecord(body.invoice_payment_details)) {
      return body.invoice_payment_details as LagoPaymentRequestResult;
    }
    const unwrapped = isRecord(body) && isRecord(body.payment) ? (body.payment as Record<string, unknown>) : unwrap(body, 'invoice');
    return unwrapped as LagoPaymentRequestResult;
  }

  async getInvoice(invoiceId: string): Promise<LagoInvoice> {
    if (!invoiceId || !String(invoiceId).trim()) {
      throw new LagoGatewayError(400, 'invalid-invoice', 'An invoice id is required.');
    }
    const body = await this.request<unknown>('GET', `/invoices/${encodeURIComponent(String(invoiceId).trim())}`);
    return unwrap(body, 'invoice') as LagoInvoice;
  }

  async listInvoicePage(page: number) {
    if (!Number.isSafeInteger(page) || page < 1) throw new Error('invalid-page');
    const body = await this.request<unknown>('GET', `/invoices?per_page=100&page=${page}`);
    if (!isRecord(body) || !Array.isArray(body.invoices) || body.invoices.length > 100
      || !body.invoices.every(isRecord) || !isRecord(body.meta)) throw new Error('invalid-invoice-page');
    const invoices = body.invoices, meta = body.meta;
    const totalPages = meta.total_pages;
    if (meta.current_page !== page || typeof totalPages !== 'number' || !Number.isSafeInteger(totalPages)
      || totalPages < 0 || page > Math.max(1, totalPages)) throw new Error('invalid-invoice-page');
    const more = page < totalPages;
    if (('next_page' in meta && meta.next_page !== (more ? page + 1 : null))
      || ('prev_page' in meta && meta.prev_page !== (page === 1 ? null : page - 1))
      || (!invoices.length && (more || page !== 1)) || (invoices.length && !totalPages)) {
      throw new Error('invalid-invoice-page');
    }
    // Lago may cap per_page below the requested 100. Validate the implied
    // page size against total_count, including a short final page.
    let pageSize = more ? invoices.length : undefined;
    if ('total_count' in meta) {
      const count = meta.total_count;
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) throw new Error('invalid-invoice-page');
      if (page > 1 && !more) pageSize = (count - invoices.length) / (page - 1);
      if (pageSize === undefined ? count !== invoices.length
        : !Number.isInteger(pageSize) || pageSize < invoices.length || pageSize > 100 || Math.ceil(count / pageSize) !== totalPages) {
        throw new Error('invalid-invoice-page');
      }
    }
    return { invoices: invoices as LagoInvoice[], more, totalPages, pageSize };
  }

  async listInvoices(): Promise<LagoInvoice[]> {
    const body = await this.request<unknown>('GET', '/invoices?per_page=100');
    if (Array.isArray(body)) return body as LagoInvoice[];
    if (isRecord(body) && Array.isArray(body.invoices)) return body.invoices as LagoInvoice[];
    if (isRecord(body) && isRecord(body.invoice)) return [body.invoice as LagoInvoice];
    return [];
  }

  /** Alias matching the legacy plural naming. */
  async getCustomerByExternalId(externalId: string): Promise<LagoCustomer> {
    const body = await this.request<unknown>('GET', `/customers/${encodeURIComponent(externalId)}`);
    return unwrap(body, 'customer') as LagoCustomer;
  }

  private async createCustomer(customer: Record<string, unknown>): Promise<LagoCustomer> {
    try {
      const body = await this.request<unknown>('POST', '/customers', { customer });
      return unwrap(body, 'customer') as LagoCustomer;
    } catch (error) {
      if (error instanceof LagoGatewayError && isValueAlreadyExist(error)) {
        const externalId = String(customer.external_id ?? '');
        const existing = await this.getCustomerByExternalId(externalId);
        return { ...existing, external_id: typeof existing.external_id === 'string' ? existing.external_id : externalId };
      }
      throw error;
    }
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (!this.apiKey) {
      throw new LagoGatewayError(0, 'lago-not-configured', 'Lago gateway is not configured.');
    }
    const url = `${this.baseUrl}/api/v1${path.startsWith('/') ? path : `/${path}`}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: 'application/json',
    };
    const init: LagoFetchInit = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    const controller = new AbortController();
    init.signal = controller.signal;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new LagoGatewayError(0, 'lago-timeout', 'Lago gateway request timed out.'));
      }, this.timeoutMs);
    });

    let response: LagoFetchResponseLike | undefined;
    try {
      const responsePromise = Promise.resolve().then(() => this.fetchImpl(url, init));
      response = await Promise.race([responsePromise, timeoutPromise]);
    } catch (error) {
      if (error instanceof LagoGatewayError) throw error;
      if (timedOut || (error instanceof Error && error.name === 'AbortError')) {
        throw new LagoGatewayError(0, 'lago-timeout', 'Lago gateway request timed out.');
      }
      throw new LagoGatewayError(0, 'lago-request-failed', 'Lago gateway request failed.');
    } finally {
      if (!response && timer) clearTimeout(timer);
    }

    const status = typeof response?.status === 'number' ? response.status : response?.ok ? 200 : 500;
    const ok = typeof response?.ok === 'boolean' ? response.ok : status >= 200 && status < 300;
    let parsed: unknown = null;
    if (typeof response?.json === 'function') {
      try {
        parsed = await Promise.race([response.json(), timeoutPromise]);
      } catch {
        parsed = null;
      }
    } else if (typeof response?.text === 'function') {
      try {
        const text = await Promise.race([response.text(), timeoutPromise]);
        parsed = text ? (JSON.parse(text) as unknown) : null;
      } catch {
        parsed = null;
      }
    }
    if (timer) clearTimeout(timer);
    if (timedOut) throw new LagoGatewayError(0, 'lago-timeout', 'Lago gateway request timed out.');
    if (!ok) {
      const { code, message, details } = errorDetails(status, parsed);
      throw new LagoGatewayError(status, code, message, details);
    }
    return parsed as T;
  }
}

export function createLagoGatewayClient(options: LagoGatewayOptions = {}): LagoGatewayClient {
  return new LagoGatewayClient(options);
}

export { LagoGatewayClient as LagoClient };
