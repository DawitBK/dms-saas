-- Reverses 20261208000010. Documents keep existing; only their link to a case is dropped, and the cases are lost.
-- A retention policy with the CASE_CLOSED trigger then has no case to count from, so its clock reads as not started.
DROP INDEX IF EXISTS documents_case_idx;
ALTER TABLE documents DROP COLUMN IF EXISTS case_id;
DROP TABLE IF EXISTS cases;
