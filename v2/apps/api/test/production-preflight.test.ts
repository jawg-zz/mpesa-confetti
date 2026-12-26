import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkProductionConfig, MAX_TRUSTED_PROXY_HOPS as SCRIPT_MAX_TRUSTED_PROXY_HOPS } from '../../../scripts/check-production-config.mjs';
import { MAX_TRUSTED_PROXY_HOPS } from '../src/auth/trusted-proxy';

type PreflightEnv = Record<string, string | undefined>;
type Failure = { key: string; message: string };

// Distinctive, non-placeholder values. Hex-style secrets cannot contain
// the placeholder words, and none of them is reused across keys.
const ADMIN_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';
const READ_TOKEN = 'f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a59687';
const DB_PASSWORD = '0123456789abcdef0123456789abcdef01234567';
const PUBLIC_KEY_B64 = Buffer.from(
  '-----BEGIN PUBLIC KEY-----\nMFwwDQYJKoZIhvcNAQEBBQADSwAwSAJBAL7a1b2c3\n-----END PUBLIC KEY-----\n',
).toString('base64');

function validEnv(overrides: PreflightEnv = {}): PreflightEnv {
  return {
    NODE_ENV: 'production',
    CONFETTI_V2_ADMIN_TOKEN: ADMIN_TOKEN,
    CONFETTI_V2_READ_TOKEN: READ_TOKEN,
    CONFETTI_V2_DB_PASSWORD: DB_PASSWORD,
    DATABASE_URL: `postgres://confetti_prod:${DB_PASSWORD}@db.prod.internal:5432/confetti_prod`,
    CONFETTI_V2_TRUST_PROXY_HOPS: '1',
    CONFETTI_V2_STORAGE: 'postgres',
    CONFETTI_V2_SANDBOX_SIMULATOR: 'false',
    CONFETTI_V2_LAGO_PROMOTION: 'false',
    CONFETTI_V2_LAGO_SHADOW_PROCESSING: 'false',
    CONFETTI_V2_LAGO_SHADOW_WORKER: 'false',
    CONFETTI_V2_LAGO_SHADOW_CORRECTION: 'false',
    CONFETTI_V2_LAGO_WEBHOOKS: 'true',
    CONFETTI_V2_LAGO_PUBLIC_KEY_B64: PUBLIC_KEY_B64,
    CONFETTI_V2_REAL_PAYMENTS: 'true',
    LAGO_API_KEY: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718f0',
    LAGO_URL: 'https://api-pay.spidmax.win',
    ...overrides,
  };
}

function failureKeys(env: PreflightEnv): string[] {
  return (checkProductionConfig(env).failures as Failure[]).map((failure) => failure.key);
}

function assertFailureFor(env: PreflightEnv, key: string): void {
  const result = checkProductionConfig(env) as { failures: Failure[] };
  assert.ok(
    result.failures.some((failure) => failure.key === key),
    `expected a failure for ${key}, got ${JSON.stringify(result.failures.map((f) => f.key))}`,
  );
}

function failureMessagesFor(env: PreflightEnv, key: string): string[] {
  return (checkProductionConfig(env) as { failures: Failure[] }).failures
    .filter((failure) => failure.key === key)
    .map((failure) => failure.message);
}

