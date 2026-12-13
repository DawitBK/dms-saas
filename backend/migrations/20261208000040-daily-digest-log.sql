-- Daily digest: the record that a person's digest for a given business day has been handled (sent, or skipped because nothing was waiting).
-- The row is claimed BEFORE the digest is composed, in the same transaction that sends it, so two worker processes (or two ticks) can never
-- send the same person two digests for one day, and a failure rolls the claim back so the next tick tries again.
-- item_count is what was waiting when it was handled (0 = nothing to say, nothing was sent).
-- SAFE: a brand-new table; nothing existing is altered, dropped or renamed.
CREATE TABLE IF NOT EXISTS digest_log (
  tenant_id   VARCHAR(100) NOT NULL,
  user_id     UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  digest_date DATE         NOT NULL,
  item_count  INTEGER      NOT NULL DEFAULT 0,
  overdue_count INTEGER    NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, user_id, digest_date)
);
CREATE INDEX IF NOT EXISTS digest_log_date_idx ON digest_log (tenant_id, digest_date);

ALTER TABLE digest_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS digest_log_tenant_isolation ON digest_log;
CREATE POLICY digest_log_tenant_isolation ON digest_log
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (
    tenant_id = nullif(current_setting('app.current_tenant', true), '')
  );
