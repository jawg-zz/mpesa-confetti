import { validateReadTokenConfig } from '../auth/read-access.guard';
import { validateTrustedProxyConfig } from '../auth/trusted-proxy';

/**
 * Pure, testable runtime-mode configuration.
 *
 * Nothing in this module validates at import time: validation runs
 * only when bootstrap calls {@link validateRuntimeConfig} (see
 * main.ts), so tests importing modules that use these helpers are
 * unaffected by the host environment.
 */

export type RuntimeEnv = Readonly<Record<string, string | undefined>>;

/** Staging-only capabilities that must stay off in production. */
export const STAGING_ONLY_ENV_FLAGS = [
  'CONFETTI_V2_SANDBOX_SIMULATOR',
  'CONFETTI_V2_LAGO_PROMOTION',
  'CONFETTI_V2_LAGO_SHADOW_PROCESSING',
  'CONFETTI_V2_LAGO_SHADOW_WORKER',
  'CONFETTI_V2_LAGO_SHADOW_CORRECTION',
] as const;

function valueOf(env: RuntimeEnv, key: string): string {
  const value: unknown = env?.[key];
  return value === undefined || value === null ? '' : String(value).trim();
}

/** Real Lago payments are opt-in only: exactly "true" enables them. */
export function realPaymentsEnabled(env: RuntimeEnv | null | undefined = process.env): boolean {
  return (env ?? process.env).CONFETTI_V2_REAL_PAYMENTS === 'true';
}

/**
 * Lago webhook enablement: staging/development still requires the
 * explicit CONFETTI_V2_LAGO_WEBHOOKS=true flag, while production
 * allows the verified Lago webhook when real payments are enabled.
 * Shadow processing/promotion/correction and the sandbox simulator
 * remain refused in production regardless (see module.ts).
 */
export function lagoWebhooksEnabled(env: RuntimeEnv | null | undefined = process.env): boolean {
  const source = env ?? process.env;
  if (valueOf(source, 'NODE_ENV') === 'production') return realPaymentsEnabled(source);
  return source.CONFETTI_V2_LAGO_WEBHOOKS === 'true';
}

function isOffValue(raw: string): boolean {
  if (raw === '') return true;
  const normalized = raw.toLowerCase();
  return ['false', '0', 'no', 'off'].includes(normalized);
}

/** Plausible base64-encoded PEM public key (or a raw PEM block). */
export function isPlausibleLagoPublicKeyB64(value: string | undefined): boolean {
  const raw = (value ?? '').trim();
  if (!raw) return false;
  if (raw.includes('-----BEGIN')) return raw.length >= 20;
  const compact = raw.replace(/\s+/g, '');
  if (compact.length < 20) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return false;
  // Base64 of "-----BEGIN ..." starts with the literal prefix LS0t.
  if (compact.startsWith('LS0t')) return true;
  try {
    return Buffer.from(compact, 'base64').toString('utf8').includes('-----BEGIN');
  } catch {
    return false;
  }
}

function fail(variable: string, requirement: string): Error {
  return new Error(`${variable} ${requirement}`);
}

/**
 * Validate runtime configuration for the supplied env (defaults to
 * process.env). Always runs the existing read-token and trusted-proxy
 * validation. In production it additionally requires the real-payment
 * bridge to be fully configured and every staging-only simulator /
 * shadow / promotion flag to be off. Throws naming the first
 * offending variable. Bootstrap-only: never call at import time.
 */
