// Intake filing core: one arrived file becomes one document, exactly once, and a file that cannot be filed is rejected only when the file is at
// fault. The database, createDocument and the tenant context are mocked; the live proof against the dev database is test-scripts/verify-intake.ts.

const mockQuery = jest.fn();
const mockCreateDocument = jest.fn();
const mockRoles = jest.fn();
let contextSeq = 0;
let currentContext = 0;

jest.mock("../src/infrastructure/database/index.js", () => ({ sequelize: { query: mockQuery } }));
jest.mock("../src/modules/documents/documents.service.js", () => ({ createDocument: mockCreateDocument }));
jest.mock("../src/core/logger.js", () => ({ logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() } }));
jest.mock("../src/modules/approvals/delegation.service.js", () => ({ rolesAndPermissions: mockRoles }));
jest.mock("../src/shared/workerTenantContext.js", () => ({
  // Each call is its own transaction in the real thing; the number lets a test see which writes shared one.
  withWorkerTenantContext: async (_tenant: string, fn: () => Promise<unknown>) => {
    const previous = currentContext;
    currentContext = ++contextSeq;
    try {
      return await fn();
    } finally {
      currentContext = previous;
    }
  },
}));

import { config } from "../src/config/env.js";
import { AppError } from "../src/core/AppError.js";
import {
  fileIntakeFile, isFileProblem, loadTarget, newPollResult, PDF_INCOMPLETE_REASON, pdfIsIncomplete, rejectIntakeFile, sha256Hex, tally,
  type IntakeFile, type IntakeSource, type IntakeTarget,
} from "../src/modules/intake/intakeFiling.js";

const TENANT = "examplecorp";
const source = (over: Partial<IntakeSource> = {}): IntakeSource => ({
  id: "11111111-1111-4111-8111-111111111111", tenantId: TENANT, name: "HR scans", kind: "FOLDER", enabled: true,
  departmentId: "22222222-2222-4222-8222-222222222222", documentTypeId: "33333333-3333-4333-8333-333333333333",
  folderPath: "/HR/Scans", securityClassification: "CONFIDENTIAL", ownerUserId: "44444444-4444-4444-8444-444444444444",
  createdBy: "55555555-5555-4555-8555-555555555555", config: { folder: "hr-scans" }, ...over,
});
const target: IntakeTarget = {
  departmentId: "22222222-2222-4222-8222-222222222222", departmentCode: "HR", documentTypeCode: "CONTRACT", retentionClass: "RET-HR-10Y",
  owner: { userId: "44444444-4444-4444-8444-444444444444", role: "EMPLOYEE", roles: ["EMPLOYEE"], tenantId: TENANT, permissions: ["document:upload"] },
};
const file = (over: Partial<IntakeFile> = {}): IntakeFile => ({
  originKey: "sha256:abc", name: "Employment_Contract_2026.pdf", buffer: Buffer.from("%PDF-1.4 hello\n%%EOF\n"), mimeType: "application/pdf", ...over,
});

type Ledger = {
  claim: Array<{ attempts: number }>;
  existing: Array<{ status: string; name: string; document_id: string | null }>;
  writes: Array<{ sql: string; replacements: Record<string, unknown>; context: number }>;
};
let ledger: Ledger;

beforeEach(() => {
  jest.clearAllMocks();
  contextSeq = 0;
  currentContext = 0;
  ledger = { claim: [{ attempts: 1 }], existing: [], writes: [] };
  mockQuery.mockImplementation(async (sql: string, opts: { replacements?: Record<string, unknown> } = {}) => {
    if (sql.includes("INSERT INTO intake_items") && sql.includes("RETURNING attempts")) return ledger.claim;
    if (sql.includes("SELECT status, name, document_id")) return ledger.existing;
    ledger.writes.push({ sql, replacements: opts.replacements ?? {}, context: currentContext });
    return [];
  });
  mockCreateDocument.mockResolvedValue({ id: "doc-1" });
  mockRoles.mockResolvedValue({ roles: ["EMPLOYEE"], permissions: new Set(["document:upload"]) });
});

const lastLedgerWrite = () => ledger.writes.filter((w) => w.sql.includes("UPDATE intake_items")).at(-1);

