import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { hasValidBearer } from '../src/auth/bearer';
import { assertValidReadTokenConfig, validateReadTokenConfig } from '../src/auth/read-access.guard';
import { ACCESS_ATTEMPT_MAX_ATTEMPTS, ACCESS_ATTEMPT_WINDOW_MS, AccessAttemptLimiter, accessClientKey } from '../src/auth/access-attempt-limiter';

// AccessController (in module.ts) refuses to load without a storage
// adapter; the dynamic import below only happens inside the controller
// test, after this is set. Static imports in this file do not load it.
if (!process.env.CONFETTI_V2_STORAGE) process.env.CONFETTI_V2_STORAGE = 'memory';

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

function captureError(run: () => unknown): unknown {
  try {
    run();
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
    sweepNow = start + 2_000;
    assert.equal(busy.tryAcquire('brand-new').allowed, true);
    assert.equal(busy.size, 1, 'expired keys are swept once the map is oversized');
  });
});

describe('accessClientKey', () => {
  it('prefers the first X-Forwarded-For value', () => {
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }, ip: '10.0.0.2' }), '203.0.113.9');
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': ['198.51.100.7, 10.0.0.1'] } }), '198.51.100.7');
    assert.equal(accessClientKey({ headers: { 'X-Forwarded-For': '192.0.2.55' } }), '192.0.2.55');
  });

  it('falls back to request.ip, then socket remote address, then unknown', () => {
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': ' , 10.0.0.1' }, ip: '10.0.0.2', socket: { remoteAddress: '10.0.0.3' } }), '10.0.0.2');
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
      const controller = new AccessController(limiter);
      const request = { headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }, ip: '10.0.0.2' };
      const fakeResponse = () => {
        const headers: Record<string, string> = {};
        return { headers, setHeader(name: string, value: string) { headers[name] = value; } };
      };

      for (let i = 0; i < 3; i += 1) {
        const response = fakeResponse();
        const error = captureError(() => controller.access({ token: 'wrong-code' }, request as never, response as never));
        assert.equal(errorInfo(error).status, 401);
        assert.equal(response.headers['Retry-After'], undefined);
      }

      // Fourth attempt from the same client is limited even with the right code.
      const limitedResponse = fakeResponse();
      const limited = captureError(() => controller.access({ token: LONG_READ_TOKEN }, request as never, limitedResponse as never));
      assert.equal(errorInfo(limited).status, 429);
      assert.deepEqual(errorInfo(limited).body, { error: 'access-rate-limited', message: 'Too many access attempts. Try again later.' });
      assert.equal(limitedResponse.headers['Retry-After'], '300');

      // A different client still reaches the token check.
      const otherError = captureError(() => controller.access(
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
      assert.deepEqual(controller.access({ token: LONG_READ_TOKEN }, request as never, okResponse as never), { required: true, unlocked: true });
      assert.match(okResponse.headers['Set-Cookie'], /^confetti_read=/);

      // With no read token configured, an exhausted limiter is skipped entirely.
      const exhausted = new AccessAttemptLimiter({ now: () => now });
      for (let i = 0; i < ACCESS_ATTEMPT_MAX_ATTEMPTS; i += 1) exhausted.tryAcquire('203.0.113.9');
      assert.equal(exhausted.tryAcquire('203.0.113.9').allowed, false);
      delete process.env.CONFETTI_V2_READ_TOKEN;
      const openController = new AccessController(exhausted);
      assert.deepEqual(
        openController.access({ token: 'anything' }, request as never, fakeResponse() as never),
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
    const validateAt = main.indexOf('validateReadTokenConfig()');
    assert.ok(validateAt > -1, 'main.ts must call validateReadTokenConfig()');
    assert.ok(validateAt < main.indexOf('app.listen('), 'validation must run before listen');

    const moduleSource = await readFile(new URL('../src/module.ts', import.meta.url), 'utf8');
    assert.match(moduleSource, /constructor\(private readonly accessAttemptLimiter: AccessAttemptLimiter\)/);
    assert.match(moduleSource, /provide:\s*AccessAttemptLimiter/);
    assert.match(moduleSource, /access-rate-limited/);
  });

  it('shows a distinct 429 message in the frontend AccessGate while keeping the 401 message', async () => {
    const ui = await readFile(new URL('../../../apps/web/src/ui.tsx', import.meta.url), 'utf8');
    assert.match(ui, /response\.status === 429/);
    assert.match(ui, /Too many attempts\. Try again shortly\./);
    assert.match(ui, /Invalid access code/);
  });
});
