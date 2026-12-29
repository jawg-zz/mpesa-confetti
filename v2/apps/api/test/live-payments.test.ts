import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { MemoryPaymentRepository } from '../src/payments/memory.repository';
import { PostgresPaymentRepository } from '../src/payments/postgres.repository';
import { MemoryWebhookInboxRepository } from '../src/webhooks/memory.repository';
import { LivePaymentProcessor } from '../src/payments/live-payment.processor';
import {
  LivePaymentWorker,
  LiveReconcileWorker,
  isLivePaymentWorkerEnabled,
  resolveLivePollMs,
  resolveLiveReconcileMs,
} from '../src/payments/live-payment.worker';
import type { PaymentEvents } from '../src/payments/events';

const isoDaysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

function capturingEvents() {
  const published: Array<{ id: string; status: string }> = [];
  const events = {
    publish: (payment: { id: string; status: string }) => { published.push({ id: payment.id, status: payment.status }); },
  } as unknown as PaymentEvents;
  return { events, published };
}

function succeededEvent(overrides: Record<string, unknown> = {}, invoiceOverrides: Record<string, unknown> = {}) {
  return {
    webhook_type: 'invoice.payment_succeeded',
    organization_id: 'org-1',
    invoice: {
      lago_id: 'inv-live-1',
      payment_status: 'succeeded',
      total_amount_cents: 5000,
      currency: 'KES',
      payment_method: 'mpesa',
      customer: { name: 'Alice Payer' },
      ...invoiceOverrides,
    },
    ...overrides,
  };
}

function recordingInbox() {
  const inbox = new MemoryWebhookInboxRepository();
  const results: string[] = [];
  const original = inbox.markProcessed.bind(inbox);
  inbox.markProcessed = async (id: number | string, result: string, error?: string | null) => {
    results.push(result);
    return original(id, result, error);
  };
  return { inbox, results };
}

