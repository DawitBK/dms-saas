// Cases (matters): the rules in modules/cases/cases.service.ts, against a mocked database layer (same pattern as retentionEngine.test.ts).
// The live proof against the real dev database and the real screens is test-scripts/verify-cases.ts.

const mockQuery = jest.fn();
const mockApplyRetention = jest.fn();
const mockWriteAuditLog = jest.fn();
const mockFilterAcl = jest.fn();

jest.mock("../src/infrastructure/database/index.js", () => ({ sequelize: { query: mockQuery } }));
jest.mock("../src/modules/retention/retentionEngine.js", () => ({ applyRetention: mockApplyRetention }));
jest.mock("../src/modules/audit/audit.service.js", () => ({ writeAuditLog: mockWriteAuditLog }));
jest.mock("../src/modules/documents/documents.service.js", () => ({ filterDocsByDetailAcl: mockFilterAcl }));
jest.mock("../src/shared/transaction.js", () => ({
  runInTransaction: (fn: (t: unknown) => Promise<unknown>) => fn({ fake: "transaction" }),
}));

import { AppError } from "../src/core/AppError.js";
import {
  CASE_LIMITS,
  addDocumentsToCase,
  closeCase,
  createCase,
  createCaseSchema,
  formatCaseReference,
  getCase,
  removeDocumentFromCase,
  reopenCase,
  updateCaseSchema,
} from "../src/modules/cases/cases.service.js";

const TENANT = "examplecorp";
const user = { userId: "11111111-1111-4111-8111-111111111111", role: "RECORDS_OFFICER", tenantId: TENANT, permissions: [] };
const CASE_ID = "22222222-2222-4222-8222-222222222222";
const DOC_A = "33333333-3333-4333-8333-333333333333";
const DOC_B = "44444444-4444-4444-8444-444444444444";
const OTHER_CASE = "55555555-5555-4555-8555-555555555555";

function caseRow(overrides: Record<string, unknown> = {}) {
  return {
    id: CASE_ID,
    reference: "CASE-2026-0001",
    title: "Land dispute",
    description: null,
    department_id: null,
    department_name: null,
    status: "OPEN",
    opened_by: user.userId,
    opened_by_name: "Records Officer",
    opened_at: new Date("2026-12-01T08:00:00.000Z"),
    closed_by: null,
    closed_by_name: null,
    closed_at: null,
    closure_note: null,
    document_count: "2",
    ...overrides,
  };
}

/** Answers each query by what it is about; `state` is what the test wants the database to hold. */
function database(state: {
  caseRow?: ReturnType<typeof caseRow>;
  docs?: Array<{ id: string; title: string; case_id: string | null; deleted_at: Date | null }>;
  caseDocIds?: string[];
  authorisedDisposals?: number;
  clocksStarted?: number;
  insertedId?: string;
  insertFailsOnce?: boolean;
}) {
  let insertAttempts = 0;
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes("INSERT INTO cases")) {
      insertAttempts++;
      if (state.insertFailsOnce && insertAttempts === 1) {
        const e = new Error("duplicate") as Error & { name: string };
        e.name = "SequelizeUniqueConstraintError";
        throw e;
      }
      return [{ id: state.insertedId ?? CASE_ID }];
    }
    if (sql.includes("COUNT(*) AS n FROM cases WHERE tenant_id")) return [{ n: "0" }];
    if (sql.includes("FROM departments")) return [{ id: "dep" }];
    if (sql.includes("FOR UPDATE")) return [{ id: CASE_ID }];
    if (sql.includes("FROM cases c") && sql.includes("LEFT JOIN departments")) return state.caseRow ? [state.caseRow] : [];
    if (sql.includes("FROM retention_applications")) return [{ n: String(state.authorisedDisposals ?? 0) }];
    if (sql.includes("disposal_eligible_date IS NOT NULL")) return [{ n: String(state.clocksStarted ?? 0) }];
    if (sql.includes("SELECT id FROM documents WHERE case_id")) return (state.caseDocIds ?? []).map((id) => ({ id }));
    if (sql.includes("SELECT id, title, case_id, deleted_at")) return state.docs ?? [];
    if (sql.includes("RETURNING id") && sql.includes("SET case_id = NULL")) return state.caseDocIds?.length ? [{ id: DOC_A }] : [];
    if (sql.includes("SELECT d.id, d.title, d.document_name")) {
      return [{ id: DOC_A, title: "Plan", document_name: "plan.pdf", status: "ACTIVE", retention_class: "RET-1", disposal_eligible_date: null }];
    }
    return [];
  });
}

