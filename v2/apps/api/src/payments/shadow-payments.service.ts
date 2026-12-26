import { Injectable } from '@nestjs/common';
import type { WebhookInboxRepository } from '../webhooks/repository';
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
 * Admin-triggered, idempotent processing of verified Lago inbox rows
 * into the separate shadow-payments table. There is deliberately no
 * background polling/worker here: an operator calls processPending
 * (via the admin endpoint) and each claimed row is marked processed
 * with a `mapped` / `ignored` / `error` result. A failure on one row
 * is counted and marked `error`; it never aborts the batch and never
 * throws out of processPending for an individual bad row. Shadow
 * rows are never published to the live payment feed.
 */
@Injectable()
export class ShadowPaymentsService {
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
          await this.inbox.markProcessed(row.id, 'error', errorMessage(error));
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
