import { AppError } from "../core/AppError.js";
import { actsAsPlatformAdmin } from "./platformAdminActs.js";

/**
 * Maker-checker for an irreversible destruction (SYSTEM-DECISIONS.md D12): the person who staged a purge (or trashed the document) can never be the one
 * who approves it; a second authorised person must confirm. The platform administrator is above this rule (owner decision 2026-12-03).
 * Pure, so the rule is tested without a database.
 */
export function assertPurgeChecker(
  stagedById: string | null | undefined,
  user: { userId: string; permissions?: readonly string[] },
): void {
  if (stagedById && stagedById === user.userId && !actsAsPlatformAdmin(user))
    throw new AppError(
      403,
      "ERR-MAKER-CHECKER",
      "The user who staged a purge cannot approve it — a second authorized user must confirm the destruction",
    );
}
