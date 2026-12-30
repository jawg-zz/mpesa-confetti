import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DeliveryStore } from '../src/payments/delivery-store';
import { deliveryHealth, deliveryExceptions } from '../src/payments/delivery-health';
import { LagoGatewayClient } from '../src/payments/lago-gateway.client';
import { LiveReconcileWorker } from '../src/payments/live-payment.worker';
import { LivePaymentProcessor } from '../src/payments/live-payment.processor';
import { MemoryPaymentRepository } from '../src/payments/memory.repository';
import { MemoryWebhookInboxRepository } from '../src/webhooks/memory.repository';
import { RealPaymentsService } from '../src/payments/real-payments.service';
import { check, assess } from '../../../scripts/delivery-check.mjs';

const invoice = { lago_id: 'invoice-private', payment_status: 'succeeded', status: 'finalized', currency: 'KES',
  total_amount_cents: 200, total_paid_amount_cents: 200, payment_method: 'card' };
const payment = { lago_id: 'tx-private', lago_payable_id: invoice.lago_id, payment_status: 'succeeded',
  amount_cents: 200, amount_currency: 'KES', payment_method: 'card' };
const events = { publish() {} } as never;

it('scans a bounded overlapping slice, replays after failure and revisits late settlements after restart', async () => {
  const payments = new MemoryPaymentRepository();
  const delivery = new DeliveryStore();
  const pages: number[] = [];
  let fail = true, late = false;
  const gateway = new LagoGatewayClient({ apiKey: 'offline', fetchImpl: async url => {
    const page = Number(new URL(url).searchParams.get('page'));
    pages.push(page);
    if (page === 6 && fail) throw new Error('private');
    const row = { ...invoice, lago_id: `inv-${page}`, payment_status: page === 2 && !late ? 'pending' : 'paid' };
    return { status: 200, json: async () => ({ invoices: [row], meta: { current_page: page, total_pages: 7 } }) };
  }});
  const restart = () => new LiveReconcileWorker(payments, events, gateway, { delivery }).reconcileNow();
  assert.equal((await restart()).created, 3);
  assert.deepEqual(pages.splice(0), [1,2,3,4]);
  await assert.rejects(restart());
  assert.equal((await delivery.checkpoint()).page, 5);
  assert.deepEqual(pages.splice(0), [1,4,5,6]);
  fail = false;
  await restart();
  assert.deepEqual(pages.splice(0), [1,4,5,6]);
  await restart();
  assert.deepEqual(pages.splice(0), [1,6,7]);
  late = true;
  assert.equal((await restart()).created, 1);
  assert.equal((await payments.list()).length, 7);
});

it('rejects malformed pages and limits response body time', async () => {
  for (const json of [async () => ({}), async () => ({ invoices: [], meta: { next_page: 4 } }), () => new Promise(() => {})]) {
    const gateway = new LagoGatewayClient({ apiKey: 'offline', timeoutMs: 20, fetchImpl: async () => ({ status: 200, json }) });
    await assert.rejects(gateway.listInvoicePage(1));
  }
});

it('quarantines ambiguous invoices, resolves corrected evidence and preserves a known pending card', async () => {
  const payments = new MemoryPaymentRepository();
  const delivery = new DeliveryStore();
  const rows = [{ payment_method: undefined }, { currency: undefined }, { currency: 'USD' }, { total_paid_amount_cents: 100 },
    { status: 'voided' }, { total_amount_cents: 0 }, { payments: [payment, payment] }, { payment_method: 'mpesa' }]
    .map((patch, i) => ({ ...invoice, ...patch, lago_id: `private-${i}` }));
  await payments.createLivePending({ providerReference: 'private-7', amountMinor: 200, method: 'card' });
  const worker = new LiveReconcileWorker(payments, events, { listInvoices: async () => rows }, { delivery });
  assert.equal((await worker.reconcileNow()).ignored, rows.length);
  assert.equal(delivery.exceptions.size, rows.length);
  assert.equal((await payments.list())[0].status, 'pending');
  assert.ok(!JSON.stringify([...delivery.exceptions]).includes('private'));
  rows[7].payment_method = undefined;
  rows[0].payment_method = 'card';
  const corrected = await worker.reconcileNow();
  assert.equal(corrected.created, 1);
  assert.equal(corrected.updated, 1);
  assert.equal(delivery.exceptions.size, rows.length - 2);
  assert.ok((await payments.list()).every(p => p.method === 'card'));
});

