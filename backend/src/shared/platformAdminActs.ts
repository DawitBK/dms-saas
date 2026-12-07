/**
 * The ONE rule for "the platform administrator is acting" (owner decision, final, 2026-12-03: the platform administrator is omnipotent).
 *
 * Every in-app business safeguard (self-approval, maker-checker, "only the drafter", step assignment, legal hold, the licence read-only gate...)
 * gives way to the platform administrator and to nobody else. A guard asks THIS function; no guard may keep its own copy of the test.
 *
 * Deliberately a leaf module (no database import) so the lowest-level guards, which are unit-tested without a database, can use it.
 *
 *  - With a user (`req.user`, always carries the effective permission union): is that user the platform administrator?
 *  - Without one (guards that take only a document, a task id...): is the CURRENT REQUEST made by the platform administrator? The flag is stamped once
 *    per authenticated request (tenantContext) and carried into nested transactions. Work that runs outside a request (workers, sweeps) never has it,
 *    so no background job ever gets the bypass.
 *
 * What does NOT give way, on purpose: the platform-wide containment the owner chose earlier (owner verification tickets, the incident lock) and anything
 * about WHO the account is: it stays invisible (shared/platformAdmin.ts hides it everywhere).
 */
import { PERMISSIONS } from "../config/permissions.js";
import { getRequestActorIsPlatformAdmin } from "./requestContext.js";

/** Does this authenticated user hold the platform-admin permission? (permission, not role name). */
export function actorIsPlatformAdmin(user: { permissions?: readonly string[] } | null | undefined): boolean {
  return Boolean(user?.permissions?.includes(PERMISSIONS.PLATFORM_ADMIN));
}

/**
 * What a refused caller is told, and what the audit trail records, about a permission they lacked. Every permission is named, EXCEPT the platform
 * administrator's: naming it ("Missing permission: platform:admin") would tell any ordinary user that such an account exists. That one reads as the
 * ordinary refusal. The code (`ERR-PERMISSION-DENIED`) is the same either way.
 */
export const NO_PERMISSION_MESSAGE = "You do not have permission to do that.";
export function missingPermissionMessage(permission: string): string {
  return permission === PERMISSIONS.PLATFORM_ADMIN ? NO_PERMISSION_MESSAGE : `Missing permission: ${permission}`;
}
export function permissionForAudit(permission: string): string {
  return permission === PERMISSIONS.PLATFORM_ADMIN ? "restricted" : permission;
}

/** True when the platform administrator is acting: the given user, or (no user given) the current request's caller. */
export function actsAsPlatformAdmin(user?: { permissions?: readonly string[] } | null): boolean {
  return user !== undefined ? actorIsPlatformAdmin(user) : getRequestActorIsPlatformAdmin();
}
