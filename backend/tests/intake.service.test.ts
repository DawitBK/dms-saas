// Intake service: what a source may be set up to do, and what a poll records and tells people. The database, the two pollers and the filing core
// are mocked; test-scripts/verify-intake.ts exercises the real thing against the dev database.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const mockQuery = jest.fn();
const mockAudit = jest.fn();
const mockFanOut = jest.fn();
const mockPollFolder = jest.fn();
const mockPollMailbox = jest.fn();
const mockLoadTarget = jest.fn();
const mockAssertScope = jest.fn();
const mockEnsureCanCreate = jest.fn();
const mockHidden = jest.fn();
const mockRoles = jest.fn();

jest.mock("../src/infrastructure/database/index.js", () => ({ sequelize: { query: mockQuery } }));
jest.mock("../src/shared/transaction.js", () => ({ runInTransaction: (fn: (t: unknown) => Promise<unknown>) => fn({}) }));
jest.mock("../src/shared/workerTenantContext.js", () => ({ withWorkerTenantContext: (_t: string, fn: () => Promise<unknown>) => fn() }));
jest.mock("../src/shared/platformAdmin.js", () => ({ assertNotHiddenUser: mockHidden, notPlatformAdminSql: () => "TRUE" }));
jest.mock("../src/modules/audit/audit.service.js", () => ({ writeAuditLog: mockAudit }));
jest.mock("../src/modules/notifications/notifications.service.js", () => ({ fanOut: mockFanOut }));
jest.mock("../src/modules/documents/documents.service.js", () => ({ assertDocumentTypeInScope: mockAssertScope, ensureCanCreate: mockEnsureCanCreate, createDocument: jest.fn() }));
jest.mock("../src/modules/approvals/delegation.service.js", () => ({ rolesAndPermissions: mockRoles }));
jest.mock("../src/modules/intake/folderIntake.js", () => ({ pollFolderSource: mockPollFolder }));
jest.mock("../src/core/logger.js", () => ({ logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() } }));
jest.mock("../src/modules/intake/mailboxIntake.js", () => ({
  ...jest.requireActual("../src/modules/intake/mailboxIntake.js"),
  pollMailboxSource: mockPollMailbox,
}));
jest.mock("../src/modules/intake/intakeFiling.js", () => ({
  ...jest.requireActual("../src/modules/intake/intakeFiling.js"),
  loadTarget: mockLoadTarget,
}));

import { config } from "../src/config/env.js";
import { AppError } from "../src/core/AppError.js";
import { newPollResult } from "../src/modules/intake/intakeFiling.js";
import {
  createSource, deleteSource, forgetItem, intakeCapabilities, normalizeConfig, pollNow, pollSource, runIntake, updateSource, updateSourceSchema,
} from "../src/modules/intake/intake.service.js";

type Cfg = { INTAKE_ENABLED: boolean; INTAKE_FOLDER_ROOT: string; INTAKE_MAILBOX_HOSTS: string };
const cfgRef = config as unknown as Cfg;

