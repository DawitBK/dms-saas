/**
 * A resumable (tus) upload used to have no owner and no start-up checks (found by chaos-engine/dms-tus-probe.mjs on 2026-11-29):
 *  - any signed-in user, of any tenant, who held an upload id could read its progress, download the partial bytes, add bytes, finish it under
 *    their own identity, or delete it;
 *  - every mistake in the upload's details (unknown department, document type or retention class, a bad classification, a forbidden file
 *    type, no permission) was accepted when the upload started and refused only after the last byte, and refused as a 500.
 * These tests pin the three hooks that close that: onUploadCreate (checks everything first and stamps the owner), onIncomingRequest (only the
 * owner may touch the upload; anyone else sees a 404) and onResponseError (our errors keep their own status and code).
 */
type Hooks = {
  onIncomingRequest: (req: unknown, id: string) => Promise<void>;
  onUploadCreate: (req: unknown, upload: any) => Promise<{ metadata: Record<string, string> }>;
  onResponseError: (req: unknown, err: unknown) => { status_code: number; body: string } | undefined;
};
let hooks: Hooks;
const getUpload = jest.fn();

jest.mock("@tus/server", () => ({
  Server: jest.fn().mockImplementation((opts: Hooks) => {
    hooks = opts;
    return { handle: jest.fn() };
  }),
  Upload: class {},
}));
jest.mock("@tus/file-store", () => ({ FileStore: class { deleteExpired = jest.fn(); getUpload = (...a: unknown[]) => getUpload(...a); } }));

