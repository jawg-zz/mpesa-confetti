import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'pg';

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

/**
 * Applies the idempotent v2 migrations, in order, to the configured
 * staging database: 001_v2_foundation.sql, then 002_webhook_inbox.sql,
 * then 003_shadow_payments.sql, then 004_shadow_promotion.sql, then
 * 005_shadow_method_correction.sql, 006_access_rate_limits.sql, then delivery, operations and fulfilment.
 * Each version is recorded in
 * confetti_v2.schema_migrations.
 *
 * The optional second argument may be a migrations directory (the
 * default, database/migrations under the process working directory)
 * or, for backwards compatibility, the path of the 001 migration file,
 * in which case its directory is used and all migrations are applied.
 */
export async function applyV2Migrations(
  pool: Pool,
  migrationTarget = path.resolve(process.cwd(), 'database/migrations'),
) {
  const isFile = migrationTarget.endsWith('.sql');
  const migrationsDir = isFile ? path.dirname(migrationTarget) : migrationTarget;
  const firstMigrationFile = isFile ? path.basename(migrationTarget) : MIGRATIONS[0].file;

  for (const migration of MIGRATIONS) {
    const file = migration.file === MIGRATIONS[0].file ? firstMigrationFile : migration.file;
    const sql = await readFile(path.join(migrationsDir, file), 'utf8');
    await pool.query(sql);
    await pool.query('INSERT INTO confetti_v2.schema_migrations(version) VALUES ($1) ON CONFLICT (version) DO NOTHING', [migration.version]);
  }
}
