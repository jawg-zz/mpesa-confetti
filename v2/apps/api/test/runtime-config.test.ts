import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  lagoWebhooksEnabled,
  realPaymentsEnabled,
  validateRuntimeConfig,
} from '../src/config/runtime';

type Env = Record<string, string | undefined>;

const ADMIN_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718'; // 48 chars
const READ_TOKEN = 'f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a59687';
const PUBLIC_KEY_B64 = Buffer.from(
  '-----BEGIN PUBLIC KEY-----\nMFwwDQYJKoZIhvcNAQEBBQADSwAwSAJBAL7a1b2c3\n-----END PUBLIC KEY-----\n',
).toString('base64');

function validProdEnv(overrides: Env = {}): Env {
  return {
    NODE_ENV: 'production',
    CONFETTI_V2_REAL_PAYMENTS: 'true',
    CONFETTI_V2_STORAGE: 'postgres',
    DATABASE_URL: 'postgres://confetti_prod:0123456789abcdef0123456789abcdef@db.prod.internal:5432/confetti_prod',
    CONFETTI_V2_ADMIN_TOKEN: ADMIN_TOKEN,
    CONFETTI_V2_READ_TOKEN: READ_TOKEN,
    CONFETTI_V2_TRUST_PROXY_HOPS: '1',
    LAGO_API_KEY: 'lago-secret-key-for-runtime-test-0123456789',
    LAGO_URL: 'https://api-pay.spidmax.win',
    CONFETTI_V2_LAGO_PUBLIC_KEY_B64: PUBLIC_KEY_B64,
    CONFETTI_V2_SANDBOX_SIMULATOR: 'false',
    CONFETTI_V2_LAGO_PROMOTION: 'false',
    CONFETTI_V2_LAGO_SHADOW_PROCESSING: 'false',
    CONFETTI_V2_LAGO_SHADOW_WORKER: 'false',
    CONFETTI_V2_LAGO_SHADOW_CORRECTION: 'false',
    ...overrides,
  };
}

function assertThrowsNaming(env: Env, variable: string): void {
  assert.throws(
    () => validateRuntimeConfig(env),
    (error: unknown) => {
      assert.ok(error instanceof Error, 'expected an Error');
      assert.ok(
        (error as Error).message.includes(variable),
        `expected error naming ${variable}, got: ${(error as Error).message}`,
      );
      return true;
    },
  );
}

describe('realPaymentsEnabled / lagoWebhooksEnabled', () => {
  it('enables real payments only for exactly "true"', () => {
    assert.equal(realPaymentsEnabled({ CONFETTI_V2_REAL_PAYMENTS: 'true' }), true);
    assert.equal(realPaymentsEnabled({ CONFETTI_V2_REAL_PAYMENTS: 'false' }), false);
    assert.equal(realPaymentsEnabled({ CONFETTI_V2_REAL_PAYMENTS: '1' }), false);
    assert.equal(realPaymentsEnabled({}), false);
    assert.equal(realPaymentsEnabled(undefined), realPaymentsEnabled(process.env));
  });

  it('uses the Lago webhook flag outside production and real payments in production', () => {
    assert.equal(lagoWebhooksEnabled({ NODE_ENV: 'staging', CONFETTI_V2_LAGO_WEBHOOKS: 'true' }), true);
    assert.equal(lagoWebhooksEnabled({ NODE_ENV: 'development', CONFETTI_V2_LAGO_WEBHOOKS: 'true' }), true);
    assert.equal(lagoWebhooksEnabled({ NODE_ENV: 'staging' }), false);
    assert.equal(lagoWebhooksEnabled({ NODE_ENV: 'production', CONFETTI_V2_REAL_PAYMENTS: 'true' }), true);
    assert.equal(lagoWebhooksEnabled({ NODE_ENV: 'production', CONFETTI_V2_LAGO_WEBHOOKS: 'true' }), false);
    assert.equal(lagoWebhooksEnabled({ NODE_ENV: 'production' }), false);
  });
});