describe('live payment repository upserts (memory)', () => {
  it('creates live pending rows and converges them idempotently by provider reference', async () => {
    const repository = new MemoryPaymentRepository();
    const pending = await repository.createLivePending({ providerReference: 'inv-1', method: 'mpesa', amountMinor: 25000, payerLabel: '+254 7••• •••678' });
    assert.equal(pending.status, 'pending');
    assert.equal(pending.isSimulated, false);
    const duplicatePending = await repository.createLivePending({ providerReference: 'inv-1', method: 'card', amountMinor: 999, payerLabel: 'Other' });
    assert.equal(duplicatePending.id, pending.id);
    assert.equal((await repository.list()).length, 1);

    const failed = await repository.upsertLivePayment({ providerReference: 'inv-1', method: 'mpesa', amountMinor: 25000, status: 'failed', payerLabel: null });
    assert.equal(failed.created, false);
    assert.equal(failed.changed, true);
    assert.equal(failed.payment.id, pending.id);
    assert.equal(failed.payment.status, 'failed');

    const failedAgain = await repository.upsertLivePayment({ providerReference: 'inv-1', method: 'mpesa', amountMinor: 25000, status: 'failed', payerLabel: null });
    assert.equal(failedAgain.changed, false);

    const succeeded = await repository.upsertLivePayment({ providerReference: 'inv-1', method: 'mpesa', amountMinor: 25000, status: 'succeeded', payerLabel: null });
    assert.equal(succeeded.changed, true, 'failed may be corrected to succeeded');
    assert.equal(succeeded.payment.status, 'succeeded');

    const regressed = await repository.upsertLivePayment({ providerReference: 'inv-1', method: 'mpesa', amountMinor: 25000, status: 'failed', payerLabel: null });
    assert.equal(regressed.changed, false, 'succeeded never regresses');
    assert.equal(regressed.payment.status, 'succeeded');
    assert.equal((await repository.list()).length, 1);
  });

  it('inserts absent succeeded/failed upserts as new non-simulated rows', async () => {
    const repository = new MemoryPaymentRepository();
    const succeeded = await repository.upsertLivePayment({ providerReference: 'inv-new', method: 'card', amountMinor: 12500, status: 'succeeded', payerLabel: 'Bob' });
    assert.equal(succeeded.created, true);
    assert.equal(succeeded.changed, true);
    assert.equal(succeeded.payment.isSimulated, false);
    const failed = await repository.upsertLivePayment({ providerReference: 'inv-failed', method: 'mpesa', amountMinor: 1000, status: 'failed', payerLabel: null });
    assert.equal(failed.created, true);
    assert.equal(failed.payment.status, 'failed');
    assert.equal((await repository.list()).length, 2);
  });

  it('uses provided createdAt on insert and takes the earliest on conflict', async () => {
    const repository = new MemoryPaymentRepository();
    const earlier = isoDaysAgo(11);
    const later = isoDaysAgo(2);
    const inserted = await repository.upsertLivePayment({ providerReference: 'inv-date', method: 'mpesa', amountMinor: 5000, status: 'succeeded', payerLabel: null, createdAt: later });
    assert.equal(inserted.created, true);
    assert.equal(inserted.payment.createdAt, later);

    // Same status, earlier provided date: date-only correction counts as changed.
    const corrected = await repository.upsertLivePayment({ providerReference: 'inv-date', method: 'mpesa', amountMinor: 5000, status: 'succeeded', payerLabel: null, createdAt: earlier });
    assert.equal(corrected.created, false);
    assert.equal(corrected.changed, true);
    assert.equal(corrected.payment.createdAt, earlier);

    // A later provided date never moves created_at forward.
    const laterAgain = await repository.upsertLivePayment({ providerReference: 'inv-date', method: 'mpesa', amountMinor: 5000, status: 'succeeded', payerLabel: null, createdAt: later });
    assert.equal(laterAgain.changed, false);
    assert.equal(laterAgain.payment.createdAt, earlier);

    // Omitted createdAt keeps existing behavior (no date change).
    const omitted = await repository.upsertLivePayment({ providerReference: 'inv-date', method: 'mpesa', amountMinor: 5000, status: 'succeeded', payerLabel: null });
    assert.equal(omitted.changed, false);
    assert.equal(omitted.payment.createdAt, earlier);
  });

  it('never moves a legitimately earlier pending row forward, but applies an earlier provider date', async () => {
    const repository = new MemoryPaymentRepository();
    const pending = await repository.createLivePending({ providerReference: 'inv-pending-date', method: 'card', amountMinor: 5000, payerLabel: null });
    // Invoice created (provider time) before the pending row was initiated in this process: earlier-of applies it.
    const earlier = isoDaysAgo(9);
    const transitioned = await repository.upsertLivePayment({ providerReference: 'inv-pending-date', method: 'card', amountMinor: 5000, status: 'succeeded', payerLabel: null, createdAt: earlier });
    assert.equal(transitioned.changed, true);
    assert.equal(transitioned.payment.status, 'succeeded');
    assert.equal(transitioned.payment.createdAt, earlier);
    assert.ok(Date.parse(earlier) < Date.parse(pending.createdAt));
    // A later provider date never moves created_at forward again.
    const later = isoDaysAgo(2);
    const laterAgain = await repository.upsertLivePayment({ providerReference: 'inv-pending-date', method: 'card', amountMinor: 5000, status: 'succeeded', payerLabel: null, createdAt: later });
    assert.equal(laterAgain.changed, false);
    assert.equal(laterAgain.payment.createdAt, earlier, 'later provider date does not move the row forward');
  });

  it('ignores invalid/future/absurd createdAt values and falls back to now on insert', async () => {
    const repository = new MemoryPaymentRepository();
    for (const [ref, bad] of [['inv-bad-date', 'not-a-date'], ['inv-future-date', new Date(Date.now() + 86_400_000).toISOString()], ['inv-absurd-date', '1970-01-01T00:00:00.000Z']] as const) {
      const before = Date.now();
      const inserted = await repository.upsertLivePayment({ providerReference: ref, method: 'mpesa', amountMinor: 1000, status: 'succeeded', payerLabel: null, createdAt: bad });
      const ms = Date.parse(inserted.payment.createdAt);
      assert.ok(ms >= before && ms <= Date.now(), `${ref}: invalid createdAt falls back to now, got ${inserted.payment.createdAt}`);
    }
  });
});

