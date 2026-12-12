// Mailbox and watched-folder intake: turning one arrived file into one document, exactly once.
//
// Everything a poller finds goes through fileIntakeFile. It is the only place that talks to the ledger (intake_items) and to createDocument, so
// the guarantees below hold for a folder and a mailbox alike:
//   * Exactly once. The ledger row is CLAIMED before the document is made; its unique key (source_id, origin_key) lets one worker win, so a file
//     dropped twice, a message delivered twice or two workers polling at once cannot file it twice. The document and the FILED mark are written
//     in ONE transaction, so a crash can never leave a document without its mark (which would file it again after the claim went stale).
//   * The same checks as an upload. createDocument does the virus scan, quota, MIME and PDF checks, ACL and audit; intake bypasses none of them.
//     It adds one: a PDF with no end-of-file marker (cut off midway) is rejected, because pdf-lib loads such a file without complaint and nobody
//     is watching a folder or a mailbox to notice. The document is filed AS the source's owner account, who must be allowed to file into the department.
//   * Nothing is ever lost. A file a source cannot file for a reason that is the file's own (unsupported format, damaged PDF, a virus, too big) is
//     REJECTED with the reason; for any reason that is the source's or the server's (the owner lost access, the department was deactivated, the
//     database is down) the item is left exactly where it was and retried on the next poll.

import crypto from "node:crypto";
import { QueryTypes } from "sequelize";
import { sequelize } from "../../infrastructure/database/index.js";
import { AppError } from "../../core/AppError.js";
import { config } from "../../config/env.js";
import { logger } from "../../core/logger.js";
import { withWorkerTenantContext } from "../../shared/workerTenantContext.js";
import { createDocument } from "../documents/documents.service.js";
import { rolesAndPermissions } from "../approvals/delegation.service.js";
import { safeFileName, titleFromName } from "./intakeConfig.js";

export type IntakeSource = {
  id: string;
  tenantId: string;
  name: string;
  kind: "FOLDER" | "MAILBOX";
  enabled: boolean;
  departmentId: string;
  documentTypeId: string;
  folderPath: string | null;
  securityClassification: "PUBLIC" | "INTERNAL" | "CONFIDENTIAL" | "RESTRICTED";
  ownerUserId: string;
  createdBy: string;
  config: Record<string, unknown>;
};

/** Where a source files, resolved once per poll from the department and the document type. */
export type IntakeTarget = {
  departmentId: string;
  departmentCode: string;
  documentTypeCode: string;
  retentionClass: string;
  owner: { userId: string; role: string; roles: string[]; tenantId: string; permissions: string[] };
};

/** One arrived file, as a poller hands it over. */
export type IntakeFile = {
  /** Identifies this file within the source for ever: the ledger's key. */
  originKey: string;
  name: string;
  buffer: Buffer;
  mimeType: string;
  /** Overrides the title that would be made from the name. */
  title?: string;
  description?: string;
  /** Set for a message attachment: the e-mail's Message-ID. */
  externalReference?: string;
  documentDate?: Date;
};

export type FileOutcome =
  | { status: "FILED"; documentId: string; note?: string }
  | { status: "DUPLICATE"; reason: string }
  | { status: "REJECTED"; reason: string }
  /** Already handled (filed from this very origin, or another worker holds it): nothing to do and nothing to move. */
  | { status: "SKIPPED" }
  /** Left where it is; tried again on the next poll. `sourceLevel` = the cause is the source's or the server's, so the poll should stop. */
  | { status: "RETRY"; reason: string; sourceLevel: boolean };

export const sha256Hex = (buffer: Buffer) => crypto.createHash("sha256").update(buffer).digest("hex");

/** How a poller identifies "the same file": by what it holds (a drop folder, where a rescan has a new name) or by where it came from (a message). */
export type DedupeMode = "BY_CONTENT" | "BY_ORIGIN";

/**
 * Problems that belong to the file itself: it is the wrong kind, damaged, locked, too big or infected, and the same file will fail the same way
 * on every attempt. (documentValidation.ts, mimeValidation.ts, the virus scanner and documents.service.ts own these codes.)
 */
const FILE_PROBLEM_CODES = new Set([
  "ERR-FORMAT-UNSUPPORTED",
  "ERR-FORMAT-INVALID",
  "ERR-FILE-ENCRYPTED",
  "ERR-FILESIZE-EXCEEDED",
  "ERR-FILENAME-TOO-LONG",
  "ERR-FILE-MISSING",
  "ERR-MIME-MISMATCH",
  "MIME_NOT_ALLOWED",
  "ERR-AV-THREAT-DETECTED",
]);

/**
 * Answers an upload can give that are NOT the file's fault, so the item is kept and retried: the scanner is down (503) and the organisation is
 * out of storage (413: the same file succeeds once space is freed). Listed so no wording heuristic below can ever turn them into a rejection.
 */
