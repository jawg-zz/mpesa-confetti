import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { ExecutionContext } from '@nestjs/common';
import { ReadAccessGuard, type ReadAccessRequestLike, type ReadAccessResponseLike } from '../src/auth/read-access.guard';
import {
  AccessAttemptLimiter,
  MemorySharedAccessLimiter,
} from '../src/auth/access-attempt-limiter';
import {

  POSTGRES_ACCESS_RATE_LIMIT_PRUNE_CAP_SQL,
  POSTGRES_ACCESS_RATE_LIMIT_PRUNE_EXPIRED_SQL,
  POSTGRES_ACCESS_RATE_LIMIT_SELECT_SQL,
  POSTGRES_ACCESS_RATE_LIMIT_UPSERT_SQL,
  PostgresAccessAttemptLimiter,
  PostgresSharedAccessLimiter,
  createSharedAccessLimiter,
} from '../src/auth/postgres-access-limiter';

// module.ts resolves trusted-proxy hops at import; give tests an explicit valid default.
if (!process.env.CONFETTI_V2_TRUST_PROXY_HOPS) process.env.CONFETTI_V2_TRUST_PROXY_HOPS = '1';

// Contract-level tests only: no local Postgres is available here, so a
// fake Pool captures the SQL/parameters and emulates the documented
// ON CONFLICT ... WHERE semantics (insert / reset-if-expired /
// increment-if-below-max / return-no-row-if-blocked). Real-Postgres
// behaviour is verified by the migration rehearsal / live staging.

const T0 = 1_700_000_000_000;

interface FakeRow {
  client_key: string;
  window_start: number;
  window_expires_at: number;
  attempts: number;
}

class FakePool {
  calls: Array<{ sql: string; values?: unknown[] }> = [];
  rowsByKey = new Map<string, FakeRow>();
  dbNowMs = T0;
  selectMode: 'retry' | 'dates' = 'retry';

  seed(row: FakeRow): void {
    this.rowsByKey.set(row.client_key, { ...row });
  }
  snapshot(key: string): FakeRow | undefined {
    const row = this.rowsByKey.get(key);
    return row ? { ...row } : undefined;
  }
  clearCalls(): void {
    this.calls = [];
  }
  inserts(): Array<{ sql: string; values?: unknown[] }> {
    return this.calls.filter((c) => c.sql.includes('INSERT INTO confetti_v2.access_rate_limits'));
  }
  selects(): Array<{ sql: string; values?: unknown[] }> {
    return this.calls.filter((c) => c.sql.trim().startsWith('SELECT'));
  }
  deletes(): Array<{ sql: string; values?: unknown[] }> {
    return this.calls.filter((c) => c.sql.trim().startsWith('DELETE'));
  }

