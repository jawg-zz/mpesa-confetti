import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  sanitizeShadowListLimit,
  shadowPaymentFromRow,
  type ShadowPaymentCandidate,
  type ShadowPaymentInsertResult,
  type ShadowPaymentRepository,
  type ShadowPaymentSummary,
} from './shadow.repository';

export class PostgresShadowPaymentRepository implements ShadowPaymentRepository {
  constructor(private readonly pool: Pool) {}

  async insert(candidate: ShadowPaymentCandidate): Promise<ShadowPaymentInsertResult> {
    const id = candidate.id?.trim() ? candidate.id : randomUUID();
    const result = await this.pool.query(
      `INSERT INTO confetti_v2.shadow_payments
         (id, provider, provider_reference, status, method, amount_minor, currency, payer_label, organization_id, event_type, source_webhook_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (provider, provider_reference) DO NOTHING
       RETURNING id`,
      [
        id,
        candidate.provider ?? 'lago',
        candidate.providerReference,
        candidate.status ?? 'succeeded',
        candidate.method ?? null,
        candidate.amountMinor,
        candidate.currency ?? 'KES',
        candidate.payerLabel ?? null,
        candidate.organizationId ?? null,
        candidate.eventType ?? null,
        candidate.sourceWebhookId ?? null,
      ],
    );
    const rows = (result.rows ?? []) as Array<{ id?: unknown }>;
    if (rows.length === 0 || result.rowCount === 0) {
      return { id: null, duplicate: true, inserted: false };
    }
    return { id: String(rows[0].id ?? id), duplicate: false, inserted: true };
  }

  /** Alias for insert(), mirroring the payments repository vocabulary. */
  async create(candidate: ShadowPaymentCandidate): Promise<ShadowPaymentInsertResult> {
    return this.insert(candidate);
  }

  async insertShadowPayment(candidate: ShadowPaymentCandidate): Promise<ShadowPaymentInsertResult> {
    return this.insert(candidate);
  }

  async stats() {
    const result = await this.pool.query(
      'SELECT COUNT(*)::int AS total FROM confetti_v2.shadow_payments',
    );
    const row = (result.rows?.[0] ?? {}) as { total?: unknown };
    return { total: Number(row.total ?? 0) };
  }

  async get(id: string): Promise<ShadowPaymentSummary | null> {
    const result = await this.pool.query(
      `SELECT id, provider, provider_reference, status, method, amount_minor, currency,
              payer_label, organization_id, event_type, source_webhook_id, created_at,
              promoted_at, promoted_payment_id, method_corrected_at, method_corrected_from, method_correction_note
       FROM confetti_v2.shadow_payments
       WHERE id = $1`,
      [id],
    );
    const row = (result.rows ?? [])[0] as Record<string, unknown> | undefined;
    return row ? shadowPaymentFromRow(row) : null;
  }

  async markPromoted(id: string, paymentId: string, expectedMethod: string): Promise<ShadowPaymentSummary | null> {
    const result = await this.pool.query(
      `UPDATE confetti_v2.shadow_payments
       SET promoted_at = now(), promoted_payment_id = $2
       WHERE id = $1 AND method = $3
       RETURNING id, provider, provider_reference, status, method, amount_minor, currency,
                 payer_label, organization_id, event_type, source_webhook_id, created_at,
                 promoted_at, promoted_payment_id, method_corrected_at, method_corrected_from, method_correction_note`,
      [id, paymentId, expectedMethod],
    );
    const row = (result.rows ?? [])[0] as Record<string, unknown> | undefined;
    return row ? shadowPaymentFromRow(row) : null;
  }

  async correctMethod(id: string, method: string, note?: string | null): Promise<ShadowPaymentSummary | null> {
    const result = await this.pool.query(
      `UPDATE confetti_v2.shadow_payments
       SET method = $2, method_corrected_at = now(), method_corrected_from = method, method_correction_note = $3, updated_at = now()
       WHERE id = $1 AND promoted_at IS NULL AND promoted_payment_id IS NULL
       RETURNING id, provider, provider_reference, status, method, amount_minor, currency,
                 payer_label, organization_id, event_type, source_webhook_id, created_at,
                 promoted_at, promoted_payment_id, method_corrected_at, method_corrected_from, method_correction_note`,
      [id, method, note ?? null],
    );
    const row = (result.rows ?? [])[0] as Record<string, unknown> | undefined;
    return row ? shadowPaymentFromRow(row) : null;
  }

  async list(limit?: number): Promise<ShadowPaymentSummary[]> {
    const effectiveLimit = sanitizeShadowListLimit(limit);
    const result = await this.pool.query(
      `SELECT id, provider, provider_reference, status, method, amount_minor, currency,
              payer_label, organization_id, event_type, source_webhook_id, created_at,
              promoted_at, promoted_payment_id, method_corrected_at, method_corrected_from, method_correction_note
       FROM confetti_v2.shadow_payments
       ORDER BY created_at DESC, id DESC
       LIMIT $1`,
      [effectiveLimit],
    );
    return ((result.rows ?? []) as Array<Record<string, unknown>>).map(shadowPaymentFromRow);
  }
}

export { PostgresShadowPaymentRepository as PostgresShadowPaymentsRepository };
