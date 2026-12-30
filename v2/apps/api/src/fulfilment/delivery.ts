import { createHmac } from 'node:crypto';
import { lookup } from 'node:dns';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { actions, type Merchant } from './eligibility';

export interface Job {
  id: string; merchant: Merchant; action: typeof actions[Merchant]; payment_id: string;
  account_id: string; match_id: string; product_id: string | null;
  lease_token: string; attempts: number;
}
interface Route { url: string; key: string }
export function routes(env: NodeJS.ProcessEnv) {
  const result = new Map<Merchant, Route>();
  if (env.CONFETTI_V2_FULFILMENT_ENABLED !== 'true') return result;
  for (const merchant of Object.keys(actions) as Merchant[]) {
    const prefix = `CONFETTI_V2_FULFILMENT_${merchant.slice(8).toUpperCase()}`;
    const url = env[`${prefix}_URL`], key = env[`${prefix}_KEY`];
    if (url === undefined && key === undefined) continue;
    if (!url || !key || !/^[\x21-\x7e]{32,256}$/.test(key)
      || !/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?:\/[a-zA-Z0-9_-]+)*\/?$/.test(url)
      || /\.(local|internal|localhost|home|lan)$/.test(new URL(url).hostname)
      || [...result.values()].some(r => r.key === key || new URL(r.url).href === new URL(url).href))
      throw new Error(`Invalid fulfilment route: ${merchant}`);
    result.set(merchant, { url, key });
  }
  return result;
}

export function publicIPv4(ip: string) {
  const [a,b,c] = ip.split('.').map(Number);
  return isIP(ip) === 4 && ![0,10,127].includes(a) && a < 224 && !(a === 100 && b >= 64 && b <= 127)
    && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31)
    && !(a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99)))
    && !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    && !(a === 203 && b === 0 && c === 113);
}
export type Send = (url: string, body: string, headers: Record<string,string>, signal: AbortSignal) => Promise<number>;
// Validate the actual address used by this socket (no second DNS resolution).
export const post: Send = (url, body, headers, signal) => new Promise((resolve, reject) => {
  const req = request(url, { method: 'POST', headers, signal, agent: false, family: 4,
    lookup(host, _options, callback) {
      lookup(host, 4, (error, address) => {
        if (error || !publicIPv4(address)) return callback(new Error('unsafe address'), '', 4);
        callback(null, address, 4);
      });
    },
  }, res => {
    resolve(res.statusCode ?? 0); // native https never follows redirects
    res.destroy();
  });
  req.on('error', reject);
  req.end(body);
});

export async function deliver(job: Job, route: Route, send: Send) {
  const body = JSON.stringify({ version: 1, id: job.id, merchant: job.merchant, action: job.action,
    paymentId: job.payment_id, accountId: job.account_id, ...(job.action === 'wallet.credited_notice'
      ? { lagoCreditId: job.match_id } : { orderId: job.match_id, productId: job.product_id }) });
  const timestamp = String(Math.floor(Date.now()/1000));
  const signature = createHmac('sha256', route.key).update(`${timestamp}.${body}`).digest('hex');
  try {
    const status = await send(route.url, body, { 'Content-Type': 'application/json', 'Idempotency-Key': job.id,
      'X-Confetti-Timestamp': timestamp, 'X-Confetti-Signature': `v1=${signature}` }, AbortSignal.timeout(5000));
    return status >= 200 && status < 300 ? null : 'http';
  } catch { return 'transport'; }
}