const updatesTo = (needle: string) => mockQuery.mock.calls.filter(([sql]) => String(sql).includes(needle));

beforeEach(() => {
  jest.clearAllMocks();
  mockFilterAcl.mockImplementation(async (_u: unknown, docs: unknown[]) => docs);
  mockApplyRetention.mockResolvedValue(undefined);
  mockWriteAuditLog.mockResolvedValue(undefined);
});

describe("input rules", () => {
  it("requires a title and bounds every text to its column width", () => {
    expect(createCaseSchema.safeParse({}).success).toBe(false);
    expect(createCaseSchema.safeParse({ title: "   " }).success).toBe(false);
    expect(createCaseSchema.safeParse({ title: "x".repeat(CASE_LIMITS.title) }).success).toBe(true);
    expect(createCaseSchema.safeParse({ title: "x".repeat(CASE_LIMITS.title + 1) }).success).toBe(false);
    expect(createCaseSchema.safeParse({ title: "t", description: "d".repeat(CASE_LIMITS.description + 1) }).success).toBe(false);
    expect(createCaseSchema.safeParse({ title: "t", reference: "r".repeat(CASE_LIMITS.reference + 1) }).success).toBe(false);
  });
  it("accepts an ordinary reference and refuses one with odd characters", () => {
    expect(createCaseSchema.safeParse({ title: "t", reference: "LEG/2026-07" }).success).toBe(true);
    expect(createCaseSchema.safeParse({ title: "t", reference: "bad;drop" }).success).toBe(false);
    expect(createCaseSchema.safeParse({ title: "t", reference: "-leading" }).success).toBe(false);
  });
  it("an edit must change something", () => {
    expect(updateCaseSchema.safeParse({}).success).toBe(false);
    expect(updateCaseSchema.safeParse({ title: "New" }).success).toBe(true);
  });
  it("numbers generated references CASE-<year>-<4 digits>", () => {
    expect(formatCaseReference("2026", 7)).toBe("CASE-2026-0007");
    expect(formatCaseReference("2026", 12345)).toBe("CASE-2026-12345");
  });
});

describe("createCase", () => {
  it("opens a case, numbers it itself, and audits it", async () => {
    database({ caseRow: caseRow() });
    const out = await createCase(user, { title: "Land dispute" });
    expect(out.reference).toBe("CASE-2026-0001");
    const insert = updatesTo("INSERT INTO cases")[0];
    expect(insert[1].replacements).toMatchObject({ tenantId: TENANT, title: "Land dispute", userId: user.userId });
    expect(insert[1].replacements.reference).toMatch(/^CASE-\d{4}-0001$/);
    expect(mockWriteAuditLog).toHaveBeenCalledWith(expect.objectContaining({ eventType: "CASE_OPENED", tenantId: TENANT }), expect.anything());
  });

  it("takes the next free number when a generated reference collides", async () => {
    database({ caseRow: caseRow(), insertFailsOnce: true });
    await createCase(user, { title: "x" });
    const refs = updatesTo("INSERT INTO cases").map(([, o]) => o.replacements.reference as string);
    expect(refs).toHaveLength(2);
    expect(refs[1]).toMatch(/-0002$/);
  });

  it("refuses, naming the reference, when a reference the caller chose is already used", async () => {
    database({ caseRow: caseRow(), insertFailsOnce: true });
    await expect(createCase(user, { title: "x", reference: "LEG-1" })).rejects.toMatchObject({ statusCode: 409, code: "ERR-CASE-REFERENCE-TAKEN" });
    expect(mockWriteAuditLog).not.toHaveBeenCalled();
  });

  it("refuses a department that is not in this organisation", async () => {
    mockQuery.mockResolvedValue([]);
    await expect(createCase(user, { title: "x", departmentId: OTHER_CASE })).rejects.toMatchObject({ code: "ERR-CASE-DEPARTMENT" });
  });
});

