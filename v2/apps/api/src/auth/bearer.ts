export function hasValidBearer(authorization: string | undefined, expected: string | undefined): boolean {
  if (!expected || !authorization) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  return Boolean(match && match[1] === expected);
}
