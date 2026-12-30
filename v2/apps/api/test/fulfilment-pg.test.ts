import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { Pool } from 'pg';
import { verifyLagoSignature } from '../src/webhooks/lago-signature';
import { PostgresWebhookInboxRepository } from '../src/webhooks/postgres.repository';
import { PostgresPaymentRepository } from '../src/payments/postgres.repository';
import { confirmationHook } from '../src/payments/confirmation-hook';
import { LivePaymentProcessor } from '../src/payments/live-payment.processor';
import { applyV2Migrations } from '../src/payments/migrations';
import { transaction } from '../src/operations/store';
import { deriveUniqueKey } from '../src/webhooks/repository';
import { FulfilmentRuntime, FulfilmentController } from '../src/fulfilment/nest';
import { bind, parseBinding } from '../src/fulfilment/binding';

const bin = process.env.FULFILMENT_TEST_PG_BIN;
const wifi = 'spidmax-wifi';
const token = 'offline-wifi'.repeat(4);
const env = { CONFETTI_V2_TRUST_PROXY_HOPS:'0', NODE_ENV:'production', CONFETTI_V2_REAL_PAYMENTS:'true', CONFETTI_V2_OPERATIONS_ENABLED:'true',
  CONFETTI_V2_FULFILMENT_ENABLED:'true', CONFETTI_V2_ADMIN_TOKEN:'offline-admin'.repeat(4),
  CONFETTI_V2_FULFILMENT_WIFI_URL:'https://wifi.example.com/activate', CONFETTI_V2_FULFILMENT_WIFI_KEY:'abc'.repeat(12), CONFETTI_V2_FULFILMENT_WIFI_TOKEN:token,
  CONFETTI_V2_FULFILMENT_WALLET_URL:'https://wallet.example.com/notify', CONFETTI_V2_FULFILMENT_WALLET_KEY:'def'.repeat(12), CONFETTI_V2_FULFILMENT_WALLET_TOKEN:'offline-wallet'.repeat(4),
  CONFETTI_V2_FULFILMENT_CYBER_URL:'https://cyber.example.com/subscribe', CONFETTI_V2_FULFILMENT_CYBER_KEY:'ghi'.repeat(12), CONFETTI_V2_FULFILMENT_CYBER_TOKEN:'offline-cyber'.repeat(4) };
const order = () => ({ kind:'wifi', orderId:randomUUID(), accountId:randomUUID(), productId:randomUUID(), currency:'KES', amountMinor:500 });

