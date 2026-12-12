// Daily digest: when it may be sent, what it says, who gets one, and that nobody gets two. The database layer, My Work and the notification
// fan-out are mocked; the live proof against the dev database is test-scripts/verify-daily-digest.ts.

const mockQuery = jest.fn();
const mockOutboxCreate = jest.fn();
const mockFanOut = jest.fn();
const mockGetMyWork = jest.fn();
const mockRoles = jest.fn();
const mockAudit = jest.fn();

jest.mock("../src/infrastructure/database/index.js", () => ({ sequelize: { query: mockQuery }, OutboxEvent: { create: mockOutboxCreate } }));
jest.mock("../src/modules/notifications/notifications.service.js", () => ({ fanOut: mockFanOut }));
jest.mock("../src/modules/approvals/myWork.service.js", () => ({ getMyWork: mockGetMyWork }));
jest.mock("../src/modules/approvals/delegation.service.js", () => ({ rolesAndPermissions: mockRoles }));
jest.mock("../src/modules/audit/audit.service.js", () => ({ writeAuditLog: mockAudit }));
jest.mock("../src/shared/platformAdmin.js", () => ({ notPlatformAdminSql: () => "TRUE" }));
jest.mock("../src/shared/workerTenantContext.js", () => ({ withWorkerTenantContext: (_tenant: string, fn: () => Promise<unknown>) => fn() }));

import { config } from "../src/config/env.js";
import {
  DIGEST_TOP_ITEMS,
  composeDigest,
  isDigestWindow,
  runDailyDigest,
  summarizeWork,
} from "../src/modules/notifications/dailyDigest.service.js";

const TENANT = "examplecorp";
const ADDIS = "Etc/GMT-3";
// Tuesday 2026-12-08. Example City is UTC+3, so 07:00 there is 04:00Z.
const TUE_0800 = new Date("2026-12-08T05:00:00Z");
const win = { hour: 7, weekdays: "1,2,3,4,5", timeZone: ADDIS };

describe("isDigestWindow", () => {
  it("opens at the hour on the business clock and closes ten hours later", () => {
    expect(isDigestWindow(new Date("2026-12-08T03:59:00Z"), win)).toBe(false); // 06:59
    expect(isDigestWindow(new Date("2026-12-08T04:00:00Z"), win)).toBe(true); // 07:00
    expect(isDigestWindow(new Date("2026-12-08T13:59:00Z"), win)).toBe(true); // 16:59
    expect(isDigestWindow(new Date("2026-12-08T14:00:00Z"), win)).toBe(false); // 17:00
  });
  it("is the business-zone weekday that counts, not the UTC one", () => {
    // 22:30Z on Tuesday is already 01:30 on Wednesday in Example City: the hour is outside the window either way, so test the weekday via 09:00.
    expect(isDigestWindow(new Date("2026-12-08T22:30:00Z"), { ...win, hour: 0 })).toBe(true); // Wednesday 01:30: a working day
    expect(isDigestWindow(new Date("2026-12-11T22:30:00Z"), { ...win, hour: 0 })).toBe(false); // Friday 22:30Z = Saturday 01:30
  });
  it("sends only on the configured weekdays", () => {
    const saturday = new Date("2026-12-12T05:00:00Z");
    const sunday = new Date("2026-12-13T05:00:00Z");
    expect(isDigestWindow(saturday, win)).toBe(false);
    expect(isDigestWindow(sunday, win)).toBe(false);
    expect(isDigestWindow(saturday, { ...win, weekdays: "1,2,3,4,5,6" })).toBe(true);
    expect(isDigestWindow(sunday, { ...win, weekdays: "7" })).toBe(true);
  });
});

const NOW = TUE_0800;
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();
const work = (over: Record<string, unknown> = {}) =>
  ({ approvals: [], signatures: [], audits: [], letters: [], ...over }) as unknown as Parameters<typeof summarizeWork>[0];