const TENANT = "examplecorp";
const ADMIN = { userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", role: "SYSTEM_ADMIN", roles: ["SYSTEM_ADMIN"], tenantId: TENANT, permissions: ["operations:manage"] };
const OWNER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const DEPT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const TYPE = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const SRC_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

let root: string;
type Rows = Record<string, unknown[] | ((replacements: Record<string, unknown>) => unknown[])>;
let rows: Rows;
let calls: Array<{ sql: string; replacements: Record<string, unknown> }>;

const sourceRow = (over: Record<string, unknown> = {}) => ({
  id: SRC_ID, tenant_id: TENANT, name: "HR scans", kind: "FOLDER", enabled: true, department_id: DEPT, document_type_id: TYPE, folder_path: null,
  security_classification: "INTERNAL", owner_user_id: OWNER, created_by: ADMIN.userId, config: { folder: "hr-scans" }, last_polled_at: null, last_error: null,
  last_error_at: null, last_filed_notice_at: null, created_at: new Date("2026-12-01T00:00:00Z"), ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "intake-svc-"));
  cfgRef.INTAKE_ENABLED = true;
  cfgRef.INTAKE_FOLDER_ROOT = root;
  cfgRef.INTAKE_MAILBOX_HOSTS = "mail.example.com";
  calls = [];
  rows = {
    "FROM departments WHERE id": [{ id: DEPT, org_unit_id: "ou", is_active: true }],
    "FROM document_types WHERE id": [{ id: TYPE, department_id: null, org_unit_id: null, is_active: true }],
    "WHERE u.id = :ownerId": [{ id: OWNER }],
    "FROM intake_sources WHERE tenant_id = :tenantId AND kind": [],
    "INSERT INTO intake_sources": [{ id: SRC_ID }],
  };
  mockQuery.mockImplementation(async (sql: string, opts: { replacements?: Record<string, unknown> } = {}) => {
    calls.push({ sql, replacements: opts.replacements ?? {} });
    for (const [needle, result] of Object.entries(rows)) {
      if (sql.includes(needle)) return typeof result === "function" ? result(opts.replacements ?? {}) : result;
    }
    if (sql.includes("FROM intake_sources s") && sql.includes("JOIN departments"))
      return [{ ...sourceRow(), dept_code: "HR", dept_name: "Human Resources", type_code: "CONTRACT", type_name: "Contract", owner_name: "Owner Person" }];
    if (sql.includes("FROM intake_sources s WHERE s.id")) return [sourceRow()];
    return [];
  });
  mockAssertScope.mockReturnValue(undefined);
  mockEnsureCanCreate.mockResolvedValue(undefined);
  mockHidden.mockResolvedValue(undefined);
  mockRoles.mockResolvedValue({ roles: ["EMPLOYEE"], permissions: new Set(["document:upload"]) });
  mockLoadTarget.mockResolvedValue({ departmentId: DEPT });
  mockFanOut.mockResolvedValue(undefined);
  mockAudit.mockResolvedValue(undefined);
  mockPollFolder.mockResolvedValue(newPollResult());
  mockPollMailbox.mockResolvedValue(newPollResult());
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const folderInput = (over: Record<string, unknown> = {}) => ({
  name: "HR scans", kind: "FOLDER", departmentId: DEPT, documentTypeId: TYPE, config: { folder: "hr-scans" }, ...over,
});
const mailInput = (over: Record<string, unknown> = {}) => ({
  name: "Invoices", kind: "MAILBOX", departmentId: DEPT, documentTypeId: TYPE,
  config: { host: "Mail.Example.com", user: "intake@example.com", passwordEnv: "INTAKE_MAILBOX_INV" }, ...over,
});
const rejection = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    return err as AppError;
  }
  throw new Error("expected a rejection");
};

describe("normalizeConfig: what the server allows", () => {
  it("accepts a folder name, in its stored form (one separator), and refuses a path that climbs out", () => {
    expect(normalizeConfig(TENANT, "FOLDER", { folder: " scans\\hr " })).toEqual({ folder: "scans/hr" });
    expect(() => normalizeConfig(TENANT, "FOLDER", { folder: "../etc" })).toThrow(/not allowed|inside/);
  });

  it("makes watched folders unavailable when the server has no INTAKE_FOLDER_ROOT", () => {
    cfgRef.INTAKE_FOLDER_ROOT = "";
    expect(() => normalizeConfig(TENANT, "FOLDER", { folder: "hr" })).toThrow(/INTAKE_FOLDER_ROOT/);
  });

  it("accepts a mailbox only on a listed host, with a password variable that starts INTAKE_MAILBOX_", () => {
    expect(normalizeConfig(TENANT, "MAILBOX", mailInput().config)).toMatchObject({ host: "mail.example.com", port: 993, secure: true, mailbox: "INBOX" });
    expect(() => normalizeConfig(TENANT, "MAILBOX", { ...mailInput().config, host: "evil.test" })).toThrow(/not one of the mail servers/);
    expect(() => normalizeConfig(TENANT, "MAILBOX", { ...mailInput().config, passwordEnv: "DATABASE_URL" })).toThrow();
    cfgRef.INTAKE_MAILBOX_HOSTS = "";
    expect(() => normalizeConfig(TENANT, "MAILBOX", mailInput().config)).toThrow(/not available/);
  });

  it("never stores a password: an unknown key is refused", () => {
    expect(() => normalizeConfig(TENANT, "MAILBOX", { ...mailInput().config, password: "x" })).toThrow();
  });
});

