import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { hasValidBearer } from '../src/auth/bearer';
import { assertValidReadTokenConfig, validateReadTokenConfig } from '../src/auth/read-access.guard';
import { ACCESS_ATTEMPT_MAX_ATTEMPTS, ACCESS_ATTEMPT_MAX_TRACKED_KEYS, ACCESS_ATTEMPT_WINDOW_MS, AccessAttemptLimiter, MemorySharedAccessLimiter, accessClientKey } from '../src/auth/access-attempt-limiter';

// AccessController (in module.ts) refuses to load without a storage
// adapter; the dynamic import below only happens inside the controller
// test, after this is set. Static imports in this file do not load it.
if (!process.env.CONFETTI_V2_STORAGE) process.env.CONFETTI_V2_STORAGE = 'memory';
if (!process.env.CONFETTI_V2_TRUST_PROXY_HOPS) process.env.CONFETTI_V2_TRUST_PROXY_HOPS = '1';

const LONG_READ_TOKEN = 'read-token-for-tests-0123456789-ab';
const LONG_ADMIN_TOKEN = 'admin-token-for-tests-0123456789-a';

function withEnvs(values: Record<string, string | undefined>, run: () => void): void {
  const saved = Object.entries(values).map(([key]) => [key, process.env[key]] as const);
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function errorInfo(error: unknown): { status: unknown; body: unknown } {
  const failure = error as { getStatus?: () => unknown; getResponse?: () => unknown };
  return { status: failure.getStatus?.(), body: failure.getResponse?.() };
}

async function captureError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  assert.fail('expected function to throw');
}

describe('read token startup validation', () => {
  it('allows unset, empty, and whitespace-only tokens (open access)', () => {
    for (const value of [undefined, '', '   '] as const) {
      assert.doesNotThrow(() => validateReadTokenConfig(value, LONG_ADMIN_TOKEN));
      assert.doesNotThrow(() => assertValidReadTokenConfig(value, undefined));
    }
    withEnvs({ CONFETTI_V2_READ_TOKEN: undefined, CONFETTI_V2_ADMIN_TOKEN: undefined }, () => {
      assert.doesNotThrow(() => validateReadTokenConfig());
    });
  });

  it('rejects tokens shorter than 24 characters after trimming', () => {
    assert.throws(() => validateReadTokenConfig('short-token', LONG_ADMIN_TOKEN), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /CONFETTI_V2_READ_TOKEN must be at least 24 characters/);
      return true;
    });
    assert.throws(() => validateReadTokenConfig(`  ${'x'.repeat(23)}  `, undefined), /at least 24 characters/);
    assert.doesNotThrow(() => validateReadTokenConfig(`  ${'x'.repeat(24)}  `, LONG_ADMIN_TOKEN));
    withEnvs({ CONFETTI_V2_READ_TOKEN: 'too-short', CONFETTI_V2_ADMIN_TOKEN: LONG_ADMIN_TOKEN }, () => {
      assert.throws(() => validateReadTokenConfig(), /at least 24 characters/);
    });
  });

  it('rejects a read token equal to the admin token (even after trimming)', () => {
    const shared = 'shared-long-token-value-0123456789';
    assert.throws(() => validateReadTokenConfig(shared, shared), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /CONFETTI_V2_READ_TOKEN must differ from CONFETTI_V2_ADMIN_TOKEN/);
      return true;
    });
    assert.throws(() => validateReadTokenConfig(`  ${shared}  `, shared), /must differ from CONFETTI_V2_ADMIN_TOKEN/);
    assert.doesNotThrow(() => validateReadTokenConfig(LONG_READ_TOKEN, LONG_ADMIN_TOKEN));
    assert.doesNotThrow(() => validateReadTokenConfig(LONG_READ_TOKEN, undefined));
    withEnvs({ CONFETTI_V2_READ_TOKEN: shared, CONFETTI_V2_ADMIN_TOKEN: shared }, () => {
      assert.throws(() => validateReadTokenConfig(), /must differ/);
    });
  });
});