  query = async (sql: string, values?: unknown[]) => {
    this.calls.push({ sql, values });
    if (sql.includes('INSERT INTO confetti_v2.access_rate_limits')) {
      const [key, windowMs, maxAttempts] = values as [string, number, number];
      const existing = this.rowsByKey.get(key);
      if (!existing || existing.window_expires_at <= this.dbNowMs) {
        const row: FakeRow = {
          client_key: key,
          window_start: this.dbNowMs,
          window_expires_at: this.dbNowMs + windowMs,
          attempts: 1,
        };
        this.rowsByKey.set(key, row);
        return { rows: [publicRow(row)], rowCount: 1 };
      }
      if (existing.attempts < maxAttempts) {
        existing.attempts += 1;
        return { rows: [publicRow(existing)], rowCount: 1 };
      }
      // Blocked: WHERE clause prevents the update, so RETURNING yields no row.
      return { rows: [], rowCount: 0 };
    }
    if (sql.trim().startsWith('DELETE') && sql.includes('window_expires_at <= now()')) {
      let deleted = 0;
      for (const [key, row] of [...this.rowsByKey.entries()]) {
        if (row.window_expires_at <= this.dbNowMs) {
          this.rowsByKey.delete(key);
          deleted += 1;
        }
      }
      return { rows: [], rowCount: deleted };
    }
    if (sql.trim().startsWith('DELETE') && sql.includes('OFFSET')) {
      const cap = values?.[0] as number;
      const sorted = [...this.rowsByKey.values()].sort(
        (a, b) => b.window_start - a.window_start || (a.client_key < b.client_key ? 1 : -1),
      );
      const excess = sorted.slice(cap);
      for (const row of excess) this.rowsByKey.delete(row.client_key);
      return { rows: [], rowCount: excess.length };
    }
    if (sql.includes('FROM confetti_v2.access_rate_limits') && sql.includes('WHERE client_key = $1')) {
      const key = values?.[0] as string;
      const row = this.rowsByKey.get(key);
      if (!row) return { rows: [], rowCount: 0 };
      if (this.selectMode === 'dates') {
        return {
          rows: [{
            client_key: row.client_key,
            window_start: new Date(row.window_start).toISOString(),
            window_expires_at: new Date(row.window_expires_at).toISOString(),
            attempts: row.attempts,
            db_now: new Date(this.dbNowMs).toISOString(),
          }],
          rowCount: 1,
        };
      }
      return {
        rows: [{
          client_key: row.client_key,
          window_start: new Date(row.window_start),
          window_expires_at: new Date(row.window_expires_at),
          attempts: row.attempts,
          db_now: new Date(this.dbNowMs),
          retry_after_seconds: (row.window_expires_at - this.dbNowMs) / 1000,
        }],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  };
}

function publicRow(row: FakeRow) {
  return {
    client_key: row.client_key,
    window_start: new Date(row.window_start),
    window_expires_at: new Date(row.window_expires_at),
    attempts: row.attempts,
  };
}

describe('PostgresAccessAttemptLimiter SQL contract (fake Pool)', () => {
  it('defaults to 10 attempts / 5 minutes / 10,000 keys and uses one parameterized atomic upsert per attempt', async () => {
    const pool = new FakePool();
    const limiter = new PostgresAccessAttemptLimiter(pool as never);
    assert.equal(limiter.backend, 'postgres');
    assert.equal(limiter.maxAttempts, 10);
    assert.equal(limiter.windowMs, 300_000);
    assert.equal(limiter.windowSeconds, 300);
    assert.equal(limiter.maxTrackedKeys, 10_000);
    assert.equal(PostgresSharedAccessLimiter, PostgresAccessAttemptLimiter);

    const result = await limiter.tryAcquire('read:203.0.113.9');
    assert.deepEqual(result, { allowed: true, retryAfterSeconds: 0 });

    // First (and decision) statement is the upsert: no SELECT-then-write race.
    assert.match(pool.calls[0].sql, /INSERT INTO confetti_v2\.access_rate_limits/);
    assert.equal(pool.inserts().length, 1);
    const upsert = pool.inserts()[0];
    assert.equal(upsert.sql, POSTGRES_ACCESS_RATE_LIMIT_UPSERT_SQL);
    assert.deepEqual(upsert.values, ['read:203.0.113.9', 300_000, 10]);
    assert.ok(!upsert.sql.includes('203.0.113.9'), 'client key is a parameter, never interpolated');
    assert.match(upsert.sql, /ON CONFLICT \(client_key\) DO UPDATE/);
    assert.match(upsert.sql, /now\(\)/);
    assert.match(upsert.sql, /window_expires_at <= now\(\)/);
    assert.match(upsert.sql, /attempts < \$3/);
    assert.match(upsert.sql, /attempts \+ 1/);
    assert.match(upsert.sql, /WHERE[\s\S]*window_expires_at <= now\(\)[\s\S]*OR[\s\S]*attempts < \$3/);
    // Allowed path needs no SELECT round trip to compute Retry-After (it is 0).
    assert.equal(pool.selects().length, 0);
  });

  it('blocks without mutating the row, without pruning, and derives Retry-After from the remaining DB-clock window', async () => {
    const pool = new FakePool();
    let pruneNow = T0;
    const limiter = new PostgresAccessAttemptLimiter(pool as never, {
      maxAttempts: 3,
      windowMs: 300_000,
      pruneIntervalMs: 60_000,
      now: () => pruneNow,
    });
    for (let i = 0; i < 3; i += 1) assert.equal((await limiter.tryAcquire('read:198.51.100.1')).allowed, true);
    const before = pool.snapshot('read:198.51.100.1');
    assert.deepEqual(before, {
      client_key: 'read:198.51.100.1',
      window_start: T0,
      window_expires_at: T0 + 300_000,
      attempts: 3,
    });

    pool.clearCalls();
    pool.dbNowMs = T0 + 120_000; // 180s remain in the window
    pruneNow = T0 + 120_000; // beyond the prune interval: a blocked attempt still must not prune
    pool.seed({ client_key: 'stale-other', window_start: T0 - 10_000, window_expires_at: T0 - 1_000, attempts: 1 });

    const blocked = await limiter.tryAcquire('read:198.51.100.1');
    assert.deepEqual(blocked, { allowed: false, retryAfterSeconds: 180 });
    assert.equal(pool.inserts().length, 1, 'blocked decision is still the single upsert');
    assert.match(pool.inserts()[0].sql, /WHERE[\s\S]*attempts < \$3/, 'blocked path is guarded by the upsert WHERE clause');
    assert.deepEqual(pool.snapshot('read:198.51.100.1'), before, 'blocked attempt neither increments nor extends expiry');
    assert.ok(pool.snapshot('stale-other'), 'blocked attempt does not trigger eviction/pruning');
    assert.equal(pool.deletes().length, 0);
    // Blocked path does one read-only SELECT (DB now) for Retry-After.
    assert.equal(pool.selects().length, 1);
    assert.equal(pool.selects()[0].sql, POSTGRES_ACCESS_RATE_LIMIT_SELECT_SQL);
    assert.deepEqual(pool.selects()[0].values, ['read:198.51.100.1']);
    assert.match(pool.selects()[0].sql, /now\(\) AS db_now/);
    assert.match(pool.selects()[0].sql, /EXTRACT\(EPOCH FROM \(window_expires_at - now\(\)\)\)/);
  });

  it('rounds Retry-After up and clamps it to at least 1 second (retry field and expiry/db-now forms)', async () => {
    const pool = new FakePool();
    const limiter = new PostgresAccessAttemptLimiter(pool as never, { maxAttempts: 1, windowMs: 300_000 });
    assert.equal((await limiter.tryAcquire('k')).allowed, true);

    pool.dbNowMs = T0 + 300_000 - 1_200; // 1.2s remain
    assert.deepEqual(await limiter.tryAcquire('k'), { allowed: false, retryAfterSeconds: 2 });

    pool.dbNowMs = T0 + 300_000 - 100; // 0.1s remain -> clamped to 1
    assert.deepEqual(await limiter.tryAcquire('k'), { allowed: false, retryAfterSeconds: 1 });

    // Same computation when the row only carries expiry + DB-now (ISO strings).
    pool.selectMode = 'dates';
    pool.dbNowMs = T0 + 300_000 - 45_000;
    assert.deepEqual(await limiter.tryAcquire('k'), { allowed: false, retryAfterSeconds: 45 });
  });

  it('resets to attempts=1 with a fresh window once the stored window expires', async () => {
    const pool = new FakePool();
    const limiter = new PostgresAccessAttemptLimiter(pool as never, { maxAttempts: 2, windowMs: 60_000 });
    assert.equal((await limiter.tryAcquire('k')).allowed, true);
    assert.equal((await limiter.tryAcquire('k')).allowed, true);
    assert.equal((await limiter.tryAcquire('k')).allowed, false);

    pool.dbNowMs = T0 + 61_000;
    pool.clearCalls();
    assert.equal((await limiter.tryAcquire('k')).allowed, true);
    assert.deepEqual(pool.snapshot('k'), {
      client_key: 'k',
      window_start: T0 + 61_000,
      window_expires_at: T0 + 121_000,
      attempts: 1,
    });
    assert.match(pool.inserts()[0].sql, /WHEN confetti_v2\.access_rate_limits\.window_expires_at <= now\(\) THEN 1/);
  });

  it('prunes expired rows and enforces the tracked-key cap (direct prune)', async () => {
    const pool = new FakePool();
    pool.seed({ client_key: 'expired', window_start: T0 - 100_000, window_expires_at: T0 - 1, attempts: 1 });
    for (const [i, key] of ['a', 'b', 'c', 'd'].entries()) {
      pool.seed({ client_key: key, window_start: T0 + i * 1_000, window_expires_at: T0 + 60_000, attempts: 1 });
    }
    const limiter = new PostgresAccessAttemptLimiter(pool as never, { maxTrackedKeys: 3 });
    await limiter.prune();

    assert.equal(pool.snapshot('expired'), undefined, 'expired row deleted');
    assert.deepEqual([...pool.rowsByKey.keys()].sort(), ['b', 'c', 'd'], 'oldest live row evicted to meet the cap');
    const expiredDelete = pool.calls.find((c) => c.sql === POSTGRES_ACCESS_RATE_LIMIT_PRUNE_EXPIRED_SQL);
    assert.ok(expiredDelete);
    assert.match(expiredDelete.sql, /DELETE FROM confetti_v2\.access_rate_limits/);
    assert.match(expiredDelete.sql, /window_expires_at <= now\(\)/);
    const capDelete = pool.calls.find((c) => c.sql === POSTGRES_ACCESS_RATE_LIMIT_PRUNE_CAP_SQL);
    assert.ok(capDelete);
    assert.deepEqual(capDelete.values, [3], 'cap is passed as a parameter');
    assert.match(capDelete.sql, /ORDER BY window_start DESC, client_key DESC/);
    assert.match(capDelete.sql, /OFFSET \$1/);
  });

  it('prunes opportunistically on a new/reset key and periodically thereafter, not on every increment', async () => {
    const pool = new FakePool();
    let pruneNow = T0;
    const limiter = new PostgresAccessAttemptLimiter(pool as never, {
      maxAttempts: 10,
      windowMs: 60_000,
      pruneIntervalMs: 60_000,
      now: () => pruneNow,
    });
    pool.seed({ client_key: 'stale-1', window_start: T0 - 5_000, window_expires_at: T0 - 1, attempts: 1 });
    assert.equal((await limiter.tryAcquire('new-key')).allowed, true);
    assert.equal(pool.snapshot('stale-1'), undefined, 'new-key attempt opportunistically prunes expired rows');

    pool.seed({ client_key: 'stale-2', window_start: T0 - 5_000, window_expires_at: T0 - 1, attempts: 1 });
    assert.equal((await limiter.tryAcquire('new-key')).allowed, true);
    assert.ok(pool.snapshot('stale-2'), 'increment within the prune interval does not sweep');

    pruneNow += 61_000;
    assert.equal((await limiter.tryAcquire('new-key')).allowed, true);
    assert.equal(pool.snapshot('stale-2'), undefined, 'periodic sweep after the interval prunes expired rows');
  });

  it('is concurrency-safe by construction: one upsert per call, never a preceding SELECT', async () => {
    const pool = new FakePool();
    const limiter = new PostgresAccessAttemptLimiter(pool as never, { maxAttempts: 3, windowMs: 300_000 });
    const results = await Promise.all([
      limiter.tryAcquire('same-key'),
      limiter.tryAcquire('same-key'),
      limiter.tryAcquire('same-key'),
      limiter.tryAcquire('same-key'),
      limiter.tryAcquire('same-key'),
    ]);
    assert.equal(results.filter((r) => r.allowed).length, 3);
    assert.equal(results.filter((r) => !r.allowed).length, 2);
    assert.ok(results.filter((r) => !r.allowed).every((r) => r.retryAfterSeconds >= 1));
    assert.equal(pool.inserts().length, 5, 'exactly one atomic upsert per attempt');
    assert.match(pool.calls[0].sql, /INSERT INTO confetti_v2\.access_rate_limits/, 'no SELECT before the first upsert');
    assert.equal(pool.snapshot('same-key')?.attempts, 3);
  });
});

describe('MemorySharedAccessLimiter (memory wrapper)', () => {
  it('delegates to the synchronous limiter with identical results and backend=memory', async () => {
    const sync = new AccessAttemptLimiter({ now: () => 1_000_000, maxAttempts: 2, windowMs: 60_000 });
    const shared = new MemorySharedAccessLimiter(sync);
    assert.equal(shared.backend, 'memory');
    assert.equal(shared.maxAttempts, 2);
    assert.deepEqual(await shared.tryAcquire('k'), { allowed: true, retryAfterSeconds: 0 });
    assert.deepEqual(await shared.tryAcquire('k'), { allowed: true, retryAfterSeconds: 0 });
    assert.deepEqual(await shared.tryAcquire('k'), { allowed: false, retryAfterSeconds: 60 });
    assert.equal(sync.size, 1);
    assert.equal(new MemorySharedAccessLimiter().backend, 'memory');
  });
});

describe('shared limiter selection and module wiring', () => {
  it('createSharedAccessLimiter chooses postgres unless the explicit memory adapter is selected', () => {
    const fakePool = { query: async () => ({ rows: [] }) } as never;
    const postgres = createSharedAccessLimiter(fakePool, false);
    assert.ok(postgres instanceof PostgresAccessAttemptLimiter);
    assert.equal(postgres.backend, 'postgres');

    const memory = createSharedAccessLimiter(null, true);
    assert.ok(memory instanceof MemorySharedAccessLimiter);
    assert.equal(memory.backend, 'memory');

    assert.ok(createSharedAccessLimiter(fakePool, true) instanceof MemorySharedAccessLimiter, 'explicit memory wins over a pool');
    assert.ok(createSharedAccessLimiter({ pool: fakePool, storage: 'memory' }) instanceof MemorySharedAccessLimiter);
    assert.ok(createSharedAccessLimiter({ pool: fakePool, storage: 'staging' }) instanceof PostgresAccessAttemptLimiter);
    assert.ok(createSharedAccessLimiter({ pool: fakePool }) instanceof PostgresAccessAttemptLimiter);
    assert.throws(() => createSharedAccessLimiter(null, false), /pg Pool/);
    assert.throws(() => createSharedAccessLimiter({ pool: null, storage: 'postgres' }), /pg Pool/);
  });

  it('module.ts wires the shared limiter into the guard, access controller, and health backend', async () => {
    const moduleSource = await readFile(new URL('../src/module.ts', import.meta.url), 'utf8');
    assert.match(moduleSource, /createSharedAccessLimiter\(pool, memoryStorage\)/);
    assert.match(moduleSource, /provide:\s*SHARED_ACCESS_LIMITER/);
    assert.match(moduleSource, /provide:\s*ReadAccessGuard[^}]*inject:\s*\[\s*SHARED_ACCESS_LIMITER[^\]]*\]/);
    assert.match(moduleSource, /@Inject\(SHARED_ACCESS_LIMITER\) private readonly accessAttemptLimiter/);
    assert.match(moduleSource, /async access\(/);
    assert.match(moduleSource, /rateLimiter:/);
  });

  it('health exposes the active limiter backend (memory wrapper and postgres fake)', async () => {
    const savedStorage = process.env.CONFETTI_V2_STORAGE;
    process.env.CONFETTI_V2_STORAGE = 'memory';
    try {
      const { HealthController } = await import('../src/module');
      assert.deepEqual(new HealthController(new MemorySharedAccessLimiter()).health(), {
        status: 'ok',
        mode: 'development',
        realPayments: false,
        rateLimiter: 'memory',
        trustProxyHops: 1,
      });
      const fakePostgres = { backend: 'postgres' as const, tryAcquire: async () => ({ allowed: true, retryAfterSeconds: 0 }) };
      assert.equal(new HealthController(fakePostgres).health().rateLimiter, 'postgres');
      assert.equal(new HealthController().health().rateLimiter, 'memory', 'falls back to the captured memory adapter selection');
    } finally {
      if (savedStorage === undefined) delete process.env.CONFETTI_V2_STORAGE;
      else process.env.CONFETTI_V2_STORAGE = savedStorage;
    }
  });

  it('guard awaits the shared limiter, checks valid tokens first, and skips the limiter when no token is set', async () => {
    const saved = process.env.CONFETTI_V2_READ_TOKEN;
    const token = 'read-secret-token-for-guard-test';
    const seenKeys: Array<string | undefined | null> = [];
    let calls = 0;
    const fakeShared = {
      backend: 'postgres' as const,
      tryAcquire: async (key: string | undefined | null) => {
        calls += 1;
        seenKeys.push(key);
        return { allowed: false, retryAfterSeconds: 17 };
      },
    };
    const guard = new ReadAccessGuard(fakeShared);
    const headers: Record<string, string> = {};
    const response: ReadAccessResponseLike = { setHeader(name, value) { headers[name] = value; } };
    const contextFor = (request: ReadAccessRequestLike): ExecutionContext =>
      ({ switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }) }) as unknown as ExecutionContext;
    try {
      process.env.CONFETTI_V2_READ_TOKEN = token;
      await assert.rejects(
        () => guard.canActivate(contextFor({ headers: { authorization: 'Bearer wrong' }, ip: '203.0.113.9' })),
        (error: unknown) => {
          const failure = error as { getStatus?: () => number };
          assert.equal(failure.getStatus?.(), 429);
          return true;
        },
      );
      assert.equal(headers['Retry-After'], '17');
      assert.deepEqual(seenKeys, ['read:203.0.113.9']);
      assert.equal(await guard.canActivate(contextFor({ headers: { authorization: `Bearer ${token}` }, ip: '203.0.113.9' })), true);
      assert.equal(calls, 1, 'valid token never consumes a limiter slot');
      delete process.env.CONFETTI_V2_READ_TOKEN;
      assert.equal(await guard.canActivate(contextFor({ headers: {} })), true);
      assert.equal(calls, 1, 'no limiter call when no read token is configured');
    } finally {
      if (saved === undefined) delete process.env.CONFETTI_V2_READ_TOKEN;
      else process.env.CONFETTI_V2_READ_TOKEN = saved;
    }
  });
});

