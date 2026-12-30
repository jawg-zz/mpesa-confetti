import 'reflect-metadata';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { verifyLagoSignature } from '../src/webhooks/lago-signature';
import { bind, parseBinding } from '../src/fulfilment/binding';
import { transaction } from '../src/operations/store';
import { NestFactory } from '@nestjs/core';
import { OperationsController } from '../src/operations';
import { FulfilmentRuntime } from '../src/fulfilment/nest';
import { confirmationHook } from '../src/payments/confirmation-hook';
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { applyV2Migrations } from '../src/payments/migrations';
import { PostgresPaymentRepository } from '../src/payments/postgres.repository';
import { PostgresWebhookInboxRepository } from '../src/webhooks/postgres.repository';
import { LivePaymentProcessor } from '../src/payments/live-payment.processor';
import { LiveReconcileWorker } from '../src/payments/live-payment.worker';
import { LagoGatewayClient } from '../src/payments/lago-gateway.client';
import { DeliveryStore } from '../src/payments/delivery-store';
import { deliveryHealth, deliveryExceptions } from '../src/payments/delivery-health';

// Explicit opt-in only. Never reuse a server, port, database URL or credentials.
const bin = process.env.CONFETTI_DELIVERY_PG_BIN;
if (bin) it('PG16: disposable migration, delivery outcomes, retry, recovery and durable pagination', async () => {
  const root = fileURLToPath(new URL('../../../',import.meta.url));
  const dir = mkdtempSync(join(tmpdir(),'delivery-pg-'));
  const data = join(dir,'data');
  const env = { PATH: process.env.PATH, LD_LIBRARY_PATH: join(bin,'../lib'), LC_ALL:'C' };
  const pg = (app: string, ...args: string[]) => execFileSync(join(bin,app),args,{env,encoding:'utf8',timeout:30000});
  let started = false;
  const opts = { host:dir, port:5432, user:'delivery', database:'delivery_test' };
  const admin = new Pool({ ...opts, database:'postgres' });
  const pool = new Pool(opts);
  try {
    assert.match(pg('postgres','--version'),/PostgreSQL\) 16\./);
    pg('initdb','-D',data,'-U',opts.user,'--auth=trust','--encoding=UTF8','--no-locale');
    pg('pg_ctl','-D',data,'-l',join(dir,'pg.log'),'-o',`-h '' -k ${dir} -p 5432`,'-w','start');
    started = true;
    assert.equal((await admin.query('SHOW listen_addresses')).rows[0].listen_addresses,'');
    await admin.query('CREATE DATABASE delivery_test');
    const url = `postgresql://delivery@localhost/delivery_test?host=${encodeURIComponent(dir)}`;
    execFileSync(join(root,'node_modules/.bin/tsx'),['scripts/rehearse-migration.ts'],{cwd:root,
      env:{ PATH:process.env.PATH,CONFETTI_REHEARSAL_DATABASE_URL:url },timeout:30000});
    assert.equal((await pool.query("SELECT to_regclass('confetti_v2.payments') AS name")).rows[0].name,null);
    const migrations = join(root,'database/migrations');
    await applyV2Migrations(pool,migrations);
    await pool.query(`INSERT INTO confetti_v2.payments(id,status,method,amount_minor,is_simulated,provider_reference,created_at)
      VALUES (gen_random_uuid(),'succeeded','card',200,false,'historical','2021-01-01')`);
    await applyV2Migrations(pool,migrations);
    const inbox = new PostgresWebhookInboxRepository(pool), repo = new PostgresPaymentRepository(pool);
    const store = new DeliveryStore(pool), health = () => deliveryHealth(store,true);
    const events = { publish() {} } as never;
    const processor = new LivePaymentProcessor(inbox,repo,events);
    const credit = (ref:string) => ({ webhook_type:'invoice.payment_status_updated', invoice:{
      lago_id:ref,invoice_type:'credit',currency:'KES',status:'finalized',payment_status:'succeeded',
      total_amount_cents:200,total_paid_amount_cents:200,created_at:'2020-01-01T00:00:00Z',paid_at:'2024-01-01T00:00:00Z',
      fees:[{item:{code:'credit'}}],customer:{billing_configuration:{payment_provider:'mpesa',payment_provider_code:'mpesa'}} } });
    const paired = (ref:string) => ({webhook_type:'payment.succeeded',payment:{lago_id:`tx-${ref}`,lago_payable_id:ref,
      payment_status:'succeeded',amount_cents:200,amount_currency:'KES',payment_method:null}});
    const enqueue = (payload:{webhook_type:string}) => inbox.enqueue({provider:'lago',webhookType:payload.webhook_type,payload});
    for (const event of [credit('private-a'),paired('private-a'),paired('private-b'),credit('private-b'),paired('private-c')]) await enqueue(event);
    assert.equal((await processor.processPending()).created,2);
    const first = await health();
    assert.equal(first.inbox?.pairedIgnored,2);
    assert.equal(first.inbox?.ignoredSucceeded,1);
    assert.equal(first.delivery?.latestSettlementAt.toISOString(),'2024-01-01T00:00:00.000Z');
    assert.ok(first.delivery?.latestFirstConfirmedAt.getTime() > Date.now()-60000);
    const issues = await deliveryExceptions(store);
    assert.equal(issues.items.length,1);
    assert.equal(issues.items[0].reason,'ignored-success');
    assert.ok(!JSON.stringify(issues).includes('private'));
    await enqueue(credit('private-c'));
    assert.equal((await health()).inbox?.ignoredSucceeded,0,'pending paired success is backlog, not an ignored alarm');
    await enqueue(paired('historical'));
    await processor.processPending();
    assert.equal((await health()).inbox?.ignoredSucceeded,0);
    await enqueue(paired('retry'));
    for (let n=1;n<=5;n++) {
      const [row] = await inbox.claimPending(1);
      if (n === 1) {
        await pool.query(`UPDATE confetti_v2.webhook_inbox SET locked_at=now()-interval '2 minutes',received_at=now()-interval '4 minutes' WHERE id=$1`,[row.id]);
        const stale = await health();
        assert.equal(stale.inbox?.stalled,1);
        assert.ok(stale.inbox!.oldestSeconds>=240);
      }
      await inbox.markFailed(row.id,'private-error');
      assert.equal((await health()).inbox?.failed,n===5?1:0);
    }
    assert.equal((await health()).inbox?.pending,0);
    const rows = Array.from({length:501},(_,i) => ({lago_id:i===0?'historical':`ref-${i}`,payment_status:i===0||i===500?'paid':'pending',
      currency:'KES',total_amount_cents:200,payment_method:'card'}));
    const calls:number[]=[];
    let offline = true;
    const gateway = new LagoGatewayClient({apiKey:'offline',fetchImpl:async url => {
      const page=Number(new URL(url).searchParams.get('page'));
      calls.push(page);
      if (offline && page===5) throw new Error('offline');
      return {status:200,json:async()=>({invoices:rows.slice((page-1)*100,page*100),meta:{current_page:page,total_pages:6}})};
    }});
    const scan = () => new LiveReconcileWorker(repo,events,gateway,{delivery:new DeliveryStore(pool)}).reconcileNow();
    assert.equal((await scan()).listed,400);
    assert.equal((await health()).delivery?.reconciliationOnly,0);
    await assert.rejects(scan());
    const failure = await health();
    assert.equal(failure.reconciliation?.nextPage,5);
    assert.equal(failure.reconciliation?.failures,1);
    assert.equal(failure.lago?.reachable,false);
    offline=false;
    assert.equal((await scan()).created,1);
    assert.deepEqual(calls,[1,2,3,4,1,4,5,1,4,5,6]);
    const recovered = await health();
    assert.equal(recovered.lago?.reachable,true);
    assert.equal(recovered.reconciliation?.failures,0);
    assert.equal(recovered.delivery?.reconciliationOnly,1);
    assert.equal(recovered.reconciliation?.nextPage,1);
    rows[130].payment_status='paid';
    assert.equal((await scan()).created,1);
    const tx = { providerReference:'ref-500',method:'card',amountMinor:200,source:'webhook',transaction:'tx-500',status:'succeeded' } as const;
    assert.equal((await repo.upsertLivePayment(tx)).changed,false);
    await assert.rejects(repo.upsertLivePayment({...tx,providerReference:'other'}),/settlement-conflict/);
    assert.equal(await repo.findByProviderReference('other'),null);
    const historical = (await pool.query("SELECT first_confirmed_at FROM confetti_v2.payments WHERE provider_reference='historical'")).rows[0];
    assert.equal(historical.first_confirmed_at,null);

    // No HTTP listener, providers, live worker or external requests. Exercise
    // the actual Nest providers and session boundary on the isolated socket.
    Object.assign(process.env,{ NODE_ENV:'test', DATABASE_URL:url, CONFETTI_V2_STORAGE:'postgres',
      CONFETTI_V2_REAL_PAYMENTS:'false', CONFETTI_V2_LAGO_SHADOW_WORKER:'false', CONFETTI_V2_FULFILMENT_ENABLED:'false',
      CONFETTI_V2_OPERATIONS_ENABLED:'true',CONFETTI_V2_OPERATIONS_ORIGIN:'https://offline.invalid',
      CONFETTI_V2_ADMIN_TOKEN:'a'.repeat(40),CONFETTI_V2_READ_TOKEN:'r'.repeat(40) });
    const { AppModule, LegacyFeedGuard } = await import('../src/module');
    const previous = process.cwd();
    process.chdir(root);
    try {
      const app = await NestFactory.createApplicationContext(AppModule,{logger:false,abortOnError:false});
      try {
        assert.ok(app.get(OperationsController));
        assert.equal(app.get(FulfilmentRuntime).service,undefined);
        const guard = app.get(LegacyFeedGuard);
        const context = (cookie:string) => ({switchToHttp:()=>({getRequest:()=>({headers:{cookie}})})}) as never;
        assert.equal(guard.canActivate(context('confetti_read=global; __Host-confetti_ops=staff')),false);
        assert.equal(guard.canActivate(context('')),true);
        const wired = app.get<PostgresPaymentRepository>('PAYMENT_REPOSITORY');
        const worker = new LivePaymentProcessor(inbox,wired,events);
        const trusted = { ...credit('ref-500').invoice, invoice_type:'subscription',payment_method:'card',business_code:'WF' };
        const event = {webhook_type:'payment.succeeded',invoice:trusted,payment:{payment_method:'card',lago_id:'tx-500',
          amount_cents:200,amount_currency:'KES',payment_status:'succeeded',lago_payable_id:'ref-500'}};
        await enqueue(event);
        const applied = await worker.processPending();
        assert.equal(applied.errors,0);
        const binding = async (ref='ref-500') => (await pool.query(`SELECT business,source FROM confetti_v2.ops_binding b
          JOIN confetti_v2.payments p ON p.id=b.payment_id WHERE provider_reference=$1`,[ref])).rows[0];
        assert.deepEqual(await binding(),{business:'spidmax-wifi',source:'metadata'});
        await pool.query(`INSERT INTO confetti_v2.fulfilment_outbox(id,payment_id,merchant,action,account_id,match_id,product_id)
          SELECT gen_random_uuid(),id,'spidmax-wifi','wifi.activate','account','order','product'
            FROM confetti_v2.payments WHERE provider_reference='ref-500'`);
        await enqueue({...event,invoice:{...trusted,business_code:'CY'}});
        assert.equal((await worker.processPending()).duplicates,1);
        assert.deepEqual(await binding(),{business:null,source:'conflict'});
        assert.equal((await pool.query('SELECT state FROM confetti_v2.fulfilment_outbox')).rows[0].state,'dead');
        assert.equal((await pool.query("SELECT 1 FROM confetti_v2.ops_audit WHERE action='conflict'")).rowCount,1);

        const wf = credit('wifi-credit');
        await enqueue({...wf,invoice:{...wf.invoice,metadata:[{key:'merchant_code',value:'WF'}]}});
        const cy = credit('ordinary-cyber');
        await enqueue({...cy,invoice:{...cy.invoice,invoice_type:'one_off',method:'mpesa',business_code:'CY'}});
        const fallback = credit('payer-alias');
        await enqueue({...fallback,invoice:{...fallback.invoice,customer:{...fallback.invoice.customer,merchant_code:'CY',
          metadata:{mpesa_prefix:'WF',paybill_ref:'WF1234'}},metadata:{mpesa_product:'spidmax-wallet',mpesa_bill_ref:'WF1234'}}});
        const product = credit('c2b-receipt');
        const receipt = {webhook_type:'payment.succeeded',invoice:product.invoice,payment:{payment_method:'mpesa',
          lago_id:'tx-receipt',provider_payment_id:'receipt',lago_payable_id:product.invoice.lago_id,payment_status:'succeeded',
          amount_cents:200,amount_currency:'KES',metadata:{mpesa_receipt_number:'receipt',mpesa_product:'spidmax-wifi',mpesa_prefix:'WF',mpesa_source:'c2b'}}};
        await enqueue(receipt);
        const routed = await worker.processPending();
        assert.equal(routed.created,4);
        assert.equal(routed.errors,0);
        assert.equal((await binding('wifi-credit')).business,'spidmax-wifi');
        assert.equal((await binding('ordinary-cyber')).business,'spidmax-cyber');
        assert.equal(await binding('payer-alias'),undefined);
        assert.equal((await wired.findByProviderReference('payer-alias'))?.status,'succeeded');
        assert.equal((await binding('c2b-receipt')).business,'spidmax-wifi');
        await enqueue({...receipt,payment:{...receipt.payment,metadata:{...receipt.payment.metadata,mpesa_prefix:'CY'}}});
        assert.equal((await worker.processPending()).duplicates,1);
        assert.deepEqual(await binding('c2b-receipt'),{business:null,source:'conflict'});
        assert.equal((await pool.query('SELECT * FROM confetti_v2.fulfilment_evidence')).rowCount,0);

        // Runtime is never bootstrapped; all delivery is injected, no network.
        const runtime = new FulfilmentRuntime(pool,{
          NODE_ENV:'production',CONFETTI_V2_TRUST_PROXY_HOPS:'0',CONFETTI_V2_REAL_PAYMENTS:'true',
          CONFETTI_V2_OPERATIONS_ENABLED:'true',CONFETTI_V2_FULFILMENT_ENABLED:'true',
          CONFETTI_V2_ADMIN_TOKEN:'a'.repeat(40),CONFETTI_V2_READ_TOKEN:'r'.repeat(40),
          CONFETTI_V2_FULFILMENT_WIFI_URL:'https://offline.example.com/notify',
          CONFETTI_V2_FULFILMENT_WIFI_KEY:'k'.repeat(40),CONFETTI_V2_FULFILMENT_WIFI_TOKEN:'t'.repeat(40),
        }, async () => { throw Error('unexpected delivery'); });
        const hooked = new PostgresPaymentRepository(pool,confirmationHook(runtime));
        const signedWorker = new LivePaymentProcessor(inbox,hooked,events);
        const { publicKey,privateKey } = generateKeyPairSync('rsa',{modulusLength:2048});
        const encoded = (v:unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
        const signed = async (data:object) => {
          const input = `${encoded({alg:'RS256'})}.${encoded({data})}`;
          const payload = verifyLagoSignature(`${input}.${sign('RSA-SHA256',Buffer.from(input),privateKey).toString('base64url')}`,publicKey);
          assert.deepEqual(payload,data);
          await enqueue(payload as {webhook_type:string});
          return signedWorker.processPending();
        };
        const scope = {merchant:'spidmax-wifi',actorId:'offline',admin:true} as const;
        for (const patch of [{amount_cents:300},{payment_method:'mpesa'},{lago_id:'other-tx'},
          {metadata:{mpesa_product:'spidmax-cyber'}},{metadata:{mpesa_prefix:'CY'}},
          {metadata:{mpesa_prefix:'CY',mpesa_product:'spidmax-cyber'}}]) {
          const ref = randomUUID();
          const original = {...event,invoice:{...trusted,lago_id:ref},payment:{...event.payment,lago_id:randomUUID(),lago_payable_id:ref}};
          assert.equal((await signed(original)).created,1);
          const saved = await hooked.findByProviderReference(ref);
          assert.ok(saved);
          const body = parseBinding(scope,{kind:'wifi',accountId:randomUUID(),productId:randomUUID(),orderId:randomUUID(),amountMinor:200,currency:'KES'});
          assert.equal(await transaction(pool,tx => bind(tx,runtime.service!,scope,ref,body)),'queued');
          const state = async () => (await pool.query(`SELECT j.state,e.revoked_at IS NOT NULL AS revoked,
            EXISTS(SELECT 1 FROM confetti_v2.fulfilment_dispatchable d WHERE d.id=j.id) AS eligible
            FROM confetti_v2.fulfilment_outbox j JOIN confetti_v2.fulfilment_evidence e USING(payment_id)
            WHERE j.payment_id=$1`,[saved.id])).rows[0];
          assert.deepEqual(await state(),{state:'queued',revoked:false,eligible:true});
          if ('amount_cents' in patch) {
            const contradictory = {...original,payment:{...original.payment,amount_cents:300}};
            await inbox.enqueue({provider:'lago',webhookType:original.webhook_type,payload:contradictory,uniqueKey:'digest-mismatch'});
            assert.equal((await signedWorker.processPending()).ignored,1);
            assert.equal((await signed({...original,payment:{...contradictory.payment,lago_payable_id:'unrelated'}})).ignored,1);
            assert.equal((await signed({webhook_type:'payment.succeeded',payment:{lago_payable_id:ref,payment_status:'succeeded',amount_cents:200}})).ignored,1);
            assert.deepEqual(await state(),{state:'queued',revoked:false,eligible:true});
            assert.deepEqual(await binding(ref),{business:'spidmax-wifi',source:'metadata'});
          }
          const result = await signed({...original,payment:{...original.payment,...patch}});
          assert.equal(result.errors,0);
          if (!('metadata' in patch)) assert.equal(result.ignored,1);
          assert.deepEqual(await state(),{state:'dead',revoked:true,eligible:false});
          assert.deepEqual(await binding(ref),{business:null,source:'conflict'});
          assert.deepEqual(await hooked.findByProviderReference(ref),saved);
          assert.equal((await pool.query('SELECT provider_transaction FROM confetti_v2.payments WHERE id=$1',[saved.id])).rows[0].provider_transaction,original.payment.lago_id);
        }
        // Real signed duplicates, not calls to the routing helper or the resolver.
        for (const kind of ['invoice','payment']) {
          const ref = randomUUID();
          const initial = {webhook_type:'invoice.payment_status_updated',invoice:{...trusted,lago_id:ref}};
          assert.equal((await signed(initial)).created,1);
          const saved = await hooked.findByProviderReference(ref);
          assert.ok(saved);
          const order = parseBinding(scope,{kind:'wifi',accountId:randomUUID(),productId:randomUUID(),orderId:randomUUID(),amountMinor:200,currency:'KES'});
          assert.equal(await transaction(pool,tx => bind(tx,runtime.service!,scope,ref,order)),'queued');
          const inspect = async () => (await pool.query(`SELECT j.id,j.state,e.inbox_id,e.provider_transaction,
              e.revoked_at IS NOT NULL AS revoked, d.id IS NOT NULL AS dispatchable
            FROM confetti_v2.fulfilment_evidence e JOIN confetti_v2.fulfilment_outbox j USING(payment_id)
            LEFT JOIN confetti_v2.fulfilment_dispatchable d ON d.id=j.id WHERE e.payment_id=$1`,[saved.id])).rows;
          const before = await inspect();
          assert.equal(before.length,1);
          assert.equal(before[0].provider_transaction,null);
          assert.equal(before[0].dispatchable,true);
          const {payment_method:unused,...methodless} = initial.invoice;
          assert.equal((await signed({...initial,invoice:methodless})).ignored,1);
          assert.deepEqual(await inspect(),before);
          const transactionId = randomUUID();
          const paymentOnly = {webhook_type:'payment.succeeded',payment:{...event.payment,lago_id:transactionId,lago_payable_id:ref}};
          assert.equal((await signed(paymentOnly)).duplicates,1);
          const enriched = {...before[0],provider_transaction:transactionId};
          assert.deepEqual(await inspect(),[enriched]);
          assert.deepEqual(await binding(ref),{business:'spidmax-wifi',source:'metadata'});
          assert.equal((await signed({...paymentOnly,retry:true})).duplicates,1);
          assert.deepEqual(await inspect(),[enriched]);
          const conflict = kind === 'invoice'
            ? {...initial,invoice:{...methodless,business_code:'CY'}}
            : {...paymentOnly,payment:{...paymentOnly.payment,payment_method:null,metadata:{merchant_code:'CY'}}};
          assert.equal((await signed(conflict)).ignored,1);
          assert.deepEqual(await inspect(),[{...enriched,state:'dead',revoked:true,dispatchable:false}]);
          assert.deepEqual(await binding(ref),{business:null,source:'conflict'});
          assert.deepEqual(await hooked.findByProviderReference(ref),saved);
        }
        const unbound = randomUUID();
        const {business_code:unused,...noCode} = trusted;
        assert.equal((await signed({webhook_type:'invoice.payment_status_updated',invoice:{...noCode,lago_id:unbound}})).created,1);
        assert.equal((await signed({webhook_type:'payment.succeeded',payment:{...event.payment,lago_id:randomUUID(),
          lago_payable_id:unbound,merchant_code:'WF'}})).duplicates,1);
        assert.equal(await binding(unbound),undefined);
        assert.equal((await pool.query('SELECT 1 FROM confetti_v2.fulfilment_evidence WHERE reference=$1',[unbound])).rowCount,0);
        assert.equal(await runtime.service!.runOne(),'idle');
      } finally { await app.close(); }
    } finally { process.chdir(previous); }
    const injected = new PostgresPaymentRepository(pool,confirmationHook({onSettlement:async()=>{throw new Error('rollback-test');}}));
    await assert.rejects(injected.upsertLivePayment({...tx,transaction:'tx-new',providerReference:'rollback'}),/rollback-test/);
    assert.equal(await repo.findByProviderReference('rollback'),null);
  } finally {
    await Promise.all([pool.end(),admin.end()]);
    if (started) pg('pg_ctl','-D',data,'-m','fast','-w','stop');
    rmSync(dir,{recursive:true,force:true});
  }
});
