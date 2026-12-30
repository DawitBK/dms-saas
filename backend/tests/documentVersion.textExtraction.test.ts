/** A new version and a rollback are read and indexed like a first upload; before, only a document's first version ever was. */
const mockOutbox = { create: jest.fn(), bulkCreate: jest.fn() };
const mockDocument = { findByPk: jest.fn() };
const mockVersion = { create: jest.fn(), findOne: jest.fn(), findByPk: jest.fn() };
jest.mock("../src/infrastructure/database/index.js", () => ({
  Document: mockDocument,
  DocumentVersion: mockVersion,
  DocumentDek: { create: jest.fn() },
  DocumentCheckout: { destroy: jest.fn() },
  DocLock: { findOne: jest.fn().mockResolvedValue(null) },
  OutboxEvent: mockOutbox,
}));
jest.mock("../src/shared/transaction.js", () => ({ runInTransaction: (fn: (tx: object) => unknown) => fn({}) }));
jest.mock("../src/shared/documentGuards.js", () => new Proxy({ __esModule: true }, { get: (target, key) => (key in target ? target[key as never] : jest.fn()) }));
jest.mock("../src/modules/documents/statusPermissions.service.js", () => ({ assertStatusPermission: jest.fn() }));
jest.mock("../src/modules/documents/mimeValidation.js", () => ({ validateUploadedFile: jest.fn() }));
jest.mock("../src/modules/documents/quotaService.js", () => ({ reserveStorageQuota: jest.fn() }));
jest.mock("../src/modules/documents/documentCrypto.js", () => ({
  encryptAndStore: jest.fn().mockResolvedValue({ encryptedKey: "k", sha256Hash: "h", kekId: "kek" }),
  fetchAndDecrypt: jest.fn().mockResolvedValue(Buffer.from("x")),
}));
jest.mock("../src/infrastructure/antivirus/clamscan.js", () => ({ scanBuffer: jest.fn().mockResolvedValue("clean") }));
jest.mock("../src/modules/audit/audit.service.js", () => ({ writeAuditLog: jest.fn() }));

import { PERMISSIONS } from "../src/config/permissions.js";
import { rollbackVersion, uploadVersion } from "../src/modules/documents/documents.service.js";

const user = { userId: "u1", tenantId: "t1", role: "RECORDS_OFFICER", permissions: Object.values(PERMISSIONS), departmentId: "dep" } as never;
const update = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  mockDocument.findByPk.mockResolvedValue({ id: "d1", tenantId: "t1", ownerId: "u1", status: "DRAFT", currentVersion: "1.0", departmentId: "dep", checkout: { checkedOutBy: "u1" }, update });
  const old = { id: "v0", documentId: "d1", versionNumber: "1.0", storageKey: "s", storageBucket: "b", fileSize: 1n, mimeType: "m", originalFilename: "a.docx", avScanStatus: "clean" };
  mockVersion.findOne.mockResolvedValue(old);
  mockVersion.findByPk.mockResolvedValue(old);
});

const expectQueued = () => {
  const { id: versionId } = mockVersion.create.mock.calls[0][0];
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ latestVersionId: versionId, ocrStatus: "PENDING" }), expect.anything());
  const queued = mockOutbox.bulkCreate.mock.calls.flatMap(([rows]) => rows).map((row) => [row.channel, JSON.parse(row.payload)]);
  expect(queued).toEqual([
    ["OCR", { documentId: "d1", versionId, tenantId: "t1" }],
    ["SEARCH_INDEX", { documentId: "d1", tenantId: "t1" }],
  ]);
};

it("a new version is queued for text extraction and indexing", async () => {
  await uploadVersion("d1", { buffer: Buffer.from("x"), size: 1, mimetype: "m", originalname: "b.docx" } as never, false, "changed", user);
  expectQueued();
});

it("a rollback is queued too", async () => {
  await rollbackVersion("d1", "v0", user);
  expectQueued();
});
