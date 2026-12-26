import type { Pool } from 'pg';
import {
  MAX_PROCESSING_ATTEMPTS,
  deriveUniqueKey,
  sanitizeClaimLimit,
  type ClaimedWebhookInboxRow,
  type WebhookInboxEnqueueInput,
  type WebhookInboxRepository,
} from './repository';

export class PostgresWebhookInboxRepository implements WebhookInboxRepository {
  constructor(private readonly pool: Pool) {}

  async enqueue(input: WebhookInboxEnqueueInput) {
    const uniqueKey = input.uniqueKey?.trim() ? input.uniqueKey : deriveUniqueKey(input.payload);
    const result = await this.pool.query(
      'INSERT INTO confetti_v2.webhook_inbox (provider,unique_key,webhook_type,payload) VALUES ($1,$2,$3,$4) ON CONFLICT(provider,unique_key) DO NOTHING RETURNING id',
      [input.provider, uniqueKey, input.webhookType ?? null, JSON.stringify(input.payload ?? null)],
    );
    if (typeof result.rowCount === 'number') return { duplicate: result.rowCount === 0 };
    return { duplicate: !result.rows || result.rows.length === 0 };
  }

  async stats() {
    const result = await this.pool.query(
      'SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE processed_at IS NULL)::int AS pending FROM confetti_v2.webhook_inbox',
    );
    const row = (result.rows?.[0] ?? {}) as { total?: unknown; pending?: unknown };
    return { total: Number(row.total ?? 0), pending: Number(row.pending ?? 0) };
  }

  /**
   * Atomically claims up to `limit` pending rows: unprocessed, and
   * either unlocked or locked more than 1 minute ago (stale-lock
   * recovery, e.g. a worker that died before markProcessed).
   * FOR UPDATE SKIP LOCKED avoids blocking on rows another claimer
   * already locked. Claiming stamps locked_at and increments
   * attempts, and returns id/webhookType/payload for each row.
   * All values are parameterized; the limit is the only parameter.
   */
  async claimPending(limit?: number): Promise<ClaimedWebhookInboxRow[]> {
    const effectiveLimit = sanitizeClaimLimit(limit);
    if (effectiveLimit === 0) return [];
    const result = await this.pool.query(
      `UPDATE confetti_v2.webhook_inbox
       SET locked_at = now(), attempts = attempts + 1
       WHERE id IN (
         SELECT id FROM confetti_v2.webhook_inbox
         WHERE processed_at IS NULL
           AND (locked_at IS NULL OR locked_at < now() - interval '1 minute')
         ORDER BY received_at ASC, id ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id, webhook_type, payload`,
      [effectiveLimit],
    );
    const rows = (result.rows ?? []) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: normalizeId(row.id),
      webhookType: (typeof row.webhook_type === 'string' ? row.webhook_type : typeof row.webhookType === 'string' ? row.webhookType : null) as string | null,
      payload: row.payload ?? null,
    }));
  }

  async markProcessed(id: number | string, result: string, error?: string | null): Promise<void> {
    await this.pool.query(
      'UPDATE confetti_v2.webhook_inbox SET processed_at = now(), processing_result = $2, last_error = $3, locked_at = NULL WHERE id = $1',
      [id, result, error ?? null],
    );
  }

  /**
   * Records a processing failure without losing the row on a
   * transient error: the lock is always cleared and last_error is
   * always set, but processed_at/processing_result are only set
   * (now() / 'error') once attempts has reached
   * MAX_PROCESSING_ATTEMPTS. Below that limit the row stays
   * unprocessed and reclaimable for retry. The decision is made
   * atomically from the attempts column in a single parameterized
   * UPDATE; no values are interpolated into the SQL.
   */
  async markFailed(id: number | string, error?: string | null): Promise<void> {
    await this.pool.query(
      `UPDATE confetti_v2.webhook_inbox
       SET locked_at = NULL,
           last_error = $2,
           processed_at = CASE WHEN attempts >= $3 THEN now() ELSE processed_at END,
           processing_result = CASE WHEN attempts >= $3 THEN 'error' ELSE processing_result END
       WHERE id = $1`,
      [id, error ?? null, MAX_PROCESSING_ATTEMPTS],
    );
  }

  /** Alias for markFailed(). */
  async recordFailure(id: number | string, error?: string | null): Promise<void> {
    return this.markFailed(id, error);
  }

  /** Alias for markFailed(). */
  async recordProcessingFailure(id: number | string, error?: string | null): Promise<void> {
    return this.markFailed(id, error);
  }

  /** Alias for markFailed(). */
  async markProcessingFailed(id: number | string, error?: string | null): Promise<void> {
    return this.markFailed(id, error);
  }
}

function normalizeId(value: unknown): number | string {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isSafeInteger(Number(value))) return Number(value);
  return String(value ?? '');
}
