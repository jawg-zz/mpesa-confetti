const express = require('express');
const path = require('path');
const gateway = require('./gateway.js');
const crypto = require('crypto');
const { Pool } = require('pg');

// Backend switch: gateway is used when a Lago API key is configured.
// PAYMENT_BACKEND=daraja|gateway forces one explicitly (daraja = legacy/rollback).
function useGateway() {
  const forced = String(process.env.PAYMENT_BACKEND || '').toLowerCase();
  if (forced === 'gateway') return true;
  if (forced === 'daraja') return false;
  return gateway.configured();
}
const pendingGatewayCharges = new Map(); // invoiceId -> { phone, amount }

const app = express();
const PORT = process.env.PORT || 4100;

// body-parser (express.json) decodes gzip/deflate but rejects Brotli with a
// 415. Decode `br` up front when the body-parser version in use does not, so
// compressed callbacks do not fail or spew a stack trace into the logs.
const zlib = require('zlib');
app.use((req, res, next) => {
  if (String(req.headers['content-encoding'] || '').toLowerCase() !== 'br') return next();
  // body-parser >= 2 handles br natively; don't double-decode.
  let major = 0;
  try { major = Number(require('body-parser/package.json').version.split('.')[0]); } catch (e) { /* unknown */ }
  if (major >= 2) return next();
  const chunks = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size > 1024 * 1024) { req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    try {
      const raw = zlib.brotliDecompressSync(Buffer.concat(chunks)).toString('utf8');
      req.body = raw.length ? JSON.parse(raw) : {};
      req._body = true; // tell body-parser this body is already consumed+parsed
      next();
    } catch (e) {
      res.status(400).json({ error: 'invalid-brotli-body' });
    }
  });
  req.on('error', () => { if (!res.headersSent) res.status(400).json({ error: 'invalid-brotli-body' }); });
});
// Gateway webhook (Lago). Registered before the JSON body parser so the raw
// bytes are exactly what the signature covers. Lago signs a JWT (RS256) over
// the payload; payload.data is a JSON *string*.
function verifyGatewaySignature(signature, algo) {
  const pubB64 = process.env.GATEWAY_PUBLIC_KEY_B64 || '';
  if (!pubB64 || !signature || algo !== 'jwt') return null;
  const pem = Buffer.from(pubB64, 'base64').toString('utf8');
  const parts = String(signature).split('.');
  if (parts.length !== 3) return null;
  try {
    const ok = crypto.createVerify('RSA-SHA256')
      .update(parts[0] + '.' + parts[1])
      .verify(pem, Buffer.from(parts[2], 'base64url'));
    if (!ok) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return JSON.parse(payload.data);
  } catch (e) {
    return null;
  }
}

app.post('/api/gateway/webhook', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
  const event = verifyGatewaySignature(
    req.get('X-Lago-Signature'),
    req.get('X-Lago-Signature-Algorithm') || 'jwt'
  );
  if (!event) return res.status(401).json({ error: 'invalid-signature' });

  const uniq = req.get('X-Lago-Unique-Key') || '';
  if (uniq) {
    if (processedWebhookKeys.has(uniq)) return res.json({ ok: true, duplicate: true });
    processedWebhookKeys.add(uniq);
    if (processedWebhookKeys.size > 5000) {
      processedWebhookKeys.delete(processedWebhookKeys.values().next().value);
    }
  }

  try {
    if (pool) {
      // Durable inbox: persist first, acknowledge immediately, process in the
      // worker below. A crash between ack and processing loses nothing.
      await pool.query(
        `INSERT INTO gateway_events (unique_key, webhook_type, payload)
         VALUES ($1,$2,$3) ON CONFLICT (unique_key) DO NOTHING`,
        [uniq || null, event.webhook_type || null, JSON.stringify(event)]
      );
    } else {
      await handleGatewayEvent(event);
    }
    return res.json({ ok: true });
  } catch (e) {
    // Non-2xx makes Lago retry; a transient DB error must not drop the event.
    return res.status(500).json({ error: 'enqueue-failed' });
  }
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const payments = [];
const clients = new Set();

// Durable store. Without DATABASE_URL the app falls back to memory (dev only).
const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, max: 5 })
  : (process.env.PGHOST ? new Pool({ max: 5 }) : null);

