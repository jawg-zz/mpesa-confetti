import type { Pool } from 'pg';
import {
  ACCESS_ATTEMPT_MAX_ATTEMPTS,
  ACCESS_ATTEMPT_MAX_TRACKED_KEYS,
  ACCESS_ATTEMPT_WINDOW_MS,
  MemorySharedAccessLimiter,
  type AccessAttemptLimiter,
  type AccessAttemptLimiterOptions,
  type AccessAttemptResult,
  type AccessRateLimiterBackend,
  type SharedAccessLimiter,
} from './access-attempt-limiter';

/**
 * Default cadence for the opportunistic prune sweep. Ordinary (non-new-key)
 * allowed attempts trigger it at most once per this interval per process;
 * a new/reset key (attempts === 1) may shorten that wait, but the sweep is
 * still only ever started fire-and-forget from the request path.
 */
export const ACCESS_RATE_LIMIT_PRUNE_INTERVAL_MS = 60_000;
export const POSTGRES_ACCESS_RATE_LIMIT_PRUNE_INTERVAL_MS = ACCESS_RATE_LIMIT_PRUNE_INTERVAL_MS;

/**
 * One atomic statement per attempt. No SELECT-then-write: the INSERT
 * creates a fresh row (attempts=1, window now()..now()+window), and on
 * conflict the DO UPDATE only runs when the stored window has expired
 * (reset to 1 with a fresh window) or attempts < max (increment). The
 * WHERE clause guards the update, and the CASEs preserve the stored
 * window/count otherwise, so once attempts >= max a failed attempt
 * does not extend the expiry or increment the count. When WHERE blocks
 * the update, Postgres updates/returns no row -- that empty RETURNING
 * is the blocked signal, and the caller then does a read-only SELECT
 * (blocked path only) to derive Retry-After from the DB-clock expiry.
 * All values are parameterized: $1 client_key, $2 windowMs, $3 maxAttempts.
 * All window arithmetic uses the database clock (now()), so replica
 * clock skew is irrelevant.
 */
export const POSTGRES_ACCESS_RATE_LIMIT_UPSERT_SQL = `
INSERT INTO confetti_v2.access_rate_limits (client_key, window_start, window_expires_at, attempts, updated_at)
VALUES ($1, now(), now() + ($2::int * interval '1 millisecond'), 1, now())
ON CONFLICT (client_key) DO UPDATE SET
  window_start = CASE
    WHEN confetti_v2.access_rate_limits.window_expires_at <= now() THEN now()
    ELSE confetti_v2.access_rate_limits.window_start
  END,
  window_expires_at = CASE
    WHEN confetti_v2.access_rate_limits.window_expires_at <= now() THEN now() + ($2::int * interval '1 millisecond')
    ELSE confetti_v2.access_rate_limits.window_expires_at
  END,
  attempts = CASE
    WHEN confetti_v2.access_rate_limits.window_expires_at <= now() THEN 1
    ELSE confetti_v2.access_rate_limits.attempts + 1
  END,
  updated_at = now()
WHERE confetti_v2.access_rate_limits.window_expires_at <= now()
   OR confetti_v2.access_rate_limits.attempts < $3
RETURNING client_key, window_start, window_expires_at, attempts`;

/** Read-only blocked-path lookup; retry is computed from DB time (now()). */
export const POSTGRES_ACCESS_RATE_LIMIT_SELECT_SQL = `
SELECT client_key, window_start, window_expires_at, attempts,
       now() AS db_now,
       EXTRACT(EPOCH FROM (window_expires_at - now())) AS retry_after_seconds
FROM confetti_v2.access_rate_limits
WHERE client_key = $1`;

/** Opportunistic prune: delete rows whose window has expired (DB clock). */
export const POSTGRES_ACCESS_RATE_LIMIT_PRUNE_EXPIRED_SQL = `
DELETE FROM confetti_v2.access_rate_limits
WHERE window_expires_at <= now()`;

/**
 * Opportunistic cap: $1 is the tracked-key cap (default 10,000). Ordering
 * newest-first and skipping the first $1 rows (OFFSET) keeps the newest
 * cap rows and deletes the older excess beyond the cap.
 */
export const POSTGRES_ACCESS_RATE_LIMIT_PRUNE_CAP_SQL = `
DELETE FROM confetti_v2.access_rate_limits
WHERE client_key IN (
  SELECT client_key
  FROM confetti_v2.access_rate_limits
  ORDER BY window_start DESC, client_key DESC
  OFFSET $1
)`;

