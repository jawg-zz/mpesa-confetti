import { Injectable, UnauthorizedException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';

/** Structural request/response shapes — avoids a dependency on @types/express. */
export interface ReadAccessRequestLike {
  headers?: Record<string, string | string[] | undefined>;
  cookies?: Record<string, unknown>;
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

@Injectable()
export class ReadAccessGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const expected = getReadToken();
    if (!expected) return true;
    const request = context.switchToHttp().getRequest<ReadAccessRequestLike>();
    if (hasValidReadAccess(request, expected)) return true;
    throw new UnauthorizedException({ error: 'read-access-required' });
  }
}
