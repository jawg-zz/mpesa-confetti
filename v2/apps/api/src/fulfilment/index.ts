import { capture, enrichTransaction } from './resolver';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { deliver, post, routes, type Job, type Send } from './delivery';
import { enqueue, merchant, opaque, type Merchant, type Resolve } from './eligibility';
export type { Canonical, Merchant, Resolution, Resolve } from './eligibility';
export type { Send } from './delivery';

const table = 'confetti_v2.fulfilment_outbox';
const maxAttempts = 6;
const inScope = `payment_id IN (SELECT payment_id FROM confetti_v2.ops_binding WHERE business=$2 AND source='metadata')`;
export interface AdminScope { actorId: string; merchant: Merchant; admin: true }
export interface Status {
  id: string; payment_id: string; merchant: Merchant; action: Job['action'];
  state: 'queued' | 'leased' | 'delivered' | 'dead'; attempts: number;
  due_at: Date; updated_at: Date; last_error: 'http' | 'transport' | 'lease_expired' | null;
}

export class Fulfilment {
  private readonly destinations: ReturnType<typeof routes>;
  constructor(private readonly pool: Pool, private readonly resolve: Resolve,
    env: NodeJS.ProcessEnv = {}, private readonly send: Send = post) {
    this.destinations = routes(env);
  }

  get enabled() { return [...this.destinations.keys()]; }

  readonly onSettlement = async (tx: PoolClient, paymentId: string, inboxId?: number | string) => {
    if (!this.destinations.size) return 'disabled';
    if (inboxId == null) {
      await enrichTransaction(tx,paymentId,this.enabled);
      return 'blocked'; // no new signed evidence, no enqueue
    }
    if (!await capture(tx,paymentId,inboxId,this.enabled)) return 'blocked';
    return this.enqueue(tx,paymentId);
  };

  enqueue(tx: PoolClient, paymentId: string) {
    return enqueue(tx, paymentId, this.resolve, [...this.destinations.keys()]);
  }

  // One short atomic claim, no open transaction during network I/O.
  async runOne() {
    const enabled = [...this.destinations.keys()];
    if (!enabled.length) return 'disabled';
    await this.pool.query(`UPDATE ${table} SET state='dead',lease_token=NULL,lease_until=NULL,
      updated_at=now(),last_error='lease_expired' WHERE state='leased' AND lease_until<=now()
      AND attempts >= $1 AND merchant=ANY($2::text[])`, [maxAttempts, enabled]);
    const { rows: [job] } = await this.pool.query<Job>(`WITH candidate AS (
      SELECT id FROM ${table} WHERE merchant=ANY($1::text[]) AND attempts<$2
        AND id IN (SELECT id FROM confetti_v2.fulfilment_dispatchable)
        AND ((state='queued' AND due_at<=now()) OR (state='leased' AND lease_until<=now()))
      ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
    ) UPDATE ${table} AS job SET state='leased',attempts=attempts+1,lease_token=$3,
      lease_until=now()+interval '30 seconds',updated_at=now() FROM candidate
      WHERE job.id=candidate.id RETURNING job.*`, [enabled, maxAttempts, randomUUID()]);
    if (!job) return 'idle';
    const error = await deliver(job, this.destinations.get(job.merchant)!, this.send);
    const state = !error ? 'delivered' : job.attempts >= maxAttempts ? 'dead' : 'queued';
    const result = await this.pool.query(`UPDATE ${table} SET state=$3,last_error=$4,
      due_at=now()+($5::integer * interval '1 second'),updated_at=now(),lease_token=NULL,lease_until=NULL
      WHERE id=$1 AND lease_token=$2 AND state='leased' AND lease_until>clock_timestamp()`,
      [job.id, job.lease_token, state, error, state === 'queued' ? 30 * 2 ** (job.attempts-1) : 0]);
    return result.rowCount ? state : 'stale';
  }

  async list(scope: AdminScope) {
    if (scope?.admin !== true || !opaque(scope.actorId) || !merchant(scope.merchant)) throw new Error('forbidden');
    const result = await this.pool.query<Status>(`WITH audit AS (
      INSERT INTO confetti_v2.fulfilment_access(actor_id,merchant,operation,outcome) VALUES($1,$2,'list','ok')
    ) SELECT id,payment_id,merchant,action,state,attempts,due_at,updated_at,last_error FROM ${table}
      WHERE merchant=$2 AND ${inScope} ORDER BY updated_at DESC,id LIMIT 100`,[scope.actorId,scope.merchant]);
    return result.rows;
  }

  status(scope: AdminScope, id: string) { return this.admin(scope, id, 'status'); }
  retry(scope: AdminScope, id: string) { return this.admin(scope, id, 'retry'); }

  private async admin(scope: AdminScope, id: string, operation: 'status' | 'retry'): Promise<Status | null> {
    if (scope?.admin !== true || !opaque(scope.actorId) || !merchant(scope.merchant)) throw new Error('forbidden');
    const columns = 'id,payment_id,merchant,action,state,attempts,due_at,updated_at,last_error';
    const query = operation === 'status'
      ? `SELECT ${columns} FROM ${table} WHERE id=$1 AND merchant=$2 AND ${inScope}`
      : `UPDATE ${table} SET state='queued',attempts=0,due_at=now(),updated_at=now(),last_error=NULL
          WHERE id=$1 AND merchant=$2 AND state='dead' AND $5::boolean
          AND id IN (SELECT id FROM confetti_v2.fulfilment_dispatchable) RETURNING ${columns}`;
    const args: (string | boolean)[] = [id, scope.merchant, scope.actorId, operation];
    if (operation === 'retry') args.push(this.destinations.has(scope.merchant));
    const result = await this.pool.query<Status>(`WITH target AS (${query}), audit AS (
      INSERT INTO confetti_v2.fulfilment_admin_audit (job_id,merchant,actor_id,operation,applied)
      SELECT $1,$2,$3,$4,EXISTS(SELECT 1 FROM target)
    ) SELECT * FROM target`, args);
    return result.rows[0] ?? null;
  }
}
