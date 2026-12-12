// Watched-folder intake against a real folder on disk: which files are picked up, which are left alone, where each one goes afterwards, and that
// nothing outside the folder is ever read. The filing itself (the ledger and createDocument) is mocked; tests/intakeFiling.test.ts covers it
// and test-scripts/verify-intake.ts runs the whole path against the dev database.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const mockFile = jest.fn();
const mockReject = jest.fn();

jest.mock("../src/infrastructure/database/index.js", () => ({ sequelize: { query: jest.fn() } }));
jest.mock("../src/modules/documents/documents.service.js", () => ({ createDocument: jest.fn() }));
jest.mock("../src/modules/approvals/delegation.service.js", () => ({ rolesAndPermissions: jest.fn() }));
jest.mock("../src/shared/workerTenantContext.js", () => ({ withWorkerTenantContext: (_t: string, fn: () => Promise<unknown>) => fn() }));
jest.mock("../src/core/logger.js", () => ({ logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() } }));
jest.mock("../src/modules/intake/intakeFiling.js", () => ({
  ...jest.requireActual("../src/modules/intake/intakeFiling.js"),
  fileIntakeFile: mockFile,
  rejectIntakeFile: mockReject,
}));

import { businessDate } from "../src/shared/businessTime.js";
import { pollFolderSource } from "../src/modules/intake/folderIntake.js";
import { sha256Hex, type IntakeSource, type IntakeTarget } from "../src/modules/intake/intakeFiling.js";

const source: IntakeSource = {
  id: "11111111-1111-4111-8111-111111111111", tenantId: "examplecorp", name: "HR scans", kind: "FOLDER", enabled: true,
  departmentId: "d", documentTypeId: "t", folderPath: null, securityClassification: "INTERNAL", ownerUserId: "o", createdBy: "c", config: { folder: "hr-scans" },
};
const target = {} as IntakeTarget;

let root: string;
let base: string;
let dir: string;
const NOW = new Date("2026-12-08T09:00:00Z");
const day = businessDate(NOW);

/** Write a file whose last change was `ageSeconds` before NOW. */
function drop(name: string, content: string | Buffer = "%PDF-1.4 body", ageSeconds = 60, where = dir): string {
  const full = path.join(where, name);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  const t = new Date(NOW.getTime() - ageSeconds * 1000);
  fs.utimesSync(full, t, t);
  return full;
}
const poll = (options: Parameters<typeof pollFolderSource>[4] = {}) => pollFolderSource(source, target, dir, base, { now: NOW, stableSeconds: 10, batch: 20, ...options });
const left = (where = dir) => fs.readdirSync(where).sort();

