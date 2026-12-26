import { readFile } from 'node:fs/promises';
import { Client } from 'pg';

const connectionString = process.env.CONFETTI_REHEARSAL_DATABASE_URL;
if (!connectionString) throw new Error('Set CONFETTI_REHEARSAL_DATABASE_URL to a disposable local PostgreSQL database.');
const url = new URL(connectionString);
const dbName = decodeURIComponent(url.pathname.slice(1)).toLowerCase();
const host = url.hostname.toLowerCase();
if (!['localhost', '127.0.0.1', '::1'].includes(host)) throw new Error('Refusing rehearsal: database host must be loopback.');
if (!/(test|rehears|disposable|scratch)/.test(dbName)) throw new Error('Refusing rehearsal: database name must include test, rehearse, disposable, or scratch.');
const foundationSql = await readFile(new URL('../database/migrations/001_v2_foundation.sql', import.meta.url), 'utf8');
const webhookInboxSql = await readFile(new URL('../database/migrations/002_webhook_inbox.sql', import.meta.url), 'utf8');
const client = new Client({ connectionString });
await client.connect();
try {
  await client.query('BEGIN');
  await client.query(foundationSql);
  await client.query("INSERT INTO confetti_v2.schema_migrations(version) VALUES ('001_v2_foundation') ON CONFLICT (version) DO NOTHING");
  await client.query(webhookInboxSql);
  await client.query("INSERT INTO confetti_v2.schema_migrations(version) VALUES ('002_webhook_inbox') ON CONFLICT (version) DO NOTHING");
  const check = await client.query("SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema='confetti_v2' ORDER BY table_name");
  const tableNames = check.rows.map((row: { table_name: string }) => row.table_name);
  if (!tableNames.includes('payments')) throw new Error('Migration verification failed: payments table missing.');
  if (!tableNames.includes('webhook_inbox')) throw new Error('Migration verification failed: webhook_inbox table missing.');
  await client.query('ROLLBACK'); // rehearsal leaves no database changes behind
  console.log('Disposable migration rehearsal passed; transaction rolled back. Objects:', tableNames.join(', '));
} catch (error) { await client.query('ROLLBACK'); throw error; } finally { await client.end(); }
