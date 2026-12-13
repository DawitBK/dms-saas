-- CC lists on letters ("copy to"). An outgoing letter carries an ordered list of copy recipients: people inside the organisation (USER, a
-- DMS account) and people outside it (EXTERNAL, a name with an optional e-mail address and organisation). The list is printed as a "CC:"
-- line on the signable draft and on the letter of record, and when the letter is dispatched every recipient who has not had a copy yet is
-- sent one: internal people get an in-app notice and read access to the letter and its documents, external people with an address get the
-- letter by e-mail. notified_at is that "copy sent" mark, so a second dispatch never sends the same copy twice.
--
-- A distribution list is a named group of such recipients kept by the registry (for example "Executive committee"). Choosing a list on a
-- letter copies its members onto the letter at that moment, so editing a list later never changes a letter that already went out.
-- SAFE: three brand-new tables; nothing existing is altered, dropped or renamed.
CREATE TABLE IF NOT EXISTS letter_cc_recipients (
  id           UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    VARCHAR(100) NOT NULL,
  letter_id    UUID         NOT NULL REFERENCES letters(id) ON DELETE CASCADE,
  position     INTEGER      NOT NULL,
  kind         VARCHAR(10)  NOT NULL CHECK (kind IN ('USER', 'EXTERNAL')),
  user_id      UUID         REFERENCES users(id),
  name         VARCHAR(255) NOT NULL,
  email        VARCHAR(255),
  organization VARCHAR(255),
  notified_at  TIMESTAMPTZ,
  added_by     UUID         REFERENCES users(id),
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT letter_cc_kind_matches_user CHECK ((kind = 'USER') = (user_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS letter_cc_letter_user_uq ON letter_cc_recipients (letter_id, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS letter_cc_letter_email_uq ON letter_cc_recipients (letter_id, lower(email)) WHERE email IS NOT NULL;
CREATE INDEX IF NOT EXISTS letter_cc_letter_idx ON letter_cc_recipients (letter_id, position);
CREATE INDEX IF NOT EXISTS letter_cc_user_idx ON letter_cc_recipients (user_id) WHERE user_id IS NOT NULL AND notified_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS letter_distribution_lists (
  id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   VARCHAR(100) NOT NULL,
  name        VARCHAR(120) NOT NULL,
  description VARCHAR(500),
  created_by  UUID         REFERENCES users(id),
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS letter_distribution_lists_name_uq ON letter_distribution_lists (tenant_id, lower(name));

CREATE TABLE IF NOT EXISTS letter_distribution_list_members (
  id           UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    VARCHAR(100) NOT NULL,
  list_id      UUID         NOT NULL REFERENCES letter_distribution_lists(id) ON DELETE CASCADE,
  position     INTEGER      NOT NULL,
  kind         VARCHAR(10)  NOT NULL CHECK (kind IN ('USER', 'EXTERNAL')),
  user_id      UUID         REFERENCES users(id),
  name         VARCHAR(255) NOT NULL,
  email        VARCHAR(255),
  organization VARCHAR(255),
  CONSTRAINT letter_dist_member_kind_matches_user CHECK ((kind = 'USER') = (user_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS letter_dist_member_user_uq ON letter_distribution_list_members (list_id, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS letter_dist_member_email_uq ON letter_distribution_list_members (list_id, lower(email)) WHERE email IS NOT NULL;
CREATE INDEX IF NOT EXISTS letter_dist_member_list_idx ON letter_distribution_list_members (list_id, position);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['letter_cc_recipients', 'letter_distribution_lists', 'letter_distribution_list_members'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I AS PERMISSIVE FOR ALL TO PUBLIC USING (tenant_id = nullif(current_setting(''app.current_tenant'', true), ''''))',
      t || '_tenant_isolation', t);
  END LOOP;
END $$;
