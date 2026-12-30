import { createHash } from 'node:crypto';
import type { Pool } from 'pg';

export type Checkpoint = { page: number; version: string };
export type ScanOutcome = 'complete' | 'progress' | 'processing-error' | 'gateway-error';
export const fingerprint = (reference: string) => createHash('sha256').update(reference).digest('hex');

export class DeliveryStore {
  private cursor: Checkpoint = { page: 1, version: '0' };
  readonly exceptions = new Map<string, string>();
  constructor(readonly pool?: Pool) {}

  async checkpoint(): Promise<Checkpoint> {
    if (!this.pool) return this.cursor;
    return (await this.pool.query('SELECT next_page AS page, version::text FROM confetti_v2.delivery_scan')).rows[0];
  }

  async finish(checkpoint: Checkpoint, page: number, outcome: ScanOutcome) {
    const success = outcome === 'complete' || outcome === 'progress';
    const next = success ? page : checkpoint.page;
    if (!this.pool) {
      if (this.cursor.version === checkpoint.version) this.cursor = { page: next, version: String(Number(checkpoint.version) + 1) };
      return;
    }
    // A slower replica cannot rewind a newer scan, even across wraparound.
    await this.pool.query(`UPDATE confetti_v2.delivery_scan SET version=version+1,next_page=$2,
      last_success=CASE WHEN $3 THEN now() ELSE last_success END,
      last_failure=CASE WHEN $3 THEN last_failure ELSE now() END,
      failures=CASE WHEN $3 THEN 0 ELSE failures+1 END,
      last_complete=CASE WHEN $4 THEN now() ELSE last_complete END,
      last_contact=CASE WHEN $5 THEN last_contact ELSE now() END,
      last_unreachable=CASE WHEN $5 THEN now() ELSE last_unreachable END WHERE version=$1`,
    [checkpoint.version, next, success, outcome === 'complete', outcome === 'gateway-error']);
  }

  async exception(reference: string, reason: string | null) {
    const key = fingerprint(reference);
    if (!this.pool) {
      if (reason) this.exceptions.set(key, reason); else this.exceptions.delete(key);
    } else if (reason) {
      await this.pool.query(`INSERT INTO confetti_v2.delivery_exception(fingerprint,reason) VALUES ($1,$2)
        ON CONFLICT(fingerprint) DO UPDATE SET reason=excluded.reason,last_seen=now()`, [key, reason]);
    } else {
      await this.pool.query('DELETE FROM confetti_v2.delivery_exception WHERE fingerprint=$1', [key]);
    }
  }
}
