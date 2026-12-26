import { createHash, timingSafeEqual } from 'node:crypto';

export function hasValidBearer(authorization: string | undefined, expected: string | undefined): boolean {
  if (!expected || !authorization) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  if (!match) return false;
  // Hash both values so timingSafeEqual always sees equal-length buffers;
  // the comparison itself stays an exact, case-sensitive token match.
  const actual = createHash('sha256').update(match[1]).digest();
  const wanted = createHash('sha256').update(expected).digest();
  return timingSafeEqual(actual, wanted);
}