describe("adding documents", () => {
  const open = () => caseRow();

  it("links documents the caller can read and audits each", async () => {
    database({ caseRow: open(), docs: [{ id: DOC_A, title: "Plan", case_id: null, deleted_at: null }] });
    await addDocumentsToCase(user, CASE_ID, { documentIds: [DOC_A, DOC_A] });
    const update = updatesTo("UPDATE documents SET case_id = :caseId")[0];
    expect(update[1].replacements.ids).toEqual([DOC_A]); // de-duplicated
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "CASE_DOCUMENT_ADDED", documentId: DOC_A }),
      expect.anything(),
    );
  });

  it("refuses a document that is already in another case, and links none of the batch", async () => {
    database({
      caseRow: open(),
      docs: [
        { id: DOC_A, title: "Plan", case_id: null, deleted_at: null },
        { id: DOC_B, title: "Contract", case_id: OTHER_CASE, deleted_at: null },
      ],
    });
    await expect(addDocumentsToCase(user, CASE_ID, { documentIds: [DOC_A, DOC_B] })).rejects.toMatchObject({
      statusCode: 409,
      code: "ERR-CASE-DOCUMENT-IN-OTHER-CASE",
    });
    expect(updatesTo("UPDATE documents SET case_id = :caseId")).toHaveLength(0);
  });

  it("answers 404 for a document the caller may not open, the same as one that does not exist", async () => {
    database({ caseRow: open(), docs: [{ id: DOC_A, title: "Secret", case_id: null, deleted_at: null }] });
    mockFilterAcl.mockResolvedValue([]); // ACL refuses it
    const hidden = (await addDocumentsToCase(user, CASE_ID, { documentIds: [DOC_A] }).catch((e) => e)) as AppError;
    database({ caseRow: open(), docs: [] });
    const absent = (await addDocumentsToCase(user, CASE_ID, { documentIds: [DOC_A] }).catch((e) => e)) as AppError;
    expect(hidden).toMatchObject({ statusCode: 404, code: "ERR-CASE-DOCUMENT-NOT-FOUND" });
    expect(absent).toMatchObject({ statusCode: 404, code: "ERR-CASE-DOCUMENT-NOT-FOUND" });
    expect(hidden.message).toBe(absent.message);
  });

  it("never adds a deleted document", async () => {
    database({ caseRow: open(), docs: [{ id: DOC_A, title: "Gone", case_id: null, deleted_at: new Date() }] });
    await expect(addDocumentsToCase(user, CASE_ID, { documentIds: [DOC_A] })).rejects.toMatchObject({ code: "ERR-CASE-DOCUMENT-NOT-FOUND" });
  });

  it("does not add to a closed case", async () => {
    database({ caseRow: caseRow({ status: "CLOSED", closed_at: new Date() }), docs: [{ id: DOC_A, title: "Plan", case_id: null, deleted_at: null }] });
    await expect(addDocumentsToCase(user, CASE_ID, { documentIds: [DOC_A] })).rejects.toMatchObject({ statusCode: 409, code: "ERR-CASE-CLOSED" });
    expect(updatesTo("UPDATE documents SET case_id = :caseId")).toHaveLength(0);
  });

  it("does not remove from a closed case, and says it is not in the case when it is not", async () => {
    database({ caseRow: caseRow({ status: "CLOSED", closed_at: new Date() }) });
    await expect(removeDocumentFromCase(user, CASE_ID, DOC_A)).rejects.toMatchObject({ code: "ERR-CASE-CLOSED" });
    database({ caseRow: caseRow(), caseDocIds: [] });
    await expect(removeDocumentFromCase(user, CASE_ID, DOC_A)).rejects.toMatchObject({ statusCode: 404, code: "ERR-CASE-DOCUMENT-NOT-FOUND" });
  });
});

