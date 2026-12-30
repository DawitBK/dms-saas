import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dirname = path.dirname(fileURLToPath(import.meta.url));

// Standalone Vitest + React Testing Library setup for component/unit tests.
// Deliberately separate from Next's own SWC/webpack build (this only needs
// to compile TSX and resolve the same path aliases tsconfig.json declares,
// not run the App Router itself) — see tests/README.md for what this covers
// and how it differs from the backend's Jest suite.
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    globals: true,
    css: false,
    include: ['**/*.test.{ts,tsx}'],
    exclude: ['node_modules', '.next'],
    // Every run also writes its full result (each failed test with its error) to a git-ignored file, so a failure that scrolls past or is cut by a
    // pipe is still there to read afterwards. A run with --reporter=... on the command line replaces this.
    reporters: ['default', 'json'],
    outputFile: { json: './test-results/vitest-last-run.json' },
  },
  resolve: {
    alias: {
      '@': path.resolve(dirname, '.'),
      '@features': path.resolve(dirname, 'features'),
      '@shared': path.resolve(dirname, 'shared'),
      '@state': path.resolve(dirname, 'state'),
      '@providers': path.resolve(dirname, 'providers'),
      '@app': path.resolve(dirname, 'app'),
    },
  },
});