const SOURCE_PROBLEM_CODES = new Set(["ERR-AV-UNAVAILABLE", "STORAGE_QUOTA_EXCEEDED"]);

export function isFileProblem(err: unknown): err is AppError {
  if (!(err instanceof AppError)) return false;
  if (SOURCE_PROBLEM_CODES.has(err.code)) return false;
  if (FILE_PROBLEM_CODES.has(err.code)) return true;
  // Other content answers (a damaged PDF, a mismatching extension) come under several codes; the shared trait is a 415/422 about the content,
  // never a permission, scope or conflict answer.
  return (err.statusCode === 422 || err.statusCode === 415) && /virus|infect|malware|mime|content|format|extension|encrypt|corrupt|empty/i.test(`${err.code} ${err.message}`);
}

/** The owner account and the department / type the source files into. Throws a plain Error (a source-level problem) when anything is missing. */
export async function loadTarget(source: IntakeSource): Promise<IntakeTarget> {
  return withWorkerTenantContext(source.tenantId, async () => {
    const rows = await sequelize.query<{ dept_code: string; dept_active: boolean; type_code: string; type_active: boolean; retention: string }>(
      `SELECT d.code AS dept_code, d.is_active AS dept_active, dt.code AS type_code, dt.is_active AS type_active, dt.default_retention_class AS retention
         FROM departments d, document_types dt
        WHERE d.id = :departmentId AND d.tenant_id = :tenantId AND dt.id = :documentTypeId AND dt.tenant_id = :tenantId`,
      { replacements: { departmentId: source.departmentId, documentTypeId: source.documentTypeId, tenantId: source.tenantId }, type: QueryTypes.SELECT },
    );
    const row = rows[0];
    if (!row) throw new Error("The department or the document type of this source no longer exists");
    if (!row.dept_active) throw new Error("The department of this source is deactivated");
    if (!row.type_active) throw new Error("The document type of this source is deactivated");
    const ownerRows = await sequelize.query<{ id: string }>(
      `SELECT u.id FROM users u JOIN user_tenants ut ON ut.user_id = u.id AND ut.tenant_id = :tenantId
        WHERE u.id = :ownerId AND u.is_active = TRUE AND u.deleted_at IS NULL`,
      { replacements: { ownerId: source.ownerUserId, tenantId: source.tenantId }, type: QueryTypes.SELECT },
    );
    if (ownerRows.length === 0) throw new Error("The account this source files as is no longer an active member of the organisation");
    const { roles, permissions } = await rolesAndPermissions(source.ownerUserId, source.tenantId);
    return {
      departmentId: source.departmentId,
      departmentCode: row.dept_code,
      documentTypeCode: row.type_code,
      retentionClass: row.retention,
      owner: { userId: source.ownerUserId, role: roles[0] ?? "EMPLOYEE", roles, tenantId: source.tenantId, permissions: [...permissions] },
    };
  });
}

type Existing = { status: string; name: string; document_id: string | null };

async function lookupExisting(source: IntakeSource, originKey: string): Promise<Existing | null> {
  const rows = await withWorkerTenantContext(source.tenantId, () =>
    sequelize.query<Existing>("SELECT status, name, document_id FROM intake_items WHERE source_id = :sourceId AND origin_key = :originKey", {
      replacements: { sourceId: source.id, originKey },
      type: QueryTypes.SELECT,
    }),
  );
  return rows[0] ?? null;
}

async function setLedger(
  source: IntakeSource,
  originKey: string,
  patch: { status: "FILED" | "DUPLICATE" | "REJECTED" | "FAILED"; reason?: string | null; documentId?: string | null; bumpAttempts?: boolean },
): Promise<void> {
  await withWorkerTenantContext(source.tenantId, () =>
    sequelize.query(
      `UPDATE intake_items SET status = :status, reason = :reason, document_id = :documentId, updated_at = NOW(),
              attempts = attempts + :bump
        WHERE source_id = :sourceId AND origin_key = :originKey`,
      {
        replacements: {
          status: patch.status, reason: patch.reason ? patch.reason.slice(0, 2000) : null, documentId: patch.documentId ?? null,
          bump: patch.bumpAttempts ? 1 : 0, sourceId: source.id, originKey,
        },
        type: QueryTypes.UPDATE,
      },
    ),
  );
}

