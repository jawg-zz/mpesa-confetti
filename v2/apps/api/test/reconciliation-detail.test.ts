import assert from 'node:assert/strict';
import { it } from 'node:test';
import { DeliveryStore, fingerprint } from '../src/payments/delivery-store';
import { LagoGatewayClient, type LagoInvoice } from '../src/payments/lago-gateway.client';
import { LiveReconcileWorker } from '../src/payments/live-payment.worker';
import { MemoryPaymentRepository } from '../src/payments/memory.repository';

const summary = (lago_id: string): LagoInvoice => ({
  lago_id, invoice_type: 'credit', status: 'finalized', payment_status: 'succeeded', currency: 'KES',
  total_amount_cents: 12500, total_paid_amount_cents: 12500, payment_due_amount_cents: 0,
  created_at: '2025-04-03T10:11:00Z', customer: { external_id: 'offline-customer', billing_configuration: {
    payment_provider: 'mpesa', payment_provider_code: 'mpesa',
  } },
});
const detail = (id: string): LagoInvoice => ({ ...summary(id), fees: [{ item: { code: 'credit' } }] });
const events = { publish() {} } as never;

it('recovers a missed C2B from authenticated invoice detail once, without a webhook', async () => {
  const payments = new MemoryPaymentRepository(), delivery = new DeliveryStore();
  const id = 'ad354bed-6993-40da-8d98-d724adabf11f';
  const paths: string[] = [], published: unknown[] = [];
  const gateway = new LagoGatewayClient({ apiKey: 'offline', fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    paths.push(path);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer offline');
    return { status: 200, json: async () => path.endsWith('/invoices')
      ? { invoices: [summary(id)], meta: { current_page: 1, total_pages: 1 } } : { invoice: detail(id) } };
  }});
  const worker = new LiveReconcileWorker(payments, { publish: (p: unknown) => published.push(p) } as never, gateway, { delivery });
  assert.equal((await worker.reconcileNow()).created, 1);
  assert.equal((await worker.reconcileNow()).duplicates, 1);
  assert.equal(paths.length, 3);
  assert.ok(paths[1].endsWith(`/invoices/${id}`));
  const saved = await payments.findByProviderReference(id);
  assert.equal(saved?.method, 'mpesa');
  assert.equal(saved?.amountMinor, 12500);
  assert.equal(saved?.status, 'succeeded');
  assert.equal(published.length, 1);
  assert.equal(delivery.exceptions.size, 0);
});

it('requires matching, independently complete credit evidence and never trusts customer defaults', async () => {
  const payments = new MemoryPaymentRepository(), delivery = new DeliveryStore();
  const patches: LagoInvoice[] = [
    { lago_id: 'different' }, { status: 'voided' }, { payment_status: 'pending' }, { currency: 'USD' },
    { total_paid_amount_cents: 100 }, { total_amount_cents: 200, total_paid_amount_cents: 200 },
    { payment_due_amount_cents: 1 }, { fees: [] }, { fees: [{ item: { code: 'subscription' } }] },
    { customer: { billing_configuration: { payment_provider: 'mpesa' } } }, { payment_method: 'card' },
    { payment: { method: 'mpesa' } }, { invoice_type: 'subscription' }, { payment_provider_code: 'card' },
  ];
  const rows = patches.map((_, i) => summary(String(i)));
  rows.push({ ...summary('list-conflict'), provider_code: 'card' }, { ...summary('partial'), total_paid_amount_cents: 100 },
    { ...summary('other'), invoice_type: 'subscription' }, { ...summary('usd'), currency: 'USD' },
    { ...summary('wrong-fee'), fees: [{ item: { code: 'other' } }] });
  const calls: string[] = [];
  const worker = new LiveReconcileWorker(payments, events, { listInvoices: async () => rows, getInvoice: async id => {
    calls.push(id);
    return { ...detail(id), ...patches[Number(id)] };
  } }, { delivery });
  await worker.reconcileNow();
  await worker.reconcileNow();
  assert.deepEqual(calls, rows.slice(0, patches.length + 1).map(row => row.lago_id));
  assert.equal(delivery.exceptions.size, rows.length);
  assert.equal((await payments.list()).length, 0);
});

