import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import {
  PostgresAccessAttemptLimiter,
  POSTGRES_ACCESS_RATE_LIMIT_PRUNE_CAP_SQL,
  POSTGRES_ACCESS_RATE_LIMIT_PRUNE_EXPIRED_SQL,
} from '../src/auth/postgres-access-limiter';

// Focused coverage for the opportunistic prune in the request path:
// it must be fire-and-forget (never delay or fail an allowed attempt),
// throttled per process, coalesced while in flight, and swallowed on
// error -- while the explicit prune() path stays awaited. Blocked
// attempts must never trigger a prune. The fake pool below records
// every SQL statement so each test can assert exactly what ran.

type QueryResult = { rows: Array<Record<string, unknown>> };
type Handler = (sql: string, params: unknown[] | undefined) => Promise<QueryResult>;

const isUpsert = (sql: string) => sql.includes('INSERT INTO confetti_v2.access_rate_limits');
const isBlockedSelect = (sql: string) => sql.includes('EXTRACT(EPOCH');
const isPruneExpired = (sql: string) =>
  sql.includes('DELETE FROM confetti_v2.access_rate_limits') && !sql.includes('ORDER BY');
const isPruneCap = (sql: string) => sql.includes('ORDER BY window_start DESC');

class FakePool {
  readonly calls: Array<{ sql: string; params: unknown[] | undefined }> = [];

  constructor(private readonly handler: Handler) {}

  async query(sql: string, params?: unknown[]): Promise<QueryResult> {
    this.calls.push({ sql, params });
    return this.handler(sql, params);
  }

  count(match: (sql: string) => boolean): number {
    return this.calls.filter((call) => match(call.sql)).length;
  }

  get pruneExpiredCalls(): number {
    return this.count(isPruneExpired);
  }

  get pruneCapCalls(): number {
    return this.count(isPruneCap);
  }
}

function allowedRow(attempts: number): QueryResult {
  return { rows: [{ client_key: 'k', attempts, window_start: new Date(0), window_expires_at: new Date(300_000) }] };
}

