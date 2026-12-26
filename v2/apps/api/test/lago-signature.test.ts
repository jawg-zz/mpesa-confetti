import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { verifyLagoSignature } from '../src/webhooks/lago-signature';

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const other = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function sign(payload: unknown, key: string = privateKey, header: Record<string, unknown> = { alg: 'RS256', typ: 'JWT' }): string {
  const signingInput = `${base64UrlJson(header)}.${base64UrlJson(payload)}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput, 'utf8');
  signer.end();
  return `${signingInput}.${signer.sign(key).toString('base64url')}`;
}

const event = { lago_id: 'invoice-123', invoice: { number: 'INV-1', total_amount_cents: 500 } };

describe('Lago JWT signature verification', () => {
  it('returns the decoded event parsed from payload.data as a JSON string', () => {
    const token = sign({ data: JSON.stringify(event) });
    assert.deepEqual(verifyLagoSignature(token, publicKey), event);
  });

  it('also accepts a base64-encoded PEM public key (the env var form)', () => {
    const token = sign({ data: JSON.stringify(event) });
    const publicKeyB64 = Buffer.from(publicKey, 'utf8').toString('base64');
    assert.deepEqual(verifyLagoSignature(token, publicKeyB64), event);
  });

  it('rejects a tampered payload', () => {
    const token = sign({ data: JSON.stringify(event) });
    const [headerSegment, , signatureSegment] = token.split('.');
    const tampered = `${headerSegment}.${base64UrlJson({ data: JSON.stringify({ ...event, lago_id: 'forged' }) })}.${signatureSegment}`;
    assert.equal(verifyLagoSignature(tampered, publicKey), null);
  });

  it('rejects a signature made with a different key', () => {
    const token = sign({ data: JSON.stringify(event) }, other.privateKey);
    assert.equal(verifyLagoSignature(token, publicKey), null);
  });

  it('rejects wrong-alg headers even when the RSA signature is valid', () => {
    for (const alg of ['HS256', 'none', 'RS384']) {
      const token = sign({ data: JSON.stringify(event) }, privateKey, { alg, typ: 'JWT' });
      assert.equal(verifyLagoSignature(token, publicKey), null, `alg ${alg} must be rejected`);
    }
  });

  it('rejects missing and malformed signatures', () => {
    assert.equal(verifyLagoSignature('', publicKey), null);
    assert.equal(verifyLagoSignature(undefined, publicKey), null);
    assert.equal(verifyLagoSignature(null, publicKey), null);
    assert.equal(verifyLagoSignature('not-a-jwt', publicKey), null);
    assert.equal(verifyLagoSignature('only.two', publicKey), null);
    assert.equal(verifyLagoSignature('a.b.c.d', publicKey), null);
    assert.equal(verifyLagoSignature('!!!.@@@.###', publicKey), null);
    const token = sign({ data: JSON.stringify(event) });
    assert.equal(verifyLagoSignature(token, ''), null);
    assert.equal(verifyLagoSignature(token, undefined), null);
  });

  it('rejects payloads whose data is not parseable JSON', () => {
    assert.equal(verifyLagoSignature(sign({ data: 'not-json{' }), publicKey), null);
    assert.equal(verifyLagoSignature(sign({}), publicKey), null);
    assert.equal(verifyLagoSignature(sign({ data: '' }), publicKey), null);
  });

  it('accepts tokens without optional time claims (missing claims do not invalidate)', () => {
    assert.deepEqual(verifyLagoSignature(sign({ data: JSON.stringify(event) }), publicKey), event);
  });

  it('rejects an expired token when exp is present and in the past', () => {
    const now = Math.floor(Date.now() / 1000);
    assert.equal(verifyLagoSignature(sign({ data: JSON.stringify(event), exp: now - 3600 }), publicKey), null);
    assert.equal(verifyLagoSignature(sign({ data: JSON.stringify(event), exp: now - 10 }), publicKey), null);
  });

  it('accepts a token whose exp is in the future', () => {
    const now = Math.floor(Date.now() / 1000);
    assert.deepEqual(verifyLagoSignature(sign({ data: JSON.stringify(event), exp: now + 3600 }), publicKey), event);
  });

  it('rejects nbf in the future beyond the 60s skew and accepts it within the skew', () => {
    const now = Math.floor(Date.now() / 1000);
    assert.equal(verifyLagoSignature(sign({ data: JSON.stringify(event), nbf: now + 3600 }), publicKey), null);
    assert.deepEqual(verifyLagoSignature(sign({ data: JSON.stringify(event), nbf: now + 30 }), publicKey), event);
    assert.deepEqual(verifyLagoSignature(sign({ data: JSON.stringify(event), nbf: now - 3600 }), publicKey), event);
  });

  it('rejects iat in the future beyond the 60s skew and accepts it within the skew', () => {
    const now = Math.floor(Date.now() / 1000);
    assert.equal(verifyLagoSignature(sign({ data: JSON.stringify(event), iat: now + 3600 }), publicKey), null);
    assert.deepEqual(verifyLagoSignature(sign({ data: JSON.stringify(event), iat: now + 30 }), publicKey), event);
    assert.deepEqual(verifyLagoSignature(sign({ data: JSON.stringify(event), iat: now - 3600 }), publicKey), event);
  });

  it('rejects a present-but-malformed JWT time claim', () => {
    assert.equal(verifyLagoSignature(sign({ data: JSON.stringify(event), exp: 'soon' }), publicKey), null);
    assert.equal(verifyLagoSignature(sign({ data: JSON.stringify(event), nbf: 'soon' }), publicKey), null);
    assert.equal(verifyLagoSignature(sign({ data: JSON.stringify(event), iat: 'soon' }), publicKey), null);
  });

  it('accepts a token with valid exp, nbf, and iat together', () => {
    const now = Math.floor(Date.now() / 1000);
    const token = sign({ data: JSON.stringify(event), exp: now + 3600, nbf: now - 60, iat: now - 60 });
    assert.deepEqual(verifyLagoSignature(token, publicKey), event);
  });
});