/** Take the ledger row for this file. Returns the attempts so far, or null when it is already filed, rejected, or held by another worker. */
async function claim(source: IntakeSource, file: IntakeFile, sha: string): Promise<{ attempts: number } | null> {
  const rows = await withWorkerTenantContext(source.tenantId, () =>
    sequelize.query<{ attempts: number }>(
      `INSERT INTO intake_items (tenant_id, source_id, origin_key, name, status, size_bytes, sha256)
       VALUES (:tenantId, :sourceId, :originKey, :name, 'CLAIMED', :size, :sha)
       ON CONFLICT (source_id, origin_key) DO UPDATE
          SET status = 'CLAIMED', claimed_at = NOW(), updated_at = NOW(), name = EXCLUDED.name,
              attempts = intake_items.attempts + CASE WHEN intake_items.status = 'CLAIMED' THEN 1 ELSE 0 END
        WHERE intake_items.status = 'FAILED'
           OR (intake_items.status = 'CLAIMED' AND intake_items.claimed_at < NOW() - INTERVAL '10 minutes')
       RETURNING attempts`,
      {
        replacements: { tenantId: source.tenantId, sourceId: source.id, originKey: file.originKey, name: file.name.slice(0, 500), size: file.buffer.length, sha },
        type: QueryTypes.SELECT,
      },
    ),
  );
  return rows[0] ?? null;
}

/** Record the outcome of a file that could not be filed; the ledger row is released (FAILED) or closed (REJECTED). */
async function failed(source: IntakeSource, file: IntakeFile, err: unknown, attempts: number): Promise<FileOutcome> {
  if (isFileProblem(err)) {
    await setLedger(source, file.originKey, { status: "REJECTED", reason: err.message });
    return { status: "REJECTED", reason: err.message };
  }
  const message = err instanceof Error ? err.message : String(err);
  // Not the file's fault. A permission, scope, conflict or availability answer is the source's or the server's: release the item untouched
  // (no attempt counted) and let the poll stop. Anything unexpected counts an attempt, and a file that keeps failing that way is rejected
  // rather than blocking the source for ever.
  const known = err instanceof AppError;
  if (!known && attempts + 1 >= config.INTAKE_MAX_ATTEMPTS) {
    const reason = `Gave up after ${attempts + 1} attempts: ${message}`;
    await setLedger(source, file.originKey, { status: "REJECTED", reason, bumpAttempts: true });
    return { status: "REJECTED", reason };
  }
  await setLedger(source, file.originKey, { status: "FAILED", reason: message, bumpAttempts: !known });
  return { status: "RETRY", reason: message, sourceLevel: true };
}

export const PDF_INCOMPLETE_REASON = "The PDF is incomplete or damaged (it has no end-of-file marker), so it was not filed. Copy or send it again";

/**
 * A PDF that stops short: a copy cut off midway, a download that never finished, a scan the scanner abandoned. Every real PDF ends with %%EOF
 * (readers tolerate padding after it, so the last 2 KB are searched, not the last bytes). An upload's own check loads the file with pdf-lib,
 * which accepts such a file without complaint, and a person uploading by hand sees the broken page at once; nobody is watching an intake folder,
 * so the check is made here, before the document exists, and the file is rejected with a reason the owner is told.
 */
export function pdfIsIncomplete(buffer: Buffer): boolean {
  return buffer.subarray(Math.max(0, buffer.length - 2048)).indexOf("%%EOF") === -1;
}

/** A multer-shaped file, which is what createDocument reads. */
function asUpload(file: IntakeFile): Express.Multer.File {
  return {
    fieldname: "file",
    originalname: safeFileName(file.name),
    encoding: "7bit",
    mimetype: file.mimeType,
    size: file.buffer.length,
    buffer: file.buffer,
    destination: "",
    filename: safeFileName(file.name),
    path: "",
    stream: undefined as never,
  };
}

/**
 * File one arrived file. See the header for the guarantees. The caller moves or marks the original according to the outcome.
 */