/** Let fire-and-forget prune continuations / rejections settle. */
async function settle(times = 10): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function resolvesWithin<T>(promise: Promise<T>, ms = 250): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('tryAcquire waited for the prune sweep')), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe('PostgresAccessAttemptLimiter opportunistic prune', () => {
  it('allowed attempt does not wait for prune queries (fire-and-forget)', async () => {
    let resolveExpired!: () => void;
    const pool = new FakePool(async (sql) => {
      if (isUpsert(sql)) return allowedRow(1);
      if (isPruneExpired(sql)) {
        // The expired-row DELETE hangs until the test releases it.
        return new Promise<QueryResult>((resolve) => {
          resolveExpired = () => resolve({ rows: [] });
        });
      }
      if (isPruneCap(sql)) return { rows: [] };
      throw new Error(`unexpected SQL: ${sql}`);
    });
    const limiter = new PostgresAccessAttemptLimiter(pool as unknown as Pool, {
      now: () => 1_000_000,
      pruneIntervalMs: 60_000,
    });

    const result = await resolvesWithin(limiter.tryAcquire('client-a'));
    assert.deepEqual(result, { allowed: true, retryAfterSeconds: 0 });
    // The sweep was started synchronously, but tryAcquire returned
    // while its first DELETE was still pending (cap DELETE not reached).
    assert.equal(pool.pruneExpiredCalls, 1, 'prune sweep should have started without being awaited');
    assert.equal(pool.pruneCapCalls, 0, 'cap DELETE must not have been awaited either');

    resolveExpired();
    await settle();
    assert.equal(pool.pruneCapCalls, 1, 'fire-and-forget sweep completes in the background');
  });

  it('prune skips within the interval for ordinary attempts and runs again after it', async () => {
    let now = 1_000_000;
    let upsertCalls = 0;
    const pool = new FakePool(async (sql) => {
      if (isUpsert(sql)) {
        upsertCalls += 1;
        // First call is a new key (attempts=1); later calls are ordinary
        // attempts on an existing key (attempts>1, not forced).
        return allowedRow(upsertCalls);
      }
      if (isPruneExpired(sql) || isPruneCap(sql)) return { rows: [] };
      throw new Error(`unexpected SQL: ${sql}`);
    });
    const limiter = new PostgresAccessAttemptLimiter(pool as unknown as Pool, {
      now: () => now,
      pruneIntervalMs: 60_000,
    });

    await limiter.tryAcquire('client-a');
    await settle();
    assert.equal(pool.pruneExpiredCalls, 1);
    assert.equal(pool.pruneCapCalls, 1);

    // Same instant, well within pruneIntervalMs: no new sweep.
    await limiter.tryAcquire('client-a');
    await settle();
    assert.equal(pool.pruneExpiredCalls, 1, 'prune must skip within pruneIntervalMs');
    assert.equal(pool.pruneCapCalls, 1);

    // Once the interval has elapsed, the next ordinary attempt sweeps again.
    now += 60_000;
    await limiter.tryAcquire('client-a');
    await settle();
    assert.equal(pool.pruneExpiredCalls, 2, 'prune runs again once the interval elapses');
    assert.equal(pool.pruneCapCalls, 2);
  });

  it('a new key may shorten the interval, but concurrent sweeps are coalesced and never awaited', async () => {
    let resolveExpired!: () => void;
    const pool = new FakePool(async (sql) => {
      if (isUpsert(sql)) return allowedRow(1); // every caller is a new/reset key
      if (isPruneExpired(sql)) {
        return new Promise<QueryResult>((resolve) => {
          resolveExpired = () => resolve({ rows: [] });
        });
      }
      if (isPruneCap(sql)) return { rows: [] };
      throw new Error(`unexpected SQL: ${sql}`);
    });
    const limiter = new PostgresAccessAttemptLimiter(pool as unknown as Pool, {
      now: () => 1_000_000,
      pruneIntervalMs: 60_000,
    });

    await resolvesWithin(limiter.tryAcquire('client-1'));
    assert.equal(pool.pruneExpiredCalls, 1);

    // A flood of further distinct keys while that sweep is still in
    // flight must neither block nor pile up concurrent cap deletes.
    await resolvesWithin(limiter.tryAcquire('client-2'));
    await resolvesWithin(limiter.tryAcquire('client-3'));
    assert.equal(pool.pruneExpiredCalls, 1, 'in-flight sweep is coalesced, not duplicated per new key');

    resolveExpired();
    await settle();
    assert.equal(pool.pruneCapCalls, 1);

    // With no sweep in flight, a new key may again shorten the interval.
    const shortened = await resolvesWithin(limiter.tryAcquire('client-4'));
    assert.equal(shortened.allowed, true);
    assert.equal(pool.pruneExpiredCalls, 2, 'new key starts a sweep once the previous one finished');
    resolveExpired();
    await settle();
    assert.equal(pool.pruneCapCalls, 2);
  });

  it('explicit prune() still runs both DELETEs awaited, even within the interval', async () => {
    const pool = new FakePool(async (sql) => {
      if (isUpsert(sql)) return allowedRow(1);
      if (isPruneExpired(sql) || isPruneCap(sql)) return { rows: [] };
      throw new Error(`unexpected SQL: ${sql}`);
    });
    const limiter = new PostgresAccessAttemptLimiter(pool as unknown as Pool, {
      now: () => 1_000_000,
      pruneIntervalMs: 60_000,
      maxTrackedKeys: 7,
    });

    await limiter.tryAcquire('client-a');
    await settle();
    assert.equal(pool.pruneExpiredCalls, 1);

    pool.calls.length = 0;
    await limiter.prune();
    assert.equal(pool.pruneExpiredCalls, 1, 'explicit prune runs the expired sweep regardless of the interval');
    assert.equal(pool.pruneCapCalls, 1, 'explicit prune runs the cap sweep');
    const capCall = pool.calls.find((call) => isPruneCap(call.sql));
    assert.equal(capCall?.sql, POSTGRES_ACCESS_RATE_LIMIT_PRUNE_CAP_SQL);
    assert.deepEqual(capCall?.params, [7]);
    const expiredCall = pool.calls.find((call) => isPruneExpired(call.sql));
    assert.equal(expiredCall?.sql, POSTGRES_ACCESS_RATE_LIMIT_PRUNE_EXPIRED_SQL);
  });

  it('prune rejection is swallowed: allowed attempt still succeeds and nothing is unhandled', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      let failExpired = true;
      let failCap = false;
      const pool = new FakePool(async (sql) => {
        if (isUpsert(sql)) return allowedRow(1);
        if (isPruneExpired(sql)) {
          if (failExpired) throw new Error('expired prune failed');
          return { rows: [] };
        }
        if (isPruneCap(sql)) {
          if (failCap) throw new Error('cap prune failed');
          return { rows: [] };
        }
        throw new Error(`unexpected SQL: ${sql}`);
      });
      const limiter = new PostgresAccessAttemptLimiter(pool as unknown as Pool, {
        now: () => 1_000_000,
        pruneIntervalMs: 60_000,
      });

      // First DELETE rejects.
      const first = await resolvesWithin(limiter.tryAcquire('client-a'));
      assert.deepEqual(first, { allowed: true, retryAfterSeconds: 0 });
      await settle();
      assert.equal(pool.pruneCapCalls, 0, 'second DELETE is not attempted after the first rejects');

      // Now the first DELETE succeeds but the cap DELETE rejects.
      failExpired = false;
      failCap = true;
      const second = await resolvesWithin(limiter.tryAcquire('client-b'));
      assert.deepEqual(second, { allowed: true, retryAfterSeconds: 0 });
      await settle();
      assert.equal(pool.pruneCapCalls, 1);

      assert.deepEqual(unhandled, [], 'fire-and-forget prune rejections must never be unhandled');

      // The explicit path, by contrast, is awaited and reports failure.
      await assert.rejects(() => limiter.prune(), /cap prune failed/);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });

  it('blocked attempts never trigger a prune', async () => {
    const pool = new FakePool(async (sql) => {
      if (isUpsert(sql)) return { rows: [] }; // WHERE blocked the update: no RETURNING row
      if (isBlockedSelect(sql)) {
        return {
          rows: [{
            client_key: 'client-a',
            attempts: 10,
            retry_after_seconds: 42,
            window_expires_at: new Date(1_042_000),
          }],
        };
      }
      if (isPruneExpired(sql) || isPruneCap(sql)) return { rows: [] };
      throw new Error(`unexpected SQL: ${sql}`);
    });
    const limiter = new PostgresAccessAttemptLimiter(pool as unknown as Pool, {
      now: () => 1_000_000,
      pruneIntervalMs: 60_000,
    });

    const result = await limiter.tryAcquire('client-a');
    assert.deepEqual(result, { allowed: false, retryAfterSeconds: 42 });
    await settle();
    assert.equal(pool.pruneExpiredCalls, 0, 'blocked attempt must not prune expired rows');
    assert.equal(pool.pruneCapCalls, 0, 'blocked attempt must not run the cap delete');
  });
});