beforeEach(() => {
  jest.clearAllMocks();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "intake-test-"));
  base = path.join(root, "examplecorp");
  dir = path.join(base, "hr-scans");
  fs.mkdirSync(dir, { recursive: true });
  mockFile.mockImplementation(async () => ({ status: "FILED", documentId: "doc-1" }));
  mockReject.mockImplementation(async (_s: unknown, _f: unknown, reason: string) => ({ status: "REJECTED", reason }));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("which files are picked up", () => {
  it("files a finished file by its content and moves the original to processed/<date>/", async () => {
    drop("Contract.pdf", "%PDF-1.4 contract");
    const result = await poll();
    expect(mockFile).toHaveBeenCalledTimes(1);
    const [, , filed, mode] = mockFile.mock.calls[0];
    expect(filed).toMatchObject({ name: "Contract.pdf", mimeType: "application/pdf", originKey: `sha256:${sha256Hex(Buffer.from("%PDF-1.4 contract"))}` });
    expect(filed.buffer.toString()).toBe("%PDF-1.4 contract");
    expect(mode).toBe("BY_CONTENT");
    expect(result).toMatchObject({ seen: 1, filed: 1, stopped: null });
    expect(left()).toEqual(["processed"]);
    expect(left(path.join(dir, "processed", day))).toEqual(["Contract.pdf"]);
  });

  it("leaves a file alone until it has been still for the stable time (a scanner may still be writing it)", async () => {
    drop("fresh.pdf", "x", 2);
    await poll();
    expect(mockFile).not.toHaveBeenCalled();
    expect(left()).toEqual(["fresh.pdf"]);
    drop("fresh.pdf", "x", 11);
    await poll();
    expect(mockFile).toHaveBeenCalledTimes(1);
  });

  it("treats a file stamped in the future (a clock difference with a share) as not finished", async () => {
    drop("future.pdf", "x", -3600);
    await poll();
    expect(mockFile).not.toHaveBeenCalled();
  });

  it("never reads hidden files, Office lock files, partial downloads, or anything in a sub-folder", async () => {
    drop(".hidden.pdf");
    drop("~$Contract.docx");
    drop("scan.pdf.tmp");
    drop("big.pdf.crdownload");
    drop("Thumbs.db");
    drop("inside/Contract.pdf"); // a sub-folder the administrator made: not watched
    drop("rejected/old.pdf"); // intake's own folders are never input
    drop("processed/2026-01-01/old.pdf");
    drop("duplicates/old.pdf");
    const result = await poll();
    expect(mockFile).not.toHaveBeenCalled();
    expect(mockReject).not.toHaveBeenCalled();
    expect(result.seen).toBe(0);
    expect(left()).toEqual([".hidden.pdf", "Thumbs.db", "big.pdf.crdownload", "duplicates", "inside", "processed", "rejected", "scan.pdf.tmp", "~$Contract.docx"]);
  });

  it("files the oldest first and stops at the batch size, leaving the rest for the next poll", async () => {
    drop("c.pdf", "c", 30);
    drop("a.pdf", "a", 300);
    drop("b.pdf", "b", 100);
    drop("d.pdf", "d", 20);
    const result = await poll({ batch: 2 });
    expect(mockFile.mock.calls.map((c) => c[2].name)).toEqual(["a.pdf", "b.pdf"]);
    expect(result.filed).toBe(2);
    expect(left().filter((n) => n.endsWith(".pdf"))).toEqual(["c.pdf", "d.pdf"]);
  });

  it("creates the watched folder when it does not exist yet", async () => {
    fs.rmSync(dir, { recursive: true });
    const result = await poll();
    expect(result.stopped).toBeNull();
    expect(fs.existsSync(dir)).toBe(true);
  });
});

