// Fails CI on any HIGH or CRITICAL npm advisory in the PRODUCTION dependency
// tree, except the ones explicitly accepted below.
//
// Why this exists instead of a bare `npm audit --audit-level=high`: one
// advisory in this tree cannot be fixed without a framework major, so the bare
// command is red on every run forever — and a gate that is always red is a gate
// nobody reads. This one stays green until something NEW appears, which is the
// only signal worth acting on.
//
// Usage: node tools/audit-gate.mjs
//
// To accept a new advisory you must add it here with a reason and a removal
// condition. Do not widen the severity threshold instead.

import { execFileSync } from 'node:child_process';

/**
 * Advisory IDs (the GHSA / npm advisory `url` slug) accepted with cause.
 * Each entry must say what it is, why it is not being fixed, and what would
 * let it be removed.
 */
// Empty, and worth keeping that way. The one entry this ever held was
// postcss@8.4.31, pinned inside next@15.x's own nested node_modules where an
// npm root `override` could not reach it (npm 11.4.2 ignores overrides for a
// workspace dependency) and which every stable next@15.x carried. Its stated
// removal condition — "the frontend moves to next@16, which ships a patched
// postcss" — was met on 2026-09-06, so it was removed rather than left to rot
// into an exception nobody rechecks.
//
// node-forge (and @signpdf/signer-p12 through it) was accepted here from 2026-10-17 for GHSA-86w9-cpqp-85rv until a fixed release
// existed; DMS moved to node-forge 1.5.0 on 2026-12-29, so both entries are gone.
const ACCEPTED = {
  // decode-uri-component GHSA-vcc3-ghjq-m6fr and GHSA-qr28-fpjm-wq7f (denial of service on malformed percent-encoded input), reached as
  // minio -> query-string -> decode-uri-component. Accepted 2026-10-31, re-reviewed 2026-12-29. A fixed release exists (0.5.1), but it is an
  // ES module with no CommonJS entry, and query-string 7 loads it with require() and calls the result, so an override would break query-string;
  // minio 8.0.7 (still the latest) asks for query-string 7, and npm's suggested "fix" (minio 7.1.3) is a downgrade. The decoder runs only in
  // query-string's parse functions; minio 8.0.7 calls only stringify (6 call sites), so no input reaches it, whichever storage driver is used.
  'decode-uri-component': {
    reason: 'reached only through minio -> query-string 7; minio calls only stringify, never a parse function, so the decoder never runs; the fixed 0.5.1 is ESM only and cannot be forced under query-string 7',
    removeWhen: 'minio drops query-string 7; re-review by 2027-03-24',
  },
  'query-string': {
    reason: 'flagged only through decode-uri-component (same advisories)',
    removeWhen: 'decode-uri-component is fixed',
  },
  minio: {
    reason: 'flagged only through query-string and decode-uri-component (same advisories); latest release 8.0.7',
    removeWhen: 'decode-uri-component is fixed',
  },
  // zod GHSA-mrhx-c7xc-m3w5 was accepted here on 2026-10-31 until DMS moved to zod 4; it moved on 2026-11-29 (zod 4.6.7), so the entry is gone.
};

let report;
try {
  report = JSON.parse(
    execFileSync('npm', ['audit', '--omit=dev', '--json'], {
      encoding: 'utf8',
      shell: process.platform === 'win32',
      maxBuffer: 32 * 1024 * 1024,
    }),
  );
} catch (err) {
  // `npm audit` exits non-zero whenever it finds anything, so a non-zero exit
  // is expected and its stdout is still the report we want. Only a genuinely
  // unparseable result is a failure of this script.
  if (!err.stdout) throw err;
  report = JSON.parse(err.stdout);
}

const blocking = [];
const accepted = [];

for (const [name, vuln] of Object.entries(report.vulnerabilities ?? {})) {
  if (vuln.severity !== 'high' && vuln.severity !== 'critical') continue;
  (ACCEPTED[name] ? accepted : blocking).push({ name, severity: vuln.severity, vuln });
}

for (const { name, severity } of accepted) {
  console.log(`accepted  ${severity.padEnd(8)} ${name} — ${ACCEPTED[name].reason}`);
  console.log(`          remove when: ${ACCEPTED[name].removeWhen}\n`);
}

if (blocking.length === 0) {
  console.log(
    `audit gate PASS — ${accepted.length} accepted advisory/advisories, 0 unaccepted high or critical.`,
  );
  process.exit(0);
}

console.error('\naudit gate FAIL — unaccepted high/critical advisories:\n');
for (const { name, severity, vuln } of blocking) {
  console.error(`  ${severity.toUpperCase()}  ${name}`);
  for (const via of vuln.via) {
    if (typeof via === 'object') console.error(`    - ${via.title} (${via.url})`);
  }
}
console.error(
  '\nFix them, or — only with a written reason and a removal condition — add them\n' +
    'to ACCEPTED in tools/audit-gate.mjs.\n',
);
process.exit(1);
