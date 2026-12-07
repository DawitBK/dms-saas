/**
 * The platform administrator is invisible: nothing an ordinary user can read, in a reply or in a record, says that such an account or permission exists
 * (owner requirement, restated 2026-12-03). The account itself is hidden by shared/platformAdmin.ts; this pins the last tells found in the permission
 * refusals: "Missing permission: platform:admin" in the reply, and the same name in the audit row an auditor can read.
 */
const mockWriteAuditLog = jest.fn().mockResolvedValue(undefined);
jest.mock("../src/modules/audit/audit.service.js", () => ({ writeAuditLog: (...a: unknown[]) => mockWriteAuditLog(...a) }));
jest.mock("../src/infrastructure/database/index.js", () => ({ UserSessionCutoff: { findOne: jest.fn() } }));
jest.mock("../src/infrastructure/cache/redis.js", () => ({ getCacheRedis: () => null }));
jest.mock("../src/modules/roles/roles.service.js", () => ({ resolveUnionPermissions: jest.fn(async () => []) }));

import type { NextFunction, Request, Response } from "express";
import { PERMISSIONS } from "../src/config/permissions.js";
import { requireAnyPermission, requirePermission } from "../src/shared/auth.js";
import { NO_PERMISSION_MESSAGE, missingPermissionMessage, permissionForAudit } from "../src/shared/platformAdminActs.js";

const ordinary = { userId: "u1", role: "DEPT_MANAGER", roles: ["DEPT_MANAGER"], tenantId: "t1", permissions: [PERMISSIONS.APPROVAL_DECIDE] };
const reqFor = (user: unknown) => ({ user, method: "GET", originalUrl: "/api/v1/x", ip: "10.0.0.1" }) as unknown as Request;

async function refusal(guard: (req: Request, res: Response, next: NextFunction) => unknown, user: unknown): Promise<{ code?: string; message?: string; statusCode?: number } | null> {
  const next = jest.fn();
  try {
    await guard(reqFor(user), {} as Response, next as unknown as NextFunction);
  } catch (e) {
    return e as never;
  }
  return next.mock.calls.length ? null : ({ message: "neither passed nor refused" } as never);
}

beforeEach(() => mockWriteAuditLog.mockClear());

describe("a refusal never names the platform administrator's permission", () => {
  it("answers an ordinary user the ordinary refusal, with the usual code and status", async () => {
    const e = await refusal(requirePermission(PERMISSIONS.PLATFORM_ADMIN), ordinary);
    expect(e).toMatchObject({ statusCode: 403, code: "ERR-PERMISSION-DENIED", message: NO_PERMISSION_MESSAGE });
    expect(JSON.stringify(e?.message)).not.toMatch(/platform/i);
  });

  it("still names every other permission, so nothing else about refusals changes", async () => {
    const e = await refusal(requirePermission(PERMISSIONS.APPROVAL_ADMIN), ordinary);
    expect(e).toMatchObject({ statusCode: 403, code: "ERR-PERMISSION-DENIED", message: `Missing permission: ${PERMISSIONS.APPROVAL_ADMIN}` });
    expect(missingPermissionMessage(PERMISSIONS.APPROVAL_ADMIN)).toBe(`Missing permission: ${PERMISSIONS.APPROVAL_ADMIN}`);
  });

  it("does not write the permission's name into the audit row an auditor can read", async () => {
    await refusal(requirePermission(PERMISSIONS.PLATFORM_ADMIN), ordinary);
    expect(mockWriteAuditLog).toHaveBeenCalledTimes(1);
    const row = mockWriteAuditLog.mock.calls[0]![0] as { actionDetails: { permission: string } };
    expect(row.actionDetails.permission).toBe("restricted");
    expect(JSON.stringify(row)).not.toMatch(/platform/i);
    mockWriteAuditLog.mockClear();
    await refusal(requirePermission(PERMISSIONS.APPROVAL_ADMIN), ordinary);
    expect((mockWriteAuditLog.mock.calls[0]![0] as { actionDetails: { permission: string } }).actionDetails.permission).toBe(PERMISSIONS.APPROVAL_ADMIN);
    expect(permissionForAudit(PERMISSIONS.PLATFORM_ADMIN)).toBe("restricted");
  });

  it("the 'one of' refusal leaves it out of the list too", async () => {
    const e = await refusal(requireAnyPermission(PERMISSIONS.PLATFORM_ADMIN, PERMISSIONS.APPROVAL_ADMIN), ordinary);
    expect(e?.code).toBe("ERR-PERMISSION-DENIED");
    expect(e?.message).toContain(PERMISSIONS.APPROVAL_ADMIN);
    expect(e?.message).not.toMatch(/platform/i);
    const only = await refusal(requireAnyPermission(PERMISSIONS.PLATFORM_ADMIN), ordinary);
    expect(only?.message).not.toMatch(/platform/i);
  });

  it("and the holder passes", async () => {
    const holder = { ...ordinary, permissions: [PERMISSIONS.PLATFORM_ADMIN] };
    expect(await refusal(requirePermission(PERMISSIONS.PLATFORM_ADMIN), holder)).toBeNull();
  });
});
