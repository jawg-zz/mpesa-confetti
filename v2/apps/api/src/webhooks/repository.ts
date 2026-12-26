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

export interface ClaimedWebhookInboxRow {
  id: number | string;
  webhookType: string | null;
  payload: unknown;
}

export type WebhookInboxClaimedRow = ClaimedWebhookInboxRow;
export type ClaimedWebhookRow = ClaimedWebhookInboxRow;

export type WebhookProcessingResult = 'mapped' | 'ignored' | 'error';

/** Attempts after which a failed processing row is marked processed error. */
export const MAX_PROCESSING_ATTEMPTS = 5;
export const WEBHOOK_INBOX_MAX_ATTEMPTS = MAX_PROCESSING_ATTEMPTS;
export const SHADOW_PROCESSING_MAX_ATTEMPTS = MAX_PROCESSING_ATTEMPTS;

export interface WebhookInboxRepository {
  enqueue(input: WebhookInboxEnqueueInput): Promise<WebhookInboxEnqueueResult>;
  stats(): Promise<WebhookInboxStats>;
  claimPending(limit?: number): Promise<ClaimedWebhookInboxRow[]>;
  markProcessed(id: number | string, result: string, error?: string | null): Promise<void>;
  /**
   * Records a transient/strict processing failure for a claimed row.
   * Implementations keep the row unprocessed (processed_at remains
   * null) with locked_at cleared and last_error set so it can be
   * retried, until the attempt count reaches
   * MAX_PROCESSING_ATTEMPTS; on that attempt the row is marked
   * processed with processing_result = 'error'. Optional here for
   * backwards compatibility with minimal repository fakes; the
   * shipped memory and PostgreSQL repositories both implement it.
   */
  markFailed?(id: number | string, error?: string | null): Promise<void>;
  /** Alias for markFailed(), accepted by the shadow service. */
  recordFailure?(id: number | string, error?: string | null): Promise<void>;
  /** Alias for markFailed(), accepted by the shadow service. */
  recordProcessingFailure?(id: number | string, error?: string | null): Promise<void>;
  /** Alias for markFailed(), accepted by the shadow service. */
  markProcessingFailed?(id: number | string, error?: string | null): Promise<void>;
}

/** Normalizes an optional limit: undefined/non-finite -> fallback, never negative. */
export function sanitizeClaimLimit(limit: number | undefined, fallback = 20): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.max(0, Math.floor(limit));
}

export type EnqueueWebhookInput = WebhookInboxEnqueueInput;
export type EnqueueWebhookResult = WebhookInboxEnqueueResult;
export type WebhookInboxRepositoryInterface = WebhookInboxRepository;

/**
 * Canonical stable JSON serialization: object keys are sorted
 * recursively, arrays keep their order, and primitives are serialized
 * exactly as JSON.stringify would serialize them. Object properties
 * whose values JSON cannot represent (undefined/functions/symbols)
 * are dropped, matching JSON.stringify; such values in arrays become
 * null, also matching JSON.stringify.
 */
export function canonicalStringify(value: unknown): string {
  if (Array.isArray(value)) {
    const entries = value.map((entry) => (
      entry === undefined || typeof entry === 'function' || typeof entry === 'symbol'
        ? 'null'
        : canonicalStringify(entry)
    ));
    return `[${entries.join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const toJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJson === 'function') {
      return canonicalStringify((toJson as () => unknown).call(value));
    }
    const record = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue;
      parts.push(`${JSON.stringify(key)}:${canonicalStringify(entry)}`);
    }
    return `{${parts.join(',')}}`;
  }
  try {
    return JSON.stringify(value) ?? 'null';
  } catch {
    return JSON.stringify(String(value)) ?? 'null';
  }
}

export const stableStringify = canonicalStringify;
export const canonicalJsonStringify = canonicalStringify;

/** Order-insensitive (for object keys) deep equality via canonical JSON. */
export function canonicalJsonEqual(left: unknown, right: unknown): boolean {
  return canonicalStringify(left) === canonicalStringify(right);
}

export const isCanonicalJsonEqual = canonicalJsonEqual;

export function deriveUniqueKey(input: string | Buffer | unknown): string {
  const hash = createHash('sha256');
  if (typeof input === 'string' || Buffer.isBuffer(input)) {
    const text = Buffer.isBuffer(input) ? input.toString('utf8') : input;
    const trimmed = text.trim();
    // A JSON object/array supplied as text is canonicalized like the
    // equivalent object value, so key-order variations of the same
    // payload derive the same unique key. Non-JSON text is hashed raw,
    // preserving the previous behaviour for plain strings/Buffers.
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === 'object') {
          hash.update(canonicalStringify(parsed));
          return hash.digest('hex');
        }
      } catch { /* fall through to hashing the raw text/bytes */ }
    }
    hash.update(input);
  } else if (input === undefined || typeof input === 'function' || typeof input === 'symbol') {
    hash.update(JSON.stringify(input) ?? '');
  } else {
    // Objects (and other JSON values) are canonicalized: keys sorted
    // recursively, arrays keep their order.
    hash.update(canonicalStringify(input));
  }
  return hash.digest('hex');
}

export const deriveWebhookUniqueKey = deriveUniqueKey;
export const deriveLagoUniqueKey = deriveUniqueKey;
export const sha256UniqueKey = deriveUniqueKey;
