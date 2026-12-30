/**
 * Keeps document_chunks in step with the documents. It does not hook into any one way a document is made (upload, OCR, letter, form,
 * intake): each pass compares the latest version's extracted text with what was indexed and re-does only the difference. A deleted or
 * disposed document loses its passages on the next pass, and is excluded from every search before that (see retrieval.ts).
 * Database work runs in short tenant transactions and the model is called outside them; every statement also filters by tenant_id.
 */
import { QueryTypes } from 'sequelize';
import { sequelize } from '../../infrastructure/database/index.js';
import { logger } from '../../core/logger.js';
import { withWorkerTenantContext } from '../../shared/workerTenantContext.js';
import { chunkText } from './chunk.js';
import { embed, embeddingsModel } from './embeddings.js';

type Pending = { documentId: string; versionId: string; title: string; text: string; md5: string };

export type IndexPass = { indexed: number; removed: number; passages: number; meaningFailed: boolean };

/** Documents whose passages are missing or out of date. */
async function findPending(tenantId: string, model: string | null, limit: number): Promise<Pending[]> {
  return sequelize.query<Pending>(
    `SELECT d.id AS "documentId", v.id AS "versionId", COALESCE(NULLIF(d.title, ''), d.document_name) AS "title",
            v.extracted_text AS "text", md5(v.extracted_text) AS "md5"
       FROM documents d
       JOIN document_versions v ON v.id = d.latest_version_id
       LEFT JOIN document_index_state s ON s.document_id = d.id
      WHERE d.tenant_id = :tenantId AND d.deleted_at IS NULL AND d.status <> 'DISPOSED'
        AND length(btrim(COALESCE(v.extracted_text, ''))) > 0
        AND (s.document_id IS NULL OR s.version_id <> v.id OR s.text_md5 <> md5(v.extracted_text)
             OR (CAST(:model AS text) IS NOT NULL AND s.embedding_model IS DISTINCT FROM CAST(:model AS text)))
      ORDER BY d.updated_at DESC
      LIMIT :limit`,
    { replacements: { tenantId, model, limit }, type: QueryTypes.SELECT },
  );
}

/** Passages of documents that must no longer be searchable. */
async function removeStale(tenantId: string): Promise<number> {
  const gone = await sequelize.query<{ document_id: string }>(
    `SELECT s.document_id FROM document_index_state s
       JOIN documents d ON d.id = s.document_id
       LEFT JOIN document_versions v ON v.id = d.latest_version_id
      WHERE s.tenant_id = :tenantId
        AND (d.deleted_at IS NOT NULL OR d.status = 'DISPOSED' OR length(btrim(COALESCE(v.extracted_text, ''))) = 0)`,
    { replacements: { tenantId }, type: QueryTypes.SELECT },
  );
  for (const row of gone) await removeDocument(tenantId, row.document_id);
  return gone.length;
}

async function removeDocument(tenantId: string, documentId: string): Promise<void> {
  const replacements = { tenantId, documentId };
  await sequelize.query('DELETE FROM document_chunks WHERE tenant_id = :tenantId AND document_id = :documentId', { replacements });
  await sequelize.query('DELETE FROM document_index_state WHERE tenant_id = :tenantId AND document_id = :documentId', { replacements });
}

async function writeDocument(tenantId: string, doc: Pending, passages: string[], vectors: number[][] | null, model: string | null) {
  await removeDocument(tenantId, doc.documentId);
  for (let i = 0; i < passages.length; i++) {
    await sequelize.query(
      `INSERT INTO document_chunks (tenant_id, document_id, version_id, ordinal, content, embedding, embedding_model)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      { bind: [tenantId, doc.documentId, doc.versionId, i, passages[i], vectors ? vectors[i] : null, vectors ? model : null] },
    );
  }
  await sequelize.query(
    `INSERT INTO document_index_state (document_id, tenant_id, version_id, text_md5, embedding_model, chunk_count)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    { bind: [doc.documentId, tenantId, doc.versionId, doc.md5, vectors ? model : null, passages.length] },
  );
}

export async function indexTenant(tenantId: string, limit = 50): Promise<IndexPass> {
  const inTenant = <T>(fn: () => Promise<T>) => withWorkerTenantContext(tenantId, fn);
  let model = embeddingsModel();
  const removed = await inTenant(() => removeStale(tenantId));
  const pending = await inTenant(() => findPending(tenantId, model, limit));
  const pass: IndexPass = { indexed: 0, removed, passages: 0, meaningFailed: false };
  for (const doc of pending) {
    const passages = chunkText(doc.text);
    let vectors: number[][] | null = null;
    if (model) {
      try {
        // The title gives a passage from the middle of a document its subject.
        vectors = await embed(passages.map((p) => `${doc.title}\n${p}`), 'document');
      } catch (err) {
        // Index the words now; a later pass fills in the meaning, because the stored model stays empty.
        logger.warn({ err, documentId: doc.documentId }, 'embeddings unavailable, indexing by words only');
        pass.meaningFailed = true;
        model = null;
      }
    }
    try {
      await inTenant(() => writeDocument(tenantId, doc, passages, vectors, model));
      pass.indexed += 1;
      pass.passages += passages.length;
    } catch (err) {
      // One bad document must not stop the rest.
      logger.error({ err, documentId: doc.documentId }, 'indexing a document failed');
    }
  }
  return pass;
}