const mockDepartment = { findOne: jest.fn() };
const mockDocumentType = { findOne: jest.fn() };
const mockRetentionPolicy = { findOne: jest.fn() };
const mockFolderNode = { findOne: jest.fn() };
const fakeTx = { LOCK: { UPDATE: "UPDATE" } };
jest.mock("../src/infrastructure/database/index.js", () => ({
  Department: mockDepartment,
  Document: { create: jest.fn() },
  DocumentDek: { create: jest.fn() },
  DocumentMetadata: { create: jest.fn() },
  DocumentType: mockDocumentType,
  DocumentVersion: { create: jest.fn() },
  FolderNode: mockFolderNode,
  OutboxEvent: { bulkCreate: jest.fn() },
  RetentionPolicy: mockRetentionPolicy,
  sequelize: {
    transaction: jest.fn(async (a: unknown, b?: (tx: object) => Promise<unknown>) => (typeof a === "function" ? a(fakeTx) : b!(fakeTx))),
    query: jest.fn().mockResolvedValue([]),
  },
}));
jest.mock("../src/modules/documents/documentCrypto.js", () => ({ encryptAndStore: jest.fn(), encryptStreamAndStore: jest.fn() }));
const mockEnsureCanCreate = jest.fn();
jest.mock("../src/modules/documents/documents.service.js", () => ({
  nextDocumentName: jest.fn(),
  ensureCanCreate: (...a: unknown[]) => mockEnsureCanCreate(...a),
  assertDocumentTypeInScope: jest.fn(),
  grantDefaultDocumentAcl: jest.fn(),
}));
jest.mock("../src/infrastructure/antivirus/clamscan.js", () => ({ scanBuffer: jest.fn() }));
jest.mock("../src/modules/documents/mimeValidation.js", () => ({
  validateUploadedFile: jest.fn(),
  assertExtensionAllowed: jest.fn((name: string) => {
    if (/\.exe$/i.test(name)) throw new (jest.requireActual("../src/core/AppError.js").AppError)(415, "MIME_NOT_ALLOWED", "File extension .exe is not permitted");
    return "";
  }),
}));
const mockCheckQuota = jest.fn();
jest.mock("../src/modules/documents/quotaService.js", () => ({ checkStorageQuota: (...a: unknown[]) => mockCheckQuota(...a), reserveStorageQuota: jest.fn() }));
jest.mock("../src/modules/documents/indexSidecar.js", () => ({ writeIndexSidecar: jest.fn() }));
jest.mock("../src/modules/audit/audit.service.js", () => ({ writeAuditLog: jest.fn() }));
jest.mock("../src/modules/retention/retentionEngine.js", () => ({ applyRetention: jest.fn() }));
jest.mock("../src/config/env.js", () => ({ config: { MINIO_BUCKET_DOCUMENTS: "b", API_BASE_PATH: "/api/v1" } }));
jest.mock("../src/core/logger.js", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { AppError } from "../src/core/AppError.js";
import { z } from "zod";

beforeAll(async () => {
  await import("../src/modules/documents/tusUpload.js");
});

const ALICE = { userId: "u-alice", tenantId: "t-1", role: "EMPLOYEE" };
const reqOf = (user?: unknown) => ({ runtime: { node: { req: { user } } } });
const DEPT = "5f1c9c58-2f64-4d65-9a39-0d6f6a7a1111";
const goodMetadata = (over: Record<string, string> = {}) => ({
  title: "Report", departmentId: DEPT, documentTypeCode: "FORM", organisationUnit: "HQ", securityClassification: "INTERNAL",
  retentionClass: "RET-5Y", source: "MANUAL_UPLOAD", filename: "report.txt", ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockDepartment.findOne.mockResolvedValue({ id: DEPT, code: "FIN" });
  mockDocumentType.findOne.mockResolvedValue({ id: "dt", code: "FORM" });
  mockRetentionPolicy.findOne.mockResolvedValue({ code: "RET-5Y" });
  mockEnsureCanCreate.mockResolvedValue(undefined);
  mockCheckQuota.mockResolvedValue(undefined);
});

describe("tus: an upload belongs to the person who began it", () => {
  it("stamps the owner on creation and overwrites anything the client sent under those names", async () => {
    const out = await hooks.onUploadCreate(reqOf(ALICE), { size: 100, metadata: goodMetadata({ "x-owner-user": "someone-else", "x-owner-tenant": "t-other" }) });
    expect(out.metadata["x-owner-user"]).toBe("u-alice");
    expect(out.metadata["x-owner-tenant"]).toBe("t-1");
  });

  it("lets the owner through and hides the upload from every other user with a 404", async () => {
    getUpload.mockResolvedValue({ metadata: { "x-owner-user": "u-alice", "x-owner-tenant": "t-1" } });
    await expect(hooks.onIncomingRequest(reqOf(ALICE), "up-1")).resolves.toBeUndefined();
    // same tenant, different user
    await expect(hooks.onIncomingRequest(reqOf({ ...ALICE, userId: "u-bob" }), "up-1")).rejects.toMatchObject({ status_code: 404 });
    // same user id in a different tenant
    await expect(hooks.onIncomingRequest(reqOf({ ...ALICE, tenantId: "t-2" }), "up-1")).rejects.toMatchObject({ status_code: 404 });
  });

  it("refuses an upload that carries no owner at all (nothing can claim it)", async () => {
    getUpload.mockResolvedValue({ metadata: { title: "legacy" } });
    await expect(hooks.onIncomingRequest(reqOf(ALICE), "up-legacy")).rejects.toMatchObject({ status_code: 404 });
  });

  it("answers 401 without a signed-in user, and passes through an id that does not exist (tus answers 404 itself)", async () => {
    await expect(hooks.onIncomingRequest(reqOf(undefined), "up-1")).rejects.toMatchObject({ status_code: 401 });
    getUpload.mockRejectedValue({ status_code: 404 });
    await expect(hooks.onIncomingRequest(reqOf(ALICE), "nope")).resolves.toBeUndefined();
  });

  it("does not look anything up when the request names no upload (creation)", async () => {
    await hooks.onIncomingRequest(reqOf(ALICE), "");
    expect(getUpload).not.toHaveBeenCalled();
  });
});

describe("tus: everything that can be known is checked before the first byte", () => {
  const start = (metadata: Record<string, string>, size = 100, user: unknown = ALICE) => hooks.onUploadCreate(reqOf(user), { size, metadata });

  it("accepts a valid upload", async () => {
    await expect(start(goodMetadata())).resolves.toBeTruthy();
    expect(mockEnsureCanCreate).toHaveBeenCalledWith(ALICE, DEPT);
    expect(mockCheckQuota).toHaveBeenCalledWith("t-1", 100);
  });

  it.each([
    ["no signed-in user", () => start(goodMetadata(), 100, null), 401],
    ["an empty title", () => start(goodMetadata({ title: "" })), 400],
    ["a classification that does not exist", () => start(goodMetadata({ securityClassification: "TOP_SECRET" })), 400],
    ["no department", () => { const m = goodMetadata(); delete (m as any).departmentId; return start(m); }, 400],
    ["a forbidden file type", () => start(goodMetadata({ filename: "virus.exe" })), 415],
  ])("refuses %s when the upload starts", async (_label, run, status) => {
    await expect(run()).rejects.toMatchObject({ status_code: status });
  });

  it("refuses an unknown department, document type and retention class (422)", async () => {
    mockDepartment.findOne.mockResolvedValueOnce(null);
    await expect(start(goodMetadata())).rejects.toMatchObject({ status_code: 422 });
    mockDocumentType.findOne.mockResolvedValueOnce(null);
    await expect(start(goodMetadata())).rejects.toMatchObject({ status_code: 422 });
    mockRetentionPolicy.findOne.mockResolvedValueOnce(null);
    await expect(start(goodMetadata())).rejects.toMatchObject({ status_code: 422 });
  });

  it("refuses a user without permission for that department, and a tenant over its storage quota, with their own status", async () => {
    mockEnsureCanCreate.mockRejectedValueOnce(new AppError(403, "ERR-FORBIDDEN", "No permission"));
    await expect(start(goodMetadata())).rejects.toMatchObject({ status_code: 403, body: expect.stringContaining("ERR-FORBIDDEN") });
    mockCheckQuota.mockRejectedValueOnce(new AppError(413, "ERR-QUOTA-EXCEEDED", "Quota exceeded"));
    await expect(start(goodMetadata(), 999)).rejects.toMatchObject({ status_code: 413, body: expect.stringContaining("ERR-QUOTA-EXCEEDED") });
  });
});

describe("tus: errors keep their own status and code", () => {
  it("maps an AppError and a validation error; leaves anything else to tus", () => {
    expect(hooks.onResponseError(reqOf(ALICE), new AppError(422, "ERR-DEPT-INVALID", "x"))).toMatchObject({ status_code: 422 });
    const zodError = (() => { try { z.object({ a: z.string() }).parse({}); } catch (e) { return e; } })();
    expect(hooks.onResponseError(reqOf(ALICE), zodError)).toMatchObject({ status_code: 400 });
    expect(hooks.onResponseError(reqOf(ALICE), new Error("boom"))).toBeUndefined();
    expect(hooks.onResponseError(reqOf(ALICE), { status_code: 404, body: "x" })).toBeUndefined();
  });
});
