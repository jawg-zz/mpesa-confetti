import {
  deriveUniqueKey,
  sanitizeClaimLimit,
  type ClaimedWebhookInboxRow,
  type WebhookInboxEnqueueInput,
  type WebhookInboxRepository,
} from './repository';

interface StoredWebhook {
  id: number;
  provider: string;
  uniqueKey: string;
  webhookType: string | null;
  payload: unknown;
  processedAt: Date | null;
  lockedAt: Date | null;
  attempts: number;
  processingResult: string | null;
  lastError: string | null;
}

/**
 * Explicit local/test adapter. Not durable; never for staging.
 *
 * claimPending mirrors the PostgreSQL lease semantics in memory: a
 * row is claimable when it is unprocessed and either unlocked or its
 * lock is stale (locked_at older than 1 minute). Claiming sets the
 * lock to now and increments attempts.
 */
export class MemoryWebhookInboxRepository implements WebhookInboxRepository {
  private readonly rows = new Map<string, StoredWebhook>();
  private readonly rowsById = new Map<string, StoredWebhook>();
  private nextId = 1;

  async enqueue(input: WebhookInboxEnqueueInput) {
    const uniqueKey = input.uniqueKey?.trim() ? input.uniqueKey : deriveUniqueKey(input.payload);
    const mapKey = JSON.stringify([input.provider, uniqueKey]);
    if (this.rows.has(mapKey)) return { duplicate: true };
    const stored: StoredWebhook = {
      id: this.nextId++,
      provider: input.provider,
      uniqueKey,
      webhookType: input.webhookType ?? null,
      payload: input.payload,
      processedAt: null,
      lockedAt: null,
      attempts: 0,
      processingResult: null,
      lastError: null,
    };
    this.rows.set(mapKey, stored);
    this.rowsById.set(String(stored.id), stored);
    return { duplicate: false };
  }

  async stats() {
    const stored = [...this.rows.values()];
    return {
      total: stored.length,
      pending: stored.filter((row) => row.processedAt === null).length,
    };
  }

  async claimPending(limit?: number): Promise<ClaimedWebhookInboxRow[]> {
    const effectiveLimit = sanitizeClaimLimit(limit);
    if (effectiveLimit === 0) return [];
    const now = new Date();
    const staleBefore = now.getTime() - 60_000;
    const claimed: ClaimedWebhookInboxRow[] = [];
    for (const row of this.rows.values()) {
      if (claimed.length >= effectiveLimit) break;
      if (row.processedAt !== null) continue;
      if (row.lockedAt !== null && row.lockedAt.getTime() >= staleBefore) continue;
      row.lockedAt = now;
      row.attempts += 1;
      claimed.push({ id: row.id, webhookType: row.webhookType, payload: row.payload });
    }
    return claimed;
  }

  async markProcessed(id: number | string, result: string, error?: string | null): Promise<void> {
    const row = this.rowsById.get(String(id));
    if (!row) return;
    row.processedAt = new Date();
    row.processingResult = result;
    row.lastError = error ?? null;
    row.lockedAt = null;
  }
}

export { MemoryWebhookInboxRepository as InMemoryWebhookInboxRepository };
