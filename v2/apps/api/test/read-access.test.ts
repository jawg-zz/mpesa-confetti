import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ExecutionContext } from '@nestjs/common';
import { ReadAccessGuard, type ReadAccessRequestLike, type ReadAccessResponseLike } from '../src/auth/read-access.guard';
import { AccessAttemptLimiter, MemorySharedAccessLimiter } from '../src/auth/access-attempt-limiter';

const TOKEN = 'read-secret-token';

function fakeResponse(): { headers: Record<string, string>; response: ReadAccessResponseLike } {
  const headers: Record<string, string> = {};
  return { headers, response: { setHeader(name: string, value: string) { headers[name] = value; } } };
}

function contextFor(request: ReadAccessRequestLike, response?: ReadAccessResponseLike): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response ?? fakeResponse().response }),
  } as unknown as ExecutionContext;
}

function newGuard(limiter: AccessAttemptLimiter = new AccessAttemptLimiter()): ReadAccessGuard {
  return new ReadAccessGuard(new MemorySharedAccessLimiter(limiter));
}

async function withToken<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
  const original = process.env.CONFETTI_V2_READ_TOKEN;
  if (value === undefined) delete process.env.CONFETTI_V2_READ_TOKEN;
  else process.env.CONFETTI_V2_READ_TOKEN = value;
  try {
    return await run();
  } finally {
    if (original === undefined) delete process.env.CONFETTI_V2_READ_TOKEN;
    else process.env.CONFETTI_V2_READ_TOKEN = original;
  }
}

async function assertRejected(run: () => Promise<unknown>) {
  await assert.rejects(run, (error: unknown) => {
    const failure = error as { getStatus?: () => number; getResponse?: () => unknown };
    assert.equal(failure.getStatus?.(), 401);
    assert.equal((failure.getResponse?.() as { error?: unknown } | undefined)?.error, 'read-access-required');
    return true;
  });
}

async function assertRateLimited(run: () => Promise<unknown>, headers: Record<string, string>) {
  await assert.rejects(run, (error: unknown) => {
    const failure = error as { getStatus?: () => number; getResponse?: () => unknown };
    assert.equal(failure.getStatus?.(), 429);
    assert.deepEqual(failure.getResponse?.(), { error: 'access-rate-limited', message: 'Too many access attempts. Try again later.' });
    assert.equal(headers['Retry-After'], '300');
    return true;
  });
}