describe("intakeCapabilities", () => {
  it("tells the console what the server allows, without exposing a secret", () => {
    expect(intakeCapabilities()).toMatchObject({ enabled: true, folderRootConfigured: true, mailboxHosts: ["mail.example.com"], pollSeconds: config.INTAKE_POLL_SECONDS });
    cfgRef.INTAKE_FOLDER_ROOT = "";
    cfgRef.INTAKE_MAILBOX_HOSTS = " a.test , b.test ,";
    expect(intakeCapabilities()).toMatchObject({ folderRootConfigured: false, mailboxHosts: ["a.test", "b.test"] });
    expect(JSON.stringify(intakeCapabilities())).not.toContain(root);
  });
});

describe("createSource", () => {
  it("saves a folder source, audits it, and creates the folder for people to drop files in", async () => {
    const view = await createSource(ADMIN, folderInput());
    const insert = calls.find((c) => c.sql.includes("INSERT INTO intake_sources"))!;
    expect(insert.replacements).toMatchObject({ tenantId: TENANT, name: "HR scans", kind: "FOLDER", ownerUserId: ADMIN.userId, createdBy: ADMIN.userId, classification: "INTERNAL", enabled: true });
    expect(JSON.parse(String(insert.replacements.config))).toEqual({ folder: "hr-scans" });
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ eventType: "INTAKE_SOURCE_CREATED", userId: ADMIN.userId, actionDetails: expect.objectContaining({ name: "HR scans", kind: "FOLDER" }) }), expect.anything());
    expect(fs.existsSync(path.join(root, TENANT, "hr-scans"))).toBe(true);
    expect(view).toMatchObject({ id: SRC_ID, departmentCode: "HR", serverFolder: path.join(root, TENANT, "hr-scans") });
  });

  it("files as the account the administrator names, who must pass the same checks as an upload", async () => {
    await createSource(ADMIN, folderInput({ ownerUserId: OWNER }));
    expect(calls.find((c) => c.sql.includes("INSERT INTO intake_sources"))!.replacements.ownerUserId).toBe(OWNER);
    expect(mockEnsureCanCreate).toHaveBeenCalledWith(expect.objectContaining({ userId: OWNER, tenantId: TENANT }), DEPT);
    expect(mockAssertScope).toHaveBeenCalled();
    expect(mockHidden).toHaveBeenCalledWith(OWNER, ADMIN.userId);
  });

  it("refuses an owner who is not allowed to file in that department, and saves nothing", async () => {
    mockEnsureCanCreate.mockRejectedValueOnce(new AppError(403, "ERR-DEPT-SCOPE", "You are not a member of this department and cannot upload documents into it"));
    const err = await rejection(createSource(ADMIN, folderInput({ ownerUserId: OWNER })));
    expect(err).toMatchObject({ statusCode: 403, code: "ERR-DEPT-SCOPE" });
    expect(calls.some((c) => c.sql.includes("INSERT INTO intake_sources"))).toBe(false);
  });

  it("refuses a document type that is not in the department's scope, and a hidden or departed owner", async () => {
    mockAssertScope.mockImplementationOnce(() => {
      throw new AppError(422, "ERR-DOCTYPE-SCOPE", "That document type is not available to the department");
    });
    expect(await rejection(createSource(ADMIN, folderInput()))).toMatchObject({ code: "ERR-DOCTYPE-SCOPE" });
    mockHidden.mockRejectedValueOnce(new AppError(404, "ERR-NOT-FOUND", "User not found"));
    expect(await rejection(createSource(ADMIN, folderInput({ ownerUserId: OWNER })))).toMatchObject({ statusCode: 404 });
    rows["WHERE u.id = :ownerId"] = [];
    expect(await rejection(createSource(ADMIN, folderInput({ ownerUserId: OWNER })))).toMatchObject({ code: "ERR-INTAKE-OWNER-INVALID" });
  });

  it("refuses a missing or deactivated department or document type", async () => {
    rows["FROM departments WHERE id"] = [];
    expect(await rejection(createSource(ADMIN, folderInput()))).toMatchObject({ code: "ERR-DEPT-INVALID" });
    rows["FROM departments WHERE id"] = [{ id: DEPT, org_unit_id: "ou", is_active: false }];
    expect(await rejection(createSource(ADMIN, folderInput()))).toMatchObject({ code: "ERR-DEPT-INVALID", message: expect.stringContaining("deactivated") });
    rows["FROM departments WHERE id"] = [{ id: DEPT, org_unit_id: "ou", is_active: true }];
    rows["FROM document_types WHERE id"] = [{ id: TYPE, department_id: null, org_unit_id: null, is_active: false }];
    expect(await rejection(createSource(ADMIN, folderInput()))).toMatchObject({ code: "ERR-DOCTYPE-INVALID" });
  });

  it("checks the folder exists and belongs to the department", async () => {
    rows["FROM folder_nodes"] = [];
    expect(await rejection(createSource(ADMIN, folderInput({ folderPath: "/Nowhere" })))).toMatchObject({ code: "ERR-FOLDER-INVALID" });
    rows["FROM folder_nodes"] = [{ department_id: "another-department" }];
    expect(await rejection(createSource(ADMIN, folderInput({ folderPath: "/Other" })))).toMatchObject({ code: "ERR-FOLDER-DEPARTMENT-MISMATCH" });
    rows["FROM folder_nodes"] = [{ department_id: DEPT }];
    await createSource(ADMIN, folderInput({ folderPath: "/HR" }));
    expect(calls.find((c) => c.sql.includes("INSERT INTO intake_sources"))!.replacements.folderPath).toBe("/HR");
  });

  it("will not let two sources watch the same folder, or the same mailbox", async () => {
    rows["FROM intake_sources WHERE tenant_id = :tenantId AND kind"] = [{ id: "other", name: "Old scans", config: { folder: "HR-Scans" } }];
    expect(await rejection(createSource(ADMIN, folderInput()))).toMatchObject({ statusCode: 409, code: "ERR-INTAKE-ALREADY-WATCHED", message: expect.stringContaining("Old scans") });
    rows["FROM intake_sources WHERE tenant_id = :tenantId AND kind"] = [{ id: "other", name: "Old mail", config: { host: "mail.example.com", user: "INTAKE@example.com", mailbox: "inbox" } }];
    expect(await rejection(createSource(ADMIN, mailInput()))).toMatchObject({ code: "ERR-INTAKE-ALREADY-WATCHED" });
    rows["FROM intake_sources WHERE tenant_id = :tenantId AND kind"] = [{ id: "other", name: "Other box", config: { host: "mail.example.com", user: "intake@example.com", mailbox: "Archive" } }];
    await expect(createSource(ADMIN, mailInput())).resolves.toBeDefined(); // a different mailbox on the same account is fine
  });

  it("answers 409 for a name already taken", async () => {
    rows["INSERT INTO intake_sources"] = () => {
      throw Object.assign(new Error("duplicate key"), { name: "SequelizeUniqueConstraintError" });
    };
    expect(await rejection(createSource(ADMIN, folderInput()))).toMatchObject({ statusCode: 409, code: "ERR-INTAKE-NAME-TAKEN" });
  });

  it("rejects bad input before touching the database: unknown keys, a long name, a bad id, a kind the server cannot do", async () => {
    for (const bad of [{ ...folderInput(), password: "x" }, folderInput({ name: "n".repeat(121) }), folderInput({ departmentId: "not-a-uuid" }), folderInput({ name: "  " }), folderInput({ kind: "FTP" })]) {
      await expect(createSource(ADMIN, bad)).rejects.toBeDefined();
    }
    cfgRef.INTAKE_FOLDER_ROOT = "";
    expect(await rejection(createSource(ADMIN, folderInput()))).toMatchObject({ statusCode: 422, code: "ERR-INTAKE-FOLDER-ROOT-UNSET" });
    expect(calls.some((c) => c.sql.includes("INSERT"))).toBe(false);
  });
});

