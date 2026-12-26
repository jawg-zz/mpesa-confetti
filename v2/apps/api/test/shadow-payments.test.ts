import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MemoryShadowPaymentRepository } from '../src/payments/shadow.memory.repository';
import { PostgresShadowPaymentRepository } from '../src/payments/shadow.postgres.repository';
import { mapLagoEventToShadowPayment } from '../src/payments/shadow-mapper';
import { ShadowPaymentsService } from '../src/payments/shadow-payments.service';
import { MemoryWebhookInboxRepository } from '../src/webhooks/memory.repository';
import { PostgresWebhookInboxRepository } from '../src/webhooks/postgres.repository';

function succeededInvoice(overrides: Record<string, unknown> = {}) {
  return {
    lago_id: 'inv-1',
    payment_status: 'succeeded',
    total_amount_cents: 2500,
    currency: 'KES',
    customer: { name: 'Alice Payer' },
    ...overrides,
  };
}

function succeededEvent(overrides: Record<string, unknown> = {}) {
  return {
    webhook_type: 'invoice.payment_succeeded',
    organization_id: 'org-1',
    invoice: succeededInvoice(),
    ...overrides,
  };
}

describe('Lago shadow mapper', () => {
  it('maps a successful invoice event directly, with method null when not clearly present', () => {
    const result = mapLagoEventToShadowPayment(succeededEvent());
    assert.equal(result.kind, 'mapped');
    assert.equal(result.reason, null);
    assert.deepEqual(result.candidate, {
      provider: 'lago',
      providerReference: 'inv-1',
      status: 'succeeded',
      method: null,
      amountMinor: 2500,
      currency: 'KES',
      payerLabel: 'Alice Payer',
      organizationId: 'org-1',
      eventType: 'invoice.payment_succeeded',
      sourceWebhookId: null,
    });
  });

  it('extracts the invoice from payment.payable and accepts paid case-insensitively', () => {
    const result = mapLagoEventToShadowPayment({
      webhookType: 'payment.succeeded',
      payment: {
        payable: {
          lago_id: 'inv-payable-1',
          payment_status: 'PAID',
          total_amount_cents: 100,
          customer: { name: 'Payable Payer' },
        },
      },
    });
    assert.equal(result.kind, 'mapped');
    assert.equal(result.candidate?.providerReference, 'inv-payable-1');
    assert.equal(result.candidate?.amountMinor, 100);
    assert.equal(result.candidate?.currency, 'KES', 'absent currency defaults to KES');
    assert.equal(result.candidate?.payerLabel, 'Payable Payer');
    assert.equal(result.candidate?.eventType, 'payment.succeeded');
    assert.equal(result.candidate?.organizationId, null);
  });

  it('uses invoice.id when lago_id is absent and falls back to event customer name', () => {
    const result = mapLagoEventToShadowPayment({
      organization_id: 123,
      customer: { name: 'Event Customer' },
      invoice: { id: 'inv-fallback-id', payment_status: 'Succeeded', total_amount_cents: 100000000 },
    });
    assert.equal(result.kind, 'mapped');
    assert.equal(result.candidate?.providerReference, 'inv-fallback-id');
    assert.equal(result.candidate?.amountMinor, 100000000);
    assert.equal(result.candidate?.payerLabel, 'Event Customer');
    assert.equal(result.candidate?.organizationId, null, 'non-string organization_id maps to null');
  });

  it('keeps a clear string payment method and otherwise leaves method null', () => {
    const withMethod = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ payment_method: 'mpesa' }) }));
    assert.equal(withMethod.candidate?.method, 'mpesa');
    const numericMethod = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ payment_method: 42 }) }));
    assert.equal(numericMethod.candidate?.method, null, 'a non-string method is never guessed');
    const emptyPayer = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ customer: { name: '  ' } }) }));
    assert.equal(emptyPayer.candidate?.payerLabel, null, 'a blank payer name maps to null');
  });

  it('ignores pending and failed payment statuses', () => {
    for (const status of ['pending', 'failed']) {
      const result = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ payment_status: status }) }));
      assert.equal(result.kind, 'ignored', `${status} must be ignored`);
      assert.equal(result.candidate, null);
      assert.match(result.reason ?? '', /payment-not-succeeded/);
    }
    const missingStatus = mapLagoEventToShadowPayment({ invoice: succeededInvoice({ payment_status: undefined }) });
    assert.equal(missingStatus.kind, 'ignored');
    assert.match(missingStatus.reason ?? '', /payment-not-succeeded/);
  });

  it('ignores missing or non-object invoices and non-object events', () => {
    assert.equal(mapLagoEventToShadowPayment({ webhook_type: 'x' }).reason, 'missing-invoice');
    assert.equal(mapLagoEventToShadowPayment({ invoice: 'nope' }).reason, 'missing-invoice');
    assert.equal(mapLagoEventToShadowPayment(null).kind, 'ignored');
    assert.equal(mapLagoEventToShadowPayment('nope').kind, 'ignored');
    assert.equal(mapLagoEventToShadowPayment([1, 2]).kind, 'ignored');
  });

  it('ignores a missing provider reference', () => {
    const missing = mapLagoEventToShadowPayment(succeededEvent({ invoice: { payment_status: 'succeeded', total_amount_cents: 2500 } }));
    assert.equal(missing.kind, 'ignored');
    assert.match(missing.reason ?? '', /provider-reference/);
    const numeric = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ lago_id: 123, id: undefined }) }));
    assert.equal(numeric.kind, 'ignored');
    const empty = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ lago_id: '' }) }));
    assert.equal(empty.kind, 'ignored', 'an empty lago_id is not a provider reference');
  });

  it('ignores missing, non-integer, string, and out-of-range amounts', () => {
    for (const amount of [undefined, null, '2500', 2500.5, 99, 100000001, Number.NaN]) {
      const result = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ total_amount_cents: amount }) }));
      assert.equal(result.kind, 'ignored', `amount ${String(amount)} must be ignored`);
      assert.match(result.reason ?? '', /invalid-amount/);
    }
  });

  it('ignores unsupported currency but maps absent currency to KES', () => {
    const dollars = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ currency: 'USD' }) }));
    assert.equal(dollars.kind, 'ignored');
    assert.match(dollars.reason ?? '', /unsupported-currency/);
    const absent = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ currency: undefined }) }));
    assert.equal(absent.kind, 'mapped', 'absent currency is allowed');
    assert.equal(absent.candidate?.currency, 'KES');
  });
});

