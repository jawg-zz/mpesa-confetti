import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'pg';

/** Applies only the idempotent v2 migration to the configured staging database. */
export async function applyV2Migrations(pool: Pool, migrationFile = path.resolve(process.cwd(), 'database/migrations/001_v2_foundation.sql')) {
  const sql = await readFile(migrationFile, 'utf8');
  await pool.query(sql);
  await pool.query("INSERT INTO confetti_v2.schema_migrations(version) VALUES ('001_v2_foundation') ON CONFLICT (version) DO NOTHING");
}