describe("updateSource", () => {
  const update = (patch: Record<string, unknown>) => updateSource(ADMIN, SRC_ID, patch);
  const updateCall = () => calls.find((c) => c.sql.includes("UPDATE intake_sources SET name"))!;

  it("cannot change what kind of source it is", () => {
    expect(updateSourceSchema.safeParse({ kind: "MAILBOX" }).success).toBe(false);
  });

  it("switches a source off without re-checking where it files", async () => {
    await update({ enabled: false });
    expect(updateCall().replacements).toMatchObject({ enabled: false, clearError: false });
    expect(mockEnsureCanCreate).not.toHaveBeenCalled();
  });

  it("re-checks the owner's access when a source is switched on, so a stale source cannot be enabled by accident", async () => {
    await update({ enabled: true });
    expect(mockEnsureCanCreate).toHaveBeenCalledTimes(1);
    expect(updateCall().replacements.clearError).toBe(true);
  });

  it("re-checks when the department, type, folder or owner changes, and keeps the rest", async () => {
    await update({ departmentId: DEPT });
    expect(mockEnsureCanCreate).toHaveBeenCalledTimes(1);
    expect(updateCall().replacements).toMatchObject({ name: "HR scans", documentTypeId: TYPE, ownerUserId: OWNER });
    mockEnsureCanCreate.mockRejectedValueOnce(new AppError(403, "ERR-DEPT-SCOPE", "no"));
    expect(await rejection(update({ ownerUserId: OWNER }))).toMatchObject({ code: "ERR-DEPT-SCOPE" });
  });

  it("re-validates new settings under the same server rules and refuses to duplicate another source", async () => {
    expect(await rejection(update({ config: { folder: "../x" } }))).toMatchObject({ statusCode: 422 });
    rows["FROM intake_sources WHERE tenant_id = :tenantId AND kind"] = [{ id: "other", name: "Other", config: { folder: "taken" } }];
    expect(await rejection(update({ config: { folder: "taken" } }))).toMatchObject({ code: "ERR-INTAKE-ALREADY-WATCHED" });
  });

  it("audits which fields changed", async () => {
    await update({ name: "HR scans (new)", securityClassification: "CONFIDENTIAL" });
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ eventType: "INTAKE_SOURCE_UPDATED", actionDetails: expect.objectContaining({ changed: ["name", "securityClassification"] }) }), expect.anything());
  });
});

