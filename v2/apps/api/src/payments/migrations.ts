import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'pg';

/**
 * Applies the idempotent v2 migrations, in order, to the configured
 * staging database: 001_v2_foundation.sql, then 002_webhook_inbox.sql.
 * Each version is recorded in confetti_v2.schema_migrations.
 *
 * The optional second argument may be a migrations directory (the
 * default, database/migrations under the process working directory)
 * or, for backwards compatibility, the path of the 001 migration file,
 * in which case its directory is used and both migrations are applied.
 */
export async function applyV2Migrations(
  pool: Pool,
  migrationTarget = path.resolve(process.cwd(), 'database/migrations'),
) {
  const isFile = migrationTarget.endsWith('.sql');
  const migrationsDir = isFile ? path.dirname(migrationTarget) : migrationTarget;
  const firstMigrationFile = isFile ? path.basename(migrationTarget) : '001_v2_foundation.sql';

  const foundationSql = await readFile(path.join(migrationsDir, firstMigrationFile), 'utf8');
  await pool.query(foundationSql);
  await pool.query("INSERT INTO confetti_v2.schema_migrations(version) VALUES ('001_v2_foundation') ON CONFLICT (version) DO NOTHING");

  const webhookInboxSql = await readFile(path.join(migrationsDir, '002_webhook_inbox.sql'), 'utf8');
  await pool.query(webhookInboxSql);
  await pool.query("INSERT INTO confetti_v2.schema_migrations(version) VALUES ('002_webhook_inbox') ON CONFLICT (version) DO NOTHING");
}