describe('shadow payments service (memory processor)', () => {
  it('processes a successful event into a shadow row and drains inbox pending', async () => {
    const inbox = new MemoryWebhookInboxRepository();
    const shadows = new MemoryShadowPaymentRepository();
    const service = new ShadowPaymentsService(inbox, shadows);
    await inbox.enqueue({ provider: 'lago', webhookType: 'invoice.payment_succeeded', payload: succeededEvent() });
    assert.deepEqual(await inbox.stats(), { total: 1, pending: 1 });

    assert.deepEqual(await service.processPending(), { claimed: 1, stored: 1, duplicates: 0, ignored: 0, errors: 0 });
    assert.deepEqual(await inbox.stats(), { total: 1, pending: 0 });
    assert.deepEqual(await shadows.stats(), { total: 1 });

    const rows = await shadows.list(20);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].provider, 'lago');
    assert.equal(rows[0].providerReference, 'inv-1');
    assert.equal(rows[0].status, 'succeeded');
    assert.equal(rows[0].method, null);
    assert.equal(rows[0].amountMinor, 2500);
    assert.equal(rows[0].currency, 'KES');
    assert.equal(rows[0].payerLabel, 'Alice Payer');
    assert.equal(rows[0].organizationId, 'org-1');
    assert.equal(rows[0].eventType, 'invoice.payment_succeeded');
    assert.equal(rows[0].sourceWebhookId, 1);
    assert.match(rows[0].id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.ok(!Number.isNaN(Date.parse(rows[0].createdAt)));
    assert.deepEqual(
      Object.keys(rows[0]).sort(),
      ['amountMinor', 'createdAt', 'currency', 'eventType', 'id', 'method', 'organizationId', 'payerLabel', 'provider', 'providerReference', 'sourceWebhookId', 'status'],
      'listed shadow rows expose allowlisted safe fields only',
    );
  });

  it('is idempotent: a second run claims nothing and stores no duplicate', async () => {
    const inbox = new MemoryWebhookInboxRepository();
    const shadows = new MemoryShadowPaymentRepository();
    const service = new ShadowPaymentsService(inbox, shadows);
    await inbox.enqueue({ provider: 'lago', payload: succeededEvent() });

    assert.deepEqual(await service.processPending(20), { claimed: 1, stored: 1, duplicates: 0, ignored: 0, errors: 0 });
    assert.deepEqual(await service.processPending(20), { claimed: 0, stored: 0, duplicates: 0, ignored: 0, errors: 0 });
    assert.deepEqual(await shadows.stats(), { total: 1 });
    assert.deepEqual(await inbox.stats(), { total: 1, pending: 0 });
  });

  it('counts a second inbox row for the same invoice as a duplicate, not a second shadow row', async () => {
    const inbox = new MemoryWebhookInboxRepository();
    const shadows = new MemoryShadowPaymentRepository();
    const service = new ShadowPaymentsService(inbox, shadows);
    await inbox.enqueue({ provider: 'lago', payload: succeededEvent() });
    // A distinct inbox payload (different invoice number) carrying the
    // same lago_id: deduped by the shadow UNIQUE(provider, reference).
    await inbox.enqueue({
      provider: 'lago',
      payload: succeededEvent({ invoice: succeededInvoice({ number: 'INV-OTHER' }) }),
    });
    assert.deepEqual(await inbox.stats(), { total: 2, pending: 2 });

    assert.deepEqual(await service.processPending(), { claimed: 2, stored: 1, duplicates: 1, ignored: 0, errors: 0 });
    assert.deepEqual(await shadows.stats(), { total: 1 });
    assert.deepEqual(await inbox.stats(), { total: 2, pending: 0 });
  });

  it('processes payment.payable events and produces no shadow output for ignored rows', async () => {
    const inbox = new MemoryWebhookInboxRepository();
    const shadows = new MemoryShadowPaymentRepository();
    const service = new ShadowPaymentsService(inbox, shadows);
    await inbox.enqueue({
      provider: 'lago',
      payload: { payment: { payable: { lago_id: 'inv-payable-9', payment_status: 'paid', total_amount_cents: 500 } } },
    });
    await inbox.enqueue({
      provider: 'lago',
      payload: succeededEvent({ invoice: succeededInvoice({ lago_id: 'inv-pending', payment_status: 'pending' }) }),
    });
    await inbox.enqueue({
      provider: 'lago',
      payload: succeededEvent({ invoice: succeededInvoice({ lago_id: 'inv-failed', payment_status: 'failed' }) }),
    });
    await inbox.enqueue({ provider: 'lago', payload: { unrelated: true } });

    assert.deepEqual(await service.processPending(), { claimed: 4, stored: 1, duplicates: 0, ignored: 3, errors: 0 });
    assert.deepEqual(await shadows.stats(), { total: 1 });
    const rows = await shadows.list(20);
    assert.deepEqual(rows.map((row) => row.providerReference), ['inv-payable-9'], 'ignored pending/failed/missing-invoice rows produce no shadow output');
    assert.deepEqual(await inbox.stats(), { total: 4, pending: 0 }, 'ignored rows are still marked processed');
  });

  it('ignores rows whose invoice is missing an id, amount, or a supported currency', async () => {
    const inbox = new MemoryWebhookInboxRepository();
    const shadows = new MemoryShadowPaymentRepository();
    const service = new ShadowPaymentsService(inbox, shadows);
    await inbox.enqueue({
      provider: 'lago',
      payload: succeededEvent({ invoice: { payment_status: 'succeeded', total_amount_cents: 2500 } }),
    });
    await inbox.enqueue({
      provider: 'lago',
      payload: succeededEvent({ invoice: { lago_id: 'inv-no-amount', payment_status: 'succeeded' } }),
    });
    await inbox.enqueue({
      provider: 'lago',
      payload: succeededEvent({ invoice: succeededInvoice({ lago_id: 'inv-usd', currency: 'USD' }) }),
    });

    assert.deepEqual(await service.processPending(), { claimed: 3, stored: 0, duplicates: 0, ignored: 3, errors: 0 });
    assert.deepEqual(await shadows.stats(), { total: 0 });
    assert.deepEqual(await shadows.list(20), []);
    assert.deepEqual(await inbox.stats(), { total: 3, pending: 0 });
  });

  it('never throws for an individual bad row: insert failures are counted and marked error', async () => {
    const inbox = new MemoryWebhookInboxRepository();
    const shadows = new MemoryShadowPaymentRepository();
    shadows.insert = async () => { throw new Error('shadow store unavailable'); };
    const service = new ShadowPaymentsService(inbox, shadows);
    await inbox.enqueue({ provider: 'lago', payload: succeededEvent() });
    await inbox.enqueue({
      provider: 'lago',
      payload: succeededEvent({ invoice: succeededInvoice({ lago_id: 'inv-2' }) }),
    });

    const result = await service.processPending();
    assert.deepEqual(result, { claimed: 2, stored: 0, duplicates: 0, ignored: 0, errors: 2 });
    assert.deepEqual(await inbox.stats(), { total: 2, pending: 0 }, 'error rows are marked processed with the error recorded');
  });

  it('honors the limit and leaves the rest pending for a later run', async () => {
    const inbox = new MemoryWebhookInboxRepository();
    const shadows = new MemoryShadowPaymentRepository();
    const service = new ShadowPaymentsService(inbox, shadows);
    for (const reference of ['inv-a', 'inv-b', 'inv-c']) {
      await inbox.enqueue({
        provider: 'lago',
        payload: succeededEvent({ invoice: succeededInvoice({ lago_id: reference }) }),
      });
    }
    assert.deepEqual(await service.processPending(2), { claimed: 2, stored: 2, duplicates: 0, ignored: 0, errors: 0 });
    assert.deepEqual(await inbox.stats(), { total: 3, pending: 1 });
    assert.deepEqual(await service.processPending(2), { claimed: 1, stored: 1, duplicates: 0, ignored: 0, errors: 0 });
    assert.deepEqual(await inbox.stats(), { total: 3, pending: 0 });
    assert.deepEqual(await shadows.stats(), { total: 3 });
  });
});