it('leaves historical successes alone but still flags incompatible settlement evidence', async () => {
  const payments = new MemoryPaymentRepository(), delivery = new DeliveryStore();
  const original = await payments.upsertLivePayment({ providerReference: 'old', method: 'mpesa', status: 'succeeded',
    amountMinor: 12500, payerLabel: null, createdAt: '2024-01-01T00:00:00Z' });
  let row = summary('old'), calls = 0;
  const worker = new LiveReconcileWorker(payments, events, { listInvoices: async () => [row],
    getInvoice: async id => { calls++; return detail(id); } }, { delivery });
  assert.equal((await worker.reconcileNow()).duplicates, 1);
  assert.equal(delivery.exceptions.size, 0);
  for (const patch of [{ total_amount_cents: 200 }, { payment_method: 'card' }, { currency: 'USD' }]) {
    row = { ...summary('old'), ...patch };
    await worker.reconcileNow();
    assert.ok(delivery.exceptions.has(fingerprint('old')));
  }
  assert.equal(calls, 0);
  assert.deepEqual(await payments.findByProviderReference('old'), original.payment);
});

it('bounds detail requests, progresses past unresolved head/overlap rows and retries a failed page', async () => {
  const payments = new MemoryPaymentRepository(), delivery = new DeliveryStore();
  let fail = true, calls = 0;
  const worker = new LiveReconcileWorker(payments, events, {
    listInvoices: async () => [],
    listInvoicePage: async page => ({ more: page < 5, pageSize: 25, invoices: page === 5 ? [summary('target')]
      : Array.from({ length: 25 }, (_, i) => summary(`${page}-${i}`)) }),
    getInvoice: async id => {
      calls++;
      if (id === 'target' && fail) throw new Error('temporary');
      return id === 'target' ? detail(id) : summary(id);
    },
  }, { delivery });
  for (let tick = 0; tick < 20; tick++) {
    calls = 0;
    const before = await delivery.checkpoint();
    const result = await worker.reconcileNow();
    assert.ok(calls <= 16);
    if (result.errors) {
      assert.equal((await delivery.checkpoint()).page, before.page);
      assert.equal(delivery.exceptions.has(fingerprint('target')), false);
      fail = false;
    }
    if (result.created) break;
  }
  assert.equal(fail, false);
  assert.equal((await payments.findByProviderReference('target'))?.status, 'succeeded');
  assert.equal((await delivery.checkpoint()).page, 1);
});

function pageFixture(page: number, count: number, cap: number) {
  const total = Math.ceil(count / cap);
  const start = (page - 1) * cap;
  return {
    invoices: Array.from({ length: Math.min(cap, count - start) }, (_, i) => ({
      ...summary(`receipt-${start + i}`), payment_method: 'mpesa',
    })),
    meta: { current_page: page, next_page: page < total ? page + 1 : null, prev_page: page === 1 ? null : page - 1,
      total_pages: total, total_count: count },
  };
}

function offlinePages(read: (page: number) => unknown) {
  return new LagoGatewayClient({ apiKey: 'offline', fetchImpl: async url => {
    const params = new URL(url).searchParams;
    assert.equal(params.get('per_page'), '100');
    return { status: 200, json: async () => read(Number(params.get('page'))) };
  }});
}

it('uses Lago pagination metadata for 68 invoices with either a 100 or 25 row server cap', async () => {
  for (const cap of [100, 25]) {
    const payments = new MemoryPaymentRepository(), sizes: number[] = [];
    const gateway = offlinePages(page => {
      const body = pageFixture(page, 68, cap);
      sizes.push(body.invoices.length);
      return body;
    });
    const result = await new LiveReconcileWorker(payments, events, gateway).reconcileNow();
    assert.deepEqual(sizes, cap === 100 ? [68] : [25, 25, 18]);
    assert.equal(result.created, 68);
    assert.equal((await payments.list()).length, 68);
  }
  assert.equal((await offlinePages(page => pageFixture(page, 0, 25)).listInvoicePage(1)).more, false);
});

it('rejects missing or inconsistent pagination rather than guessing from a full or short page', async () => {
  const { invoices, meta } = pageFixture(1, 68, 25);
  const full = pageFixture(1, 100, 100).invoices;
  for (const body of [invoices, { invoices }, { invoices: full }, { invoices, meta: {} },
    { invoices, meta: { current_page: 1 } }, { invoices, meta: { total_pages: 3 } },
    ...[{ current_page: 2 }, { next_page: null }, { next_page: 3 }, { prev_page: 1 }, { total_pages: 0 },
      { total_pages: 1, next_page: null }, { total_pages: '3' }, { total_count: 75.5 }, { total_count: 76 },
      { total_count: 50 }].map(patch => ({ invoices, meta: { ...meta, ...patch } })),
  ]) await assert.rejects(offlinePages(() => body).listInvoicePage(1), /invalid-invoice-page/);
  const last = pageFixture(3, 68, 25);
  for (const patch of [{ next_page: 4 }, { prev_page: null }, { total_count: 67 }, { total_pages: 2 }]) {
    await assert.rejects(offlinePages(() => ({ ...last, meta: { ...last.meta, ...patch } })).listInvoicePage(3));
  }
});

