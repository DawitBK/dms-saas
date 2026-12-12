// Out-of-office: the period rules, who may enter or end one, and what the hand-over does and does not move. The database layer and the two
// hand-over functions (delegation.service.ts, letters.service.ts) are mocked; the live proof against the dev database is
// test-scripts/verify-absences.ts.

const mockQuery = jest.fn();
const mockWriteAuditLog = jest.fn();
const mockFanOut = jest.fn();
const mockDelegateStep = jest.fn();
const mockHandLetterStep = jest.fn();
const mockAssertActionable = jest.fn();
const mockAssertNotHidden = jest.fn();
const mockApprovalStepFindAll = jest.fn();
const mockApprovalChainFindAll = jest.fn();
const mockLetterFindAll = jest.fn();
const mockLetterStepFindAll = jest.fn();
const mockUserTenantFindOne = jest.fn();
const mockUserFindOne = jest.fn();
const mockUserFindByPk = jest.fn();

jest.mock("../src/infrastructure/database/index.js", () => ({
  sequelize: { query: mockQuery },
  ApprovalStep: { findAll: mockApprovalStepFindAll },
  ApprovalChain: { findAll: mockApprovalChainFindAll },
  Letter: { findAll: mockLetterFindAll },
  LetterApprovalStep: { findAll: mockLetterStepFindAll },
  UserTenant: { findOne: mockUserTenantFindOne },
  User: { findOne: mockUserFindOne, findByPk: mockUserFindByPk },
}));
jest.mock("../src/modules/audit/audit.service.js", () => ({ writeAuditLog: mockWriteAuditLog }));
jest.mock("../src/modules/notifications/notifications.service.js", () => ({ fanOut: mockFanOut }));
jest.mock("../src/modules/approvals/delegation.service.js", () => ({ delegateStepForAbsence: mockDelegateStep }));
jest.mock("../src/modules/letters/letters.service.js", () => ({ handLetterStepToStandIn: mockHandLetterStep }));
jest.mock("../src/modules/approvals/stepRules.js", () => ({ ENGINE_STEP_RULES: {}, assertStepIsActionable: mockAssertActionable }));
jest.mock("../src/shared/platformAdmin.js", () => ({ assertNotHiddenUser: mockAssertNotHidden, notPlatformAdminSql: () => "TRUE" }));
jest.mock("../src/shared/transaction.js", () => ({
  runInTransaction: (fn: (t: unknown) => Promise<unknown>) => fn({ fake: "transaction" }),
}));

import { AppError } from "../src/core/AppError.js";
import { config } from "../src/config/env.js";
import { businessDate } from "../src/shared/businessTime.js";
import {
  ABSENCE_LIMITS,
  MAX_ABSENCE_DAYS,
  absencePhase,
  applyAbsence,
  awayToday,
  cancelAbsence,
  createAbsence,
  createAbsenceSchema,
  daysBetween,
  listRedirects,
  sweepAbsences,
} from "../src/modules/absences/absences.service.js";

const TENANT = "examplecorp";
const ME = "11111111-1111-4111-8111-111111111111";
const SAM = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const ABSENCE = "44444444-4444-4444-8444-444444444444";
const me = { userId: ME, role: "EMPLOYEE", tenantId: TENANT, permissions: [] as string[] };
const admin = { userId: OTHER, role: "DEPT_MANAGER", tenantId: TENANT, permissions: ["approval:admin"] };

const today = businessDate();
function day(offset: number): string {
  const [y, m, d] = today.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + offset)).toISOString().slice(0, 10);
}

type State = {
  overlapOwn?: boolean;
  overlapStandIn?: boolean;
  overlapAsStandIn?: boolean;
  /** The row the view query and the active-period query return. */
  absence?: { user_id: string; stand_in_user_id: string; starts_on: string; ends_on: string; status?: string; reason?: string | null } | null;
  redirects?: Array<Record<string, unknown>>;
};