describe('shadow repositories and inbox claiming (PostgreSQL parameterization)', () => {
  const candidate = {
    provider: 'lago',
    providerReference: 'inv-1',
    status: 'succeeded' as const,
    method: null,
    amountMinor: 2500,
    currency: 'KES' as const,
    payerLabel: 'Alice Payer',
    organizationId: 'org-1',
    eventType: 'invoice.payment_succeeded',
    sourceWebhookId: 7,
  };

  it('inserts shadow rows with ON CONFLICT DO NOTHING and allowlisted list fields', async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    const fakePool = {
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        if (sql.includes('INSERT INTO confetti_v2.shadow_payments')) return { rows: [{ id: values?.[0] }], rowCount: 1 };
        if (sql.includes('COUNT(*)')) return { rows: [{ total: 1 }], rowCount: 1 };
        if (sql.includes('FROM confetti_v2.shadow_payments')) {
          return {
            rows: [{
              id: '11111111-1111-4111-8111-111111111111', provider: 'lago', provider_reference: 'inv-1',
              status: 'succeeded', method: null, amount_minor: '2500', currency: 'KES',
              payer_label: 'Alice Payer', organization_id: 'org-1', event_type: 'invoice.payment_succeeded',
              source_webhook_id: '7', created_at: new Date().toISOString(), payload: 'must-not-leak',
            }],
            rowCount: 1,
          };
        }
        return { rows: [] };
      },
    } as never;
    const repository = new PostgresShadowPaymentRepository(fakePool);

    const inserted = await repository.insert(candidate);
    assert.equal(inserted.duplicate, false);
    assert.equal(inserted.inserted, true);
    assert.ok(inserted.id);
    const insert = calls[0];
    assert.match(insert.sql, /INSERT INTO confetti_v2\.shadow_payments/);
    assert.match(insert.sql, /ON CONFLICT \(provider, provider_reference\) DO NOTHING/);
    assert.match(insert.sql, /RETURNING id/);
    assert.deepEqual(insert.values?.slice(1), ['lago', 'inv-1', 'succeeded', null, 2500, 'KES', 'Alice Payer', 'org-1', 'invoice.payment_succeeded', 7]);
    assert.ok(calls.every((call) => !call.sql.includes('inv-1')), 'values are parameterized, never interpolated');

    assert.deepEqual(await repository.stats(), { total: 1 });
    const rows = await repository.list(20);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].providerReference, 'inv-1');
    assert.equal(rows[0].amountMinor, 2500);
    assert.equal(rows[0].sourceWebhookId, 7);
    assert.ok(!('payload' in rows[0]), 'list exposes allowlisted fields only');
    assert.match(calls.at(-1)?.sql ?? '', /ORDER BY created_at DESC/);
    assert.deepEqual(calls.at(-1)?.values, [20]);
  });

  it('reports a duplicate when the shadow insert returns no row', async () => {
    const fakePool = { query: async () => ({ rows: [], rowCount: 0 }) } as never;
    const repository = new PostgresShadowPaymentRepository(fakePool);
    assert.deepEqual(await repository.insert(candidate), { id: null, duplicate: true, inserted: false });
  });

  it('claims pending inbox rows with SKIP LOCKED, stale-lock recovery, and attempts increment', async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    const fakePool = {
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        if (sql.includes('FOR UPDATE SKIP LOCKED')) {
          return { rows: [{ id: 3, webhook_type: 'invoice.payment_succeeded', payload: { invoice: {} } }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
    } as never;
    const repository = new PostgresWebhookInboxRepository(fakePool);

    const claimed = await repository.claimPending(5);
    assert.deepEqual(claimed, [{ id: 3, webhookType: 'invoice.payment_succeeded', payload: { invoice: {} } }]);
    const claim = calls[0];
    assert.match(claim.sql, /FOR UPDATE SKIP LOCKED/);
    assert.match(claim.sql, /processed_at IS NULL/);
    assert.match(claim.sql, /locked_at < now\(\) - interval '1 minute'/);
    assert.match(claim.sql, /attempts = attempts \+ 1/);
    assert.match(claim.sql, /locked_at = now\(\)/);
    assert.deepEqual(claim.values, [5]);

    await repository.markProcessed(3, 'mapped', null);
    const mark = calls.at(-1);
    assert.match(mark.sql, /UPDATE confetti_v2\.webhook_inbox/);
    assert.match(mark.sql, /processed_at = now\(\)/);
    assert.match(mark.sql, /processing_result = \$2/);
    assert.match(mark.sql, /last_error = \$3/);
    assert.deepEqual(mark.values, [3, 'mapped', null]);
  });

  it('memory inbox claim locks rows until marked processed', async () => {
    const inbox = new MemoryWebhookInboxRepository();
    await inbox.enqueue({ provider: 'lago', webhookType: 'invoice.created', payload: { a: 1 } });
    const first = await inbox.claimPending(20);
    assert.deepEqual(first, [{ id: 1, webhookType: 'invoice.created', payload: { a: 1 } }]);
    assert.deepEqual(await inbox.claimPending(20), [], 'a freshly locked row is not reclaimed');
    assert.deepEqual(await inbox.stats(), { total: 1, pending: 1 });
    await inbox.markProcessed(1, 'ignored', 'some-reason');
    assert.deepEqual(await inbox.stats(), { total: 1, pending: 0 });
    assert.deepEqual(await inbox.claimPending(20), [], 'a processed row is never claimed again');
  });
});

