import { Injectable } from '@nestjs/common';

export const ACCESS_ATTEMPT_MAX_ATTEMPTS = 10;
export const ACCESS_ATTEMPT_WINDOW_MS = 5 * 60 * 1000;

export const ACCESS_ATTEMPT_MAX_TRACKED_KEYS = 10_000;
/** Alias for the default bound on tracked client keys. */
export const MAX_TRACKED_CLIENT_KEYS = ACCESS_ATTEMPT_MAX_TRACKED_KEYS;
export const ACCESS_ATTEMPT_MAX_TRACKED_CLIENT_KEYS = ACCESS_ATTEMPT_MAX_TRACKED_KEYS;

export interface AccessAttemptLimiterOptions {
  now?: () => number;
  clock?: () => number;
  maxAttempts?: number;
  limit?: number;
  windowMs?: number;
  windowSeconds?: number;
  maxTrackedKeys?: number;
  maxTrackedClientKeys?: number;
  maxKeys?: number;
}

export interface AccessAttemptResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

/** Structural request shape — avoids a dependency on @types/express. */
export interface AccessAttemptRequestLike {
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
  socket?: { remoteAddress?: string } | null;
  connection?: { remoteAddress?: string } | null;
}

/**
 * Client key for access attempts: the LAST non-empty X-Forwarded-For
 * entry when present, otherwise request.ip, otherwise the socket
 * remote address. Earlier entries are client-controlled and can be
 * spoofed to evade limits; the last entry is the hop appended by the
 * trusted Nginx proxy (`$proxy_add_x_forwarded_for`). That trust is
 * only valid when the API is reachable solely through a trusted
 * proxy / real-IP setup that strips or appends X-Forwarded-For (see
 * docs/staging-deployment.md) — a directly reachable API must not
 * trust the header at all.
 */
export function accessClientKey(request?: AccessAttemptRequestLike | null): string {
  const forwarded = request?.headers?.['x-forwarded-for'] ?? request?.headers?.['X-Forwarded-For'];
  const values = Array.isArray(forwarded) ? forwarded : forwarded ? [forwarded] : [];
  for (let i = values.length - 1; i >= 0; i -= 1) {
    const parts = values[i]?.split(',') ?? [];
    for (let j = parts.length - 1; j >= 0; j -= 1) {
      const last = parts[j]?.trim();
      if (last) return last;
    }
  }
  if (request?.ip?.trim()) return request.ip.trim();
  return request?.socket?.remoteAddress?.trim() || request?.connection?.remoteAddress?.trim() || 'unknown';
}

function positiveInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value)) : fallback;
}

/**
 * In-memory sliding-window limiter for POST /api/access and for failed
 * ReadAccessGuard attempts, per client key. Blocked attempts are not
 * recorded, so they cannot extend the window or evict other keys.
 * Expired timestamps are pruned per key on every attempt and, when a
 * new key needs room, expired keys are pruned before the oldest
 * tracked key is evicted. The number of tracked client keys is hard
 * capped (`maxTrackedKeys`, default 10,000), so live keys cannot grow
 * the map unboundedly. This synchronous class itself is per-process
 * only; the shared PostgreSQL limiter (see docs / module wiring) is
 * used whenever the explicit memory adapter is not selected.
 */
@Injectable()
export class AccessAttemptLimiter {
  readonly maxAttempts: number;
  readonly windowMs: number;
  readonly maxTrackedKeys: number;
  private readonly nowFn: () => number;
  private readonly attemptsByKey = new Map<string, number[]>();
  private lastPruneAt = Number.NEGATIVE_INFINITY;

  constructor(
    clockOrOptions: (() => number) | AccessAttemptLimiterOptions = {},
    maxAttempts?: number,
    windowMs?: number,
    maxTrackedKeys?: number,
  ) {
    const options: AccessAttemptLimiterOptions = typeof clockOrOptions === 'function' ? {} : clockOrOptions;
    this.nowFn = (typeof clockOrOptions === 'function' ? clockOrOptions : undefined) ?? options.now ?? options.clock ?? (() => Date.now());
    this.maxAttempts = positiveInt(maxAttempts ?? options.maxAttempts ?? options.limit, ACCESS_ATTEMPT_MAX_ATTEMPTS);
    const windowOption = windowMs ?? options.windowMs ?? (options.windowSeconds !== undefined ? options.windowSeconds * 1000 : undefined);
    this.windowMs = positiveInt(windowOption, ACCESS_ATTEMPT_WINDOW_MS);
    this.maxTrackedKeys = positiveInt(
      maxTrackedKeys ?? options.maxTrackedKeys ?? options.maxTrackedClientKeys ?? options.maxKeys,
      ACCESS_ATTEMPT_MAX_TRACKED_KEYS,
    );
  }

  /** Alias for the hard cap on tracked client keys. */
  get maxTrackedClientKeys(): number {
    return this.maxTrackedKeys;
  }

  /** Alias for the hard cap on tracked client keys. */
  get maxKeys(): number {
    return this.maxTrackedKeys;
  }

  /** Number of client keys currently tracked (before any lazy pruning). */
  get size(): number {
    return this.attemptsByKey.size;
  }