describe("deleteSource and forgetItem", () => {
  it("removes the source and its ledger, audited; the documents it filed are not touched", async () => {
    await deleteSource(ADMIN, SRC_ID);
    expect(calls.find((c) => c.sql.startsWith("DELETE FROM intake_sources"))).toBeDefined();
    expect(calls.some((c) => /DELETE FROM documents|UPDATE documents/i.test(c.sql))).toBe(false);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ eventType: "INTAKE_SOURCE_DELETED" }), expect.anything());
  });

  it("says 404 for a source that is not in this organisation", async () => {
    mockQuery.mockImplementation(async () => []);
    expect(await rejection(deleteSource(ADMIN, SRC_ID))).toMatchObject({ statusCode: 404, code: "ERR-INTAKE-NOT-FOUND" });
  });

  it("lets only a rejected or failed item be made ready to try again, never a filed one", async () => {
    rows["DELETE FROM intake_items"] = [{ id: "item" }];
    await expect(forgetItem(ADMIN, SRC_ID, "item")).resolves.toBeUndefined();
    const sql = calls.find((c) => c.sql.startsWith("DELETE FROM intake_items"))!.sql;
    expect(sql).toContain("status IN ('REJECTED', 'FAILED')");
    rows["DELETE FROM intake_items"] = [];
    expect(await rejection(forgetItem(ADMIN, SRC_ID, "item"))).toMatchObject({ statusCode: 409, code: "ERR-INTAKE-ITEM-STATE" });
  });
});