export function validateRuntimeConfig(env: RuntimeEnv | null | undefined = process.env): void {
  const source: RuntimeEnv = env ?? process.env;
  // Existing validators (read token shape/reuse, trusted-proxy hops).
  validateReadTokenConfig(source.CONFETTI_V2_READ_TOKEN, source.CONFETTI_V2_ADMIN_TOKEN);
  validateTrustedProxyConfig(source);
  if (source.CONFETTI_V2_OPERATIONS_ENABLED === 'true' && !source.CONFETTI_V2_READ_TOKEN?.trim()) {
    throw fail('CONFETTI_V2_READ_TOKEN', 'is required to protect the legacy feed when operations is enabled.');
  }
  if (source.CONFETTI_V2_FULFILMENT_ENABLED === 'true' && (source.NODE_ENV !== 'production'
    || source.CONFETTI_V2_OPERATIONS_ENABLED !== 'true' || !realPaymentsEnabled(source))) {
    throw fail('CONFETTI_V2_FULFILMENT_ENABLED', 'requires production, protected operations and live payments.');
  }

  if (valueOf(source, 'NODE_ENV') !== 'production') return;

  if (!realPaymentsEnabled(source)) {
    throw fail('CONFETTI_V2_REAL_PAYMENTS', 'must be "true" in production; production payment intake runs through the real Lago bridge.');
  }

  const storage = valueOf(source, 'CONFETTI_V2_STORAGE').toLowerCase();
  if (storage === 'memory') {
    throw fail('CONFETTI_V2_STORAGE', 'must not be "memory" in production; use PostgreSQL ("postgres" or unset with DATABASE_URL).');
  }
  if (storage !== '' && storage !== 'postgres') {
    throw fail('CONFETTI_V2_STORAGE', 'must be "postgres" or unset in production (unset requires DATABASE_URL).');
  }

  const databaseUrl = valueOf(source, 'DATABASE_URL');
  if (!databaseUrl) {
    throw fail('DATABASE_URL', 'must be present in production.');
  }
  let parsedDatabaseUrl: URL;
  try {
    parsedDatabaseUrl = new URL(databaseUrl);
  } catch {
    throw fail('DATABASE_URL', 'must be a parseable postgres:// or postgresql:// URL in production.');
  }
  if (parsedDatabaseUrl.protocol !== 'postgres:' && parsedDatabaseUrl.protocol !== 'postgresql:') {
    throw fail('DATABASE_URL', 'must use the postgres:// or postgresql:// scheme in production.');
  }
  const lowerDatabaseUrl = databaseUrl.toLowerCase();
  if (lowerDatabaseUrl.includes('staging') || lowerDatabaseUrl.includes('localhost')) {
    throw fail('DATABASE_URL', 'must not mention staging or localhost in production.');
  }

  const adminToken = valueOf(source, 'CONFETTI_V2_ADMIN_TOKEN');
  if (!adminToken || adminToken.length < 32) {
    throw fail('CONFETTI_V2_ADMIN_TOKEN', 'must be present and at least 32 characters in production.');
  }

  const readToken = valueOf(source, 'CONFETTI_V2_READ_TOKEN');
  if (!readToken || readToken.length < 24) {
    throw fail('CONFETTI_V2_READ_TOKEN', 'must be present and at least 24 characters in production.');
  }
  if (readToken === adminToken) {
    throw fail('CONFETTI_V2_READ_TOKEN', 'must differ from CONFETTI_V2_ADMIN_TOKEN in production.');
  }

  // validateTrustedProxyConfig above already requires an explicitly
  // set, valid CONFETTI_V2_TRUST_PROXY_HOPS in production and names
  // that variable; nothing more is needed here.

  if (!valueOf(source, 'LAGO_API_KEY')) {
    throw fail('LAGO_API_KEY', 'must be present in production for the real Lago bridge.');
  }

  const lagoUrl = valueOf(source, 'LAGO_URL');
  if (lagoUrl) {
    let parsedLagoUrl: URL | null = null;
    try {
      parsedLagoUrl = new URL(lagoUrl);
    } catch {
      parsedLagoUrl = null;
    }
    if (!parsedLagoUrl || parsedLagoUrl.protocol !== 'https:') {
      throw fail('LAGO_URL', 'must be an https URL when set in production.');
    }
  }

  if (!isPlausibleLagoPublicKeyB64(source.CONFETTI_V2_LAGO_PUBLIC_KEY_B64)) {
    throw fail('CONFETTI_V2_LAGO_PUBLIC_KEY_B64', 'must be present and a plausible base64-encoded PEM public key in production.');
  }

  for (const flag of STAGING_ONLY_ENV_FLAGS) {
    const raw = valueOf(source, flag);
    if (!isOffValue(raw)) {
      throw fail(flag, 'must be false or unset in production; it is a staging-only capability.');
    }
  }
}

export const assertValidRuntimeConfig = validateRuntimeConfig;
