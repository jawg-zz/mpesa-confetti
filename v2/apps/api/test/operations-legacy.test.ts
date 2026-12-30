import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { NestFactory } from '@nestjs/core';

test('standalone legacy instance still issues, accepts and clears read cookies with operations off',async t => {
  const token = randomBytes(32).toString('hex');
  Object.assign(process.env,{NODE_ENV:'test',CONFETTI_V2_STORAGE:'memory',CONFETTI_V2_OPERATIONS_ENABLED:'false',
    CONFETTI_V2_READ_TOKEN:token,CONFETTI_V2_REAL_PAYMENTS:'false',CONFETTI_V2_FULFILMENT_ENABLED:'false',
    CONFETTI_V2_LAGO_SHADOW_WORKER:'false'});
  const { AppModule } = await import('../src/module');
  const dir = await mkdtemp('/tmp/ops-legacy-');
  const socketPath = dir+'/nest.sock';
  const app = await NestFactory.create(AppModule,{logger:false,abortOnError:false});
  t.after(async () => { await app.close(); await rm(dir,{recursive:true,force:true}); });
  await app.listen(socketPath);
  const call = (path: string,method = 'GET',cookie = '') => new Promise<{status:number;header:string}>((resolve,reject) => {
    const req = request({socketPath,path,method,agent:false,headers:{cookie,'content-type':'application/json'}},res => {
      res.resume();
      res.on('end',() => resolve({status:res.statusCode!,header:res.headers['set-cookie']?.[0] ?? ''}));
    });
    req.on('error',reject);
    req.end(method==='POST' ? JSON.stringify({token}) : undefined);
  });
  assert.equal((await call('/operations/me')).status,404);
  assert.equal((await call('/payments')).status,401);
  const result = await call('/access','POST');
  assert.equal(result.status,200);
  assert.match(result.header,/^confetti_read=.+; .*Max-Age=604800/);
  const cookie = result.header.split(';')[0];
  assert.equal((await call('/payments','GET',cookie)).status,200);
  assert.match((await call('/access','DELETE',cookie)).header,/^confetti_read=; .*Max-Age=0/);
});
