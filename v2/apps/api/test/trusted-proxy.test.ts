import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { ExecutionContext } from '@nestjs/common';
import { accessClientKey, MemorySharedAccessLimiter } from '../src/auth/access-attempt-limiter';
import { ReadAccessGuard, type ReadAccessRequestLike, type ReadAccessResponseLike } from '../src/auth/read-access.guard';
import {
  DEFAULT_TRUSTED_PROXY_HOPS,
  MAX_TRUSTED_PROXY_HOPS,
  resolveTrustedProxyHops,
  validateTrustedProxyConfig,
} from '../src/auth/trusted-proxy';

// module.ts refuses to load without a storage adapter; set the
// explicit memory adapter before any dynamic import of it below.
if (!process.env.CONFETTI_V2_STORAGE) process.env.CONFETTI_V2_STORAGE = 'memory';
if (!process.env.CONFETTI_V2_TRUST_PROXY_HOPS) process.env.CONFETTI_V2_TRUST_PROXY_HOPS = '1';

const KEY = 'CONFETTI_V2_TRUST_PROXY_HOPS';
const LONG_READ_TOKEN = 'read-token-for-trusted-proxy-tests-0123456789';

function assertThrowsNamingHops(run: () => unknown): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, new RegExp(KEY));
    return true;
  });
}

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

describe('trusted-proxy hop configuration', () => {
  it('exports the documented defaults and bounds', () => {
    assert.equal(DEFAULT_TRUSTED_PROXY_HOPS, 1);
    assert.equal(MAX_TRUSTED_PROXY_HOPS, 5);
  });

  it('resolves the default outside production when unset or empty', () => {
    assert.equal(resolveTrustedProxyHops({}), DEFAULT_TRUSTED_PROXY_HOPS);
    assert.equal(resolveTrustedProxyHops({ NODE_ENV: 'development' }), 1);
    assert.equal(resolveTrustedProxyHops({ NODE_ENV: 'staging', [KEY]: '' }), 1);
    assert.equal(resolveTrustedProxyHops({ NODE_ENV: 'test', [KEY]: '   ' }), 1);
    assert.doesNotThrow(() => validateTrustedProxyConfig({}));
    assert.doesNotThrow(() => validateTrustedProxyConfig({ NODE_ENV: 'staging', [KEY]: '' }));
  });

  it('resolves validated integers including 0 and the maximum', () => {
    assert.equal(resolveTrustedProxyHops({ [KEY]: '0' }), 0);
    assert.equal(resolveTrustedProxyHops({ [KEY]: '1' }), 1);
    assert.equal(resolveTrustedProxyHops({ [KEY]: '2' }), 2);
    assert.equal(resolveTrustedProxyHops({ [KEY]: '5' }), MAX_TRUSTED_PROXY_HOPS);
    assert.equal(resolveTrustedProxyHops({ NODE_ENV: 'production', [KEY]: '2' }), 2);
    assert.doesNotThrow(() => validateTrustedProxyConfig({ NODE_ENV: 'production', [KEY]: '0' }));
  });

  it('rejects invalid strings, floats, negatives, too-high values, and other non-integers', () => {
    for (const value of ['abc', 'true', '1.5', '1.0', '-1', '6', '999', '1e2', '0x1']) {
      assertThrowsNamingHops(() => validateTrustedProxyConfig({ [KEY]: value }));
      assertThrowsNamingHops(() => resolveTrustedProxyHops({ NODE_ENV: 'staging', [KEY]: value }));
    }
  });

  it('requires an explicit value in production', () => {
    assertThrowsNamingHops(() => validateTrustedProxyConfig({ NODE_ENV: 'production' }));
    assertThrowsNamingHops(() => validateTrustedProxyConfig({ NODE_ENV: 'production', [KEY]: '' }));
    assertThrowsNamingHops(() => validateTrustedProxyConfig({ NODE_ENV: 'production', [KEY]: '   ' }));
    assertThrowsNamingHops(() => resolveTrustedProxyHops({ NODE_ENV: 'production' }));
  });

  it('is pure via the env argument and defaults to process.env when omitted', () => {
    // A bogus process.env must not affect an explicitly supplied env.
    withEnvs({ [KEY]: 'bogus', NODE_ENV: 'development' }, () => {
      assert.equal(resolveTrustedProxyHops({ [KEY]: '2' }), 2);
      assert.doesNotThrow(() => validateTrustedProxyConfig({ [KEY]: '3' }));
      assertThrowsNamingHops(() => resolveTrustedProxyHops());
    });
    withEnvs({ [KEY]: '3', NODE_ENV: 'development' }, () => {
      assert.equal(resolveTrustedProxyHops(), 3);
      assert.doesNotThrow(() => validateTrustedProxyConfig());
    });
    withEnvs({ [KEY]: undefined, NODE_ENV: 'development' }, () => {
      assert.equal(resolveTrustedProxyHops(), DEFAULT_TRUSTED_PROXY_HOPS);
    });
    withEnvs({ [KEY]: undefined, NODE_ENV: 'production' }, () => {
      assertThrowsNamingHops(() => validateTrustedProxyConfig());
    });
  });
});

