-- The platform administrator's own actions are recorded in the audit trail without who, role, address or session (writeAuditLog), but until now
-- nothing MARKED those rows, so every auditor saw them as actor-less rows that looked like system events, and an actor-less purge approval is a
-- tell. The platform administrator is invisible and undetectable (owner requirement, restated 2026-12-03): the row is kept (the chain is gap-free
-- and the platform stays accountable) and is shown only to the platform administrator.
--
-- Additive and safe: one NOT NULL column with a default (rewrites nothing in Postgres 11+), not part of the hash, so no stored hash changes and the
-- chain still verifies. Rows written before this carry FALSE: they stay as they were (they cannot be told apart from system rows).
-- Deploy order: this migration BEFORE the new code (the new code writes the column on every audited action).

ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS platform_admin_masked BOOLEAN NOT NULL DEFAULT FALSE;