describe('checkProductionConfig', () => {
  it('passes a valid production-target config with empty failures but non-empty blockers (ok false)', () => {
    const result = checkProductionConfig(validEnv()) as {
      ok: boolean;
      failures: Failure[];
      warnings: string[];
      blockers: string[];
    };
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.warnings, []);
    assert.ok(result.blockers.length > 0, 'known non-config gates must be blockers');
    assert.equal(result.ok, false, 'ok stays false while blockers remain');
    const joined = result.blockers.join('\n');
    assert.doesNotMatch(joined, /startup is intentionally disabled/i, 'production startup is gated by validateRuntimeConfig, not hard-refused');
    assert.doesNotMatch(joined, /production compose\/TLS ingress/i, 'the production compose/TLS stack file now exists in repo, so it is no longer a blocker');
    assert.match(joined, /Lago signing key/i);
    assert.match(joined, /secret manager/i);
    assert.match(joined, /backup\/PITR/i);
  });

  it('never includes configured values in its output', () => {
    const result = checkProductionConfig(validEnv({
      CONFETTI_V2_ADMIN_TOKEN: 'short-secret-admin-value',
      CONFETTI_V2_DB_PASSWORD: 'short-secret-db-value',
    }));
    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes('short-secret-admin-value'));
    assert.ok(!serialized.includes('short-secret-db-value'));
    assert.ok(!serialized.includes(ADMIN_TOKEN));
    assert.ok(!serialized.includes(READ_TOKEN));
    assert.ok(!serialized.includes(DB_PASSWORD));
  });

  it('requires NODE_ENV=production', () => {
    assertFailureFor(validEnv({ NODE_ENV: 'staging' }), 'NODE_ENV');
    assertFailureFor(validEnv({ NODE_ENV: undefined }), 'NODE_ENV');
    assertFailureFor(validEnv({ NODE_ENV: '' }), 'NODE_ENV');
  });

  it('validates the admin token: presence, length, placeholders', () => {
    assertFailureFor(validEnv({ CONFETTI_V2_ADMIN_TOKEN: undefined }), 'CONFETTI_V2_ADMIN_TOKEN');
    assertFailureFor(validEnv({ CONFETTI_V2_ADMIN_TOKEN: '' }), 'CONFETTI_V2_ADMIN_TOKEN');
    assertFailureFor(validEnv({ CONFETTI_V2_ADMIN_TOKEN: 'a1b2c3d4e5f60718293a4b5c6d7e8f9' }), 'CONFETTI_V2_ADMIN_TOKEN'); // 31 chars
    // A longer placeholder-free distinct value is acceptable for this key.
    assert.ok(!failureKeys(validEnv({ CONFETTI_V2_ADMIN_TOKEN: `${ADMIN_TOKEN}aa` })).includes('CONFETTI_V2_ADMIN_TOKEN'));
  });

  it('detects placeholder words in tokens and the DB password (case-insensitive)', () => {
    for (const word of ['staging', 'example', 'replace', 'changeme', 'test', 'Staging', 'TEST']) {
      const padded = `${word}-${'a1'.repeat(20)}`;
      assertFailureFor(validEnv({ CONFETTI_V2_ADMIN_TOKEN: padded }), 'CONFETTI_V2_ADMIN_TOKEN');
      assertFailureFor(validEnv({ CONFETTI_V2_READ_TOKEN: padded }), 'CONFETTI_V2_READ_TOKEN');
      assertFailureFor(validEnv({ CONFETTI_V2_DB_PASSWORD: padded }), 'CONFETTI_V2_DB_PASSWORD');
    }
  });

  it('requires the read token in production and enforces its 24-char minimum', () => {
    assertFailureFor(validEnv({ CONFETTI_V2_READ_TOKEN: undefined }), 'CONFETTI_V2_READ_TOKEN');
    assertFailureFor(validEnv({ CONFETTI_V2_READ_TOKEN: '' }), 'CONFETTI_V2_READ_TOKEN');
    assertFailureFor(validEnv({ CONFETTI_V2_READ_TOKEN: 'a1b2c3d4e5f60718293a4b5' }), 'CONFETTI_V2_READ_TOKEN'); // 23 chars
    // Exactly 24 chars (and distinct/placeholder-free) is acceptable.
    assert.ok(!failureKeys(validEnv({ CONFETTI_V2_READ_TOKEN: 'a1b2c3d4e5f60718293a4b5c' })).includes('CONFETTI_V2_READ_TOKEN')); // exactly 24 chars
  });

  it('detects admin/read token reuse and DB password reuse', () => {
    const reuse = checkProductionConfig(validEnv({ CONFETTI_V2_READ_TOKEN: ADMIN_TOKEN })) as { failures: Failure[] };
    assert.ok(reuse.failures.some((f) => f.key === 'CONFETTI_V2_READ_TOKEN'));
    assert.ok(reuse.failures.some((f) => f.key === 'CONFETTI_V2_ADMIN_TOKEN'));
    assertFailureFor(validEnv({ CONFETTI_V2_DB_PASSWORD: ADMIN_TOKEN }), 'CONFETTI_V2_DB_PASSWORD');
    assertFailureFor(validEnv({ CONFETTI_V2_DB_PASSWORD: READ_TOKEN }), 'CONFETTI_V2_DB_PASSWORD');
  });

  it('validates the DB password presence and length', () => {
    assertFailureFor(validEnv({ CONFETTI_V2_DB_PASSWORD: undefined }), 'CONFETTI_V2_DB_PASSWORD');
    assertFailureFor(validEnv({ CONFETTI_V2_DB_PASSWORD: 'a1b2c3d4e5f60718293a4b5' }), 'CONFETTI_V2_DB_PASSWORD'); // 23 chars
  });

  it('validates DATABASE_URL scheme, staging names, and loopback hosts', () => {
    assertFailureFor(validEnv({ DATABASE_URL: undefined }), 'DATABASE_URL');
    assertFailureFor(validEnv({ DATABASE_URL: 'mysql://confetti_prod@db.prod.internal/confetti_prod' }), 'DATABASE_URL');
    assertFailureFor(validEnv({ DATABASE_URL: `postgres://confetti_v2_staging:${DB_PASSWORD}@db.prod.internal:5432/confetti_v2_staging` }), 'DATABASE_URL');
    assertFailureFor(validEnv({ DATABASE_URL: `postgres://confetti_prod:${DB_PASSWORD}@localhost:5432/confetti_prod` }), 'DATABASE_URL');
    assertFailureFor(validEnv({ DATABASE_URL: `postgresql://confetti_prod:${DB_PASSWORD}@127.0.0.1:5432/confetti_prod` }), 'DATABASE_URL');
    // postgresql:// scheme without staging/loopback is acceptable.
    assert.ok(!failureKeys(validEnv({ DATABASE_URL: `postgresql://confetti_prod:${DB_PASSWORD}@db.prod.internal:5432/confetti_prod` })).includes('DATABASE_URL'));
  });

  it('rejects an invalid DATABASE_URL (parsed with the URL constructor) without printing its value', () => {
    for (const bad of ['not-a-url', 'not a url at all', 'postgres://[::1', '://missing-scheme']) {
      const env = validEnv({ DATABASE_URL: bad });
      assertFailureFor(env, 'DATABASE_URL');
      assert.ok(
        failureMessagesFor(env, 'DATABASE_URL').some((message) => /invalid URL/i.test(message)),
        `expected an invalid-URL message for ${JSON.stringify(bad)}`,
      );
    }
    const marker = 'invalid-url-secret-marker-value';
    const result = checkProductionConfig(validEnv({ DATABASE_URL: `not-a-url-${marker}` }));
    assert.ok(!JSON.stringify(result).includes(marker));
  });

  it('rejects every listed loopback hostname in DATABASE_URL, judged as hostname', () => {
    for (const host of ['localhost', 'LOCALHOST', '127.0.0.1', '[::1]', '0.0.0.0']) {
      const env = validEnv({ DATABASE_URL: `postgres://confetti_prod:${DB_PASSWORD}@${host}:5432/confetti_prod` });
      assertFailureFor(env, 'DATABASE_URL');
      assert.ok(
        failureMessagesFor(env, 'DATABASE_URL').some((message) => /loopback/i.test(message)),
        `expected a loopback-host message for host ${host}`,
      );
    }
    // Loopback words outside the hostname (here: the database path)
    // are not a loopback host and must not trigger this check.
    assert.ok(
      !failureKeys(validEnv({ DATABASE_URL: `postgres://confetti_prod:${DB_PASSWORD}@db.prod.internal:5432/localhost` })).includes('DATABASE_URL'),
    );
    assert.ok(
      !failureKeys(validEnv({ DATABASE_URL: `postgres://confetti_prod:${DB_PASSWORD}@db.prod.internal:5432/0.0.0.0` })).includes('DATABASE_URL'),
    );
  });

  it('rejects placeholder words in the DATABASE_URL username or embedded password', () => {
    for (const word of ['staging', 'example', 'replace', 'changeme', 'test']) {
      const usernameEnv = validEnv({
        DATABASE_URL: `postgres://${word}_prod:${DB_PASSWORD}@db.prod.internal:5432/confetti_prod`,
      });
      assertFailureFor(usernameEnv, 'DATABASE_URL');
      assert.ok(
        failureMessagesFor(usernameEnv, 'DATABASE_URL').some((message) => /username/i.test(message) && /placeholder/i.test(message)),
        `expected a username placeholder message for ${word}`,
      );

      const password = `${word}-${'a1'.repeat(20)}`; // >= 24 chars, so only the placeholder triggers
      const passwordEnv = validEnv({
        DATABASE_URL: `postgres://confetti_prod:${encodeURIComponent(password)}@db.prod.internal:5432/confetti_prod`,
      });
      assertFailureFor(passwordEnv, 'DATABASE_URL');
      assert.ok(
        failureMessagesFor(passwordEnv, 'DATABASE_URL').some((message) => /embedded password/i.test(message) && /placeholder/i.test(message)),
        `expected an embedded-password placeholder message for ${word}`,
      );
      assert.ok(!JSON.stringify(checkProductionConfig(passwordEnv)).includes(password));
    }
  });

  it('rejects a short embedded DATABASE_URL password, allows >=24 chars or none', () => {
    const shortPassword = '0123456789abcdef0123456'; // 23 chars, placeholder-free
    const shortEnv = validEnv({
      DATABASE_URL: `postgres://confetti_prod:${shortPassword}@db.prod.internal:5432/confetti_prod`,
    });
    assertFailureFor(shortEnv, 'DATABASE_URL');
    assert.ok(failureMessagesFor(shortEnv, 'DATABASE_URL').some((message) => /embedded password/i.test(message) && /at least 24/i.test(message)));

    const exactPassword = '0123456789abcdef01234567'; // exactly 24 chars
    assert.ok(
      !failureKeys(validEnv({ DATABASE_URL: `postgres://confetti_prod:${exactPassword}@db.prod.internal:5432/confetti_prod` })).includes('DATABASE_URL'),
    );
    // No embedded password is not a short embedded password.
    assert.ok(
      !failureKeys(validEnv({ DATABASE_URL: 'postgres://confetti_prod@db.prod.internal:5432/confetti_prod' })).includes('DATABASE_URL'),
    );
  });

  it('requires Postgres storage: memory and unrecognized CONFETTI_V2_STORAGE values fail', () => {
    const memoryEnv = validEnv({ CONFETTI_V2_STORAGE: 'memory' });
    assertFailureFor(memoryEnv, 'CONFETTI_V2_STORAGE');
    const memoryMessage = failureMessagesFor(memoryEnv, 'CONFETTI_V2_STORAGE').join(' ');
    assert.match(memoryMessage, /memory/);
    assert.match(memoryMessage, /Postgres/);

    assert.ok(!failureKeys(validEnv({ CONFETTI_V2_STORAGE: 'postgres' })).includes('CONFETTI_V2_STORAGE'));
    assert.ok(!failureKeys(validEnv({ CONFETTI_V2_STORAGE: undefined })).includes('CONFETTI_V2_STORAGE'));
    assert.ok(!failureKeys(validEnv({ CONFETTI_V2_STORAGE: '' })).includes('CONFETTI_V2_STORAGE'));

    for (const bad of ['file', 'sqlite', 'postgresql', 'bogus-storage-value']) {
      const env = validEnv({ CONFETTI_V2_STORAGE: bad });
      assertFailureFor(env, 'CONFETTI_V2_STORAGE');
      assert.ok(
        failureMessagesFor(env, 'CONFETTI_V2_STORAGE').some((message) => /unrecognized/i.test(message)),
        `expected an unrecognized-storage message for ${bad}`,
      );
      assert.ok(!JSON.stringify(checkProductionConfig(env)).includes(bad), 'storage value must not be printed');
    }
  });

  it('requires explicit, valid trusted-proxy hops and warns at 0', () => {
    assertFailureFor(validEnv({ CONFETTI_V2_TRUST_PROXY_HOPS: undefined }), 'CONFETTI_V2_TRUST_PROXY_HOPS');
    assertFailureFor(validEnv({ CONFETTI_V2_TRUST_PROXY_HOPS: '' }), 'CONFETTI_V2_TRUST_PROXY_HOPS');
    for (const bad of ['abc', '1.5', '-1', '6']) {
      assertFailureFor(validEnv({ CONFETTI_V2_TRUST_PROXY_HOPS: bad }), 'CONFETTI_V2_TRUST_PROXY_HOPS');
    }
    const zero = checkProductionConfig(validEnv({ CONFETTI_V2_TRUST_PROXY_HOPS: '0' })) as { failures: Failure[]; warnings: string[] };
    assert.deepEqual(zero.failures, []);
    assert.ok(zero.warnings.some((warning) => warning.includes('CONFETTI_V2_TRUST_PROXY_HOPS')));
    assert.ok(zero.warnings.some((warning) => /share one/i.test(warning)));
  });

  it('rejects simulator and Lago promotion flags when on, accepts false/unset', () => {
    assertFailureFor(validEnv({ CONFETTI_V2_SANDBOX_SIMULATOR: 'true' }), 'CONFETTI_V2_SANDBOX_SIMULATOR');
    assertFailureFor(validEnv({ CONFETTI_V2_LAGO_PROMOTION: 'true' }), 'CONFETTI_V2_LAGO_PROMOTION');
    assert.deepEqual((checkProductionConfig(validEnv()) as { failures: Failure[] }).failures, []);
    assert.deepEqual(
      (checkProductionConfig(validEnv({ CONFETTI_V2_SANDBOX_SIMULATOR: undefined, CONFETTI_V2_LAGO_PROMOTION: undefined })) as { failures: Failure[] }).failures,
      [],
    );
  });

  it('rejects the Lago shadow staging-only flags when on, with key-specific messages', () => {
    const shadowFlags: Array<[string, RegExp]> = [
      ['CONFETTI_V2_LAGO_SHADOW_PROCESSING', /shadow processing/i],
      ['CONFETTI_V2_LAGO_SHADOW_WORKER', /shadow-processing worker/i],
      ['CONFETTI_V2_LAGO_SHADOW_CORRECTION', /method correction/i],
    ];
    for (const [key, capability] of shadowFlags) {
      for (const onValue of ['true', '1', 'yes', 'on']) {
        const env = validEnv({ [key]: onValue });
        assertFailureFor(env, key);
        const messages = failureMessagesFor(env, key);
        assert.ok(messages.some((message) => message.includes(key)), `expected a key-specific message naming ${key}`);
        assert.ok(messages.some((message) => capability.test(message)), `expected a ${capability} message for ${key}`);
        assert.ok(messages.some((message) => /staging-only/i.test(message)), `expected a staging-only message for ${key}`);
      }
      // Unrecognized values are failures too, like simulator/promotion.
      assertFailureFor(validEnv({ [key]: 'sometimes' }), key);
      assert.ok(
        failureMessagesFor(validEnv({ [key]: 'sometimes' }), key).some((message) => /unrecognized/i.test(message)),
      );
      // False/unset are accepted for this key.
      assert.ok(!failureKeys(validEnv({ [key]: 'false' })).includes(key));
      assert.ok(!failureKeys(validEnv({ [key]: undefined })).includes(key));
    }
    assert.deepEqual((checkProductionConfig(validEnv()) as { failures: Failure[] }).failures, []);
  });

  it('exports MAX_TRUSTED_PROXY_HOPS in parity with src/auth/trusted-proxy.ts', () => {
    assert.equal(SCRIPT_MAX_TRUSTED_PROXY_HOPS, MAX_TRUSTED_PROXY_HOPS);
    assert.equal(SCRIPT_MAX_TRUSTED_PROXY_HOPS, 5);
  });

  it('checks the Lago public key only when webhooks are enabled', () => {
    // Enabled + plausible base64 PEM passes.
    assert.ok(!failureKeys(validEnv()).includes('CONFETTI_V2_LAGO_PUBLIC_KEY_B64'));
    // Enabled + missing/short/non-base64/not-PEM-base64 keys fail.
    assertFailureFor(validEnv({ CONFETTI_V2_LAGO_PUBLIC_KEY_B64: undefined }), 'CONFETTI_V2_LAGO_PUBLIC_KEY_B64');
    assertFailureFor(validEnv({ CONFETTI_V2_LAGO_PUBLIC_KEY_B64: '' }), 'CONFETTI_V2_LAGO_PUBLIC_KEY_B64');
    assertFailureFor(validEnv({ CONFETTI_V2_LAGO_PUBLIC_KEY_B64: 'LS0t' }), 'CONFETTI_V2_LAGO_PUBLIC_KEY_B64');
    assertFailureFor(validEnv({ CONFETTI_V2_LAGO_PUBLIC_KEY_B64: 'not-base64!!not-base64!!' }), 'CONFETTI_V2_LAGO_PUBLIC_KEY_B64');
    assertFailureFor(validEnv({ CONFETTI_V2_LAGO_PUBLIC_KEY_B64: Buffer.from('-----BEGIN PUBLIC KEY-----').toString('utf8') }), 'CONFETTI_V2_LAGO_PUBLIC_KEY_B64');
    assertFailureFor(validEnv({ CONFETTI_V2_LAGO_PUBLIC_KEY_B64: Buffer.from('hello world hello world').toString('base64') }), 'CONFETTI_V2_LAGO_PUBLIC_KEY_B64');
    // Disabled webhooks do not require the key.
    assert.ok(!failureKeys(validEnv({ CONFETTI_V2_LAGO_WEBHOOKS: 'false', CONFETTI_V2_LAGO_PUBLIC_KEY_B64: undefined })).includes('CONFETTI_V2_LAGO_PUBLIC_KEY_B64'));
    assert.ok(!failureKeys(validEnv({ CONFETTI_V2_LAGO_WEBHOOKS: undefined, CONFETTI_V2_LAGO_PUBLIC_KEY_B64: undefined })).includes('CONFETTI_V2_LAGO_PUBLIC_KEY_B64'));
  });
  it('requires real payments enabled and a configured Lago gateway', () => {
    assertFailureFor(validEnv({ CONFETTI_V2_REAL_PAYMENTS: undefined }), 'CONFETTI_V2_REAL_PAYMENTS');
    assertFailureFor(validEnv({ CONFETTI_V2_REAL_PAYMENTS: 'false' }), 'CONFETTI_V2_REAL_PAYMENTS');
    assertFailureFor(validEnv({ CONFETTI_V2_REAL_PAYMENTS: '1' }), 'CONFETTI_V2_REAL_PAYMENTS');
    assert.ok(!failureKeys(validEnv({ CONFETTI_V2_REAL_PAYMENTS: 'true' })).includes('CONFETTI_V2_REAL_PAYMENTS'));

    assertFailureFor(validEnv({ LAGO_API_KEY: undefined }), 'LAGO_API_KEY');
    assertFailureFor(validEnv({ LAGO_API_KEY: '' }), 'LAGO_API_KEY');
    for (const placeholder of ['replace-me-staging-key-value', 'changeme-example-key-value-123456']) {
      const env = validEnv({ LAGO_API_KEY: placeholder });
      assertFailureFor(env, 'LAGO_API_KEY');
      assert.ok(!JSON.stringify(checkProductionConfig(env)).includes(placeholder), 'placeholder Lago key value must not be printed');
    }
    assert.ok(!failureKeys(validEnv({ LAGO_API_KEY: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718f0' })).includes('LAGO_API_KEY'));

    // LAGO_URL is optional (client defaults to the https Lago host) but must be https when set.
    assert.ok(!failureKeys(validEnv({ LAGO_URL: undefined })).includes('LAGO_URL'));
    assert.ok(!failureKeys(validEnv({ LAGO_URL: 'https://api-pay.spidmax.win' })).includes('LAGO_URL'));
    assertFailureFor(validEnv({ LAGO_URL: 'http://api-pay.spidmax.win' }), 'LAGO_URL');
    assertFailureFor(validEnv({ LAGO_URL: 'not-a-url' }), 'LAGO_URL');
  });
});

describe('check-production-config CLI', () => {
  const scriptPath = fileURLToPath(new URL('../../../scripts/check-production-config.mjs', import.meta.url));

  function runCli(overrides: PreflightEnv, entry = scriptPath) {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      ...Object.fromEntries(Object.entries(validEnv(overrides)).filter(([, value]) => value !== undefined)),
    };
    return spawnSync(process.execPath, [entry], { env, encoding: 'utf8' });
  }

  it('exits 1 for a valid config because blockers remain, and prints no values', () => {
    const run = runCli({});
    assert.equal(run.status, 1);
    assert.match(run.stdout, /Failures:\n- none/);
    assert.match(run.stdout, /Blockers:/);
    assert.match(run.stdout, /Result: FAIL/);
    assert.ok(!run.stdout.includes(ADMIN_TOKEN));
    assert.ok(!run.stdout.includes(READ_TOKEN));
    assert.ok(!run.stdout.includes(DB_PASSWORD));
    assert.equal(run.stderr, '');
  });

  it('exits 1 and names the failing key for an invalid config, without printing values', () => {
    const run = runCli({ NODE_ENV: 'staging', CONFETTI_V2_ADMIN_TOKEN: 'short' });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /NODE_ENV:/);
    assert.match(run.stdout, /CONFETTI_V2_ADMIN_TOKEN:/);
    assert.ok(!run.stdout.includes('short-value-marker'));
    assert.ok(!run.stdout.includes(READ_TOKEN));
  });

  it('runs as the main module through a symlink (realpath isMain detection)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'confetti-check-production-config-'));
    try {
      const linkPath = join(dir, 'check-production-config.mjs');
      symlinkSync(scriptPath, linkPath);
      const run = runCli({}, linkPath);
      assert.equal(run.status, 1, run.stderr || run.stdout);
      assert.match(run.stdout, /Confetti v2 production configuration preflight/);
      assert.match(run.stdout, /Failures:\n- none/);
      assert.match(run.stdout, /Result: FAIL/);
      assert.ok(!run.stdout.includes(ADMIN_TOKEN));
      assert.ok(!run.stdout.includes(DB_PASSWORD));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
