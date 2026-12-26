/**
 * Explicit, configurable trust for `X-Forwarded-For` client keys.
 *
 * The staging Nginx appends exactly one hop (`$proxy_add_x_forwarded_for`),
 * so the default of 1 preserves the historical behaviour: the last
 * non-empty entry is the client key. Set
 * `CONFETTI_V2_TRUST_PROXY_HOPS` to 0 when the API is directly exposed
 * (no trusted proxy appends the header) so the header is ignored
 * completely, or to a higher value only when that many trusted hops
 * are known to append to the chain. In production the value must be
 * set explicitly so this trust decision is never accidental.
 */

export const DEFAULT_TRUSTED_PROXY_HOPS = 1;
export const MAX_TRUSTED_PROXY_HOPS = 5;

export const TRUSTED_PROXY_HOPS_ENV = 'CONFETTI_V2_TRUST_PROXY_HOPS';
/** Nest injection token carrying the resolved hops value (see module.ts). */
export const TRUSTED_PROXY_HOPS_TOKEN = 'TRUSTED_PROXY_HOPS';

export type TrustedProxyEnv = Readonly<Record<string, string | undefined>>;

function envValue(env: TrustedProxyEnv, key: string): string {
  const value: unknown = env[key];
  return value === undefined || value === null ? '' : String(value).trim();
}

function sourceOf(env: TrustedProxyEnv | null | undefined): TrustedProxyEnv {
  return env ?? process.env;
}

function hopsValue(env: TrustedProxyEnv): string {
  return envValue(env, TRUSTED_PROXY_HOPS_ENV);
}

/**
 * Validate `CONFETTI_V2_TRUST_PROXY_HOPS` in `env` (defaults to
 * `process.env`). Pure: it only reads the supplied env object.
 *
 * Throws an Error naming `CONFETTI_V2_TRUST_PROXY_HOPS` when the value
 * is present but is not an integer in 0..MAX_TRUSTED_PROXY_HOPS, or
 * when `NODE_ENV=production` and the value is unset/empty (production
 * must choose its trusted-hop count explicitly).
 */
export function validateTrustedProxyConfig(env: TrustedProxyEnv | null | undefined = process.env): void {
  const source = sourceOf(env);
  const raw = hopsValue(source);
  if (!raw) {
    if (envValue(source, 'NODE_ENV') === 'production') {
      throw new Error(
        `${TRUSTED_PROXY_HOPS_ENV} must be explicitly set in production (integer 0..${MAX_TRUSTED_PROXY_HOPS}); ` +
        'set it to the number of trusted proxy hops in front of the API (0 when directly exposed).',
      );
    }
    return;
  }
  if (!/^-?\d+$/.test(raw)) {
    throw new Error(
      `${TRUSTED_PROXY_HOPS_ENV} must be an integer between 0 and ${MAX_TRUSTED_PROXY_HOPS}; got a non-integer value.`,
    );
  }
  const hops = Number.parseInt(raw, 10);
  if (!Number.isInteger(hops) || hops < 0 || hops > MAX_TRUSTED_PROXY_HOPS) {
    throw new Error(
      `${TRUSTED_PROXY_HOPS_ENV} must be an integer between 0 and ${MAX_TRUSTED_PROXY_HOPS}.`,
    );
  }
}

/**
 * Resolve the trusted-proxy hop count from `env` (defaults to
 * `process.env`). Returns {@link DEFAULT_TRUSTED_PROXY_HOPS} when the
 * variable is unset/empty outside production; otherwise returns the
 * validated integer (throwing, via {@link validateTrustedProxyConfig},
 * on malformed values or an unset value in production).
 */
export function resolveTrustedProxyHops(env: TrustedProxyEnv | null | undefined = process.env): number {
  const source = sourceOf(env);
  validateTrustedProxyConfig(source);
  const raw = hopsValue(source);
  if (!raw) return DEFAULT_TRUSTED_PROXY_HOPS;
  return Number.parseInt(raw, 10);
}
