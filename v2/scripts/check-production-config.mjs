// Production-target configuration preflight for Confetti v2.
//
// This is a *read-only* checker: it validates a production-target
// environment object and reports failures, warnings, and blockers.
// It never prints secret values — only key names and reasons — and it
// does not enable production, contact any service, or mutate anything.
//
// Usage:
//   node scripts/check-production-config.mjs        (reads process.env)
//   npm run check:production-config
//
// Exit code is 0 only when there are no failures and no blockers;
// otherwise it is 1. Known non-config gates (there is no production
// compose/TLS ingress in this repo, the real Lago signing key /
// live-event rehearsal are unverified, secrets are env-var only, and
// no backup/PITR or capacity plan is verified) are always reported
// as blockers, so this script currently always exits 1 even for a
// perfectly formed environment. That is deliberate: a clean config
// alone does not make this stack production-ready. Production
// startup itself is no longer hard-refused: apps/api/src/main.ts now
// boots only when validateRuntimeConfig (apps/api/src/config/runtime.ts)
// passes, which is exactly the production shape checked here.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const PLACEHOLDER_WORDS = ['staging', 'example', 'replace', 'changeme', 'test'];
// Exported so tests can assert parity with MAX_TRUSTED_PROXY_HOPS in
// apps/api/src/auth/trusted-proxy.ts; keep the two literals in sync.
export const MAX_TRUSTED_PROXY_HOPS = 5;

const BLOCKERS = [
  'No production compose/TLS ingress config in repo; production TLS termination and ingress are not defined here.',
  'Real Lago signing key and live-event rehearsal not verified; no live Lago event has been rehearsed end to end.',
  'Secrets are env-var only without a secret manager; no secret-manager integration is verified.',
  'No verified backup/PITR or capacity plan; backup, point-in-time recovery, and capacity have not been verified.',
];