describe('AccessAttemptLimiter', () => {
  it('allows up to the default threshold (10 per 5 minutes) then reports retry-after', () => {
    let now = 1_000_000;
    const limiter = new AccessAttemptLimiter({ now: () => now });
    assert.equal(limiter.maxAttempts, ACCESS_ATTEMPT_MAX_ATTEMPTS);
    assert.equal(limiter.windowMs, ACCESS_ATTEMPT_WINDOW_MS);
    for (let i = 0; i < 10; i += 1) {
      assert.deepEqual(limiter.tryAcquire('client-a'), { allowed: true, retryAfterSeconds: 0 });
    }
    assert.deepEqual(limiter.tryAcquire('client-a'), { allowed: false, retryAfterSeconds: 300 });
    // A different client key has its own window.
    assert.equal(limiter.tryAcquire('client-b').allowed, true);
    // Later in the window the retry-after shrinks accordingly.
    now += 120_000;
    assert.deepEqual(limiter.tryAcquire('client-a'), { allowed: false, retryAfterSeconds: 180 });
  });

  it('uses a sliding window: entries expire individually, blocked attempts do not extend it', () => {
    const start = 5_000_000;
    let now = start;
    const limiter = new AccessAttemptLimiter({ now: () => now, maxAttempts: 3, windowMs: 60_000 });
    assert.equal(limiter.tryAcquire('k').allowed, true);
    now = start + 40_000;
    assert.equal(limiter.tryAcquire('k').allowed, true);
    assert.equal(limiter.tryAcquire('k').allowed, true);
    assert.deepEqual(limiter.tryAcquire('k'), { allowed: false, retryAfterSeconds: 20 });
    // Blocked attempts are not recorded, so they do not postpone expiry.
    now = start + 59_000;
    assert.equal(limiter.tryAcquire('k').allowed, false);
    now = start + 61_000;
    // Only the first attempt has expired: exactly one slot frees up.
    assert.equal(limiter.tryAcquire('k').allowed, true);
    assert.deepEqual(limiter.tryAcquire('k'), { allowed: false, retryAfterSeconds: 39 });
    // Once the remaining attempts age out, the client is fully reset.
    now = start + 121_000;
    assert.equal(limiter.tryAcquire('k').allowed, true);
  });

  it('accepts an injectable clock function and supports reset', () => {
    const now = 42_000;
    const limiter = new AccessAttemptLimiter(() => now, 2, 10_000);
    assert.equal(limiter.attempt('k').allowed, true);
    assert.equal(limiter.attempt('k').allowed, true);
    assert.equal(limiter.attempt('k').allowed, false);
    limiter.reset('k');
    assert.equal(limiter.attempt('k').allowed, true);
    limiter.attempt('k');
    limiter.attempt('other');
    assert.equal(limiter.attempt('k').allowed, false);
    limiter.reset();
    assert.equal(limiter.size, 0);
    assert.equal(limiter.attempt('k').allowed, true);
  });

  it('prunes expired entries per key and sweeps stale keys so the map stays bounded', () => {
    const start = 9_000_000;
    let now = start;
    const limiter = new AccessAttemptLimiter({ now: () => now, maxAttempts: 2, windowMs: 60_000 });
    limiter.tryAcquire('stale');
    now = start + 50_000;
    limiter.tryAcquire('fresh');
    now = start + 61_000;
    limiter.prune();
    assert.equal(limiter.size, 1, 'prune removes the expired key and keeps the fresh one');
    // Per-key pruning on attempt: after the fresh entry also expires,
    // the next attempt starts from an empty window.
    now = start + 121_000;
    assert.equal(limiter.tryAcquire('fresh').allowed, true);
    limiter.prune();
    assert.equal(limiter.size, 1);

    // Oversized maps trigger a sweep of expired keys on the next attempt.
    let sweepNow = start;
    const busy = new AccessAttemptLimiter({ now: () => sweepNow, maxAttempts: 1, windowMs: 1_000 });
    for (let i = 0; i < 10_001; i += 1) busy.tryAcquire(`client-${i}`);
    assert.equal(busy.size, ACCESS_ATTEMPT_MAX_TRACKED_KEYS, 'live keys are hard-capped at the default bound');
    sweepNow = start + 2_000;
    assert.equal(busy.tryAcquire('brand-new').allowed, true);
    assert.equal(busy.size, 1, 'expired keys are swept once the map is oversized');
  });

  it('caps live tracked keys, evicting the oldest when a new key exceeds the cap', () => {
    const limiter = new AccessAttemptLimiter({ now: () => 1_000_000, maxAttempts: 1, windowMs: 60_000, maxTrackedKeys: 3 });
    assert.equal(limiter.maxTrackedKeys, 3);
    assert.equal(limiter.maxTrackedClientKeys, 3);
    // The positional constructor form configures the same bound.
    assert.equal(new AccessAttemptLimiter(() => 1_000_000, 1, 60_000, 2).maxTrackedKeys, 2);
    assert.equal(new AccessAttemptLimiter().maxTrackedKeys, ACCESS_ATTEMPT_MAX_TRACKED_KEYS);
    assert.equal(ACCESS_ATTEMPT_MAX_TRACKED_KEYS, 10_000);

    assert.equal(limiter.tryAcquire('a').allowed, true);
    assert.equal(limiter.tryAcquire('b').allowed, true);
    assert.equal(limiter.tryAcquire('c').allowed, true);
    assert.equal(limiter.size, 3);
    // Adding a fourth live key evicts the oldest tracked key ('a').
    assert.equal(limiter.tryAcquire('d').allowed, true);
    assert.equal(limiter.size, 3);
    // 'b', 'c' and 'd' are still tracked (each is at its attempt limit),
    // and those blocked attempts neither extend nor evict anything.
    assert.equal(limiter.tryAcquire('b').allowed, false);
    assert.equal(limiter.tryAcquire('c').allowed, false);
    assert.equal(limiter.tryAcquire('d').allowed, false);
    assert.equal(limiter.size, 3);
    assert.equal(limiter.tryAcquire('b').allowed, false);
    // 'a' was evicted, so it starts from an empty window; re-adding it
    // evicts the now-oldest key ('b').
    assert.equal(limiter.tryAcquire('a').allowed, true);
    assert.equal(limiter.size, 3);
    assert.equal(limiter.tryAcquire('c').allowed, false);
    assert.equal(limiter.tryAcquire('d').allowed, false);
    assert.equal(limiter.tryAcquire('a').allowed, false);
    assert.equal(limiter.tryAcquire('b').allowed, true);
  });

  it('prunes expired keys before evicting any live key', () => {
    const start = 9_000_000;
    let now = start;
    const limiter = new AccessAttemptLimiter({ now: () => now, maxAttempts: 1, windowMs: 60_000, maxTrackedKeys: 3 });
    limiter.tryAcquire('a');
    now = start + 10_000;
    limiter.tryAcquire('b');
    limiter.tryAcquire('c');
    // 'a' has expired; 'b' and 'c' are still live. Adding 'd' reuses
    // the expired slot instead of evicting a live key.
    now = start + 61_000;
    assert.equal(limiter.tryAcquire('d').allowed, true);
    assert.equal(limiter.size, 3);
    assert.equal(limiter.tryAcquire('b').allowed, false);
    assert.equal(limiter.tryAcquire('c').allowed, false);
    assert.equal(limiter.tryAcquire('d').allowed, false);
  });

  it('bounds tracked memory no matter how many distinct live keys are seen', () => {
    const limiter = new AccessAttemptLimiter({ now: () => 5_000_000, maxAttempts: 1, windowMs: 60_000, maxTrackedKeys: 5 });
    for (let i = 0; i < 100; i += 1) {
      assert.equal(limiter.tryAcquire(`client-${i}`).allowed, true);
      assert.ok(limiter.size <= 5, `size ${limiter.size} exceeds the cap`);
    }
    assert.equal(limiter.size, 5);
  });
});