async function ensureSchema() {
  if (!pool) return;
  await pool.query(`CREATE TABLE IF NOT EXISTS gateway_events (
    id bigserial PRIMARY KEY,
    unique_key text UNIQUE,
    webhook_type text,
    payload jsonb NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now(),
    processed_at timestamptz,
    locked_at timestamptz
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS payments (
    transaction_id text PRIMARY KEY,
    payer text,
    amount numeric,
    phone text,
    success boolean NOT NULL,
    paid_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`);
  const { rows } = await pool.query('SELECT * FROM payments ORDER BY created_at DESC LIMIT 100');
  for (const r of rows.reverse()) {
    payments.push({
      payer: r.payer,
      amount: r.amount == null ? undefined : Number(r.amount),
      phone: r.phone,
      time: r.paid_at.toISOString(),
      transactionId: r.transaction_id,
      success: r.success,
    });
  }
}
ensureSchema().catch((e) => console.error('[db] schema init failed:', e.message));

function payerLabel(local) {
  if (local && local.method === 'card') {
    const e = String(local.email || '');
    const at = e.indexOf('@');
    const masked = at > 0 ? e[0] + '***' + e.slice(at) : 'Card';
    return 'Card ' + masked;
  }
  let name = (local && local.name) || '';
  // ensureCustomer() names M-Pesa customers "M-Pesa <full phone>". Showing
  // that name leaks the unmasked number; fall back to the masked label.
  if (/^M-Pesa\s+\+?\d[\d\s]*$/.test(name)) name = '';
  const masked = maskPhone(local ? local.phone : '');
  if (name) return masked ? name + ' (' + masked + ')' : name;
  return 'M-Pesa ' + masked;
}

function phoneToExternalId(phone) { return 'confetti-' + phone; }

function maskPhone(raw) {
  // NOTE: non-digits are stripped first, so a '+254' prefix can never survive
  // to this point (the old else-if for it was dead code). '254…' → '0…'.
  let s = String(raw == null ? '' : raw).replace(/\D/g, '');
  if (s.startsWith('254')) s = '0' + s.slice(3);
  if (s.length < 7) return s;
  return s.slice(0, 4) + '***' + s.slice(-3);
}

function parseTransactionDate(v) {
  if (v == null || v === '') return new Date().toISOString();
  const s = String(v).replace(/\D/g, '');
  const m = s.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  if (!m) {
    const d = new Date(String(v));
    return isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  }
  const Y = Number(m[1]), Mo = Number(m[2]), D = Number(m[3]);
  const H = Number(m[4]), Mi = Number(m[5]), S = Number(m[6]);
  // Daraja stamps are Africa/Nairobi wall-clock (UTC+3, no DST). Reject
  // out-of-range components instead of letting Date normalize the rollover
  // (e.g. month 13 silently becoming January of the next year).
  if (Mo < 1 || Mo > 12 || D < 1 || D > 31 || H > 23 || Mi > 59 || S > 59) {
    return new Date().toISOString();
  }
  const ms = Date.UTC(Y, Mo - 1, D, H, Mi, S) - 3 * 3600 * 1000;
  // Round-trip in EAT terms to catch invalid day-of-month (e.g. Feb 30).
  const e = new Date(ms + 3 * 3600 * 1000);
  if (e.getUTCFullYear() !== Y || e.getUTCMonth() !== Mo - 1 || e.getUTCDate() !== D ||
    e.getUTCHours() !== H || e.getUTCMinutes() !== Mi || e.getUTCSeconds() !== S) {
    return new Date().toISOString();
  }
  return new Date(ms).toISOString();
}

function broadcast(event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  // Dead clients must be dropped here: a 'close' event can race a broadcast,
  // and an async socket error after res.write would otherwise throw
  // unhandled (ERR_UNHANDLED_ERROR) and leak the entry forever.
  for (const client of [...clients]) {
    if (client.destroyed || client.writableEnded) {
      clients.delete(client);
      continue;
    }
    try {
      client.write(frame);
    } catch (e) {
      clients.delete(client);
    }
  }
}

