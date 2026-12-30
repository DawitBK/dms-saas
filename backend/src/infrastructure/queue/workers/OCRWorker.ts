import { isAiConfigured } from "../../../modules/ai/llmClient.js";
import { Worker, Job, Queue } from "bullmq";
import { getRedis } from "../../cache/redis.js";
import { Document, DocumentVersion, OutboxEvent, initModels, connectDB } from "../../database/index.js";
import { logger } from "../../../core/logger.js";
import { config } from "../../../config/env.js";
import { createRecogniser, type Recognised } from "../../../shared/ocr.js";
import { fetchAndDecrypt } from "../../../modules/documents/documentCrypto.js";
import { extractOfficeText, officeKindOf, OfficeTextError } from "../../../modules/documents/officeText.js";
import { fileTypeFromBuffer } from "file-type";
import { enqueueWebsocketEvent } from "../outbox.js";
import { withWorkerTenantContext } from "../../../shared/workerTenantContext.js";
import { ocrProcessingDuration, recordOcrOutcome } from "../../metrics.js";
import { attachErrorLogger, reportJobFailure } from "../queues.js";

// documents has RLS with no unset-GUC escape valve (unlike document_versions,
// which has none at all) — a bare read/write here would silently touch 0 rows
// the day the DB role is switched to the restricted edams_app role. tenantId
// comes from the job payload (set by whoever enqueued it); older queued jobs
// from before this field existed fall back to running with no context,
// matching this worker's pre-fix behavior rather than crashing them.
async function emitOcrCompleted(documentId: string, ocrStatus: string, tenantId?: string): Promise<void> {
  try {
    const doc = tenantId
      ? await withWorkerTenantContext(tenantId, () => Document.findByPk(documentId, { attributes: ["departmentId", "tenantId"] }))
      : await Document.findByPk(documentId, { attributes: ["departmentId", "tenantId"] });
    await enqueueWebsocketEvent("DOCUMENT.OCR_COMPLETED", {
      documentId,
      ocrStatus,
      departmentId: (doc as any)?.departmentId ?? null,
      tenantId: (doc as any)?.tenantId ?? tenantId ?? "unknown",
    });
  } catch (err) {
    logger.error({ err, documentId }, "failed to enqueue OCR_COMPLETED websocket event");
  }
}

// PDF handling: digital PDFs carry a text layer pdfjs extracts directly (no
// OCR, no rasterizing); image-only scans are rendered page-by-page through
// `canvas` (node-canvas/Cairo) into the tesseract pipeline.
//
// FIX (root-caused 2026-08-28): this used to render through @napi-rs/canvas,
// whose native (Rust/Skia) renderer segfaults — a true OS-level crash, not a
// catchable JS exception — on PDFs using a CMYK axial-gradient shading (the
// `sh` operator against a ShadingType 2 /DeviceCMYK resource), which is
// exactly what real letterhead artwork commonly contains. Reproduced
// directly: the same PDF, same pdfjs-dist version, rendered cleanly once the
// canvas binding was swapped to `canvas` (node-canvas) instead. Since a
// segfault kills the process below the V8/libuv layer, no try/catch here or
// uncaughtException/unhandledRejection handler in main.ts/bin/worker.ts could
// ever have caught it — do not swap this back to @napi-rs/canvas.
const PDF_PAGE_MIN_CHARS = 50; // a page with less text layer than this is read as a picture
const PDF_MAX_TEXT_PAGES = 1000; // far past what the search index keeps (rag/chunk.ts MAX_CHUNKS)
// Guard against pathological page dimensions blowing up the rasterized
// canvas allocation (width*height*4 bytes) regardless of which native canvas
// library is in use.
const PDF_MAX_OCR_PIXELS = 30_000_000; // ~30MP, well above any print-quality A4/A3 page at scale 2

/**
 * Text of a PDF, page by page: the text layer where a page has one, recognition where it does not. A file may mix both (a typed
 * letter with a signed, scanned annex), so the choice is made for each page, not once for the file.
 */
