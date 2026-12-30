/**
 * OCRWorker with Word and Excel files: text is stored and the document indexed again, and a file without readable text never counts as read.
 */
import ExcelJS from "exceljs";

let processor: (job: { data: Record<string, unknown> }) => Promise<void>;
const mockAiAdd = jest.fn().mockResolvedValue(undefined);
jest.mock("bullmq", () => ({
  Worker: jest.fn().mockImplementation((_name: string, fn: typeof processor) => {
    processor = fn;
    return { on: jest.fn() };
  }),
  Queue: jest.fn().mockImplementation(() => ({ add: (...a: unknown[]) => mockAiAdd(...a), close: jest.fn() })),
  Job: class {},
}));
jest.mock("../src/core/logger.js", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock("../src/infrastructure/cache/redis.js", () => ({ getRedis: jest.fn().mockReturnValue({}) }));
jest.mock("../src/infrastructure/metrics.js", () => ({ ocrProcessingDuration: { startTimer: () => jest.fn() }, recordOcrOutcome: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../src/infrastructure/queue/queues.js", () => ({ attachErrorLogger: jest.fn(), reportJobFailure: jest.fn() }));
jest.mock("../src/infrastructure/queue/outbox.js", () => ({ enqueueWebsocketEvent: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../src/modules/ai/llmClient.js", () => ({ isAiConfigured: () => true }));
jest.mock("../src/shared/workerTenantContext.js", () => ({ withWorkerTenantContext: (_t: string, fn: () => Promise<unknown>) => fn() }));
const mockSniff = jest.fn();
jest.mock("file-type", () => ({ fileTypeFromBuffer: () => mockSniff() }));
const mockFetch = jest.fn();
jest.mock("../src/modules/documents/documentCrypto.js", () => ({ fetchAndDecrypt: (...a: unknown[]) => mockFetch(...a) }));
const mockDocUpdate = jest.fn().mockResolvedValue([1]);
const mockDocFind = jest.fn();
const mockVersionUpdate = jest.fn().mockResolvedValue(undefined);
const mockOutbox = jest.fn().mockResolvedValue(undefined);
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
jest.mock("../src/infrastructure/database/index.js", () => ({
  Document: { update: (...a: unknown[]) => mockDocUpdate(...a), findByPk: (...a: unknown[]) => mockDocFind(...a), findAll: jest.fn().mockResolvedValue([]) },
  DocumentVersion: { findByPk: async () => ({ storageKey: "k", mimeType: XLSX, originalFilename: "prices.xlsx", update: (...a: unknown[]) => mockVersionUpdate(...a) }) },
  OutboxEvent: { create: (...a: unknown[]) => mockOutbox(...a) },
  initModels: jest.fn(),
  connectDB: jest.fn(),
}));

import { createOCRWorker } from "../src/infrastructure/queue/workers/OCRWorker.js";

const workbook = async (rows: string[][]) => {
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet("Prices");
  rows.forEach((row) => sheet.addRow(row));
  return Buffer.from(await wb.xlsx.writeBuffer());
};
const run = (data = {}) => processor({ data: { documentId: "d1", versionId: "v1", tenantId: "t1", ...data } });
const lastStatus = () => mockDocUpdate.mock.calls.at(-1)![0];
const LONG = "a long enough line of made-up text for the summary step";

beforeEach(async () => {
  jest.clearAllMocks();
  mockSniff.mockResolvedValue({ mime: XLSX });
  mockDocFind.mockResolvedValue({ deletedAt: null, tenantId: "t1", departmentId: "dep" });
  await createOCRWorker();
});

describe("OCRWorker and Office files", () => {
  it("stores the text and indexes the document again", async () => {
    mockFetch.mockResolvedValue(await workbook([["ስንዴ", LONG]]));
    await run();
    expect(mockVersionUpdate).toHaveBeenCalledWith({ extractedText: `Sheet: Prices\nስንዴ | ${LONG}` });
    expect(lastStatus()).toEqual({ ocrStatus: "COMPLETED", ocrConfidenceScore: 99 });
    expect(mockOutbox).toHaveBeenCalledWith(expect.objectContaining({ documentId: "d1", channel: "SEARCH_INDEX", type: "SEARCH_INDEX_UPSERT" }));
    expect(mockAiAdd).toHaveBeenCalledTimes(2);
  });

  it("a backfill job starts no AI job", async () => {
    mockFetch.mockResolvedValue(await workbook([[LONG, LONG]]));
    await run({ skipAi: true });
    expect(lastStatus().ocrStatus).toBe("COMPLETED");
    expect(mockAiAdd).not.toHaveBeenCalled();
  });

  it("a document deleted meanwhile is not put back into the search index", async () => {
    mockDocFind.mockResolvedValue({ deletedAt: new Date(), tenantId: "t1" });
    mockFetch.mockResolvedValue(await workbook([["x"]]));
    await run();
    expect(mockOutbox).not.toHaveBeenCalled();
  });

  it("a damaged file is FAILED, keeps no text and is not tried again", async () => {
    mockFetch.mockResolvedValue((await workbook([["x"]])).subarray(0, 900));
    await expect(run()).resolves.toBeUndefined();
    expect(lastStatus()).toEqual({ ocrStatus: "FAILED" });
    expect(mockVersionUpdate).not.toHaveBeenCalled();
  });

  it("a sound file without text goes to the review list, not to COMPLETED", async () => {
    mockFetch.mockResolvedValue(await workbook([]));
    await run();
    expect(lastStatus()).toEqual({ ocrStatus: "LOW_CONFIDENCE", ocrConfidenceScore: 0 });
  });

  it("a storage error is still thrown, so the job is tried again", async () => {
    mockFetch.mockRejectedValue(new Error("storage down"));
    await expect(run()).rejects.toThrow("storage down");
    expect(lastStatus()).toEqual({ ocrStatus: "FAILED" });
  });

  it("other files are still marked unsupported", async () => {
    mockSniff.mockResolvedValue({ mime: "application/x-cfb" });
    mockFetch.mockResolvedValue(Buffer.from("x"));
    await run();
    expect(lastStatus()).toEqual({ ocrStatus: "OCR_UNSUPPORTED" });
  });
});