describe('live payment repository upserts (PostgreSQL parameterization)', () => {
  it('uses ON CONFLICT inserts and guarded status updates with bound parameters only', async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    let stored: Record<string, unknown> | null = null;
    const fakePool = {
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        if (sql.includes('INSERT INTO confetti_v2.payments')) {
          if (stored) return { rows: [], rowCount: 0 };
          stored = {
            id: values?.[0], status: values?.[1], method: values?.[2], amount_minor: values?.[3],
            payer_label: values?.[5], is_simulated: values?.[6], provider_reference: values?.[7],
            created_at: typeof values?.[8] === 'string' ? values[8] : new Date().toISOString(),
          };
          return { rows: [stored], rowCount: 1 };
        }
        if (sql.includes('FROM confetti_v2.payments') && sql.includes('provider_reference=$1')) {
          return stored && values?.[0] === stored.provider_reference ? { rows: [stored], rowCount: 1 } : { rows: [], rowCount: 0 };
        }
        if (sql.startsWith('UPDATE confetti_v2.payments')) {
          if (stored && stored.id === values?.[0] && stored.status === values?.[2]) {
            stored = { ...stored, status: values?.[1] };
            if (sql.includes('LEAST(created_at') && typeof values?.[3] === 'string') {
              stored = { ...stored, created_at: Date.parse(values[3]) < Date.parse(String(stored.created_at)) ? values[3] : stored.created_at };
            }
            return { rows: [stored], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      },
    } as never;
    const repository = new PostgresPaymentRepository(fakePool);

    const pending = await repository.createLivePending({ providerReference: 'inv-pg-1', method: 'mpesa', amountMinor: 25000, payerLabel: 'Payer' });
    assert.equal(pending.status, 'pending');
    assert.equal(pending.isSimulated, false);
    assert.match(calls[0].sql, /ON CONFLICT \(provider_reference\) WHERE provider_reference IS NOT NULL DO NOTHING/);
    assert.deepEqual(calls[0].values?.slice(1), ['pending', 'mpesa', 25000, 'KES', 'Payer', false, 'inv-pg-1']);

    const duplicatePending = await repository.createLivePending({ providerReference: 'inv-pg-1', method: 'mpesa', amountMinor: 25000, payerLabel: 'Payer' });
    assert.equal(duplicatePending.id, pending.id);

    const succeeded = await repository.upsertLivePayment({ providerReference: 'inv-pg-1', method: 'mpesa', amountMinor: 25000, status: 'succeeded', payerLabel: 'Payer' });
    assert.equal(succeeded.created, false);
    assert.equal(succeeded.changed, true);
    assert.equal(succeeded.payment.status, 'succeeded');
    assert.match(calls.at(-1)?.sql ?? '', /UPDATE confetti_v2\.payments SET status=\$2/);
    assert.deepEqual(calls.at(-1)?.values, [pending.id, 'succeeded', 'pending']);

    const regressed = await repository.upsertLivePayment({ providerReference: 'inv-pg-1', method: 'mpesa', amountMinor: 25000, status: 'failed', payerLabel: 'Payer' });
    assert.equal(regressed.changed, false);
    assert.equal(regressed.payment.status, 'succeeded');

    assert.ok(calls.every((call) => !call.sql.includes('inv-pg-1') && !call.sql.includes(pending.id)), 'values are bound parameters, never interpolated');
  });

  it('binds provided createdAt on insert and applies the earlier-of rule on conflict', async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    let stored: Record<string, unknown> | null = null;
    const fakePool = {
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        if (sql.includes('INSERT INTO confetti_v2.payments')) {
          if (stored) return { rows: [], rowCount: 0 };
          stored = {
            id: values?.[0], status: values?.[1], method: values?.[2], amount_minor: values?.[3],
            payer_label: values?.[5], is_simulated: values?.[6], provider_reference: values?.[7],
            created_at: typeof values?.[8] === 'string' ? values[8] : new Date().toISOString(),
          };
          return { rows: [stored], rowCount: 1 };
        }
        if (sql.includes('FROM confetti_v2.payments') && sql.includes('provider_reference=$1')) {
          return stored && values?.[0] === stored.provider_reference ? { rows: [stored], rowCount: 1 } : { rows: [], rowCount: 0 };
        }
        if (sql.startsWith('UPDATE confetti_v2.payments')) {
          if (stored && stored.id === values?.[0] && stored.status === values?.[2]) {
            stored = { ...stored, status: values?.[1] };
            if (sql.includes('LEAST(created_at') && typeof values?.[3] === 'string') {
              stored = { ...stored, created_at: Date.parse(values[3]) < Date.parse(String(stored.created_at)) ? values[3] : stored.created_at };
            }
            return { rows: [stored], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      },
    } as never;
    const repository = new PostgresPaymentRepository(fakePool);
    const later = isoDaysAgo(2);
    const earlier = isoDaysAgo(11);

    const inserted = await repository.upsertLivePayment({ providerReference: 'inv-pg-date', method: 'mpesa', amountMinor: 5000, status: 'succeeded', payerLabel: 'Payer', createdAt: later });
    assert.equal(inserted.created, true);
    assert.equal(inserted.payment.createdAt, later);
    assert.match(calls[0].sql, /created_at\)\s*VALUES \(\$1,\$2,\$3,\$4,\$5,\$6,\$7,\$8,\$9::timestamptz\)/);
    assert.equal(calls[0].values?.[8], later);
    assert.ok(!calls[0].sql.includes(later), 'createdAt is a bound parameter, never interpolated');

    const corrected = await repository.upsertLivePayment({ providerReference: 'inv-pg-date', method: 'mpesa', amountMinor: 5000, status: 'succeeded', payerLabel: 'Payer', createdAt: earlier });
    assert.equal(corrected.changed, true, 'date-only correction counts as changed');
    assert.equal(corrected.payment.createdAt, earlier);
    assert.match(calls.at(-1)?.sql ?? '', /created_at=LEAST\(created_at,\$4::timestamptz\)/);
    assert.deepEqual(calls.at(-1)?.values?.[3], earlier);

    const laterAgain = await repository.upsertLivePayment({ providerReference: 'inv-pg-date', method: 'mpesa', amountMinor: 5000, status: 'succeeded', payerLabel: 'Payer', createdAt: later });
    assert.equal(laterAgain.changed, false, 'later provided date never moves created_at forward');
    assert.equal(laterAgain.payment.createdAt, earlier);
  });
});

describe('LivePaymentProcessor', () => {
  function settledCredit() {
    return {
      webhook_type: 'invoice.payment_status_updated',
      invoice: {
        lago_id: 'inv-c2b', invoice_type: 'credit', currency: 'KES', status: 'finalized', payment_status: 'succeeded',
        total_amount_cents: 12500, total_paid_amount_cents: 12500, created_at: isoDaysAgo(1),
        fees: [{ item: { code: 'credit' } }],
        customer: {
          name: 'M-Pesa 254712345678', phone: '254712345678',
          billing_configuration: { payment_provider: 'mpesa', payment_provider_code: 'mpesa' },
        },
      },
    };
  }

  it('publishes settled C2B immediately, once across invoice replay and the methodless paired payment', async () => {
    const { inbox, results } = recordingInbox();
    const payments = new MemoryPaymentRepository();
    const { events, published } = capturingEvents();
    const processor = new LivePaymentProcessor(inbox, payments, events);
    const payload = settledCredit();
    const event = { provider: 'lago', webhookType: payload.webhook_type, payload };
    await inbox.enqueue({ ...event, uniqueKey: 'first' });
    assert.equal((await processor.processPending()).created, 1);
    const live = await payments.findByProviderReference('inv-c2b');
    assert.ok(live);
    assert.equal(live.method, 'mpesa');
    assert.equal(live.amountMinor, 12500);
    assert.equal(live.isSimulated, false);
    assert.equal(live.createdAt, payload.invoice.created_at);
    assert.equal(live.payerLabel, '+254 7••• •••678');
    assert.deepEqual(published, [{ id: live.id, status: 'succeeded' }]);
    await inbox.enqueue({ ...event, uniqueKey: 'replay' });
    await inbox.enqueue({ provider: 'lago', webhookType: 'payment.succeeded', payload: {
      webhook_type: 'payment.succeeded', payment: {
        lago_id: 'pay-c2b', lago_payable_id: 'inv-c2b', payable_type: 'Invoice', payment_status: 'succeeded',
        amount_cents: 12500, amount_currency: 'KES', payment_method: null,
      },
    } });
    await processor.processPending();
    assert.deepEqual(results, ['live-payment-created', 'duplicate', 'ignored:missing-method']);
    assert.equal((await payments.list()).length, 1);
    assert.equal(published.length, 1);
  });

  it('keeps an explicit card method ahead of the M-Pesa billing default', async () => {
    const { inbox } = recordingInbox();
    const payments = new MemoryPaymentRepository();
    const { events, published } = capturingEvents();
    const base = settledCredit();
    await inbox.enqueue({ provider: 'lago', webhookType: base.webhook_type,
      payload: { ...base, invoice: { ...base.invoice, payment_method: { type: 'card' } } } });
    await new LivePaymentProcessor(inbox, payments, events).processPending();
    assert.equal((await payments.findByProviderReference('inv-c2b'))?.method, 'card');
    assert.equal(published.length, 1);
  });

  it('does not infer M-Pesa from partial, generic, unknown or conflicting credit events or an existing card', async () => {
    const { inbox, results } = recordingInbox();
    const payments = new MemoryPaymentRepository();
    const { events, published } = capturingEvents();
    const processor = new LivePaymentProcessor(inbox, payments, events);
    await payments.createLivePending({ providerReference: 'inv-card', method: 'card', amountMinor: 12500, payerLabel: 'Card' });
    const base = settledCredit();
    const variants = [
      { total_paid_amount_cents: 12499 }, { total_paid_amount_cents: undefined }, { status: 'draft' },
      { invoice_type: 'subscription' }, { fees: [{ item: { code: 'other' } }] }, { customer: {} },
      { customer: { billing_configuration: { payment_provider: 'mpesa', payment_provider_code: 'paystack' } } },
      { customer: { billing_configuration: { payment_provider_code: 'mpesa' } } },
      { payment_method: 'unknown' }, { payment_method: { provider_type: 'stripe' } },
      { payment_provider_code: 'paystack' }, { payment: { method: 'card' } }, { lago_id: 'inv-card' },
    ].map(invoice => ({ ...base, invoice: { ...base.invoice, ...invoice } }));
    const cases = [...variants, { ...base, webhook_type: 'payment.succeeded' },
      { ...base, payment: { payment_provider_type: 'paystack' } }, { ...base, method: 'unknown' }];
    for (const payload of cases) {
      await inbox.enqueue({ provider: 'lago', webhookType: payload.webhook_type, payload });
    }
    assert.equal((await processor.processPending(cases.length)).ignored, cases.length);
    assert.deepEqual(results, cases.map(() => 'ignored:missing-method'));
    assert.equal((await payments.list()).length, 1);
    assert.equal((await payments.findByProviderReference('inv-card'))?.status, 'pending');
    assert.equal(published.length, 0);
  });

  it('turns a succeeded verified event into exactly one live payment with SSE', async () => {
    const { inbox, results } = recordingInbox();
    const payments = new MemoryPaymentRepository();
    const { events, published } = capturingEvents();
    const processor = new LivePaymentProcessor(inbox, payments, events);

    await inbox.enqueue({ provider: 'lago', webhookType: 'invoice.payment_succeeded', payload: succeededEvent() });
    const counts = await processor.processPending(20);
    assert.deepEqual(counts, { claimed: 1, created: 1, duplicates: 0, ignored: 0, errors: 0 });
    assert.deepEqual(results, ['live-payment-created']);

    const rows = await payments.list();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'succeeded');
    assert.equal(rows[0].isSimulated, false, 'live processor writes live (non-simulated) rows, not shadow rows');
    assert.equal(rows[0].method, 'mpesa');
    assert.equal(rows[0].amountMinor, 5000);
    assert.equal(rows[0].payerLabel, 'Alice Payer');
    assert.equal((await payments.findByProviderReference('inv-live-1'))?.id, rows[0].id);
    assert.equal(published.length, 1);
    assert.deepEqual(await inbox.stats(), { total: 1, pending: 0 });

    const second = await processor.processPending(20);
    assert.deepEqual(second, { claimed: 0, created: 0, duplicates: 0, ignored: 0, errors: 0 });
    assert.equal((await payments.list()).length, 1);
    assert.equal(published.length, 1, 'no duplicate live row or SSE on re-processing');
  });

  it('marks a second event for the same invoice as duplicate without a second row or SSE', async () => {
    const { inbox, results } = recordingInbox();
    const payments = new MemoryPaymentRepository();
    const { events, published } = capturingEvents();
    const processor = new LivePaymentProcessor(inbox, payments, events);

    await inbox.enqueue({ provider: 'lago', webhookType: 'invoice.payment_succeeded', payload: succeededEvent() });
    await inbox.enqueue({
      provider: 'lago', webhookType: 'invoice.payment_succeeded',
      payload: succeededEvent({ webhook_type: 'payment.succeeded' }, { total_amount_cents: 5000 }),
    });
    const counts = await processor.processPending(20);
    assert.equal(counts.claimed, 2);
    assert.equal(counts.created, 1);
    assert.equal(counts.duplicates, 1);
    assert.deepEqual(results, ['live-payment-created', 'duplicate']);
    assert.equal((await payments.list()).length, 1);
    assert.equal(published.length, 1);
  });

  it('transitions an existing live pending payment to succeeded instead of duplicating it', async () => {
    const { inbox, results } = recordingInbox();
    const payments = new MemoryPaymentRepository();
    const { events, published } = capturingEvents();
    const pending = await payments.createLivePending({ providerReference: 'inv-live-1', method: 'mpesa', amountMinor: 5000, payerLabel: 'Alice Payer' });
    const processor = new LivePaymentProcessor(inbox, payments, events);
    await inbox.enqueue({ provider: 'lago', webhookType: 'invoice.payment_succeeded', payload: succeededEvent() });
    const counts = await processor.processPending(20);
    assert.equal(counts.created, 1);
    assert.deepEqual(results, ['live-payment-created']);
    const rows = await payments.list();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, pending.id);
    assert.equal(rows[0].status, 'succeeded');
    assert.equal(published.length, 1);
  });

  it('never exposes a raw M-Pesa phone from the customer name; falls back to the masked phone', async () => {
    const { inbox, results } = recordingInbox();
    const payments = new MemoryPaymentRepository();
    const { events, published } = capturingEvents();
    const processor = new LivePaymentProcessor(inbox, payments, events);
    await inbox.enqueue({
      provider: 'lago', webhookType: 'invoice.payment_succeeded',
      payload: succeededEvent({}, { lago_id: 'inv-mpesa-name', customer: { name: 'M-Pesa 254712345678', phone: '254712345678' } }),
    });
    const counts = await processor.processPending(20);
    assert.deepEqual(counts, { claimed: 1, created: 1, duplicates: 0, ignored: 0, errors: 0 });
    assert.deepEqual(results, ['live-payment-created']);
    const live = await payments.findByProviderReference('inv-mpesa-name');
    assert.equal(live?.payerLabel, '+254 7••• •••678');
    assert.ok(!JSON.stringify(live).includes('254712345678'));
    assert.equal(published.length, 1);
  });

  it('ignores non-succeeded, method-less, and invalid-amount events with explicit reasons', async () => {
    const { inbox, results } = recordingInbox();
    const payments = new MemoryPaymentRepository();
    const { events, published } = capturingEvents();
    const processor = new LivePaymentProcessor(inbox, payments, events);

    await inbox.enqueue({ provider: 'lago', webhookType: 'invoice.created', payload: succeededEvent({}, { lago_id: 'inv-pending', payment_status: 'pending' }) });
    await inbox.enqueue({ provider: 'lago', webhookType: 'invoice.payment_succeeded', payload: succeededEvent({}, { lago_id: 'inv-methodless', payment_method: undefined }) });
    await inbox.enqueue({ provider: 'lago', webhookType: 'invoice.payment_succeeded', payload: succeededEvent({}, { lago_id: 'inv-bad-amount', total_amount_cents: 10 }) });

    const counts = await processor.processPending(20);
    assert.deepEqual(counts, { claimed: 3, created: 0, duplicates: 0, ignored: 3, errors: 0 });
    assert.deepEqual(results, ['ignored:payment-not-succeeded', 'ignored:missing-method', 'ignored:invalid-amount']);
    assert.equal((await payments.list()).length, 0);
    assert.equal(published.length, 0);
    assert.deepEqual(await inbox.stats(), { total: 3, pending: 0 });
  });

  it('passes the invoice created_at from the verified payload to the live row', async () => {
    const { inbox } = recordingInbox();
    const payments = new MemoryPaymentRepository();
    const { events, published } = capturingEvents();
    const processor = new LivePaymentProcessor(inbox, payments, events);
    const createdAt = isoDaysAgo(7);
    await inbox.enqueue({ provider: 'lago', webhookType: 'invoice.payment_succeeded', payload: succeededEvent({}, { lago_id: 'inv-payload-date', created_at: createdAt }) });
    const counts = await processor.processPending(20);
    assert.equal(counts.created, 1);
    assert.equal((await payments.findByProviderReference('inv-payload-date'))?.createdAt, createdAt);
    assert.equal(published.length, 1);
  });

  it('falls back to payment.payable.created_at / payment.created_at when invoice created_at is invalid', async () => {
    const { inbox } = recordingInbox();
    const payments = new MemoryPaymentRepository();
    const { events } = capturingEvents();
    const processor = new LivePaymentProcessor(inbox, payments, events);
    const payableDate = isoDaysAgo(5);
    await inbox.enqueue({
      provider: 'lago', webhookType: 'invoice.payment_succeeded',
      payload: succeededEvent({ payment: { payable: { created_at: payableDate } } }, { lago_id: 'inv-payable-date', created_at: 'not-a-date' }),
    });
    const paymentDate = isoDaysAgo(3);
    await inbox.enqueue({
      provider: 'lago', webhookType: 'invoice.payment_succeeded',
      payload: succeededEvent({ payment: { created_at: paymentDate } }, { lago_id: 'inv-payment-date', created_at: new Date(Date.now() + 86_400_000).toISOString() }),
    });
    await processor.processPending(20);
    assert.equal((await payments.findByProviderReference('inv-payable-date'))?.createdAt, payableDate);
    assert.equal((await payments.findByProviderReference('inv-payment-date'))?.createdAt, paymentDate);
  });

  it('publishes SSE when only created_at is corrected by a later event', async () => {
    const { inbox, results } = recordingInbox();
    const payments = new MemoryPaymentRepository();
    const { events, published } = capturingEvents();
    const processor = new LivePaymentProcessor(inbox, payments, events);
    await inbox.enqueue({ provider: 'lago', webhookType: 'invoice.payment_succeeded', payload: succeededEvent({}, { lago_id: 'inv-correct-date' }) });
    await processor.processPending(20);
    assert.equal(published.length, 1);
    const importedAt = (await payments.findByProviderReference('inv-correct-date'))?.createdAt;
    const earlier = isoDaysAgo(10);
    await inbox.enqueue({ provider: 'lago', webhookType: 'invoice.payment_succeeded', payload: succeededEvent({}, { lago_id: 'inv-correct-date', created_at: earlier }) });
    const counts = await processor.processPending(20);
    assert.equal(counts.created, 1, 'date-only correction is treated as changed/created for SSE purpose');
    assert.equal(counts.duplicates, 0);
    assert.deepEqual(results, ['live-payment-created', 'live-payment-created']);
    assert.equal((await payments.findByProviderReference('inv-correct-date'))?.createdAt, earlier);
    assert.notEqual(importedAt, earlier);
    assert.equal(published.length, 2, 'SSE fires again when only created_at was corrected');
    assert.equal((await payments.list()).length, 1);
  });
});