test('PG16: isolated fulfilment transactions and authenticated server endpoints', { skip: !bin }, async t => {
  const dir = mkdtempSync('/tmp/fulfilment-pg-');
  const pg = (cmd:string,...args:string[]) => execFileSync(`${bin}/${cmd}`,args,{ env:{ PATH:'/usr/bin:/bin', LANG:'C', LD_LIBRARY_PATH:`${bin}/../lib` }, stdio:'pipe' });
  let started = false;
  const pool = new Pool({ host:dir, port:5432, user:'postgres', database:'postgres', max:8, statement_timeout:5000 });
  try {
    pg('initdb','-D',`${dir}/data`,'--no-sync','-U','postgres','-A','trust','-E','UTF8','--locale=C');
    pg('pg_ctl','-D',`${dir}/data`,'-l',`${dir}/postgres.log`,'-o',`-h '' -k ${dir} -p 5432`,'-w','start'); started = true;
    assert.equal((await pool.query('SHOW listen_addresses')).rows[0].listen_addresses,'');
    assert.match((await pool.query('SHOW server_version')).rows[0].server_version,/^16\./);
    await applyV2Migrations(pool,'../../database/migrations');
    await applyV2Migrations(pool,'../../database/migrations');
    const sent: Record<string,string>[] = [];
    let response = 204;
    const runtime = new FulfilmentRuntime(pool,env,async (_url,body) => { sent.push(JSON.parse(body)); return response; });
    const service = runtime.service!, controller = new FulfilmentController(runtime);
    function req(slug:string, credential:string, headers = {}) {
      return { method:'POST', params:{merchant:slug}, headers:{ authorization:`Bearer ${env.CONFETTI_V2_ADMIN_TOKEN}`,
        'x-fulfilment-token':credential, 'content-type':'application/json', ...headers }, socket:{remoteAddress:'127.0.0.1'} } as any;
    }
    const scope = await runtime.authorize(req(wifi,token));
    const cyber = await runtime.authorize(req('spidmax-cyber',env.CONFETTI_V2_FULFILMENT_CYBER_TOKEN));
    const wallet = await runtime.authorize(req('spidmax-wallet',env.CONFETTI_V2_FULFILMENT_WALLET_TOKEN));
    const fixture = async (code='WF', patch = {}, flags = { simulated:false, invalidKey:false }) => {
      const id = randomUUID(), reference = randomUUID();
      const event = { webhook_type:'invoice.payment_status_updated', invoice:{ lago_id:reference, status:'finalized',
        payment_status:'succeeded', total_paid_amount_cents:500,total_amount_cents:500, currency:'KES', method:'mpesa',
        invoice_type:code==='WL'?'credit':'subscription', metadata:{business_code:code}, ...patch } };
      await pool.query(`INSERT INTO confetti_v2.payments(id,status,method,amount_minor,is_simulated,provider_reference,first_confirmed_at,confirmation_source)
        VALUES($1,'succeeded','mpesa',500,$2,$3,now(),'webhook')`,[id,flags.simulated,reference]);
      const { rows:[row] } = await pool.query(`INSERT INTO confetti_v2.webhook_inbox(provider,unique_key,webhook_type,payload,locked_at)
        VALUES('lago',$1,$2,$3,now()) RETURNING id`,[flags.invalidKey?'wrong':deriveUniqueKey(event),event.webhook_type,event]);
      return {id,reference,inboxId:row.id, capture:() => transaction(pool,tx => runtime.onSettlement(tx,id,row.id))};
    };
    const jobFor = async (id:string) => (await pool.query('SELECT * FROM confetti_v2.fulfilment_outbox WHERE payment_id=$1',[id])).rows[0];
    await t.test('tenant credential + admin, browser rejection and strict UUID-only input', async () => {
      for (const request of [req('spidmax-cyber',token),req(wifi,token,{origin:'https://example.com'}),req(wifi,token,{authorization:'Bearer wrong'}),req(wifi,token,{cookie:'x'})])
        await assert.rejects(runtime.authorize(request),/Unauthorized/);
      for (const patch of [{payer:'name'},{ accountId:'254700000000' },{ productId:null },{ kind:'subscription' },{ url:'https://example.com' }])
        assert.throws(() => parseBinding(scope,{...order(),...patch}));
      assert.throws(() => new FulfilmentRuntime(pool,{...env,NODE_ENV:'staging'}));
      assert.equal(await new FulfilmentRuntime(null).onSettlement(null as any,'ignored'),'disabled');
    });
    await t.test('manual, partial, simulated, ambiguous, unverified and historical rows cannot bind', async () => {
      const bad = [await fixture('WF',{total_paid_amount_cents:490}),await fixture('WF',{merchant_code:'CY'}),
        await fixture('WF',{}, {simulated:true,invalidKey:false}), await fixture('WF',{}, {simulated:false,invalidKey:true}),
        await fixture('WF',{metadata:{}}),await fixture(),await fixture()];
      await pool.query(`INSERT INTO confetti_v2.ops_binding VALUES($1,$2,'manual')`,[bad[5].id,wifi]);
      await pool.query('UPDATE confetti_v2.webhook_inbox SET processed_at=now() WHERE id=$1',[bad[6].inboxId]);
      for (const f of bad) {
        assert.equal(await f.capture(),'blocked');
        await assert.rejects(controller.bind({scope,body:order()} as any,f.reference),/Not Found/);
      }
      assert.equal((await pool.query('SELECT * FROM confetti_v2.fulfilment_evidence')).rowCount,0);
    });
    await t.test('offline RS256 verified event through inbox, processor and repository hook', async () => {
      const {publicKey,privateKey} = generateKeyPairSync('rsa',{modulusLength:2048});
      const reference = randomUUID();
      const event = { webhook_type:'invoice.payment_status_updated',invoice:{ lago_id:reference,status:'finalized',
        payment_status:'succeeded',currency:'KES',method:'mpesa',business_code:'WF',total_paid_amount_cents:500,total_amount_cents:500 } };
      const encoded = (value:unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const input = `${encoded({alg:'RS256'})}.${encoded({data:event})}`;
      const jwt = `${input}.${sign('RSA-SHA256',Buffer.from(input),privateKey).toString('base64url')}`;
      const payload = verifyLagoSignature(jwt,publicKey);
      assert.deepEqual(payload,event);
      const inbox = new PostgresWebhookInboxRepository(pool);
      await inbox.enqueue({provider:'lago',webhookType:event.webhook_type,payload});
      const repo = new PostgresPaymentRepository(pool,confirmationHook(runtime));
      const processor = new LivePaymentProcessor(inbox,repo,{publish(){}} as never);
      assert.equal((await processor.processPending()).errors,0);
      const payment = await repo.findByProviderReference(reference);
      assert.ok(payment);
      assert.equal((await pool.query('SELECT * FROM confetti_v2.fulfilment_evidence WHERE payment_id=$1',[payment.id])).rowCount,1);
      assert.equal(await jobFor(payment.id),undefined);
    });
    await t.test('capture rollback, bind rollback and concurrent duplicate enqueue', async () => {
      const f = await fixture(), body = order();
      await assert.rejects(transaction(pool,async tx => { await runtime.onSettlement(tx,f.id,f.inboxId); throw Error('rollback'); }),/rollback/);
      assert.equal((await pool.query('SELECT * FROM confetti_v2.fulfilment_evidence WHERE payment_id=$1',[f.id])).rowCount,0);
      await f.capture();
      await assert.rejects(transaction(pool,async tx => {
        assert.equal(await bind(tx,service,scope,f.reference,parseBinding(scope,body)),'queued'); throw Error('rollback');
      }),/rollback/);
      assert.equal(await jobFor(f.id),undefined);
      const outcomes = await Promise.all(Array.from({length:4},() => controller.bind({scope,body} as any,f.reference)));
      assert.deepEqual(outcomes.map(o=>o.outcome).sort(),['duplicate','duplicate','duplicate','queued']);
      assert.deepEqual(await Promise.all([f.capture(),f.capture()]),['duplicate','duplicate']);
      const job = await jobFor(f.id);
      assert.equal((await service.list(scope)).length,1); assert.deepEqual(await service.list(cyber),[]);
      assert.equal(await service.status(cyber,job.id),null);
      assert.equal((await service.status(scope,job.id))?.state,'queued');
      assert.deepEqual((await Promise.all([service.runOne(),service.runOne()])).sort(),['delivered','idle']);
      assert.equal(sent.length,1);
    });
    await t.test('real confirmation hook: transaction enrichment in either order preserves signed identity and queued job', async () => {
      const repo = new PostgresPaymentRepository(pool,confirmationHook(runtime));
      for (const mode of ['invoice-first','payment-first','poll','reconciliation','revoked'] as const) {
        const ref = randomUUID(), txId = randomUUID();
        const base = { providerReference:ref, method:'mpesa', amountMinor:500, status:'succeeded' } as const;
        const webhook = async (withTransaction:boolean) => {
          const event = { webhook_type:withTransaction ? 'payment.succeeded' : 'invoice.payment_status_updated',
            invoice:{ lago_id:ref, status:'finalized', payment_status:'succeeded', currency:'KES', method:'mpesa',
              total_amount_cents:500, total_paid_amount_cents:500, business_code:'WF' },
            ...(withTransaction ? {payment:{ lago_id:txId,lago_payable_id:ref,amount_cents:500,
              amount_currency:'KES',payment_status:'succeeded',payment_method:'mpesa' }} : {}) };
          const { rows:[row] } = await pool.query(`INSERT INTO confetti_v2.webhook_inbox(provider,unique_key,webhook_type,payload,locked_at)
            VALUES('lago',$1,$2,$3,now()) RETURNING id`,[deriveUniqueKey(event),event.webhook_type,event]);
          return repo.upsertLivePayment({...base,source:'webhook',inboxId:row.id,transaction:withTransaction ? txId : undefined});
        };
        const { payment:{id} } = await webhook(mode==='payment-first');
        const evidence = async () => (await pool.query('SELECT * FROM confetti_v2.fulfilment_evidence WHERE payment_id=$1',[id])).rows[0];
        const before = await evidence();
        assert.equal(before.provider_transaction,mode==='payment-first' ? txId : null);
        await controller.bind({scope,body:order()} as any,ref);
        const job = await jobFor(id);
        if (mode==='revoked') await controller.revoke({scope,body:{}} as any,ref);
        if (mode==='poll' || mode==='reconciliation') await repo.upsertLivePayment({...base,source:mode,transaction:txId});
        else await webhook(mode!=='payment-first');
        const after = await evidence();
        if (mode==='revoked') {
          assert.ok(after.revoked_at); assert.equal(after.provider_transaction,null);
          assert.equal((await jobFor(id)).state,'dead'); assert.equal(await service.retry(scope,job.id),null);
          assert.equal(await service.runOne(),'idle'); continue;
        }
        assert.deepEqual(after,{...before,provider_transaction:txId});
        await assert.rejects(repo.upsertLivePayment({...base,source:'poll',transaction:randomUUID()}),/settlement-conflict/);
        await assert.rejects(repo.upsertLivePayment({...base,source:'poll',amountMinor:501,transaction:txId}),/settlement-conflict/);
        assert.deepEqual(await evidence(),after);
        assert.equal((await jobFor(id)).id,job.id);
        assert.equal(await service.runOne(),'delivered'); assert.equal(sent.at(-1)?.id,job.id);
        assert.equal(await service.runOne(),'idle');
      }
    });
    await t.test('retry backoff, expired lease recovery, stale worker fencing and audited dead retry', async () => {
      const f = await fixture(); await f.capture(); await controller.bind({scope,body:order()} as any,f.reference);
      response = 503; assert.equal(await service.runOne(),'queued'); assert.equal(await service.runOne(),'idle');
      const job = await jobFor(f.id); assert.equal(job.last_error,'http');
      const expire = (n:number) => pool.query(`UPDATE confetti_v2.fulfilment_outbox SET state='leased',lease_token=$2,
        lease_until=now()-interval '1 second',attempts=$3 WHERE id=$1`,[job.id,randomUUID(),n]);
      await expire(1); response = 204;
      const slow = new FulfilmentRuntime(pool,env,async () => { await expire(2); assert.equal(await service.runOne(),'delivered'); return 500; });
      assert.equal(await slow.service!.runOne(),'stale'); assert.equal((await jobFor(f.id)).state,'delivered');
      await expire(6); assert.equal(await service.runOne(),'idle'); assert.equal((await jobFor(f.id)).state,'dead');
      assert.equal(await service.retry(cyber,job.id),null); assert.equal((await service.retry(scope,job.id))?.attempts,0);
      assert.equal(await service.runOne(),'delivered'); assert.equal(sent.at(-1)?.id,job.id);
      assert.equal((await pool.query(`SELECT * FROM confetti_v2.fulfilment_admin_audit WHERE operation='retry' AND job_id=$1`,[job.id])).rowCount,2);
    });
    await t.test('conflict, revocation and manual reassignment fence queued work', async () => {
      for (const mode of ['conflict','revoke','manual']) {
        const f = await fixture(), body = order(); await f.capture(); await controller.bind({scope,body} as any,f.reference);
        if (mode==='manual') {
          await pool.query(`UPDATE confetti_v2.ops_binding SET source='manual' WHERE payment_id=$1`,[f.id]);
          assert.equal(await service.status(scope,(await jobFor(f.id)).id),null);
        }
        else if (mode==='revoke') await controller.revoke({scope,body:{}} as any,f.reference);
        else await assert.rejects(controller.bind({scope,body:order()} as any,f.reference),/Conflict/);
        await assert.rejects(controller.bind({scope,body} as any,f.reference));
        assert.equal(await service.runOne(),'idle'); assert.equal(await service.retry(scope,(await jobFor(f.id)).id),null);
      }
    });
    await t.test('posted wallet and explicit cyber order dispatch only to their own action', async () => {
      for (const [code,tenant,body,action] of [['WL',wallet,{ kind:'lago-credit-posted',currency:'KES',amountMinor:500,
        accountId:randomUUID(),postedCreditId:randomUUID() },'wallet.credited_notice'],['CY',cyber,{ ...order(),kind:'subscription' },'subscription.entitle']] as const) {
        const f = await fixture(code); await f.capture();
        await assert.rejects(controller.bind({scope,body:order()} as any,f.reference),/Not Found/);
        await controller.bind({scope:tenant,body} as any,f.reference);
        assert.equal(await service.runOne(),'delivered'); assert.equal(sent.at(-1)?.action,action); assert.equal(sent.at(-1)?.amountMinor,undefined);
      }
    });
  } finally {
    await pool.end();
    if (started) pg('pg_ctl','-D',`${dir}/data`,'-m','immediate','-w','stop');
    rmSync(dir,{recursive:true,force:true});
  }
});
