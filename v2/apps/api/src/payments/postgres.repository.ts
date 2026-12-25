import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import type { CreatePaymentRequest, PaymentStatus } from '@confetti/contracts';
import { canTransitionPaymentStatus } from '@confetti/contracts';
import { paymentFromRow, type PaymentRepository } from './repository';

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