describe("pollSource: bookkeeping and notices", () => {
  const NOW = new Date("2026-12-08T09:00:00Z");
  const row = (over: Record<string, unknown> = {}) => sourceRow(over) as unknown as Parameters<typeof pollSource>[0];
  const notices = (type: string) => mockFanOut.mock.calls.map((c) => c[0]).filter((n) => n.type === type);
  const statusUpdate = () => calls.find((c) => c.sql.includes("UPDATE intake_sources SET last_polled_at"))!;
  beforeEach(() => {
    rows["WHERE u.id IN (:ids)"] = [{ id: OWNER }, { id: ADMIN.userId }];
    rows["status = 'FILED' AND updated_at"] = [{ n: "3" }];
  });
  const poll = (result: ReturnType<typeof newPollResult>, over: Record<string, unknown> = {}) => {
    mockPollFolder.mockResolvedValue(result);
    return pollSource(row(over), { now: NOW });
  };

  it("records when it last looked and clears an earlier error after a clean poll", async () => {
    await poll(newPollResult(), { last_error: "old problem" });
    expect(statusUpdate().replacements).toMatchObject({ error: null, now: NOW, id: SRC_ID });
    expect(mockFanOut).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it("audits what was filed, and tells the owner and whoever set the source up, once", async () => {
    const r = newPollResult();
    r.filed = 3; r.seen = 3; r.filedDocumentIds = ["d1", "d2", "d3"];
    await poll(r);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ eventType: "INTAKE_ITEM_FILED", tenantId: TENANT, actionDetails: expect.objectContaining({ filed: 3, source: "HR scans" }) }));
    const [n] = notices("INTAKE_FILED");
    expect(n).toMatchObject({ tenantId: TENANT, recipientIds: [OWNER, ADMIN.userId], payload: { sourceName: "HR scans", count: 3 } });
  });

  it("sends at most one 'filed' notice an hour per source, counting everything since the last", async () => {
    const r = newPollResult();
    r.filed = 1;
    await poll(r, { last_filed_notice_at: new Date(NOW.getTime() - 20 * 60_000) });
    expect(notices("INTAKE_FILED")).toHaveLength(0);
    await poll(r, { last_filed_notice_at: new Date(NOW.getTime() - 61 * 60_000) });
    expect(notices("INTAKE_FILED")).toHaveLength(1);
    expect(calls.some((c) => c.sql.includes("SET last_filed_notice_at"))).toBe(true);
  });

  it("tells people about each item that could not be filed, with the reason", async () => {
    const r = newPollResult();
    r.rejected = 2; r.rejectedItems = [{ name: "virus.pdf", reason: "File contains a security threat" }, { name: "x.exe", reason: ".exe files are not accepted" }];
    await poll(r);
    expect(notices("INTAKE_FAILED").map((n) => n.payload)).toEqual([
      { sourceId: SRC_ID, sourceName: "HR scans", name: "virus.pdf", reason: "File contains a security threat" },
      { sourceId: SRC_ID, sourceName: "HR scans", name: "x.exe", reason: ".exe files are not accepted" },
    ]);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ eventType: "INTAKE_ITEM_REJECTED" }));
  });

  it("leaves both on the audit trail when one poll filed some items and rejected others, each with only its own details", async () => {
    const r = newPollResult();
    r.filed = 2; r.rejected = 1; r.filedDocumentIds = ["d1", "d2"];
    r.rejectedItems = [{ name: "half.pdf", reason: "The PDF is incomplete or damaged" }];
    await poll(r);
    const events = mockAudit.mock.calls.map((c) => c[0]);
    expect(events.map((e) => e.eventType)).toEqual(["INTAKE_ITEM_FILED", "INTAKE_ITEM_REJECTED"]);
    expect(events[0].actionDetails).toMatchObject({ filed: 2, documentIds: ["d1", "d2"] });
    expect(events[0].actionDetails).not.toHaveProperty("rejectedItems");
    expect(events[1].actionDetails).toMatchObject({ rejected: 1, rejectedItems: [{ name: "half.pdf", reason: "The PDF is incomplete or damaged" }] });
  });

  it("says a stuck source is stuck when the problem appears or changes, not on every poll it lasts", async () => {
    const r = newPollResult();
    r.stopped = "Virus scanning is unavailable right now";
    await poll(r, { last_error: null });
    expect(notices("INTAKE_FAILED")).toHaveLength(1);
    expect(notices("INTAKE_FAILED")[0].payload).toMatchObject({ name: "Incoming items", reason: "Virus scanning is unavailable right now" });
    expect(statusUpdate().replacements.error).toBe("Virus scanning is unavailable right now");
    mockFanOut.mockClear();
    await poll(r, { last_error: "Virus scanning is unavailable right now" });
    expect(notices("INTAKE_FAILED")).toHaveLength(0); // same problem, already said
    await poll(r, { last_error: "Some other problem" });
    expect(notices("INTAKE_FAILED")).toHaveLength(1); // a different problem
  });

  it("does not notify somebody who is no longer an active member, and notifies nobody when nobody is left", async () => {
    rows["WHERE u.id IN (:ids)"] = [{ id: ADMIN.userId }];
    const r = newPollResult();
    r.filed = 1;
    await poll(r);
    expect(notices("INTAKE_FILED")[0].recipientIds).toEqual([ADMIN.userId]);
    mockFanOut.mockClear();
    rows["WHERE u.id IN (:ids)"] = [];
    await poll(r);
    expect(mockFanOut).not.toHaveBeenCalled();
  });

  it("never throws: a poller crash, or a lost owner, becomes the source's last error", async () => {
    mockPollFolder.mockRejectedValueOnce(new Error("EACCES: permission denied, scandir"));
    const crashed = await pollSource(row(), { now: NOW });
    expect(crashed.stopped).toContain("EACCES");
    expect(statusUpdate().replacements.error).toContain("EACCES");
    mockLoadTarget.mockRejectedValueOnce(new Error("The account this source files as is no longer an active member of the organisation"));
    const lost = await pollSource(row(), { now: NOW });
    expect(lost.stopped).toContain("no longer an active member");
    expect(mockPollFolder).toHaveBeenCalledTimes(1); // nothing was read once the owner was found missing
  });

  it("stops a mailbox source cleanly when the server has no value for its password variable", async () => {
    const result = await pollSource(row({ kind: "MAILBOX", config: { host: "mail.example.com", user: "u", passwordEnv: "INTAKE_MAILBOX_NOT_SET_ANYWHERE" } }), { now: NOW });
    expect(result.stopped).toBe("The server has no value for INTAKE_MAILBOX_NOT_SET_ANYWHERE");
    expect(mockPollMailbox).not.toHaveBeenCalled();
  });

  it("hands a mailbox the password from the environment variable it names, and nothing else", async () => {
    process.env.INTAKE_MAILBOX_UNIT_TEST = "the-password";
    try {
      await pollSource(row({ kind: "MAILBOX", config: { host: "mail.example.com", user: "u@example.com", passwordEnv: "INTAKE_MAILBOX_UNIT_TEST" } }), { now: NOW });
    } finally {
      delete process.env.INTAKE_MAILBOX_UNIT_TEST;
    }
    const [, , mailCfg, password] = mockPollMailbox.mock.calls[0];
    expect(password).toBe("the-password");
    expect(mailCfg).toMatchObject({ host: "mail.example.com", port: 993, secure: true });
  });
});