describe('migration 006 contract', () => {
  it('creates the idempotent confetti_v2.access_rate_limits table and is registered in both migration lists', async () => {
    const sql = await readFile(new URL('../../../database/migrations/006_access_rate_limits.sql', import.meta.url), 'utf8');
    assert.match(sql, /CREATE SCHEMA IF NOT EXISTS confetti_v2/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS confetti_v2\.access_rate_limits/);
    assert.match(sql, /client_key text PRIMARY KEY/);
    assert.match(sql, /window_start timestamptz/);
    assert.match(sql, /window_expires_at timestamptz/);
    assert.match(sql, /attempts integer/);
    assert.match(sql, /CREATE INDEX IF NOT EXISTS access_rate_limits_window_expires_at_idx/);

    const migrationsSource = await readFile(new URL('../src/payments/migrations.ts', import.meta.url), 'utf8');
    assert.match(migrationsSource, /\{ file: '006_access_rate_limits\.sql', version: '006_access_rate_limits' \}/);
    assert.match(migrationsSource, /006_access_rate_limits\.sql/);

    const rehearseSource = await readFile(new URL('../../../scripts/rehearse-migration.ts', import.meta.url), 'utf8');
    assert.match(rehearseSource, /\{ file: '006_access_rate_limits\.sql', version: '006_access_rate_limits' \}/);
    assert.match(rehearseSource, /access_rate_limits/);
  });
});
