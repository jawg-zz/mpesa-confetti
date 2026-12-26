import { randomUUID } from 'node:crypto';
import type { CreatePaymentRequest, PaymentStatus, PaymentSummary } from '@confetti/contracts';
import { canTransitionPaymentStatus } from '@confetti/contracts';
import type { InsertPromotedPaymentInput, PaymentRepository } from './repository';

/** Explicit local/test adapter. It is not durable and must never be used for staging deployment. */
export class MemoryPaymentRepository implements PaymentRepository {
  private readonly rows = new Map<string, PaymentSummary>();
  private readonly byProviderReference = new Map<string, string>();
  async list() { return [...this.rows.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
  async get(id: string) { return this.rows.get(id) ?? null; }
  async create(request: CreatePaymentRequest) {
    const item: PaymentSummary = { id: randomUUID(), status: 'pending', method: request.method, amountMinor: request.amountMinor, currency: 'KES', payerLabel: null, isSimulated: true, createdAt: new Date().toISOString() };
    this.rows.set(item.id, item);
    return item;
  }
  async findByProviderReference(reference: string) {
    const id = this.byProviderReference.get(reference);
    return id ? this.rows.get(id) ?? null : null;
  }
  async insertPromoted(input: InsertPromotedPaymentInput) {
    // Synchronous check-and-set (no await in between) so concurrent
    // calls cannot both insert; mirrors the PostgreSQL ON CONFLICT path.
    const existingId = this.byProviderReference.get(input.providerReference);
    const existing = existingId ? this.rows.get(existingId) ?? null : null;
    if (existing) return existing;
    const item: PaymentSummary = { id: input.id, status: 'succeeded', method: input.method, amountMinor: input.amountMinor, currency: 'KES', payerLabel: input.payerLabel, isSimulated: false, createdAt: new Date().toISOString() };
    this.rows.set(item.id, item);
    this.byProviderReference.set(input.providerReference, item.id);
    return item;
  }
  async transition(id: string, status: Exclude<PaymentStatus, 'pending'>) {
    const current = this.rows.get(id);
    if (!current || !canTransitionPaymentStatus(current.status, status)) return null;
    const updated = { ...current, status };
    this.rows.set(id, updated);
    return updated;
  }
}
