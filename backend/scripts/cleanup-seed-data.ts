// Retired on 2026-12-09: the name did not say what the script does. This file only refuses; it never runs anything.
// Its replacement is scripts/delete-seed-data.ts (it DELETES demo, seed and test users, tenants and organisation units with everything that depends on them).
console.error('\n  scripts/cleanup-seed-data.ts is retired because its name did not say what it does: it DELETES demo, seed and test users, tenants and organisation units with everything that depends on them.');
console.error('  Use scripts/delete-seed-data.ts instead. It runs as a dry run unless you pass --execute, and in production it also needs');
console.error('  I_UNDERSTAND_THIS_DESTROYS=<database name> and a verified backup (or --dump-first). Nothing was run.\n');
process.exit(2);