function database(state: State = {}) {
  mockQuery.mockImplementation(async (sql: string, opts?: { replacements?: Record<string, unknown> }) => {
    const text = String(sql);
    if (text.includes("pg_advisory_xact_lock")) return [];
    if (text.includes("FROM user_absences") && text.includes("stand_in_user_id = :personId")) return state.overlapAsStandIn ? [{ id: "x" }] : [];
    if (text.includes("FROM user_absences") && text.includes("user_id = :personId")) {
      const standInCheck = opts?.replacements?.personId === SAM;
      if (standInCheck) return state.overlapStandIn ? [{ id: "x" }] : [];
      return state.overlapOwn ? [{ id: "x" }] : [];
    }
    if (text.includes("INSERT INTO user_absences")) return [{ id: ABSENCE }];
    if (text.includes("WHERE a.id = :id")) {
      const a = state.absence ?? { user_id: ME, stand_in_user_id: SAM, starts_on: day(1), ends_on: day(5) };
      return [
        {
          id: ABSENCE, tenant_id: TENANT, ...a, reason: a.reason ?? null, status: a.status ?? "ACTIVE", skipped_count: 0, created_at: new Date(),
          user_first: "Abel", user_last: "Tesfaye", si_first: "Sam", si_last: "Girma", redirected_count: 0,
        },
      ];
    }
    if (text.includes("SELECT r.name FROM roles r")) return [{ name: "EMPLOYEE" }];
    if (text.includes("SELECT id, user_id, status FROM user_absences")) {
      const a = state.absence;
      return a ? [{ id: ABSENCE, user_id: a.user_id, status: a.status ?? "ACTIVE" }] : [];
    }
    if (text.includes("SELECT user_id, stand_in_user_id FROM user_absences")) {
      const a = state.absence;
      return a ? [{ user_id: a.user_id, stand_in_user_id: a.stand_in_user_id }] : [];
    }
    if (text.includes("FROM absence_redirects WHERE")) return state.redirects ?? [];
    if (text.includes("SET status = 'CANCELLED'")) return [undefined, 1];
    if (text.includes("to_char(starts_on") && text.includes("status = 'ACTIVE'")) {
      const a = state.absence;
      return a && (a.status ?? "ACTIVE") === "ACTIVE"
        ? [{ id: ABSENCE, tenant_id: TENANT, user_id: a.user_id, stand_in_user_id: a.stand_in_user_id, starts_on: a.starts_on, ends_on: a.ends_on, reason: a.reason ?? null }]
        : [];
    }
    if (text.includes("INSERT INTO absence_redirects")) return [];
    if (text.includes("SET last_swept_at")) return [undefined, 1];
    return [];
  });
}

const insertedRedirects = () => mockQuery.mock.calls.filter(([sql]) => String(sql).includes("INSERT INTO absence_redirects"));
const sweptUpdate = () => mockQuery.mock.calls.find(([sql]) => String(sql).includes("SET last_swept_at"));

beforeEach(() => {
  jest.resetAllMocks();
  (config as { OUT_OF_OFFICE_ENABLED: boolean }).OUT_OF_OFFICE_ENABLED = true;
  (config as { APPROVAL_DELEGATION_ENABLED: boolean }).APPROVAL_DELEGATION_ENABLED = true;
  mockWriteAuditLog.mockResolvedValue(undefined);
  mockFanOut.mockResolvedValue(undefined);
  mockAssertActionable.mockResolvedValue(undefined);
  mockAssertNotHidden.mockResolvedValue(undefined);
  mockUserTenantFindOne.mockResolvedValue({ userId: "any" });
  mockUserFindOne.mockResolvedValue({ id: "any" });
  mockUserFindByPk.mockResolvedValue({ firstName: "Abel", lastName: "Tesfaye" });
  mockApprovalStepFindAll.mockResolvedValue([]);
  mockApprovalChainFindAll.mockResolvedValue([]);
  mockLetterStepFindAll.mockResolvedValue([]);
  mockLetterFindAll.mockResolvedValue([]);
  database();
});

