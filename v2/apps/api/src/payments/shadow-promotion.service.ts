import { randomUUID } from 'node:crypto';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { PaymentMethod, PaymentSummary } from '@confetti/contracts';
import type { PaymentRepository } from './repository';
import type { ShadowPaymentRepository, ShadowPaymentSummary } from './shadow.repository';

export type ShadowReconciliationCategory = 'promoted' | 'blocked' | 'matched' | 'conflict' | 'promotable';

/** Allowlisted fields only: never a raw webhook payload. */
export interface ShadowReconciliationRow {
  shadowId: string;
  providerReference: string;
  category: ShadowReconciliationCategory;
  reason: string | null;
  method: string | null;
  amountMinor: number;
  currency: string;
  paymentId: string | null;
  promotedAt: string | null;
  promotedPaymentId: string | null;
}

export interface ShadowReconciliationReport {
  total: number;
  promoted: number;
  blocked: number;
  matched: number;
  conflict: number;
  promotable: number;
  rows: ShadowReconciliationRow[];
}

export interface ShadowPromotionResult {
  shadowId: string;
  paymentId: string | null;
  providerReference: string;
}

export class ShadowPromotionNotFoundError extends NotFoundException {
  readonly statusCode = 404;
  readonly code = 'shadow-payment-not-found';
  constructor(message = 'Shadow payment not found.') {
    super(message);
    this.message = message;
  }
}

export class ShadowPromotionConflictError extends ConflictException {
  readonly statusCode = 409;
  readonly code: string;
  readonly category: 'blocked' | 'conflict';
  readonly reason: string;
  constructor(category: 'blocked' | 'conflict', reason: string, message: string) {
    super(message);
    this.message = message;
    this.category = category;
    this.reason = reason;
    this.code = category === 'blocked' ? 'shadow-promotion-blocked' : 'shadow-promotion-conflict';
  }
}

type ValidatedShadow = {
  method: PaymentMethod;
  providerReference: string;
  amountMinor: number;
};

function validateShadow(shadow: ShadowPaymentSummary): ValidatedShadow | { reason: string } {
  const providerReference = typeof shadow.providerReference === 'string' ? shadow.providerReference.trim() : '';
  if (providerReference === '') return { reason: 'missing-provider-reference' };
  if (String(shadow.status ?? '').trim().toLowerCase() !== 'succeeded') return { reason: 'invalid-status' };
  const rawMethod = typeof shadow.method === 'string' ? shadow.method.trim().toLowerCase() : '';
  if (rawMethod === '') return { reason: 'missing-method' };
  if (rawMethod !== 'mpesa' && rawMethod !== 'card') return { reason: 'invalid-method' };
  if (!Number.isSafeInteger(shadow.amountMinor) || shadow.amountMinor < 100 || shadow.amountMinor > 100_000_000) {
    return { reason: 'invalid-amount' };
  }
  const rawCurrency = typeof shadow.currency === 'string' ? shadow.currency.trim().toUpperCase() : '';
  if (rawCurrency === '') return { reason: 'missing-currency' };
  if (rawCurrency !== 'KES') return { reason: 'invalid-currency' };
  return { method: rawMethod, providerReference, amountMinor: shadow.amountMinor };
}

function matchesLivePayment(live: PaymentSummary, validated: ValidatedShadow): boolean {
  const liveReference = (live as { providerReference?: unknown }).providerReference;
  if (typeof liveReference === 'string' && liveReference.trim() !== '' && liveReference.trim() !== validated.providerReference) {
    return false;
  }
  return String(live.status ?? '').trim().toLowerCase() === 'succeeded'
    && Number(live.amountMinor) === validated.amountMinor
    && String(live.currency ?? '').trim().toUpperCase() === 'KES'
    && String(live.method ?? '').trim().toLowerCase() === validated.method;
}

/**
 * Flag-gated reconciliation and promotion of shadow payments into the
 * live payments table. This service depends only on the shadow and
 * payment repositories: it never publishes SSE payment events, so a
 * promotion is invisible to the real-time feed (and to the
 * simulated-only UI, which filters on isSimulated).
 */
