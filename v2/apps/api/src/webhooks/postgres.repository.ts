import type { Pool } from 'pg';
import { deriveUniqueKey, type WebhookInboxEnqueueInput, type WebhookInboxRepository } from './repository';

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
}
