-- Reverses 20261203000010. The marked rows stay in the trail (as actor-less rows, as before this migration) and are shown to everybody again.
-- SAFE: the column is read only by the audit filter (restrictAuditToVisibleActors) and written only by writeAuditLog; run this AFTER the code that uses it is rolled back.
ALTER TABLE audit_logs DROP COLUMN IF EXISTS platform_admin_masked;