it('does not double credit repeated, conflicting, uncorroborated or partial transactions', async () => {
  const inbox = new MemoryWebhookInboxRepository(), payments = new MemoryPaymentRepository();
  const processor = new LivePaymentProcessor(inbox, payments, events);
  const send = async (payload: object) => {
    await inbox.enqueue({ provider: 'lago', payload: { webhook_type: 'payment.succeeded', ...payload } });
    return processor.processPending();
  };
  assert.equal((await send({ payment })).ignored, 1);
  for (const patch of [{ amount_cents: 100 }, { invoice_ids: ['a','b'] }, { amount_currency: 'USD' },
    { lago_payable_id: 'other' }, { payable_type: 'Other' }, { payment_method: 'mpesa' }]) {
    assert.equal((await send({ invoice, payment: { ...payment, ...patch } })).ignored, 1);
  }
  assert.equal((await send({ invoice, payment })).created, 1);
  assert.equal((await send({ invoice, payment, retry: true })).duplicates, 1);
  assert.equal((await send({ invoice, payment: { ...payment, lago_id: 'another' } })).ignored, 1);
  assert.equal((await send({ invoice: { ...invoice, lago_id: 'other' }, payment: { ...payment, lago_payable_id: 'other' } })).ignored, 1);
  assert.equal((await payments.list()).length, 1);
  assert.equal(await payments.findByProviderReference(payment.lago_id), null);
});

it('polling never confirms an unknown method, mismatched identity, partial amount or wrong currency', async () => {
  const payments = new MemoryPaymentRepository();
  for (const patch of [{ payment_method: undefined }, { lago_id: 'other' }, { total_paid_amount_cents: 100 }, { currency: 'USD' }]) {
    const gateway = { getInvoice: async () => ({ ...invoice, ...patch }) };
    const service = new RealPaymentsService(payments, events, gateway as never, {} as never, { enabled: true });
    await assert.rejects(service.pollPay(invoice.lago_id), /Bad Gateway|unverified-invoice/);
  }
  assert.deepEqual(await payments.list(), []);
});

it('requires independent admin authorization on both diagnostic routes and never probes Lago in memory', async () => {
  process.env.CONFETTI_V2_STORAGE = 'memory';
  process.env.NODE_ENV = 'test';
  process.env.CONFETTI_V2_ADMIN_TOKEN = 'admin-secret-for-offline-testing';
  process.env.CONFETTI_V2_READ_TOKEN = 'read-secret-for-offline-testing';
  const { AdminController } = await import('../src/module');
  const admin = new AdminController(null as never,null as never,null as never);
  for (const action of [admin.delivery,admin.exceptions]) {
    assert.throws(() => action.call(admin), /bearer token/);
    assert.throws(() => action.call(admin, `Bearer ${process.env.CONFETTI_V2_READ_TOKEN}`), /bearer token/);
  }
  const auth = `Bearer ${process.env.CONFETTI_V2_ADMIN_TOKEN}`;
  assert.equal((await admin.delivery(auth)).enabled, false);
  assert.deepEqual(await admin.exceptions(auth), { items: [] });
});