describe("isFileProblem", () => {
  const e = (status: number, code: string, message = "x") => new AppError(status, code, message);
  it("treats a wrong, damaged, locked, oversized or infected file as the file's own problem", () => {
    for (const err of [
      e(422, "ERR-AV-THREAT-DETECTED", "File contains a security threat"),
      e(415, "MIME_NOT_ALLOWED", "File type 'application/x-msdownload' is not permitted"),
      e(422, "ERR-FORMAT-INVALID"), e(422, "ERR-FORMAT-UNSUPPORTED"), e(422, "ERR-FILE-ENCRYPTED"), e(422, "ERR-MIME-MISMATCH"),
      e(413, "ERR-FILESIZE-EXCEEDED"), e(422, "ERR-FILENAME-TOO-LONG"), e(422, "ERR-FILE-MISSING"),
      e(422, "ERR-PDF-BAD", "The PDF is corrupt"),
    ])
      expect(isFileProblem(err)).toBe(true);
  });

  it("treats the scanner being down and a full quota as the server's problem, however the message is worded", () => {
    expect(isFileProblem(e(503, "ERR-AV-UNAVAILABLE", "Virus scanning is unavailable right now"))).toBe(false);
    expect(isFileProblem(e(413, "STORAGE_QUOTA_EXCEEDED", "Storage quota exceeded: content of the format would not fit, empty space needed"))).toBe(false);
    expect(isFileProblem(e(422, "STORAGE_QUOTA_EXCEEDED", "virus content format"))).toBe(false);
  });

  it("treats permission, scope, conflict and unexpected errors as not the file's problem", () => {
    expect(isFileProblem(e(403, "ERR-DEPT-SCOPE", "You are not a member of this department"))).toBe(false);
    expect(isFileProblem(e(403, "ERR-PERMISSION-DENIED", "Role cannot create documents content format"))).toBe(false);
    expect(isFileProblem(e(409, "ERR-CONFLICT", "content"))).toBe(false);
    expect(isFileProblem(e(422, "ERR-DEPT-INVALID", "Selected department was not found"))).toBe(false);
    expect(isFileProblem(new Error("connect ECONNREFUSED"))).toBe(false);
    expect(isFileProblem("a string")).toBe(false);
  });
});

describe("fileIntakeFile: filing", () => {
  it("files through createDocument as the source's owner, with the source's department, type, folder and classification", async () => {
    const out = await fileIntakeFile(source(), target, file(), "BY_CONTENT");
    expect(out).toEqual({ status: "FILED", documentId: "doc-1" });
    expect(mockCreateDocument).toHaveBeenCalledTimes(1);
    const [input, upload, user] = mockCreateDocument.mock.calls[0];
    expect(input).toMatchObject({
      title: "Employment Contract 2026", departmentId: target.departmentId, documentTypeCode: "CONTRACT", organisationUnit: "HR",
      securityClassification: "CONFIDENTIAL", retentionClass: "RET-HR-10Y", source: "SCANNER", folderPath: "/HR/Scans",
      originatingSystem: "Intake: HR scans",
    });
    expect(upload).toMatchObject({ originalname: "Employment_Contract_2026.pdf", mimetype: "application/pdf", size: file().buffer.length });
    expect(Buffer.isBuffer(upload.buffer)).toBe(true);
    expect(user).toBe(target.owner);
  });

  it("marks a mailbox's documents as e-mail and carries the message details through", async () => {
    const when = new Date("2026-12-01T10:00:00Z");
    await fileIntakeFile(
      source({ kind: "MAILBOX", folderPath: null }), target,
      file({ originKey: "mid:<a@b>#0:1", title: "INV-2231", description: "From: Acme · Subject: Invoice", externalReference: "a@b".padEnd(300, "x"), documentDate: when }),
      "BY_ORIGIN",
    );
    const [input] = mockCreateDocument.mock.calls[0];
    expect(input).toMatchObject({ title: "INV-2231", source: "EMAIL", description: "From: Acme · Subject: Invoice", documentDate: when, folderPath: undefined });
    expect(String(input.externalReference)).toHaveLength(200);
  });

  it("writes the document and the FILED mark in ONE transaction, so a crash cannot leave a document without its mark", async () => {
    await fileIntakeFile(source(), target, file(), "BY_CONTENT");
    const mark = ledger.writes.find((w) => w.sql.includes("status = 'FILED'"));
    expect(mark).toBeDefined();
    expect(mark!.replacements).toMatchObject({ documentId: "doc-1", originKey: "sha256:abc" });
    // createDocument ran inside the very same tenant-context call the mark was written in.
    expect(mockCreateDocument).toHaveBeenCalledTimes(1);
    let createContext = -1;
    mockCreateDocument.mockImplementationOnce(async () => {
      createContext = currentContext;
      return { id: "doc-2" };
    });
    ledger.writes = [];
    await fileIntakeFile(source(), target, file({ originKey: "sha256:def" }), "BY_CONTENT");
    expect(createContext).toBeGreaterThan(0);
    expect(ledger.writes.find((w) => w.sql.includes("status = 'FILED'"))!.context).toBe(createContext);
  });

  it("tells the administrator when the same content already exists, and still files it (a duplicate is a warning, not a block)", async () => {
    mockCreateDocument.mockResolvedValueOnce({ id: "doc-9", duplicateOf: "doc-1", duplicateOfTitle: "Employment Contract" });
    const out = await fileIntakeFile(source(), target, file(), "BY_CONTENT");
    expect(out).toEqual({ status: "FILED", documentId: "doc-9", note: 'Filed; the same content already exists as "Employment Contract"' });
    expect(ledger.writes.find((w) => w.sql.includes("status = 'FILED'"))!.replacements.note).toContain("already exists");
  });
});

