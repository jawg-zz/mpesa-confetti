import { Injectable } from '@nestjs/common';

export const ACCESS_ATTEMPT_MAX_ATTEMPTS = 10;
export const ACCESS_ATTEMPT_WINDOW_MS = 5 * 60 * 1000;

const MAX_TRACKED_CLIENT_KEYS = 10_000;

export interface AccessAttemptLimiterOptions {
  now?: () => number;
  clock?: () => number;
  maxAttempts?: number;
  limit?: number;
  windowMs?: number;
  windowSeconds?: number;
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
 * Client key for access attempts: the first X-Forwarded-For value when
 * present, otherwise request.ip, otherwise the socket remote address.
 * Only trust X-Forwarded-For behind a proxy that sets/strips it (see
 * docs/staging-deployment.md).
 */
export function accessClientKey(request?: AccessAttemptRequestLike | null): string {
  const forwarded = request?.headers?.['x-forwarded-for'] ?? request?.headers?.['X-Forwarded-For'];
  const forwardedValue = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const first = forwardedValue?.split(',')[0]?.trim();
  if (first) return first;
  if (request?.ip?.trim()) return request.ip.trim();
  return request?.socket?.remoteAddress?.trim() || request?.connection?.remoteAddress?.trim() || 'unknown';
}

function positiveInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value)) : fallback;
}

/**
 * In-memory sliding-window limiter for POST /api/access, per client key.
 * Blocked attempts are not recorded, so they cannot extend the window.
 * Expired timestamps are pruned per key on every attempt and a full
 * sweep removes expired keys, keeping the map from growing unboundedly
 * with stale entries. State is per-process only (see docs).
 */
@Injectable()
export class AccessAttemptLimiter {
  readonly maxAttempts: number;
  readonly windowMs: number;
  private readonly nowFn: () => number;
  private readonly attemptsByKey = new Map<string, number[]>();
  private lastPruneAt = Number.NEGATIVE_INFINITY;

  constructor(
    clockOrOptions: (() => number) | AccessAttemptLimiterOptions = {},
    maxAttempts?: number,
    windowMs?: number,
  ) {
    const options: AccessAttemptLimiterOptions = typeof clockOrOptions === 'function' ? {} : clockOrOptions;
    this.nowFn = (typeof clockOrOptions === 'function' ? clockOrOptions : undefined) ?? options.now ?? options.clock ?? (() => Date.now());
    this.maxAttempts = positiveInt(maxAttempts ?? options.maxAttempts ?? options.limit, ACCESS_ATTEMPT_MAX_ATTEMPTS);
    const windowOption = windowMs ?? options.windowMs ?? (options.windowSeconds !== undefined ? options.windowSeconds * 1000 : undefined);
    this.windowMs = positiveInt(windowOption, ACCESS_ATTEMPT_WINDOW_MS);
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
      retained.push(now);
      this.attemptsByKey.set(clientKey, retained);
      this.pruneAllIfOversized(now);
      return { allowed: true, retryAfterSeconds: 0 };
    }
    const retryAfterSeconds = Math.max(1, Math.ceil((retained[0] + this.windowMs - now) / 1000));
    this.pruneAllIfOversized(now);
    return { allowed: false, retryAfterSeconds };
  }

  /** Alias for {@link tryAcquire}. */
  attempt(key: string | undefined | null): AccessAttemptResult {
    return this.tryAcquire(key);
  }

  /** Drop expired timestamps for every tracked key, deleting empty keys. */
  prune(): void {
    const now = this.nowFn();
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

  private pruneAllIfOversized(now: number): void {
    if (this.attemptsByKey.size > MAX_TRACKED_CLIENT_KEYS && now - this.lastPruneAt >= 1000) this.prune();
  }
}
