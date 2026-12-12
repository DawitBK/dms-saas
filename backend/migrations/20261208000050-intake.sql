-- Mailbox and watched-folder intake. An intake source is a place incoming files arrive (a shared mailbox, a scanner's drop folder) together
-- with where they are filed (department, document type, folder, the account they are filed as). The intake worker polls each enabled source and
-- files what it finds as ordinary documents through the same path as an upload (virus scan, quota, MIME and PDF checks, ACL, audit).
--
-- intake_sources.config holds only NON-SECRET settings. A folder source stores a name that is resolved under the server's INTAKE_FOLDER_ROOT
-- (never an arbitrary path); a mailbox source stores host, port, user and the NAME of an environment variable holding the password (never the
-- password), and its host must be in the server's INTAKE_MAILBOX_HOSTS allow-list. The service enforces both; the CHECKs below pin the shape.
--
-- intake_items is the ledger: one row per file or attachment ever seen, keyed (source_id, origin_key), so nothing is filed twice even if a
-- file is dropped again, a message is delivered again or two workers poll at once. A row is CLAIMED before the document is made (the unique key
-- means only one worker wins), then FILED, DUPLICATE or REJECTED; a transient failure leaves it FAILED so the next poll retries, up to
-- INTAKE_MAX_ATTEMPTS, after which it is REJECTED. A CLAIMED row older than ten minutes (a worker that died mid-way) is claimable again.
-- SAFE: two brand-new tables; nothing existing is altered, dropped or renamed.
CREATE TABLE IF NOT EXISTS intake_sources (
  id               UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        VARCHAR(100) NOT NULL,
  name             VARCHAR(120) NOT NULL,
  kind             VARCHAR(10)  NOT NULL CHECK (kind IN ('FOLDER', 'MAILBOX')),
  enabled          BOOLEAN      NOT NULL DEFAULT TRUE,
  department_id    UUID         NOT NULL REFERENCES departments(id),
  document_type_id UUID         NOT NULL REFERENCES document_types(id),
  folder_path      VARCHAR(1000),
  security_classification VARCHAR(20) NOT NULL DEFAULT 'INTERNAL'
                   CHECK (security_classification IN ('PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED')),
  owner_user_id    UUID         NOT NULL REFERENCES users(id),
  config           JSONB        NOT NULL DEFAULT '{}'::jsonb,
  last_polled_at   TIMESTAMPTZ,
  last_error       TEXT,
  last_error_at    TIMESTAMPTZ,
  last_filed_notice_at TIMESTAMPTZ,
  created_by       UUID         NOT NULL REFERENCES users(id),
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, name)
);
CREATE INDEX IF NOT EXISTS intake_sources_poll_idx ON intake_sources (tenant_id, enabled);

ALTER TABLE intake_sources ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS intake_sources_tenant_isolation ON intake_sources;
CREATE POLICY intake_sources_tenant_isolation ON intake_sources
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (
    tenant_id = nullif(current_setting('app.current_tenant', true), '')
  );

CREATE TABLE IF NOT EXISTS intake_items (
  id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   VARCHAR(100) NOT NULL,
  source_id   UUID         NOT NULL REFERENCES intake_sources(id) ON DELETE CASCADE,
  origin_key  VARCHAR(512) NOT NULL,
  name        VARCHAR(500) NOT NULL,
  status      VARCHAR(10)  NOT NULL CHECK (status IN ('CLAIMED', 'FILED', 'DUPLICATE', 'REJECTED', 'FAILED')),
  attempts    INTEGER      NOT NULL DEFAULT 1,
  document_id UUID         REFERENCES documents(id) ON DELETE SET NULL,
  reason      TEXT,
  size_bytes  BIGINT,
  sha256      CHAR(64),
  claimed_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (source_id, origin_key)
);
CREATE INDEX IF NOT EXISTS intake_items_source_idx ON intake_items (tenant_id, source_id, created_at DESC);
CREATE INDEX IF NOT EXISTS intake_items_status_idx ON intake_items (tenant_id, status);

ALTER TABLE intake_items ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS intake_items_tenant_isolation ON intake_items;
CREATE POLICY intake_items_tenant_isolation ON intake_items
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (
    tenant_id = nullif(current_setting('app.current_tenant', true), '')
  );
