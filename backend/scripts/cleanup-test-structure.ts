// Retired on 2026-12-09: the name did not say what the script does. This file only refuses; it never runs anything.
// Its replacement is scripts/delete-test-structure.ts (it DELETES test departments, their folders and access rows, and empty organisation units).
console.error('\n  scripts/cleanup-test-structure.ts is retired because its name did not say what it does: it DELETES test departments, their folders and access rows, and empty organisation units.');
console.error('  Use scripts/delete-test-structure.ts instead. It runs as a dry run unless you pass --execute, and in production it also needs');
console.error('  I_UNDERSTAND_THIS_DESTROYS=<database name> and a verified backup (or --dump-first). Nothing was run.\n');
process.exit(2);
