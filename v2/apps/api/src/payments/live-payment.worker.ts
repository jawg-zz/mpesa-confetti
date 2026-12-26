import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { realPaymentsEnabled, type RuntimeEnv } from '../config/runtime';
import type { PaymentEvents } from './events';
import { inferLagoInvoiceMethod, payerLabelFromInvoice, type LagoGatewayClient, type LagoInvoice } from './lago-gateway.client';
import type { LivePaymentProcessor } from './live-payment.processor';
import { normalizeLivePaymentCreatedAt, type PaymentRepository } from './repository';

export const LIVE_POLL_ENV = 'CONFETTI_V2_LIVE_POLL_MS';
export const LIVE_POLL_DEFAULT_MS = 2000;
export const LIVE_RECONCILE_ENV = 'CONFETTI_V2_LIVE_RECONCILE_MS';
export const LIVE_RECONCILE_DEFAULT_MS = 300_000;
export const LIVE_RECONCILE_MIN_MS = 30_000;

export interface LiveWorkerOptions {
  env?: RuntimeEnv;
  memoryStorage?: boolean;
  pollMs?: number;
  reconcileMs?: number;
}

function envOf(options?: LiveWorkerOptions): RuntimeEnv {
  return options?.env ?? process.env;
}

function isMemoryStorage(options: LiveWorkerOptions | undefined): boolean {
  if (typeof options?.memoryStorage === 'boolean') return options.memoryStorage;
  return envOf(options).CONFETTI_V2_STORAGE === 'memory';
}

/** Live workers run only in real-payment mode outside the memory adapter (tests/smoke never start them unless explicitly enabled with a fake gateway). */
export function isLivePaymentWorkerEnabled(options?: LiveWorkerOptions): boolean {
  return realPaymentsEnabled(envOf(options)) && !isMemoryStorage(options);
}

export const isLiveWorkerEnabled = isLivePaymentWorkerEnabled;

/** Resolve the live-inbox poll interval: default 2000ms, clamped 100..60000ms. */
export function resolveLivePollMs(raw: string | undefined = process.env[LIVE_POLL_ENV]): number {
  if (raw === undefined || raw.trim() === '') return LIVE_POLL_DEFAULT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return LIVE_POLL_DEFAULT_MS;
  return Math.min(60_000, Math.max(100, Math.floor(parsed)));
}

export const resolveLivePaymentPollMs = resolveLivePollMs;

/** Resolve the reconcile interval: default 300000ms, minimum 30000ms. */
export function resolveLiveReconcileMs(raw: string | undefined = process.env[LIVE_RECONCILE_ENV]): number {
  if (raw === undefined || raw.trim() === '') return LIVE_RECONCILE_DEFAULT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return LIVE_RECONCILE_DEFAULT_MS;
  return Math.max(LIVE_RECONCILE_MIN_MS, Math.floor(parsed));
}

export const resolveLiveReconcileIntervalMs = resolveLiveReconcileMs;

/**
 * Background processor for verified Lago inbox events into LIVE
 * payments. Registered (by module.ts) only when real payments are
 * enabled at boot, and starts only when realPaymentsEnabled &&
 * !memoryStorage. Polls every CONFETTI_V2_LIVE_POLL_MS (default
 * 2000ms), never overlaps ticks, unrefs its timer, and stops (and
 * awaits any in-flight tick) on module destroy.
 */
@Injectable()
export class LivePaymentWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(LivePaymentWorker.name);
  private readonly processor: Pick<LivePaymentProcessor, 'processPending'>;
  private readonly options?: LiveWorkerOptions;
  private timer: NodeJS.Timeout | null = null;
  private tickRunning = false;
  private inFlightTick: Promise<void> | null = null;

  constructor(processor: LivePaymentProcessor, options?: LiveWorkerOptions) {
    this.processor = processor;
    this.options = options;
  }

  onApplicationBootstrap(): void {
    if (!isLivePaymentWorkerEnabled(this.options)) return;
    if (this.timer) return;
    const pollMs = this.options?.pollMs ?? resolveLivePollMs(envOf(this.options)[LIVE_POLL_ENV]);
    void this.tick();
    this.timer = setInterval(() => { void this.tick(); }, pollMs);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const inFlight = this.inFlightTick;
    if (inFlight) {
      try { await inFlight; } catch { /* tick() already logs */ }
    }
  }

  tick(): Promise<void> {
    if (this.tickRunning) return this.inFlightTick ?? Promise.resolve();
    this.tickRunning = true;
    const promise = this.runTick().finally(() => {
      this.tickRunning = false;
      this.inFlightTick = null;
    });
    this.inFlightTick = promise;
    return promise;
  }

  private async runTick(): Promise<void> {
    try {
      await this.processor.processPending(20);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const stack = error instanceof Error ? error.stack : undefined;
      this.logger.error(`Live payment processing tick failed: ${message}${stack ? `\n${stack}` : ''}`, stack);
    }
  }
}

export interface LiveReconcileResult {
  listed: number;
  created: number;
  updated: number;
  duplicates: number;
  ignored: number;
  errors: number;
}

type GatewayListCapable = Pick<LagoGatewayClient, 'listInvoices'>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invoiceListFrom(value: unknown): LagoInvoice[] {
  if (Array.isArray(value)) return value as LagoInvoice[];
  if (isRecord(value) && Array.isArray(value.invoices)) return value.invoices as LagoInvoice[];
  return [];
}