export async function extractPdf(buffer: Buffer): Promise<{ text: string; confidence: number }> {
  const pdfjs: any = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    disableFontFace: true,
    isEvalSupported: false,
  }).promise;
  const reader = createRecogniser();

  try {
    const parts: string[] = [];
    let confidenceSum = 0;
    let counted = 0;
    let recognised = 0;
    let skipped = 0;
    const pages = Math.min(doc.numPages, PDF_MAX_TEXT_PAGES);
    for (let i = 1; i <= pages; i++) {
      const page = await doc.getPage(i);
      try {
        const tc = await page.getTextContent();
        const layer: string = tc.items.map((it: any) => it.str ?? "").join(" ");
        if (layer.replace(/\s+/g, "").length >= PDF_PAGE_MIN_CHARS) {
          // Digital text layer: exact extraction, not recognition.
          parts.push(layer);
          confidenceSum += 99;
          counted += 1;
          continue;
        }
        const viewport = page.getViewport({ scale: 2 });
        const width = Math.ceil(viewport.width);
        const height = Math.ceil(viewport.height);
        if (recognised >= config.OCR_MAX_PDF_PAGES || width * height > PDF_MAX_OCR_PIXELS) {
          skipped += 1;
          if (layer.trim()) parts.push(layer);
          continue;
        }
        const { createCanvas } = await import("canvas");
        const canvas = createCanvas(width, height);
        const canvasContext = canvas.getContext("2d");
        await page.render({ canvasContext, viewport, canvas } as any).promise;
        const result = await reader.read(canvas.toBuffer("image/png"));
        recognised += 1;
        parts.push(result.text.trim() ? result.text : layer);
        // A blank page says nothing about how well the file was read.
        if (result.text.trim()) {
          confidenceSum += result.confidence;
          counted += 1;
        }
      } finally {
        page.cleanup();
      }
    }
    if (skipped > 0 || doc.numPages > pages) {
      logger.warn(
        { pages: doc.numPages, recognised, skipped, maxRecognised: config.OCR_MAX_PDF_PAGES },
        "pdf only partly read: some pages are not searchable",
      );
    }
    return { text: parts.join("\n\n").trim(), confidence: counted > 0 ? confidenceSum / counted : 0 };
  } finally {
    await reader.close();
    await doc.destroy();
  }
}

async function readImage(buffer: Buffer): Promise<Recognised> {
  const reader = createRecogniser();
  try {
    return await reader.read(buffer);
  } finally {
    await reader.close();
  }
}

