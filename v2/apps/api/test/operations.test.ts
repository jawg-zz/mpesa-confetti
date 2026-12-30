import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { Pool } from 'pg';
import { activation, bindTrustedMetadata, browserWrite } from '../src/operations';
import { transaction, secret } from '../src/operations/store';
import { cookie, session } from '../src/operations/accounts';
import { csvCell, payments, report, verify } from '../src/operations/reporting';

const origin = 'https://operations.invalid';
const env = {CONFETTI_V2_OPERATIONS_ENABLED:'true',CONFETTI_V2_OPERATIONS_ORIGIN:origin,
  CONFETTI_V2_ADMIN_TOKEN:secret(),CONFETTI_V2_READ_TOKEN:secret(),CONFETTI_V2_TRUST_PROXY_HOPS:'0'};
const browser = {origin,'x-confetti-intent':'operations','content-type':'application/json'};
const cyber = 'spidmax-cyber', wifi = 'spidmax-wifi';

test('activation is opt-in, rejects open/weak/shared credentials and unsafe origins',() => {
  assert.equal(activation({}),null);
  assert.equal(activation(env),origin);
  for (const token of ['', 'short',env.CONFETTI_V2_ADMIN_TOKEN]) assert.throws(() => activation({...env,CONFETTI_V2_READ_TOKEN:token}));
  for (const value of ['http://example.org',origin+'/path']) assert.throws(() => activation({...env,CONFETTI_V2_OPERATIONS_ORIGIN:value}));
});
test('cookie and CSRF constraints; quote spreadsheet cells',() => {
  const header = cookie(secret());
  assert.match(header,/; Path=\/; HttpOnly; Secure; SameSite=Strict;/);
  assert.equal(session(header).length,32);
  assert.throws(() => session(`${header}; ${header}`));
  assert.throws(() => browserWrite({headers:{...browser,origin:'https://other.invalid'},body:{}},origin));
  assert.throws(() => browserWrite({headers:{origin},body:{}},origin));
  assert.equal(csvCell('\t=bad,"x"\n'),`"' =bad,""x"" "`);
});
test('unauthorized scopes fail before database queries',async () => {
  const db = {} as Pool;
  const actor = {id:randomUUID(),role:'cashier' as const,business:cyber,name:'cashier'};
  assert.throws(() => report(db,actor,{}),/Forbidden/);
  await assert.rejects(payments(db,actor,{business:wifi}),/Forbidden/);
  await assert.rejects(payments(db,actor,{from:'2026-02-30'}),/Bad Request/);
  await assert.rejects(verify(db,{...actor,role:'screen'},randomUUID()),/Forbidden/);
  await assert.rejects(payments(db,{...actor,role:'screen'},{customer:'x'}),/Forbidden/);
});

