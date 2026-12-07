-- The marker column added on 2026-12-03 was named after the thing it hides. A column name is readable by anyone with a database view or a backup, and by every
-- developer, so the name itself told them the platform administrator exists. Renamed to a neutral word; the meaning (a row only the platform administrator
-- may read) is documented in code, not in the schema.
--
-- SAFE: the column is days old and has never been deployed to the live server (the deploy of 2026-12-03 migrations is still pending), so no running release
-- reads the old name; the only code that reads it ships with this same release, and the deploy order is migration before code.
ALTER TABLE audit_logs RENAME COLUMN platform_admin_masked TO restricted;