function invoiceStatus(invoice: LagoInvoice): string {
  const raw = invoice.payment_status ?? invoice.status;
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

/** Provider invoice time: prefer created_at, fall back to paid_at; invalid/future/absurd values are ignored (undefined). */
function invoiceCreatedAt(invoice: LagoInvoice): string | undefined {
  return normalizeLivePaymentCreatedAt(invoice.created_at) ?? normalizeLivePaymentCreatedAt(invoice.paid_at);
}

function validAmountMinor(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 100 && value <= 100_000_000 ? value : null;
}

/**
 * Reconciles Lago invoices into live payments: every
 * CONFETTI_V2_LIVE_RECONCILE_MS (default 300000, minimum 30000) it
 * lists invoices and upserts missing succeeded invoices (KES only,
 * valid amount, providerReference = invoice lago_id, method inferred
 * or mpesa, legacy-format payer label) as live payments, publishing
 * SSE only for newly created/changed rows. Idempotent by
 * provider_reference, so re-running never duplicates. Starts only
 * when realPaymentsEnabled && !memoryStorage, unrefs its timer, and
 * stops on module destroy. Never runs in tests/smoke unless enabled.
 */
@Injectable()
export class LiveReconcileWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(LiveReconcileWorker.name);
  private readonly payments: PaymentRepository;
  private readonly events: PaymentEvents;
  private readonly gateway: GatewayListCapable;
  private readonly options?: LiveWorkerOptions;
  private timer: NodeJS.Timeout | null = null;
  private tickRunning = false;
  private inFlightTick: Promise<void> | null = null;

  constructor(payments: PaymentRepository, events: PaymentEvents, gateway: GatewayListCapable, options?: LiveWorkerOptions) {
    this.payments = payments;
    this.events = events;
    this.gateway = gateway;
    this.options = options;
  }

  onApplicationBootstrap(): void {
    if (!isLivePaymentWorkerEnabled(this.options)) return;
    if (this.timer) return;
    const reconcileMs = this.options?.reconcileMs ?? resolveLiveReconcileMs(envOf(this.options)[LIVE_RECONCILE_ENV]);
    void this.tick();
    this.timer = setInterval(() => { void this.tick(); }, reconcileMs);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const inFlight = this.inFlightTick;
    if (inFlight) {
      try { await inFlight; } catch { /* tick() already logs */ }
    }
  }

  tick(): Promise<void> {
    if (this.tickRunning) return this.inFlightTick ?? Promise.resolve();
    this.tickRunning = true;
    const promise = this.runTick().finally(() => {
      this.tickRunning = false;
      this.inFlightTick = null;
    });
    this.inFlightTick = promise;
    return promise;
  }

  private async runTick(): Promise<void> {
    try {
      await this.reconcileNow();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const stack = error instanceof Error ? error.stack : undefined;
      this.logger.error(`Live payment reconciliation tick failed: ${message}${stack ? `\n${stack}` : ''}`, stack);
    }
  }

  async reconcileNow(): Promise<LiveReconcileResult> {
    const result: LiveReconcileResult = { listed: 0, created: 0, updated: 0, duplicates: 0, ignored: 0, errors: 0 };
    const listed = invoiceListFrom(await this.gateway.listInvoices());
    result.listed = listed.length;

    for (const invoice of listed) {
      try {
        const providerReferenceRaw = invoice.lago_id ?? invoice.lagoId ?? invoice.id;
        const providerReference = typeof providerReferenceRaw === 'string' && providerReferenceRaw.trim()
          ? providerReferenceRaw.trim()
          : typeof providerReferenceRaw === 'number' ? String(providerReferenceRaw) : null;
        if (!providerReference) { result.ignored += 1; continue; }

        const status = invoiceStatus(invoice);
        if (status !== 'succeeded' && status !== 'paid') { result.ignored += 1; continue; }

        const currencyRaw = invoice.currency ?? (invoice as Record<string, unknown>).amount_currency;
        if (currencyRaw !== undefined && currencyRaw !== null && !(typeof currencyRaw === 'string' && currencyRaw.trim().toUpperCase() === 'KES')) {
          result.ignored += 1;
          continue;
        }

        const amountMinor = validAmountMinor(invoice.total_amount_cents);
        if (amountMinor === null) { result.ignored += 1; continue; }

        const existing = typeof this.payments.findByProviderReference === 'function'
          ? await this.payments.findByProviderReference(providerReference)
          : null;
        const method = existing?.method ?? inferLagoInvoiceMethod(invoice) ?? 'mpesa';
        const payerLabel = existing?.payerLabel ?? payerLabelFromInvoice(invoice);
        const createdAt = invoiceCreatedAt(invoice);
        const upserted = await this.payments.upsertLivePayment({
          providerReference,
          method,
          amountMinor,
          status: 'succeeded',
          payerLabel,
          ...(createdAt !== undefined ? { createdAt } : {}),
        });
        if (upserted.created) {
          result.created += 1;
          this.publish(upserted.payment);
        } else if (upserted.changed) {
          result.updated += 1;
          this.publish(upserted.payment);
        } else {
          result.duplicates += 1;
        }
      } catch {
        result.errors += 1;
      }
    }
    return result;
  }

  /** Alias for reconcileNow(). */
  async reconcile(): Promise<LiveReconcileResult> {
    return this.reconcileNow();
  }

  private publish(payment: Parameters<PaymentEvents['publish']>[0]): void {
    try { this.events?.publish?.(payment); } catch { /* row already persisted */ }
  }
}

export { LiveReconcileWorker as LiveReconciliationWorker };