export interface PostgresAccessAttemptLimiterOptions extends Omit<AccessAttemptLimiterOptions, 'now' | 'clock'> {
  /** Clock used ONLY to throttle opportunistic pruning, never for window decisions (those use DB now()). */
  now?: () => number;
  clock?: () => number;
  pruneIntervalMs?: number;
}

function positiveInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value)) : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function field(row: Record<string, unknown>, ...names: string[]): unknown {
  for (const name of names) {
    if (name in row && row[name] !== undefined) return row[name];
  }
  return undefined;
}

function toCount(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function toTimeMs(value: unknown): number | undefined {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Epoch seconds (small) vs epoch milliseconds (large, e.g. Date.now()).
    return value > 10_000_000_000 ? value : value * 1000;
  }
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && /^-?\d+(\.\d+)?$/.test(value.trim())) return toTimeMs(numeric);
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function retryAfterFromRow(row: Record<string, unknown> | undefined, fallbackSeconds: number): number {
  const fallback = Math.max(1, Math.ceil(fallbackSeconds));
  if (!row) return fallback;
  const direct = toCount(field(row, 'retry_after_seconds', 'retryAfterSeconds', 'retry_after', 'retryAfter'));
  if (direct !== undefined) return Math.max(1, Math.ceil(direct));
  const expires = toTimeMs(field(row, 'window_expires_at', 'windowExpiresAt', 'expires_at', 'expiresAt', 'expiry', 'expires'));
  if (expires !== undefined) {
    const dbNow = toTimeMs(field(row, 'db_now', 'dbNow', 'now', 'current_timestamp', 'server_now', 'serverNow'));
    const reference = dbNow ?? Date.now();
    return Math.max(1, Math.ceil((expires - reference) / 1000));
  }
  return fallback;
}

function explicitAllowed(row: Record<string, unknown>): boolean | undefined {
  for (const name of ['allowed', 'is_allowed', 'isAllowed', 'acquired', 'is_acquired']) {
    if (typeof row[name] === 'boolean') return row[name];
  }
  for (const name of ['blocked', 'is_blocked', 'isBlocked']) {
    if (typeof row[name] === 'boolean') return !row[name];
  }
  return undefined;
}

/**
 * Shared, PostgreSQL-backed access-attempt limiter. Safe under
 * concurrent calls because each attempt is decided by the single
 * atomic upsert above (row-level conflict handling in Postgres), never
 * by a SELECT followed by a write. See the SQL comment for the
 * blocked-path Retry-After lookup.
 */
export class PostgresAccessAttemptLimiter implements SharedAccessLimiter {
  readonly backend = 'postgres' as const;
  readonly maxAttempts: number;
  readonly windowMs: number;
  readonly windowSeconds: number;
  readonly maxTrackedKeys: number;
  readonly pruneIntervalMs: number;
  private readonly pool: Pool;
  private readonly nowFn: () => number;
  private lastPruneAt = Number.NEGATIVE_INFINITY;
  private pruneInFlight = false;

  constructor(
    pool: Pool,
    optionsOrMaxAttempts: PostgresAccessAttemptLimiterOptions | number = {},
    windowMs?: number,
    maxTrackedKeys?: number,
  ) {
    if (!pool || typeof pool.query !== 'function') {
      throw new Error('PostgresAccessAttemptLimiter requires a pg Pool.');
    }
    this.pool = pool;
    const options: PostgresAccessAttemptLimiterOptions = typeof optionsOrMaxAttempts === 'number' ? {} : optionsOrMaxAttempts;
    const positionalMax = typeof optionsOrMaxAttempts === 'number' ? optionsOrMaxAttempts : undefined;
    this.maxAttempts = positiveInt(positionalMax ?? options.maxAttempts ?? options.limit, ACCESS_ATTEMPT_MAX_ATTEMPTS);
    const windowOption = windowMs ?? options.windowMs ?? (options.windowSeconds !== undefined ? options.windowSeconds * 1000 : undefined);
    this.windowMs = positiveInt(windowOption, ACCESS_ATTEMPT_WINDOW_MS);
    this.windowSeconds = Math.max(1, Math.ceil(this.windowMs / 1000));
    this.maxTrackedKeys = positiveInt(
      maxTrackedKeys ?? options.maxTrackedKeys ?? options.maxTrackedClientKeys ?? options.maxKeys,
      ACCESS_ATTEMPT_MAX_TRACKED_KEYS,
    );
    this.pruneIntervalMs = positiveInt(options.pruneIntervalMs, ACCESS_RATE_LIMIT_PRUNE_INTERVAL_MS);
    // Local clock is used only to throttle opportunistic pruning; all
    // window/expiry decisions happen in SQL with now().
    this.nowFn = options.now ?? options.clock ?? (() => Date.now());
  }