// Requires an empty disposable local cluster, not DATABASE_URL. Never contacts a gateway.
const host = process.env.CONFETTI_OPS_TEST_SOCKET;
test('PostgreSQL and Nest: credentials, isolation, conflict, streams, shifts and audit',{skip:!host,timeout:30000},async t => {
  assert.match(host!,/^\/tmp\/ops-test-[a-zA-Z0-9]+$/);
  const pool = new Pool({host,port:5432,user:'postgres',database:'postgres'});
  t.after(async () => { await pool.end(); });
  assert.equal((await pool.query(`SELECT to_regnamespace('confetti_v2') AS existing`)).rows[0].existing,null);
  Object.assign(process.env,env,{NODE_ENV:'test',CONFETTI_V2_STORAGE:'postgres',
    DATABASE_URL:`postgresql://postgres@localhost:5432/postgres?host=${encodeURIComponent(host!)}`,
    CONFETTI_V2_REAL_PAYMENTS:'false',CONFETTI_V2_LAGO_SHADOW_WORKER:'false',CONFETTI_V2_FULFILMENT_ENABLED:'false'});
  const { AppModule } = await import('../src/module');
  const previous = process.cwd();
  process.chdir(resolve(__dirname,'../../..'));
  t.after(() => process.chdir(previous));
  const app = await NestFactory.create(AppModule,{logger:false,abortOnError:false});
  const socketPath = host+'/nest.sock';
  await app.listen(socketPath);
  let closed = false;
  t.after(async () => { if (!closed) await app.close(); });
  async function call(path: string, auth = '', body?: object, status = body ? 201 : 200, headers: Record<string,string> = browser) {
    const result = await new Promise<{status:number|undefined;raw:string;cookie:string;setCookies:string[]}>((resolve,reject) => {
      const r = request({socketPath,path:path.startsWith('/') ? path : '/operations/'+path,method:body?'POST':'GET',headers:{...headers,cookie:auth},agent:false},res => {
        let raw = '';
        const finish = () => resolve({raw,status:res.statusCode,setCookies:res.headers['set-cookie'] ?? [],cookie:res.headers['set-cookie']?.[0].split(';')[0] ?? ''});
        res.on('data',chunk => { raw+=chunk; if (path==='events' && raw.includes('\n\n')) { finish(); res.destroy(); } });
        res.on('end',finish);
      });
      r.on('error',reject); r.end(body && JSON.stringify(body));
    });
    assert.equal(result.status,status,`${path} returned ${result.status}`);
    return {...result,data:path.startsWith('export.csv') ? result.raw : JSON.parse(result.raw.replace(/^data: /,''))};
  }
  async function waitFor(condition: () => boolean) {
    const until = Date.now()+2000; // strictly before the five-second fallback
    while (!condition() && Date.now()<until) await delay(10);
    assert.ok(condition(),'expected immediate scoped SSE update');
  }
  async function live(auth: string) {
    const frames: Array<Array<{id:string}>> = [];
    let ended = false, pending = '';
    const req = request({socketPath,path:'/operations/events',headers:{cookie:auth},agent:false},res => {
      res.on('data',chunk => {
        pending += chunk;
        const parts = pending.split('\n\n');
        pending = parts.pop()!;
        for (const part of parts) frames.push(JSON.parse(part.replace(/^data: /,'')));
      });
      res.on('end',() => { ended = true; });
    });
    req.end();
    t.after(() => { req.destroy(); });
    await waitFor(() => frames.length === 1);
    return {frames,ended:() => ended,has:(id:string) => frames.at(-1)!.some(row => row.id===id)};
  }
  const legacy = `confetti_read=${env.CONFETTI_V2_READ_TOKEN}`;
  function clearedLegacy(headers: string[]) {
    assert.equal(headers.length,2);
    assert.match(headers[1],/^confetti_read=; .*Path=\/; Max-Age=0; .*Secure$/);
  }
  async function isolated(auth: string) {
    for (const path of ['/payments','/payments/events','/payments/'+randomUUID()]) {
      await call(path,auth,undefined,404,{authorization:`Bearer ${env.CONFETTI_V2_READ_TOKEN}`});
    }
    const result = await call('/access',auth,{token:env.CONFETTI_V2_READ_TOKEN},404);
    assert.deepEqual(result.setCookies,[]);
  }
  const admin = {authorization:`Bearer ${env.CONFETTI_V2_ADMIN_TOKEN}`,'content-type':'application/json'};
  await call('bootstrap','',{name:'Owner'},401,{'content-type':'application/json'});
  const bootstrap = (await call('bootstrap','',{name:'Owner'},201,admin)).data;
  await call('bootstrap','',{name:'Second'},409,admin);
  await call('login','',{code:bootstrap.code},403,{'content-type':'application/json'});
  const owner = (await call('login','',{code:bootstrap.code})).cookie;
  await call('login','',{code:bootstrap.code},401);
  await call('me','confetti_read='+env.CONFETTI_V2_READ_TOKEN,undefined,401);
  async function account(role: string,business = cyber) {
    const {id,code} = (await call('accounts',owner,{name:role,role,business})).data;
    const {cookie,setCookies} = await call('login',`${legacy}; ${owner}`,{code});
    clearedLegacy(setCookies);
    return {id,cookie};
  }
  const manager = await account('manager'), cashier = await account('cashier'), screen = await account('screen');
  const other = await account('manager',wifi);
  const add = async (codes: string[],amount: number,status='succeeded',date='2026-02-28T21:00:00Z',simulated=false) => {
    const id = randomUUID();
    await pool.query(`INSERT INTO confetti_v2.payments(id,status,method,amount_minor,payer_label,is_simulated,provider_reference,created_at)
      VALUES($1,$2,'mpesa',$3,'=same customer',$4,$5,coalesce($6::timestamptz,clock_timestamp()))`,[id,status,amount,simulated,id+'-ref',date || null]);
    if (codes.length) await transaction(pool,db => bindTrustedMetadata(db,id,id+'-ref',codes));
    return id;
  };
  const cy = await add(['CY'],1100), wf = await add(['WF'],2200), unknown = await add([],3300);
  const ambiguous = await add(['CY','WF'],4400);
  await add(['WL'],5500); await add(['CY'],6600,'pending'); await add([],7700,'succeeded','',true);
  assert.equal((await call('payments',owner)).data.length,6);
  assert.equal((await call('payments?business=unassigned',owner)).data.length,2);
  assert.equal((await call('payments',manager.cookie)).data.length,2);
  assert.equal((await call('payments?ref='+wf,manager.cookie)).data.length,0);
  assert.equal((await call('payments?customer=same&status=pending',manager.cookie)).data.length,1);
  assert.equal((await call('payments/'+cy,cashier.cookie)).data.id,cy);
  for (const id of [wf,unknown,ambiguous]) await call('payments/'+id,manager.cookie,undefined,404);
  for (const path of ['payments','report','export.csv']) await call(path+'?business='+wifi,manager.cookie,undefined,403);
  for (const path of ['accounts','audit','report','export.csv']) await call(path,cashier.cookie,undefined,403);
  for (const path of ['shifts','payments/'+cy,'payments?customer=same','report','export.csv']) await call(path,screen.cookie,undefined,403);
  await call('accounts',manager.cookie,{role:'owner',name:'bad'},403);
  await call('payments/'+wf+'/assign',manager.cookie,{business:cyber,reason:'bad'},403);
  const snapshot = (await call('events',screen.cookie)).data;
  assert.deepEqual(snapshot,(await call('payments',screen.cookie)).data);
  assert.deepEqual(Object.keys(snapshot[0]).sort(),['amountMinor','createdAt','currency','id','method','status']);
  assert.deepEqual(snapshot.map((row:any)=>row.id),[cy]);
  const totals = (await call('report?from=2026-03-01&to=2026-03-01&method=mpesa',manager.cookie)).data;
  assert.deepEqual(totals.trend,[{date:'2026-03-01',count:2,totalMinor:1100}]);
  assert.equal(totals.pending,1);
  assert.equal((await call('report?to=2026-02-28',manager.cookie)).data.count,0);
  const csv = (await call('export.csv',manager.cookie)).raw;
  assert.ok(csv.includes("'=same customer") && !csv.includes(wf));
  await transaction(pool,db => bindTrustedMetadata(db,cy,cy+'-ref',['WF']));
  await transaction(pool,db => bindTrustedMetadata(db,cy,cy+'-ref',['CY']));
  for (const actor of [manager,other]) await call('payments/'+cy,actor.cookie,undefined,404);
  await call('payments/'+cy+'/assign',owner,{business:wifi,reason:'reviewed invoice'});
  assert.equal((await call('payments/'+cy,other.cookie)).data.business,wifi);
  const secondScreen = await account('screen',wifi);
  const delayed = await add(['CY'],5678,'pending','2020-01-01T00:00:00Z');
  const [cyStream,wfStream] = await Promise.all([live(screen.cookie),live(secondScreen.cookie)]);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE query='LISTEN confetti_ops'")).rows[0].n,1);
  assert.equal(cyStream.has(delayed),false);
  await assert.rejects(transaction(pool,async db => {
    await db.query("UPDATE confetti_v2.payments SET status='succeeded' WHERE id=$1",[delayed]);
    throw new Error('rollback test');
  }),/rollback test/);
  await call('shifts/open',cashier.cookie,{});
  await call('shifts/open',cashier.cookie,{},409);
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN');
    await tx.query(`UPDATE confetti_v2.payments SET status='succeeded',first_confirmed_at=clock_timestamp(),
      provider_transaction='TXN-ONLY-123' WHERE id=$1`,[delayed]);
    await delay(80);
    assert.equal(cyStream.frames.length,1);
    await tx.query('COMMIT');
  } finally { tx.release(); }
  await waitFor(() => cyStream.has(delayed));
  assert.equal(wfStream.frames.length,1);
  assert.ok(!JSON.stringify(cyStream.frames).includes('TXN-ONLY-123'));
  const detail = (await call('payments/'+delayed,cashier.cookie)).data;
  assert.equal(detail.providerTransaction,'TXN-ONLY-123');
  assert.notEqual(detail.effectiveAt,detail.createdAt);
  assert.equal((await call('payments?ref=txn-only-123',manager.cookie)).data[0].id,delayed);
  assert.deepEqual((await call('payments?ref=TXN-ONLY',other.cookie)).data,[]);
  await call('payments?ref=TXN-ONLY',screen.cookie,undefined,403);
  assert.equal((await call('report?ref=TXN-ONLY&to=2020-01-01',manager.cookie)).data.count,0);
  await add(['CY'],1234,'succeeded','');
  await waitFor(() => cyStream.frames.length===3);
  assert.equal(wfStream.frames.length,1);
  const wifiNew = await add(['WF'],4321,'succeeded','');
  await waitFor(() => wfStream.has(wifiNew));
  assert.equal(cyStream.frames.length,3);
  assert.equal((await call('shifts/close',cashier.cookie,{})).data.report.totalMinor,6912);
  assert.equal((await call('shifts',other.cookie)).data.length,0);
  await pool.query(`UPDATE confetti_v2.payments SET settled_at='2020-02-01T21:00:00Z' WHERE id=$1`,[delayed]);
  const effective = (await call('payments/'+delayed,manager.cookie)).data;
  assert.equal(effective.createdAt,'2020-01-01T00:00:00.000Z');
  assert.equal(effective.effectiveAt,'2020-02-01T21:00:00.000Z');
  assert.deepEqual((await call('report?ref=txn-only&from=2020-02-02&to=2020-02-02',manager.cookie)).data.trend,
    [{date:'2020-02-02',count:1,totalMinor:5678}]);
  await call('payments/'+delayed+'/assign',owner,{business:wifi,reason:'correct business'});
  await waitFor(() => !cyStream.has(delayed) && wfStream.has(delayed));
  assert.ok(!JSON.stringify(wfStream.frames).includes('TXN-ONLY-123'));
  await call(`accounts/${screen.id}/revoke`,owner,{});
  await waitFor(cyStream.ended);
  assert.equal(wfStream.ended(),false);
  await call('payments',screen.cookie,undefined,401);
  await call(`accounts/${cashier.id}/code`,owner,{});
  await call('me',cashier.cookie,undefined,401);
  assert.ok((await call('audit',owner)).data.some((r:any)=>r.action==='assign' && r.actorId===bootstrap.id));
  const expired = (await call('accounts',owner,{name:'Expired',role:'screen',business:cyber})).data;
  await pool.query('UPDATE confetti_v2.ops_account SET code_until=now() WHERE id=$1',[expired.id]);
  await call('login','',{code:expired.code},401);
  await transaction(pool,db => bindTrustedMetadata(db,unknown,'different-invoice',['CY']));
  await call('payments/'+unknown,manager.cookie,undefined,404);
  await pool.query(`INSERT INTO confetti_v2.payments(id,status,method,amount_minor,is_simulated)
    SELECT md5('ops-export-'||n)::uuid,'succeeded','mpesa',100,false FROM generate_series(1,5001) n`);
  await call('export.csv',owner,undefined,413);
  assert.ok(!(await call('export.csv',manager.cookie)).raw.includes(wf));
  const both = `${legacy}; ${manager.cookie}`;
  await isolated(both);
  const loggedOut = await call('logout',both,{});
  clearedLegacy(loggedOut.setCookies);
  assert.match(loggedOut.setCookies[0],/^__Host-confetti_ops=; .*Max-Age=0/);
  await call('me',both,undefined,401);
  await isolated(legacy); // even replaying the original valid global cookie fails
  await pool.query('UPDATE confetti_v2.ops_account SET session_until=now() WHERE id=$1',[other.id]);
  await call('me',`${legacy}; ${other.cookie}`,undefined,401);
  await isolated(`${legacy}; ${other.cookie}`);
  await isolated(legacy); // the browser has dropped the expired operations cookie
  await isolated('');
  for (let i=0;i<2;i++) await call('login','',{code:secret()},401);
  await call('login','',{code:secret()},429);
  await app.close();
  closed = true;
  await waitFor(wfStream.ended);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE query='LISTEN confetti_ops'")).rows[0].n,0);
});
