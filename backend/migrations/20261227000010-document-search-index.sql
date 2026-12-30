-- Search inside documents. The extracted text of each document's latest version is split into passages (document_chunks), searchable
-- by words (tsv) and, when a local embeddings model is configured, by meaning (embedding). No database extension is needed: vectors are
-- plain real[] and are compared in the application, because pgvector is not available on the native PostgreSQL this system runs on.
-- document_index_state says what was indexed from which version, so the indexer re-does only what changed.
-- SAFE: two brand-new tables; nothing existing is altered, dropped or renamed.
CREATE TABLE IF NOT EXISTS document_chunks (
  id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       VARCHAR(100) NOT NULL,
  document_id     UUID         NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_id      UUID         NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  ordinal         INTEGER      NOT NULL,
  content         TEXT         NOT NULL,
  -- 'english' matches word forms (lease, leases); 'simple' keeps every word as written, which is what serves Amharic.
  tsv             TSVECTOR     GENERATED ALWAYS AS (to_tsvector('english', content) || to_tsvector('simple', content)) STORED,
  embedding       REAL[],
  embedding_model VARCHAR(120),
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (version_id, ordinal)
);
CREATE INDEX IF NOT EXISTS document_chunks_tsv_idx ON document_chunks USING GIN (tsv);
CREATE INDEX IF NOT EXISTS document_chunks_doc_idx ON document_chunks (tenant_id, document_id);

ALTER TABLE document_chunks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS document_chunks_tenant_isolation ON document_chunks;
CREATE POLICY document_chunks_tenant_isolation ON document_chunks
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (
    tenant_id = nullif(current_setting('app.current_tenant', true), '')
  );

CREATE TABLE IF NOT EXISTS document_index_state (
  document_id     UUID         PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  tenant_id       VARCHAR(100) NOT NULL,
  version_id      UUID         NOT NULL,
  text_md5        CHAR(32)     NOT NULL,
  embedding_model VARCHAR(120),
  chunk_count     INTEGER      NOT NULL,
  indexed_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS document_index_state_tenant_idx ON document_index_state (tenant_id);

ALTER TABLE document_index_state ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS document_index_state_tenant_isolation ON document_index_state;
CREATE POLICY document_index_state_tenant_isolation ON document_index_state
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (
    tenant_id = nullif(current_setting('app.current_tenant', true), '')
  );