  get maxTrackedClientKeys(): number {
    return this.maxTrackedKeys;
  }

  get maxKeys(): number {
    return this.maxTrackedKeys;
  }

  async tryAcquire(key: string | undefined | null): Promise<AccessAttemptResult> {
    const clientKey = key?.trim() ? key.trim() : 'unknown';
    const result = await this.pool.query(POSTGRES_ACCESS_RATE_LIMIT_UPSERT_SQL, [clientKey, this.windowMs, this.maxAttempts]);
    const rows = (isRecord(result) && Array.isArray(result.rows) ? result.rows : []) as Array<Record<string, unknown>>;
    if (rows.length > 0) {
      const row = isRecord(rows[0]) ? rows[0] : {};
      const allowed = explicitAllowed(row) ?? true;
      if (!allowed) {
        return { allowed: false, retryAfterSeconds: retryAfterFromRow(row, this.windowSeconds) };
      }
      // Allowed path: no extra round trip is needed for Retry-After
      // (it is 0). Prune opportunistically, but NEVER in the request
      // path: the sweep (two DELETEs, including the full ORDER BY/OFFSET
      // cap delete) is started fire-and-forget -- not awaited -- and its
      // rejection is handled here, so it can neither delay nor fail an
      // otherwise-allowed attempt, and can never surface as an unhandled
      // rejection. A fresh/reset window (attempts === 1, i.e. a new or
      // just-expired key) may shorten the prune interval (see
      // pruneOpportunistically), but blocked attempts never reach this
      // code, so they never trigger a prune/eviction.
      const attempts = toCount(field(row, 'attempts', 'attempt_count', 'attempts_count', 'count'));
      this.scheduleOpportunisticPrune(attempts === 1);
      return { allowed: true, retryAfterSeconds: 0 };
    }
    // Blocked: the WHERE clause prevented any modification and RETURNING
    // produced no row. Fetch expiry read-only using DB time to compute
    // Retry-After; this SELECT never writes.
    const retryAfterSeconds = await this.retryAfterForBlocked(clientKey);
    return { allowed: false, retryAfterSeconds };
  }

  /** Alias for {@link tryAcquire}. */
  async attempt(key: string | undefined | null): Promise<AccessAttemptResult> {
    return this.tryAcquire(key);
  }

  /**
   * Explicit prune for tests/admin use: delete expired rows, then delete
   * the oldest rows beyond the tracked-key cap, and await both. Unlike
   * the opportunistic request-path sweep this is awaited (and may
   * reject), so a caller that explicitly asks for a sweep learns whether
   * the DELETEs succeeded. Parameterized ($1 = cap); expired rows have
   * no parameters to bind. The cap sweep is best-effort under concurrent
   * inserts (see docs/staging-deployment.md), not a strict invariant.
   */
  async prune(): Promise<void> {
    this.lastPruneAt = this.nowFn();
    await this.pool.query(POSTGRES_ACCESS_RATE_LIMIT_PRUNE_EXPIRED_SQL);
    await this.pool.query(POSTGRES_ACCESS_RATE_LIMIT_PRUNE_CAP_SQL, [this.maxTrackedKeys]);
  }

  /**
   * Start an opportunistic prune without awaiting it. This never throws
   * and never returns a promise to the request path: throttling is
   * decided synchronously here, the sweep is launched fire-and-forget,
   * and any rejection is handled inline, so a prune error can neither
   * fail/delay the current request nor become an unhandled rejection.
   * The explicit {@link prune} method remains the awaited path for
   * tests/admin use.
   */
  private scheduleOpportunisticPrune(force: boolean): void {
    try {
      void this.pruneOpportunistically(force).catch(() => {
        // Belt-and-braces: pruneOpportunistically already swallows pool
        // errors; this handler guarantees no unhandled rejection even if
        // anything else in the fire-and-forget path rejects.
      });
    } catch {
      // Scheduling maintenance must never fail an otherwise-allowed
      // attempt; a later sweep (new key or next interval) retries.
    }
  }