it('projects only operational fields and never returns raw DB errors, payloads or provider identifiers', async () => {
  const store = new DeliveryStore({ query: async () => ({ rows: [{ payload: 'PRIVATE', last_error: 'PRIVATE',
    key: 'PRIVATE', reason: 'PRIVATE', confirmation_source: 'PRIVATE', ignored: 0, paired: 1, recoveries: 1 }] }) } as never);
  const health = await deliveryHealth(store,true);
  assert.equal(health.inbox?.ignoredSucceeded,0);
  assert.equal(health.inbox?.pairedIgnored,1);
  assert.equal(health.delivery?.reconciliationOnly,1);
  assert.ok(!JSON.stringify([health,await deliveryExceptions(store)]).includes('PRIVATE'));
});

const env = { CONFETTI_V2_ORIGIN: 'https://offline.invalid', CONFETTI_V2_READ_TOKEN: 'PRIVATE-read', CONFETTI_V2_ADMIN_TOKEN: 'PRIVATE-admin' };
const healthy = { enabled: true, readProtected: true, windowHours: 24, lago: { reachable: true },
  reconciliation: { ageSeconds: 30, failures: 0, exceptions: 0 }, delivery: { reconciliationOnly: 0 },
  inbox: { pending: 0, oldestSeconds: 0, stalled: 0, failed: 0, conflicts: 0, ignoredSucceeded: 0, pairedIgnored: 2 } };