describe("summarizeWork and composeDigest", () => {
  it("says nothing when nothing is waiting", () => {
    expect(composeDigest(summarizeWork(work(), NOW))).toBeNull();
  });

  it("counts every queue, flags the overdue ones, and puts the overdue and the oldest first", () => {
    const s = summarizeWork(
      work({
        approvals: [
          { kind: "ENGINE", title: "Fresh lease", createdAt: ago(1), dueAt: null },
          { kind: "ENGINE", title: "Old contract", createdAt: ago(100), dueAt: ago(5) }, // due date passed
          { kind: "LETTER", title: "Letter step", createdAt: ago(50), overdue: true },
          { kind: "ENGINE", title: "Flagged", createdAt: ago(10), slaBreachedAt: ago(2) },
        ],
        signatures: [{ id: "s1" }],
        audits: [{ id: "a1" }, { id: "a2" }],
        letters: [{ subject: "Incoming from the Ministry", createdAt: ago(30), isOverdue: true }, { subject: "Quiet one", createdAt: ago(3), isOverdue: false }],
      }),
      NOW,
    );
    expect(s).toMatchObject({ total: 9, approvals: 4, approvalsOverdue: 3, signatures: 1, audits: 2, letters: 2, lettersOverdue: 1, overdue: 4 });
    // overdue first (oldest of them first), then the rest oldest first
    expect(s.top).toEqual(["Old contract", "Letter step", "Incoming from the Ministry", "Flagged", "Quiet one"]);
    const text = composeDigest(s)!;
    expect(text.title).toBe("9 items waiting on you, 4 overdue");
    expect(text.summary).toContain("4 approvals (3 overdue)");
    expect(text.summary).toContain("1 signature");
    expect(text.summary).toContain("2 audit reviews");
    expect(text.summary).toContain("2 letters assigned to you (1 overdue)");
    expect(text.summary).toContain("Most urgent: Old contract; Letter step");
  });

  it("uses the singular for one, no overdue clause when none is late, and 'Waiting longest' then", () => {
    const text = composeDigest(summarizeWork(work({ signatures: [{ id: "s1" }], approvals: [{ title: "One", createdAt: ago(2) }] }), NOW))!;
    expect(text.title).toBe("2 items waiting on you");
    expect(text.summary).toContain("1 approval,");
    expect(text.summary).toContain("1 signature");
    expect(text.summary).toContain("Waiting longest: One.");
    expect(composeDigest(summarizeWork(work({ audits: [{ id: "a" }] }), NOW))!.title).toBe("1 item waiting on you");
  });

  it("names at most five items and shortens a long title", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ title: `Item ${i}`, createdAt: ago(i + 1) }));
    expect(summarizeWork(work({ approvals: many }), NOW).top).toHaveLength(DIGEST_TOP_ITEMS);
    const long = summarizeWork(work({ approvals: [{ title: "x".repeat(300), createdAt: ago(1) }] }), NOW).top[0];
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long.endsWith("…")).toBe(true);
  });
});

