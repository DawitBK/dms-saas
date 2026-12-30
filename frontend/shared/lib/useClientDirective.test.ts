import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/**
 * `"use client"` must be the first statement of a file. TypeScript and ESLint both accept it anywhere, but Next's bundler refuses the whole build
 * ("The 'use client' directive must be placed before other expressions"). An automated edit once put an import in front of it in one component; `tsc` passed, lint passed,
 * and only `next build` failed. This catches that class in the unit run instead of at deploy time.
 */
const root = path.resolve(__dirname, '../..');

/**
 * Only source is read. Every folder that starts with a dot is skipped (`.next`, `.next-mirror`, `.next-release-smoke`, ...): they are build output, they
 * differ from one machine to the next and a fresh clone has none. On a development machine `.next-release-smoke` alone held 675 of the 880 files this test
 * used to read, so most of its disk reads were on compiled code that no one edits, and a build running at the same time could change what it saw.
 */
function* sourceFiles(dir: string): Generator<string> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.') || ['node_modules', 'test-results', 'playwright-report', 'coverage'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* sourceFiles(p);
    else if (/\.(tsx|ts|jsx|js)$/.test(e.name) && !/\.test\./.test(e.name)) yield p;
  }
}

describe('"use client" is the first statement of every file that has it', () => {
  it('no file has code or an import before the directive', () => {
    const bad: string[] = [];
    let seen = 0;
    for (const file of sourceFiles(root)) {
      const text = fs.readFileSync(file, 'utf8');
      const at = text.search(/^\s*(['"])use client\1\s*;?/m);
      if (at < 0) continue;
      seen++;
      const before = text.slice(0, at).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').trim();
      if (before) bad.push(`${path.relative(root, file)}: ${JSON.stringify(before.slice(0, 60))}`);
    }
    expect(seen).toBeGreaterThan(50);
    expect(bad).toEqual([]);
  });
});
