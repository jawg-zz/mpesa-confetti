import { it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { applyV2Migrations } from '../src/payments/migrations';
import { DeliveryStore } from '../src/payments/delivery-store';
import { deliveryHealth } from '../src/payments/delivery-health';
import { assess } from '../../../scripts/delivery-check.mjs';

const bin = process.env.CONFETTI_DELIVERY_PG_BIN;
it('PG16: progress cannot refresh completion; outbox alarms follow dispatch fences and deadlines', {skip: !bin}, async () => {
  if (!bin) return;
  const dir = mkdtempSync(join(tmpdir(), 'monitor-pg-'));
  const data = join(dir, 'data');
  const env = { PATH: process.env.PATH, LD_LIBRARY_PATH: join(bin,'../lib'), LC_ALL:'C' };
  const pg = (app:string, ...args:string[]) => execFileSync(join(bin,app),args,{env,encoding:'utf8',timeout:30000});
  const pool = new Pool({ host:dir, port:5432, user:'monitor', database:'postgres' });
  let started = false;
  try {
    assert.match(pg('postgres','--version'),/PostgreSQL\) 16\./);
    pg('initdb','-D',data,'-U','monitor','--auth=trust','--encoding=UTF8','--no-locale');
    pg('pg_ctl','-D',data,'-l',join(dir,'pg.log'),'-o',`-h '' -k ${dir} -p 5432`,'-w','start');
    started = true;
    await applyV2Migrations(pool,fileURLToPath(new URL('../../../database/migrations/',import.meta.url)));
    const store = new DeliveryStore(pool);
    const enabled = { CONFETTI_V2_FULFILMENT_ENABLED:'true', CONFETTI_V2_FULFILMENT_WALLET_URL:'https://private.invalid',
      CONFETTI_V2_FULFILMENT_WALLET_KEY:'x'.repeat(32) };
    const report = async (config:NodeJS.ProcessEnv = enabled) => ({...await deliveryHealth(store,true,config), readProtected:true});
    const alarms = async () => assess(await report(),true);
    await store.finish(await store.checkpoint(),5,'progress');
    assert.deepEqual(await alarms(),['scan-incomplete']);
    await store.finish(await store.checkpoint(),1,'complete');
    assert.deepEqual(await alarms(),[]);
    await pool.query(`UPDATE confetti_v2.delivery_scan SET last_complete=now()-interval '25 hours'`);
    for (const page of [5,7,9]) await store.finish(await store.checkpoint(),page,'progress');
    const scan = (await report()).reconciliation!;
    assert.ok(scan.ageSeconds < 900 && scan.completeAgeSeconds >= 86400);
    assert.deepEqual(await alarms(),['scan-incomplete']);
    await store.finish(await store.checkpoint(),1,'complete');
    await pool.query(`
      INSERT INTO confetti_v2.payments(id,status,method,amount_minor,is_simulated,provider_reference,created_at,first_confirmed_at,confirmation_source)
        VALUES(gen_random_uuid(),'succeeded','mpesa',200,false,'private-reference',now(),now(),'webhook');
      INSERT INTO confetti_v2.webhook_inbox(provider,unique_key,payload,processed_at) VALUES('lago','private-key','{}',now());
      INSERT INTO confetti_v2.ops_binding SELECT id,'spidmax-wallet','metadata' FROM confetti_v2.payments;
      INSERT INTO confetti_v2.fulfilment_evidence(payment_id,inbox_id,inbox_key,reference,merchant,amount_minor,method)
        SELECT p.id,i.id,i.unique_key,p.provider_reference,'spidmax-wallet',200,'mpesa'
        FROM confetti_v2.payments p CROSS JOIN confetti_v2.webhook_inbox i;
      INSERT INTO confetti_v2.fulfilment_match(payment_id,merchant,account_id,match_id)
        SELECT id,'spidmax-wallet',gen_random_uuid(),gen_random_uuid() FROM confetti_v2.payments;
      INSERT INTO confetti_v2.fulfilment_outbox(id,payment_id,merchant,action,account_id,match_id,due_at)
        SELECT gen_random_uuid(),payment_id,merchant,'wallet.credited_notice',account_id,match_id,now()-interval '3 minutes'
        FROM confetti_v2.fulfilment_match;`);
    assert.deepEqual(await alarms(),['outbox-overdue']);
    const change = (sql:string) => pool.query('UPDATE confetti_v2.fulfilment_outbox SET '+sql);
    await change(`state='leased',lease_token=gen_random_uuid(),lease_until=now()+interval '30 seconds'`);
    assert.deepEqual(await alarms(),[]);
    await change(`lease_until=now()-interval '3 minutes'`);
    assert.deepEqual(await alarms(),['outbox-overdue']);
    await change(`state='queued',lease_token=NULL,lease_until=NULL,due_at=now()+interval '1 hour'`);
    assert.deepEqual(await alarms(),[]);
    await pool.query(`UPDATE confetti_v2.fulfilment_evidence SET revoked_at=now()`);
    assert.deepEqual(await alarms(),['outbox-excluded']);
    await change(`state='dead',last_error='transport'`);
    assert.deepEqual(await alarms(),['outbox-dead']);
    assert.deepEqual((await report({})).outbox,{enabled:false});
    assert.deepEqual(assess(await report({}),true),[]);
    assert.doesNotMatch(JSON.stringify(await report()),/private|spidmax-wallet|transport/);
    await change(`state='delivered'`);
    assert.deepEqual(await alarms(),[]);
  } finally {
    await pool.end();
    if (started) pg('pg_ctl','-D',data,'-m','fast','-w','stop');
    rmSync(dir,{recursive:true,force:true});
  }
});
