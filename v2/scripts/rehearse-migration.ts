import { readFile } from 'node:fs/promises';
import { Client } from 'pg';

const connectionString = process.env.CONFETTI_REHEARSAL_DATABASE_URL;
if (!connectionString) throw new Error('Set CONFETTI_REHEARSAL_DATABASE_URL to a disposable local PostgreSQL database.');
const url = new URL(connectionString);
const dbName = decodeURIComponent(url.pathname.slice(1)).toLowerCase();
const host = url.hostname.toLowerCase();
if (!['localhost', '127.0.0.1', '::1'].includes(host)) throw new Error('Refusing rehearsal: database host must be loopback.');
if (!/(test|rehears|disposable|scratch)/.test(dbName)) throw new Error('Refusing rehearsal: database name must include test, rehearse, disposable, or scratch.');

const MIGRATIONS: Array<{ file: string; version: string }> = [
  { file: '001_v2_foundation.sql', version: '001_v2_foundation' },
  { file: '002_webhook_inbox.sql', version: '002_webhook_inbox' },
  { file: '003_shadow_payments.sql', version: '003_shadow_payments' },
  { file: '004_shadow_promotion.sql', version: '004_shadow_promotion' },
  { file: '005_shadow_method_correction.sql', version: '005_shadow_method_correction' },
  { file: '006_access_rate_limits.sql', version: '006_access_rate_limits' },
  { file: '007_delivery.sql', version: '007_delivery' },
  { file: '008_operations.sql', version: '008_operations' },
  { file: '010_fulfilment.sql', version: '010_fulfilment' },
  { file: '011_fulfilment_matches.sql', version: '011_fulfilment_matches' },
];

async function rehearse() {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query('BEGIN');
    for (const migration of MIGRATIONS) {
      const sql = await readFile(new URL(`../database/migrations/${migration.file}`, import.meta.url), 'utf8');
      await client.query(sql);
      await client.query(`INSERT INTO confetti_v2.schema_migrations(version) VALUES ('${migration.version}') ON CONFLICT (version) DO NOTHING`);
    }
    const check = await client.query("SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema='confetti_v2' ORDER BY table_name");
    const tableNames = check.rows.map((row: { table_name: string }) => row.table_name);
    const { rows: applied } = await client.query('SELECT version FROM confetti_v2.schema_migrations');
    const versions = new Set(applied.map(row => row.version));
    if (MIGRATIONS.some(({version}) => !versions.has(version))) throw new Error('Migration version missing.');
    for (const name of ['delivery_scan','delivery_exception','ops_account','ops_binding','fulfilment_outbox','fulfilment_evidence','fulfilment_match']) {
      if (!tableNames.includes(name)) throw new Error(`Migration verification failed: ${name} missing.`);
    }
    await client.query('SELECT id FROM confetti_v2.fulfilment_dispatchable LIMIT 0');
    if (!tableNames.includes('payments')) throw new Error('Migration verification failed: payments table missing.');
    if (!tableNames.includes('webhook_inbox')) throw new Error('Migration verification failed: webhook_inbox table missing.');
    if (!tableNames.includes('shadow_payments')) throw new Error('Migration verification failed: shadow_payments table missing.');
    if (!tableNames.includes('access_rate_limits')) throw new Error('Migration verification failed: access_rate_limits table missing.');
    const shadowPromotionCheck = await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema='confetti_v2' AND table_name='shadow_payments' AND column_name IN ('promoted_at', 'promoted_payment_id') ORDER BY column_name");
    const shadowPromotionColumns = shadowPromotionCheck.rows.map((row: { column_name: string }) => row.column_name);
    if (!shadowPromotionColumns.includes('promoted_at')) throw new Error('Migration verification failed: shadow_promotion promoted_at column missing on shadow_payments.');
    if (!shadowPromotionColumns.includes('promoted_payment_id')) throw new Error('Migration verification failed: shadow_promotion promoted_payment_id column missing on shadow_payments.');
    const shadowCorrectionCheck = await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema='confetti_v2' AND table_name='shadow_payments' AND column_name IN ('method_corrected_at', 'method_corrected_from', 'method_correction_note') ORDER BY column_name");
    const shadowCorrectionColumns = shadowCorrectionCheck.rows.map((row: { column_name: string }) => row.column_name);
    if (!shadowCorrectionColumns.includes('method_corrected_at')) throw new Error('Migration verification failed: shadow_method_correction method_corrected_at column missing on shadow_payments.');
    if (!shadowCorrectionColumns.includes('method_corrected_from')) throw new Error('Migration verification failed: shadow_method_correction method_corrected_from column missing on shadow_payments.');
    if (!shadowCorrectionColumns.includes('method_correction_note')) throw new Error('Migration verification failed: shadow_method_correction method_correction_note column missing on shadow_payments.');
    const accessRateLimitCheck = await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema='confetti_v2' AND table_name='access_rate_limits' AND column_name IN ('client_key', 'window_start', 'window_expires_at', 'attempts') ORDER BY column_name");
    const accessRateLimitColumns = accessRateLimitCheck.rows.map((row: { column_name: string }) => row.column_name);
    for (const column of ['client_key', 'window_start', 'window_expires_at', 'attempts']) {
      if (!accessRateLimitColumns.includes(column)) throw new Error(`Migration verification failed: access_rate_limits ${column} column missing.`);
    }
    await client.query('ROLLBACK'); // rehearsal leaves no database changes behind
    console.log('Disposable migration rehearsal passed; transaction rolled back. Objects:', tableNames.join(', '));
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { await client.end(); }
}
void rehearse();
