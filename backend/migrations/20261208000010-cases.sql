-- D11, the fourth retention trigger: "case / matter closed". A case (matter) groups the documents of one piece of work (a dispute, a
-- procurement, an investigation, a project). A retention policy whose trigger is CASE_CLOSED starts its clock when the case is closed, not
-- when a document was created or archived, so every document of a case is kept for the same period counted from the same day.
--
-- cases.status is OPEN or CLOSED and is tied to closed_at by a CHECK, so the two can never disagree. documents.case_id is optional: a
-- document is in at most one case, and removing a case never removes a document (ON DELETE SET NULL; cases are never deleted by the API).
-- SAFE: brand-new table, and a new nullable column that no existing code reads or writes; nothing is altered, dropped or renamed.
CREATE TABLE IF NOT EXISTS cases (
  id            UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     VARCHAR(100) NOT NULL,
  reference     VARCHAR(60)  NOT NULL,
  title         VARCHAR(255) NOT NULL,
  description   TEXT,
  department_id UUID         REFERENCES departments(id),
  status        VARCHAR(10)  NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
  opened_by     UUID         NOT NULL REFERENCES users(id),
  opened_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  closed_by     UUID         REFERENCES users(id),
  closed_at     TIMESTAMPTZ,
  closure_note  TEXT,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, reference),
  CONSTRAINT cases_closed_matches_status CHECK ((status = 'CLOSED') = (closed_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS cases_tenant_status_idx ON cases (tenant_id, status);

ALTER TABLE cases ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cases_tenant_isolation ON cases;
CREATE POLICY cases_tenant_isolation ON cases
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (
    tenant_id = nullif(current_setting('app.current_tenant', true), '')
  );

ALTER TABLE documents ADD COLUMN IF NOT EXISTS case_id UUID REFERENCES cases(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS documents_case_idx ON documents (case_id) WHERE case_id IS NOT NULL;
