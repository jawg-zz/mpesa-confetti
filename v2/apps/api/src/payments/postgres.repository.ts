import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import type { CreatePaymentRequest, PaymentStatus } from '@confetti/contracts';
import { canTransitionPaymentStatus } from '@confetti/contracts';
import { normalizeLivePaymentCreatedAt, paymentFromRow, type CreateLivePendingInput, type InsertPromotedPaymentInput, type PaymentRepository, type UpsertLivePaymentInput } from './repository';

const PAYMENT_COLUMNS = 'id,status,method,amount_minor,currency,payer_label,is_simulated,provider_reference,created_at';

export class PostgresPaymentRepository implements PaymentRepository {
  constructor(private readonly pool: Pool) {}
  async list() {
    const result = await this.pool.query('SELECT id,status,method,amount_minor,payer_label,is_simulated,created_at FROM confetti_v2.payments ORDER BY created_at DESC');
    return result.rows.map(paymentFromRow);
  }
  async get(id: string) {
    const result = await this.pool.query('SELECT id,status,method,amount_minor,payer_label,is_simulated,created_at FROM confetti_v2.payments WHERE id=$1', [id]);
    return result.rows[0] ? paymentFromRow(result.rows[0]) : null;
  }
  async create(request: CreatePaymentRequest) {
    const result = await this.pool.query(
      'INSERT INTO confetti_v2.payments (id,status,method,amount_minor,currency,payer_label,is_simulated) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id,status,method,amount_minor,payer_label,is_simulated,created_at',
      [randomUUID(), 'pending', request.method, request.amountMinor, 'KES', null, true],
    );
    return paymentFromRow(result.rows[0]);
  }
  async findByProviderReference(reference: string) {
    const result = await this.pool.query(
      `SELECT ${PAYMENT_COLUMNS} FROM confetti_v2.payments WHERE provider_reference=$1`,
      [reference],
    );
    return result.rows[0] ? paymentFromRow(result.rows[0]) : null;
  }
  async insertPromoted(input: InsertPromotedPaymentInput) {
    const result = await this.pool.query(
      `INSERT INTO confetti_v2.payments (id,status,method,amount_minor,currency,payer_label,is_simulated,provider_reference)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (provider_reference) WHERE provider_reference IS NOT NULL DO NOTHING
       RETURNING ${PAYMENT_COLUMNS}`,
      [input.id, 'succeeded', input.method, input.amountMinor, input.currency, input.payerLabel, false, input.providerReference],
    );
    if (result.rows[0]) return paymentFromRow(result.rows[0]);
    const existing = await this.findByProviderReference(input.providerReference);
    if (!existing) throw new Error('promoted payment conflict: existing payment not found for provider reference');
    return existing;
  }
  async createLivePending(input: CreateLivePendingInput) {
    const result = await this.pool.query(
      `INSERT INTO confetti_v2.payments (id,status,method,amount_minor,currency,payer_label,is_simulated,provider_reference)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (provider_reference) WHERE provider_reference IS NOT NULL DO NOTHING
       RETURNING ${PAYMENT_COLUMNS}`,
      [randomUUID(), 'pending', input.method, input.amountMinor, 'KES', input.payerLabel ?? null, false, input.providerReference],
    );
    if (result.rows[0]) return paymentFromRow(result.rows[0]);
    const existing = await this.findByProviderReference(input.providerReference);
    if (!existing) throw new Error('live pending payment conflict: existing payment not found for provider reference');
    return existing;
  }
  async upsertLivePayment(input: UpsertLivePaymentInput) {
    const providedCreatedAt = normalizeLivePaymentCreatedAt(input.createdAt);
    // When createdAt is omitted, keep the original INSERT (DB default
    // now()) and UPDATE exactly; when provided, bind it as $9 / $4.
    const inserted = providedCreatedAt === undefined
      ? await this.pool.query(
          `INSERT INTO confetti_v2.payments (id,status,method,amount_minor,currency,payer_label,is_simulated,provider_reference)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (provider_reference) WHERE provider_reference IS NOT NULL DO NOTHING
           RETURNING ${PAYMENT_COLUMNS}`,
          [randomUUID(), input.status, input.method, input.amountMinor, 'KES', input.payerLabel ?? null, false, input.providerReference],
        )
      : await this.pool.query(
          `INSERT INTO confetti_v2.payments (id,status,method,amount_minor,currency,payer_label,is_simulated,provider_reference,created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz)
           ON CONFLICT (provider_reference) WHERE provider_reference IS NOT NULL DO NOTHING
           RETURNING ${PAYMENT_COLUMNS}`,
          [randomUUID(), input.status, input.method, input.amountMinor, 'KES', input.payerLabel ?? null, false, input.providerReference, providedCreatedAt],
        );
    if (inserted.rows[0]) return { payment: paymentFromRow(inserted.rows[0]), created: true, changed: true };

    const existing = await this.findByProviderReference(input.providerReference);
    if (!existing) throw new Error('live payment conflict: existing payment not found for provider reference');
    const statusChanged = existing.status !== input.status && canTransitionPaymentStatus(existing.status, input.status);
    // Earlier-of rule: provided createdAt only moves created_at
    // backwards, correcting wrongly-imported history without moving a
    // legitimately earlier pending row forward.
    const createdAtChanged = providedCreatedAt !== undefined && Date.parse(providedCreatedAt) < Date.parse(existing.createdAt);
    if (!statusChanged && !createdAtChanged) {
      return { payment: existing, created: false, changed: false };
    }
    const updated = providedCreatedAt === undefined
      ? await this.pool.query(
          `UPDATE confetti_v2.payments SET status=$2,updated_at=now() WHERE id=$1 AND status=$3 RETURNING ${PAYMENT_COLUMNS}`,
          [existing.id, input.status, existing.status],
        )
      : await this.pool.query(
          `UPDATE confetti_v2.payments SET status=$2,created_at=LEAST(created_at,$4::timestamptz),updated_at=now() WHERE id=$1 AND status=$3 RETURNING ${PAYMENT_COLUMNS}`,
          [existing.id, statusChanged ? input.status : existing.status, existing.status, providedCreatedAt],
        );
    if (updated.rows[0]) return { payment: paymentFromRow(updated.rows[0]), created: false, changed: true };
    // Concurrent transition won the race; report the current row unchanged.
    const current = await this.findByProviderReference(input.providerReference);
    return { payment: current ?? existing, created: false, changed: false };
  }
  async transition(id: string, status: Exclude<PaymentStatus, 'pending'>) {
    const current = await this.get(id);
    if (!current || !canTransitionPaymentStatus(current.status, status)) return null;
    const result = await this.pool.query(
      "UPDATE confetti_v2.payments SET status=$2,updated_at=now() WHERE id=$1 AND status=$3 RETURNING id,status,method,amount_minor,payer_label,is_simulated,created_at",
      [id, status, current.status],
    );
    return result.rows[0] ? paymentFromRow(result.rows[0]) : null;
  }
}
