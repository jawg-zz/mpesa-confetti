import { Injectable } from '@nestjs/common';
import { MAX_PROCESSING_ATTEMPTS, type WebhookInboxRepository } from '../webhooks/repository';
import type { PaymentEvents } from './events';
import { mapLagoEvent } from './shadow-mapper';
import { isRawMpesaPayerName, maskEmail, maskPhone, normalizeEmail, normalizeMpesaPhone } from './lago-gateway.client';
import { normalizeLivePaymentCreatedAt, type PaymentRepository } from './repository';

export interface LivePaymentProcessResult {
  claimed: number;
  created: number;
  duplicates: number;
  ignored: number;
  errors: number;
}

export type ProcessLivePendingResult = LivePaymentProcessResult;

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const trimmed = message.trim();
  return (trimmed === '' ? 'live-payment-processing-error' : trimmed).slice(0, 500);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// A customer default is not transaction evidence. Use it only for the
// verified, fully settled C2B credit invoice without a separate transaction.
function isSettledMpesaCredit(payload: unknown): boolean {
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

/** Provider invoice time from a verified event payload; first valid source wins, invalid/future/absurd values are ignored. */
function createdAtFromPayload(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const candidates: unknown[] = [
    isRecord(payload.invoice) ? payload.invoice.created_at : undefined,
    isRecord(payload.payment) && isRecord(payload.payment.payable) ? payload.payment.payable.created_at : undefined,
    isRecord(payload.payment) ? payload.payment.created_at : undefined,
  ];
  for (const candidate of candidates) {
    const normalized = normalizeLivePaymentCreatedAt(candidate);
    if (normalized !== undefined) return normalized;
  }
  return undefined;
}

/** Masked payer label from a verified event when the mapper found no name. */
function payerLabelFromPayload(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const sources: Record<string, unknown>[] = [];
  if (isRecord(payload.invoice)) sources.push(payload.invoice);
  if (isRecord(payload.payment) && isRecord(payload.payment.payable)) sources.push(payload.payment.payable);
  if (isRecord(payload.customer)) sources.push(payload);
  for (const source of sources) {
    const customer = isRecord(source.customer) ? source.customer : isRecord(payload.customer) ? payload.customer : null;
    const rawName = typeof customer?.name === 'string' ? customer.name.trim() : '';
    const name = rawName && !isRawMpesaPayerName(rawName) ? rawName : '';
    if (name) return name;
    const email = maskEmail(customer?.email);
    if (email) return email;
    const phone = normalizeMpesaPhone(customer?.phone) ?? normalizeMpesaPhone(source.phone);
    if (phone) return maskPhone(phone);
    if (customer?.email !== undefined) {
      const normalized = normalizeEmail(customer.email);
      if (normalized) return maskEmail(normalized);
    }
  }
  return null;
}

/**
 * Live counterpart of the shadow processor: verified Lago inbox
 * events become LIVE payments (is_simulated=false) in production
 * real-payment mode, never shadow rows. Mapping reuses
 * mapLagoEvent from the shadow mapper for succeeded events, and
 * additionally requires a clear method and a valid amount.
 * Idempotent by provider_reference via upsertLivePayment: a row is
 * created/transitioned at most once and SSE is published only for a
 * newly created or changed live payment, so re-processing (or a
 * duplicate event for the same invoice) is a no-op duplicate.
 * Inbox results keep the established shape values:
 * "live-payment-created" | "duplicate" | "ignored:<reason>".
 */
@Injectable()
export class LivePaymentProcessor {
  private readonly failureAttempts = new Map<string, number>();

  constructor(
    private readonly inbox: WebhookInboxRepository,
    private readonly payments: PaymentRepository,
    private readonly events: PaymentEvents,
  ) {}

  async processPending(limit = 20): Promise<LivePaymentProcessResult> {
    const effectiveLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 20;
    const counts: LivePaymentProcessResult = { claimed: 0, created: 0, duplicates: 0, ignored: 0, errors: 0 };
    const claimedRows = await this.inbox.claimPending(effectiveLimit);
    counts.claimed = claimedRows.length;

    for (const row of claimedRows) {
      try {
        const mapping = mapLagoEvent(row.payload);
        if (mapping.kind === 'ignored') {
          await this.inbox.markProcessed(row.id, `ignored:${mapping.reason}`, mapping.reason);
          counts.ignored += 1;
          continue;
        }
        const candidate = mapping.candidate;
        if (candidate.status !== 'succeeded') {
          await this.inbox.markProcessed(row.id, 'ignored:payment-not-succeeded', 'payment-not-succeeded');
          counts.ignored += 1;
          continue;
        }
        let resolvedMethod = candidate.method;
        if (!resolvedMethod && isSettledMpesaCredit(row.payload)) {
          const existing = await this.payments.findByProviderReference(candidate.providerReference);
          if (!existing || existing.method === 'mpesa') resolvedMethod = 'mpesa';
        }
        if (!resolvedMethod) {
          await this.inbox.markProcessed(row.id, 'ignored:missing-method', 'missing-method');
          counts.ignored += 1;
          continue;
        }
        if (!Number.isSafeInteger(candidate.amountMinor) || candidate.amountMinor < 100 || candidate.amountMinor > 100_000_000) {
          await this.inbox.markProcessed(row.id, 'ignored:invalid-amount', 'invalid-amount');
          counts.ignored += 1;
          continue;
        }
        const method = resolvedMethod === 'card' ? 'card' : 'mpesa';
        const candidateLabel = candidate.payerLabel && !isRawMpesaPayerName(candidate.payerLabel) ? candidate.payerLabel : null;
        const payerLabel = candidateLabel ?? payerLabelFromPayload(row.payload);
        const createdAt = createdAtFromPayload(row.payload);
        const upserted = await this.payments.upsertLivePayment({
          providerReference: candidate.providerReference,
          method,
          amountMinor: candidate.amountMinor,
          status: 'succeeded',
          payerLabel,
          ...(createdAt !== undefined ? { createdAt } : {}),
        });
        if (upserted.created || upserted.changed) {
          this.publish(upserted.payment);
          await this.inbox.markProcessed(row.id, 'live-payment-created', null);
          counts.created += 1;
        } else {
          await this.inbox.markProcessed(row.id, 'duplicate', null);
          counts.duplicates += 1;
        }
      } catch (error) {
        counts.errors += 1;
        try {
          await this.recordProcessingFailure(row.id, (row as { attempts?: unknown }).attempts, errorMessage(error));
        } catch {
          // Never throw for an individual bad row.
        }
      }
    }
    return counts;
  }

  /** Alias for processPending(). */
  async process(limit = 20): Promise<LivePaymentProcessResult> {
    return this.processPending(limit);
  }

  private publish(payment: Parameters<PaymentEvents['publish']>[0]): void {
    try {
      this.events?.publish?.(payment);
    } catch {
      // The live row is already persisted; a subscriber failure must
      // not turn a successful upsert into a processing error.
    }
  }

  private async recordProcessingFailure(id: number | string, attemptsValue: unknown, message: string): Promise<void> {
    const candidate = this.inbox as unknown as Record<string, unknown>;
    for (const name of ['markFailed', 'recordFailure', 'recordProcessingFailure', 'markProcessingFailed'] as const) {
      const method = candidate[name];
      if (typeof method === 'function') {
        await (method as (rowId: number | string, error?: string | null) => Promise<void>).call(this.inbox, id, message);
        return;
      }
    }
    const claimedAttempts = typeof attemptsValue === 'number' && Number.isFinite(attemptsValue) ? attemptsValue : null;
    const tracked = (this.failureAttempts.get(String(id)) ?? 0) + 1;
    this.failureAttempts.set(String(id), tracked);
    if ((claimedAttempts ?? tracked) >= MAX_PROCESSING_ATTEMPTS) {
      this.failureAttempts.delete(String(id));
      await this.inbox.markProcessed(id, 'error', message);
    }
  }
}

export { LivePaymentProcessor as LivePaymentProcessorService };
export { LivePaymentProcessor as LivePaymentsProcessor };
