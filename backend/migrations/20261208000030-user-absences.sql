-- Out-of-office. A person names a stand-in and a period (first day to last day, in the organisation's business time zone). While the
-- period runs, the approval and letter steps that wait on that person by NAME are handed to the stand-in the same way a manual delegation
-- hands them (the same eligibility rules, the same audit trail), so a document does not sit for two weeks because its approver is on leave.
--
-- user_absences: one row per period. status is ACTIVE or CANCELLED and is tied to cancelled_at by a CHECK. A person has at most one ACTIVE
-- period at a time overlapping any date (enforced by the service under an advisory lock; a date-range exclusion constraint would need the
-- btree_gist extension, which is not assumed to be installed).
-- absence_redirects: the record of every step that was handed over, so the person (and an administrator) can see exactly what happened while
-- they were away. UNIQUE (absence_id, item_kind, step_id) makes the sweep idempotent: a step is handed over once.
-- SAFE: two brand-new tables; nothing existing is altered, dropped or renamed.
CREATE TABLE IF NOT EXISTS user_absences (
  id               UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        VARCHAR(100) NOT NULL,
  user_id          UUID         NOT NULL REFERENCES users(id),
  stand_in_user_id UUID         NOT NULL REFERENCES users(id),
  starts_on        DATE         NOT NULL,
  ends_on          DATE         NOT NULL,
  reason           VARCHAR(500),
  status           VARCHAR(10)  NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CANCELLED')),
  created_by       UUID         NOT NULL REFERENCES users(id),
  cancelled_by     UUID         REFERENCES users(id),
  cancelled_at     TIMESTAMPTZ,
  last_swept_at    TIMESTAMPTZ,
  -- Steps that waited on the person during the last sweep but could not be handed over (the stand-in is the item's author, is outside its
  -- department, is away too...). They stay with the person; the number is shown so nobody assumes everything was covered.
  skipped_count    INTEGER      NOT NULL DEFAULT 0,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT user_absences_dates CHECK (ends_on >= starts_on),
  CONSTRAINT user_absences_not_self CHECK (stand_in_user_id <> user_id),
  CONSTRAINT user_absences_cancelled_matches_status CHECK ((status = 'CANCELLED') = (cancelled_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS user_absences_sweep_idx ON user_absences (tenant_id, status, starts_on, ends_on);
CREATE INDEX IF NOT EXISTS user_absences_user_idx ON user_absences (tenant_id, user_id, status);
CREATE INDEX IF NOT EXISTS user_absences_stand_in_idx ON user_absences (tenant_id, stand_in_user_id, status);

ALTER TABLE user_absences ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS user_absences_tenant_isolation ON user_absences;
CREATE POLICY user_absences_tenant_isolation ON user_absences
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (
    tenant_id = nullif(current_setting('app.current_tenant', true), '')
  );

CREATE TABLE IF NOT EXISTS absence_redirects (
  id           UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    VARCHAR(100) NOT NULL,
  absence_id   UUID         NOT NULL REFERENCES user_absences(id) ON DELETE CASCADE,
  item_kind    VARCHAR(10)  NOT NULL CHECK (item_kind IN ('APPROVAL', 'LETTER')),
  step_id      UUID         NOT NULL,
  item_type    VARCHAR(30),
  item_id      UUID,
  item_title   VARCHAR(500),
  from_user_id UUID         NOT NULL REFERENCES users(id),
  to_user_id   UUID         NOT NULL REFERENCES users(id),
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (absence_id, item_kind, step_id)
);
CREATE INDEX IF NOT EXISTS absence_redirects_absence_idx ON absence_redirects (tenant_id, absence_id, created_at DESC);

ALTER TABLE absence_redirects ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS absence_redirects_tenant_isolation ON absence_redirects;
CREATE POLICY absence_redirects_tenant_isolation ON absence_redirects
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (
    tenant_id = nullif(current_setting('app.current_tenant', true), '')
  );
