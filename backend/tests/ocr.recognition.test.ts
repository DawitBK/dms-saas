// Reading scans (2026-12-27). A language file that could not be downloaded used to end the whole worker process: tesseract.js throws
// from inside a message handler unless it is given an errorHandler, and its createWorker promise then never settles. And Amharic scans
// came out as noise, because pages were read with English only and the language guessed from the result.
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const mockCreateWorker = jest.fn();
jest.mock("tesseract.js", () => ({ createWorker: (...a: unknown[]) => mockCreateWorker(...a) }));
jest.mock("sharp", () => () => {
  const chain = { grayscale: () => chain, normalize: () => chain, sharpen: () => chain, toBuffer: async () => Buffer.from("page") };
  return chain;
});

import { config } from "../src/config/env.js";
import { createRecogniser, ocrImage } from "../src/shared/ocr.js";

const worker = () => ({
  recognize: jest.fn(async () => ({ data: { text: "Fire extinguishers are checked twice a year.", confidence: 90 } })),
  terminate: jest.fn(async () => undefined),
});

describe("text recognition", () => {
  beforeAll(async () => {
    (config as { OCR_DATA_DIR: string }).OCR_DATA_DIR = await mkdtemp(path.join(tmpdir(), "ocr-"));
    for (const lang of ["eng", "amh"]) await writeFile(path.join(config.OCR_DATA_DIR, `${lang}.traineddata`), "data");
  });
  beforeEach(() => mockCreateWorker.mockReset());

  it("reads English and Amharic together, with one tesseract worker for all the pages", async () => {
    const w = worker();
    mockCreateWorker.mockResolvedValue(w);
    const reader = createRecogniser();
    await reader.read(Buffer.from("1"));
    await reader.read(Buffer.from("2"));
    await reader.close();
    expect(mockCreateWorker).toHaveBeenCalledTimes(1);
    expect(mockCreateWorker.mock.calls[0]![0]).toEqual(["eng", "amh"]);
    expect(w.terminate).toHaveBeenCalledTimes(1);
  });

  it("turns a load failure into a rejection instead of a crash or a hang", async () => {
    // What the library does: report through errorHandler and leave its own promise pending.
    mockCreateWorker.mockImplementation((_langs, _oem, options: { errorHandler: (e: unknown) => void }) => {
      setImmediate(() => options.errorHandler("Network error"));
      return new Promise(() => undefined);
    });
    await expect(createRecogniser().read(Buffer.from("1"))).rejects.toThrow("text recognition failed: Network error");
    await expect(ocrImage(Buffer.from("1"))).resolves.toBe("");
  });

  it("fails that file only when the language data cannot be downloaded", async () => {
    const dir = config.OCR_DATA_DIR;
    (config as { OCR_DATA_DIR: string }).OCR_DATA_DIR = await mkdtemp(path.join(tmpdir(), "ocr-empty-"));
    const fetched = jest.spyOn(global, "fetch").mockResolvedValue(new Response("no", { status: 403 }));
    await expect(createRecogniser().read(Buffer.from("1"))).rejects.toThrow("HTTP 403");
    expect(mockCreateWorker).not.toHaveBeenCalled();
    fetched.mockRestore();
    (config as { OCR_DATA_DIR: string }).OCR_DATA_DIR = dir;
  });
});