describe('live worker enablement and intervals', () => {
  it('resolves poll/reconcile intervals with spec defaults and floors', () => {
    assert.equal(resolveLivePollMs(undefined), 2000);
    assert.equal(resolveLivePollMs('1500'), 1500);
    assert.equal(resolveLivePollMs('bogus'), 2000);
    assert.equal(resolveLiveReconcileMs(undefined), 300000);
    assert.equal(resolveLiveReconcileMs('1000'), 30000, 'reconcile interval is floored at 30000ms');
    assert.equal(resolveLiveReconcileMs('120000'), 120000);
  });

  it('enables workers only with real payments and non-memory storage', () => {
    assert.equal(isLivePaymentWorkerEnabled({ env: { CONFETTI_V2_REAL_PAYMENTS: 'true', CONFETTI_V2_STORAGE: 'postgres' } }), true);
    assert.equal(isLivePaymentWorkerEnabled({ env: { CONFETTI_V2_REAL_PAYMENTS: 'true', CONFETTI_V2_STORAGE: 'memory' } }), false);
    assert.equal(isLivePaymentWorkerEnabled({ env: { CONFETTI_V2_REAL_PAYMENTS: 'false', CONFETTI_V2_STORAGE: 'postgres' } }), false);
    assert.equal(isLivePaymentWorkerEnabled({ env: { CONFETTI_V2_REAL_PAYMENTS: 'true' }, memoryStorage: true }), false);
    assert.equal(isLivePaymentWorkerEnabled({ env: { CONFETTI_V2_REAL_PAYMENTS: 'true' }, memoryStorage: false }), true);
  });

  it('LivePaymentWorker ticks immediately when enabled, stays off when disabled, and stops on destroy', async () => {
    let calls = 0;
    const processor = { processPending: async () => { calls += 1; return { claimed: 0, created: 0, duplicates: 0, ignored: 0, errors: 0 }; } } as never;

    const disabled = new LivePaymentWorker(processor, { env: { CONFETTI_V2_REAL_PAYMENTS: 'false', CONFETTI_V2_STORAGE: 'postgres' } });
    disabled.onApplicationBootstrap();
    await delay(30);
    assert.equal(calls, 0);
    await disabled.onModuleDestroy();

    const memory = new LivePaymentWorker(processor, { env: { CONFETTI_V2_REAL_PAYMENTS: 'true', CONFETTI_V2_STORAGE: 'memory' } });
    memory.onApplicationBootstrap();
    await delay(30);
    assert.equal(calls, 0, 'memory storage (tests/smoke default) never starts the worker');
    await memory.onModuleDestroy();

    const enabled = new LivePaymentWorker(processor, {
      env: { CONFETTI_V2_REAL_PAYMENTS: 'true', CONFETTI_V2_STORAGE: 'postgres' },
      pollMs: 60000,
    });
    enabled.onApplicationBootstrap();
    await enabled.tick();
    assert.equal(calls, 1);
    await enabled.onModuleDestroy();
    await delay(30);
    assert.equal(calls, 1, 'destroy stops the timer');
  });
});

