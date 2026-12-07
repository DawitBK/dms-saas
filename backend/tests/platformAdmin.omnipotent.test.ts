/**
 * The platform administrator is above every in-app business safeguard (owner decision, final, 2026-12-03), and everybody else is held to every one of them.
 * This file pins the one rule (shared/platformAdminActs.ts), the request flag that reaches the guards that take no user, and the two guards that need no
 * database: legal hold / checkout owner (shared/documentGuards.ts) and the purge maker-checker (shared/makerChecker.ts). The engine, letters, workflow, audit-stage,
 * delegation and withdraw guards are proved in approvals.engineFollowUps.test.ts, letters.followUp.test.ts and workflow.scope.test.ts.
 *
 * Not lifted, on purpose: the licence gate, the incident lock and owner verification (platform-wide containment the owner chose earlier).
 */
import { PERMISSIONS } from "../src/config/permissions.js";
import { requestContextStore, sequelizeClsNamespace } from "../src/shared/requestContext.js";
import { actorIsPlatformAdmin, actsAsPlatformAdmin } from "../src/shared/platformAdminActs.js";
import { requireCheckoutOwner, requireLegalHoldClear, type GuardDocument } from "../src/shared/documentGuards.js";
import { assertPurgeChecker } from "../src/shared/makerChecker.js";

const PA = { userId: "pa-1", role: "PLATFORM_ADMIN", tenantId: "t1", permissions: [PERMISSIONS.PLATFORM_ADMIN, PERMISSIONS.DOCUMENT_READ_ALL] };
const MANAGER = { userId: "mgr-1", role: "DEPT_MANAGER", tenantId: "t1", permissions: [PERMISSIONS.APPROVAL_DECIDE, PERMISSIONS.ACL_BYPASS_ADMIN] };

const doc = (over: Partial<GuardDocument> = {}): GuardDocument => ({
  id: "d1", ownerId: "owner-1", departmentId: "dep-1", status: "ACTIVE", isOnLegalHold: false, securityClassification: "INTERNAL", ...over,
});
/** Run as one request made by (or not by) the platform administrator, the way tenantContext stamps it. */
const asRequest = <T>(isPlatformAdmin: boolean, fn: () => T): T =>
  requestContextStore.run({ correlationId: "c1", actorIsPlatformAdmin: isPlatformAdmin }, fn);

describe("who is the platform administrator", () => {
  it("is decided by the permission only, never by a display role name", () => {
    expect(actorIsPlatformAdmin(PA)).toBe(true);
    expect(actorIsPlatformAdmin(MANAGER)).toBe(false);
    expect(actorIsPlatformAdmin({ permissions: [] })).toBe(false);
    expect(actorIsPlatformAdmin(undefined)).toBe(false);
    expect(actorIsPlatformAdmin({ role: "PLATFORM_ADMIN", permissions: [PERMISSIONS.DOCUMENT_READ_ALL] } as never)).toBe(false);
  });

  it("with a user, asks about that user; with none, asks about the request being served", () => {
    expect(actsAsPlatformAdmin(PA)).toBe(true);
    expect(actsAsPlatformAdmin(MANAGER)).toBe(false);
    // An explicit ordinary user is never promoted by the request: the flag is only consulted when no user is given.
    expect(asRequest(true, () => actsAsPlatformAdmin(MANAGER))).toBe(false);
    expect(asRequest(true, () => actsAsPlatformAdmin())).toBe(true);
    expect(asRequest(false, () => actsAsPlatformAdmin())).toBe(false);
  });

  it("is never true outside a request, so a worker or a sweep never gets the bypass", () => {
    expect(actsAsPlatformAdmin()).toBe(false);
  });

  it("survives the nested transaction frame a managed transaction opens", () => {
    expect(asRequest(true, () => sequelizeClsNamespace.run(() => actsAsPlatformAdmin()))).toBe(true);
    expect(asRequest(false, () => sequelizeClsNamespace.run(() => actsAsPlatformAdmin()))).toBe(false);
  });
});

describe("legal hold", () => {
  it("blocks every ordinary caller, in a request or not", () => {
    expect(() => requireLegalHoldClear(doc({ isOnLegalHold: true }))).toThrow(expect.objectContaining({ code: "ERR-HOLD-MODIFICATION-BLOCKED" }));
    expect(() => asRequest(false, () => requireLegalHoldClear(doc({ isOnLegalHold: true })))).toThrow(
      expect.objectContaining({ code: "ERR-HOLD-MODIFICATION-BLOCKED" }),
    );
  });

  it("gives way to a request made by the platform administrator, and to nothing else", () => {
    expect(() => asRequest(true, () => requireLegalHoldClear(doc({ isOnLegalHold: true })))).not.toThrow();
    // Work outside a request (the retention worker, a sweep) stays blocked by a hold.
    expect(() => requireLegalHoldClear(doc({ isOnLegalHold: true }))).toThrow();
  });

  it("changes nothing for a document that is not on hold", () => {
    expect(() => requireLegalHoldClear(doc())).not.toThrow();
  });
});

describe("check-out owner", () => {
  const checkedOut = doc({ checkout: { checkedOutBy: "someone-else" } });
  it("refuses an ordinary user who did not check the document out", () => {
    expect(() => requireCheckoutOwner(checkedOut, MANAGER)).toThrow(expect.objectContaining({ code: "ERR-CHECKOUT-OWNER-REQUIRED" }));
    expect(() => requireCheckoutOwner(doc(), MANAGER)).toThrow();
  });
  it("lets the person who checked it out, and the platform administrator", () => {
    expect(() => requireCheckoutOwner(checkedOut, { ...MANAGER, userId: "someone-else" })).not.toThrow();
    expect(() => requireCheckoutOwner(checkedOut, PA)).not.toThrow();
  });
});

describe("maker-checker on a purge", () => {
  it("refuses the person who staged it, whatever else they may do", () => {
    expect(() => assertPurgeChecker("mgr-1", MANAGER)).toThrow(expect.objectContaining({ code: "ERR-MAKER-CHECKER", statusCode: 403 }));
  });
  it("lets a second person, and a purge with no known stager", () => {
    expect(() => assertPurgeChecker("someone-else", MANAGER)).not.toThrow();
    expect(() => assertPurgeChecker(null, MANAGER)).not.toThrow();
    expect(() => assertPurgeChecker(undefined, MANAGER)).not.toThrow();
  });
  it("does not apply to the platform administrator", () => {
    expect(() => assertPurgeChecker("pa-1", PA)).not.toThrow();
  });
});