describe("dates and phases", () => {
  it("counts whole days between two calendar dates", () => {
    expect(daysBetween("2026-12-08", "2026-12-08")).toBe(0);
    expect(daysBetween("2026-12-08", "2026-12-15")).toBe(7);
    expect(daysBetween("2026-02-27", "2026-03-02")).toBe(3); // a non-leap February
    expect(daysBetween("2028-02-27", "2028-03-02")).toBe(4); // a leap one
  });
  it("names where a period stands on a given day, first and last day included", () => {
    const p = { status: "ACTIVE", startsOn: "2026-12-10", endsOn: "2026-12-12" };
    expect(absencePhase(p, "2026-12-09")).toBe("UPCOMING");
    expect(absencePhase(p, "2026-12-10")).toBe("ACTIVE");
    expect(absencePhase(p, "2026-12-12")).toBe("ACTIVE");
    expect(absencePhase(p, "2026-12-13")).toBe("ENDED");
    expect(absencePhase({ ...p, status: "CANCELLED" }, "2026-12-11")).toBe("CANCELLED");
  });
  it("accepts a real period and refuses a malformed one, an invented date and any extra field", () => {
    const ok = { standInUserId: SAM, startsOn: "2026-12-10", endsOn: "2026-12-12" };
    expect(createAbsenceSchema.safeParse(ok).success).toBe(true);
    expect(createAbsenceSchema.safeParse({ ...ok, startsOn: "10/12/2026" }).success).toBe(false);
    expect(createAbsenceSchema.safeParse({ ...ok, startsOn: "2026-02-30" }).success).toBe(false);
    expect(createAbsenceSchema.safeParse({ ...ok, standInUserId: "nope" }).success).toBe(false);
    expect(createAbsenceSchema.safeParse({ ...ok, status: "ACTIVE" }).success).toBe(false);
    expect(createAbsenceSchema.safeParse({ ...ok, reason: "x".repeat(ABSENCE_LIMITS.reason + 1) }).success).toBe(false);
    expect(createAbsenceSchema.safeParse({ ...ok, reason: "x".repeat(ABSENCE_LIMITS.reason) }).success).toBe(true);
  });
});