function valueOf(env, key) {
  const value = env?.[key];
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function containsPlaceholder(value) {
  const lower = value.toLowerCase();
  return PLACEHOLDER_WORDS.some((word) => lower.includes(word));
}

function flagState(env, key) {
  const normalized = valueOf(env, key).toLowerCase();
  if (normalized === '' || ['false', '0', 'no', 'off'].includes(normalized)) return 'off';
  if (['true', '1', 'yes', 'on'].includes(normalized)) return 'on';
  return 'unknown';
}

/**
 * Validate a production-target environment.
 *
 * @param {Record<string, string | undefined>} [env] defaults to process.env
 * @returns {{ ok: boolean,
 *             failures: Array<{ key: string, message: string }>,
 *             warnings: string[],
 *             blockers: string[] }}
 *   `ok` is true only when there are no failures and no blockers.
 *   Failure/warning/blocker messages contain key names and reasons
 *   only — never the configured values themselves.
 */
export function checkProductionConfig(env = process.env) {
  const source = env ?? process.env;
  const failures = [];
  const warnings = [];
  const blockers = [...BLOCKERS];

  const fail = (key, message) => failures.push({ key, message });

  // NODE_ENV must target production.
  if (valueOf(source, 'NODE_ENV') !== 'production') {
    fail('NODE_ENV', 'NODE_ENV must be set to "production" for a production-target configuration.');
  }

  // Admin token: present, >= 32 chars, no placeholder words, differs from read token.
  const adminToken = valueOf(source, 'CONFETTI_V2_ADMIN_TOKEN');
  if (!adminToken) {
    fail('CONFETTI_V2_ADMIN_TOKEN', 'CONFETTI_V2_ADMIN_TOKEN must be present in production.');
  } else {
    if (adminToken.length < 32) {
      fail('CONFETTI_V2_ADMIN_TOKEN', 'CONFETTI_V2_ADMIN_TOKEN must be at least 32 characters long in production.');
    }
    if (containsPlaceholder(adminToken)) {
      fail('CONFETTI_V2_ADMIN_TOKEN', 'CONFETTI_V2_ADMIN_TOKEN must not contain staging/example/replace/changeme/test placeholder words; use an independent random value.');
    }
  }

  // Read token: present (gate must be on), >= 24 chars, no placeholders, differs from admin.
  const readToken = valueOf(source, 'CONFETTI_V2_READ_TOKEN');
  if (!readToken) {
    fail('CONFETTI_V2_READ_TOKEN', 'CONFETTI_V2_READ_TOKEN must be present in production so the read gate is on.');
  } else {
    if (readToken.length < 24) {
      fail('CONFETTI_V2_READ_TOKEN', 'CONFETTI_V2_READ_TOKEN must be at least 24 characters long in production.');
    }
    if (containsPlaceholder(readToken)) {
      fail('CONFETTI_V2_READ_TOKEN', 'CONFETTI_V2_READ_TOKEN must not contain staging/example/replace/changeme/test placeholder words; use an independent random value.');
    }
  }

  // Token reuse: admin and read must be independent values.
  if (adminToken && readToken && adminToken === readToken) {
    fail('CONFETTI_V2_ADMIN_TOKEN', 'CONFETTI_V2_ADMIN_TOKEN must differ from CONFETTI_V2_READ_TOKEN; use independent random values for each.');
    fail('CONFETTI_V2_READ_TOKEN', 'CONFETTI_V2_READ_TOKEN must differ from CONFETTI_V2_ADMIN_TOKEN; use independent random values for each.');
  }

  // DB password: >= 24 chars, no placeholders, differs from both tokens.
  const dbPassword = valueOf(source, 'CONFETTI_V2_DB_PASSWORD');
  if (!dbPassword) {
    fail('CONFETTI_V2_DB_PASSWORD', 'CONFETTI_V2_DB_PASSWORD must be present in production.');
  } else {
    if (dbPassword.length < 24) {
      fail('CONFETTI_V2_DB_PASSWORD', 'CONFETTI_V2_DB_PASSWORD must be at least 24 characters long in production.');
    }
    if (containsPlaceholder(dbPassword)) {
      fail('CONFETTI_V2_DB_PASSWORD', 'CONFETTI_V2_DB_PASSWORD must not contain staging/example/replace/changeme/test placeholder words; use a unique random value.');
    }
    if ((adminToken && dbPassword === adminToken) || (readToken && dbPassword === readToken)) {
      fail('CONFETTI_V2_DB_PASSWORD', 'CONFETTI_V2_DB_PASSWORD must differ from CONFETTI_V2_ADMIN_TOKEN and CONFETTI_V2_READ_TOKEN.');
    }
  }

  // Storage adapter: production must be Postgres. Unset is allowed
  // (the API defaults to Postgres when DATABASE_URL is present); the
  // explicit memory adapter and any other value are failures.
  const storage = valueOf(source, 'CONFETTI_V2_STORAGE');
  if (storage) {
    const normalizedStorage = storage.toLowerCase();
    if (normalizedStorage === 'memory') {
      fail('CONFETTI_V2_STORAGE', 'CONFETTI_V2_STORAGE must not be set to "memory" in production; production must use Postgres (set it to "postgres" or leave it unset).');
    } else if (normalizedStorage !== 'postgres') {
      fail('CONFETTI_V2_STORAGE', 'CONFETTI_V2_STORAGE is unrecognized in production; set it to "postgres" or leave it unset.');
    }
  }

  // DATABASE_URL: parseable URL, postgres scheme, no staging names,
  // no loopback hostname, and no placeholder/short credentials
  // embedded in the username or password.
  const databaseUrl = valueOf(source, 'DATABASE_URL');
  if (!databaseUrl) {
    fail('DATABASE_URL', 'DATABASE_URL must be present in production.');
  } else {
    let parsedDatabaseUrl = null;
    try {
      parsedDatabaseUrl = new URL(databaseUrl);
    } catch {
      fail('DATABASE_URL', 'DATABASE_URL is an invalid URL in production; provide a parseable postgres:// or postgresql:// URL.');
    }
    if (parsedDatabaseUrl) {
      if (parsedDatabaseUrl.protocol !== 'postgres:' && parsedDatabaseUrl.protocol !== 'postgresql:') {
        fail('DATABASE_URL', 'DATABASE_URL must use the postgres:// or postgresql:// scheme in production.');
      }
      const lowerUrl = databaseUrl.toLowerCase();
      if (lowerUrl.includes('staging')) {
        fail('DATABASE_URL', 'DATABASE_URL must not reference staging database or user names in production.');
      }
      // Loopback is judged on the hostname only, so the words above
      // appearing in a path/user/password do not trigger this check.
      // URL keeps brackets on IPv6 hostnames, so strip them to also
      // catch the bare ::1 form.
      const hostname = parsedDatabaseUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      const isLoopbackHost =
        hostname === 'localhost' ||
        hostname.endsWith('.localhost') ||
        hostname === '127.0.0.1' ||
        /^127\.\d+\.\d+\.\d+$/.test(hostname) ||
        hostname === '::1' ||
        hostname === '0.0.0.0';
      if (isLoopbackHost) {
        fail('DATABASE_URL', 'DATABASE_URL must not point at a loopback host (localhost, 127.0.0.1, ::1, or 0.0.0.0) in production.');
      }
      const decodeUrlPart = (part) => {
        try {
          return decodeURIComponent(part);
        } catch {
          return part;
        }
      };
      const parsedUsername = decodeUrlPart(parsedDatabaseUrl.username);
      if (parsedUsername && containsPlaceholder(parsedUsername)) {
        fail('DATABASE_URL', 'DATABASE_URL username must not contain staging/example/replace/changeme/test placeholder words in production; use a production username.');
      }
      const parsedPassword = decodeUrlPart(parsedDatabaseUrl.password);
      if (parsedPassword) {
        if (containsPlaceholder(parsedPassword)) {
          fail('DATABASE_URL', 'DATABASE_URL embedded password must not contain staging/example/replace/changeme/test placeholder words in production; use a unique random value.');
        }
        if (parsedPassword.length < 24) {
          fail('DATABASE_URL', 'DATABASE_URL embedded password must be at least 24 characters long in production when present.');
        }
      }
    }
  }

  // Trusted proxy hops: explicitly set and valid in production.
  const hopsRaw = valueOf(source, 'CONFETTI_V2_TRUST_PROXY_HOPS');
  if (!hopsRaw) {
    fail('CONFETTI_V2_TRUST_PROXY_HOPS', `CONFETTI_V2_TRUST_PROXY_HOPS must be explicitly set in production (integer 0..${MAX_TRUSTED_PROXY_HOPS}); production needs TLS at ingress with the API reachable only from the ingress, and direct exposure requires 0 with no X-Forwarded-For trust.`);
  } else if (!/^-?\d+$/.test(hopsRaw)) {
    fail('CONFETTI_V2_TRUST_PROXY_HOPS', `CONFETTI_V2_TRUST_PROXY_HOPS must be an integer between 0 and ${MAX_TRUSTED_PROXY_HOPS} in production.`);
  } else {
    const hops = Number.parseInt(hopsRaw, 10);
    if (hops < 0 || hops > MAX_TRUSTED_PROXY_HOPS) {
      fail('CONFETTI_V2_TRUST_PROXY_HOPS', `CONFETTI_V2_TRUST_PROXY_HOPS must be an integer between 0 and ${MAX_TRUSTED_PROXY_HOPS} in production.`);
    } else if (hops === 0) {
      warnings.push('CONFETTI_V2_TRUST_PROXY_HOPS is set to 0: X-Forwarded-For is ignored, so all clients may share one rate-limit key, and direct exposure must be intended.');
    }
  }

  // Staging-only simulators/promotion/shadow flags must be off in
  // production. Each message names its own key and describes the
  // specific staging-only capability it controls.
  const stagingOnlyFlags = [
    ['CONFETTI_V2_SANDBOX_SIMULATOR', 'the sandbox simulator'],
    ['CONFETTI_V2_LAGO_PROMOTION', 'Lago promotion'],
    ['CONFETTI_V2_LAGO_SHADOW_PROCESSING', 'Lago shadow processing'],
    ['CONFETTI_V2_LAGO_SHADOW_WORKER', 'the Lago shadow-processing worker'],
    ['CONFETTI_V2_LAGO_SHADOW_CORRECTION', 'Lago shadow-payment method correction'],
  ];
  for (const [key, capability] of stagingOnlyFlags) {
    const state = flagState(source, key);
    if (state === 'on') {
      fail(key, `${key} must be false or unset in production; enabling ${capability} is a staging-only capability.`);
    } else if (state === 'unknown') {
      fail(key, `${key} must be false or unset in production; an unrecognized value is not accepted for ${capability}, a staging-only capability.`);
    }
  }

  // Real-payment bridge: production payment intake requires real
  // payments enabled and a configured Lago gateway (key present and
  // not a placeholder; URL, when set, must be https). Values are
  // never printed -- only key names and reasons.
  if (valueOf(source, 'CONFETTI_V2_REAL_PAYMENTS') !== 'true') {
    fail('CONFETTI_V2_REAL_PAYMENTS', 'CONFETTI_V2_REAL_PAYMENTS must be set to "true" in production; production payment intake runs through the real Lago bridge.');
  }
  const lagoApiKey = valueOf(source, 'LAGO_API_KEY');
  if (!lagoApiKey) {
    fail('LAGO_API_KEY', 'LAGO_API_KEY must be present in production for the real Lago bridge.');
  } else if (containsPlaceholder(lagoApiKey)) {
    fail('LAGO_API_KEY', 'LAGO_API_KEY must not be a placeholder value in production; use the real Lago API key from the secret store.');
  }
  const lagoUrl = valueOf(source, 'LAGO_URL');
  if (lagoUrl) {
    let lagoUrlOk = false;
    try {
      lagoUrlOk = new URL(lagoUrl).protocol === 'https:';
    } catch {
      lagoUrlOk = false;
    }
    if (!lagoUrlOk) {
      fail('LAGO_URL', 'LAGO_URL must be an https URL when set in production.');
    }
  }

  // Lago webhooks: when enabled, the public key must be plausible
  // base64-encoded PEM (starts with the base64 for "-----BEGIN").
  if (flagState(source, 'CONFETTI_V2_LAGO_WEBHOOKS') === 'on') {
    const publicKeyB64 = valueOf(source, 'CONFETTI_V2_LAGO_PUBLIC_KEY_B64').replace(/\s+/g, '');
    const plausibleBase64 = /^[A-Za-z0-9+/]+={0,2}$/.test(publicKeyB64);
    if (!publicKeyB64 || publicKeyB64.length < 20 || !publicKeyB64.startsWith('LS0t') || !plausibleBase64) {
      fail('CONFETTI_V2_LAGO_PUBLIC_KEY_B64', 'CONFETTI_V2_LAGO_PUBLIC_KEY_B64 must be a plausible base64-encoded PEM public key (base64 starting with LS0t for -----BEGIN) when CONFETTI_V2_LAGO_WEBHOOKS is enabled.');
    }
  }

  return {
    ok: failures.length === 0 && blockers.length === 0,
    failures,
    warnings,
    blockers,
  };
}

function printSection(title, lines) {
  console.log(`${title}:`);
  if (lines.length === 0) {
    console.log('- none');
    return;
  }
  for (const line of lines) console.log(`- ${line}`);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    // realpathSync resolves symlinks on both sides, so invoking this
    // script through a symlink still counts as the main module.
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

const isMain = isMainModule();

if (isMain) {
  const result = checkProductionConfig(process.env);
  console.log('Confetti v2 production configuration preflight');
  console.log('(key names and reasons only; no values are printed)');
  printSection('Failures', result.failures.map((failure) => `${failure.key}: ${failure.message}`));
  printSection('Warnings', result.warnings);
  printSection('Blockers', result.blockers);
  console.log(`Result: ${result.ok ? 'PASS' : 'FAIL'}`);
  process.exitCode = result.failures.length === 0 && result.blockers.length === 0 ? 0 : 1;
}
