-- Earlier rows that name the platform administrator by its identity-provider subject or its own id, but record no actor, were still readable by every auditor:
--   * the "signed out by the identity provider" rows (details carry externalSub, the platform administrator's subject at the identity provider);
--   * the role-mapping rows for the group "user:<subject>" that the identity provider creates for one person.
-- The row of 20261205000020 handled rows by actor and by the platform role's name; these carry neither, only the subject, so they read as system rows.
-- Found 2026-12-06 walking the mirror's data as an ordinary administrator: ten such rows, all the platform administrator's own sign-outs and role mapping.
-- Same flag as the new code sets (restricted). Not part of the hash, so no stored hash changes and the chain still verifies; the rows stay in the trail and in
-- the platform administrator's own view. Rows of an ordinary person (their own subject or id) are left exactly as they were.
UPDATE audit_logs a
   SET restricted = TRUE
 WHERE a.restricted = FALSE
   AND EXISTS (
        SELECT 1
          FROM users u
          JOIN user_roles ur ON ur.user_id = u.id
          JOIN roles r ON r.id = ur.role_id
         WHERE r.name = 'PLATFORM_ADMIN'
           AND (
                (u.external_sub IS NOT NULL AND u.external_sub <> '' AND position(u.external_sub IN COALESCE(a.action_details::text, '')) > 0)
                OR position(u.id::text IN COALESCE(a.action_details::text, '')) > 0
           )
   );