type Person = { id: string; first_name: string; email: string };
const ANNA: Person = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", first_name: "Anna", email: "anna@example.test" };
const BEN: Person = { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", first_name: "Ben", email: "ben@example.test" };

function database(state: { people: Person[]; alreadyClaimed?: string[] }) {
  mockQuery.mockImplementation(async (sql: string, opts?: { replacements?: Record<string, unknown> }) => {
    const text = String(sql);
    if (text.includes("FROM users u")) return state.people;
    if (text.includes("INSERT INTO digest_log")) return state.alreadyClaimed?.includes(String(opts?.replacements?.userId)) ? [] : [{ user_id: opts?.replacements?.userId }];
    return [undefined, 1];
  });
}

beforeEach(() => {
  jest.resetAllMocks();
  (config as { DAILY_DIGEST_ENABLED: boolean }).DAILY_DIGEST_ENABLED = true;
  (config as { DAILY_DIGEST_HOUR: number }).DAILY_DIGEST_HOUR = 7;
  (config as { DAILY_DIGEST_WEEKDAYS: string }).DAILY_DIGEST_WEEKDAYS = "1,2,3,4,5";
  mockRoles.mockResolvedValue({ roles: ["EMPLOYEE"], permissions: new Set(["approval:decide"]) });
  mockFanOut.mockResolvedValue(undefined);
  mockOutboxCreate.mockResolvedValue(undefined);
  mockAudit.mockResolvedValue(undefined);
  mockGetMyWork.mockResolvedValue(work({ approvals: [{ title: "Lease", createdAt: ago(5), dueAt: ago(1) }], signatures: [{ id: "s" }] }));
  database({ people: [ANNA] });
});

describe("runDailyDigest", () => {
  it("does nothing, and reads nothing, outside the window, on a day off, or while switched off", async () => {
    expect(await runDailyDigest(TENANT, new Date("2026-12-08T02:00:00Z"))).toEqual({ considered: 0, sent: 0, empty: 0, failed: 0 }); // 05:00
    expect(await runDailyDigest(TENANT, new Date("2026-12-12T05:00:00Z"))).toMatchObject({ sent: 0 }); // Saturday
    (config as { DAILY_DIGEST_ENABLED: boolean }).DAILY_DIGEST_ENABLED = false;
    expect(await runDailyDigest(TENANT, NOW)).toMatchObject({ sent: 0 });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("sends the in-app notice and the e-mail to a person with work waiting, and audits the run", async () => {
    const r = await runDailyDigest(TENANT, NOW);
    expect(r).toEqual({ considered: 1, sent: 1, empty: 0, failed: 0 });
    expect(mockFanOut).toHaveBeenCalledWith(
      expect.objectContaining({ type: "DAILY_DIGEST", tenantId: TENANT, recipientIds: [ANNA.id], severity: "WARNING", payload: expect.objectContaining({ total: 2, overdue: 1 }) }),
    );
    const mail = mockOutboxCreate.mock.calls[0][0];
    expect(mail).toMatchObject({ type: "DIGEST.DAILY", channel: "EMAIL" });
    expect(JSON.parse(mail.payload)).toMatchObject({ recipientUserId: ANNA.id, firstName: "Anna", total: 2, overdue: 1, top: ["Lease"] });
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ eventType: "DAILY_DIGEST_SENT", tenantId: TENANT, actionDetails: expect.objectContaining({ sent: 1 }) }));
  });

  it("claims the day before it looks at any work, with the person's own id", async () => {
    await runDailyDigest(TENANT, NOW);
    const calls = mockQuery.mock.calls.map(([sql]) => String(sql));
    const claim = calls.findIndex((s) => s.includes("INSERT INTO digest_log"));
    expect(claim).toBeGreaterThan(-1);
    expect(mockGetMyWork.mock.invocationCallOrder[0]).toBeGreaterThan(mockQuery.mock.invocationCallOrder[claim]);
  });

  it("sends nothing to someone already handled today, and does not even read their work", async () => {
    database({ people: [ANNA], alreadyClaimed: [ANNA.id] });
    expect(await runDailyDigest(TENANT, NOW)).toMatchObject({ considered: 1, sent: 0, empty: 0 });
    expect(mockGetMyWork).not.toHaveBeenCalled();
    expect(mockFanOut).not.toHaveBeenCalled();
    expect(mockOutboxCreate).not.toHaveBeenCalled();
  });

  it("sends nothing when nothing is waiting, but still counts the day as handled", async () => {
    mockGetMyWork.mockResolvedValue(work());
    expect(await runDailyDigest(TENANT, NOW)).toMatchObject({ sent: 0, empty: 1, failed: 0 });
    expect(mockFanOut).not.toHaveBeenCalled();
    expect(mockOutboxCreate).not.toHaveBeenCalled();
    expect(mockQuery.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO digest_log"))).toBe(true);
  });

  it("one person failing does not stop the next, and is counted", async () => {
    database({ people: [ANNA, BEN] });
    mockGetMyWork.mockRejectedValueOnce(new Error("db hiccup")).mockResolvedValue(work({ signatures: [{ id: "s" }] }));
    const r = await runDailyDigest(TENANT, NOW);
    expect(r).toMatchObject({ considered: 2, sent: 1, failed: 1 });
    expect(mockFanOut).toHaveBeenCalledTimes(1);
    expect(mockFanOut).toHaveBeenCalledWith(expect.objectContaining({ recipientIds: [BEN.id] }));
  });

  it("queues no e-mail when the in-app notice could not be made (the whole person is rolled back and retried)", async () => {
    mockFanOut.mockRejectedValueOnce(new Error("fan-out down"));
    const r = await runDailyDigest(TENANT, NOW);
    expect(r).toMatchObject({ sent: 0, failed: 1 });
    expect(mockOutboxCreate).not.toHaveBeenCalled();
  });

  it("builds the person's own view of My Work from their roles and permissions", async () => {
    await runDailyDigest(TENANT, NOW);
    expect(mockGetMyWork).toHaveBeenCalledWith({ userId: ANNA.id, role: "EMPLOYEE", roles: ["EMPLOYEE"], tenantId: TENANT, permissions: ["approval:decide"] });
  });

  it("only ever asks for active, undeleted, opted-in people who are not away today and not yet handled", async () => {
    await runDailyDigest(TENANT, NOW);
    const sql = String(mockQuery.mock.calls.find(([s]) => String(s).includes("FROM users u"))![0]);
    expect(sql).toContain("u.is_active = TRUE");
    expect(sql).toContain("u.deleted_at IS NULL");
    expect(sql).toContain("user_tenants");
    expect(sql).toMatch(/notification_prefs ->> 'dailyDigest', 'true'\) <> 'false'/);
    expect(sql).toContain("digest_log");
    expect(sql).toContain("user_absences");
    expect(sql).toContain("a.status = 'ACTIVE'");
  });
});
