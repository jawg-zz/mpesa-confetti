import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { MemoryWebhookInboxRepository } from '../src/webhooks/memory.repository';
import { PostgresWebhookInboxRepository } from '../src/webhooks/postgres.repository';
import { deriveUniqueKey } from '../src/webhooks/repository';

const payload = { lago_id: 'evt-1', invoice: { number: 'INV-1' } };

describe('webhook inbox dedupe (memory)', () => {
  it('stores once per (provider, uniqueKey) and reports duplicates', async () => {
    const repository = new MemoryWebhookInboxRepository();
    assert.deepEqual(
      await repository.enqueue({ provider: 'lago', uniqueKey: 'key-1', webhookType: 'invoice.created', payload }),
      { duplicate: false },
    );
    assert.deepEqual(
      await repository.enqueue({ provider: 'lago', uniqueKey: 'key-1', webhookType: 'invoice.created', payload }),
      { duplicate: true },
    );
    // Same unique key under a different provider is not a duplicate.
    assert.deepEqual(
      await repository.enqueue({ provider: 'other', uniqueKey: 'key-1', webhookType: 'invoice.created', payload }),
      { duplicate: false },
    );
    assert.deepEqual(await repository.stats(), { total: 2, pending: 2 });
  });

  it('derives a sha256 unique key when none is supplied', async () => {
    const repository = new MemoryWebhookInboxRepository();
    const expected = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    assert.equal(deriveUniqueKey(payload), expected);
    assert.equal(deriveUniqueKey(JSON.stringify(payload)), expected);
    assert.deepEqual(await repository.enqueue({ provider: 'lago', webhookType: 'invoice.created', payload }), { duplicate: false });
    assert.deepEqual(await repository.enqueue({ provider: 'lago', webhookType: 'invoice.created', payload }), { duplicate: true });
    assert.deepEqual(await repository.stats(), { total: 1, pending: 1 });
  });
});

describe('webhook inbox (PostgreSQL parameterization)', () => {
  it('uses parameterized INSERT ... ON CONFLICT DO NOTHING and reports duplicates', async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    const seen = new Set<string>();
    const fakePool = {
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        if (sql.startsWith('INSERT')) {
          const mapKey = `${values?.[0]}:${values?.[1]}`;
          if (seen.has(mapKey)) return { rows: [], rowCount: 0 };
          seen.add(mapKey);
          return { rows: [{ id: 1 }], rowCount: 1 };
        }
        if (sql.startsWith('SELECT')) return { rows: [{ total: '1', pending: '1' }] };
        return { rows: [] };
      },
    } as never;
    const repository = new PostgresWebhookInboxRepository(fakePool);

    assert.deepEqual(
      await repository.enqueue({ provider: 'lago', uniqueKey: 'key-1', webhookType: 'invoice.created', payload }),
      { duplicate: false },
    );
    assert.deepEqual(
      await repository.enqueue({ provider: 'lago', uniqueKey: 'key-1', webhookType: 'invoice.created', payload }),
      { duplicate: true },
    );
    assert.deepEqual(await repository.stats(), { total: 1, pending: 1 });

    const insert = calls[0];
    assert.match(insert.sql, /INSERT INTO confetti_v2\.webhook_inbox \(provider,unique_key,webhook_type,payload\) VALUES \(\$1,\$2,\$3,\$4\)/);
    assert.match(insert.sql, /ON CONFLICT\(provider,unique_key\) DO NOTHING/);
    assert.deepEqual(insert.values, ['lago', 'key-1', 'invoice.created', JSON.stringify(payload)]);
    assert.ok(calls.every((call) => !call.sql.includes('key-1')), 'identifiers are passed as SQL parameters, never interpolated');

    const select = calls.at(-1);
    assert.match(select?.sql ?? '', /FROM confetti_v2\.webhook_inbox/);
    assert.match(select?.sql ?? '', /COUNT\(\*\)/);
    assert.match(select?.sql ?? '', /processed_at IS NULL/);
  });

  it('falls back to rows when a driver result has no rowCount', async () => {
    const fakePool = { query: async () => ({ rows: [] }) } as never;
    const repository = new PostgresWebhookInboxRepository(fakePool);
    assert.deepEqual(
      await repository.enqueue({ provider: 'lago', uniqueKey: 'key-9', webhookType: null, payload }),
      { duplicate: true },
    );
  });
});
