import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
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
  constructor(category: 'blocked' | 'conflict', reason: string, message: string, code?: string) {
    super(message);
    this.message = message;
    this.category = category;
    this.reason = reason;
    this.code = code ?? (category === 'blocked' ? 'shadow-promotion-blocked' : 'shadow-promotion-conflict');
  }
}

export class ShadowMethodCorrectionBadRequestError extends BadRequestException {
  readonly statusCode = 400;
  readonly code: string;
  constructor(code: string, message: string) {
    super({ error: code, message });
    this.code = code;
    this.message = message;
  }
}

type ValidatedShadow = {
  method: PaymentMethod;
  providerReference: string;
  amountMinor: number;
  payerLabel: string | null;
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
  return { method: rawMethod, providerReference, amountMinor: shadow.amountMinor, payerLabel: shadow.payerLabel ?? null };
}

function matchesLivePayment(live: PaymentSummary, validated: ValidatedShadow): boolean {
  const liveReference = (live as { providerReference?: unknown }).providerReference;
  if (typeof liveReference === 'string' && liveReference.trim() !== '' && liveReference.trim() !== validated.providerReference) {
    return false;
  }
  return live.isSimulated === false
    && (live.payerLabel ?? null) === validated.payerLabel
    && String(live.status ?? '').trim().toLowerCase() === 'succeeded'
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
      const validated = validateShadow(shadow);
      if ('reason' in validated) {
        row.category = 'blocked';
        row.reason = validated.reason;
      } else {
        const live = await this.payments.findByProviderReference(validated.providerReference);
        // A marker alone is not proof of promotion: ON DELETE SET NULL
        // can clear promotedPaymentId (leaving a promotedAt-only marker)
        // when the live payment is deleted, and a marker can go stale.
        // Only a marker whose linked live payment exists, is the same
        // payment found by provider reference, and exactly matches the
        // validated shadow counts as promoted. A still-live but
        // different/differing marked payment is a conflict; a missing
        // linked payment falls through to the live-lookup categories.
        const markedLive = shadow.promotedPaymentId != null
          ? await this.payments.get(shadow.promotedPaymentId)
          : null;
        if (markedLive && live && markedLive.id === live.id && matchesLivePayment(markedLive, validated)) {
          row.category = 'promoted';
          row.paymentId = markedLive.id;
        } else if (markedLive) {
          row.category = 'conflict';
          row.reason = 'live-payment-differs';
          row.paymentId = live?.id ?? markedLive.id;
        } else if (live && matchesLivePayment(live, validated)) {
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
      report[row.category] += 1;
      report.rows.push(row);
    }
    return report;
  }

  /**
   * Audited correction of an unpromoted shadow row's method. This
   * only rewrites `method` (plus the correction audit fields via the
   * repository); it never changes amount/status/provider reference
   * and never promotes anything. The audit fields keep only the
   * latest correction (methodCorrectedFrom/note/at are overwritten
   * on each correction; there is no correction history) and carry
   * no per-actor identity, because the admin token is shared.
   */
  async correctMethod(shadowId: string, method: unknown, note?: unknown): Promise<ShadowPaymentSummary> {
    const normalizedMethod = typeof method === 'string' ? method.trim().toLowerCase() : '';
    if (normalizedMethod !== 'mpesa' && normalizedMethod !== 'card') {
      throw new ShadowMethodCorrectionBadRequestError('invalid-method', 'Shadow payment method must be mpesa or card.');
    }
    let normalizedNote: string | null = null;
    if (note !== undefined && note !== null) {
      if (typeof note !== 'string') {
        throw new ShadowMethodCorrectionBadRequestError('invalid-method-correction-note', 'Shadow payment method correction note must be a string of at most 500 characters.');
      }
      normalizedNote = note.trim();
      if (normalizedNote.length > 500) {
        throw new ShadowMethodCorrectionBadRequestError('invalid-method-correction-note', 'Shadow payment method correction note must be a string of at most 500 characters.');
      }
      if (normalizedNote === '') normalizedNote = null;
    }
    const shadow = await this.shadows.get(shadowId);
    if (!shadow) throw new ShadowPromotionNotFoundError();
    if (shadow.promotedAt != null || shadow.promotedPaymentId != null) {
      throw new ShadowPromotionConflictError('conflict', 'already-promoted', 'Shadow payment method correction conflict: shadow payment is already promoted.');
    }
    // A live payment for this provider reference (matched or
    // conflicting) already exists: correcting the method could move
    // a matched row into conflict, so refuse before any update. The
    // repository's guarded (unpromoted-only) update remains the
    // final guard against a concurrently promoted row.
    const live = await this.payments.findByProviderReference(shadow.providerReference);
    if (live) {
      throw new ShadowPromotionConflictError('conflict', 'live-payment-exists', 'Shadow payment method correction conflict: a live payment already exists for this provider reference.', 'live-payment-exists');
    }
    const updated = await this.shadows.correctMethod(shadowId, normalizedMethod, normalizedNote);
    if (!updated) {
      // The row disappeared or was promoted between the check above
      // and the guarded repository update.
      const current = await this.shadows.get(shadowId);
      if (!current) throw new ShadowPromotionNotFoundError();
      throw new ShadowPromotionConflictError('conflict', 'already-promoted', 'Shadow payment method correction conflict: shadow payment is already promoted.');
    }
    return updated;
  }

  async promote(shadowId: string): Promise<ShadowPromotionResult> {
    const shadow = await this.shadows.get(shadowId);
    if (!shadow) throw new ShadowPromotionNotFoundError();
    const validated = validateShadow(shadow);
    if ('reason' in validated) {
      throw new ShadowPromotionConflictError('blocked', validated.reason, `Shadow payment promotion blocked: ${validated.reason}.`);
    }
    const existing = await this.payments.findByProviderReference(validated.providerReference);
    if (shadow.promotedPaymentId != null) {
      const markedLive = await this.payments.get(shadow.promotedPaymentId);
      if (markedLive && existing && markedLive.id === existing.id && matchesLivePayment(markedLive, validated)) {
        return { shadowId: shadow.id, paymentId: markedLive.id, providerReference: shadow.providerReference };
      }
      if (markedLive) {
        // The marker points to a live payment that is not the verified
        // payment for this provider reference, or that differs from the
        // shadow: never silently overwrite it or report success.
        throw new ShadowPromotionConflictError('conflict', 'live-payment-differs', 'Shadow payment promotion conflict: existing live payment differs.');
      }
      // Linked live payment is missing (deleted; ON DELETE SET NULL can
      // also leave a promotedAt-only marker, handled by the fall-through
      // below): adopt a matching live payment by reference or re-insert
      // the payment, then repair the stale marker via markPromoted.
    }
    if (existing) {
      if (!matchesLivePayment(existing, validated)) {
        throw new ShadowPromotionConflictError('conflict', 'live-payment-differs', 'Shadow payment promotion conflict: existing live payment differs.');
      }
      await this.markPromotedVerified(shadow.id, existing.id, validated.method);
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
    // If the method was corrected concurrently, markPromotedVerified
    // throws 409 here: the live payment was already inserted, but
    // success is never reported for a stale validated snapshot.
    await this.markPromotedVerified(shadow.id, inserted.id, validated.method);
    return { shadowId: shadow.id, paymentId: inserted.id, providerReference: shadow.providerReference };
  }

  /**
   * markPromoted is guarded by the expected (validated) method --
   * UPDATE ... WHERE id = $1 AND method = $3 -- so a stale marker can
   * still be repaired to a recreated/adopted payment, but a method
   * correction landing between validation and marking makes it
   * return null. Its result must not be ignored: a null return (row
   * missing or method changed concurrently) or a returned row
   * linking a different payment is a 409 conflict, never a success.
   * Every successful return path above carries a non-null paymentId.
   */
  private async markPromotedVerified(shadowId: string, paymentId: string, expectedMethod: string): Promise<void> {
    const marked = await this.shadows.markPromoted(shadowId, paymentId, expectedMethod);
    if (!marked || marked.promotedPaymentId !== paymentId) {
      throw new ShadowPromotionConflictError('conflict', 'mark-promoted-failed', 'Shadow payment promotion conflict: shadow payment could not be marked promoted.');
    }
  }
}