function addPayment(p) {
  const tid = p && p.transactionId != null ? String(p.transactionId) : null;
  const idx = tid ? payments.findIndex((x) => x && String(x.transactionId) === tid) : -1;
  let record = p;
  if (idx >= 0) {
    const existing = payments[idx];
    // A failed attempt followed by a success on the same invoice (STK prompt
    // cancelled, then the client pays the paybill by hand → C2B) must
    // upgrade the row instead of being swallowed as a duplicate invoice id.
    if (existing.success || !p.success) return existing;
    record = Object.assign({}, existing, p);
    payments.splice(idx, 1);
    payments.push(record);
    if (payments.length > 100) payments.splice(0, payments.length - 100);
  } else {
    payments.push(p);
    if (payments.length > 100) payments.splice(0, payments.length - 100);
  }
  if (pool) {
    pool.query(
      `INSERT INTO payments (transaction_id, payer, amount, phone, success, paid_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (transaction_id) DO UPDATE
         SET payer = EXCLUDED.payer,
             amount = EXCLUDED.amount,
             phone = EXCLUDED.phone,
             success = EXCLUDED.success,
             paid_at = EXCLUDED.paid_at
       WHERE EXCLUDED.success AND NOT payments.success`,
      [record.transactionId || null, record.payer || null, record.amount == null ? null : record.amount, record.phone || null, !!record.success, record.time || new Date().toISOString()]
    ).catch((e) => console.error('[db] payment insert failed:', e.message));
  }
  broadcast('payment', record);
  return record;
}

// Server-side watcher: the browser is not a reliable observer (tab closed,
// reloaded, or the STK prompt cancelled before the client start polling).
// Poll Lago for every charge we start and broadcast the settlement over SSE.
const processedWebhookKeys = new Set();
const watchedCharges = new Map(); // invoiceId -> meta
const reportedCharges = new Set();

function reportChargeSuccess(invoiceId, meta) {
  if (!invoiceId || reportedCharges.has(invoiceId)) return;
  if (payments.some((p) => p.transactionId === invoiceId && p.success)) {
    reportedCharges.add(invoiceId);
    return;
  }
  reportedCharges.add(invoiceId);
  watchedCharges.delete(invoiceId);
  const m = meta || { method: 'mpesa', amount: null, phone: '' };
  addPayment({
    payer: payerLabel(m),
    amount: m.amount,
    phone: m.method === 'card' ? '' : maskPhone(m.phone),
    time: new Date().toISOString(),
    transactionId: invoiceId,
    success: true,
  });
}

function scheduleChargeWatch(invoiceId, meta) {
  if (!invoiceId || watchedCharges.has(invoiceId) || reportedCharges.has(invoiceId)) return;
  watchedCharges.set(invoiceId, meta || {});
  const started = Date.now();
  const TTL = 15 * 60 * 1000;
  function tick() {
    if (Date.now() - started > TTL) { watchedCharges.delete(invoiceId); return; }
    gateway.getInvoice(invoiceId).then(function (inv) {
      const status = String((inv && inv.payment_status) || 'pending');
      if (status === 'succeeded' || status === 'paid') {
        const amount = (inv && inv.total_amount_cents) ? Math.round(inv.total_amount_cents / 100) : (meta && meta.amount);
        reportChargeSuccess(invoiceId, Object.assign({}, meta, { amount: amount }));
        return;
      }
      setTimeout(tick, 5000);
    }).catch(function () { setTimeout(tick, 5000); });
  }
  setTimeout(tick, 5000);
}

async function fetchLiveInvoice(invoiceId) {
  if (!gateway.configured()) return null;
  try { return await gateway.getInvoice(invoiceId); } catch (e) { return null; }
}

async function handleGatewayEvent(event) {
  const invoice = (event && event.invoice) || (event && event.payment && event.payment.payable) || null;
  if (!invoice || !invoice.lago_id) return;
  const cust = (invoice && invoice.customer) || {};
  const known = pendingGatewayCharges.get(invoice.lago_id);
  const meta = known || {
    method: 'mpesa',
    amount: invoice.total_amount_cents ? Math.round(invoice.total_amount_cents / 100) : undefined,
    phone: cust.phone || '',
    name: cust.name || '',
  };
  let status = String(invoice.payment_status || '');
  if (status !== 'succeeded' && status !== 'paid') {
    // The payload can be stale: payment.succeeded may be serialized while
    // the payable invoice still reads pending (observed live: 17 of 38
    // backfilled events dropped). Verify against Lago before giving up,
    // and keep watching briefly in case the settlement lands moments later.
    const live = await fetchLiveInvoice(invoice.lago_id);
    if (live && (live.payment_status === 'succeeded' || live.payment_status === 'paid')) {
      status = live.payment_status;
      if (live.total_amount_cents && !known) meta.amount = Math.round(live.total_amount_cents / 100);
    } else {
      scheduleChargeWatch(invoice.lago_id, meta);
      return;
    }
  }
  reportChargeSuccess(invoice.lago_id, meta);
}