describe('accessClientKey trusted hops', () => {
  const spoofed = { headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9, 10.0.0.1' }, ip: '192.0.2.10' };

  it('hops=1 (and the default) selects the last entry', () => {
    assert.equal(accessClientKey(spoofed), '10.0.0.1');
    assert.equal(accessClientKey(spoofed, 1), '10.0.0.1');
  });

  it('hops=2 selects the second entry from the end, ignoring spoofed earlier entries', () => {
    assert.equal(accessClientKey(spoofed, 2), '203.0.113.9');
    assert.equal(accessClientKey(spoofed, 3), '1.2.3.4');
  });

  it('combines array headers into one chain before counting from the end', () => {
    const request = { headers: { 'x-forwarded-for': ['1.2.3.4, 203.0.113.9', '10.0.0.1, 10.0.0.2'] } };
    assert.equal(accessClientKey(request, 1), '10.0.0.2');
    assert.equal(accessClientKey(request, 2), '10.0.0.1');
    assert.equal(accessClientKey(request, 3), '203.0.113.9');
    assert.equal(accessClientKey(request, 4), '1.2.3.4');
  });

  it('hops=0 ignores X-Forwarded-For completely and uses ip, then socket/connection', () => {
    assert.equal(accessClientKey(spoofed, 0), '192.0.2.10');
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': '203.0.113.9' }, socket: { remoteAddress: '10.0.0.3' } }, 0), '10.0.0.3');
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': '203.0.113.9' }, connection: { remoteAddress: '10.0.0.4' } }, 0), '10.0.0.4');
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': '203.0.113.9' } }, 0), 'unknown');
  });

  it('falls back to ip/socket (without guessing) when the chain is shorter than the hops', () => {
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': '203.0.113.9' }, ip: '192.0.2.10' }, 2), '192.0.2.10');
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }, socket: { remoteAddress: '10.0.0.3' } }, 5), '10.0.0.3');
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': '' }, ip: '192.0.2.10' }, 1), '192.0.2.10');
  });

  it('skips empty entries when building the chain', () => {
    const request = { headers: { 'x-forwarded-for': '203.0.113.9, , 10.0.0.9, ' }, ip: '192.0.2.10' };
    assert.equal(accessClientKey(request, 1), '10.0.0.9');
    assert.equal(accessClientKey(request, 2), '203.0.113.9');
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': [' , 10.0.0.1', ''] } }, 1), '10.0.0.1');
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': ' , , ' }, ip: '192.0.2.10' }, 2), '192.0.2.10');
  });

  it('handles IPv6 X-Forwarded-For entries (colons are not separators)', () => {
    const request = { headers: { 'x-forwarded-for': '2001:db8::1, 203.0.113.9, 10.0.0.1' }, ip: '192.0.2.10' };
    assert.equal(accessClientKey(request, 1), '10.0.0.1');
    assert.equal(accessClientKey(request, 2), '203.0.113.9');
    assert.equal(accessClientKey(request, 3), '2001:db8::1');
    // A chain shorter than the trusted hops still falls back rather
    // than guessing an IPv6 entry.
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': '2001:db8::1' }, ip: '192.0.2.10' }, 2), '192.0.2.10');
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': '2001:db8::1, 2001:db8::2' } }, 1), '2001:db8::2');
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': '2001:db8::1, 2001:db8::2' } }, 2), '2001:db8::1');
  });

  it('handles IPv4-mapped IPv6 X-Forwarded-For entries', () => {
    const request = { headers: { 'x-forwarded-for': '::ffff:1.2.3.4, 2001:db8::2, 10.0.0.1' }, ip: '192.0.2.10' };
    assert.equal(accessClientKey(request, 1), '10.0.0.1');
    assert.equal(accessClientKey(request, 2), '2001:db8::2');
    assert.equal(accessClientKey(request, 3), '::ffff:1.2.3.4');
    assert.equal(accessClientKey({ headers: { 'x-forwarded-for': '::ffff:1.2.3.4, 2001:db8::1' } }, 2), '::ffff:1.2.3.4');
    // Array headers combine IPv6 entries into one chain before counting.
    const arrayRequest = { headers: { 'x-forwarded-for': ['2001:db8::1, ::ffff:1.2.3.4', '10.0.0.1'] } };
    assert.equal(accessClientKey(arrayRequest, 2), '::ffff:1.2.3.4');
    assert.equal(accessClientKey(arrayRequest, 3), '2001:db8::1');
  });
});

