import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { MemoryWebhookInboxRepository } from '../src/webhooks/memory.repository';

const keys = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const PUBLIC_KEY_B64 = Buffer.from(keys.publicKey, 'utf8').toString('base64');

function lagoToken(eventData: unknown): string {
  const headerSegment = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' }), 'utf8').toString('base64url');
  const payloadSegment = Buffer.from(JSON.stringify({ data: JSON.stringify(eventData) }), 'utf8').toString('base64url');
  const signer = createSign('RSA-SHA256');
  signer.update(`${headerSegment}.${payloadSegment}`, 'utf8');
  signer.end();
  return `${headerSegment}.${payloadSegment}.${signer.sign(keys.privateKey).toString('base64url')}`;
}

function httpStatus(error: unknown): number {
  const candidate = error as { getStatus?: () => number; status?: number };
  return typeof candidate.getStatus === 'function' ? candidate.getStatus() : (candidate.status ?? 0);
}

function errorCode(error: unknown): string {
  const candidate = error as { getResponse?: () => unknown; response?: unknown };
  const response = (typeof candidate.getResponse === 'function' ? candidate.getResponse() : candidate.response) as { error?: unknown } | undefined;
  return typeof response?.error === 'string' ? response.error : '';
}

const ENV_KEYS = [
  'CONFETTI_V2_STORAGE',
  'NODE_ENV',
  'CONFETTI_V2_LAGO_WEBHOOKS',
  'CONFETTI_V2_REAL_PAYMENTS',
  'CONFETTI_V2_LAGO_PUBLIC_KEY_B64',
] as const;