@Injectable()
export class ShadowPromotionService {
  constructor(
    private readonly shadows: ShadowPaymentRepository,
    private readonly payments: PaymentRepository,
  ) {}

  async reconcile(limit = 1000): Promise<ShadowReconciliationReport> {
    const effectiveLimit = Number.isFinite(limit) ? Math.min(1000, Math.max(0, Math.floor(limit))) : 1000;
    const shadows = await this.shadows.list(effectiveLimit);
    const report: ShadowReconciliationReport = {
      total: shadows.length,
      promoted: 0,
      blocked: 0,
      matched: 0,
      conflict: 0,
      promotable: 0,
      rows: [],
    };
    for (const shadow of shadows) {
      const row: ShadowReconciliationRow = {
        shadowId: shadow.id,
        providerReference: shadow.providerReference,
        category: 'promotable',
        reason: null,
        method: shadow.method ?? null,
        amountMinor: shadow.amountMinor,
        currency: shadow.currency,
        paymentId: null,
        promotedAt: shadow.promotedAt ?? null,
        promotedPaymentId: shadow.promotedPaymentId ?? null,
      };
      if (shadow.promotedAt != null || shadow.promotedPaymentId != null) {
        row.category = 'promoted';
        row.paymentId = shadow.promotedPaymentId ?? null;
      } else {
        const validated = validateShadow(shadow);
        if ('reason' in validated) {
          row.category = 'blocked';
          row.reason = validated.reason;
        } else {
          const live = await this.payments.findByProviderReference(validated.providerReference);
          if (live && matchesLivePayment(live, validated)) {
            row.category = 'matched';
            row.paymentId = live.id;
          } else if (live) {
            row.category = 'conflict';
            row.reason = 'live-payment-differs';
            row.paymentId = live.id;
          } else {
            row.category = 'promotable';
          }
        }
      }
      report[row.category] += 1;
      report.rows.push(row);
    }
    return report;
  }

  async promote(shadowId: string): Promise<ShadowPromotionResult> {
    const shadow = await this.shadows.get(shadowId);
    if (!shadow) throw new ShadowPromotionNotFoundError();
    if (shadow.promotedAt != null || shadow.promotedPaymentId != null) {
      let paymentId = shadow.promotedPaymentId ?? null;
      if (!paymentId) {
        const reference = typeof shadow.providerReference === 'string' ? shadow.providerReference.trim() : '';
        const live = reference ? await this.payments.findByProviderReference(reference) : null;
        paymentId = live?.id ?? null;
      }
      return { shadowId: shadow.id, paymentId, providerReference: shadow.providerReference };
    }
    const validated = validateShadow(shadow);
    if ('reason' in validated) {
      throw new ShadowPromotionConflictError('blocked', validated.reason, `Shadow payment promotion blocked: ${validated.reason}.`);
    }
    const existing = await this.payments.findByProviderReference(validated.providerReference);
    if (existing) {
      if (!matchesLivePayment(existing, validated)) {
        throw new ShadowPromotionConflictError('conflict', 'live-payment-differs', 'Shadow payment promotion conflict: existing live payment differs.');
      }
      await this.shadows.markPromoted(shadow.id, existing.id);
      return { shadowId: shadow.id, paymentId: existing.id, providerReference: shadow.providerReference };
    }
    const inserted = await this.payments.insertPromoted({
      id: randomUUID(),
      method: validated.method,
      amountMinor: validated.amountMinor,
      currency: 'KES',
      payerLabel: shadow.payerLabel ?? null,
      providerReference: validated.providerReference,
    });
    // A concurrent promotion may have inserted the live payment first;
    // insertPromoted then returns that row. Only mark this shadow
    // promoted when the returned payment is an exact match.
    if (!matchesLivePayment(inserted, validated)) {
      throw new ShadowPromotionConflictError('conflict', 'live-payment-differs', 'Shadow payment promotion conflict: existing live payment differs.');
    }
    await this.shadows.markPromoted(shadow.id, inserted.id);
    return { shadowId: shadow.id, paymentId: inserted.id, providerReference: shadow.providerReference };
  }
}
