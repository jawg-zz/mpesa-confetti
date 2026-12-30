import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { run } from './runner.mjs';
import { check } from '../delivery-check.mjs';

const env = {
  CONFETTI_V2_ORIGIN: 'https://confetti.spidmax.win', CONFETTI_V2_OPERATIONS_ENABLED: 'true',
  CONFETTI_V2_ADMIN_TOKEN: 'fake-admin', CONFETTI_V2_READ_TOKEN: 'fake-read',
  CONFETTI_V2_MONITOR_BUSINESS: 'spidmax-wifi', CONFETTI_V2_MONITOR_SESSION: 's'.repeat(43),
};
const actor = { id: '12345678-1234-1234-1234-123456789abc', role: 'screen', business: 'spidmax-wifi', name: 'private' };
const payment = { id: actor.id, status: 'succeeded', amountMinor: 100, currency: 'KES', method: 'mpesa', createdAt: '2026-01-01T00:00:00Z' };
const metrics = { enabled: true, readProtected: true, windowHours: 24, lago: { reachable: true },
  inbox: { pending: 0, oldestSeconds: 0, failed: 0, stalled: 0, ignoredSucceeded: 0, conflicts: 0 },
  reconciliation: { exceptions: 0, failures: 0, ageSeconds: 3, completeAgeSeconds: 60 },
  delivery: { reconciliationOnly: 0 }, outbox: { enabled: false } };
const ok = { ok: true, alerts: [] };
const failure = (...alerts) => ({ ok: false, alerts });
const sse = data => new Response(data, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
const read = async () => JSON.stringify({ url: 'https://control.invalid', token: 'fake-dokploy' });
function fixture({ config = env, me = Response.json(actor), events = sse('data: []\n\n'), report = metrics } = {}) {
  const calls = [];
  const request = async (url, options) => {
    const path = new URL(url).pathname;
    calls.push({ url, path, ...options });
    if (path === '/api/trpc/compose.one') return Response.json({ result: { data: { json: {
      composeId: 'aeUjjs-S_MDHHPYDHeSPI', name: 'confetti-v2-prod', owner: 'jawg-zz', repository: 'mpesa-confetti', branch: 'production',
      env: Object.entries(config).map(([key, value]) => `${key}="${value}"`).join('\n'),
    } } } });
    if (path === '/api/health') return Response.json({ status: 'ok', realPayments: true, operationsEnabled: false });
    if (path === '/api/admin/delivery-health') return Response.json(report);
    if (path === '/api/operations/me') return me;
    if (path.endsWith('/events')) return events;
    throw Error('private');
  };
  return { calls, request };
}

test('trusted operations flag selects a screen-only cookie probe; empty and populated snapshots work', async () => {
  for (const rows of [[], [payment]]) {
    const { request, calls } = fixture({ events: sse(`data: ${JSON.stringify(rows)}\r\n\r\n`) });
    assert.deepEqual(await run(read, request), ok);
    assert.deepEqual(calls.map(c => c.path), ['/api/trpc/compose.one','/api/health','/api/operations/me','/api/admin/delivery-health','/api/operations/events']);
    for (const { path, url, headers, redirect, signal } of calls.slice(1)) {
      assert.equal(url, env.CONFETTI_V2_ORIGIN + path);
      assert.equal(headers.Cookie, path.startsWith('/api/operations/') ? `__Host-confetti_ops=${env.CONFETTI_V2_MONITOR_SESSION}` : undefined);
      assert.equal(headers.Authorization, path.startsWith('/api/admin/') ? 'Bearer fake-admin' : undefined);
      assert.equal(headers['x-api-key'], undefined);
      assert.equal(redirect, 'error');
      assert.equal(signal.aborted, true);
    }
  }
});

test('explicit legacy mode needs a real legacy frame and never sends the operations cookie', async () => {
  for (const valid of [true, false]) {
    const { request, calls } = fixture({ config: { ...env, CONFETTI_V2_OPERATIONS_ENABLED: 'false' },
      events: sse(valid ? 'event: ping\ndata: keepalive\n\n' : 'data: []\n\n') });
    assert.deepEqual(await run(read, request), valid ? ok : failure('sse'));
    assert.ok(calls.every(c => !c.headers.Cookie && !c.path.includes('/operations/')));
    assert.equal(calls.find(c => c.path === '/api/payments/events').headers.Authorization, 'Bearer fake-read');
  }
  const { request, calls } = fixture({ config: { ...env, CONFETTI_V2_OPERATIONS_ENABLED: 'unknown' } });
  assert.deepEqual(await run(read, request), failure('configuration'));
  assert.equal(calls.length, 1);
});

test('missing or invalid scoped credentials never fall back; independent metrics still alert', async () => {
  for (const patch of [{ CONFETTI_V2_MONITOR_SESSION: undefined }, { CONFETTI_V2_MONITOR_SESSION: 'bad;cookie' },
    { CONFETTI_V2_MONITOR_BUSINESS: undefined }, { CONFETTI_V2_MONITOR_BUSINESS: 'other' },
    { CONFETTI_V2_ADMIN_TOKEN: env.CONFETTI_V2_MONITOR_SESSION }]) {
    const { request, calls } = fixture({ report: { ...metrics, lago: { reachable: false } } });
    assert.deepEqual(await check({ ...env, ...patch }, request), failure('lago','scoped-sse'));
    assert.deepEqual(calls.map(c => c.path), ['/api/health','/api/admin/delivery-health']);
  }
  const { request, calls } = fixture();
  assert.deepEqual(await check({ ...env, CONFETTI_V2_ORIGIN:'http://localhost' },request), failure('configuration'));
  assert.equal(calls.length,0);
});

test('expired, privileged, malformed or wrong-business identity stops before SSE', async () => {
  for (const me of [new Response('private',{status:401}), Response.json({ ...actor, role:'owner' }),
    Response.json({ ...actor, role:'cashier' }), Response.json({ ...actor, business:'spidmax-wallet' }), Response.json({})]) {
    const { request, calls } = fixture({ me });
    assert.deepEqual(await run(read, request), failure('scoped-sse'));
    assert.ok(!calls.some(c => c.path.endsWith('/events')));
  }
});

test('legacy frames, incomplete SSE, bad JSON, staff rows, redirects and unavailable streams fail closed', async () => {
  for (const events of [sse('event: ping\ndata: keepalive\n\n'), sse('data: []\n'), sse('data: private\n\n'),
    sse('data: {}\n\n'), sse(`data: ${JSON.stringify([{...payment,payerLabel:'private'}])}\n\n`),
    Response.redirect('https://other.invalid'), new Response('private',{status:503}), Response.json([])]) {
    const { request, calls } = fixture({ events });
    assert.deepEqual(await run(read, request), failure('scoped-sse'));
    assert.ok(!calls.some(c => c.path === '/api/payments/events'));
  }
});

test('automation preserves scoped incidents, suppresses repeats, and reports recovery', async () => {
  const script = await readFile(new URL('automation.txt', import.meta.url), 'utf8');
  const automate = new (async () => {}).constructor('exec','trigger',script);
  const tick = (result,state) => automate(async () => ({status:'completed',exitCode:0,aggregated:JSON.stringify(result)}),{state});
  const alert = await tick(failure('scoped-sse'));
  assert.match(alert.notify,/scoped-sse$/);
  assert.deepEqual(await tick(failure('scoped-sse'),alert.state),{state:alert.state});
  assert.match((await tick(ok,alert.state)).notify,/recovered/);
});