describe("fileIntakeFile: exactly once", () => {
  it("does nothing for an item another worker holds, or one it cannot find", async () => {
    ledger.claim = [];
    expect(await fileIntakeFile(source(), target, file(), "BY_CONTENT")).toEqual({ status: "SKIPPED" });
    ledger.existing = [{ status: "CLAIMED", name: "x.pdf", document_id: null }];
    expect(await fileIntakeFile(source(), target, file(), "BY_CONTENT")).toEqual({ status: "SKIPPED" });
    expect(mockCreateDocument).not.toHaveBeenCalled();
  });

  it("finishes the move of a file that was filed but not moved (same bytes, same name) without filing again", async () => {
    ledger.claim = [];
    ledger.existing = [{ status: "FILED", name: "Employment_Contract_2026.pdf", document_id: "doc-1" }];
    expect(await fileIntakeFile(source(), target, file(), "BY_CONTENT")).toEqual({ status: "FILED", documentId: "doc-1" });
    expect(mockCreateDocument).not.toHaveBeenCalled();
  });

  it("calls a second copy of the same content (a rescan under a new name) a duplicate, never a second document", async () => {
    ledger.claim = [];
    ledger.existing = [{ status: "FILED", name: "first-scan.pdf", document_id: "doc-1" }];
    expect(await fileIntakeFile(source(), target, file(), "BY_CONTENT")).toMatchObject({ status: "DUPLICATE", reason: expect.stringContaining("first-scan.pdf") });
    ledger.existing = [{ status: "DUPLICATE", name: "first-scan.pdf", document_id: null }];
    expect((await fileIntakeFile(source(), target, file(), "BY_CONTENT")).status).toBe("DUPLICATE");
    expect(mockCreateDocument).not.toHaveBeenCalled();
  });

  it("does not retry content that was rejected before", async () => {
    ledger.claim = [];
    ledger.existing = [{ status: "REJECTED", name: "x.pdf", document_id: null }];
    expect(await fileIntakeFile(source(), target, file(), "BY_CONTENT")).toMatchObject({ status: "REJECTED" });
    expect(mockCreateDocument).not.toHaveBeenCalled();
  });

  it("identifies a message attachment by where it came from: a redelivered message is skipped, not reported as a duplicate", async () => {
    ledger.claim = [];
    ledger.existing = [{ status: "FILED", name: "Employment_Contract_2026.pdf", document_id: "doc-1" }];
    expect(await fileIntakeFile(source({ kind: "MAILBOX" }), target, file({ originKey: "mid:<a@b>#0:1" }), "BY_ORIGIN")).toEqual({ status: "SKIPPED" });
    expect(mockCreateDocument).not.toHaveBeenCalled();
  });

  it("gives up on an item the ledger says has already used all its attempts, without trying again", async () => {
    ledger.claim = [{ attempts: config.INTAKE_MAX_ATTEMPTS }];
    const out = await fileIntakeFile(source(), target, file(), "BY_CONTENT");
    expect(out).toMatchObject({ status: "REJECTED", reason: expect.stringContaining(`${config.INTAKE_MAX_ATTEMPTS} attempts`) });
    expect(mockCreateDocument).not.toHaveBeenCalled();
    expect(lastLedgerWrite()!.replacements.status).toBe("REJECTED");
  });
});

