import { createHash } from 'node:crypto';

export interface WebhookInboxEnqueueInput {
  provider: string;
  uniqueKey?: string;
  webhookType?: string | null;
  payload: unknown;
}

export interface WebhookInboxEnqueueResult {
  duplicate: boolean;
}

export interface WebhookInboxStats {
  total: number;
  pending: number;
}

export interface WebhookInboxRepository {
  enqueue(input: WebhookInboxEnqueueInput): Promise<WebhookInboxEnqueueResult>;
  stats(): Promise<WebhookInboxStats>;
}

export type EnqueueWebhookInput = WebhookInboxEnqueueInput;
export type EnqueueWebhookResult = WebhookInboxEnqueueResult;
export type WebhookInboxRepositoryInterface = WebhookInboxRepository;

export function deriveUniqueKey(input: string | Buffer | unknown): string {
  const hash = createHash('sha256');
  if (typeof input === 'string' || Buffer.isBuffer(input)) hash.update(input);
  else hash.update(JSON.stringify(input) ?? '');
  return hash.digest('hex');
}

export const deriveWebhookUniqueKey = deriveUniqueKey;
export const deriveLagoUniqueKey = deriveUniqueKey;
export const sha256UniqueKey = deriveUniqueKey;