describe("createAbsence", () => {
  it("records a future period, audits it, tells the stand-in, and hands nothing over yet", async () => {
    const v = await createAbsence(me, { standInUserId: SAM, startsOn: day(1), endsOn: day(5), reason: "Annual leave" });
    expect(v).toMatchObject({ id: ABSENCE, userId: ME, standInUserId: SAM, phase: "UPCOMING" });
    expect(mockWriteAuditLog).toHaveBeenCalledWith(expect.objectContaining({ eventType: "ABSENCE_CREATED", userId: ME }));
    expect(mockFanOut).toHaveBeenCalledWith(
      expect.objectContaining({ type: "ABSENCE_STAND_IN", recipientIds: [SAM], payload: expect.objectContaining({ startsOn: day(1), endsOn: day(5), reason: "Annual leave" }) }),
    );
    expect(mockApprovalStepFindAll).not.toHaveBeenCalled();
    expect(mockLetterStepFindAll).not.toHaveBeenCalled();
  });

  it("takes effect at once when the period starts today", async () => {
    database({ absence: { user_id: ME, stand_in_user_id: SAM, starts_on: today, ends_on: day(3) } });
    mockApprovalStepFindAll.mockResolvedValue([{ id: "s1", chainId: "c1" }]);
    mockApprovalChainFindAll.mockResolvedValue([{ id: "c1" }]);
    mockDelegateStep.mockResolvedValue({ handed: true, item: { itemType: "DOCUMENT", itemId: "d1", title: "Lease" } });
    await createAbsence(me, { standInUserId: SAM, startsOn: today, endsOn: day(3) });
    expect(mockDelegateStep).toHaveBeenCalledTimes(1);
    expect(insertedRedirects()).toHaveLength(1);
  });

  it("is refused when the stand-in is the person themselves", async () => {
    await expect(createAbsence(me, { standInUserId: ME, startsOn: day(1), endsOn: day(2) })).rejects.toMatchObject({ statusCode: 422, code: "ERR-STAND-IN-SELF" });
  });

  it("is refused when the last day is before the first, or the period is already over", async () => {
    await expect(createAbsence(me, { standInUserId: SAM, startsOn: day(5), endsOn: day(2) })).rejects.toMatchObject({ code: "ERR-ABSENCE-DATES" });
    await expect(createAbsence(me, { standInUserId: SAM, startsOn: day(-5), endsOn: day(-1) })).rejects.toMatchObject({ code: "ERR-ABSENCE-DATES" });
  });

  it("is refused past the longest period, and allowed at it", async () => {
    await expect(createAbsence(me, { standInUserId: SAM, startsOn: day(0), endsOn: day(MAX_ABSENCE_DAYS) })).rejects.toMatchObject({ code: "ERR-ABSENCE-DATES" });
    database({ absence: { user_id: ME, stand_in_user_id: SAM, starts_on: day(1), ends_on: day(MAX_ABSENCE_DAYS) } });
    await expect(createAbsence(me, { standInUserId: SAM, startsOn: day(1), endsOn: day(MAX_ABSENCE_DAYS) })).resolves.toBeDefined();
  });

  it("lets only an approval administrator enter a period for somebody else", async () => {
    await expect(createAbsence(me, { userId: OTHER, standInUserId: SAM, startsOn: day(1), endsOn: day(2) })).rejects.toMatchObject({ statusCode: 403 });
    await expect(createAbsence(admin, { userId: ME, standInUserId: SAM, startsOn: day(1), endsOn: day(2) })).resolves.toBeDefined();
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "ABSENCE_CREATED", userId: OTHER, actionDetails: expect.objectContaining({ userId: ME, onBehalf: true }) }),
    );
  });

  it("refuses a period that overlaps the person's own", async () => {
    database({ overlapOwn: true });
    await expect(createAbsence(me, { standInUserId: SAM, startsOn: day(1), endsOn: day(2) })).rejects.toMatchObject({ statusCode: 409, code: "ERR-ABSENCE-OVERLAP" });
  });

  it("refuses a stand-in who is away on any of the dates", async () => {
    database({ overlapStandIn: true });
    await expect(createAbsence(me, { standInUserId: SAM, startsOn: day(1), endsOn: day(2) })).rejects.toMatchObject({ statusCode: 409, code: "ERR-STAND-IN-ABSENT" });
  });

  it("refuses a person who is somebody's stand-in on those dates", async () => {
    database({ overlapAsStandIn: true });
    await expect(createAbsence(me, { standInUserId: SAM, startsOn: day(1), endsOn: day(2) })).rejects.toMatchObject({ statusCode: 409, code: "ERR-ABSENT-IS-STAND-IN" });
  });

  it("writes nothing when a rule fails", async () => {
    database({ overlapOwn: true });
    await createAbsence(me, { standInUserId: SAM, startsOn: day(1), endsOn: day(2) }).catch(() => undefined);
    expect(mockQuery.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO user_absences"))).toBe(false);
    expect(mockWriteAuditLog).not.toHaveBeenCalled();
    expect(mockFanOut).not.toHaveBeenCalled();
  });

  it("refuses a stand-in who could not be given an approval step, and one who is not an active member", async () => {
    mockAssertActionable.mockRejectedValue(new AppError(422, "ERR-ASSIGNEE-INVALID", "Assigned user lacks approval:decide"));
    await expect(createAbsence(me, { standInUserId: SAM, startsOn: day(1), endsOn: day(2) })).rejects.toMatchObject({ code: "ERR-ASSIGNEE-INVALID" });
    mockAssertActionable.mockResolvedValue(undefined);
    mockUserTenantFindOne.mockResolvedValue(null);
    await expect(createAbsence(me, { standInUserId: SAM, startsOn: day(1), endsOn: day(2) })).rejects.toMatchObject({ code: "ERR-ASSIGNEE-INVALID" });
  });

  it("never names the hidden platform administrator", async () => {
    mockAssertNotHidden.mockRejectedValue(new AppError(404, "ERR-USER-NOT-FOUND", "User not found"));
    await expect(createAbsence(me, { standInUserId: SAM, startsOn: day(1), endsOn: day(2) })).rejects.toMatchObject({ statusCode: 404 });
  });

  it("is refused while either switch is off", async () => {
    (config as { OUT_OF_OFFICE_ENABLED: boolean }).OUT_OF_OFFICE_ENABLED = false;
    await expect(createAbsence(me, { standInUserId: SAM, startsOn: day(1), endsOn: day(2) })).rejects.toMatchObject({ code: "ERR-OUT-OF-OFFICE-DISABLED" });
    (config as { OUT_OF_OFFICE_ENABLED: boolean }).OUT_OF_OFFICE_ENABLED = true;
    (config as { APPROVAL_DELEGATION_ENABLED: boolean }).APPROVAL_DELEGATION_ENABLED = false;
    await expect(createAbsence(me, { standInUserId: SAM, startsOn: day(1), endsOn: day(2) })).rejects.toMatchObject({ code: "ERR-DELEGATION-DISABLED" });
  });
});