describe("runIntake and pollNow", () => {
  it("polls every enabled source and adds the results up; a source that fails does not stop the others", async () => {
    rows["s.enabled = TRUE"] = [sourceRow({ id: "s1", name: "A" }), sourceRow({ id: "s2", name: "B", config: { folder: "b" } })];
    const ok = newPollResult();
    ok.filed = 2; ok.rejected = 1;
    mockPollFolder.mockResolvedValueOnce(ok).mockRejectedValueOnce(new Error("share unavailable"));
    const out = await runIntake(TENANT, { now: new Date("2026-12-08T09:00:00Z") });
    expect(out).toEqual({ sources: 2, filed: 2, duplicates: 0, rejected: 1, stopped: 1 });
  });

  it("does nothing at all when intake is switched off", async () => {
    cfgRef.INTAKE_ENABLED = false;
    expect(await runIntake(TENANT)).toEqual({ sources: 0, filed: 0, duplicates: 0, rejected: 0, stopped: 0 });
    expect(mockQuery).not.toHaveBeenCalled();
    expect(await rejection(pollNow(ADMIN, SRC_ID))).toMatchObject({ statusCode: 409, code: "ERR-INTAKE-DISABLED" });
  });

  it("'poll now' runs one source of this organisation and answers 404 for another's", async () => {
    const ok = newPollResult();
    ok.filed = 1;
    mockPollFolder.mockResolvedValue(ok);
    expect((await pollNow(ADMIN, SRC_ID, { now: new Date("2026-12-08T09:00:00Z") })).filed).toBe(1);
    mockQuery.mockImplementation(async () => []);
    expect(await rejection(pollNow(ADMIN, SRC_ID))).toMatchObject({ code: "ERR-INTAKE-NOT-FOUND" });
  });
});
