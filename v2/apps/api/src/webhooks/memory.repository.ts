import { deriveUniqueKey, type WebhookInboxEnqueueInput, type WebhookInboxRepository } from './repository';

interface StoredWebhook {
  provider: string;
  uniqueKey: string;
  webhookType: string | null;
  payload: unknown;
  processedAt: Date | null;
}

/** Explicit local/test adapter. Not durable; never for staging. */
export class MemoryWebhookInboxRepository implements WebhookInboxRepository {
  private readonly rows = new Map<string, StoredWebhook>();

  async enqueue(input: WebhookInboxEnqueueInput) {
    const uniqueKey = input.uniqueKey?.trim() ? input.uniqueKey : deriveUniqueKey(input.payload);
    const mapKey = JSON.stringify([input.provider, uniqueKey]);
    if (this.rows.has(mapKey)) return { duplicate: true };
    this.rows.set(mapKey, {
      provider: input.provider,
      uniqueKey,
      webhookType: input.webhookType ?? null,
      payload: input.payload,
      processedAt: null,
    });
    return { duplicate: false };
  }

  async stats() {
    const stored = [...this.rows.values()];
    return {
      total: stored.length,
      pending: stored.filter((row) => row.processedAt === null).length,
    };
  }
}

export { MemoryWebhookInboxRepository as InMemoryWebhookInboxRepository };
