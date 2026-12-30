import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { realPaymentsEnabled, type RuntimeEnv } from '../config/runtime';
import type { PaymentEvents } from './events';
import { payerLabelFromInvoice, type LagoGatewayClient, type LagoInvoice } from './lago-gateway.client';
import type { LivePaymentProcessor } from './live-payment.processor';
import { DeliveryStore } from './delivery-store';
import { checkSettlement, invoiceReference, isSettledMpesaCredit, successful } from './settlement';
import { SettlementConflict, normalizeLivePaymentCreatedAt, type PaymentRepository } from './repository';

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
  delivery?: DeliveryStore;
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
    } catch {
      this.logger.error('Live payment processing tick failed');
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

type GatewayListCapable = Pick<LagoGatewayClient, 'listInvoices'> & Partial<Pick<LagoGatewayClient, 'getInvoice'>> & {
  listInvoicePage?(page: number): Promise<{ invoices: LagoInvoice[]; more: boolean; totalPages?: number; pageSize?: number }>;
};

// At most 16 detail reads per tick: 12 forward plus two each for head and overlap.
const DETAIL_LIMIT = 12;
class DetailUnavailable extends Error {}
type DetailBudget = { remaining: number; deferred: boolean; completed: Set<string> };

function needsCreditDetail(invoice: LagoInvoice, reference: string) {
  return invoice.lago_id === reference && invoice.invoice_type === 'credit' && invoice.status === 'finalized'
    && invoice.payment_status === 'succeeded' && invoice.currency === 'KES'
    && invoice.total_paid_amount_cents === invoice.total_amount_cents
    && (invoice.fees == null || (Array.isArray(invoice.fees) && !invoice.fees.length));
}

function creditEvidence(invoice: LagoInvoice) {
  return isSettledMpesaCredit({ webhook_type: 'invoice.payment_status_updated', invoice });
}

function verifyCreditDetail(listed: LagoInvoice, detail: LagoInvoice, reference: string,
  existing: Parameters<typeof checkSettlement>[1]): ReturnType<typeof checkSettlement> {
  if (!detail || detail.lago_id !== reference) return { reason: 'invoice-conflict' };
  const checked = checkSettlement(detail, existing, reference, listed.total_amount_cents);
  if ('reason' in checked) return checked;
  // Require independent C2B proof, then reject conflicting list evidence too.
  const corroborated = { ...listed, fees: detail.fees, customer: {
    billing_configuration: detail.customer?.billing_configuration, ...listed.customer,
  } };
  if (checked.method !== 'mpesa' || !creditEvidence(detail) || !creditEvidence(corroborated)) {
    return { reason: 'method-conflict' };
  }
  return checked;
}

/** Provider invoice time: prefer created_at, fall back to paid_at; invalid/future/absurd values are ignored (undefined). */
function invoiceCreatedAt(invoice: LagoInvoice): string | undefined {
  return normalizeLivePaymentCreatedAt(invoice.created_at) ?? normalizeLivePaymentCreatedAt(invoice.paid_at);
}

/** At most four 100-row reads per tick: the head, one overlapping page and forward progress. */
@Injectable()
export class LiveReconcileWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(LiveReconcileWorker.name);
  private readonly payments: PaymentRepository;
  private readonly events: PaymentEvents;
  private readonly gateway: GatewayListCapable;
  private readonly delivery: DeliveryStore;
  // Keep rejected details from monopolizing a dense page. Restarting only
  // replays reads; the durable page never advances past deferred work.
  private partialPage?: { page: number; completed: Set<string> };
  private readonly options?: LiveWorkerOptions;
  private timer: NodeJS.Timeout | null = null;
  private tickRunning = false;
  private inFlightTick: Promise<void> | null = null;

  constructor(payments: PaymentRepository, events: PaymentEvents, gateway: GatewayListCapable, options?: LiveWorkerOptions) {
    this.payments = payments;
    this.events = events;
    this.gateway = gateway;
    this.delivery = options?.delivery ?? new DeliveryStore();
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
    } catch {
      this.logger.error('Live payment reconciliation tick failed');
    }
  }

  async reconcileNow(): Promise<LiveReconcileResult> {
    const result: LiveReconcileResult = { listed: 0, created: 0, updated: 0, duplicates: 0, ignored: 0, errors: 0 };
    const checkpoint = await this.delivery.checkpoint();
    let forwardPage = checkpoint.page;
    let pageSize: number | undefined;
    let page = 1;
    let more = true;
    let fetching = false;
    let remainingDetails = DETAIL_LIMIT;
    let detailUnavailable = false;
    try {
      for (let remaining = 4; more && remaining > 0; remaining--) {
        fetching = true;
        const batch = this.gateway.listInvoicePage ? await this.gateway.listInvoicePage(page)
          : { invoices: await this.gateway.listInvoices(), more: false };
        // A different cap midway through a scan changes every page offset.
        if (page === 1) pageSize = batch.pageSize;
        else if (pageSize !== undefined && (batch.invoices.length > pageSize
          || (batch.pageSize !== undefined && batch.pageSize !== pageSize))) throw new Error('inconsistent-invoice-page-size');
        fetching = false;
        result.listed += batch.invoices.length;
        // A page number is only meaningful with the cap that produced it.
        // Reuse the fetched head as forward work on a reset, not as replay.
        if (page === 1 && forwardPage > 1 && (!pageSize || checkpoint.pageSize !== pageSize
          || (batch.totalPages !== undefined && forwardPage > batch.totalPages))) {
          forwardPage = 1;
          this.partialPage = undefined;
        }
        // Opportunistic head and overlap reads cannot consume forward capacity.
        const replay = page < forwardPage;
        const budget: DetailBudget = {
          remaining: replay ? 2 : remainingDetails, deferred: false,
          completed: !replay && this.partialPage?.page === page ? this.partialPage.completed : new Set(),
        };
        if (budget.completed.size) {
          const present = new Set(batch.invoices.map(invoiceReference));
          for (const ref of budget.completed) if (!present.has(ref)) budget.completed.delete(ref);
        }
        for (const invoice of batch.invoices) {
          try {
            await this.processInvoice(invoice, result, budget);
          } catch (error) {
            if (error instanceof DetailUnavailable) detailUnavailable = true;
            result.errors++;
          }
        }
        if (!replay) {
          remainingDetails = budget.remaining;
          if (budget.deferred || result.errors) {
            this.partialPage = { page, completed: budget.completed };
            break;
          }
          this.partialPage = undefined;
        }
        if (replay && !batch.more) {
          // The listing shrank after reading the head. Replay isn't a full scan.
          page = 1;
          this.partialPage = undefined;
          break;
        }
        more = batch.more;
        page = page === 1 ? Math.max(2, forwardPage - 1) : page + 1;
        if (result.errors) break;
      }
    } catch (error) {
      await this.delivery.finish(checkpoint, checkpoint.page, fetching ? 'gateway-error' : 'processing-error');
      throw error;
    }
    const outcome = detailUnavailable ? 'gateway-error' : result.errors ? 'processing-error' : more ? 'progress' : 'complete';
    await this.delivery.finish(checkpoint, more ? page : 1, outcome, pageSize);
    return result;
  }

  private async processInvoice(invoice: LagoInvoice, result: LiveReconcileResult, budget: DetailBudget) {
    if (!successful(invoice.payment_status ?? invoice.status)) { result.ignored++; return; }
    const reference = invoiceReference(invoice);
    const existing = reference ? await this.payments.findByProviderReference(reference) : null;
    const amount = invoice.total_amount_cents;
    let checked = checkSettlement(invoice, existing, reference, amount);
    if ('reason' in checked && checked.reason === 'missing-method' && !existing?.method) {
      // Never infer or backfill a historical success. Amount, currency and
      // settlement conflicts have already been checked and remain actionable.
      if (existing?.status === 'succeeded' && existing.currency === 'KES') {
        result.duplicates++;
        return;
      }
      if (this.gateway.getInvoice && needsCreditDetail(invoice, reference)) {
        if (budget.completed.has(reference)) { result.ignored++; return; }
        if (!budget.remaining) { budget.deferred = true; return; }
        budget.remaining--;
        let detail: LagoInvoice;
        try { detail = await this.gateway.getInvoice(reference); }
        catch { throw new DetailUnavailable(); }
        checked = verifyCreditDetail(invoice, detail, reference, existing);
        if ('reason' in checked) {
          await this.delivery.exception(reference, checked.reason);
          budget.completed.add(reference);
          result.ignored++;
          return;
        }
        invoice = detail;
      }
    }
    if ('reason' in checked) {
      await this.delivery.exception(reference, checked.reason);
      result.ignored++;
      return;
    }
    try {
      const createdAt = invoiceCreatedAt(invoice);
      const saved = await this.payments.upsertLivePayment({
        providerReference: reference, ...checked, source: 'reconciliation',
        amountMinor: invoice.total_amount_cents as number, status: 'succeeded',
        payerLabel: existing?.payerLabel ?? payerLabelFromInvoice(invoice), createdAt,
      });
      if (saved.created) result.created++;
      else if (saved.changed) result.updated++;
      else result.duplicates++;
      if (saved.created || saved.changed) this.publish(saved.payment);
      await this.delivery.exception(reference, null);
    } catch (error) {
      if (!(error instanceof SettlementConflict)) throw error;
      await this.delivery.exception(reference, 'settlement-conflict');
      result.ignored++;
    }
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