describe("closing", () => {
  it("closes once, starts the clock of every document of the case through the retention engine, and audits the count", async () => {
    database({ caseRow: caseRow(), caseDocIds: [DOC_A, DOC_B], clocksStarted: 2 });
    const out = await closeCase(user, CASE_ID, { closureNote: "Judgement delivered" });
    const close = updatesTo("SET status = 'CLOSED'")[0];
    expect(close[1].replacements).toMatchObject({ id: CASE_ID, tenantId: TENANT, userId: user.userId, note: "Judgement delivered" });
    expect(mockApplyRetention.mock.calls.map((c) => c[0])).toEqual([DOC_A, DOC_B]);
    expect(out.retentionClocksStarted).toBe(2);
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "CASE_CLOSED",
        previousState: "OPEN",
        newState: "CLOSED",
        actionDetails: expect.objectContaining({ retentionClocksStarted: 2 }),
      }),
      expect.anything(),
    );
  });

  it("refuses to close a case that is already closed, and runs no retention", async () => {
    database({ caseRow: caseRow({ status: "CLOSED", closed_at: new Date() }) });
    await expect(closeCase(user, CASE_ID, {})).rejects.toMatchObject({ statusCode: 409, code: "ERR-CASE-CLOSED" });
    expect(mockApplyRetention).not.toHaveBeenCalled();
  });

  it("a case with no documents still closes", async () => {
    database({ caseRow: caseRow({ document_count: "0" }), caseDocIds: [] });
    await expect(closeCase(user, CASE_ID, {})).resolves.toMatchObject({ retentionClocksStarted: 0 });
    expect(mockApplyRetention).not.toHaveBeenCalled();
  });

  it("answers 404 for a case that is not in this tenant", async () => {
    database({});
    await expect(closeCase(user, CASE_ID, {})).rejects.toMatchObject({ statusCode: 404, code: "ERR-CASE-NOT-FOUND" });
  });
});

describe("reopening", () => {
  it("reopens and clears the clocks again", async () => {
    database({ caseRow: caseRow({ status: "CLOSED", closed_at: new Date("2026-12-05T00:00:00.000Z") }), caseDocIds: [DOC_A, DOC_B] });
    await reopenCase(user, CASE_ID);
    expect(updatesTo("SET status = 'OPEN'")).toHaveLength(1);
    expect(mockApplyRetention.mock.calls.map((c) => c[0])).toEqual([DOC_A, DOC_B]);
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "CASE_REOPENED", previousState: "CLOSED", newState: "OPEN" }),
      expect.anything(),
    );
  });

  it("is refused once disposal was authorised for any document of the case", async () => {
    database({ caseRow: caseRow({ status: "CLOSED", closed_at: new Date() }), caseDocIds: [DOC_A], authorisedDisposals: 1 });
    await expect(reopenCase(user, CASE_ID)).rejects.toMatchObject({ statusCode: 409, code: "ERR-CASE-DISPOSAL-AUTHORISED" });
    expect(updatesTo("SET status = 'OPEN'")).toHaveLength(0);
    expect(mockApplyRetention).not.toHaveBeenCalled();
  });

  it("refuses to reopen a case that is open", async () => {
    database({ caseRow: caseRow() });
    await expect(reopenCase(user, CASE_ID)).rejects.toMatchObject({ statusCode: 409, code: "ERR-CASE-OPEN" });
  });
});

describe("reading", () => {
  it("lists only the documents the caller may open, and scopes every query to the tenant", async () => {
    database({ caseRow: caseRow() });
    mockFilterAcl.mockImplementation(async () => []);
    const out = await getCase(user, CASE_ID);
    expect(out.documents).toEqual([]);
    expect(out.documentCount).toBe(2); // counted, not listed
    for (const [sql, opts] of mockQuery.mock.calls) {
      if (String(sql).includes("FROM cases c") || String(sql).includes("FROM documents d")) {
        expect(opts.replacements.tenantId).toBe(TENANT);
      }
    }
  });
});