describe('accessClientKey', () => {
  it('uses the last X-Forwarded-For entry (the trusted proxy hop), not the spoofable first entry', () => {
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }, ip: '10.0.0.2' }), '10.0.0.1');
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': ['198.51.100.7, 10.0.0.1'] } }), '10.0.0.1');
    assert.equal(accessClientKey({ headers: { 'X-Forwarded-For': '192.0.2.55' } }), '192.0.2.55');
    // A client-supplied first entry cannot change the key: only the
    // hop appended by the trusted proxy (last) is used.
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9' } }), '203.0.113.9');
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': ['1.2.3.4', '203.0.113.9'] } }), '203.0.113.9');
  });

  it('uses the last non-empty X-Forwarded-For entry', () => {
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': '203.0.113.9, , 10.0.0.9, ' }, ip: '10.0.0.2' }), '10.0.0.9');
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': ' , 10.0.0.1' }, ip: '10.0.0.2' }), '10.0.0.1');
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': ['10.0.0.8, ', ''] } }), '10.0.0.8');
  });

  it('falls back to request.ip, then socket remote address, then unknown', () => {
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': ' , , ' }, ip: '10.0.0.2', socket: { remoteAddress: '10.0.0.3' } }), '10.0.0.2');
    assert.equal(accessClientKey({ ip: ' 10.0.0.2 ' }), '10.0.0.2');
    assert.equal(accessClientKey({ socket: { remoteAddress: '10.0.0.3' } }), '10.0.0.3');
    assert.equal(accessClientKey({}), 'unknown');
    assert.equal(accessClientKey(undefined), 'unknown');
  });
});