describe('ReadAccessGuard', () => {
  it('allows any request when the read token is unset or empty', async () => {
    for (const value of [undefined, ''] as const) {
      await withToken(value, async () => {
        assert.equal(await newGuard().canActivate(contextFor({ headers: {} })), true);
        assert.equal(await newGuard().canActivate(contextFor({ headers: { authorization: 'Bearer wrong' } })), true);
      });
    }
  });

  it('accepts an exact Authorization Bearer token', async () => {
    await withToken(TOKEN, async () => {
      assert.equal(await newGuard().canActivate(contextFor({ headers: { authorization: `Bearer ${TOKEN}` } })), true);
    });
  });

  it('accepts an exact X-Read-Token header', async () => {
    await withToken(TOKEN, async () => {
      assert.equal(await newGuard().canActivate(contextFor({ headers: { 'x-read-token': TOKEN } })), true);
    });
  });

  it('accepts an exact confetti_read cookie (header or parsed, URL-encoded)', async () => {
    const special = 's e/c?r=t&x';
    await withToken(special, async () => {
      assert.equal(await newGuard().canActivate(contextFor({ headers: { cookie: `other=1; confetti_read=${encodeURIComponent(special)}` } })), true);
      assert.equal(await newGuard().canActivate(contextFor({ cookies: { confetti_read: encodeURIComponent(special) } })), true);
      assert.equal(await newGuard().canActivate(contextFor({ cookies: { confetti_read: special } })), true);
    });
    await withToken(TOKEN, async () => {
      assert.equal(await newGuard().canActivate(contextFor({ headers: { cookie: `confetti_read=${TOKEN}` } })), true);
    });
  });

  it('rejects missing credentials when a read token is configured', async () => {
    await withToken(TOKEN, async () => {
      await assertRejected(async () => newGuard().canActivate(contextFor({ headers: {} })));
      await assertRejected(async () => newGuard().canActivate(contextFor({})));
    });
  });

  it('rejects invalid bearer, header, and cookie values', async () => {
    await withToken(TOKEN, async () => {
      await assertRejected(async () => newGuard().canActivate(contextFor({ headers: { authorization: 'Bearer wrong' } })));
      await assertRejected(async () => newGuard().canActivate(contextFor({ headers: { authorization: `Bearer ${TOKEN}x` } })));
      await assertRejected(async () => newGuard().canActivate(contextFor({ headers: { 'x-read-token': 'wrong' } })));
      await assertRejected(async () => newGuard().canActivate(contextFor({ headers: { cookie: 'confetti_read=wrong' } })));
      await assertRejected(async () => newGuard().canActivate(contextFor({ cookies: { confetti_read: 'wrong' } })));
    });
  });

  it('rate-limits failed attempts under the read: key, then returns 429 with Retry-After', async () => {
    await withToken(TOKEN, async () => {
      const limiter = new AccessAttemptLimiter({ now: () => 1_000_000, maxAttempts: 3, windowMs: 300_000 });
      const guard = newGuard(limiter);
      // Last XFF hop is the client key, namespaced with the read: prefix.
      const request = { headers: { 'x-forwarded-for': '198.51.100.7, 203.0.113.9' }, ip: '10.0.0.2' };
      for (let i = 0; i < 3; i += 1) await assertRejected(async () => guard.canActivate(contextFor(request)));
      assert.equal(limiter.size, 1);
      assert.equal(limiter.tryAcquire('203.0.113.9').allowed, true, 'guard failures use the read: namespace, not the bare /api/access key');
      const { headers, response } = fakeResponse();
      await assertRateLimited(async () => guard.canActivate(contextFor(request, response)), headers);
      // Missing credentials count as failed attempts too (same client key).
      const missing = fakeResponse();
      await assertRateLimited(async () => guard.canActivate(contextFor({ headers: {}, ip: '203.0.113.9' }, missing.response)), missing.headers);
    });
  });

  it('checks valid credentials before consuming a slot, so a valid token is never blocked', async () => {
    await withToken(TOKEN, async () => {
      const limiter = new AccessAttemptLimiter({ now: () => 1_000_000, maxAttempts: 2, windowMs: 300_000 });
      const guard = newGuard(limiter);
      const bad = { headers: { authorization: 'Bearer wrong' }, ip: '203.0.113.9' };
      const good = { headers: { authorization: `Bearer ${TOKEN}` }, ip: '203.0.113.9' };
      // Valid attempts do not consume slots: after two of them, both
      // failure slots are still available.
      assert.equal(await guard.canActivate(contextFor(good)), true);
      assert.equal(await guard.canActivate(contextFor(good)), true);
      await assertRejected(async () => guard.canActivate(contextFor(bad)));
      await assertRejected(async () => guard.canActivate(contextFor(bad)));
      // The limiter is now exhausted for failures (429), yet the valid
      // token still passes because it is checked first.
      const { headers, response } = fakeResponse();
      await assertRateLimited(async () => guard.canActivate(contextFor(bad, response)), headers);
      assert.equal(await guard.canActivate(contextFor(good)), true);
      assert.equal(await guard.canActivate(contextFor({ headers: { 'x-read-token': TOKEN }, ip: '203.0.113.9' })), true);
    });
  });

  it('does not consume limiter slots when no read token is configured', async () => {
    await withToken(undefined, async () => {
      const limiter = new AccessAttemptLimiter({ now: () => 1_000_000, maxAttempts: 1, windowMs: 300_000 });
      const guard = newGuard(limiter);
      for (let i = 0; i < 3; i += 1) assert.equal(await guard.canActivate(contextFor({ headers: {} })), true);
      assert.equal(limiter.size, 0);
    });
  });
});