export async function createOCRWorker() {
  const connection = getRedis();
  if (!connection) return;

  const worker = new Worker(
    "OCR_PROCESSING",
    async (job: Job) => {
      const { documentId, versionId, tenantId, correlationId, skipAi } = job.data;
      const logCtx = { documentId, versionId, correlationId };
      logger.info(logCtx, "starting ocr processing");
      const stopTimer = ocrProcessingDuration.startTimer();
      // Same fallback as emitOcrCompleted above: wrap DB writes in tenant
      // context when the job carries one, run unwrapped otherwise.
      const inTenantCtx = <T>(fn: () => Promise<T>): Promise<T> =>
        tenantId ? withWorkerTenantContext(tenantId, fn) : fn();

      try {
        const version = await DocumentVersion.findByPk(versionId);
        if (!version) throw new Error("Document version not found");
        await inTenantCtx(() => Document.update({ ocrStatus: "PROCESSING" }, { where: { id: documentId } }));

        // Decrypt the document from storage (handles both local and MinIO backends)
        const plaintextBuffer = await fetchAndDecrypt(version.storageKey, versionId);

        // Detect actual MIME type from content (not from version.mimeType which could be spoofed)
        const detected = await fileTypeFromBuffer(plaintextBuffer);
        const mime = detected?.mime ?? version.mimeType ?? "application/octet-stream";
        const officeKind = officeKindOf(detected?.mime, version.mimeType, version.originalFilename);

        let text: string;
        let confidence: number;

        if (mime === "application/pdf") {
          // Digital PDFs: exact text-layer extraction. Image-only scans:
          // rasterize (capped page count) into the tesseract pipeline.
          ({ text, confidence } = await extractPdf(plaintextBuffer));
        } else if (mime.startsWith("image/")) {
          ({ text, confidence } = await readImage(plaintextBuffer));
        } else if (officeKind) {
          try {
            const read = await extractOfficeText(plaintextBuffer, officeKind);
            text = read.text;
            if (read.cut) logger.warn(logCtx, "office file has more text than is kept; the end was not read");
          } catch (error) {
            if (!(error instanceof OfficeTextError)) throw error;
            // The file itself is the problem (damaged, protected, too large), so a retry or an admin alert would not help. FAILED says on the
            // document page that no text was extracted.
            logger.warn({ ...logCtx, problem: error.problem, reason: error.message }, "office file could not be read");
            await recordOcrOutcome("failed");
            stopTimer({ outcome: "failed" });
            await inTenantCtx(() => Document.update({ ocrStatus: "FAILED" }, { where: { id: documentId } }));
            await emitOcrCompleted(documentId, "FAILED", tenantId);
            return;
          }
          // Exact text, like a PDF's text layer. A sound file with no text in it (only pictures, say) goes to the OCR review list
          // (LOW_CONFIDENCE) instead of counting as read.
          confidence = text ? 99 : 0;
        } else {
          logger.warn({ ...logCtx, mime }, "unsupported MIME type for OCR — skipping");
          await recordOcrOutcome("unsupported");
          stopTimer({ outcome: "unsupported" });
          await inTenantCtx(() => Document.update({ ocrStatus: "OCR_UNSUPPORTED" }, { where: { id: documentId } }));
          await emitOcrCompleted(documentId, "OCR_UNSUPPORTED", tenantId);
          return;
        }

        const finalOcrStatus = confidence < 70 ? "LOW_CONFIDENCE" : "COMPLETED";
        await recordOcrOutcome(finalOcrStatus === "LOW_CONFIDENCE" ? "low_confidence" : "completed");
        stopTimer({ outcome: finalOcrStatus === "LOW_CONFIDENCE" ? "low_confidence" : "completed" });
        await inTenantCtx(async () => {
          // document_versions carries no RLS (unlike documents), so this write
          // doesn't strictly need tenant context — grouped here anyway since
          // it's a fast, adjacent write with nothing slow in between.
          await version.update({ extractedText: text });
          await Document.update(
            {
              ocrStatus: finalOcrStatus,
              ocrConfidenceScore: confidence,
            },
            { where: { id: documentId } }
          );
          // The index entry made at upload time has no text yet: this job had not run. Index again now that there is some, unless the document
          // was deleted meanwhile (indexing it would bring it back into Search). The passages index (modules/rag) needs no event: its periodic
          // pass reads the latest version's saved text.
          const current = await Document.findByPk(documentId, { attributes: ["deletedAt", "tenantId"] });
          if (current && !current.deletedAt) {
            await OutboxEvent.create({
              documentId,
              type: "SEARCH_INDEX_UPSERT",
              channel: "SEARCH_INDEX",
              payload: JSON.stringify({ documentId, tenantId: current.tenantId }),
            });
          }
        });
        await emitOcrCompleted(documentId, finalOcrStatus, tenantId);

        // Enqueue AI jobs if API key is configured and text is sufficient
        // Same provider test the on-demand routes use (llmClient.resolveProvider): any of the four
        // supported providers, not only the Anthropic keys.
        // skipAi: a backfill of old files must not send them all to the AI provider.
        if (!skipAi && isAiConfigured() && text && text.trim().length >= 50) {
          const redis = getRedis();
          if (redis) {
            const aiQueue = new Queue("AI_PROCESSING", { connection: redis });
            attachErrorLogger(aiQueue, "AI_PROCESSING");
            // FIX: no jobId meant a retried OCR job that had already reached
            // this point on a prior attempt would enqueue duplicate AI jobs
            // — double AI-provider spend and duplicate DOCUMENT_UPDATED
            // audit rows. jobId is deterministic per (document, version,
            // operation), matching the dedupe pattern OCR/SEARCH_INDEX
            // already use in outbox.ts.
            await Promise.all([
              aiQueue.add(
                "summarize",
                { documentId, versionId, tenantId, correlationId, operation: "AI_SUMMARIZE" },
                { jobId: `${versionId}:summarize` },
              ),
              aiQueue.add(
                "extract",
                { documentId, versionId, tenantId, correlationId, operation: "AI_EXTRACT_METADATA" },
                { jobId: `${versionId}:extract` },
              ),
            ]);
            await aiQueue.close();
          }
        }

        logger.info({ ...logCtx, confidence, mime }, "ocr processing completed");
      } catch (error) {
        await recordOcrOutcome("failed");
        stopTimer({ outcome: "failed" });
        logger.error({ error, ...logCtx }, "ocr processing failed");
        await inTenantCtx(() => Document.update({ ocrStatus: "FAILED" }, { where: { id: documentId } }));
        await emitOcrCompleted(documentId, "FAILED", tenantId);
        throw error;
      }
    },
    { connection }
  );

  worker.on("failed", (job, err) => {
    logger.error({ jobId: job?.id, err, correlationId: job?.data?.correlationId }, "ocr worker job failed");
    reportJobFailure("OCR_PROCESSING", err, job?.id);
  });
  // The actual crash fix — see queues.ts's attachErrorLogger for why this is
  // not optional. This exact gap took the whole API process down mid-OCR-job.
  attachErrorLogger(worker, "OCR_PROCESSING");

  // Drain the backlog that accumulated while PDF OCR was unimplemented:
  // every PDF hit the old "mark PDF_PENDING and return" branch, and those
  // rows have no outbox/queue entry left to retry them. Re-enqueue once at
  // worker boot (deterministic jobIds make repeat boots idempotent).
  void (async () => {
    try {
      // startWorkers() runs BEFORE initModels()/connectDB() in bootstrap()
      // (main.ts), so without this the very first thing this sweep touches is
      // an uninitialized model and Sequelize throws "Cannot convert undefined
      // or null to object" out of Model.findAll. It was caught and logged as
      // "will retry next worker boot" — but every boot has the same ordering,
      // so the backlog was never actually drained on any of them. Both calls
      // are idempotent (socket.ts does the same for the same reason).
      initModels();
      await connectDB();
      const pending = await Document.findAll({
        where: { ocrStatus: "PDF_PENDING" },
        attributes: ["id", "latestVersionId"],
        limit: 500,
      });
      if (pending.length === 0) return;
      const queue = new Queue("OCR_PROCESSING", { connection });
      attachErrorLogger(queue, "OCR_PROCESSING");
      for (const doc of pending) {
        if (!doc.latestVersionId) continue;
        await queue.add(
          "ocr",
          { documentId: doc.id, versionId: doc.latestVersionId },
          { jobId: `${doc.latestVersionId}:pdf-pending-requeue` },
        );
      }
      await queue.close();
      logger.info({ count: pending.length }, "requeued PDF_PENDING documents for OCR");
    } catch (err) {
      logger.warn({ err }, "PDF_PENDING requeue sweep failed (will retry next worker boot)");
    }
  })();

  return worker;
}