export async function fileIntakeFile(source: IntakeSource, target: IntakeTarget, file: IntakeFile, mode: DedupeMode): Promise<FileOutcome> {
  const sha = sha256Hex(file.buffer);
  const taken = await claim(source, file, sha);
  if (!taken) {
    const existing = await lookupExisting(source, file.originKey);
    if (!existing) return { status: "SKIPPED" };
    if (existing.status === "CLAIMED") return { status: "SKIPPED" }; // another worker is on it
    if (mode === "BY_CONTENT") {
      // The same bytes were handled before. A leftover of this very file (its move failed last time) is simply finished; a different name is a
      // second copy of something already filed.
      if (existing.status === "FILED" && existing.name === file.name && existing.document_id) return { status: "FILED", documentId: existing.document_id };
      if (existing.status === "FILED" || existing.status === "DUPLICATE") return { status: "DUPLICATE", reason: `Same content as "${existing.name}", which was already filed` };
      if (existing.status === "REJECTED") return { status: "REJECTED", reason: "The same content was rejected before" };
    }
    return { status: "SKIPPED" };
  }

  // The retry that reached the limit: stop here instead of trying again.
  if (taken.attempts >= config.INTAKE_MAX_ATTEMPTS) {
    const reason = `Gave up after ${taken.attempts} attempts`;
    await setLedger(source, file.originKey, { status: "REJECTED", reason });
    return { status: "REJECTED", reason };
  }

  if (file.mimeType === "application/pdf" && pdfIsIncomplete(file.buffer)) {
    const reason = PDF_INCOMPLETE_REASON;
    await setLedger(source, file.originKey, { status: "REJECTED", reason });
    return { status: "REJECTED", reason };
  }

  const input = {
    title: file.title ?? titleFromName(file.name, "Received item"),
    departmentId: target.departmentId,
    documentTypeCode: target.documentTypeCode,
    organisationUnit: target.departmentCode,
    securityClassification: source.securityClassification,
    retentionClass: target.retentionClass,
    source: source.kind === "FOLDER" ? "SCANNER" : "EMAIL",
    description: file.description,
    externalReference: file.externalReference?.slice(0, 200),
    originatingSystem: `Intake: ${source.name}`.slice(0, 100),
    documentDate: file.documentDate,
    folderPath: source.folderPath ?? undefined,
  };

  try {
    // The document and the FILED mark are one transaction: both happen or neither does.
    const result = await withWorkerTenantContext(source.tenantId, async () => {
      const created = (await createDocument(input, asUpload(file), target.owner)) as { id: string; duplicateOf?: string | null; duplicateOfTitle?: string | null };
      const note = created.duplicateOf ? `Filed; the same content already exists as "${created.duplicateOfTitle ?? created.duplicateOf}"` : null;
      await sequelize.query(
        `UPDATE intake_items SET status = 'FILED', document_id = :documentId, reason = :note, updated_at = NOW()
          WHERE source_id = :sourceId AND origin_key = :originKey`,
        { replacements: { documentId: created.id, note, sourceId: source.id, originKey: file.originKey }, type: QueryTypes.UPDATE },
      );
      return { documentId: created.id, note: note ?? undefined };
    });
    return { status: "FILED", ...result };
  } catch (err) {
    logger.warn({ err, sourceId: source.id, name: file.name }, "intake: could not file an item");
    return failed(source, file, err, taken.attempts);
  }
}

/** A file the poller already knows it cannot file (an unsupported format, too large to read): recorded as rejected without trying. */
export async function rejectIntakeFile(source: IntakeSource, file: Pick<IntakeFile, "originKey" | "name"> & { size?: number }, reason: string): Promise<FileOutcome> {
  await withWorkerTenantContext(source.tenantId, () =>
    sequelize.query(
      `INSERT INTO intake_items (tenant_id, source_id, origin_key, name, status, reason, size_bytes)
       VALUES (:tenantId, :sourceId, :originKey, :name, 'REJECTED', :reason, :size)
       ON CONFLICT (source_id, origin_key) DO UPDATE SET status = 'REJECTED', reason = EXCLUDED.reason, updated_at = NOW()
        WHERE intake_items.status IN ('FAILED', 'CLAIMED')`,
      {
        replacements: { tenantId: source.tenantId, sourceId: source.id, originKey: file.originKey, name: file.name.slice(0, 500), reason, size: file.size ?? null },
        type: QueryTypes.INSERT,
      },
    ),
  );
  return { status: "REJECTED", reason };
}

/** What one poll of one source did. The service turns it into the source's status line and the notices. */
export type PollResult = {
  /** Items looked at (files in the folder, attachments in the messages). */
  seen: number;
  filed: number;
  duplicates: number;
  rejected: number;
  /** Left where they are for the next poll. */
  retried: number;
  /** Not ours to touch now (another worker holds them, or already finished). */
  skipped: number;
  rejectedItems: Array<{ name: string; reason: string }>;
  filedDocumentIds: string[];
  /** Set when a source-level problem ended the poll early (the owner lost access, the scanner is down...). */
  stopped: string | null;
};

export const newPollResult = (): PollResult => ({
  seen: 0, filed: 0, duplicates: 0, rejected: 0, retried: 0, skipped: 0, rejectedItems: [], filedDocumentIds: [], stopped: null,
});

/** Add one outcome to the running result. */
export function tally(result: PollResult, name: string, outcome: FileOutcome): void {
  result.seen++;
  switch (outcome.status) {
    case "FILED":
      result.filed++;
      result.filedDocumentIds.push(outcome.documentId);
      break;
    case "DUPLICATE":
      result.duplicates++;
      break;
    case "REJECTED":
      result.rejected++;
      result.rejectedItems.push({ name, reason: outcome.reason });
      break;
    case "RETRY":
      result.retried++;
      if (outcome.sourceLevel && !result.stopped) result.stopped = outcome.reason;
      break;
    case "SKIPPED":
      result.skipped++;
      break;
  }
}
