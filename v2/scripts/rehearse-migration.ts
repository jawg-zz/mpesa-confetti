import { readFile } from 'node:fs/promises';
import { Client } from 'pg';

const connectionString = process.env.CONFETTI_REHEARSAL_DATABASE_URL;
if (!connectionString) throw new Error('Set CONFETTI_REHEARSAL_DATABASE_URL to a disposable local PostgreSQL database.');
const url = new URL(connectionString);
const dbName = decodeURIComponent(url.pathname.slice(1)).toLowerCase();
const host = url.hostname.toLowerCase();
if (!['localhost', '127.0.0.1', '::1'].includes(host)) throw new Error('Refusing rehearsal: database host must be loopback.');
if (!/(test|rehears|disposable|scratch)/.test(dbName)) throw new Error('Refusing rehearsal: database name must include test, rehearse, disposable, or scratch.');
const sql = await readFile(new URL('../database/migrations/001_v2_foundation.sql', import.meta.url), 'utf8');
const client = new Client({ connectionString });
await client.connect();
try {
  await client.query('BEGIN');
  await client.query(sql);
  await client.query("INSERT INTO confetti_v2.schema_migrations(version) VALUES ('001_v2_foundation') ON CONFLICT (version) DO NOTHING");
  const check = await client.query("SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema='confetti_v2' ORDER BY table_name");
  if (!check.rows.some((row: { table_name: string }) => row.table_name === 'payments')) throw new Error('Migration verification failed: payments table missing.');
  await client.query('ROLLBACK'); // rehearsal leaves no database changes behind
  console.log('Disposable migration rehearsal passed; transaction rolled back. Objects:', check.rows.map((r: { table_name: string }) => r.table_name).join(', '));
} catch (error) { await client.query('ROLLBACK'); throw error; } finally { await client.end(); }
