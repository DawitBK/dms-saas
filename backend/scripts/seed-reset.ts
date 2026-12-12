// Retired on 2026-12-09: the name did not say what the script does. This file only refuses; it never runs anything.
// Its replacement is scripts/wipe-all-tables-and-storage.ts (it TRUNCATES every table and wipes the document storage folders).
console.error('\n  scripts/seed-reset.ts is retired because its name did not say what it does: it TRUNCATES every table and wipes the document storage folders.');
console.error('  Use scripts/wipe-all-tables-and-storage.ts instead. It runs as a dry run unless you pass --execute, and in production it also needs');
console.error('  I_UNDERSTAND_THIS_DESTROYS=<database name> and a verified backup (or --dump-first). Nothing was run.\n');
process.exit(2);