describe('admin bearer comparison', () => {
  it('keeps case-insensitive Bearer semantics with an exact token match', () => {
    assert.equal(hasValidBearer('Bearer local-token', 'local-token'), true);
    assert.equal(hasValidBearer('bearer local-token', 'local-token'), true);
    assert.equal(hasValidBearer('BEARER local-token', 'local-token'), true);
    assert.equal(hasValidBearer('Bearer wrong-token', 'local-token'), false);
    assert.equal(hasValidBearer('Bearer local-token-x', 'local-token'), false);
    assert.equal(hasValidBearer('Bearer local', 'local-token'), false);
    assert.equal(hasValidBearer('Bearer local-token', undefined), false);
    assert.equal(hasValidBearer(undefined, 'local-token'), false);
    assert.equal(hasValidBearer('Basic local-token', 'local-token'), false);
  });
});

describe('AccessController rate limiting', () => {
  it('returns 429 with Retry-After once limited, skips limiter when no read token is set, and leaves DELETE alone', async () => {
    const savedRead = process.env.CONFETTI_V2_READ_TOKEN;
    const savedAdmin = process.env.CONFETTI_V2_ADMIN_TOKEN;
    const savedStorage = process.env.CONFETTI_V2_STORAGE;
    // module.ts refuses to load without a storage adapter; the memory
    // adapter only constructs a lazy pool handle (null here), no DB I/O.
    process.env.CONFETTI_V2_STORAGE = 'memory';
    process.env.CONFETTI_V2_READ_TOKEN = LONG_READ_TOKEN;
    process.env.CONFETTI_V2_ADMIN_TOKEN = LONG_ADMIN_TOKEN;
    try {
      const { AccessController } = await import('../src/module');
      let now = 1_700_000_000_000;
      const limiter = new AccessAttemptLimiter({ now: () => now, maxAttempts: 3, windowMs: 300_000 });
      const controller = new AccessController(new MemorySharedAccessLimiter(limiter));
      const request = { headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }, ip: '10.0.0.2' };
      const fakeResponse = () => {
        const headers: Record<string, string> = {};
        return { headers, setHeader(name: string, value: string) { headers[name] = value; } };
      };

      for (let i = 0; i < 3; i += 1) {
        const response = fakeResponse();
        const error = await captureError(() => controller.access({ token: 'wrong-code' }, request as never, response as never));
        assert.equal(errorInfo(error).status, 401);
        assert.equal(response.headers['Retry-After'], undefined);
      }

      // Fourth attempt from the same client is limited even with the right code.
      const limitedResponse = fakeResponse();
      const limited = await captureError(() => controller.access({ token: LONG_READ_TOKEN }, request as never, limitedResponse as never));
      assert.equal(errorInfo(limited).status, 429);
      assert.deepEqual(errorInfo(limited).body, { error: 'access-rate-limited', message: 'Too many access attempts. Try again later.' });
      assert.equal(limitedResponse.headers['Retry-After'], '300');

      // A different client still reaches the token check.
      const otherError = await captureError(() => controller.access(
        { token: 'wrong-code' },
        { headers: { 'x-forwarded-for': '198.51.100.4' } } as never,
        fakeResponse() as never,
      ));
      assert.equal(errorInfo(otherError).status, 401);

      // DELETE /access is not rate limited.
      const deleteResponse = fakeResponse();
      assert.deepEqual(controller.remove(deleteResponse as never), { unlocked: false });
      assert.match(deleteResponse.headers['Set-Cookie'], /^confetti_read=;/);

      // After the window passes, the correct code unlocks again.
      now += 300_001;
      const okResponse = fakeResponse();
      assert.deepEqual(await controller.access({ token: LONG_READ_TOKEN }, request as never, okResponse as never), { required: true, unlocked: true });
      assert.match(okResponse.headers['Set-Cookie'], /^confetti_read=/);

      // With no read token configured, an exhausted limiter is skipped entirely.
      const exhausted = new AccessAttemptLimiter({ now: () => now });
      // The request above keys on the last XFF hop (10.0.0.1).
      for (let i = 0; i < ACCESS_ATTEMPT_MAX_ATTEMPTS; i += 1) exhausted.tryAcquire('10.0.0.1');
      assert.equal(exhausted.tryAcquire('10.0.0.1').allowed, false);
      delete process.env.CONFETTI_V2_READ_TOKEN;
      const openController = new AccessController(new MemorySharedAccessLimiter(exhausted));
      assert.deepEqual(
        await openController.access({ token: 'anything' }, request as never, fakeResponse() as never),
        { required: false, unlocked: true },
      );
    } finally {
      if (savedRead === undefined) delete process.env.CONFETTI_V2_READ_TOKEN;
      else process.env.CONFETTI_V2_READ_TOKEN = savedRead;
      if (savedAdmin === undefined) delete process.env.CONFETTI_V2_ADMIN_TOKEN;
      else process.env.CONFETTI_V2_ADMIN_TOKEN = savedAdmin;
      if (savedStorage === undefined) delete process.env.CONFETTI_V2_STORAGE;
      else process.env.CONFETTI_V2_STORAGE = savedStorage;
    }
  });
});