function capturingLimiter() {
  const keys: Array<string | undefined | null> = [];
  return {
    keys,
    limiter: {
      backend: 'memory' as const,
      tryAcquire: async (key: string | undefined | null) => {
        keys.push(key);
        return { allowed: true, retryAfterSeconds: 0 };
      },
    },
  };
}

function guardContext(request: ReadAccessRequestLike): ExecutionContext {
  const response: ReadAccessResponseLike = { setHeader: () => undefined };
  return {
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
  } as unknown as ExecutionContext;
}

async function assertGuard401(run: () => Promise<unknown>): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    assert.equal((error as { getStatus?: () => number }).getStatus?.(), 401);
    return true;
  });
}

describe('ReadAccessGuard trusted hops', () => {
  it('passes the configured hops to accessClientKey for read: keys', async () => {
    const saved = process.env.CONFETTI_V2_READ_TOKEN;
    process.env.CONFETTI_V2_READ_TOKEN = LONG_READ_TOKEN;
    try {
      const cases: Array<{ hops?: number; request: ReadAccessRequestLike; expected: string }> = [
        { request: { headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9, 10.0.0.1' }, ip: '192.0.2.10' }, expected: 'read:10.0.0.1' },
        { hops: 1, request: { headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9, 10.0.0.1' }, ip: '192.0.2.10' }, expected: 'read:10.0.0.1' },
        { hops: 0, request: { headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9, 10.0.0.1' }, ip: '192.0.2.10' }, expected: 'read:192.0.2.10' },
        { hops: 2, request: { headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9, 10.0.0.1' }, ip: '192.0.2.10' }, expected: 'read:203.0.113.9' },
        { hops: 2, request: { headers: { 'x-forwarded-for': '203.0.113.9' }, ip: '192.0.2.10' }, expected: 'read:192.0.2.10' },
        { hops: 0, request: { headers: { 'x-forwarded-for': '203.0.113.9' }, socket: { remoteAddress: '10.0.0.3' } }, expected: 'read:10.0.0.3' },
        { hops: 2, request: { headers: { 'x-forwarded-for': '2001:db8::1, ::ffff:1.2.3.4, 10.0.0.1' }, ip: '192.0.2.10' }, expected: 'read:::ffff:1.2.3.4' },
        { hops: 3, request: { headers: { 'x-forwarded-for': '2001:db8::1, ::ffff:1.2.3.4, 10.0.0.1' }, ip: '192.0.2.10' }, expected: 'read:2001:db8::1' },
      ];
      for (const { hops, request, expected } of cases) {
        const { keys, limiter } = capturingLimiter();
        const guard = hops === undefined ? new ReadAccessGuard(limiter) : new ReadAccessGuard(limiter, hops);
        const guardedRequest: ReadAccessRequestLike = { ...request, headers: { ...request.headers, authorization: 'Bearer wrong' } };
        await assertGuard401(() => guard.canActivate(guardContext(guardedRequest)));
        assert.deepEqual(keys, [expected]);
      }
    } finally {
      if (saved === undefined) delete process.env.CONFETTI_V2_READ_TOKEN;
      else process.env.CONFETTI_V2_READ_TOKEN = saved;
    }
  });
});

describe('AccessController and health trusted hops', () => {
  it('access controller uses the configured hops and health reports them', async () => {
    const savedRead = process.env.CONFETTI_V2_READ_TOKEN;
    const savedStorage = process.env.CONFETTI_V2_STORAGE;
    process.env.CONFETTI_V2_STORAGE = 'memory';
    process.env.CONFETTI_V2_READ_TOKEN = LONG_READ_TOKEN;
    try {
      const { AccessController, HealthController } = await import('../src/module');
      const response = () => ({ setHeader: () => undefined });

      const cases: Array<{ hops?: number; request: unknown; expected: string }> = [
        { request: { headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9, 10.0.0.1' }, ip: '192.0.2.10' }, expected: '10.0.0.1' },
        { hops: 0, request: { headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9, 10.0.0.1' }, ip: '192.0.2.10' }, expected: '192.0.2.10' },
        { hops: 2, request: { headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9, 10.0.0.1' }, ip: '192.0.2.10' }, expected: '203.0.113.9' },
        { hops: 2, request: { headers: { 'x-forwarded-for': '203.0.113.9' }, socket: { remoteAddress: '10.0.0.3' } }, expected: '10.0.0.3' },
      ];
      for (const { hops, request, expected } of cases) {
        const { keys, limiter } = capturingLimiter();
        const controller = hops === undefined
          ? new AccessController(limiter)
          : new AccessController(limiter, hops);
        await assert.rejects(
          () => controller.access({ token: 'wrong-code' }, request as never, response() as never),
          (error: unknown) => {
            assert.equal((error as { getStatus?: () => number }).getStatus?.(), 401);
            return true;
          },
        );
        assert.deepEqual(keys, [expected]);
      }

      assert.deepEqual(new HealthController(new MemorySharedAccessLimiter()).health(), {
        status: 'ok',
        mode: 'development',
        realPayments: false,
        rateLimiter: 'memory',
        trustProxyHops: 1,
      });
      assert.equal(new HealthController(new MemorySharedAccessLimiter(), 2).health().trustProxyHops, 2);
      assert.equal(new HealthController(new MemorySharedAccessLimiter(), 0).health().trustProxyHops, 0);
    } finally {
      if (savedRead === undefined) delete process.env.CONFETTI_V2_READ_TOKEN;
      else process.env.CONFETTI_V2_READ_TOKEN = savedRead;
      if (savedStorage === undefined) delete process.env.CONFETTI_V2_STORAGE;
      else process.env.CONFETTI_V2_STORAGE = savedStorage;
    }
  });
});

describe('trusted-proxy startup and module wiring', () => {
  it('validates trusted-proxy config at startup alongside the read-token check', async () => {
    const main = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
    const trustedAt = main.indexOf('validateRuntimeConfig()');
    assert.ok(trustedAt > -1, 'main.ts must call validateRuntimeConfig()');
    assert.ok(trustedAt < main.indexOf('app.listen('), 'startup validation must run before listen');
    const runtimeSource = await readFile(new URL('../src/config/runtime.ts', import.meta.url), 'utf8');
    assert.ok(runtimeSource.includes('validateTrustedProxyConfig('), 'runtime validation must include the trusted-proxy check');
    assert.ok(runtimeSource.includes('validateReadTokenConfig('), 'runtime validation must include the read-token check');
  });

  it('wires one resolved hops value into the guard factory, access controller, and token provider', async () => {
    const moduleSource = await readFile(new URL('../src/module.ts', import.meta.url), 'utf8');
    assert.match(moduleSource, /const trustedProxyHops = resolveTrustedProxyHops\(\);/);
    assert.match(moduleSource, /provide:\s*TRUSTED_PROXY_HOPS_TOKEN,\s*useValue:\s*trustedProxyHops/);
    assert.match(moduleSource, /new ReadAccessGuard\(accessAttemptLimiter, trustedHops\)/);
    assert.match(moduleSource, /@Inject\(TRUSTED_PROXY_HOPS_TOKEN\) private readonly trustedProxyHops/);
    assert.match(moduleSource, /trustProxyHops:\s*this\.trustedProxyHops/);
  });
});