describe("fileIntakeFile: failures", () => {
  it.each([
    [new AppError(422, "ERR-AV-THREAT-DETECTED", "File contains a security threat")],
    [new AppError(415, "MIME_NOT_ALLOWED", "File type 'application/x-msdownload' is not permitted")],
    [new AppError(422, "ERR-FORMAT-INVALID", "The PDF is damaged")],
  ])("rejects a file that is itself the problem, with the reason, and records it so it is not tried again (%#)", async (err) => {
    mockCreateDocument.mockRejectedValueOnce(err);
    const out = await fileIntakeFile(source(), target, file(), "BY_CONTENT");
    expect(out).toEqual({ status: "REJECTED", reason: err.message });
    expect(lastLedgerWrite()!.replacements).toMatchObject({ status: "REJECTED", reason: err.message, bump: 0 });
  });

  it.each([
    [new AppError(503, "ERR-AV-UNAVAILABLE", "Virus scanning is unavailable right now, so uploads are paused")],
    [new AppError(413, "STORAGE_QUOTA_EXCEEDED", "Storage quota exceeded")],
    [new AppError(403, "ERR-DEPT-SCOPE", "You are not a member of this department")],
    [new AppError(422, "ERR-DEPT-INVALID", "Selected department was not found")],
  ])("keeps the item and stops the poll when the cause is the source's or the server's, counting no attempt (%#)", async (err) => {
    mockCreateDocument.mockRejectedValueOnce(err);
    const out = await fileIntakeFile(source(), target, file(), "BY_CONTENT");
    expect(out).toEqual({ status: "RETRY", reason: err.message, sourceLevel: true });
    expect(lastLedgerWrite()!.replacements).toMatchObject({ status: "FAILED", bump: 0 });
  });

  it("counts an unexpected failure as an attempt, and rejects the item once the attempts are used up", async () => {
    mockCreateDocument.mockRejectedValueOnce(new Error("socket hang up"));
    ledger.claim = [{ attempts: 1 }];
    expect(await fileIntakeFile(source(), target, file(), "BY_CONTENT")).toMatchObject({ status: "RETRY" });
    expect(lastLedgerWrite()!.replacements).toMatchObject({ status: "FAILED", bump: 1 });

    mockCreateDocument.mockRejectedValueOnce(new Error("socket hang up"));
    ledger.claim = [{ attempts: config.INTAKE_MAX_ATTEMPTS - 1 }];
    const out = await fileIntakeFile(source(), target, file(), "BY_CONTENT");
    expect(out).toMatchObject({ status: "REJECTED", reason: expect.stringContaining("socket hang up") });
    expect(lastLedgerWrite()!.replacements).toMatchObject({ status: "REJECTED", bump: 1 });
  });

  it("never lets a failure leave the item CLAIMED (a CLAIMED row would be skipped until it went stale)", async () => {
    mockCreateDocument.mockRejectedValueOnce(new Error("boom"));
    await fileIntakeFile(source(), target, file(), "BY_CONTENT");
    expect(ledger.writes.some((w) => w.replacements.status === "FAILED")).toBe(true);
  });
});

describe("pdfIsIncomplete", () => {
  const body = "%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\nstartxref\n9\n";
  it("accepts a PDF that ends with its end-of-file marker, with or without the usual trailing newline or padding", () => {
    expect(pdfIsIncomplete(Buffer.from(`${body}%%EOF`))).toBe(false);
    expect(pdfIsIncomplete(Buffer.from(`${body}%%EOF\r\n`))).toBe(false);
    expect(pdfIsIncomplete(Buffer.from(`${body}%%EOF${"\n".repeat(1500)}`))).toBe(false);
  });
  it("calls a PDF with no marker, a marker only far from the end, or no content incomplete", () => {
    expect(pdfIsIncomplete(Buffer.from(`${body}startxref`))).toBe(true);
    expect(pdfIsIncomplete(Buffer.from(`${body}%%EOF${"\n".repeat(2100)}`))).toBe(true);
    expect(pdfIsIncomplete(Buffer.alloc(0))).toBe(true);
  });
  it("looks at the end of a large file, not the start", () => {
    const big = Buffer.concat([Buffer.from("%PDF-1.4\n%%EOF\n"), Buffer.alloc(100_000, 0x20)]);
    expect(pdfIsIncomplete(big)).toBe(true);
  });
});

