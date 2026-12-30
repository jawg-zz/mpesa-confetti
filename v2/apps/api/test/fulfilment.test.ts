import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { Fulfilment, type Resolution } from '../src/fulfilment';
import { qualify } from '../src/fulfilment/eligibility';
import { publicIPv4, routes, type Job } from '../src/fulfilment/delivery';

const merchant = 'spidmax-wifi';
const p = { paymentId: randomUUID(), reference: 'invoice', amountMinor: 3200 };
const r: Resolution = {
  tenant: { status: 'matched', trusted: true, merchant, reference: p.reference },
  settlement: { verified: true, currency: 'KES', reference: p.reference, paidMinor: 3200, totalMinor: 3200 },
  match: { status: 'matched', trusted: true, merchant, kind: 'wifi', reference: p.reference,
    amountMinor: 3200, currency: 'KES', accountId: 'acct', orderId: 'order', productId: 'plan' },
};
const key = 'test'.repeat(10);
const env = { CONFETTI_V2_FULFILMENT_ENABLED: 'true', CONFETTI_V2_FULFILMENT_WIFI_KEY: key,
  CONFETTI_V2_FULFILMENT_WIFI_URL: 'https://wifi.example.com/activate' };
const job: Job = { id: randomUUID(), merchant, action: 'wifi.activate', payment_id: p.paymentId,
  account_id: 'acct', match_id: 'order', product_id: 'plan', attempts: 1, lease_token: randomUUID() };
function fake(handler: (sql: string, params: unknown[]) => unknown) {
  return { query: async (sql: string, params: unknown[]) => handler(sql, params) } as unknown as Pool & PoolClient;
}

test('only trusted, matched, full canonical settlements qualify', () => {
  assert.equal(qualify(p,r)?.action, 'wifi.activate');
  for (const bad of [null, { tenant: { ...r.tenant, status: 'ambiguous' } },
    { tenant: { ...r.tenant, reference: 'other' } }, { tenant: { ...r.tenant, trusted: false } }, { tenant: { ...r.tenant, merchant: 'spidmax-cyber' } },
    ...[{ paidMinor: 3000 }, { totalMinor: 4000 }, { verified: false }, { currency: 'USD' }, { reference: 'other' }]
      .map(patch => ({ settlement: { ...r.settlement, ...patch } })),
    ...[{ status: 'unmatched' }, { trusted: false }, { reference: 'other' }, { amountMinor: 100 }, { accountId: '' },
      { accountId: 'name@example.com' }, { kind: 'subscription' }, { orderId: null }, { productId: '' }]
      .map(patch => ({ match: { ...r.match, ...patch } }))]) {
    assert.equal(qualify(p, bad && { ...r, ...bad } as Resolution), null);
  }
});

test('cyber requires explicit subscription order/product; wallet needs an existing credit', () => {
  const cyber = { tenant: { ...r.tenant, merchant: 'spidmax-cyber' }, settlement: r.settlement,
    match: { ...r.match, merchant: 'spidmax-cyber', kind: 'subscription' } } as Resolution;
  assert.equal(qualify(p,cyber)?.action, 'subscription.entitle');
  for (const patch of [{ productId: undefined }, { orderId: undefined }])
    assert.equal(qualify(p,{ ...cyber, match: { ...cyber.match, ...patch } } as Resolution), null);
  const wallet = { tenant: { ...r.tenant, merchant: 'spidmax-wallet' }, settlement: r.settlement,
    match: { ...r.match, merchant: 'spidmax-wallet', kind: 'lago-topup', creditId: 'posted', credited: true } } as Resolution;
  assert.equal(qualify(p,wallet)?.action, 'wallet.credited_notice');
  assert.equal(qualify(p,{ ...wallet, match: { ...wallet.match, credited: false } } as unknown as Resolution), null);
});

test('disabled by default, rejects unsafe configured routes and non-public DNS answers', async () => {
  const db = fake(() => assert.fail());
  const service = new Fulfilment(db, async () => r);
  assert.equal(await service.enqueue(db,p.paymentId),'disabled');
  assert.equal(await service.runOne(),'disabled');
  for (const url of ['http://bad.com','https://localhost','https://127.0.0.1','https://x.local',
    'https://a:b@bad.com','https://bad.com?q=1','https://bad.com:8443','https://bad.com/#here'])
    assert.throws(() => routes({ ...env, CONFETTI_V2_FULFILMENT_WIFI_URL: url }));
  assert.throws(() => routes({ ...env, CONFETTI_V2_FULFILMENT_WIFI_KEY: 'short' }));
  for (const ip of ['127.0.0.1','169.254.169.254','10.0.0.1','172.16.2.1','192.168.0.5','::1','100.64.0.1'])
    assert.equal(publicIPv4(ip), false);
  assert.equal(publicIPv4('8.8.8.8'),true);
});

