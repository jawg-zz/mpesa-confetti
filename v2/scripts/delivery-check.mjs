import { pathToFileURL } from 'node:url';

const count = value => Number.isSafeInteger(value) && value >= 0;

export function assess(metrics, requireMonitorFields = false) {
  const { inbox, reconciliation: scan, delivery, lago, outbox } = metrics ?? {};
  if (metrics?.enabled !== true || metrics.readProtected !== true || metrics.windowHours !== 24 ||
      ![inbox?.pending, inbox?.oldestSeconds, inbox?.failed, inbox?.stalled, inbox?.ignoredSucceeded,
        inbox?.conflicts, scan?.exceptions, scan?.failures, delivery?.reconciliationOnly].every(count) ||
      !(scan.ageSeconds === null || count(scan.ageSeconds)) || ![true, false, null].includes(lago?.reachable)) return ['metrics'];
  // Legacy standalone callers may still supply a pre-monitor snapshot. The
  // production runner requires both extensions, including an explicit off flag.
  const extended = requireMonitorFields || 'lastCompleteAt' in scan || 'completeAgeSeconds' in scan || 'outbox' in metrics;
  if (extended && (!(scan.completeAgeSeconds === null || count(scan.completeAgeSeconds)) ||
      typeof outbox?.enabled !== 'boolean' ||
      (outbox.enabled && ![outbox.dead, outbox.overdue, outbox.excluded].every(count)))) return ['metrics'];
  const alerts = [];
  if (inbox.oldestSeconds >= 120 || inbox.pending >= 100) alerts.push('backlog');
  if (inbox.failed) alerts.push('failed');
  if (inbox.stalled) alerts.push('stalled');
  if (inbox.ignoredSucceeded) alerts.push('ignored-success');
  if (inbox.conflicts || scan.exceptions) alerts.push('exceptions');
  if (delivery.reconciliationOnly) alerts.push('reconciliation-only');
  if (scan.failures) alerts.push('reconciliation-failed');
  if (scan.ageSeconds === null || scan.ageSeconds >= 900) alerts.push('stale');
  if (extended && (scan.completeAgeSeconds === null || scan.completeAgeSeconds >= 86400)) alerts.push('scan-incomplete');
  if (outbox?.enabled) {
    if (outbox.dead) alerts.push('outbox-dead');
    if (outbox.overdue) alerts.push('outbox-overdue');
    if (outbox.excluded) alerts.push('outbox-excluded');
  }
  if (lago.reachable !== true) alerts.push('lago');
  return alerts;
}

const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
function screenSnapshot(frame) {
  // Operations emits one default-message JSON array, not legacy ping/payment events.
  const data = /^data: *([^\r\n]+)$/.exec(frame);
  if (!data) return false;
  const rows = JSON.parse(data[1]);
  return Array.isArray(rows) && rows.length <= 100 && rows.every(row =>
    row && Object.keys(row).length === 6 && uuid(row.id) && row.status === 'succeeded' &&
    row.currency === 'KES' && ['mpesa','card'].includes(row.method) && Number.isSafeInteger(row.amountMinor) &&
    row.amountMinor >= 100 && row.amountMinor <= 100000000 && typeof row.createdAt === 'string' &&
    Number.isFinite(Date.parse(row.createdAt)));
}

async function probe(fetchImpl, url, auth = {}, stream = false) {
  const controller = new AbortController();
  const timeout = stream === 'screen' ? 10000 : stream ? 22000 : 5000;
  const timer = setTimeout(() => controller.abort(), timeout);
  const headers = { ...auth, Accept: stream ? 'text/event-stream' : 'application/json' };
  try {
    const response = await fetchImpl(url, { headers, signal: controller.signal, redirect: 'error', cache: 'no-store' });
    if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== headers.Accept) return null;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0, text = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return stream ? null : JSON.parse(text + decoder.decode());
      bytes += value.byteLength;
      if (bytes > 65536) return null;
      text += decoder.decode(value, { stream: true });
      if (stream) {
        const frames = text.split(/\r?\n\r?\n/);
        text = frames.pop();
        if (stream === 'screen' && frames.length) return screenSnapshot(frames[0]);
        if (frames.some(frame => /^event: *(ping|payment)\r?$/m.test(frame) && /^data: *\S/m.test(frame))) return true;
      }
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function scopedStream(fetchImpl, api, env) {
  const session = env.CONFETTI_V2_MONITOR_SESSION;
  const business = env.CONFETTI_V2_MONITOR_BUSINESS;
  if (typeof session !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(session) ||
      session === env.CONFETTI_V2_ADMIN_TOKEN?.trim() || session === env.CONFETTI_V2_READ_TOKEN?.trim() ||
      !['spidmax-wifi','spidmax-cyber','spidmax-wallet'].includes(business)) return false;
  const auth = { Cookie: `__Host-confetti_ops=${session}` };
  const actor = await probe(fetchImpl, `${api}/operations/me`, auth);
  if (actor?.role !== 'screen' || actor.business !== business || !uuid(actor.id)) return false;
  return probe(fetchImpl, `${api}/operations/events`, auth, 'screen');
}

export async function check(env, fetchImpl = fetch, requireMonitorFields = false) {
  const invalid = { ok: false, alerts: ['configuration'] };
  const read = env.CONFETTI_V2_READ_TOKEN?.trim(), admin = env.CONFETTI_V2_ADMIN_TOKEN?.trim();
  const mode = env.CONFETTI_V2_OPERATIONS_ENABLED;
  const scoped = mode === 'true';
  if (![undefined, 'false', 'true'].includes(mode) || !admin || (!scoped && !read) || read === admin) return invalid;
  let base;
  try { base = new URL(env.CONFETTI_V2_ORIGIN); } catch { return invalid; }
  const localLegacy = !scoped && base.protocol === 'http:' && ['127.0.0.1','[::1]','localhost'].includes(base.hostname);
  if (base.username || base.password || base.search || base.hash || base.pathname !== '/' ||
      (base.protocol !== 'https:' && !localLegacy)) return invalid;
  const api = `${base.origin}/api`;
  const [health, stream, metrics] = await Promise.all([
    probe(fetchImpl, `${api}/health`),
    scoped ? scopedStream(fetchImpl, api, env)
      : probe(fetchImpl, `${api}/payments/events`, { Authorization: `Bearer ${read}` }, true),
    probe(fetchImpl, `${api}/admin/delivery-health`, { Authorization: `Bearer ${admin}` }),
  ]);
  const alerts = assess(metrics, requireMonitorFields);
  if (health?.status !== 'ok' || health.realPayments !== true) alerts.push('api');
  if (!stream) alerts.push(scoped ? 'scoped-sse' : 'sse');
  return { ok: !alerts.length, alerts };
}

async function main() {
  let result = { ok: false, alerts: ['configuration'] };
  try { if (process.argv.length === 2) result = await check(process.env, fetch, true); } catch { /* never echo errors */ }
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