it('keeps the checkpoint on bad metadata and restarts in order after the listing shrinks', async () => {
  const delivery = new DeliveryStore(), payments = new MemoryPaymentRepository(), pages: number[] = [];
  let count = 9, corrupt = false;
  const gateway = offlinePages(page => {
    pages.push(page);
    const body = pageFixture(page, count, 1);
    if (corrupt && page === 4) body.meta.next_page = null;
    if (count === 3 && page === 2) body.invoices[0].lago_id = 'newly-settled';
    return body;
  });
  const scan = () => new LiveReconcileWorker(payments, events, gateway, { delivery }).reconcileNow();
  await scan();
  assert.deepEqual(pages.splice(0), [1, 2, 3, 4]);
  corrupt = true;
  await assert.rejects(scan(), /invalid-invoice-page/);
  assert.deepEqual(pages.splice(0), [1, 4]);
  assert.equal((await delivery.checkpoint()).page, 5);
  corrupt = false;
  count = 3;
  assert.equal((await scan()).created, 1);
  assert.deepEqual(pages, [1, 2, 3]);
  assert.equal((await delivery.checkpoint()).page, 1);
  assert.ok(await payments.findByProviderReference('newly-settled'));
});

it('does not mark a scan complete when the last page implies a different offset', async () => {
  const payments = new MemoryPaymentRepository(), delivery = new DeliveryStore();
  let changed = true;
  const gateway = offlinePages(page => pageFixture(page, 68, changed && page === 3 ? 26 : 25));
  const worker = new LiveReconcileWorker(payments, events, gateway, { delivery });
  await assert.rejects(worker.reconcileNow(), /inconsistent-invoice-page-size/);
  assert.equal((await delivery.checkpoint()).page, 1);
  changed = false;
  assert.equal((await worker.reconcileNow()).created, 18);
  assert.equal((await payments.list()).length, 68);
});

for (const restart of [false, true]) it(`restarts from the head on a larger cap ${restart ? 'after restart' : 'between ticks'}`, async () => {
  const delivery = new DeliveryStore(), payments = new MemoryPaymentRepository(), pages: number[] = [];
  let cap = 2;
  const gateway = offlinePages(page => {
    pages.push(page);
    return pageFixture(page, 25, cap);
  });
  const makeWorker = () => new LiveReconcileWorker(payments, events, gateway, { delivery });
  let worker = makeWorker();
  await worker.reconcileNow();
  assert.deepEqual(pages.splice(0), [1, 2, 3, 4]);
  const old = await delivery.checkpoint();
  assert.equal(old.page, 5);
  assert.equal(old.pageSize, 2);
  cap = 5; // Old overlap would start at row 16, skipping rows 9-15.
  if (restart) worker = makeWorker();
  await worker.reconcileNow();
  assert.deepEqual(pages.splice(0), [1, 2, 3, 4]);
  await delivery.finish(old, 7, 'progress', 2);
  const current = await delivery.checkpoint();
  assert.equal(current.page, 5);
  assert.equal(current.pageSize, 5);
  assert.equal((await payments.list()).length, 20);
  await worker.reconcileNow();
  assert.deepEqual(pages, [1, 4, 5]);
  assert.equal((await payments.list()).length, 25);
  assert.equal((await delivery.checkpoint()).page, 1);
});

it('rescans a legacy checkpoint with unknown page size and preserves the new cap on failure', async () => {
  const delivery = new DeliveryStore(), payments = new MemoryPaymentRepository(), pages: number[] = [];
  await delivery.finish(await delivery.checkpoint(), 5, 'progress');
  let fail = false;
  const gateway = offlinePages(page => {
    pages.push(page);
    if (fail && page === 5) throw new Error('offline');
    return pageFixture(page, 25, 5);
  });
  const scan = () => new LiveReconcileWorker(payments, events, gateway, { delivery }).reconcileNow();
  await scan();
  assert.deepEqual(pages.splice(0), [1, 2, 3, 4]);
  fail = true;
  await assert.rejects(scan());
  assert.equal((await delivery.checkpoint()).pageSize, 5);
  assert.equal((await delivery.checkpoint()).page, 5);
  fail = false;
  await scan();
  assert.deepEqual(pages, [1, 4, 5, 1, 4, 5]);
  assert.equal((await payments.list()).length, 25);
});
