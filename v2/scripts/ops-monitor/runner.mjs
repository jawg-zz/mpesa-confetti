import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { check } from '../delivery-check.mjs';

const composeId = 'aeUjjs-S_MDHHPYDHeSPI';
const origin = 'https://confetti.spidmax.win';
const configPath = join(homedir(), '.openclaw/tools/lib/node_modules/@dokploy/cli/config.json');
const failure = alert => ({ ok: false, alerts: [alert] });

async function compose({ url, token }, request) {
  const base = new URL(url);
  if (base.protocol !== 'https:' || (url !== base.origin && url !== `${base.origin}/`) ||
      typeof token !== 'string' || !/^[!-~]+$/.test(token)) throw new Error();
  const endpoint = new URL('/api/trpc/compose.one', base);
  endpoint.searchParams.set('input', JSON.stringify({ json: { composeId } }));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await request(endpoint.href, {
      method: 'GET', headers: { 'x-api-key': token, Accept: 'application/json' },
      redirect: 'error', cache: 'no-store', signal: controller.signal,
    });
    if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') throw new Error();
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > 1024 * 1024) throw new Error();
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.error) throw new Error();
    return body.result.data.json;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function productionEnv(row) {
  if (row?.composeId !== composeId || row.name !== 'confetti-v2-prod' || row.owner !== 'jawg-zz' ||
      row.repository !== 'mpesa-confetti' || row.branch !== 'production' || typeof row.env !== 'string') return null;
  const env = { CONFETTI_V2_ORIGIN: origin };
  for (const line of row.env.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?(CONFETTI_V2_(?:(?:READ|ADMIN)_TOKEN|OPERATIONS_ENABLED|MONITOR_(?:BUSINESS|SESSION)))\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const [, key, raw] = match;
    const value = raw.replace(/^(['"])(.*)\1$/, '$2');
    if (Object.hasOwn(env, key) || !/^[A-Za-z0-9._~+\/=-]+$/.test(value)) return null;
    env[key] = value;
  }
  return env;
}

export async function run(read = readFile, request = fetch) {
  let stage = 'configuration';
  try {
    const config = JSON.parse(await read(configPath, 'utf8'));
    stage = 'dokploy';
    const row = await compose(config, request);
    stage = 'configuration';
    const env = productionEnv(row);
    if (!env) return failure(stage);
    stage = 'monitor';
    return await check(env, request, true);
  } catch {
    return failure(stage);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = process.argv.length === 2 ? await run() : failure('configuration');
  // A reported incident is a successful execution; nonzero exits corrupt aggregated output.
  console.log(JSON.stringify(result));
}
