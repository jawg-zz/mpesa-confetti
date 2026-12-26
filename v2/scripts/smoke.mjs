import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readFile } from 'node:fs/promises';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const token = 'v2-local-smoke-fixture-token';

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

function launch(command, args, env, cwd = root) {
  const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
  return { child, get output() { return output; } };
}

async function waitFor(url, processInfo) {
  const deadline = Date.now() + 15000;
  let lastError;
  while (Date.now() < deadline) {
    if (processInfo.child.exitCode !== null) throw new Error(`Process exited before serving ${url}:\n${processInfo.output}`);
    try {
      const response = await fetch(url);
      if (response.ok) return response;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) { lastError = error; }
    await delay(150);
  }
  throw new Error(`Timed out waiting for ${url}: ${lastError}\n${processInfo.output}`);
}

async function stop(info) {
  if (!info || info.child.exitCode !== null) return;
  info.child.kill('SIGTERM');
  await Promise.race([new Promise(resolve => info.child.once('exit', resolve)), delay(3000)]);
  if (info.child.exitCode === null) info.child.kill('SIGKILL');
}

let api;
let web;
try {
  const apiPort = await freePort();
  const webPort = await freePort();
  const apiBase = `http://127.0.0.1:${apiPort}/api`;
  const webBase = `http://127.0.0.1:${webPort}`;
  const lagoKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const otherLagoKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const lagoPublicKeyB64 = Buffer.from(lagoKeys.publicKey, 'utf8').toString('base64');
  function lagoToken(eventData, signingKey = lagoKeys.privateKey) {
    const headerSegment = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' }), 'utf8').toString('base64url');
    const payloadSegment = Buffer.from(JSON.stringify({ data: JSON.stringify(eventData) }), 'utf8').toString('base64url');
    const signer = createSign('RSA-SHA256');
    signer.update(`${headerSegment}.${payloadSegment}`, 'utf8');
    signer.end();
    return `${headerSegment}.${payloadSegment}.${signer.sign(signingKey).toString('base64url')}`;
  }
  api = launch(process.execPath, ['apps/api/dist/main.js'], {
    NODE_ENV: 'development', CONFETTI_BIND_HOST: '127.0.0.1', PORT: String(apiPort), CONFETTI_V2_ADMIN_TOKEN: token, CONFETTI_V2_STORAGE: 'memory', CONFETTI_V2_SANDBOX_SIMULATOR: 'true', CONFETTI_V2_LAGO_WEBHOOKS: 'true', CONFETTI_V2_LAGO_PUBLIC_KEY_B64: lagoPublicKeyB64, CONFETTI_V2_LAGO_SHADOW_PROCESSING: 'true', CONFETTI_V2_LAGO_SHADOW_WORKER: 'false',
  });
  web = launch(process.execPath, ['../../node_modules/vite/bin/vite.js', 'preview', '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {}, path.join(root, 'apps/web'));

  const healthResponse = await waitFor(`${apiBase}/health`, api);
  assert.deepEqual(await healthResponse.json(), { status: 'ok', mode: 'development' });

  const invalid = await fetch(`${apiBase}/payments`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'mpesa', amountMinor: 500, phone: '0712345678' }),
  });
  assert.equal(invalid.status, 400, 'invalid contact must be rejected');

  const draftResponse = await fetch(`${apiBase}/payments`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'mpesa', amountMinor: 500, phone: '254712345678' }),
  });
  assert.equal(draftResponse.status, 201, 'valid draft request should be accepted');
  const draft = await draftResponse.json();
  assert.equal(draft.status, 'pending');
  assert.equal(draft.amountMinor, 500);
  assert.equal(draft.method, 'mpesa');
  assert.equal(draft.payerLabel, null);
  assert.equal(draft.isSimulated, true, 'draft is clearly marked synthetic until a provider is integrated');
  const beforeAuth = await fetch(`${apiBase}/payments/${draft.id}/sandbox-result`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'succeeded' }),
  });
  assert.equal(beforeAuth.status, 401, 'simulator must require admin bearer');
  const fail = await fetch(`${apiBase}/payments/${draft.id}/sandbox-result`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ status: 'failed' }),
  });
  assert.equal(fail.status, 201);
  assert.equal((await fail.json()).status, 'failed');

  // Subscribe to the real SSE endpoint before the succeeding transition:
  // PaymentEvents is process-local with no replay, so subscribing after the
  // transition would miss the payment event. The AbortController timeout
  // plus reader cancellation below guarantee this socket cannot hang the run.
  const eventsController = new AbortController();
  let eventsTimeout = setTimeout(() => eventsController.abort(), 10000);
  let eventsReader;
  try {
    const eventsResponse = await fetch(`${apiBase}/payments/events`, {
      signal: eventsController.signal,
      headers: { accept: 'text/event-stream' },
    });
    assert.equal(eventsResponse.status, 200, 'SSE endpoint should return HTTP 200');
    assert.match(eventsResponse.headers.get('content-type') ?? '', /text\/event-stream/, 'SSE endpoint should return content-type text/event-stream');
    assert.ok(eventsResponse.body, 'SSE endpoint should return a readable stream body');
    eventsReader = eventsResponse.body.getReader();

    const succeed = await fetch(`${apiBase}/payments/${draft.id}/sandbox-result`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ status: 'succeeded' }),
    });
    assert.equal((await succeed.json()).status, 'succeeded', 'failed sandbox outcome can later be corrected');

    // Bound the read phase separately from the connect phase above.
    clearTimeout(eventsTimeout);
    eventsTimeout = setTimeout(() => eventsController.abort(), 10000);
    const decoder = new TextDecoder();
    const deadline = Date.now() + 10000;
    let buffered = '';
    let paymentEvent = '';
    while (!paymentEvent && Date.now() < deadline) {
      const { done, value } = await eventsReader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      paymentEvent = buffered.split(/\r?\n\r?\n/).find(frame => frame.includes(draft.id) && frame.includes('succeeded')) ?? '';
    }
    assert.ok(paymentEvent, `timed out waiting for the succeeded SSE payment event for ${draft.id}; received:\n${buffered}`);
    assert.match(paymentEvent, /event:\s*payment/, 'SSE frame should be a named payment event');
    assert.ok(paymentEvent.includes(draft.id), 'SSE payment event should contain the payment id');
    assert.ok(paymentEvent.includes('succeeded'), 'SSE payment event should contain the succeeded status');
  } finally {
    clearTimeout(eventsTimeout);
    eventsController.abort();
    try { await eventsReader?.cancel(); } catch { /* socket already aborted or closed */ }
    try { eventsReader?.releaseLock(); } catch { /* reader already released */ }
  }
  const regress = await fetch(`${apiBase}/payments/${draft.id}/sandbox-result`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ status: 'failed' }),
  });
  assert.equal(regress.status, 409, 'succeeded payment cannot regress');

  const list = await (await fetch(`${apiBase}/payments`)).json();
  assert.equal(list.length, 1, 'only local in-memory draft should be listed');
  assert.equal(list[0].id, draft.id);
  assert.equal(list[0].status, 'succeeded', 'terminal state is visible on subsequent read');
  assert.equal(list[0].isSimulated, true, 'synthetic outcome remains clearly marked');
  assert.equal((await (await fetch(`${apiBase}/payments/${draft.id}`)).json()).status, 'succeeded');

  const denied = await fetch(`${apiBase}/admin/status`);
  assert.equal(denied.status, 401, 'admin route must deny missing bearer');
  const allowed = await fetch(`${apiBase}/admin/status`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(allowed.status, 200, 'configured local fixture bearer should authorize admin route');
  assert.deepEqual(await allowed.json(), { status: 'ok', service: 'confetti-v2-api' });

  // Lago webhook inbox: the raw body must deeply equal (canonical
  // JSON equality) the event decoded from the verified JWT
  // (payload.data); only that verified event is stored. Dedupe uses a
  // canonical-payload key derived solely from the verified event, so
  // the unsigned X-Lago-Unique-Key header cannot create a second row.
  // A bad signature is 401, a non-jwt algorithm header is 401, a body
  // mismatch / malformed JSON is 400, a missing raw body is 400, and
  // stats sit behind the admin bearer. This stores events only; it
  // creates no payment.
  const lagoEvent = { lago_id: 'smoke-invoice-1', invoice: { number: 'INV-SMOKE-1', total_amount_cents: 500 } };
  const lagoBody = JSON.stringify(lagoEvent);
  const lagoPost = (signature, body, uniqueKey, algorithm = 'jwt') => {
    const headers = { 'content-type': 'application/json', 'x-lago-signature': signature, 'x-lago-signature-algorithm': algorithm };
    if (uniqueKey) headers['x-lago-unique-key'] = uniqueKey;
    return fetch(`${apiBase}/webhooks/lago`, { method: 'POST', headers, body });
  };
  // Valid signed body match: the body is exactly the signed event.
  const validLagoResponse = await lagoPost(lagoToken(lagoEvent), lagoBody, 'smoke-lago-event-1');
  assert.equal(validLagoResponse.status, 200, 'signed Lago webhook whose body matches the signed event should be accepted');
  assert.deepEqual(await validLagoResponse.json(), { ok: true });
  // Same signed event with a fresh X-Lago-Unique-Key still returns a
  // duplicate via the canonical payload: the header is unsigned and
  // is ignored for dedupe.
  const duplicateLagoResponse = await lagoPost(lagoToken(lagoEvent), lagoBody, 'smoke-lago-event-1-fresh-key');
  assert.equal(duplicateLagoResponse.status, 200, 'redelivered Lago webhook should still return 200');
  assert.deepEqual(await duplicateLagoResponse.json(), { ok: true, duplicate: true }, 'redelivery with a fresh X-Lago-Unique-Key is still a duplicate via the canonical payload');
  const derivedEvent = { lago_id: 'smoke-invoice-2', invoice: { number: 'INV-SMOKE-2', total_amount_cents: 700 } };
  const derivedBody = JSON.stringify(derivedEvent);
  const derivedFirstResponse = await lagoPost(lagoToken(derivedEvent), derivedBody);
  assert.equal(derivedFirstResponse.status, 200, 'signed Lago webhook without a unique key should be accepted');
  assert.deepEqual(await derivedFirstResponse.json(), { ok: true });
  const derivedDuplicateResponse = await lagoPost(lagoToken(derivedEvent), derivedBody);
  assert.equal(derivedDuplicateResponse.status, 200);
  assert.deepEqual(await derivedDuplicateResponse.json(), { ok: true, duplicate: true }, 'sha256-derived canonical unique key dedupes a redelivery without X-Lago-Unique-Key');
  // JSON whitespace variant of the same body is accepted: the parsed
  // body still deeply equals the signed event.
  const whitespaceEvent = { lago_id: 'smoke-invoice-3', invoice: { number: 'INV-SMOKE-3', total_amount_cents: 800 } };
  const whitespaceBody = '{\n  "lago_id": "smoke-invoice-3",\n  "invoice": {\n    "number": "INV-SMOKE-3",\n    "total_amount_cents": 800\n  }\n}';
  const whitespaceResponse = await lagoPost(lagoToken(whitespaceEvent), whitespaceBody);
  assert.equal(whitespaceResponse.status, 200, 'JSON whitespace variant of the same body should be accepted');
  assert.deepEqual(await whitespaceResponse.json(), { ok: true });
  // Key-order variations of the same payload dedupe: a differently
  // ordered signed event and body for the same logical event is a
  // duplicate via the canonical payload key.
  const keyOrderEvent = { lago_id: 'smoke-invoice-4', invoice: { number: 'INV-SMOKE-4', total_amount_cents: 900 } };
  const keyOrderFirstResponse = await lagoPost(lagoToken(keyOrderEvent), JSON.stringify(keyOrderEvent));
  assert.equal(keyOrderFirstResponse.status, 200, 'first key-order delivery should be accepted');
  assert.deepEqual(await keyOrderFirstResponse.json(), { ok: true });
  const keyOrderReorderedEvent = { invoice: { total_amount_cents: 900, number: 'INV-SMOKE-4' }, lago_id: 'smoke-invoice-4' };
  const keyOrderDuplicateResponse = await lagoPost(lagoToken(keyOrderReorderedEvent), JSON.stringify(keyOrderReorderedEvent), 'smoke-lago-key-order-fresh');
  assert.equal(keyOrderDuplicateResponse.status, 200, 'key-order variation of the same payload should be accepted as a duplicate');
  assert.deepEqual(await keyOrderDuplicateResponse.json(), { ok: true, duplicate: true }, 'key-order variations of the same payload dedupe via the canonical payload');
  // Body mismatch returns 400 {error:"webhook-body-mismatch"}: the
  // signed event and the raw body are different objects.
  const mismatchEvent = { lago_id: 'smoke-invoice-5', invoice: { number: 'INV-SMOKE-5', total_amount_cents: 1000 } };
  const mismatchBody = JSON.stringify({ lago_id: 'smoke-invoice-5', invoice: { number: 'INV-FORGED', total_amount_cents: 1000 } });
  const mismatchResponse = await lagoPost(lagoToken(mismatchEvent), mismatchBody);
  assert.equal(mismatchResponse.status, 400, 'Lago webhook whose body does not match the signed event must be rejected with 400');
  assert.equal((await mismatchResponse.json()).error, 'webhook-body-mismatch', 'body mismatch returns {error:"webhook-body-mismatch"}');
  const malformedResponse = await lagoPost(lagoToken(lagoEvent), 'not-json{');
  assert.equal(malformedResponse.status, 400, 'Lago webhook with malformed JSON body must be rejected with 400');
  // Non-jwt algorithm header returns 401, even with an otherwise
  // valid JWT signature and matching body.
  const nonJwtResponse = await lagoPost(lagoToken(lagoEvent), lagoBody, 'smoke-lago-nonjwt', 'HS256');
  assert.equal(nonJwtResponse.status, 401, 'Lago webhook with a non-jwt algorithm header must be rejected');
  const invalidLagoResponse = await lagoPost(lagoToken(lagoEvent, otherLagoKeys.privateKey), lagoBody, 'smoke-lago-invalid');
  assert.equal(invalidLagoResponse.status, 401, 'Lago webhook signed with the wrong key must be rejected');
  const missingRawResponse = await fetch(`${apiBase}/webhooks/lago`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-lago-signature': lagoToken(lagoEvent), 'x-lago-signature-algorithm': 'jwt' },
  });
  assert.equal(missingRawResponse.status, 400, 'Lago webhook without a raw body must be rejected');
  const deniedInbox = await fetch(`${apiBase}/admin/webhook-inbox`);
  assert.equal(deniedInbox.status, 401, 'webhook inbox stats must deny a missing bearer');
  const inboxStatsResponse = await fetch(`${apiBase}/admin/webhook-inbox`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(inboxStatsResponse.status, 200, 'configured local fixture bearer should authorize webhook inbox stats');
  assert.deepEqual(await inboxStatsResponse.json(), { total: 4, pending: 4 }, 'four distinct Lago events are stored once each and remain pending; duplicates and rejected deliveries store nothing');

  // Lago shadow payments: one signed successful invoice event on top of
  // the four pending events above. Admin-triggered processing claims
  // all five pending rows (up to 20), maps only the successful one
  // into the separate shadow table, and ignores the other four (none
  // carries a succeeded/paid payment_status). Shadow rows are
  // admin-only: no public exposure, no live payment, no SSE payment.
  const deniedShadowList = await fetch(`${apiBase}/admin/shadow-payments`);
  assert.equal(deniedShadowList.status, 401, 'shadow payments list must deny a missing bearer');
  const deniedShadowProcess = await fetch(`${apiBase}/admin/shadow-payments/process`, { method: 'POST' });
  assert.equal(deniedShadowProcess.status, 401, 'shadow payments processing must deny a missing bearer');
  const shadowEvent = {
    webhook_type: 'invoice.payment_succeeded',
    organization_id: 'smoke-org-1',
    invoice: {
      lago_id: 'smoke-shadow-invoice-1',
      payment_status: 'succeeded',
      total_amount_cents: 2500,
      currency: 'KES',
      customer: { name: 'Smoke Payer' },
    },
  };
  const shadowResponse = await lagoPost(lagoToken(shadowEvent), JSON.stringify(shadowEvent));
  assert.equal(shadowResponse.status, 200, 'signed successful Lago invoice event should be accepted');
  assert.deepEqual(await shadowResponse.json(), { ok: true });
  const processResponse = await fetch(`${apiBase}/admin/shadow-payments/process`, {
    method: 'POST', headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(processResponse.status, 200, 'admin shadow processing should succeed with the configured flag');
  assert.deepEqual(await processResponse.json(), { claimed: 5, stored: 1, duplicates: 0, ignored: 4, errors: 0 }, 'processing claims the five pending rows: one mapped, four ignored, no errors');
  const processedInboxResponse = await fetch(`${apiBase}/admin/webhook-inbox`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(processedInboxResponse.status, 200, 'admin bearer should authorize webhook inbox stats after processing');
  assert.deepEqual(await processedInboxResponse.json(), { total: 5, pending: 0 }, 'all five Lago events are now processed; none remain pending');
  const shadowListResponse = await fetch(`${apiBase}/admin/shadow-payments`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(shadowListResponse.status, 200, 'admin bearer should authorize the shadow payments list');
  const shadowList = await shadowListResponse.json();
  assert.equal(shadowList.total, 1, 'exactly one shadow payment is stored');
  assert.equal(shadowList.rows.length, 1, 'shadow payments list returns the single stored row');
  assert.equal(shadowList.rows[0].providerReference, 'smoke-shadow-invoice-1', 'shadow providerReference is the Lago invoice lago_id');
  assert.equal(shadowList.rows[0].amountMinor, 2500, 'shadow amountMinor is total_amount_cents mapped directly');
  assert.equal(shadowList.rows[0].status, 'succeeded', 'shadow status is succeeded');
  assert.equal(shadowList.rows[0].payerLabel, 'Smoke Payer', 'shadow payerLabel comes from invoice.customer.name');
  assert.equal(shadowList.rows[0].organizationId, 'smoke-org-1', 'shadow organizationId comes from organization_id');
  assert.equal(shadowList.rows[0].eventType, 'invoice.payment_succeeded', 'shadow eventType comes from webhook_type');
  assert.equal(shadowList.rows[0].provider, 'lago', 'shadow provider is lago');
  assert.equal(shadowList.rows[0].currency, 'KES', 'shadow currency is KES');
  assert.equal(shadowList.rows[0].method, null, 'shadow method is never guessed when no clear payment method is present');
  const publicAfterShadow = await (await fetch(`${apiBase}/payments`)).json();
  assert.equal(publicAfterShadow.length, 1, 'shadow processing creates no live payment row');
  assert.equal(publicAfterShadow[0].id, draft.id, 'the only public payment remains the local draft');
  const reprocessResponse = await fetch(`${apiBase}/admin/shadow-payments/process`, {
    method: 'POST', headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(reprocessResponse.status, 200, 're-running admin shadow processing should succeed');
  assert.deepEqual(await reprocessResponse.json(), { claimed: 0, stored: 0, duplicates: 0, ignored: 0, errors: 0 }, 're-processing claims nothing and stores no duplicate');
  const shadowAfterReprocess = await (await fetch(`${apiBase}/admin/shadow-payments`, { headers: { authorization: `Bearer ${token}` } })).json();
  assert.equal(shadowAfterReprocess.total, 1, 're-processing creates no duplicate shadow payment');

  const htmlResponse = await waitFor(webBase, web);
  const html = await htmlResponse.text();
  assert.match(html, /<div id="root"><\/div>/, 'built frontend entry HTML should contain the app mount');
  const scriptPath = html.match(/<script[^>]+src="([^"]+\.js)"/)?.[1];
  assert.ok(scriptPath, 'built frontend HTML should reference a JavaScript bundle');
  const bundleUrl = new URL(scriptPath, webBase);
  assert.equal(bundleUrl.origin, webBase, 'frontend bundle must remain on local preview origin');
  const bundleResponse = await fetch(bundleUrl);
  assert.equal(bundleResponse.status, 200, 'built frontend JavaScript bundle should load');
  assert.match(bundleResponse.headers.get('content-type') ?? '', /javascript/);

  const apiSource = await readFile(path.join(root, 'apps/api/src/module.ts'), 'utf8');
  assert.doesNotMatch(apiSource, /fetch\s*\(|axios|mpesa\.com|paystack|lago\.io/i, 'API has no payment-provider network client/integration');
  assert.match(apiSource, /CONFETTI_V2_SANDBOX_SIMULATOR/, 'simulator is explicit opt-in only');
  console.log('Smoke check passed: API boot, explicit memory test adapter, durable repository contract, pending→failed→succeeded sandbox lifecycle, real SSE payment-events endpoint (HTTP 200, text/event-stream, succeeded payment event), auth boundaries, signature-verified Lago webhook inbox (200 valid signed body match, duplicate via canonical payload with fresh X-Lago-Unique-Key ignored, key-order dedupe, whitespace-variant acceptance, 400 webhook-body-mismatch and malformed JSON, 401 invalid signature and non-jwt algorithm header, 400 missing raw body, admin stats), admin-triggered Lago shadow payments (one signed successful invoice event processed into the separate shadow table, counts asserted, inbox {total:5,pending:0}, shadow {total:1} with matching providerReference/amountMinor/status/payerLabel/organizationId/eventType, re-processing claims zero with no duplicate, no live payment created), no provider network integration, and built frontend.');
} catch (error) {
  console.error(error);
  if (api?.output) console.error('API output:\n' + api.output);
  if (web?.output) console.error('Web output:\n' + web.output);
  process.exitCode = 1;
} finally {
  await stop(web);
  await stop(api);
}
