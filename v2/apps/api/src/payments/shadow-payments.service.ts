import { Injectable } from '@nestjs/common';
import { MAX_PROCESSING_ATTEMPTS, type WebhookInboxRepository } from '../webhooks/repository';
import { mapLagoEventToShadowPayment } from './shadow-mapper';
import type {
  ShadowPaymentCandidate,
  ShadowPaymentInsertResult,
  ShadowPaymentRepository,
} from './shadow.repository';

export interface ShadowPaymentsProcessResult {
  claimed: number;
  stored: number;
  duplicates: number;
  ignored: number;
  errors: number;
}

export type ProcessPendingResult = ShadowPaymentsProcessResult;
export type ShadowProcessingCounts = ShadowPaymentsProcessResult;
export type ShadowPaymentProcessResult = ShadowPaymentsProcessResult;

/** Structural insert capability accepted by the service (insert is canonical). */
type ShadowInsertCapable =
  | Pick<ShadowPaymentRepository, 'insert'>
  | { create: ShadowPaymentRepository['insert'] }
  | { insertShadowPayment: ShadowPaymentRepository['insert'] };

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const trimmed = message.trim();
  return (trimmed === '' ? 'shadow-processing-error' : trimmed).slice(0, 500);
}

async function insertShadow(
  shadows: ShadowInsertCapable,
  candidate: ShadowPaymentCandidate,
): Promise<ShadowPaymentInsertResult> {
  if ('insert' in shadows && typeof shadows.insert === 'function') return shadows.insert(candidate);
  if ('create' in shadows && typeof shadows.create === 'function') return shadows.create(candidate);
  if ('insertShadowPayment' in shadows && typeof shadows.insertShadowPayment === 'function') return shadows.insertShadowPayment(candidate);
  throw new Error('shadow repository has no insert method');
}

function isDuplicate(result: ShadowPaymentInsertResult | boolean | string | null | undefined): boolean {
  if (result == null) return true;
  if (typeof result === 'boolean') return !result;
  if (typeof result === 'string') return result.trim() === '';
  if (typeof result !== 'object') return true;
  const record = result as { duplicate?: unknown; inserted?: unknown; id?: unknown };
  if (typeof record.duplicate === 'boolean') return record.duplicate;
  if (typeof record.inserted === 'boolean') return !record.inserted;
  return record.id == null;
}

/**
 * Records a failed row via the repository's dedicated failure method
 * when available: the repository keeps the row unprocessed with
 * locked_at cleared and last_error set for retry, and only marks it
 * processed/'error' once attempts reaches MAX_PROCESSING_ATTEMPTS.
 * The shipped memory and PostgreSQL repositories both implement
 * markFailed; the alias names are probed for other repositories, and
 * repositories with no failure method fall back to deciding from an
 * attempts value on the claimed row (or the tracked failure count)
 * so the row is only marked processed/error at the limit.
 */
async function recordProcessingFailure(
  inbox: WebhookInboxRepository,
  row: { id: number | string; attempts?: unknown },
  failureAttempts: Map<string, number>,
  message: string,
): Promise<void> {
  const candidate = inbox as unknown as Record<string, unknown>;
  for (const name of ['markFailed', 'recordFailure', 'recordProcessingFailure', 'markProcessingFailed'] as const) {
    const method = candidate[name];
    if (typeof method === 'function') {
      await (method as (id: number | string, error?: string | null) => Promise<void>).call(inbox, row.id, message);
      return;
    }
  }
  const claimedAttempts = typeof row.attempts === 'number' && Number.isFinite(row.attempts) ? row.attempts : null;
  const tracked = (failureAttempts.get(String(row.id)) ?? 0) + 1;
  failureAttempts.set(String(row.id), tracked);
  const attempts = claimedAttempts ?? tracked;
  if (attempts >= MAX_PROCESSING_ATTEMPTS) {
    failureAttempts.delete(String(row.id));
    await inbox.markProcessed(row.id, 'error', message);
  }
  // Below the limit there is no generic release operation on older
  // repositories: leaving the row unprocessed (its lock clears via
  // the repository failure path above, or via stale-lock reclaim)
  // is what keeps it retryable instead of being lost as processed.
}

/**
 * Admin-triggered, idempotent processing of verified Lago inbox rows
 * into the separate shadow-payments table. An operator can call
 * processPending via the admin endpoint; when enabled, the optional
 * background ShadowProcessingWorker calls the same method on a poll
 * interval. Each claimed row is marked processed with a `mapped` /
 * `ignored` result on success/ignore. A failure on
 * one row (e.g. a transient shadow insert failure) is counted as an
 * error but stays unprocessed -- locked_at cleared, last_error set --
 * so a later run can retry it; only on attempt >= 5 is it marked
 * processed with an `error` result. A failure never aborts the batch
 * and never throws out of processPending for an individual bad row.
 * Shadow rows are never published to the live payment feed.
 */
@Injectable()
export class ShadowPaymentsService {
  /** Failure counts used only for repositories without markFailed(). */
  private readonly failureAttempts = new Map<string, number>();

  constructor(
    private readonly inbox: WebhookInboxRepository,
    private readonly shadows: ShadowPaymentRepository,
  ) {}

  async processPending(limit = 20): Promise<ShadowPaymentsProcessResult> {
    const effectiveLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 20;
    const counts: ShadowPaymentsProcessResult = {
      claimed: 0,
      stored: 0,
      duplicates: 0,
      ignored: 0,
      errors: 0,
    };
    const claimedRows = await this.inbox.claimPending(effectiveLimit);
    counts.claimed = claimedRows.length;

    for (const row of claimedRows) {
      try {
        const mapping = mapLagoEventToShadowPayment(row.payload);
        if (mapping.kind === 'ignored') {
          await this.inbox.markProcessed(row.id, 'ignored', mapping.reason);
          counts.ignored += 1;
          continue;
        }
        const mappedCandidate: ShadowPaymentCandidate = mapping.candidate;
        const candidate: ShadowPaymentCandidate = {
          ...mappedCandidate,
          sourceWebhookId: row.id,
          eventType: mappedCandidate.eventType ?? row.webhookType ?? null,
        };
        const inserted = await insertShadow(this.shadows, candidate);
        const duplicate = isDuplicate(inserted);
        await this.inbox.markProcessed(row.id, 'mapped', null);
        if (duplicate) counts.duplicates += 1;
        else counts.stored += 1;
      } catch (error) {
        counts.errors += 1;
        try {
          await recordProcessingFailure(this.inbox, row, this.failureAttempts, errorMessage(error));
        } catch {
          // Never throw for an individual bad row; the row stays
          // locked until its lock goes stale and it can be reclaimed.
        }
      }
    }
    return counts;
  }

  /** Alias for processPending(). */
  async process(limit = 20): Promise<ShadowPaymentsProcessResult> {
    return this.processPending(limit);
  }

  async stats() {
    return this.shadows.stats();
  }

  /** Recent shadow rows for the admin endpoint: { total, rows }. */
  async listRecent(limit = 20) {
    const effectiveLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 20;
    const [stats, rows] = await Promise.all([
      this.shadows.stats(),
      this.shadows.list(effectiveLimit),
    ]);
    return { total: stats.total, rows };
  }
}

export { ShadowPaymentsService as ShadowPaymentService };
