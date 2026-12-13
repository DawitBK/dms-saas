// Fails CI unless the frontend's `next` (and `eslint-config-next`) are pinned to ONE exact version, at or above the floor, and the lockfile
// resolves to that same version.
//
// Why: Next 16.4.0 carried critical advisories and later stopped building. A caret range ("^16.3.4") lets a fresh install land on a release
// nobody has built or tested, and lets a stale lockfile hold an old one. All platform frontends are pinned exactly and move together.
//
// Usage: node tools/check-next-pinned.mjs
// To move to a newer patched release: change the exact version in frontend/package.json, run `npm install` at the repository root,
// build, and raise MIN_VERSION below if the old one is no longer acceptable.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const MIN_VERSION = '16.4.6';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (rel) => JSON.parse(readFileSync(path.join(root, rel), 'utf8'));

const cmp = (a, b) => {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
};

const problems = [];
const pkg = readJson('frontend/package.json');
const lock = readJson('package-lock.json');
const EXACT = /^\d+\.\d+\.\d+$/;

const declared = {};
for (const name of ['next', 'eslint-config-next']) {
  const range = pkg.dependencies?.[name] ?? pkg.devDependencies?.[name];
  declared[name] = range;
  if (!range) {
    problems.push(`${name} is not declared in frontend/package.json`);
    continue;
  }
  if (!EXACT.test(range)) problems.push(`${name} is "${range}" in frontend/package.json: it must be one exact version (no ^, ~, >=, *, tag)`);
  else if (cmp(range, MIN_VERSION) < 0) problems.push(`${name} ${range} is below the accepted floor ${MIN_VERSION}`);
}
if (declared.next && declared['eslint-config-next'] && declared.next !== declared['eslint-config-next']) {
  problems.push(`next (${declared.next}) and eslint-config-next (${declared['eslint-config-next']}) must be the same version`);
}

// The lockfile must hold the pinned version for the copy the frontend actually uses (hoisted or nested in frontend/).
for (const name of ['next', 'eslint-config-next']) {
  const entry = lock.packages?.[`frontend/node_modules/${name}`] ?? lock.packages?.[`node_modules/${name}`];
  if (!entry) problems.push(`${name} is missing from package-lock.json`);
  else if (declared[name] && entry.version !== declared[name]) {
    problems.push(`package-lock.json resolves ${name} to ${entry.version}, frontend/package.json pins ${declared[name]}: run npm install at the repository root`);
  }
}

if (problems.length) {
  console.error('\nnext pin check FAIL:\n');
  for (const p of problems) console.error(`  - ${p}`);
  console.error('');
  process.exit(1);
}
console.log(`next pin check PASS: next and eslint-config-next pinned to ${declared.next} (floor ${MIN_VERSION}), lockfile agrees.`);
