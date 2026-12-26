import { randomUUID } from 'node:crypto';
import {
  sanitizeShadowListLimit,
  type ShadowPaymentCandidate,
  type ShadowPaymentInsertResult,
  type ShadowPaymentRepository,
  type ShadowPaymentSummary,
} from './shadow.repository';

/** Explicit local/test adapter for shadow payments. Not durable; never for staging. */
export class MemoryShadowPaymentRepository implements ShadowPaymentRepository {
  private readonly rows: ShadowPaymentSummary[] = [];
  private readonly seen = new Set<string>();

  async insert(candidate: ShadowPaymentCandidate): Promise<ShadowPaymentInsertResult> {
    const provider = candidate.provider ?? 'lago';
    const conflictKey = JSON.stringify([provider, candidate.providerReference]);
    if (this.seen.has(conflictKey)) return { id: null, duplicate: true, inserted: false };
    this.seen.add(conflictKey);
    const row: ShadowPaymentSummary = {
      id: candidate.id?.trim() ? candidate.id : randomUUID(),
      provider,
      providerReference: candidate.providerReference,
      status: candidate.status ?? 'succeeded',
      method: candidate.method ?? null,
      amountMinor: candidate.amountMinor,
      currency: candidate.currency ?? 'KES',
      payerLabel: candidate.payerLabel ?? null,
      organizationId: candidate.organizationId ?? null,
      eventType: candidate.eventType ?? null,
      sourceWebhookId: candidate.sourceWebhookId ?? null,
      createdAt: new Date().toISOString(),
      promotedAt: null,
      promotedPaymentId: null,
      methodCorrectedAt: null,
      methodCorrectedFrom: null,
      methodCorrectionNote: null,
    };
    this.rows.push(row);
    return { id: row.id, duplicate: false, inserted: true };
  }

  /** Alias for insert(), mirroring the payments repository vocabulary. */
  async create(candidate: ShadowPaymentCandidate): Promise<ShadowPaymentInsertResult> {
    return this.insert(candidate);
  }

  async insertShadowPayment(candidate: ShadowPaymentCandidate): Promise<ShadowPaymentInsertResult> {
    return this.insert(candidate);
  }

  async stats() {
    return { total: this.rows.length };
  }

  async get(id: string): Promise<ShadowPaymentSummary | null> {
    const row = this.rows.find((candidate) => candidate.id === id);
    return row ? { ...row } : null;
  }

  async markPromoted(id: string, paymentId: string, expectedMethod: string): Promise<ShadowPaymentSummary | null> {
    const row = this.rows.find((candidate) => candidate.id === id);
    if (!row || row.method !== expectedMethod) return null;
    row.promotedAt = new Date().toISOString();
    row.promotedPaymentId = paymentId;
    return { ...row };
  }

  async correctMethod(id: string, method: string, note?: string | null): Promise<ShadowPaymentSummary | null> {
    const row = this.rows.find((candidate) => candidate.id === id);
    if (!row || row.promotedAt != null || row.promotedPaymentId != null) return null;
    row.methodCorrectedFrom = row.method ?? null;
    row.method = method;
    row.methodCorrectedAt = new Date().toISOString();
    row.methodCorrectionNote = note ?? null;
    return { ...row };
  }

  async list(limit?: number): Promise<ShadowPaymentSummary[]> {
    const effectiveLimit = sanitizeShadowListLimit(limit);
    // Insertion order is chronological; return most recent first.
    return [...this.rows].reverse().slice(0, effectiveLimit).map((row) => ({ ...row }));
  }
}

export { MemoryShadowPaymentRepository as InMemoryShadowPaymentRepository };
export { MemoryShadowPaymentRepository as MemoryShadowPaymentsRepository };
