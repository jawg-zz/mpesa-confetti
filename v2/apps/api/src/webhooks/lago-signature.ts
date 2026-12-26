import { createPublicKey, createVerify, type KeyObject } from 'node:crypto';
import { canonicalJsonEqual, canonicalStringify, deriveUniqueKey } from './repository';

export const deriveLagoUniqueKey = deriveUniqueKey;
export { canonicalJsonEqual, canonicalStringify };

type PublicKeyInput = string | Buffer | KeyObject;

function isKeyObjectLike(value: unknown): value is KeyObject {
  return typeof value === 'object' && value !== null && !Buffer.isBuffer(value)
    && typeof (value as { export?: unknown }).export === 'function';
}

function normalizePublicKey(input: unknown): PublicKeyInput | null {
  if (!input) return null;
  if (Buffer.isBuffer(input)) {
    const text = input.toString('utf8');
    return text.includes('-----BEGIN') ? text : input;
  }
  if (isKeyObjectLike(input)) return input;
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (trimmed.includes('-----BEGIN')) return trimmed;
  try {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
    if (decoded.includes('-----BEGIN')) return decoded;
  } catch { /* fall through to DER attempt */ }
  try {
    return createPublicKey({ key: Buffer.from(trimmed, 'base64'), format: 'der', type: 'spki' });
  } catch {
    return trimmed;
  }
}

function isBase64UrlSegment(segment: string): boolean {
  return /^[A-Za-z0-9_-]+={0,2}$/.test(segment);
}

const JWT_TIME_CLAIM_SKEW_SECONDS = 60;

/**
 * Returns the numeric value of a present time claim, `undefined` when
 * the claim is absent, and `null` when it is present but not a finite
 * number (or numeric string).
 */
function numericTimeClaim(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function hasValidJwtTimeClaims(payload: Record<string, unknown>): boolean {
  const nowSeconds = Date.now() / 1000;
  const exp = numericTimeClaim(payload.exp);
  if (exp === null) return false;
  if (exp !== undefined && nowSeconds >= exp) return false;
  const nbf = numericTimeClaim(payload.nbf);
  if (nbf === null) return false;
  if (nbf !== undefined && nbf > nowSeconds + JWT_TIME_CLAIM_SKEW_SECONDS) return false;
  const iat = numericTimeClaim(payload.iat);
  if (iat === null) return false;
  if (iat !== undefined && iat > nowSeconds + JWT_TIME_CLAIM_SKEW_SECONDS) return false;
  return true;
}

function parseJwtHeader(segment: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Verifies a Lago JWT (RS256) signature.
 *
 * The signed content is `base64url(header) + "." + base64url(payload)`;
 * the signature is the third JWT segment. `publicKey` may be a PEM
 * string, a base64-encoded PEM string (the
 * CONFETTI_V2_LAGO_PUBLIC_KEY_B64 form), a Buffer, or a KeyObject.
 * On success the decoded event is returned: `payload.data` parsed as
 * a JSON string (or the data object itself when it is already an
 * object). Returns null for any missing, malformed, wrong-alg, or
 * tampered signature.
 *
 * Optional JWT time claims are checked only when present (after the
 * signature has verified, so the claims are trustworthy): an `exp`
 * in the past, an `nbf` more than 60s in the future, or an `iat`
 * more than 60s in the future returns null. Missing time claims do
 * not by themselves invalidate an otherwise valid token.
 */
export function verifyLagoSignature(signature: unknown, publicKey: unknown): Record<string, unknown> | null {
  if (typeof signature !== 'string') return null;
  const trimmed = signature.trim();
  if (!trimmed) return null;
  const parts = trimmed.split('.');
  if (parts.length !== 3) return null;
  const [headerSegment, payloadSegment, signatureSegment] = parts;
  if (!headerSegment || !payloadSegment || !signatureSegment) return null;
  if (!parts.every(isBase64UrlSegment)) return null;

  const header = parseJwtHeader(headerSegment);
  if (!header || header.alg !== 'RS256') return null;

  const normalizedPublicKey = normalizePublicKey(publicKey);
  if (!normalizedPublicKey) return null;

  let verified = false;
  try {
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${headerSegment}.${payloadSegment}`, 'utf8');
    verifier.end();
    verified = verifier.verify(normalizedPublicKey, Buffer.from(signatureSegment, 'base64url'));
  } catch {
    return null;
  }
  if (!verified) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(payloadSegment, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (!hasValidJwtTimeClaims(payload as Record<string, unknown>)) return null;

  const data = (payload as Record<string, unknown>).data;
  if (typeof data === 'string') {
    if (!data.trim()) return null;
    try {
      const parsed: unknown = JSON.parse(data);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    return data as Record<string, unknown>;
  }
  return null;
}
