import { HttpException, Inject, Injectable, UnauthorizedException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { AccessAttemptLimiter, MemorySharedAccessLimiter, SHARED_ACCESS_LIMITER, accessClientKey, type SharedAccessLimiter } from './access-attempt-limiter';
import { DEFAULT_TRUSTED_PROXY_HOPS, TRUSTED_PROXY_HOPS_TOKEN } from './trusted-proxy';
import { createHash, timingSafeEqual } from 'node:crypto';

/** Structural request/response shapes — avoids a dependency on @types/express. */
export interface ReadAccessRequestLike {
  headers?: Record<string, string | string[] | undefined>;
  cookies?: Record<string, unknown>;
  ip?: string;
  socket?: { remoteAddress?: string } | null;
  connection?: { remoteAddress?: string } | null;
}

/** Structural response shape for setting Retry-After on a denied attempt. */
export interface ReadAccessResponseLike {
  setHeader?: (name: string, value: string) => void;
  set?: (name: string, value: string) => unknown;
  header?: (name: string, value: string) => unknown;
}

export interface AccessResponseLike {
  setHeader(name: string, value: string): void;
}

export const READ_ACCESS_COOKIE = 'confetti_read';

/** The configured shared read token, or undefined when unset/empty (open access). */
export function getReadToken(value: string | undefined = process.env.CONFETTI_V2_READ_TOKEN): string | undefined {
  if (!value || !value.trim()) return undefined;
  return value.trim();
}

export const MIN_READ_TOKEN_LENGTH = 24;

/**
 * Startup validation for the optional shared read token.
 * Unset/empty (after trimming) remains allowed and means open access.
 * A set token must be at least 24 characters after trimming and must
 * differ from the admin token; otherwise this throws so startup fails
 * closed instead of silently exposing the gate with a weak token.
 */
export function validateReadTokenConfig(
  readToken: string | undefined = process.env.CONFETTI_V2_READ_TOKEN,
  adminToken: string | undefined = process.env.CONFETTI_V2_ADMIN_TOKEN,
): void {
  const trimmed = readToken?.trim() ?? '';
  if (!trimmed) return;
  if (trimmed.length < MIN_READ_TOKEN_LENGTH) {
    throw new Error(`CONFETTI_V2_READ_TOKEN must be at least ${MIN_READ_TOKEN_LENGTH} characters after trimming when set.`);
  }
  const admin = adminToken?.trim() ?? '';
  if (admin && trimmed === admin) {
    throw new Error('CONFETTI_V2_READ_TOKEN must differ from CONFETTI_V2_ADMIN_TOKEN; use independent random values for each.');
  }
}

/** Alias emphasizing that invalid configuration must abort startup. */
export function assertValidReadTokenConfig(
  readToken: string | undefined = process.env.CONFETTI_V2_READ_TOKEN,
  adminToken: string | undefined = process.env.CONFETTI_V2_ADMIN_TOKEN,
): void {
  validateReadTokenConfig(readToken, adminToken);
}

/** Timing-safe exact match (hashing first keeps lengths equal for timingSafeEqual). */
export function matchesReadToken(candidate: string | undefined | null, expected: string): boolean {
  if (!candidate) return false;
  const actual = createHash('sha256').update(candidate).digest();
  const wanted = createHash('sha256').update(expected).digest();
  return timingSafeEqual(actual, wanted);
}

function decodeCookieValue(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function cookieCandidates(request: ReadAccessRequestLike): string[] {
  const candidates: string[] = [];
  const parsed = request.cookies?.[READ_ACCESS_COOKIE];
  if (typeof parsed === 'string' && parsed) candidates.push(decodeCookieValue(parsed));
  const header = request.headers?.cookie;
  const raw = Array.isArray(header) ? header.join('; ') : header;
  if (raw) {
    for (const part of raw.split(';')) {
      const trimmed = part.trim();
      if (trimmed.startsWith(`${READ_ACCESS_COOKIE}=`)) {
        const value = trimmed.slice(READ_ACCESS_COOKIE.length + 1).trim();
        if (value) candidates.push(decodeCookieValue(value));
      }
    }
  }
  return candidates;
}

/** Every read-token candidate presented by bearer, header, or cookie. */
export function readTokenCandidates(request: ReadAccessRequestLike): string[] {
  const candidates: string[] = [];
  const authorization = request.headers?.authorization;
  const authHeader = Array.isArray(authorization) ? authorization[0] : authorization;
  const bearer = authHeader ? /^Bearer\s+(.+)$/i.exec(authHeader) : null;
  if (bearer?.[1]) candidates.push(bearer[1].trim());
  const header = request.headers?.['x-read-token'];
  const headerValue = Array.isArray(header) ? header[0] : header;
  if (headerValue) candidates.push(headerValue);
  candidates.push(...cookieCandidates(request));
  return candidates;
}

export function hasValidReadAccess(request: ReadAccessRequestLike, expected: string | undefined = getReadToken()): boolean {
  if (!expected) return true;
  return readTokenCandidates(request).some(candidate => matchesReadToken(candidate, expected));
}

function secureSuffix(): string {
  return process.env.NODE_ENV === 'development' ? '' : '; Secure';
}

export function buildReadAccessCookie(token: string): string {
  return `${READ_ACCESS_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${secureSuffix()}`;
}

export function buildClearedReadAccessCookie(): string {
  return `${READ_ACCESS_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secureSuffix()}`;
}

function setRetryAfter(response: ReadAccessResponseLike | undefined | null, retryAfterSeconds: number): void {
  if (!response) return;
  const value = String(retryAfterSeconds);
  if (typeof response.setHeader === 'function') response.setHeader('Retry-After', value);
  else if (typeof response.set === 'function') response.set('Retry-After', value);
  else if (typeof response.header === 'function') response.header('Retry-After', value);
}

@Injectable()
export class ReadAccessGuard implements CanActivate {
  constructor(
    @Inject(SHARED_ACCESS_LIMITER)
    private readonly accessAttemptLimiter: SharedAccessLimiter | AccessAttemptLimiter = new MemorySharedAccessLimiter(),
    @Inject(TRUSTED_PROXY_HOPS_TOKEN)
    private readonly trustedProxyHops: number = DEFAULT_TRUSTED_PROXY_HOPS,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const expected = getReadToken();
    if (!expected) return true;
    const request = context.switchToHttp().getRequest<ReadAccessRequestLike>();
    // Valid credentials are checked before consuming any limiter slot,
    // so a valid token is never blocked by prior failed attempts (and
    // never consumes one).
    if (hasValidReadAccess(request, expected)) return true;
    const attempt = await this.accessAttemptLimiter.tryAcquire(`read:${accessClientKey(request, this.trustedProxyHops)}`);
    if (!attempt.allowed) {
      const http = context.switchToHttp();
      const response = typeof http.getResponse === 'function' ? http.getResponse<ReadAccessResponseLike>() : undefined;
      setRetryAfter(response, attempt.retryAfterSeconds);
      throw new HttpException({ error: 'access-rate-limited', message: 'Too many access attempts. Try again later.' }, 429);
    }
    throw new UnauthorizedException({ error: 'read-access-required' });
  }
}
