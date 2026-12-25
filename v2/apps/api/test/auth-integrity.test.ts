import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { hasValidBearer } from '../src/auth/bearer';

describe('v2 bearer authorization', () => {
  it('requires a configured expected token and exact bearer value', () => {
    assert.equal(hasValidBearer(undefined, 'local'), false);
    assert.equal(hasValidBearer('Bearer wrong', 'local'), false);
    assert.equal(hasValidBearer('Bearer local', undefined), false);
    assert.equal(hasValidBearer('Bearer local', 'local'), true);
    assert.equal(hasValidBearer('bearer local', 'local'), true);
  });
});

describe('additive data integrity migration', () => {
  it('uses a separate schema and constrains status, method, amount and references', async () => {
    const sql = await readFile(new URL('../../../database/migrations/001_v2_foundation.sql', import.meta.url), 'utf8');
    assert.match(sql, /CREATE SCHEMA IF NOT EXISTS confetti_v2/);
    assert.match(sql, /status text NOT NULL CHECK/);
    assert.match(sql, /method text NOT NULL CHECK/);
    assert.match(sql, /amount_minor bigint NOT NULL CHECK/);
    assert.match(sql, /is_simulated boolean NOT NULL DEFAULT true/);
    assert.match(sql, /UNIQUE INDEX IF NOT EXISTS payments_provider_reference_unique/);
    assert.doesNotMatch(sql, /ALTER TABLE\s+(?!confetti_v2\.)/i);
  });
});