  /** Record an attempt if the window has capacity; otherwise report retry-after. */
  tryAcquire(key: string | undefined | null): AccessAttemptResult {
    const now = this.nowFn();
    const clientKey = key?.trim() ? key.trim() : 'unknown';
    const retained = this.pruneKey(clientKey, now);
    if (retained.length < this.maxAttempts) {
      // Only a brand-new key can grow the map; existing keys never evict.
      if (!this.attemptsByKey.has(clientKey)) this.makeRoomForNewKey(now);
      retained.push(now);
      this.attemptsByKey.set(clientKey, retained);
      return { allowed: true, retryAfterSeconds: 0 };
    }
    // Blocked: record nothing, so the attempt neither extends the
    // window nor evicts any other tracked key.
    const retryAfterSeconds = Math.max(1, Math.ceil((retained[0] + this.windowMs - now) / 1000));
    return { allowed: false, retryAfterSeconds };
  }

  /** Alias for {@link tryAcquire}. */
  attempt(key: string | undefined | null): AccessAttemptResult {
    return this.tryAcquire(key);
  }

  /** Drop expired timestamps for every tracked key, deleting empty keys. */
  prune(): void {
    this.pruneAll(this.nowFn());
  }

  private pruneAll(now: number): void {
    for (const key of [...this.attemptsByKey.keys()]) this.pruneKey(key, now);
    this.lastPruneAt = now;
  }

  /** Clear one client's window, or all windows when no key is given. */
  reset(key?: string): void {
    if (key === undefined) this.attemptsByKey.clear();
    else this.attemptsByKey.delete(key.trim() || 'unknown');
  }

  private pruneKey(key: string, now: number): number[] {
    const cutoff = now - this.windowMs;
    const retained = (this.attemptsByKey.get(key) ?? []).filter((timestamp) => timestamp > cutoff);
    if (retained.length > 0) this.attemptsByKey.set(key, retained);
    else this.attemptsByKey.delete(key);
    return retained;
  }

  /**
   * Make room for a new key without ever exceeding the hard cap:
   * prune expired keys first, then evict the oldest tracked key(s)
   * (Map insertion order) until there is room for one more.
   */
  private makeRoomForNewKey(now: number): void {
    if (this.attemptsByKey.size < this.maxTrackedKeys) return;
    if (this.lastPruneAt !== now) this.pruneAll(now);
    while (this.attemptsByKey.size >= this.maxTrackedKeys) {
      const oldest = this.attemptsByKey.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.attemptsByKey.delete(oldest);
    }
  }
}

export type AccessRateLimiterBackend = 'postgres' | 'memory';

/**
 * Narrow async limiter interface used by ReadAccessGuard and
 * AccessController. Implementations: MemorySharedAccessLimiter
 * (delegates to the synchronous AccessAttemptLimiter above, unchanged)
 * and PostgresAccessAttemptLimiter (shared, DB-clock, atomic upsert).
 */
export interface SharedAccessLimiter {
  readonly backend: AccessRateLimiterBackend;
  tryAcquire(key: string | undefined | null): Promise<AccessAttemptResult>;
}

/** Alias names for the shared async limiter / store. */
export type RateLimitStore = SharedAccessLimiter;
export type AccessRateLimiter = SharedAccessLimiter;
export type SharedRateLimiter = SharedAccessLimiter;

/** Nest injection token for the shared async limiter. */
export const SHARED_ACCESS_LIMITER = 'SHARED_ACCESS_LIMITER';
export const ACCESS_RATE_LIMITER = SHARED_ACCESS_LIMITER;
export const RATE_LIMIT_STORE = SHARED_ACCESS_LIMITER;

/** Backend name for a limiter instance, falling back when unset (e.g. the sync class). */
export function accessRateLimiterBackend(
  limiter: unknown,
  fallback: AccessRateLimiterBackend = 'memory',
): AccessRateLimiterBackend {
  const backend = (limiter as { backend?: unknown } | null | undefined)?.backend;
  return backend === 'postgres' || backend === 'memory' ? backend : fallback;
}

/**
 * Async memory wrapper delegating to the existing synchronous
 * AccessAttemptLimiter, so the explicit local memory adapter (tests,
 * smoke) behaves exactly as before.
 */
@Injectable()
export class MemorySharedAccessLimiter implements SharedAccessLimiter {
  readonly backend = 'memory' as const;
  readonly limiter: AccessAttemptLimiter;

  constructor(limiterOrOptions: AccessAttemptLimiter | AccessAttemptLimiterOptions = {}) {
    this.limiter = limiterOrOptions instanceof AccessAttemptLimiter ? limiterOrOptions : new AccessAttemptLimiter(limiterOrOptions);
  }

  get maxAttempts(): number { return this.limiter.maxAttempts; }
  get windowMs(): number { return this.limiter.windowMs; }
  get maxTrackedKeys(): number { return this.limiter.maxTrackedKeys; }
  get maxTrackedClientKeys(): number { return this.limiter.maxTrackedKeys; }
  get size(): number { return this.limiter.size; }

  async tryAcquire(key: string | undefined | null): Promise<AccessAttemptResult> {
    return this.limiter.tryAcquire(key);
  }

  /** Alias for {@link tryAcquire}. */
  async attempt(key: string | undefined | null): Promise<AccessAttemptResult> {
    return this.tryAcquire(key);
  }
}

export { MemorySharedAccessLimiter as MemoryAccessAttemptLimiter };