describe("files that cannot be filed", () => {
  it("rejects a format documents do not accept, with the reason beside it in rejected/", async () => {
    drop("setup.exe", "MZ");
    drop("page.html", "<html>");
    const result = await poll();
    expect(mockFile).not.toHaveBeenCalled();
    expect(mockReject).toHaveBeenCalledTimes(2);
    expect(result.rejected).toBe(2);
    expect(left(path.join(dir, "rejected"))).toEqual(["page.html", "page.html.reason.txt", "setup.exe", "setup.exe.reason.txt"]);
    expect(fs.readFileSync(path.join(dir, "rejected", "setup.exe.reason.txt"), "utf8")).toContain(".exe files are not accepted");
    expect(left()).toEqual(["rejected"]);
  });

  it("rejects an empty file and one over the size limit without trying to file them", async () => {
    drop("empty.pdf", "");
    drop("huge.pdf", "x".repeat(50));
    const result = await poll({ maxFileBytes: 20 });
    expect(mockFile).not.toHaveBeenCalled();
    expect(result.rejected).toBe(2);
    expect(mockReject.mock.calls.map((c) => c[2]).sort()).toEqual([expect.stringContaining("intake accepts files up to"), "The file is empty"].sort());
  });

  it("moves a file the filing core rejects to rejected/ with its reason, and a duplicate to duplicates/", async () => {
    drop("virus.pdf", "v", 90);
    drop("again.pdf", "a", 60);
    mockFile.mockResolvedValueOnce({ status: "REJECTED", reason: "File contains a security threat" }).mockResolvedValueOnce({ status: "DUPLICATE", reason: 'Same content as "first.pdf", which was already filed' });
    const result = await poll();
    expect(result).toMatchObject({ rejected: 1, duplicates: 1, rejectedItems: [{ name: "virus.pdf", reason: "File contains a security threat" }] });
    expect(fs.readFileSync(path.join(dir, "rejected", "virus.pdf.reason.txt"), "utf8")).toContain("security threat");
    expect(left(path.join(dir, "duplicates"))).toEqual(["again.pdf", "again.pdf.reason.txt"]);
  });

  it("leaves a skipped file where it is (another worker has it)", async () => {
    drop("held.pdf");
    mockFile.mockResolvedValueOnce({ status: "SKIPPED" });
    const result = await poll();
    expect(result).toMatchObject({ skipped: 1, filed: 0 });
    expect(left()).toEqual(["held.pdf"]);
  });

  it("keeps a file whose filing must be retried, and stops the poll when the cause is not the file (scanner down, owner lost access)", async () => {
    drop("a.pdf", "a", 300);
    drop("b.pdf", "b", 200);
    mockFile.mockResolvedValueOnce({ status: "RETRY", reason: "Virus scanning is unavailable right now", sourceLevel: true });
    const result = await poll();
    expect(mockFile).toHaveBeenCalledTimes(1); // b.pdf was not even offered
    expect(result).toMatchObject({ retried: 1, filed: 0, stopped: "Virus scanning is unavailable right now" });
    expect(left()).toEqual(["a.pdf", "b.pdf"]);
  });
});

describe("moving the original", () => {
  it("never overwrites: a name already used in processed/<date>/ gets (2), (3)", async () => {
    drop("Contract.pdf", "one", 300);
    await poll();
    drop("Contract.pdf", "two", 100);
    await poll();
    drop("Contract.pdf", "three", 60);
    await poll();
    expect(left(path.join(dir, "processed", day))).toEqual(["Contract (2).pdf", "Contract (3).pdf", "Contract.pdf"]);
    expect(fs.readFileSync(path.join(dir, "processed", day, "Contract.pdf"), "utf8")).toBe("one");
  });

  it("survives a move that fails: the file stays, the poll still reports it filed, and the next poll finishes the move", async () => {
    drop("Contract.pdf");
    fs.writeFileSync(path.join(dir, "processed"), "not a folder"); // makes the move impossible
    const result = await poll();
    expect(result.filed).toBe(1);
    expect(left()).toEqual(["Contract.pdf", "processed"]);
    fs.rmSync(path.join(dir, "processed"));
    await poll(); // the filing core answers FILED again for the leftover; the move now works
    expect(left(path.join(dir, "processed", day))).toEqual(["Contract.pdf"]);
  });
});

describe("a folder cannot be used to read something outside it", () => {
  it("does not read a watched folder that resolves outside the organisation's directory (a junction or link)", async () => {
    const outside = path.join(root, "outside");
    drop("secret.pdf", "secret", 60, outside);
    const link = path.join(base, "linked");
    try {
      fs.symlinkSync(outside, link, "junction");
    } catch {
      return; // this machine does not allow links: nothing to prove here
    }
    const result = await pollFolderSource(source, target, link, base, { now: NOW, stableSeconds: 10 });
    expect(result.stopped).toMatch(/outside/);
    expect(mockFile).not.toHaveBeenCalled();
    expect(left(outside)).toEqual(["secret.pdf"]);
  });

  it("does not follow a link to a file inside the folder", async () => {
    const outside = drop("secret.pdf", "secret", 60, path.join(root, "outside"));
    try {
      fs.symlinkSync(outside, path.join(dir, "innocent.pdf"), "file");
    } catch {
      return; // links are not allowed here (no privilege): nothing to prove
    }
    const result = await poll();
    expect(mockFile).not.toHaveBeenCalled();
    expect(result.seen).toBe(0);
  });
});
