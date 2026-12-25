import { randomUUID } from 'node:crypto';
import type { CreatePaymentRequest, PaymentStatus, PaymentSummary } from '@confetti/contracts';
import { canTransitionPaymentStatus } from '@confetti/contracts';
import type { PaymentRepository } from './repository';

/** Explicit local/test adapter. It is not durable and must never be used for staging deployment. */
export class MemoryPaymentRepository implements PaymentRepository {
  private readonly rows = new Map<string, PaymentSummary>();
  async list() { return [...this.rows.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
  async get(id: string) { return this.rows.get(id) ?? null; }
  async create(request: CreatePaymentRequest) {
    const item: PaymentSummary = { id: randomUUID(), status: 'pending', method: request.method, amountMinor: request.amountMinor, currency: 'KES', payerLabel: null, isSimulated: true, createdAt: new Date().toISOString() };
    this.rows.set(item.id, item);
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