describe('LiveReconcileWorker', () => {
  const invoices = [
    { lago_id: 'inv-a', status: 'paid', total_amount_cents: 5000, currency: 'KES', payment_method: 'mpesa', customer: { name: 'Alice Payer' } },
    { lago_id: 'inv-a', status: 'paid', total_amount_cents: 5000, currency: 'KES', payment_method: 'mpesa', customer: { name: 'Alice Payer' } },
    { lago_id: 'inv-b', status: 'succeeded', total_amount_cents: 7500, currency: 'KES', payment_method: 'card', customer: { email: 'bob@example.test' } },
    { lago_id: 'inv-c', status: 'finalized', total_amount_cents: 5000, currency: 'KES' },
    { lago_id: 'inv-d', status: 'paid', total_amount_cents: 5000, currency: 'USD', payment_method: 'mpesa' },
    { lago_id: 'inv-e', status: 'paid', total_amount_cents: 10, currency: 'KES' },
    { status: 'paid', total_amount_cents: 5000, currency: 'KES' },
  ];

  function fakeGateway() {
    let calls = 0;
    return {
      gateway: { listInvoices: async () => { calls += 1; return invoices; } } as never,
      calls: () => calls,
    };
  }

  it('adds missing succeeded KES invoices once, transitions pending rows, and ignores the rest', async () => {
    const payments = new MemoryPaymentRepository();
    const pendingB = await payments.createLivePending({ providerReference: 'inv-b', method: 'card', amountMinor: 7500, payerLabel: 'b•••@example.test' });
    const { events, published } = capturingEvents();
    const { gateway } = fakeGateway();
    const worker = new LiveReconcileWorker(payments, events, gateway, {
      env: { CONFETTI_V2_REAL_PAYMENTS: 'true', CONFETTI_V2_STORAGE: 'postgres' },
    });

    const first = await worker.reconcileNow();
    assert.equal(first.listed, 7);
    assert.equal(first.created, 1, 'inv-a is newly created');
    assert.equal(first.updated, 1, 'inv-b transitions pending -> succeeded');
    assert.equal(first.duplicates, 1, 'the repeated inv-a listing is a duplicate');
    assert.equal(first.ignored, 4, 'pending, USD, invalid amount, and missing-reference invoices are ignored');
    assert.equal(first.errors, 0);

    const rows = await payments.list();
    assert.equal(rows.length, 2);
    const invA = await payments.findByProviderReference('inv-a');
    assert.equal(invA?.status, 'succeeded');
    assert.equal(invA?.isSimulated, false);
    assert.equal(invA?.method, 'mpesa');
    assert.equal(invA?.payerLabel, 'Alice Payer');
    const invB = await payments.findByProviderReference('inv-b');
    assert.equal(invB?.id, pendingB.id);
    assert.equal(invB?.status, 'succeeded');
    assert.equal(invB?.method, 'card');
    assert.equal(published.length, 2, 'SSE only for created/updated rows');

    const second = await worker.reconcileNow();
    assert.equal(second.created, 0);
    assert.equal(second.updated, 0);
    assert.equal(second.duplicates, 3, 'all valid invoices are duplicates on re-run');
    assert.equal((await payments.list()).length, 2, 're-running creates no duplicates');
    assert.equal(published.length, 2, 're-running publishes nothing new');
  });

  it('does not run on bootstrap unless real payments are enabled with non-memory storage', async () => {
    const payments = new MemoryPaymentRepository();
    const { events } = capturingEvents();
    const { gateway, calls } = fakeGateway();

    const disabled = new LiveReconcileWorker(payments, events, gateway, {
      env: { CONFETTI_V2_REAL_PAYMENTS: 'false', CONFETTI_V2_STORAGE: 'postgres' },
      reconcileMs: 60000,
    });
    disabled.onApplicationBootstrap();
    await delay(30);
    assert.equal(calls(), 0);
    await disabled.onModuleDestroy();

    const enabled = new LiveReconcileWorker(payments, events, gateway, {
      env: { CONFETTI_V2_REAL_PAYMENTS: 'true', CONFETTI_V2_STORAGE: 'postgres' },
      reconcileMs: 60000,
    });
    enabled.onApplicationBootstrap();
    await enabled.tick();
    assert.ok(calls() >= 1);
    await enabled.onModuleDestroy();
  });

  it('passes invoice created_at (paid_at fallback) and ignores invalid/future/absurd values', async () => {
    const payments = new MemoryPaymentRepository();
    const { events, published } = capturingEvents();
    const historical = isoDaysAgo(11);
    const paidOnly = isoDaysAgo(4);
    let listed: unknown[] = [
      { lago_id: 'inv-hist', status: 'paid', total_amount_cents: 5000, currency: 'KES', payment_method: 'mpesa', created_at: historical, customer: { name: 'Hist Payer' } },
      { lago_id: 'inv-paidat', status: 'paid', total_amount_cents: 6000, currency: 'KES', payment_method: 'mpesa', created_at: 'bogus', paid_at: paidOnly },
      { lago_id: 'inv-baddate', status: 'paid', total_amount_cents: 7000, currency: 'KES', payment_method: 'mpesa', created_at: 'not-a-date' },
      { lago_id: 'inv-futuredate', status: 'paid', total_amount_cents: 8000, currency: 'KES', payment_method: 'mpesa', created_at: new Date(Date.now() + 86_400_000).toISOString() },
      { lago_id: 'inv-absurddate', status: 'paid', total_amount_cents: 9000, currency: 'KES', payment_method: 'mpesa', created_at: '1970-01-01T00:00:00.000Z' },
    ];
    const gateway = { listInvoices: async () => listed } as never;
    const worker = new LiveReconcileWorker(payments, events, gateway, {
      env: { CONFETTI_V2_REAL_PAYMENTS: 'true', CONFETTI_V2_STORAGE: 'postgres' },
    });
    const before = Date.now();
    const first = await worker.reconcileNow();
    assert.equal(first.created, 5);
    assert.equal((await payments.findByProviderReference('inv-hist'))?.createdAt, historical, 'historical invoice keeps its Lago created_at, not import time');
    assert.equal((await payments.findByProviderReference('inv-paidat'))?.createdAt, paidOnly, 'paid_at is the fallback when created_at is invalid');
    for (const ref of ['inv-baddate', 'inv-futuredate', 'inv-absurddate']) {
      const row = await payments.findByProviderReference(ref);
      const ms = Date.parse(row?.createdAt ?? '');
      assert.ok(row && ms >= before && ms <= Date.now(), `${ref}: invalid/future/absurd created_at ignored, row timestamped at import`);
    }
    assert.equal(published.length, 5);

    // A wrongly-imported row (import-time created_at) is corrected to the earlier invoice time on the next reconcile.
    const wronglyImported = await payments.upsertLivePayment({ providerReference: 'inv-reimport', method: 'mpesa', amountMinor: 5000, status: 'succeeded', payerLabel: null });
    assert.equal(wronglyImported.created, true);
    const publishedBefore = published.length;
    listed = [{ lago_id: 'inv-reimport', status: 'paid', total_amount_cents: 5000, currency: 'KES', payment_method: 'mpesa', created_at: historical }];
    const second = await worker.reconcileNow();
    assert.equal(second.updated, 1, 'date-only correction counts as updated');
    assert.equal(second.duplicates, 0);
    assert.equal((await payments.findByProviderReference('inv-reimport'))?.createdAt, historical);
    assert.equal(published.length, publishedBefore + 1, 'SSE fires when only created_at was corrected');
  });

  it('keeps an api/pay pending row initiation time unless the invoice time is earlier', async () => {
    const payments = new MemoryPaymentRepository();
    const { events } = capturingEvents();
    const pending = await payments.createLivePending({ providerReference: 'inv-pay-pending', method: 'mpesa', amountMinor: 5000, payerLabel: null });
    // Invoice time similar to initiation (equal here): earlier-of leaves the pending timestamp in place.
    const gateway = { listInvoices: async () => [{ lago_id: 'inv-pay-pending', status: 'paid', total_amount_cents: 5000, currency: 'KES', payment_method: 'mpesa', created_at: pending.createdAt }] } as never;
    const worker = new LiveReconcileWorker(payments, events, gateway, {
      env: { CONFETTI_V2_REAL_PAYMENTS: 'true', CONFETTI_V2_STORAGE: 'postgres' },
    });
    await worker.reconcileNow();
    const row = await payments.findByProviderReference('inv-pay-pending');
    assert.equal(row?.status, 'succeeded', 'pending row still transitions to succeeded');
    assert.equal(row?.createdAt, pending.createdAt, 'a similar/later invoice time does not move the pending initiation timestamp');
  });
});