describe('startup and frontend wiring', () => {
  it('validates the read token from bootstrap before listen', async () => {
    const main = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
    const validateAt = main.indexOf('validateRuntimeConfig()');
    assert.ok(validateAt > -1, 'main.ts must call validateRuntimeConfig()');
    assert.ok(validateAt < main.indexOf('app.listen('), 'validation must run before listen');
    const runtimeSource = await readFile(new URL('../src/config/runtime.ts', import.meta.url), 'utf8');
    assert.ok(runtimeSource.includes('validateReadTokenConfig('), 'runtime validation must include the read-token check');

    const moduleSource = await readFile(new URL('../src/module.ts', import.meta.url), 'utf8');
    assert.match(moduleSource, /constructor\(@Inject\(SHARED_ACCESS_LIMITER\) private readonly accessAttemptLimiter: SharedAccessLimiter/);
    assert.match(moduleSource, /async access\(/);
    assert.match(moduleSource, /await this\.accessAttemptLimiter\.tryAcquire\(accessClientKey\(request, this\.trustedProxyHops\)\)/);
    assert.match(moduleSource, /provide:\s*SHARED_ACCESS_LIMITER/);
    assert.match(moduleSource, /createSharedAccessLimiter\(pool, memoryStorage\)/);
    assert.match(moduleSource, /access-rate-limited/);
    assert.match(moduleSource, /rateLimiter:/);
    // ReadAccessGuard is wired to the same shared limiter singleton.
    assert.match(moduleSource, /provide:\s*ReadAccessGuard[^}]*inject:\s*\[\s*SHARED_ACCESS_LIMITER[^\]]*\]/);
    assert.match(moduleSource, /new ReadAccessGuard\(accessAttemptLimiter, trustedHops\)/);

    const guardSource = await readFile(new URL('../src/auth/read-access.guard.ts', import.meta.url), 'utf8');
    assert.match(guardSource, /async canActivate\(/);
    assert.match(guardSource, /constructor\([\s\S]*?private readonly accessAttemptLimiter: SharedAccessLimiter \| AccessAttemptLimiter/);
    assert.match(guardSource, /tryAcquire\(`read:\$\{accessClientKey\(request, this\.trustedProxyHops\)\}`\)/);
    const validCheckAt = guardSource.indexOf('if (hasValidReadAccess(request, expected)) return true;');
    const limiterAt = guardSource.indexOf('this.accessAttemptLimiter.tryAcquire');
    assert.ok(validCheckAt > -1 && limiterAt > -1 && validCheckAt < limiterAt, 'guard must validate credentials before consuming a limiter slot');
  });

  it('shows a distinct 429 message in the frontend AccessGate while keeping the 401 message', async () => {
    const ui = await readFile(new URL('../../../apps/web/src/ui.tsx', import.meta.url), 'utf8');
    assert.match(ui, /response\.status === 429/);
    assert.match(ui, /Too many attempts\. Try again shortly\./);
    assert.match(ui, /Invalid access code/);
  });
});