describe("cancelAbsence", () => {
  const mine = { user_id: ME, stand_in_user_id: SAM, starts_on: day(1), ends_on: day(5) };
  it("lets the person end their own period and audits it", async () => {
    database({ absence: mine });
    await cancelAbsence(me, ABSENCE);
    expect(mockWriteAuditLog).toHaveBeenCalledWith(expect.objectContaining({ eventType: "ABSENCE_CANCELLED", userId: ME }));
  });
  it("lets an approval administrator end somebody else's", async () => {
    database({ absence: mine });
    await expect(cancelAbsence(admin, ABSENCE)).resolves.toBeDefined();
  });
  it("answers 404 to anyone else, as if it did not exist", async () => {
    database({ absence: { ...mine, user_id: OTHER } });
    await expect(cancelAbsence(me, ABSENCE)).rejects.toMatchObject({ statusCode: 404 });
    expect(mockWriteAuditLog).not.toHaveBeenCalled();
  });
  it("refuses a period that is already cancelled, and an unknown one", async () => {
    database({ absence: { ...mine, status: "CANCELLED" } });
    await expect(cancelAbsence(me, ABSENCE)).rejects.toMatchObject({ statusCode: 409 });
    database({ absence: null });
    await expect(cancelAbsence(me, ABSENCE)).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("applyAbsence: what is handed over", () => {
  const running = { user_id: ME, stand_in_user_id: SAM, starts_on: day(-1), ends_on: day(3), reason: "Leave" };
  const step = (id: string, chainId: string) => ({ id, chainId });

  it("does nothing before the first day or after the last", async () => {
    database({ absence: { ...running, starts_on: day(1), ends_on: day(4) } });
    expect(await applyAbsence(ABSENCE, TENANT)).toEqual({ handed: 0, skipped: 0, skippedReasons: [] });
    database({ absence: { ...running, starts_on: day(-9), ends_on: day(-1) } });
    expect(await applyAbsence(ABSENCE, TENANT)).toEqual({ handed: 0, skipped: 0, skippedReasons: [] });
    expect(mockApprovalStepFindAll).not.toHaveBeenCalled();
  });

  it("still hands over on the last day itself, and on the first", async () => {
    mockApprovalStepFindAll.mockResolvedValue([]);
    database({ absence: { ...running, starts_on: day(-4), ends_on: today } });
    await applyAbsence(ABSENCE, TENANT);
    expect(mockApprovalStepFindAll).toHaveBeenCalledTimes(1);
    database({ absence: { ...running, starts_on: today, ends_on: day(4) } });
    await applyAbsence(ABSENCE, TENANT);
    expect(mockApprovalStepFindAll).toHaveBeenCalledTimes(2);
  });

  it("does nothing for a cancelled period or while the switch is off", async () => {
    database({ absence: { ...running, status: "CANCELLED" } });
    await applyAbsence(ABSENCE, TENANT);
    expect(mockApprovalStepFindAll).not.toHaveBeenCalled();
    database({ absence: running });
    (config as { OUT_OF_OFFICE_ENABLED: boolean }).OUT_OF_OFFICE_ENABLED = false;
    await applyAbsence(ABSENCE, TENANT);
    expect(mockApprovalStepFindAll).not.toHaveBeenCalled();
  });

  it("looks only for pending, named, unlocked, not-yet-delegated steps of the absent person", async () => {
    database({ absence: running });
    await applyAbsence(ABSENCE, TENANT);
    const where = mockApprovalStepFindAll.mock.calls[0][0].where;
    expect(where).toMatchObject({ tenantId: TENANT, assignedUserId: ME, status: "PENDING", locked: false });
    expect(Object.keys(where)).toEqual(expect.arrayContaining(["assignedRole", "delegatedAt"]));
    const letterWhere = mockLetterStepFindAll.mock.calls[0][0].where;
    expect(letterWhere).toMatchObject({ assignedUserId: ME, status: "PENDING" });
  });

  it("hands each step over, records it once, and audits the run", async () => {
    database({ absence: running });
    mockApprovalStepFindAll.mockResolvedValue([step("s1", "c1"), step("s2", "c1")]);
    mockApprovalChainFindAll.mockResolvedValue([{ id: "c1" }]);
    mockDelegateStep.mockImplementation(async ({ step: s }: { step: { id: string } }) => ({
      handed: true, item: { itemType: "DOCUMENT", itemId: `doc-${s.id}`, title: `Doc ${s.id}` },
    }));
    mockLetterStepFindAll.mockResolvedValue([{ id: "ls1", letterId: "L1" }]);
    mockLetterFindAll.mockResolvedValue([{ id: "L1" }]);
    mockHandLetterStep.mockResolvedValue({ handed: true, letterId: "L1", subject: "Land lease" });

    const r = await applyAbsence(ABSENCE, TENANT);
    expect(r).toEqual({ handed: 3, skipped: 0, skippedReasons: [] });
    expect(mockDelegateStep).toHaveBeenCalledWith(expect.objectContaining({ standInUserId: SAM, absenceId: ABSENCE, reason: expect.stringContaining("Out of office") }));
    expect(mockHandLetterStep).toHaveBeenCalledWith(expect.objectContaining({ letterId: "L1", stepId: "ls1", standInUserId: SAM }));
    const redirects = insertedRedirects();
    expect(redirects).toHaveLength(3);
    expect(redirects.every(([sql]) => String(sql).includes("ON CONFLICT (absence_id, item_kind, step_id) DO NOTHING"))).toBe(true);
    expect(redirects.map(([, o]) => (o as { replacements: { kind: string } }).replacements.kind).sort()).toEqual(["APPROVAL", "APPROVAL", "LETTER"]);
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "ABSENCE_STEPS_REDIRECTED", actionDetails: expect.objectContaining({ handed: 3, standInUserId: SAM }) }),
    );
  });

  it("counts a step the stand-in may not take, keeps handing over the rest, and says why", async () => {
    database({ absence: running });
    mockApprovalStepFindAll.mockResolvedValue([step("s1", "c1"), step("s2", "c1")]);
    mockApprovalChainFindAll.mockResolvedValue([{ id: "c1" }]);
    mockDelegateStep
      .mockResolvedValueOnce({ handed: false, reason: "The stand-in is the author or submitter of this item" })
      .mockResolvedValueOnce({ handed: true, item: { itemType: "DOCUMENT", itemId: "d2", title: "Doc 2" } });
    const r = await applyAbsence(ABSENCE, TENANT);
    expect(r).toMatchObject({ handed: 1, skipped: 1, skippedReasons: ["The stand-in is the author or submitter of this item"] });
    expect(sweptUpdate()?.[1]).toMatchObject({ replacements: { skipped: 1 } });
    expect(insertedRedirects()).toHaveLength(1);
  });

  it("ignores a step whose approval is no longer in review: nothing waits on the person there", async () => {
    database({ absence: running });
    mockApprovalStepFindAll.mockResolvedValue([step("s1", "gone")]);
    mockApprovalChainFindAll.mockResolvedValue([]);
    const r = await applyAbsence(ABSENCE, TENANT);
    expect(r.handed + r.skipped).toBe(0);
    expect(mockDelegateStep).not.toHaveBeenCalled();
  });

  it("ignores a letter that is no longer in review", async () => {
    database({ absence: running });
    mockLetterStepFindAll.mockResolvedValue([{ id: "ls1", letterId: "L1" }]);
    mockLetterFindAll.mockResolvedValue([]);
    await applyAbsence(ABSENCE, TENANT);
    expect(mockHandLetterStep).not.toHaveBeenCalled();
  });

  it("moves nothing when the stand-in has become unusable, and reports every step as not covered", async () => {
    database({ absence: running });
    mockApprovalStepFindAll.mockResolvedValue([step("s1", "c1")]);
    mockApprovalChainFindAll.mockResolvedValue([{ id: "c1" }]);
    mockLetterStepFindAll.mockResolvedValue([{ id: "ls1", letterId: "L1" }]);
    mockLetterFindAll.mockResolvedValue([{ id: "L1" }]);
    mockUserTenantFindOne.mockResolvedValue(null); // left the organisation
    const r = await applyAbsence(ABSENCE, TENANT);
    expect(r).toMatchObject({ handed: 0, skipped: 2 });
    expect(mockDelegateStep).not.toHaveBeenCalled();
    expect(mockHandLetterStep).not.toHaveBeenCalled();
    expect(insertedRedirects()).toHaveLength(0);
  });

  it("moves nothing while the stand-in is away themselves", async () => {
    database({ absence: running, overlapStandIn: true });
    mockApprovalStepFindAll.mockResolvedValue([step("s1", "c1")]);
    mockApprovalChainFindAll.mockResolvedValue([{ id: "c1" }]);
    const r = await applyAbsence(ABSENCE, TENANT);
    expect(r).toMatchObject({ handed: 0, skipped: 1, skippedReasons: ["The stand-in is away today"] });
    expect(mockDelegateStep).not.toHaveBeenCalled();
  });
});

describe("sweepAbsences", () => {
  it("applies every running period, and one failing period does not stop the others", async () => {
    const running = { user_id: ME, stand_in_user_id: SAM, starts_on: day(-1), ends_on: day(3) };
    database({ absence: running });
    mockQuery.mockImplementationOnce(async () => [{ id: "A1" }, { id: "A2" }, { id: "A3" }]); // the list of running periods
    // A1 fails while loading; A2 and A3 load normally.
    let loads = 0;
    const base = mockQuery.getMockImplementation()!;
    mockQuery.mockImplementation(async (sql: string, opts?: unknown) => {
      if (String(sql).includes("to_char(starts_on") && String(sql).includes("status = 'ACTIVE'") && loads++ === 0) throw new Error("db hiccup");
      return base(sql, opts as never);
    });
    const r = await sweepAbsences(TENANT);
    expect(r.periods).toBe(3);
    expect(mockApprovalStepFindAll).toHaveBeenCalledTimes(2);
  });

  it("does nothing while the switch is off", async () => {
    (config as { OUT_OF_OFFICE_ENABLED: boolean }).OUT_OF_OFFICE_ENABLED = false;
    expect(await sweepAbsences(TENANT)).toEqual({ periods: 0, handed: 0, skipped: 0 });
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe("awayToday and listRedirects", () => {
  it("asks about nobody without touching the database", async () => {
    expect(await awayToday(TENANT, [])).toEqual({});
    expect(mockQuery).not.toHaveBeenCalled();
  });
  it("scopes the question to the organisation and to today", async () => {
    mockQuery.mockResolvedValueOnce([]);
    await awayToday(TENANT, [ME]);
    const [sql, opts] = mockQuery.mock.calls[0];
    expect(String(sql)).toContain("a.tenant_id = :tenantId");
    expect(String(sql)).toContain("a.status = 'ACTIVE'");
    expect((opts as { replacements: Record<string, unknown> }).replacements).toMatchObject({ tenantId: TENANT, today });
  });
  it("shows what was handed over only to the person, their stand-in and an administrator", async () => {
    const period = { user_id: ME, stand_in_user_id: SAM, starts_on: day(-1), ends_on: day(3) };
    database({ absence: period, redirects: [{ id: "r1", item_kind: "LETTER", step_id: "ls1", item_type: "LETTER", item_id: "L1", item_title: "Land lease", created_at: new Date() }] });
    expect(await listRedirects(me, ABSENCE)).toHaveLength(1);
    expect(await listRedirects({ ...me, userId: SAM }, ABSENCE)).toHaveLength(1);
    expect(await listRedirects(admin, ABSENCE)).toHaveLength(1);
    await expect(listRedirects({ ...me, userId: "99999999-9999-4999-8999-999999999999" }, ABSENCE)).rejects.toMatchObject({ statusCode: 404 });
  });
});