  private async pruneOpportunistically(force: boolean): Promise<void> {
    const now = this.nowFn();
    const withinInterval = now - this.lastPruneAt < this.pruneIntervalMs;
    // Throttle: ordinary allowed attempts prune at most once per
    // pruneIntervalMs per process. The force flag (a new/reset key,
    // attempts === 1 -- the only way the row count grows) may shorten
    // that wait, but it is still fire-and-forget from the caller, and a
    // force-shortened sweep is coalesced into one already in flight so
    // a flood of distinct keys cannot pile up concurrent cap deletes.
    if (withinInterval && !force) return;
    if (withinInterval && force && this.pruneInFlight) return;
    // Claim the slot before awaiting so concurrent allowed attempts in
    // this process do not all prune at once.
    this.lastPruneAt = now;
    this.pruneInFlight = true;
    try {
      await this.pool.query(POSTGRES_ACCESS_RATE_LIMIT_PRUNE_EXPIRED_SQL);
      await this.pool.query(POSTGRES_ACCESS_RATE_LIMIT_PRUNE_CAP_SQL, [this.maxTrackedKeys]);
    } catch {
      // Opportunistic maintenance must not fail an otherwise-allowed
      // attempt; the next sweep (new key or next interval) retries.
    } finally {
      this.pruneInFlight = false;
    }
  }

  private async retryAfterForBlocked(clientKey: string): Promise<number> {
    try {
      const result = await this.pool.query(POSTGRES_ACCESS_RATE_LIMIT_SELECT_SQL, [clientKey]);
      const rows = (isRecord(result) && Array.isArray(result.rows) ? result.rows : []) as Array<Record<string, unknown>>;
      const row = rows[0] && isRecord(rows[0]) ? rows[0] : undefined;
      return retryAfterFromRow(row, this.windowSeconds);
    } catch {
      return Math.max(1, this.windowSeconds);
    }
  }
}

export { PostgresAccessAttemptLimiter as PostgresSharedAccessLimiter };
export { PostgresAccessAttemptLimiter as PostgresAccessRateLimiter };
export { PostgresAccessAttemptLimiter as PostgresRateLimitStore };

export interface CreateSharedAccessLimiterOptions extends PostgresAccessAttemptLimiterOptions {
  pool?: Pool | null;
  storage?: string;
  backend?: AccessRateLimiterBackend;
  memory?: boolean;
  useMemory?: boolean;
  memoryStorage?: boolean;
  limiter?: AccessAttemptLimiter;
  memoryLimiter?: AccessAttemptLimiter;
}

/**
 * Select the shared limiter: the memory wrapper only for the explicit
 * local memory adapter, otherwise the PostgreSQL-backed limiter.
 * Accepts either positional `(pool, useMemory[, options])` (as used by
 * module.ts with the captured `memoryStorage` flag) or an options
 * object `{ pool, storage|'memory' }` / `{ pool, backend }`.
 */
export function createSharedAccessLimiter(
  poolOrOptions?: Pool | null | CreateSharedAccessLimiterOptions,
  useMemoryOrOptions?: boolean | CreateSharedAccessLimiterOptions,
): SharedAccessLimiter {
  let pool: Pool | null | undefined;
  let useMemory = false;
  let options: CreateSharedAccessLimiterOptions = {};

  const applyOptions = (value: CreateSharedAccessLimiterOptions) => {
    options = { ...options, ...value };
    if ('pool' in value) pool = value.pool;
    if (value.memoryStorage !== undefined) useMemory = value.memoryStorage;
    if (value.useMemory !== undefined) useMemory = value.useMemory;
    if (value.memory !== undefined) useMemory = value.memory;
    if (value.backend !== undefined) useMemory = value.backend === 'memory';
    if (value.storage !== undefined) useMemory = value.storage === 'memory';
  };

  if (poolOrOptions && typeof (poolOrOptions as Pool).query === 'function') {
    pool = poolOrOptions as Pool;
  } else if (poolOrOptions && typeof poolOrOptions === 'object') {
    applyOptions(poolOrOptions as CreateSharedAccessLimiterOptions);
  } else if (poolOrOptions === null) {
    pool = null;
  }

  if (typeof useMemoryOrOptions === 'boolean') {
    useMemory = useMemoryOrOptions;
  } else if (useMemoryOrOptions && typeof useMemoryOrOptions === 'object') {
    applyOptions(useMemoryOrOptions);
  }

  if (useMemory) {
    const inner = options.limiter ?? options.memoryLimiter;
    return inner ? new MemorySharedAccessLimiter(inner) : new MemorySharedAccessLimiter(options);
  }
  if (!pool) {
    throw new Error('Postgres access rate limiter requires a pg Pool (DATABASE_URL) unless the explicit memory adapter is selected.');
  }
  return new PostgresAccessAttemptLimiter(pool, options);
}

export const createAccessRateLimiter = createSharedAccessLimiter;