describe('shadow payments migration 003', () => {
  it('creates the separate shadow table and the inbox processing columns, additively', async () => {
    const sql = await readFile(new URL('../../../database/migrations/003_shadow_payments.sql', import.meta.url), 'utf8');
    assert.match(sql, /CREATE TABLE IF NOT EXISTS confetti_v2\.shadow_payments/);
    assert.match(sql, /provider_reference text NOT NULL/);
    assert.match(sql, /status text NOT NULL CHECK \(status IN \('succeeded'\)\)/);
    assert.match(sql, /amount_minor bigint NOT NULL CHECK \(amount_minor BETWEEN 100 AND 100000000\)/);
    assert.match(sql, /currency char\(3\) NOT NULL DEFAULT 'KES' CHECK \(currency = 'KES'\)/);
    assert.match(sql, /source_webhook_id bigint REFERENCES confetti_v2\.webhook_inbox\(id\) ON DELETE SET NULL/);
    assert.match(sql, /UNIQUE\(provider, provider_reference\)/);
    assert.match(sql, /CREATE INDEX IF NOT EXISTS shadow_payments_created_at_idx/);
    assert.match(sql, /ALTER TABLE confetti_v2\.webhook_inbox ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0/);
    assert.match(sql, /ALTER TABLE confetti_v2\.webhook_inbox ADD COLUMN IF NOT EXISTS last_error text/);
    assert.match(sql, /ALTER TABLE confetti_v2\.webhook_inbox ADD COLUMN IF NOT EXISTS processing_result text/);
  });
});