async function withModuleEnv(overrides: Record<string, string | undefined>, run: (mod: {
  LagoWebhookController: new (inbox: never) => { lago: (...args: never[]) => Promise<unknown> };
  GatewayWebhookController: new (inbox: never) => { webhook: (...args: never[]) => Promise<unknown> };
}) => Promise<void>): Promise<void> {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.CONFETTI_V2_STORAGE = 'memory';
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    const mod = (await import('../src/module')) as never;
    await run(mod);
  } finally {
    for (const key of ENV_KEYS) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function webhookService(inbox: MemoryWebhookInboxRepository) {
  return {
    enqueue: (input: unknown) => inbox.enqueue(input as never),
    stats: () => inbox.stats(),
    claimPending: (limit?: number) => inbox.claimPending(limit),
    markProcessed: (id: number | string, result: string, error?: string | null) => inbox.markProcessed(id, result, error),
    markFailed: (id: number | string, error?: string | null) => inbox.markFailed(id, error),
  } as never;
}

const event = {
  webhook_type: 'invoice.payment_succeeded',
  lago_id: 'evt-alias-1',
  invoice: { lago_id: 'inv-alias-1', payment_status: 'succeeded', total_amount_cents: 5000, currency: 'KES', payment_method: 'mpesa' },
};

describe('Lago webhook alias POST /api/gateway/webhook', () => {
  it('is wired as a distinct controller route delegating to the same signed handler', async () => {
    const source = await readFile(new URL('../src/module.ts', import.meta.url), 'utf8');
    assert.match(source, /@Controller\('gateway'\)/);
    assert.match(source, /@Post\('webhook'\)/);
    assert.match(source, /@Controller\('webhooks'\)/);
    assert.match(source, /@Post\('lago'\)/);
    assert.match(source, /handleLagoWebhook\(this\.webhookInbox, request, signature, signatureAlgorithm, uniqueKeyHeader\)/);
  });

  it('behaves identically to /api/webhooks/lago for a valid signed event (direct calls)', async () => {
    await withModuleEnv({
      NODE_ENV: 'development',
      CONFETTI_V2_LAGO_WEBHOOKS: 'true',
      CONFETTI_V2_REAL_PAYMENTS: undefined,
      CONFETTI_V2_LAGO_PUBLIC_KEY_B64: PUBLIC_KEY_B64,
    }, async ({ LagoWebhookController, GatewayWebhookController }) => {
      const token = lagoToken(event);
      const rawBody = Buffer.from(JSON.stringify(event), 'utf8');

      const primaryInbox = new MemoryWebhookInboxRepository();
      const primary = new LagoWebhookController(webhookService(primaryInbox));
      assert.deepEqual(await primary.lago({ rawBody } as never, token as never, 'jwt' as never, undefined as never), { ok: true });

      const aliasInbox = new MemoryWebhookInboxRepository();
      const alias = new GatewayWebhookController(webhookService(aliasInbox));
      assert.deepEqual(await alias.webhook({ rawBody } as never, token as never, 'jwt' as never, undefined as never), { ok: true });

      assert.deepEqual(await aliasInbox.stats(), await primaryInbox.stats());
      assert.deepEqual(await aliasInbox.stats(), { total: 1, pending: 1 });

      // Redelivery through the alias dedupes like the primary route.
      assert.deepEqual(await alias.webhook({ rawBody } as never, token as never, 'jwt' as never, 'fresh-unsigned-key' as never), { ok: true, duplicate: true });
      assert.deepEqual(await aliasInbox.stats(), { total: 1, pending: 1 });
    });
  });

  it('shares verification failures: bad signature 401, missing body 400, disabled 404', async () => {
    await withModuleEnv({
      NODE_ENV: 'development',
      CONFETTI_V2_LAGO_WEBHOOKS: 'true',
      CONFETTI_V2_LAGO_PUBLIC_KEY_B64: PUBLIC_KEY_B64,
    }, async ({ GatewayWebhookController }) => {
      const inbox = new MemoryWebhookInboxRepository();
      const alias = new GatewayWebhookController(webhookService(inbox));
      const rawBody = Buffer.from(JSON.stringify(event), 'utf8');

      await assert.rejects(
        () => alias.webhook({ rawBody } as never, 'bad.bad.bad' as never, 'jwt' as never, undefined as never),
        (error: unknown) => httpStatus(error) === 401 && errorCode(error) === 'invalid-lago-signature',
      );
      await assert.rejects(
        () => alias.webhook({} as never, lagoToken(event) as never, 'jwt' as never, undefined as never),
        (error: unknown) => httpStatus(error) === 400 && errorCode(error) === 'missing-raw-body',
      );
      await assert.rejects(
        () => alias.webhook({ rawBody } as never, lagoToken(event) as never, 'hs256' as never, undefined as never),
        (error: unknown) => httpStatus(error) === 401,
      );
      assert.deepEqual(await inbox.stats(), { total: 0, pending: 0 }, 'failed verification stores nothing');
    });

    await withModuleEnv({
      NODE_ENV: 'development',
      CONFETTI_V2_LAGO_WEBHOOKS: undefined,
      CONFETTI_V2_LAGO_PUBLIC_KEY_B64: PUBLIC_KEY_B64,
    }, async ({ GatewayWebhookController }) => {
      const alias = new GatewayWebhookController(webhookService(new MemoryWebhookInboxRepository()));
      await assert.rejects(
        () => alias.webhook({ rawBody: Buffer.from('{}') } as never, 'x' as never, undefined as never, undefined as never),
        (error: unknown) => httpStatus(error) === 404 && errorCode(error) === 'lago-webhooks-disabled',
      );
    });
  });

  it('is enabled in production when real payments are on, even without the staging webhook flag', async () => {
    await withModuleEnv({
      NODE_ENV: 'production',
      CONFETTI_V2_LAGO_WEBHOOKS: undefined,
      CONFETTI_V2_REAL_PAYMENTS: 'true',
      CONFETTI_V2_LAGO_PUBLIC_KEY_B64: PUBLIC_KEY_B64,
    }, async ({ LagoWebhookController, GatewayWebhookController }) => {
      const rawBody = Buffer.from(JSON.stringify(event), 'utf8');
      const token = lagoToken(event);
      const primaryInbox = new MemoryWebhookInboxRepository();
      const primary = new LagoWebhookController(webhookService(primaryInbox));
      assert.deepEqual(await primary.lago({ rawBody } as never, token as never, 'jwt' as never, undefined as never), { ok: true });

      const aliasInbox = new MemoryWebhookInboxRepository();
      const alias = new GatewayWebhookController(webhookService(aliasInbox));
      assert.deepEqual(await alias.webhook({ rawBody } as never, token as never, 'jwt' as never, undefined as never), { ok: true });
    });

    await withModuleEnv({
      NODE_ENV: 'production',
      CONFETTI_V2_LAGO_WEBHOOKS: 'true',
      CONFETTI_V2_REAL_PAYMENTS: 'false',
      CONFETTI_V2_LAGO_PUBLIC_KEY_B64: PUBLIC_KEY_B64,
    }, async ({ GatewayWebhookController }) => {
      const alias = new GatewayWebhookController(webhookService(new MemoryWebhookInboxRepository()));
      await assert.rejects(
        () => alias.webhook({ rawBody: Buffer.from('{}') } as never, 'x' as never, undefined as never, undefined as never),
        (error: unknown) => httpStatus(error) === 404,
      );
    });
  });
});