// Safety net for events lost anywhere upstream (stale payloads that timed
// out the recheck window, deliveries dropped before the durable inbox,
// bursts): periodically compare Lago's succeeded invoices against the
// feed and add whatever is missing. Lago is the source of truth.
async function reconcileInvoices() {
  if (!gateway.configured()) return 0;
  let invoices;
  try {
    invoices = await gateway.listInvoices();
  } catch (e) {
    console.error('[reconcile] list failed:', e.message);
    return 0;
  }
  let added = 0;
  for (const inv of invoices || []) {
    const id = inv.lago_id || inv.id;
    const status = String(inv.payment_status || '');
    if (!id || (status !== 'succeeded' && status !== 'paid')) continue;
    if (reportedCharges.has(id) || payments.some((p) => p.transactionId === id && p.success)) {
      reportedCharges.add(id);
      continue;
    }
    const cust = inv.customer || {};
    reportChargeSuccess(id, pendingGatewayCharges.get(id) || {
      method: 'mpesa',
      amount: inv.total_amount_cents ? Math.round(inv.total_amount_cents / 100) : undefined,
      phone: cust.phone || '',
      name: cust.name || '',
    });
    added++;
  }
  if (added) console.log('[reconcile] recovered', added, 'missing payment(s) into feed');
  return added;
}
const RECONCILE_MS = Math.max(30000, Number(process.env.CONFETTI_RECONCILE_MS || 300000));
// Background timers must not hold the event loop open (tests, CLI requires).
setInterval(() => { reconcileInvoices().catch(() => {}); }, RECONCILE_MS).unref();
setTimeout(() => { reconcileInvoices().catch(() => {}); }, 30000).unref();

