import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';

// These must be set BEFORE importing src/module: module.ts reads
// CONFETTI_V2_STORAGE at load time (memory adapter, no DATABASE_URL /
// pool) and resolves CONFETTI_V2_TRUST_PROXY_HOPS once at load time
// into the value shared by ReadAccessGuard, AccessController, and
// GET /api/health. The read token is read by the guard per request,
// but is set here alongside the others so the whole boot configuration
// is in place before the module (or the app) is created. Only
// node builtins, @nestjs/core, and reflect-metadata are imported
// statically above; src/module is imported dynamically below, after
// these assignments.
const SAVED_ENV = {
  CONFETTI_V2_STORAGE: process.env.CONFETTI_V2_STORAGE,
  CONFETTI_V2_READ_TOKEN: process.env.CONFETTI_V2_READ_TOKEN,
  CONFETTI_V2_TRUST_PROXY_HOPS: process.env.CONFETTI_V2_TRUST_PROXY_HOPS,
};
const READ_TOKEN = 'trusted-proxy-nest-read-token-0123456789abcdef';
process.env.CONFETTI_V2_STORAGE = 'memory';
process.env.CONFETTI_V2_READ_TOKEN = READ_TOKEN;
process.env.CONFETTI_V2_TRUST_PROXY_HOPS = '2';

function restoreEnv(): void {
  for (const [key, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

interface HttpResult {
  status: number;
  body: string;
}

/** One request per connection (agent:false) so app.close() cannot hang on a pooled keep-alive socket. */
function get(port: number, path: string, headers: Record<string, string>): Promise<HttpResult> {
  return new Promise<HttpResult>((resolve, reject) => {
    const request = httpRequest(
      { host: '127.0.0.1', port, path, method: 'GET', headers, agent: false },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        response.on('end', () => {
          resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    request.on('error', reject);
    request.end();
  });
}

describe('trusted-proxy hops in the real Nest app (AppModule)', () => {
  it('boots with hops=2, reports it on /api/health, and rate-limits by the trusted client key', async () => {
    // Env was set above, before this dynamic import of src/module.
    const { AppModule } = await import('../src/module');
    let app: INestApplication | undefined;
    try {
      app = await NestFactory.create(AppModule, { logger: false, rawBody: true });
      app.setGlobalPrefix('api');
      await app.listen(0, '127.0.0.1');
      const address = app.getHttpServer().address() as { port: number } | string | null;
      assert.ok(address && typeof address === 'object', 'expected an ephemeral loopback port');
      const port = address.port;
      assert.ok(Number.isInteger(port) && port > 0);

      const health = await get(port, '/api/health', {});
      assert.equal(health.status, 200);
      const healthBody = JSON.parse(health.body) as {
        status?: unknown;
        rateLimiter?: unknown;
        trustProxyHops?: unknown;
      };
      assert.equal(healthBody.status, 'ok');
      assert.equal(healthBody.rateLimiter, 'memory');
      assert.equal(healthBody.trustProxyHops, 2);

      const failedRead = (forwardedFor: string) =>
        get(port, '/api/payments', {
          'x-forwarded-for': forwardedFor,
          authorization: 'Bearer wrong-read-token',
        });

      // With hops=2 the client key is the second-from-last
      // X-Forwarded-For entry (203.0.113.9 here); the first entry is
      // client-controlled. Ten failed reads from that client: all 401.
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        const denied = await failedRead('9.9.9.9, 203.0.113.9, 10.0.0.1');
        assert.equal(denied.status, 401, `failed read ${attempt} must be 401, got ${denied.status}: ${denied.body}`);
      }

      // Spoofing only the earlier (untrusted) entry does not reset
      // the limit: this is still the same real client, now limited.
      const spoofed = await failedRead('8.8.8.8, 203.0.113.9, 10.0.0.1');
      assert.equal(spoofed.status, 429, `spoofed failed read must be 429, got ${spoofed.status}: ${spoofed.body}`);

      // A different real client gets its own budget (401, not 429).
      // At hops=2 the real client is the second-from-last entry, so
      // that entry must change to 198.51.100.4; changing only the
      // first entry (e.g. "198.51.100.4, 203.0.113.9, 10.0.0.1")
      // would still resolve to the limited 203.0.113.9 client.
      const differentClient = await failedRead('9.9.9.9, 198.51.100.4, 10.0.0.1');
      assert.equal(differentClient.status, 401, `different-client failed read must be 401, got ${differentClient.status}: ${differentClient.body}`);

      // A valid bearer is checked before the limiter, so it still
      // succeeds (200) for the limited client.
      const valid = await get(port, '/api/payments', {
        'x-forwarded-for': '8.8.8.8, 203.0.113.9, 10.0.0.1',
        authorization: `Bearer ${READ_TOKEN}`,
      });
      assert.equal(valid.status, 200, `valid bearer must be 200 while limited, got ${valid.status}: ${valid.body}`);
    } finally {
      if (app) await app.close();
      restoreEnv();
    }
  });
});
