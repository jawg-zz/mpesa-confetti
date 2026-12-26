import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ExecutionContext } from '@nestjs/common';
import { ReadAccessGuard, type ReadAccessRequestLike } from '../src/auth/read-access.guard';

const TOKEN = 'read-secret-token';

function contextFor(request: ReadAccessRequestLike): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

function withToken<T>(value: string | undefined, run: () => T): T {
  const original = process.env.CONFETTI_V2_READ_TOKEN;
  if (value === undefined) delete process.env.CONFETTI_V2_READ_TOKEN;
  else process.env.CONFETTI_V2_READ_TOKEN = value;
  try {
    return run();
  } finally {
    if (original === undefined) delete process.env.CONFETTI_V2_READ_TOKEN;
    else process.env.CONFETTI_V2_READ_TOKEN = original;
  }
}

function assertRejected(run: () => unknown) {
  assert.throws(run, (error: unknown) => {
    const failure = error as { getStatus?: () => number; getResponse?: () => unknown };
    assert.equal(failure.getStatus?.(), 401);
    assert.equal((failure.getResponse?.() as { error?: unknown } | undefined)?.error, 'read-access-required');
    return true;
  });
}

describe('ReadAccessGuard', () => {
  const guard = new ReadAccessGuard();

  it('allows any request when the read token is unset or empty', () => {
    for (const value of [undefined, ''] as const) {
      withToken(value, () => {
        assert.equal(guard.canActivate(contextFor({ headers: {} })), true);
        assert.equal(guard.canActivate(contextFor({ headers: { authorization: 'Bearer wrong' } })), true);
      });
    }
  });

  it('accepts an exact Authorization Bearer token', () => {
    withToken(TOKEN, () => {
      assert.equal(guard.canActivate(contextFor({ headers: { authorization: `Bearer ${TOKEN}` } })), true);
    });
  });

  it('accepts an exact X-Read-Token header', () => {
    withToken(TOKEN, () => {
      assert.equal(guard.canActivate(contextFor({ headers: { 'x-read-token': TOKEN } })), true);
    });
  });

  it('accepts an exact confetti_read cookie (header or parsed, URL-encoded)', () => {
    const special = 's e/c?r=t&x';
    withToken(special, () => {
      assert.equal(guard.canActivate(contextFor({ headers: { cookie: `other=1; confetti_read=${encodeURIComponent(special)}` } })), true);
      assert.equal(guard.canActivate(contextFor({ cookies: { confetti_read: encodeURIComponent(special) } })), true);
      assert.equal(guard.canActivate(contextFor({ cookies: { confetti_read: special } })), true);
    });
    withToken(TOKEN, () => {
      assert.equal(guard.canActivate(contextFor({ headers: { cookie: `confetti_read=${TOKEN}` } })), true);
    });
  });

  it('rejects missing credentials when a read token is configured', () => {
    withToken(TOKEN, () => {
      assertRejected(() => guard.canActivate(contextFor({ headers: {} })));
      assertRejected(() => guard.canActivate(contextFor({})));
    });
  });

  it('rejects invalid bearer, header, and cookie values', () => {
    withToken(TOKEN, () => {
      assertRejected(() => guard.canActivate(contextFor({ headers: { authorization: 'Bearer wrong' } })));
      assertRejected(() => guard.canActivate(contextFor({ headers: { authorization: `Bearer ${TOKEN}x` } })));
      assertRejected(() => guard.canActivate(contextFor({ headers: { 'x-read-token': 'wrong' } })));
      assertRejected(() => guard.canActivate(contextFor({ headers: { cookie: 'confetti_read=wrong' } })));
      assertRejected(() => guard.canActivate(contextFor({ cookies: { confetti_read: 'wrong' } })));
    });
  });
});
