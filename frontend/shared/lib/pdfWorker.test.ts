import { describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const Document = () => null;
const Page = () => null;
const pdfjs = { GlobalWorkerOptions: { workerSrc: '' } };
vi.mock('react-pdf', () => ({ pdfjs, Document, Page }));

import { pdfDocumentImport, pdfPageImport } from './pdfWorker';

describe('pdfWorker', () => {
  it('has pointed pdf.js at its worker by the time the Document component is handed out', async () => {
    pdfjs.GlobalWorkerOptions.workerSrc = '';
    const component = await pdfDocumentImport();
    expect(component).toBe(Document);
    expect(pdfjs.GlobalWorkerOptions.workerSrc).toMatch(/pdf\.worker\.min\.mjs/);
  });

  it('hands out the Page component', async () => {
    expect(await pdfPageImport()).toBe(Page);
  });
});

/** Every source file of the frontend, without tests, build output and dependencies. */
function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (['node_modules', '.next', '.next-mirror', 'test-results', 'coverage', 'tests', 'e2e'].includes(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

describe('every PDF component sets the worker through the shared helper', () => {
  // A parent component that sets pdfjs.GlobalWorkerOptions.workerSrc in a useEffect races react-pdf's own Document, which calls
  // getDocument() from a child effect (children run first): on the first preview of a session pdf.js starts without a worker and a page
  // request fails with "Cannot read properties of null (reading 'sendWithPromise')". shared/lib/pdfWorker.ts sets it inside the dynamic()
  // factory instead, which resolves before the component mounts.
  const root = join(__dirname, '..', '..');
  const files = sourceFiles(root).filter((f) => !f.endsWith(`${sep}pdfWorker.ts`));

  it('finds the three PDF components, so the checks below cannot pass by looking at nothing', () => {
    const users = files.filter((f) => readFileSync(f, 'utf8').includes("/pdfWorker'")).map((f) => relative(root, f).split(sep).join('/'));
    expect(users.sort()).toEqual([
      'app/dashboard/documents/[id]/page.tsx',
      'features/signing/components/PdfFieldPlacer.tsx',
      'shared/components/PdfBlobPreview.tsx',
    ]);
  });
  it('no file outside pdfWorker.ts assigns GlobalWorkerOptions', () => {
    const offenders = files.filter((f) => /GlobalWorkerOptions/.test(readFileSync(f, 'utf8'))).map((f) => relative(root, f));
    expect(offenders).toEqual([]);
  });

  it('no file imports react-pdf lazily by itself instead of using pdfDocumentImport / pdfPageImport', () => {
    const offenders = files.filter((f) => /import\(\s*['"]react-pdf['"]\s*\)/.test(readFileSync(f, 'utf8'))).map((f) => relative(root, f));
    expect(offenders).toEqual([]);
  });
});