// Claims events with FOR UPDATE SKIP LOCKED so multiple replicas are safe, and
// marks processed only after the handler ran.
async function processGatewayEvents() {
  if (!pool) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT id, payload FROM gateway_events
       WHERE processed_at IS NULL
         AND (locked_at IS NULL OR locked_at < now() - interval '1 minute')
       ORDER BY id
       LIMIT 10
       FOR UPDATE SKIP LOCKED`
    );
    if (rows.length) {
      await client.query(
        'UPDATE gateway_events SET locked_at = now() WHERE id = ANY($1::bigint[])',
        [rows.map((r) => r.id)]
      );
    }
    await client.query('COMMIT');
    for (const row of rows) {
      try {
        await handleGatewayEvent(row.payload);
      } catch (e) {
        console.error('[queue] handler failed:', e.message);
      }
      await pool.query('UPDATE gateway_events SET processed_at = now() WHERE id = $1', [row.id]);
    }
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('[queue] poll failed:', e.message);
  } finally {
    client.release();
  }
}
setInterval(() => { processGatewayEvents().catch(() => {}); }, 1000).unref();

// Operator-only: clear the demo payment feed. Requires the bearer token from
// CONFETTI_ADMIN_TOKEN; refuses everything when the token is unset.
app.post('/api/admin/purge', async (req, res) => {
  const token = process.env.CONFETTI_ADMIN_TOKEN || '';
  const auth = String(req.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token || !auth || auth !== token) return res.status(401).json({ error: 'unauthorized' });
  if (!pool) return res.status(503).json({ error: 'db-disabled' });
  try {
    const r = await pool.query('DELETE FROM payments');
    reportedCharges.clear();
    payments.length = 0;
    return res.json({ deleted: r.rowCount });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Operator-only: run the same reconciliation sweep on demand. Same
// CONFETTI_ADMIN_TOKEN guard as /api/admin/purge.
app.post('/api/admin/reconcile', async (req, res) => {
  const token = process.env.CONFETTI_ADMIN_TOKEN || '';
  const auth = String(req.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token || !auth || auth !== token) return res.status(401).json({ error: 'unauthorized' });
  try {
    const added = await reconcileInvoices();
    return res.json({ added });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/health', async (req, res) => {
  if (!pool) return res.json({ db: 'disabled' });
  try {
    const r = await pool.query('SELECT count(*)::int AS n FROM payments');
    const e = await pool.query('SELECT count(*)::int AS n FROM gateway_events WHERE processed_at IS NULL');
    res.json({ db: 'ok', payments: r.rows[0].n, pending_events: e.rows[0].n });
  } catch (err) {
    res.status(500).json({ db: 'error', message: err.message });
  }
});

app.get('/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write(': connected\n\n');
  clients.add(res);
  const keepalive = setInterval(() => {
    try { res.write(': ping\n\n'); } catch (e) { /* ignore */ }
  }, 25000);
  const cleanup = () => {
    clearInterval(keepalive);
    clients.delete(res);
  };
  // 'error' must be observed: without a listener a post-close socket failure
  // crashes the process instead of just ending this stream.
  res.on('error', cleanup);
  req.on('close', cleanup);
});

app.post('/callback', (req, res) => {
  try {
    const cb = req.body && req.body.Body && req.body.Body.stkCallback;
    if (cb) {
      const success = Number(cb.ResultCode) === 0;
      const rawItems = (cb.CallbackMetadata && cb.CallbackMetadata.Item) || [];
      const items = Array.isArray(rawItems) ? rawItems : [];
      const meta = {};
      for (const it of items) {
        if (it && it.Name != null) meta[it.Name] = it.Value;
      }
      const amount = meta.Amount != null ? Number(meta.Amount) : 0;
      const transactionId = meta.MpesaReceiptNumber != null
        ? String(meta.MpesaReceiptNumber)
        : String(cb.CheckoutRequestID || cb.MerchantRequestID || Date.now());
      const phoneRaw = meta.PhoneNumber != null ? String(meta.PhoneNumber) : '';
      const masked = maskPhone(phoneRaw);
      addPayment({
        payer: 'M-Pesa ' + masked,
        amount: isNaN(amount) ? 0 : amount,
        phone: masked,
        time: parseTransactionDate(meta.TransactionDate),
        transactionId,
        success,
      });
    }
  } catch (e) { /* ignore malformed callbacks */ }
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

function nairobiDayKey(d) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d);
}
function isToday(iso) {
  // M-Pesa money moves on Nairobi wall-clock days. Comparing server-local
  // calendar days misattributes payments whenever TZ != Africa/Nairobi.
  const d = new Date(iso);
  if (isNaN(d.getTime())) return false;
  return nairobiDayKey(d) === nairobiDayKey(new Date());
}

app.get('/api/stats', (req, res) => {
  const today = payments.filter((p) => isToday(p.time));
  const ok = today.filter((p) => p.success);
  const failed = today.filter((p) => !p.success).length;
  const sum = ok.reduce((a, p) => a + (Number(p.amount) || 0), 0);
  let biggest = null;
  for (const p of ok) {
    // Compare numerically: string amounts compare lexicographically
    // ('500' > '1000'), electing the wrong "biggest" payment.
    if (!biggest || Number(p.amount) > Number(biggest.amount)) {
      biggest = { amount: p.amount, payer: p.payer, transactionId: p.transactionId };
    }
  }
  res.json({ count: ok.length, sum, biggest, failed });
});

// Public, non-secret display settings for the counter screen.
app.get('/api/config', (req, res) => {
  res.json({
    merchant: process.env.MERCHANT_NAME || 'Spidmax',
    paybill: process.env.MPESA_SHORTCODE || '615395',
  });
});

app.get('/screen', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'screen.html'));
});

app.get('/api/payments', (req, res) => {
  const rawLimit = req.query.limit;
  // Strict Number(): parseInt('20abc') silently returned 20 and there was no
  // upper bound, so ?limit=9999999999 forced a maximal scan every request.
  let limit = (typeof rawLimit === 'string' || typeof rawLimit === 'number') ? Number(rawLimit) : NaN;
  if (!Number.isInteger(limit) || limit <= 0) limit = 20;
  limit = Math.min(limit, 100);
  res.json(payments.slice(-limit).reverse());
});

// Daraja (Safaricom) STK-push
function normalizePhone(raw) {
  const input = String(raw == null ? '' : raw);
  // Reject anything outside a plain phone shape instead of silently stripping
  // letters and accepting the residue (e.g. '07ab12cd5678' must not verify).
  if (/[^0-9+\s\-().]/.test(input)) return null;
  const s = input.replace(/\D/g, '');
  if (s.length === 10 && (s.startsWith('07') || s.startsWith('01'))) return '254' + s.slice(1);
  if (s.length === 12 && s.startsWith('254') && (s[3] === '7' || s[3] === '1')) return s;
  if (s.length === 9 && (s[0] === '7' || s[0] === '1')) return '254' + s;
  return null;
}

function buildStkPassword(shortcode, passkey, timestamp) {
  return Buffer.from(String(shortcode) + String(passkey) + String(timestamp)).toString('base64');
}

function stampNow(d) {
  const t = d || new Date();
  const p = (n, l) => String(n).padStart(l || 2, '0');
  return t.getFullYear() + p(t.getMonth() + 1) + p(t.getDate()) + p(t.getHours()) + p(t.getMinutes()) + p(t.getSeconds());
}

function darajaBaseUrl() {
  return process.env.MPESA_ENV === 'production'
    ? 'https://api.safaricom.co.ke'
    : 'https://sandbox.safaricom.co.ke';
}

function darajaConfigured() {
  return Boolean(process.env.MPESA_CONSUMER_KEY && process.env.MPESA_CONSUMER_SECRET &&
    process.env.MPESA_SHORTCODE && process.env.MPESA_PASSKEY);
}

const _tokenCache = { token: null, expiresAt: 0 };

async function getAccessToken() {
  if (_tokenCache.token && Date.now() < _tokenCache.expiresAt - 60000) return _tokenCache.token;
  const key = process.env.MPESA_CONSUMER_KEY;
  const secret = process.env.MPESA_CONSUMER_SECRET;
  if (!key || !secret) {
    const err = new Error('daraja token request failed');
    err.daraja = { errorMessage: 'not-configured' };
    throw err;
  }
  const creds = Buffer.from(key + ':' + secret).toString('base64');
  let res;
  try {
    res = await fetch(darajaBaseUrl() + '/oauth/v1/generate?grant_type=client_credentials', {
      headers: { Authorization: 'Basic ' + creds },
    });
  } catch (e) {
    const err = new Error('daraja token request failed');
    err.daraja = { errorMessage: String((e && e.message) || e) };
    throw err;
  }
  let body = {};
  try { body = await res.json(); } catch (e) { body = {}; }
  if (!res.ok || !body.access_token) {
    const err = new Error('daraja token request failed');
    err.daraja = body;
    err.status = res.status;
    throw err;
  }
  // expires_in is authoritative. The old `isNaN(ttl) ? 3599 : Number(ttl)`
  // cached 0/negative/garbage ttls as already-expired entries (fetch thrash)
  // and cached Infinity forever (stale token reuse).
  const ttl = Number(body.expires_in);
  const ttlSafe = (Number.isFinite(ttl) && ttl > 0) ? ttl : 3599;
  _tokenCache.token = body.access_token;
  _tokenCache.expiresAt = Date.now() + ttlSafe * 1000;
  return _tokenCache.token;
}

function darajaErrorPayload(body, res) {
  const msg = (body && (body.errorMessage || body.ResponseDescription || body.error_description)) ||
    ('Daraja request failed' + (res ? ' (HTTP ' + res.status + ')' : ''));
  return { errorMessage: msg, detail: body };
}

app.post('/api/pay', async (req, res) => {
  const method = String((req.body && req.body.method) || 'mpesa').toLowerCase();
  const phone = normalizePhone(req.body && req.body.phone);
  const email = String((req.body && req.body.email) || '').trim();
  const amount = Number(req.body && req.body.amount);

  if (method !== 'mpesa' && method !== 'card') {
    return res.status(400).json({ error: 'invalid-method' });
  }
  if (!Number.isInteger(amount) || amount < 1 || amount > 150000) {
    return res.status(400).json({ error: 'invalid-amount' });
  }
  if (method === 'mpesa' && !phone) return res.status(400).json({ error: 'invalid-phone' });
  if (method === 'card' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return res.status(400).json({ error: 'invalid-email' });
  }

  if (useGateway()) {
    try {
      const customer = method === 'card'
        ? await gateway.ensureCardCustomer(email)
        : await gateway.ensureCustomer(phone);
      await gateway.ensureAddOn();
      // App sends whole KES; Lago expects minor units (×100).
      const invoice = await gateway.createInvoice(customer.external_id, amount * 100);
      const details = await gateway.requestPayment(invoice.lago_id);
      const chargeMeta = { method, phone, email, amount, createdAt: Date.now() };
      pendingGatewayCharges.set(invoice.lago_id, chargeMeta);
      scheduleChargeWatch(invoice.lago_id, chargeMeta);
      broadcast('pending', {
        id: invoice.lago_id,
        amount,
        method,
        payer: payerLabel({ method, phone, email }),
        time: new Date().toISOString(),
      });
      return res.json({
        checkoutRequestID: invoice.lago_id,
        method,
        // Shown to manual paybill payers: Daraja echoes this back as
        // BillRefNumber, and the gateway matches it to the invoice.
        paybill: process.env.MPESA_SHORTCODE || null,
        accountReference: invoice.number || invoice.lago_id,
        customerMessage: method === 'card'
          ? 'Card checkout ready via Lago gateway'
          : 'STK push sent via Lago gateway',
        paymentUrl: details.payment_url || null,
      });
    } catch (e) {
      const g = (e && e.gateway) || {};
      if (g.status === 400 || g.status === 422) {
        return res.status(400).json({ error: 'gateway-validation', errorMessage: g.errorMessage });
      }
      return res.status(502).json({ errorMessage: g.errorMessage || String((e && e.message) || e) });
    }
  }

  if (method === 'card') {
    return res.status(501).json({ error: 'not-configured', hint: 'card rail requires the Lago gateway (set LAGO_API_KEY)' });
  }

  if (!darajaConfigured()) {
    return res.status(501).json({ error: 'not-configured', hint: 'set Daraja env vars' });
  }
  // phone and amount were validated above for both backends.
  const shortcode = process.env.MPESA_SHORTCODE;
  const passkey = process.env.MPESA_PASSKEY;
  const stamp = stampNow();
  const txType = process.env.MPESA_TYPE || 'CustomerPayBillOnline';
  // Daraja POSTs the payment result here. PUBLIC_URL is documented as the
  // site BASE (e.g. https://confetti.spidmax.win), so always resolve it to
  // the /callback endpoint; never hand Daraja a bare root URL (404 = lost
  // payments). Accept a full /callback URL too for backward compatibility.
  const publicBase = (process.env.PUBLIC_URL || 'https://confetti.spidmax.win').replace(/\/+$/, '');
  const callBackURL = /\/callback\/?$/i.test(publicBase)
    ? publicBase
    : publicBase + '/callback';
  let token;
  try {
    token = await getAccessToken();
  } catch (e) {
    const d = (e && e.daraja) || {};
    return res.status(502).json({ errorMessage: d.errorMessage || d.ResponseDescription || d.error_description || 'token request failed' });
  }
  let resp;
  try {
    resp = await fetch(darajaBaseUrl() + '/mpesa/stkpush/v1/processrequest', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        BusinessShortCode: shortcode,
        Password: buildStkPassword(shortcode, passkey, stamp),
        Timestamp: stamp,
        TransactionType: txType,
        Amount: amount,
        PartyA: phone,
        PartyB: shortcode,
        PhoneNumber: phone,
        CallBackURL: callBackURL,
        AccountReference: 'mpesa-confetti',
        TransactionDesc: 'payment',
      }),
    });
  } catch (e) {
    return res.status(502).json({ errorMessage: String((e && e.message) || e) });
  }
  let body = {};
  try { body = await resp.json(); } catch (e) { body = {}; }
  if (!resp.ok || String(body.ResponseCode) !== '0') {
    const p = darajaErrorPayload(body, resp);
    return res.status(502).json(p);
  }
  broadcast('pending', {
    id: body.CheckoutRequestID,
    amount,
    method: 'mpesa',
    payer: payerLabel({ method: 'mpesa', phone }),
    time: new Date().toISOString(),
  });
  return res.json({ checkoutRequestID: body.CheckoutRequestID, customerMessage: body.CustomerMessage });
});

app.get('/api/pay/:checkoutRequestID', async (req, res) => {
  const chargeKey = String(req.params.checkoutRequestID || '');

  if (useGateway()) {
    if (!chargeKey || chargeKey.length > 200) {
      return res.status(400).json({ error: 'invalid-checkoutRequestID' });
    }
    const local = pendingGatewayCharges.get(chargeKey);
    try {
      const invoice = await gateway.getInvoice(chargeKey);
      const status = String(invoice.payment_status || 'pending');
      if (status === 'succeeded' || status === 'paid') {
        reportChargeSuccess(chargeKey, local);
        pendingGatewayCharges.delete(chargeKey);
        return res.json({ status: 'confirmed', resultDesc: 'paid', transactionId: chargeKey });
      }
      if (status === 'failed') {
        if (local) {
          addPayment({
            payer: payerLabel(local),
            amount: local.amount,
            phone: local.method === 'card' ? '' : maskPhone(local.phone),
            time: new Date().toISOString(),
            transactionId: chargeKey,
            success: false,
            errorMessage: 'payment failed',
          });
          pendingGatewayCharges.delete(chargeKey);
        }
        return res.json({ status: 'failed', resultDesc: 'payment failed' });
      }
      return res.json({ status: 'pending' });
    } catch (e) {
      const g = (e && e.gateway) || {};
      return res.status(502).json({ errorMessage: g.errorMessage || String((e && e.message) || e) });
    }
  }

  if (!darajaConfigured()) {
    return res.status(501).json({ error: 'not-configured', hint: 'set Daraja env vars' });
  }
  // The ID is forwarded to Daraja verbatim; reject empty/absurd values here
  // instead of proxying junk (or a multi-MB path) upstream.
  const checkoutRequestID = String(req.params.checkoutRequestID || '');
  if (!checkoutRequestID || checkoutRequestID.length > 200) {
    return res.status(400).json({ error: 'invalid-checkoutRequestID' });
  }
  const shortcode = process.env.MPESA_SHORTCODE;
  const passkey = process.env.MPESA_PASSKEY;
  const stamp = stampNow();
  let token;
  try {
    token = await getAccessToken();
  } catch (e) {
    const d = (e && e.daraja) || {};
    return res.status(502).json({ errorMessage: d.errorMessage || d.ResponseDescription || d.error_description || 'token request failed' });
  }
  let resp;
  try {
    resp = await fetch(darajaBaseUrl() + '/mpesa/stkpushquery/v1/query', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        BusinessShortCode: shortcode,
        CheckoutRequestID: checkoutRequestID,
        Password: buildStkPassword(shortcode, passkey, stamp),
        Timestamp: stamp,
      }),
    });
  } catch (e) {
    return res.status(502).json({ errorMessage: String((e && e.message) || e) });
  }
  let body = {};
  try { body = await resp.json(); } catch (e) { body = {}; }
  if (!resp.ok || String(body.ResponseCode) !== '0') {
    const p = darajaErrorPayload(body, resp);
    return res.status(502).json(p);
  }
  const rc = Number(body.ResultCode);
  if (rc === 0) return res.json({ status: 'confirmed', resultCode: body.ResultCode, resultDesc: body.ResultDesc, raw: body });
  if (rc === 1032 || rc === 1 || rc === 1037) return res.json({ status: 'pending', resultCode: body.ResultCode, resultDesc: body.ResultDesc });
  return res.json({ status: 'failed', resultCode: body.ResultCode, resultDesc: body.ResultDesc });
});

// Simulator
const NAMES = ['Wanjiku', 'Otieno', 'Achieng', 'Kamau', 'Njeri', 'Omondi',
  'Chebet', 'Kiprop', 'Mutiso', 'Akinyi', 'Njoroge', 'Wambui'];
const AMOUNTS = [50, 100, 200, 500, 1000, 1500, 2000, 5000];
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function randInt(n) {
  return Math.floor(Math.random() * n);
}

function randomTransactionId() {
  let s = 'QHX';
  for (let i = 0; i < 7; i++) s += ALNUM[randInt(ALNUM.length)];
  return s;
}

function randomPhone() {
  let s = '2547';
  for (let i = 0; i < 8; i++) s += String(randInt(10));
  return s;
}

function simulateOne() {
  const success = Math.random() < 0.9;
  const phoneRaw = randomPhone();
  const masked = maskPhone(phoneRaw);
  const name = NAMES[randInt(NAMES.length)];
  addPayment({
    payer: name + ' (' + masked + ')',
    amount: AMOUNTS[randInt(AMOUNTS.length)],
    phone: masked,
    time: new Date().toISOString(),
    transactionId: randomTransactionId(),
    success,
  });
}

// Keep malformed/unsupported request bodies from reaching Express's default
// HTML error page (which logs a full stack trace). Respond with a small JSON
// error and only log a one-line summary.
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (res.headersSent) return next(err);
  const code = err && err.status >= 400 && err.status < 500 ? err.status : 400;
  if (err && err.type === 'encoding.unsupported') {
    return res.status(415).json({ error: 'unsupported-content-encoding' });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'invalid-json-body' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'body-too-large' });
  }
  console.error('request error:', (err && err.message) || 'unknown');
  return res.status(code).json({ error: 'bad-request' });
});

if (require.main === module || !module.parent) {
  if (process.env.SIMULATE !== 'false') {
    (function loop() {
      const delay = 6000 + Math.random() * 6000;
      setTimeout(() => {
        simulateOne();
        loop();
      }, delay);
    })();
  }

  app.listen(PORT, () => {
    console.log('mpesa-confetti listening on ' + PORT);
  });
}

module.exports = { app, normalizePhone, buildStkPassword, stampNow, darajaBaseUrl, getAccessToken, maskPhone, parseTransactionDate, isToday, addPayment, broadcast, clients, _tokenCache };
