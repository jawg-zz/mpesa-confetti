import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryPaymentRepository } from '../src/payments/memory.repository';
import { PostgresPaymentRepository } from '../src/payments/postgres.repository';
import type { CreatePaymentRequest } from '@confetti/contracts';

const request: CreatePaymentRequest = { method: 'mpesa', amountMinor: 500, phone: '254712345678' };

describe('payment lifecycle storage', () => {
  it('persists lifecycle in the repository and enforces terminal transitions', async () => {
    const repository = new MemoryPaymentRepository();
    const created = await repository.create(request);
    assert.equal(created.status, 'pending');
    assert.equal(created.isSimulated, true);
    assert.equal((await repository.get(created.id))?.id, created.id);
    assert.equal((await repository.transition(created.id, 'failed'))?.status, 'failed');
    assert.equal((await repository.transition(created.id, 'succeeded'))?.status, 'succeeded');
    assert.equal(await repository.transition(created.id, 'failed'), null, 'succeeded cannot regress');
    assert.equal((await repository.list()).length, 1);
  });

  it('uses parameterized PostgreSQL statements and stores pending before transitions', async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    const fakePool = { query: async (sql: string, values?: unknown[]) => {
      calls.push({ sql, values });
      if (sql.startsWith('INSERT')) return { rows: [{ id: values?.[0], status: 'pending', method: 'mpesa', amount_minor: '500', payer_label: null, is_simulated: true, created_at: new Date().toISOString() }] };
      if (sql.startsWith('SELECT')) return { rows: [{ id: values?.[0], status: 'pending', method: 'mpesa', amount_minor: '500', payer_label: null, is_simulated: true, created_at: new Date().toISOString() }] };
      return { rows: [{ id: values?.[0], status: 'succeeded', method: 'mpesa', amount_minor: '500', payer_label: null, is_simulated: true, created_at: new Date().toISOString() }] };
    } } as never;
    const repository = new PostgresPaymentRepository(fakePool);
    const created = await repository.create(request);
    assert.equal(created.status, 'pending');
    assert.equal((await repository.transition(created.id, 'succeeded'))?.status, 'succeeded');
    assert.match(calls[0].sql, /INSERT INTO confetti_v2\.payments/);
    assert.deepEqual(calls[0].values?.slice(1), ['pending', 'mpesa', 500, 'KES', null, true]);
    assert.ok(calls.every(call => !call.sql.includes(created.id)), 'identifiers are passed as SQL parameters');
    assert.match(calls.at(-1)?.sql ?? '', /WHERE id=\$1 AND status=\$3/);
  });

  it('inserts promoted payments as succeeded non-simulated rows and finds them by provider reference (memory)', async () => {
    const repository = new MemoryPaymentRepository();
    const promotedId = '22222222-2222-4222-8222-222222222222';
    const inserted = await repository.insertPromoted({
      id: promotedId, method: 'card', amountMinor: 12500, currency: 'KES', payerLabel: 'Alice Payer', providerReference: 'inv-promoted-1',
    });
    assert.equal(inserted.id, promotedId);
    assert.equal(inserted.status, 'succeeded');
    assert.equal(inserted.isSimulated, false);
    assert.equal(inserted.method, 'card');
    assert.equal(inserted.amountMinor, 12500);
    assert.equal(inserted.payerLabel, 'Alice Payer');
    assert.equal((await repository.findByProviderReference('inv-promoted-1'))?.id, promotedId);
    assert.equal(await repository.findByProviderReference('inv-missing'), null);

    const duplicate = await repository.insertPromoted({
      id: '33333333-3333-4333-8333-333333333333', method: 'mpesa', amountMinor: 999, currency: 'KES', payerLabel: 'Other', providerReference: 'inv-promoted-1',
    });
    assert.equal(duplicate.id, promotedId, 'a second promoted insert for the same provider reference returns the existing payment');
    assert.equal((await repository.list()).length, 1);
  });

  it('inserts promoted payments with ON CONFLICT DO NOTHING and fetches the existing row by provider reference (PostgreSQL)', async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    let storedRow: Record<string, unknown> | null = null;
    const fakePool = { query: async (sql: string, values?: unknown[]) => {
      calls.push({ sql, values });
      if (sql.includes('INSERT INTO confetti_v2.payments')) {
        if (storedRow) return { rows: [], rowCount: 0 };
        storedRow = {
          id: values?.[0], status: values?.[1], method: values?.[2], amount_minor: values?.[3], currency: values?.[4],
          payer_label: values?.[5], is_simulated: values?.[6], provider_reference: values?.[7], created_at: new Date().toISOString(),
        };
        return { rows: [storedRow], rowCount: 1 };
      }
      if (sql.includes('FROM confetti_v2.payments') && sql.includes('provider_reference=$1')) {
        return storedRow && values?.[0] === storedRow.provider_reference ? { rows: [storedRow], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    } } as never;
    const repository = new PostgresPaymentRepository(fakePool);
    const promotedId = '22222222-2222-4222-8222-222222222222';
    const inserted = await repository.insertPromoted({
      id: promotedId, method: 'mpesa', amountMinor: 3000, currency: 'KES', payerLabel: 'Smoke Payer', providerReference: 'inv-promoted-2',
    });
    assert.equal(inserted.id, promotedId);
    assert.equal(inserted.status, 'succeeded');
    assert.equal(inserted.isSimulated, false);
    const insert = calls[0];
    assert.match(insert.sql, /INSERT INTO confetti_v2\.payments/);
    assert.match(insert.sql, /ON CONFLICT \(provider_reference\) WHERE provider_reference IS NOT NULL DO NOTHING/);
    assert.deepEqual(insert.values, [promotedId, 'succeeded', 'mpesa', 3000, 'KES', 'Smoke Payer', false, 'inv-promoted-2']);
    assert.ok(!insert.sql.includes('inv-promoted-2') && !insert.sql.includes(promotedId), 'promoted insert values are parameterized, never interpolated');

    const duplicate = await repository.insertPromoted({
      id: '33333333-3333-4333-8333-333333333333', method: 'card', amountMinor: 999, currency: 'KES', payerLabel: 'Other', providerReference: 'inv-promoted-2',
    });
    assert.equal(duplicate.id, promotedId, 'on conflict the existing promoted payment is fetched and returned');
    const fetchCall = calls.at(-1);
    assert.match(fetchCall?.sql ?? '', /WHERE provider_reference=\$1/);
    assert.deepEqual(fetchCall?.values, ['inv-promoted-2']);

    assert.equal((await repository.findByProviderReference('inv-promoted-2'))?.id, promotedId);
    assert.equal(await repository.findByProviderReference('inv-missing'), null);
  });
});
