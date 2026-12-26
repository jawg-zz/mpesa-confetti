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
];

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
  if (!tableNames.includes('payments')) throw new Error('Migration verification failed: payments table missing.');
  if (!tableNames.includes('webhook_inbox')) throw new Error('Migration verification failed: webhook_inbox table missing.');
  if (!tableNames.includes('shadow_payments')) throw new Error('Migration verification failed: shadow_payments table missing.');
  await client.query('ROLLBACK'); // rehearsal leaves no database changes behind
  console.log('Disposable migration rehearsal passed; transaction rolled back. Objects:', tableNames.join(', '));
} catch (error) { await client.query('ROLLBACK'); throw error; } finally { await client.end(); }