describe("fileIntakeFile: a PDF cut off midway", () => {
  it("is rejected with a reason before any document is made, and the rejection is recorded so it is not tried again", async () => {
    const out = await fileIntakeFile(source(), target, file({ buffer: Buffer.from("%PDF-1.4 only the first half of a scan") }), "BY_CONTENT");
    expect(out).toEqual({ status: "REJECTED", reason: PDF_INCOMPLETE_REASON });
    expect(mockCreateDocument).not.toHaveBeenCalled();
    expect(lastLedgerWrite()!.replacements).toMatchObject({ status: "REJECTED", reason: PDF_INCOMPLETE_REASON });
  });
  it("does not apply to other formats: a text file without the marker is filed", async () => {
    const out = await fileIntakeFile(source(), target, file({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("just words") }), "BY_CONTENT");
    expect(out).toMatchObject({ status: "FILED" });
    expect(mockCreateDocument).toHaveBeenCalledTimes(1);
  });
});

describe("rejectIntakeFile", () => {
  it("records a file known to be unusable without trying to file it, and never overwrites a filed one", async () => {
    const out = await rejectIntakeFile(source(), { originKey: "unsupported:x.exe:10:1", name: "x.exe", size: 10 }, ".exe files are not accepted");
    expect(out).toEqual({ status: "REJECTED", reason: ".exe files are not accepted" });
    expect(mockCreateDocument).not.toHaveBeenCalled();
    const write = ledger.writes[0];
    expect(write.sql).toContain("'REJECTED'");
    expect(write.sql).toContain("WHERE intake_items.status IN ('FAILED', 'CLAIMED')");
    expect(write.replacements).toMatchObject({ originKey: "unsupported:x.exe:10:1", reason: ".exe files are not accepted", size: 10 });
  });
});

describe("loadTarget", () => {
  const rows = (dept = { dept_code: "HR", dept_active: true, type_code: "CONTRACT", type_active: true, retention: "RET-HR-10Y" }) => [dept];
  it("resolves the department, type and owner account", async () => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce(rows()).mockResolvedValueOnce([{ id: "owner" }]);
    const t = await loadTarget(source());
    expect(t).toMatchObject({ departmentCode: "HR", documentTypeCode: "CONTRACT", retentionClass: "RET-HR-10Y", owner: { userId: source().ownerUserId, role: "EMPLOYEE" } });
  });

  it.each([
    ["a department that no longer exists", [], [{ id: "o" }], /no longer exists/],
    ["a deactivated department", rows({ dept_code: "HR", dept_active: false, type_code: "C", type_active: true, retention: "R" }), [{ id: "o" }], /department of this source is deactivated/],
    ["a deactivated document type", rows({ dept_code: "HR", dept_active: true, type_code: "C", type_active: false, retention: "R" }), [{ id: "o" }], /document type of this source is deactivated/],
    ["an owner who has left", rows(), [], /no longer an active member/],
  ])("stops with a reason for %s, so the source reports instead of filing", async (_label, first, second, message) => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    await expect(loadTarget(source())).rejects.toThrow(message);
  });
});

describe("tally", () => {
  it("adds each outcome to the poll result", () => {
    const r = newPollResult();
    tally(r, "a.pdf", { status: "FILED", documentId: "d1" });
    tally(r, "b.pdf", { status: "DUPLICATE", reason: "dup" });
    tally(r, "c.pdf", { status: "REJECTED", reason: "bad" });
    tally(r, "d.pdf", { status: "SKIPPED" });
    tally(r, "e.pdf", { status: "RETRY", reason: "scanner down", sourceLevel: true });
    tally(r, "f.pdf", { status: "RETRY", reason: "again", sourceLevel: true });
    expect(r).toMatchObject({
      seen: 6, filed: 1, duplicates: 1, rejected: 1, skipped: 1, retried: 2, filedDocumentIds: ["d1"],
      rejectedItems: [{ name: "c.pdf", reason: "bad" }], stopped: "scanner down", // the first stop reason is kept
    });
  });
});

describe("sha256Hex", () => {
  it("is the usual hex digest", () => {
    expect(sha256Hex(Buffer.from("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});
