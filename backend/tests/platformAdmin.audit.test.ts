/**
 * The audit trail shows nothing of the platform administrator to anybody else (owner requirement, restated 2026-12-03).
 * Its own actions are written without who/role/address/session and marked `restricted` (audit.service.ts); every reader of the trail goes through
 * restrictAuditToVisibleActors, which hides the marked rows (and any older row that still carries its id) from everyone but the platform administrator.
 * The database half (the column, and that the real query hides the real rows) is proved against the development database by test-scripts/verify-platform-admin-audit.ts.
 */
const mockQuery = jest.fn();
jest.mock("../src/infrastructure/database/sequelize.js", () => ({ sequelize: { query: (...a: unknown[]) => mockQuery(...a) } }));

import { Op } from "sequelize";
import { invalidatePlatformAdminCache, restrictAuditToVisibleActors } from "../src/shared/platformAdmin.js";

const PA = "00000000-0000-4000-8000-0000000000fa";
const MANAGER = "00000000-0000-4000-8000-0000000000a1";

beforeEach(() => {
  mockQuery.mockReset();
  invalidatePlatformAdminCache();
});

const andClauses = (where: Record<string | symbol, unknown>) => (where[Op.and] as unknown[] | undefined) ?? [];

describe("restrictAuditToVisibleActors", () => {
  it("hides the marked rows, and the rows that still carry its id, from an ordinary viewer", async () => {
    mockQuery.mockResolvedValue([{ user_id: PA }]);
    const where = await restrictAuditToVisibleActors<Record<string | symbol, unknown>>({ tenantId: "t1" }, MANAGER);
    expect(where.tenantId).toBe("t1");
    const clauses = andClauses(where);
    expect(clauses).toContainEqual({ restricted: false });
    expect(clauses).toContainEqual({ [Op.or]: [{ userId: null }, { userId: { [Op.notIn]: [PA] } }] });
  });

  it("shows the marked rows to the platform administrator itself: it sees everything", async () => {
    mockQuery.mockResolvedValue([{ user_id: PA }]);
    const where = await restrictAuditToVisibleActors<Record<string | symbol, unknown>>({ tenantId: "t1" }, PA);
    expect(andClauses(where)).not.toContainEqual({ restricted: false });
  });

  it("an anonymous or unknown viewer is an ordinary viewer", async () => {
    mockQuery.mockResolvedValue([{ user_id: PA }]);
    expect(andClauses(await restrictAuditToVisibleActors<Record<string | symbol, unknown>>({}, null))).toContainEqual({ restricted: false });
    invalidatePlatformAdminCache();
    expect(andClauses(await restrictAuditToVisibleActors<Record<string | symbol, unknown>>({}, undefined))).toContainEqual({ restricted: false });
  });

  it("keeps whatever condition the caller already had", async () => {
    mockQuery.mockResolvedValue([{ user_id: PA }]);
    const existing = { tenantId: "t1", [Op.and]: [{ eventType: "AUTH_LOGIN" }] } as Record<string | symbol, unknown>;
    const where = await restrictAuditToVisibleActors(existing, MANAGER);
    expect(andClauses(where)[0]).toEqual({ eventType: "AUTH_LOGIN" });
    expect(andClauses(where).length).toBe(3);
  });
});