test('enqueue on caller transaction excludes simulations; immutable duplicate vs conflicting account', async () => {
  let eligible = false, match = r, inserted: unknown[] | undefined;
  const db = fake((sql,args) => {
    if (sql.includes('FROM confetti_v2.payments')) {
      assert.match(sql,/status='succeeded' AND NOT is_simulated AND currency='KES'/);
      assert.match(sql,/first_confirmed_at IS NOT NULL/);
      return { rows: eligible ? [{ id: p.paymentId, provider_reference: p.reference, amount_minor: '3200' }] : [] };
    }
    if (sql.includes('INSERT INTO')) {
      assert.match(sql,/ON CONFLICT \(payment_id\) DO NOTHING/);
      if (inserted) return { rowCount: 0 };
      inserted = args.slice(0,6); return { rowCount: 1 };
    }
    return { rowCount: Number(args.every((v,i) => v === inserted![i])) };
  });
  const service = new Fulfilment(db,async (tx,canonical) => {
    assert.equal(tx, db); assert.deepEqual(canonical,p); assert.ok(eligible); return match;
  },env);
  assert.equal(await service.enqueue(db,p.paymentId),'blocked');
  eligible = true;
  assert.equal(await service.enqueue(db,p.paymentId),'queued');
  assert.equal(await service.enqueue(db,p.paymentId),'duplicate');
  match = { ...r, match: { ...r.match, accountId: 'different' } };
  assert.equal(await service.enqueue(db,p.paymentId),'conflict');
});

test('signed allowlisted body, stable ID on retries, 3xx failure, backoff, dead letters and stale fence', async () => {
  const results = [302, 503, 204, 0, 200];
  const updates: unknown[][] = [];
  let sent = 0;
  const db = fake((sql,args) => {
    if (sql.includes('WITH candidate')) {
      assert.match(sql,/FOR UPDATE SKIP LOCKED/);
      return { rows: [{ ...job, attempts: [1,2,3,6,1][sent], payer: 'never', url: 'https://bad.com' }] };
    }
    if (sql.includes('SET state=$3')) {
      assert.match(sql,/lease_token=\$2 AND state='leased' AND lease_until>clock_timestamp/);
      assert.equal(args[1],job.lease_token); updates.push(args.slice(2)); return { rowCount: sent === 5 ? 0 : 1 };
    }
    assert.match(sql,/last_error='lease_expired'/); return {};
  });
  const service = new Fulfilment(db,async () => r,env,async (url,body,h,signal) => {
    const result = results[sent++];
    assert.equal(url,env.CONFETTI_V2_FULFILMENT_WIFI_URL);
    assert.ok(signal instanceof AbortSignal);
    assert.equal(h['Idempotency-Key'],job.id);
    assert.deepEqual(JSON.parse(body),{ version:1,id:job.id,merchant,action:job.action,paymentId:p.paymentId,
      accountId:'acct',orderId:'order',productId:'plan' });
    assert.equal(h['X-Confetti-Signature'],'v1='+createHmac('sha256',key).update(`${h['X-Confetti-Timestamp']}.${body}`).digest('hex'));
    if (!result) throw Error('private remote details');
    return result;
  });
  for (const state of ['queued','queued','delivered','dead','stale']) assert.equal(await service.runOne(),state);
  assert.deepEqual(updates,[['queued','http',30],['queued','http',60],['delivered',null,0],['dead','transport',0],['delivered',null,0]]);
});

test('admin reads and dead-only retries scoped and audited in same SQL, including misses', async () => {
  const scope = { admin: true, actorId: 'staff', merchant } as const;
  const db = fake((sql,args) => {
    assert.match(sql,/WHERE id=\$1 AND merchant=\$2/);
    assert.match(sql,/INSERT INTO confetti_v2.fulfilment_admin_audit/);
    assert.equal(args[2],scope.actorId);
    if (args[3] === 'retry') { assert.match(sql,/state='dead'/); assert.equal(args[4],true); }
    return { rows: args[1] === merchant ? [{ id: job.id }] : [] };
  });
  const service = new Fulfilment(db,async () => r,env);
  assert.equal(await service.status({ ...scope, merchant:'spidmax-wallet' },job.id),null);
  assert.equal((await service.retry(scope,job.id))?.id,job.id);
  await assert.rejects(service.retry({ ...scope, admin:false } as unknown as typeof scope,job.id),/forbidden/);
});

test('wallet sends only a posted-credit notice, never value or a credit instruction', async () => {
  const db = fake(sql => sql.includes('WITH candidate') ? { rows: [{ ...job, merchant: 'spidmax-wallet',
    action: 'wallet.credited_notice', match_id: 'posted', product_id: null, amount_minor: 3200 }] } : { rowCount: 1 });
  let payload: unknown;
  const service = new Fulfilment(db,async () => null, { ...env,
    CONFETTI_V2_FULFILMENT_WALLET_URL: 'https://wallet.example.com/notices',
    CONFETTI_V2_FULFILMENT_WALLET_KEY: 'wallet'.repeat(8) }, async (_url,body) => {
    payload = JSON.parse(body); return 202;
  });
  assert.equal(await service.runOne(),'delivered');
  assert.deepEqual(payload,{ version:1,id:job.id,merchant:'spidmax-wallet',action:'wallet.credited_notice',
    paymentId:p.paymentId,accountId:'acct',lagoCreditId:'posted' });
});
