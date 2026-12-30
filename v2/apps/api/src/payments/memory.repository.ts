import { randomUUID } from 'node:crypto';
import type { CreatePaymentRequest, PaymentStatus, PaymentSummary } from '@confetti/contracts';
import { canTransitionPaymentStatus } from '@confetti/contracts';
import { assertCompatible, SettlementConflict, normalizeLivePaymentCreatedAt, type CreateLivePendingInput, type InsertPromotedPaymentInput, type PaymentRepository, type UpsertLivePaymentInput } from './repository';

/** Explicit local/test adapter. It is not durable and must never be used for staging deployment. */
export class MemoryPaymentRepository implements PaymentRepository {
  private readonly transactions = new Map<string, string>();
  private readonly invoiceTransactions = new Map<string, string>();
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
  async createLivePending(input: CreateLivePendingInput) {
    // Synchronous check-and-set (no await) mirrors ON CONFLICT DO NOTHING.
    const existingId = this.byProviderReference.get(input.providerReference);
    const existing = existingId ? this.rows.get(existingId) ?? null : null;
    if (existing) return existing;
    const item: PaymentSummary = { id: randomUUID(), status: 'pending', method: input.method, amountMinor: input.amountMinor, currency: 'KES', payerLabel: input.payerLabel ?? null, isSimulated: false, createdAt: new Date().toISOString() };
    this.rows.set(item.id, item);
    this.byProviderReference.set(input.providerReference, item.id);
    return item;
  }
  async upsertLivePayment(input: UpsertLivePaymentInput) {
    // Synchronous check-and-set: insert succeeded/failed non-simulated
    // row when absent; otherwise apply the terminal-transition rule
    // (pending->failed/succeeded, failed->succeeded, succeeded stays)
    // and never duplicate by provider_reference.
    const existingId = this.byProviderReference.get(input.providerReference);
    const existing = existingId ? this.rows.get(existingId) ?? null : null;
    if (existing) assertCompatible(existing, input);
    if (input.transaction && input.status === 'succeeded') {
      const owner = this.transactions.get(input.transaction);
      const previous = this.invoiceTransactions.get(input.providerReference);
      if ((owner && owner !== input.providerReference) || (previous && previous !== input.transaction)) throw new SettlementConflict();
      this.transactions.set(input.transaction, input.providerReference);
      this.invoiceTransactions.set(input.providerReference, input.transaction);
    }
    const providedCreatedAt = normalizeLivePaymentCreatedAt(input.createdAt);
    if (!existing) {
      const item: PaymentSummary = { id: randomUUID(), status: input.status, method: input.method, amountMinor: input.amountMinor, currency: 'KES', payerLabel: input.payerLabel ?? null, isSimulated: false, createdAt: providedCreatedAt ?? new Date().toISOString() };
      this.rows.set(item.id, item);
      this.byProviderReference.set(input.providerReference, item.id);
      return { payment: item, created: true, changed: true };
    }
    const statusChanged = existing.status !== input.status && canTransitionPaymentStatus(existing.status, input.status);
    // A provider timestamp only ever moves created_at backwards (the
    // earlier of existing vs provided), so a later reconcile corrects
    // wrongly-imported history without moving a legitimately earlier
    // pending row forward.
    const createdAtChanged = providedCreatedAt !== undefined && Date.parse(providedCreatedAt) < Date.parse(existing.createdAt);
    if (!statusChanged && !createdAtChanged) {
      return { payment: existing, created: false, changed: false };
    }
    const updated: PaymentSummary = {
      ...existing,
      ...(statusChanged ? { status: input.status } : {}),
      ...(createdAtChanged ? { createdAt: providedCreatedAt } : {}),
    };
    this.rows.set(existing.id, updated);
    return { payment: updated, created: false, changed: true };
  }
  async transition(id: string, status: Exclude<PaymentStatus, 'pending'>) {
    const current = this.rows.get(id);
    if (!current || !canTransitionPaymentStatus(current.status, status)) return null;
    const updated = { ...current, status };
    this.rows.set(id, updated);
    return updated;
  }
}
