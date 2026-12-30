#!/usr/bin/env tsx
/**
 * Queue text extraction for Word (.docx) and Excel (.xlsx) documents that are already stored.
 *
 * Until extraction for these types existed, the OCR worker marked them OCR_UNSUPPORTED and left `document_versions.extracted_text` empty, and
 * a second or later version of any document was never read at all. This finds every document whose LATEST version has no text and queues
 * the same OCR job an upload does, so files are decrypted, read, stored and indexed by the worker in one place. The worker has to run the new
 * code first; the rows wait in the outbox until the API and the worker are up.
 *
 * No AI summary is started for these files (skipAi), so old documents are not sent to the AI provider by this script.
 *
 * Usage (dry run unless --execute):
 *   npm run backfill-office-text                          # list what would be read
 *   npm run backfill-office-text -- --execute
 *   npm run backfill-office-text -- --pdf --execute       # also PDFs whose latest version has no text
 *   npm run backfill-office-text -- --retry --execute     # also files marked FAILED, or left PENDING or PROCESSING by a stopped worker
 *
 * Safe to run again: a queued document is PENDING and is not picked up twice without --retry.
 */

import '../src/config/env.js';
import { connectDB, initModels, sequelize, Document, DocumentVersion, OutboxEvent, Tenant } from '../src/infrastructure/database/index.js';
import { OFFICE_MIME } from '../src/modules/documents/officeText.js';
import { withWorkerTenantContext } from '../src/shared/workerTenantContext.js';

const EXECUTE = process.argv.includes('--execute');
const RETRY = process.argv.includes('--retry');
const PDF = process.argv.includes('--pdf');

const MIMES = [...Object.values(OFFICE_MIME), ...(PDF ? ['application/pdf'] : [])];
const NAMES = PDF ? /\.(docx|xlsx|pdf)$/i : /\.(docx|xlsx)$/i;
const WAITING = ['PENDING', 'PROCESSING', 'FAILED'];
const BATCH = 200;

async function main() {
  initModels();
  await connectDB();

  let total = 0;
  for (const tenant of await Tenant.findAll({ attributes: ['id', 'name'] })) {
    // `documents` is under row-level security: without the tenant set, the query finds nothing.
    const found = await withWorkerTenantContext(tenant.id, async () => {
      const documents = await Document.findAll({
        where: { tenantId: tenant.id, deletedAt: null },
        attributes: ['id', 'latestVersionId', 'ocrStatus'],
      });
      const candidates = documents.filter((d) => d.latestVersionId && (RETRY || !WAITING.includes(d.ocrStatus ?? '')));
      const chosen: { documentId: string; versionId: string }[] = [];
      for (let i = 0; i < candidates.length; i += BATCH) {
        const versions = await DocumentVersion.findAll({
          where: { id: candidates.slice(i, i + BATCH).map((d) => d.latestVersionId!), extractedText: null },
          attributes: ['id', 'documentId', 'mimeType', 'originalFilename'],
        });
        for (const v of versions) {
          if (MIMES.includes(v.mimeType) || NAMES.test(v.originalFilename)) chosen.push({ documentId: v.documentId, versionId: v.id });
        }
      }
      if (EXECUTE) {
        for (const { documentId, versionId } of chosen) {
          await Document.update({ ocrStatus: 'PENDING' }, { where: { id: documentId } });
          await OutboxEvent.create({
            documentId,
            type: 'OCR_PROCESSING',
            channel: 'OCR',
            payload: JSON.stringify({ documentId, versionId, tenantId: tenant.id, skipAi: true }),
          });
        }
      }
      return chosen.length;
    });
    console.log(`  ${tenant.name}: ${found} document(s) ${EXECUTE ? 'queued' : 'to read'}`);
    total += found;
  }
  console.log(`  TOTAL: ${total}${EXECUTE ? ' queued' : '. Dry run: nothing was changed. Add --execute to queue them.'}`);
  await sequelize.close();
}

main().catch(async (error) => {
  console.error(error);
  await sequelize.close();
  process.exit(1);
});
