/**
 * wipe-all-tables-and-storage.ts (was seed-reset.ts) — WIPES EVERY TABLE (TRUNCATE ... CASCADE) and the document storage folders for a clean re-seed. Its npm name is
 * `db:wipe-all-tables-and-reseed:dev` (it used to be `db:seed:reset`, which read like a seeding command).
 * DANGER: destroys all documents, users, roles, and encrypted files. Development databases ONLY: there is no override.
 * Dry run unless --execute (the npm script passes it). It never runs in production or mirror, nor against a database whose name contains "prod".
 */
import { config } from '../src/config/env.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { sequelize, initModels } from '../src/infrastructure/database/index.js';
import { beginDestructive, isProductionTarget, runGuarded, targetFromConfig } from './lib/destructiveGuard.js';

async function main() {
  // The production-parity mirror runs with NODE_ENV=mirror: it holds real-shaped data and this script
  // truncates tables and wipes the storage folders, so it is refused there as well, and so is any database named *prod*.
  if (isProductionTarget(process.env.NODE_ENV, String(config.DB_NAME))) {
    console.error(`❌ the wipe is forbidden when NODE_ENV=${process.env.NODE_ENV} or the database is named "${config.DB_NAME}" (development databases only)`);
    process.exit(1);
  }
  const guard = await beginDestructive({
    script: 'wipe-all-tables-and-storage',
    what: 'TRUNCATEs every table named below with CASCADE and wipes storage/dms-documents, storage/documents and storage/previews',
    connection: targetFromConfig(config),
  });
  if (!guard.execute) {
    console.log('  Nothing was wiped. Add --execute (or use `npm run db:wipe-all-tables-and-reseed:dev`).');
    return;
  }

  await initModels();
  console.log('⚠️  Resetting database seed data...');

  // Truncate in dependency order (children first)
  // §0 FIX: Added document_deks, document_legal_holds, signature_records, archive_records
  const tables = [
    'audit_logs', 'notifications', 'workflow_tasks', 'workflow_instances',
    'signature_records', 'document_legal_holds', 'legal_holds',
    'document_metadata', 'document_deks', 'document_versions', 'doc_locks', 'document_checkouts',
    'acl_entries', 'retention_applications', 'purge_pending', 'archive_records',
    'documents', 'folder_nodes', 'user_departments', 'user_roles',
    'users', 'workflow_definitions', 'retention_policies', 'document_types',
    'departments', 'roles',
  ];

  for (const table of tables) {
    try {
      await sequelize.query(`TRUNCATE TABLE "${table}" CASCADE`);
      console.log(`  Cleared: ${table}`);
    } catch (err) {
      console.warn(`  Skipped: ${table} (${(err as any).message})`);
    }
  }

  // §0 FIX: Wipe storage directories so stale plaintext/encrypted files don't linger
  console.log('⚠️  Wiping storage directories...');
  const storageDirs = [
    path.resolve(process.cwd(), 'storage', 'dms-documents'),
    path.resolve(process.cwd(), 'storage', 'documents'),
    path.resolve(process.cwd(), 'storage', 'previews'),
  ];
  for (const dir of storageDirs) {
    try {
      await fs.rm(dir, { recursive: true, force: true });
      await fs.mkdir(dir, { recursive: true });
      console.log(`  Wiped: ${dir}`);
    } catch (err) {
      console.warn(`  Skipped: ${dir} (${(err as any).message})`);
    }
  }

  await guard.finish();
  console.log('✅ Reset complete. Run npm run db:seed:core to reseed.');
}

// Always close the pool and exit with a correct code — otherwise the open DB
// connection keeps the event loop alive and the script hangs (esp. on the error
// path, where the previous `main().catch(console.error)` never closed/exited).
runGuarded(async () => {
  try {
    await main();
  } finally {
    await sequelize.close().catch(() => {});
  }
});
