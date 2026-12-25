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
});
