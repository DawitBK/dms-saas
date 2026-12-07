-- Rows written BEFORE the platform administrator was made undetectable (2026-12-03) were not marked, so every auditor could still read them:
--   * rows whose actor is a platform administrator (older code recorded who);
--   * the sign-in rows, whose details name the role it signed in as and list the roles it holds, one of which is the platform role.
-- Found 2026-12-05 by walking a copy of the mirror data as an ordinary system administrator: the trail still told them the role exists and who held it.
-- Mark them with the same flag the new code sets. The flag is not part of the hash, so no stored hash changes and the chain still verifies; the rows stay
-- in the trail and in the platform administrator's own view (the chain stays gap-free). What cannot be recovered: an older row of an anonymised actor that
-- names neither the actor's id nor the platform role in its details is indistinguishable from a system row and stays as it was.
UPDATE audit_logs
   SET restricted = TRUE
 WHERE restricted = FALSE
   AND (
        user_id IN (SELECT ur.user_id FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE r.name = 'PLATFORM_ADMIN')
        OR action_details LIKE '%PLATFORM_ADMIN%'
   );