it('checks auth separation and real SSE frames, rejects malformed checks, sanitizes failures and recovers', async () => {
  let down = true;
  const fake = async (url: string, { headers, redirect }: RequestInit & { headers: Record<string,string> }) => {
    assert.equal(redirect,'error');
    if (url.endsWith('/events')) {
      assert.equal(headers.Authorization,'Bearer PRIVATE-read');
      return new Response(down ? 'PRIVATE' : 'event: ping\ndata: keepalive\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (url.includes('/admin/')) {
      assert.equal(headers.Authorization,'Bearer PRIVATE-admin');
      return Response.json(down ? { ...healthy, lago: { reachable: false }, reconciliation: { ageSeconds: 900, failures: 1, exceptions: 0 }, extra: 'PRIVATE' } : healthy);
    }
    assert.equal(headers.Authorization, undefined);
    if (down) throw new Error('PRIVATE');
    return Response.json({ status: 'ok', realPayments: true });
  };
  assert.deepEqual(await check(env,fake), { ok: false, alerts: ['reconciliation-failed','stale','lago','api','sse'] });
  down = false;
  assert.deepEqual(await check(env,fake), { ok: true, alerts: [] });
  assert.deepEqual(assess({ ...healthy, inbox: { ...healthy.inbox, oldestSeconds: 120, failed: 1, stalled: 1, ignoredSucceeded: 1 }, delivery: { reconciliationOnly: 1 } }),
    ['backlog','failed','stalled','ignored-success','reconciliation-only']);
  assert.deepEqual(assess({ ...healthy, inbox: { ...healthy.inbox, failed: 'PRIVATE' } }), ['metrics']);
  const script = fileURLToPath(new URL('../../../scripts/delivery-check.mjs',import.meta.url));
  const run = spawnSync(process.execPath,[script,'PRIVATE'], { env, encoding: 'utf8' });
  assert.equal(run.status,1);
  assert.equal(run.stderr,'');
  assert.deepEqual(JSON.parse(run.stdout), { ok:false, alerts:['configuration'] });
});

it('only uses the exact finalized fully paid C2B credit shape when a method is absent', async () => {
  const payments = new MemoryPaymentRepository();
  const delivery = new DeliveryStore();
  const c2b = { ...invoice, payment_method: undefined, invoice_type: 'credit', fees: [{ item: { code: 'credit' } }],
    customer: { billing_configuration: { payment_provider: 'mpesa', payment_provider_code: 'mpesa' } } };
  const worker = new LiveReconcileWorker(payments, events, { listInvoices: async () => [c2b,
    { ...c2b, lago_id: 'wrong', total_paid_amount_cents: undefined }, { ...c2b, lago_id: 'unknown', payment_method: 'unknown' },
    { ...c2b, lago_id: 'wrong-fee', fees: [] }] }, { delivery });
  assert.equal((await worker.reconcileNow()).created,1);
  assert.equal((await payments.list())[0].method, 'mpesa');
  assert.equal(delivery.exceptions.size,3);
});

it('records settlement and first confirmation independently of copied invoice date and rolls conflicts back', async () => {
  const { PostgresPaymentRepository } = await import('../src/payments/postgres.repository');
  const calls: { sql: string; args: unknown[] }[] = [];
  const row = { id: 'one', status: 'pending', amount_minor: '200', method: 'card', created_at: new Date(), is_simulated: false };
  const client = { release() {}, query: async (sql: string, args: unknown[]) => {
    calls.push({ sql,args });
    if (sql.startsWith('SELECT')) return { rows: [row] };
    if (sql.startsWith('UPDATE')) return { rows: [{ ...row, status: 'succeeded' }] };
    return { rows: [] };
  }};
  const repository = new PostgresPaymentRepository({ connect: async () => client } as never);
  const input = { source: 'reconciliation', providerReference: 'private-invoice', method: 'card', amountMinor: 200,
    createdAt: '2020-01-01T00:00:00.000Z', settledAt: '2024-01-01T00:00:00.000Z', transaction: 'private-tx', status: 'succeeded' } as const;
  const result = await repository.upsertLivePayment(input);
  assert.equal(result.changed,true);
  assert.ok(!JSON.stringify(result.payment).includes('private'));
  assert.match(calls[2].sql,/FOR UPDATE/);
  assert.match(calls[3].sql,/WHEN status='succeeded' THEN first_confirmed_at ELSE now\(\)/);
  assert.deepEqual(calls[3].args, ['one',input.createdAt,input.source,input.settledAt,input.transaction]);
  assert.equal(calls.at(-1)?.sql,'COMMIT');
  await assert.rejects(repository.upsertLivePayment({ ...input, amountMinor: 300 }),/settlement-conflict/);
  assert.equal(calls.at(-1)?.sql,'ROLLBACK');
});

it('stale checkpoint writers cannot rewind a newer slice', async () => {
  const store = new DeliveryStore();
  const cursor = await store.checkpoint();
  await store.finish(cursor,5,'progress');
  await store.finish(cursor,1,'complete');
  assert.equal((await store.checkpoint()).page,5);
});

it('requires signed full settlement and transaction corroboration, never the payer-entered alias or default wallet', async () => {
  const { routingCodes } = await import('../src/payments/tenant-routing');
  const p = {provider_reference:invoice.lago_id,provider_transaction:payment.lago_id,amount_minor:'200',method:'mpesa'} as const;
  const settled = {...invoice,payment_method:'mpesa',invoice_type:'credit'};
  const tx = {...payment,payment_method:'mpesa',provider_payment_id:'receipt'};
  const event = {webhook_type:'payment.succeeded',invoice:settled,payment:tx};
  const route = (metadata:unknown) => routingCodes({...event,payment:{...tx,metadata}},p);
  const signals = {mpesa_product:'spidmax-wifi',mpesa_prefix:'WF'};
  assert.deepEqual(route(signals),[]);
  assert.deepEqual(route({mpesa_product:'spidmax-wallet',mpesa_trans_id:'receipt'}),[]);
  assert.deepEqual(route({mpesa_bill_ref:'WF1234',paybill_ref:'WF1234'}),[]);
  assert.deepEqual(route({...signals,mpesa_trans_id:'receipt'}),['WF']);
  assert.deepEqual(route([{key:'mpesa_product',value:'spidmax-wifi'},{key:'mpesa_prefix',value:'WF'},{key:'mpesa_trans_id',value:'receipt'}]),['WF']);
  assert.ok(route({...signals,mpesa_receipt_number:'other'}).includes('invalid-routing-evidence'));
  assert.deepEqual(route({business_code:'CY',merchant_code:'WL'}),['CY','WL']);
  for (const partial of [{mpesa_product:'spidmax-cyber'},{mpesa_prefix:'CY'},
    {mpesa_product:'spidmax-cyber',mpesa_prefix:'CY'},{mpesa_prefix:'unknown'}]) {
    assert.ok(route({...partial,business_code:'WF'}).includes('invalid-routing-evidence'));
    assert.ok(routingCodes({...event,invoice:{...settled,merchant_code:'WF'},payment:{...tx,metadata:partial}},p)
      .includes('invalid-routing-evidence'));
    assert.ok(routingCodes({...event,payment:{...tx,metadata:partial}},p,'spidmax-wifi').includes('invalid-routing-evidence'));
  }
  assert.deepEqual(route({mpesa_prefix:'WF'}),[]);
  assert.deepEqual(route({merchant_code:'WF',mpesa_prefix:'WF'}),['WF']);
  assert.deepEqual(route({merchant_code:'WF',mpesa_product:'spidmax-wifi'}),['WF']);
  for (const patch of [{total_paid_amount_cents:100},{test_mode:true},{currency:'USD'},{lago_id:'other'}]) {
    assert.deepEqual(routingCodes({...event,invoice:{...settled,...patch,merchant_code:'WF'}},p),[]);
  }
});

it('passes explicit fulfilment variables only in production and disables proxy access logs',async () => {
  const {readFile} = await import('node:fs/promises');
  const deploy = (name:string) => readFile(new URL(`../../../deploy/${name}`,import.meta.url),'utf8');
  const prod = await deploy('compose.production.yml'), stage = await deploy('compose.staging.yml');
  for (const business of ['WIFI','CYBER','WALLET']) for (const field of ['URL','TOKEN','KEY']) {
    const key = `CONFETTI_V2_FULFILMENT_${business}_${field}`;
    assert.ok(prod.includes(`${key}: "\${${key}:-}"`));
    assert.ok(!stage.includes(key));
  }
  assert.ok(prod.includes('CONFETTI_V2_FULFILMENT_ENABLED: "${CONFETTI_V2_FULFILMENT_ENABLED:-false}"'));
  assert.ok(stage.includes('CONFETTI_V2_FULFILMENT_ENABLED: "false"'));
  const startup = prod.split('      - |\n')[1].split('          exec node apps/api/dist/main.js')[0].replaceAll('$$','$');
  const result = spawnSync('/bin/sh',['-ec',startup+`
    test "$CONFETTI_V2_FULFILMENT_WIFI_URL" = 'https://offline.invalid'
    test "$CONFETTI_V2_FULFILMENT_WIFI_KEY" = 'test-key'
    test "$CONFETTI_V2_FULFILMENT_WIFI_TOKEN" = 'test-token'
    test "\${CONFETTI_V2_FULFILMENT_WALLET_URL+set}" = ''
    test "\${CONFETTI_V2_FULFILMENT_WALLET_KEY+set}" = ''
    test "\${CONFETTI_V2_FULFILMENT_WALLET_TOKEN+set}" = ''
    test "$CONFETTI_V2_FULFILMENT_CYBER_KEY" = 'partial'
  `],{env:{ CONFETTI_V2_FULFILMENT_WIFI_URL:'https://offline.invalid', CONFETTI_V2_FULFILMENT_WIFI_KEY:'test-key',
    CONFETTI_V2_FULFILMENT_WIFI_TOKEN:'test-token', CONFETTI_V2_FULFILMENT_WALLET_URL:'',
    CONFETTI_V2_FULFILMENT_WALLET_KEY:'',CONFETTI_V2_FULFILMENT_WALLET_TOKEN:'',CONFETTI_V2_FULFILMENT_CYBER_KEY:'partial' }});
  assert.equal(result.status,0);
  for (const file of ['nginx.conf','nginx.production.conf']) assert.match((await deploy(file)).split('location')[0],/access_log off;/);
});
