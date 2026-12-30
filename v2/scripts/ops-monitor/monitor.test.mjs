import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { run } from './runner.mjs';

const config = { url: 'https://control.invalid', token: 'private-cli' };
const read = async () => JSON.stringify(config);
const row = { composeId: 'aeUjjs-S_MDHHPYDHeSPI', name: 'confetti-v2-prod', owner: 'jawg-zz',
  repository: 'mpesa-confetti', branch: 'production',
  env: 'CONFETTI_V2_ORIGIN=https://evil.invalid\r\nCONFETTI_V2_READ_TOKEN="private-read"\r\nCONFETTI_V2_ADMIN_TOKEN=private-admin' };
const reply = data => Response.json({ result: { data: { json: data } } });
const healthy = { ok: true, alerts: [] };
const failure = (...alerts) => ({ ok: false, alerts });
const metrics = { enabled: true, readProtected: true, windowHours: 24,
  inbox: { pending: 0, oldestSeconds: 0, failed: 0, stalled: 0, ignoredSucceeded: 0, conflicts: 0 },
  outbox: { enabled: false }, reconciliation: { exceptions: 0, failures: 0, ageSeconds: 1, completeAgeSeconds: 2 }, delivery: { reconciliationOnly: 0 }, lago: { reachable: true } };

test('only the intended endpoint receives each credential; real checker evaluates probes', async () => {
  for (const failed of [0, 1]) {
    const calls = [];
    const result = await run(read, async (url, options) => {
      calls.push([url, options]);
      if (calls.length === 1) return reply(row);
      if (url.endsWith('/health')) return Response.json({ status: 'ok', realPayments: true });
      if (url.endsWith('/events')) return new Response('event: ping\ndata: private-event\n\n', { headers: { 'content-type': 'text/event-stream' } });
      return Response.json({ ...metrics, inbox: { ...metrics.inbox, failed } });
    });
    assert.deepEqual(result, failed ? failure('failed') : healthy);
    const endpoint = new URL(calls[0][0]);
    assert.equal(endpoint.origin + endpoint.pathname, 'https://control.invalid/api/trpc/compose.one');
    assert.deepEqual(JSON.parse(endpoint.searchParams.get('input')), { json: { composeId: row.composeId } });
    assert.equal(calls[0][1].method, 'GET');
    assert.deepEqual(calls.slice(1).map(([url]) => url), ['health', 'payments/events', 'admin/delivery-health'].map(path => 'https://confetti.spidmax.win/api/' + path));
    assert.deepEqual(calls.map(([, o]) => o.headers['x-api-key']), [config.token, undefined, undefined, undefined]);
    assert.deepEqual(calls.map(([, o]) => o.headers.Authorization), [undefined, undefined, 'Bearer private-read', 'Bearer private-admin']);
    for (const [, options] of calls) {
      assert.equal(options.redirect, 'error');
      assert.equal(options.signal.aborted, true);
    }
  }
});

test('rejects target mismatch, duplicate, missing or unsafe credentials before probes', async () => {
  for (const patch of [...['composeId','name','owner','repository','branch'].map(k => ({ [k]: 'wrong' })),
    ...['', row.env + '\nCONFETTI_V2_READ_TOKEN=duplicate', row.env.replace('private-admin','private-read'),
      row.env.replace('private-read', '${OTHER}')].map(env => ({ env }))]) {
    let calls = 0;
    assert.deepEqual(await run(read, async () => { calls++; return reply({ ...row, ...patch }); }), failure('configuration'));
    assert.equal(calls, 1);
  }
});

test('fails closed on config, transport, oversize and malformed responses without error details', async () => {
  let calls = 0;
  const reject = async () => { calls++; throw Error('private'); };
  assert.deepEqual(await run(async () => '{private', reject), failure('configuration'));
  for (const url of ['http://control.invalid', 'https://private@control.invalid', 'https://control.invalid/path']) {
    assert.deepEqual(await run(async () => JSON.stringify({ ...config, url }), reject), failure('dokploy'));
  }
  assert.equal(calls, 0);
  for (const request of [reject, async () => Response.redirect('https://evil.invalid'), async () => Response.json({error:'private'}),
    async () => reply({ ...row, extra: 'x'.repeat(1048576) }), async () => new Response('private')]) {
    assert.deepEqual(await run(read, request), failure('dokploy'));
  }
});

const script = await readFile(new URL('automation.txt', import.meta.url), 'utf8');
const AsyncFunction = (async () => {}).constructor;
const automate = new AsyncFunction('exec', 'trigger', script);
const completed = data => ({status:'completed', exitCode:0, aggregated:JSON.stringify(data) + '\n'});
const tick = (data, state) => automate(async () => completed(data), {state});

test('quiet healthy, new and changed incidents, order-independent suppression, one recovery', async () => {
  const initial = await tick(healthy);
  assert.equal(initial.notify, undefined);
  const first = await tick(failure('api','sse'), initial.state);
  assert.match(first.notify, /api, sse$/);
  assert.deepEqual(await tick(failure('sse','api'), first.state), {state:first.state});
  const changed = await tick(failure('sse'), first.state);
  assert.match(changed.notify, /alert: sse$/);
  const recovered = await tick(healthy, changed.state);
  assert.match(recovered.notify, /recovered/);
  assert.deepEqual(await tick(healthy, recovered.state), initial);
});

test('untrusted output and execution failures become one fixed incident, never raw text', async () => {
  const ok = completed(healthy);
  for (const result of [undefined, null, ...[null, {}, failure(), failure('private'), failure('api','api'),
    {ok:true,alerts:['api']}, {...healthy,private:'private'}].map(completed),
    {...ok, status:'unknown'}, {...ok, status:'failed'}, {...ok,exitCode:1}, {...ok,aggregated:'private'+ok.aggregated},
    {...ok, aggregated:'{"ok":false,"ok":true,"alerts":[]}'}, {...ok,aggregated:'private'.repeat(200)}]) {
    const exec = async () => { if (result === undefined) throw Error('private'); return result; };
    const incident = await automate(exec, {state:{incident:'private'}});
    assert.deepEqual(incident, {notify:'Confetti v2 production delivery alert: monitor', state:{incident:'monitor'}});
    assert.deepEqual(await automate(exec, {state:incident.state}), {state:incident.state});
    assert.match((await tick(healthy, incident.state)).notify, /recovered/);
  }
});