describe('validateRuntimeConfig', () => {
  it('accepts a complete production env and unset storage with DATABASE_URL', () => {
    assert.doesNotThrow(() => validateRuntimeConfig(validProdEnv()));
    assert.doesNotThrow(() => validateRuntimeConfig(validProdEnv({ CONFETTI_V2_STORAGE: undefined })));
    assert.doesNotThrow(() => validateRuntimeConfig(validProdEnv({ LAGO_URL: undefined })));
  });

  it('is permissive outside production apart from the existing token/hops validators', () => {
    assert.doesNotThrow(() => validateRuntimeConfig({}));
    assert.doesNotThrow(() => validateRuntimeConfig({ NODE_ENV: 'staging' }));
    assertThrowsNaming({ NODE_ENV: 'development', CONFETTI_V2_READ_TOKEN: 'short' }, 'CONFETTI_V2_READ_TOKEN');
    assertThrowsNaming({ NODE_ENV: 'development', CONFETTI_V2_TRUST_PROXY_HOPS: 'bogus' }, 'CONFETTI_V2_TRUST_PROXY_HOPS');
  });

  it('requires real payments in production', () => {
    assertThrowsNaming(validProdEnv({ CONFETTI_V2_REAL_PAYMENTS: undefined }), 'CONFETTI_V2_REAL_PAYMENTS');
    assertThrowsNaming(validProdEnv({ CONFETTI_V2_REAL_PAYMENTS: 'false' }), 'CONFETTI_V2_REAL_PAYMENTS');
  });

  it('forbids memory storage and non-postgres storage in production', () => {
    assertThrowsNaming(validProdEnv({ CONFETTI_V2_STORAGE: 'memory' }), 'CONFETTI_V2_STORAGE');
    assertThrowsNaming(validProdEnv({ CONFETTI_V2_STORAGE: 'sqlite' }), 'CONFETTI_V2_STORAGE');
  });

  it('requires a postgres DATABASE_URL without staging/localhost in production', () => {
    assertThrowsNaming(validProdEnv({ DATABASE_URL: undefined }), 'DATABASE_URL');
    assertThrowsNaming(validProdEnv({ DATABASE_URL: 'mysql://confetti_prod@db.prod.internal/confetti_prod' }), 'DATABASE_URL');
    assertThrowsNaming(validProdEnv({ DATABASE_URL: 'postgres://confetti_prod@db.prod.internal/confetti_staging' }), 'DATABASE_URL');
    assertThrowsNaming(validProdEnv({ DATABASE_URL: 'postgres://confetti_prod@localhost:5432/confetti_prod' }), 'DATABASE_URL');
    assertThrowsNaming(validProdEnv({ DATABASE_URL: 'not-a-url' }), 'DATABASE_URL');
  });

  it('requires strong, distinct admin/read tokens in production', () => {
    assertThrowsNaming(validProdEnv({ CONFETTI_V2_ADMIN_TOKEN: undefined }), 'CONFETTI_V2_ADMIN_TOKEN');
    assertThrowsNaming(validProdEnv({ CONFETTI_V2_ADMIN_TOKEN: 'too-short' }), 'CONFETTI_V2_ADMIN_TOKEN');
    assertThrowsNaming(validProdEnv({ CONFETTI_V2_READ_TOKEN: undefined }), 'CONFETTI_V2_READ_TOKEN');
    assertThrowsNaming(validProdEnv({ CONFETTI_V2_READ_TOKEN: 'too-short' }), 'CONFETTI_V2_READ_TOKEN');
    assertThrowsNaming(validProdEnv({ CONFETTI_V2_READ_TOKEN: ADMIN_TOKEN }), 'CONFETTI_V2_READ_TOKEN');
  });

  it('requires explicit trusted-proxy hops in production', () => {
    assertThrowsNaming(validProdEnv({ CONFETTI_V2_TRUST_PROXY_HOPS: undefined }), 'CONFETTI_V2_TRUST_PROXY_HOPS');
    assertThrowsNaming(validProdEnv({ CONFETTI_V2_TRUST_PROXY_HOPS: '9' }), 'CONFETTI_V2_TRUST_PROXY_HOPS');
    assert.doesNotThrow(() => validateRuntimeConfig(validProdEnv({ CONFETTI_V2_TRUST_PROXY_HOPS: '0' })));
  });

  it('requires a Lago API key, https Lago URL, and plausible webhook key in production', () => {
    assertThrowsNaming(validProdEnv({ LAGO_API_KEY: undefined }), 'LAGO_API_KEY');
    assertThrowsNaming(validProdEnv({ LAGO_API_KEY: '' }), 'LAGO_API_KEY');
    assertThrowsNaming(validProdEnv({ LAGO_URL: 'http://api-pay.spidmax.win' }), 'LAGO_URL');
    assertThrowsNaming(validProdEnv({ LAGO_URL: 'not a url' }), 'LAGO_URL');
    assertThrowsNaming(validProdEnv({ CONFETTI_V2_LAGO_PUBLIC_KEY_B64: undefined }), 'CONFETTI_V2_LAGO_PUBLIC_KEY_B64');
    assertThrowsNaming(validProdEnv({ CONFETTI_V2_LAGO_PUBLIC_KEY_B64: 'not-base64!!' }), 'CONFETTI_V2_LAGO_PUBLIC_KEY_B64');
    assertThrowsNaming(validProdEnv({ CONFETTI_V2_LAGO_PUBLIC_KEY_B64: Buffer.from('hello world hello world').toString('base64') }), 'CONFETTI_V2_LAGO_PUBLIC_KEY_B64');
  });

  it('refuses every staging-only flag in production, naming the flag', () => {
    for (const flag of [
      'CONFETTI_V2_SANDBOX_SIMULATOR',
      'CONFETTI_V2_LAGO_PROMOTION',
      'CONFETTI_V2_LAGO_SHADOW_PROCESSING',
      'CONFETTI_V2_LAGO_SHADOW_WORKER',
      'CONFETTI_V2_LAGO_SHADOW_CORRECTION',
    ]) {
      assertThrowsNaming(validProdEnv({ [flag]: 'true' }), flag);
      assert.doesNotThrow(() => validateRuntimeConfig(validProdEnv({ [flag]: 'false' })), flag);
      assert.doesNotThrow(() => validateRuntimeConfig(validProdEnv({ [flag]: undefined })), flag);
    }
  });

  it('never includes secret values in validation errors', () => {
    const secretAdmin = 'short-admin-secret';
    assert.throws(() => validateRuntimeConfig(validProdEnv({ CONFETTI_V2_ADMIN_TOKEN: secretAdmin })), (error: unknown) => {
      assert.ok(!String((error as Error).message).includes(secretAdmin));
      return true;
    });
  });
});
