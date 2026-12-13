// Cases (matters) and the retention trigger "case closed" (SYSTEM-DECISIONS D11).
//
// A case groups the documents of one piece of work: a dispute, a procurement, an investigation, a project. A retention policy whose trigger
// event is CASE_CLOSED starts its clock on the day the case is closed, so every document of the case is kept for the same period counted from
// the same day. Until then the document's clock is simply not started (disposalEligibleDate stays empty), exactly like an archive-triggered
// document that has not been archived.
//
// Rules, each pinned by a test:
//   * a document is in at most one case; a document in no case, or in an open one, has no case-closed clock;
//   * documents are added and removed only while the case is OPEN, so the clock never moves under a closed case without an explicit reopen;
//   * closing sets closed_at once and re-runs applyRetention for every document of the case (the one place eligibility is computed);
//   * reopening clears those clocks again, and is refused once any document of the case has an authorised disposal (that cannot be undone);
//   * a document the caller cannot read (ACL) can be neither added nor seen in the case, and a deleted document is never added;
//   * every change is audited.
//
// Reading needs retention:read; writing needs retention:manage. Tenant isolation is the row-level policy on `cases` plus an explicit
// tenant_id in every query.

import { z } from "zod";
import { QueryTypes, type Transaction } from "sequelize";
import { sequelize } from "../../infrastructure/database/index.js";
import { AppError } from "../../core/AppError.js";
import { AUDIT_EVENTS } from "../audit/auditEvents.js";
import { writeAuditLog } from "../audit/audit.service.js";
import { applyRetention } from "../retention/retentionEngine.js";
import { filterDocsByDetailAcl } from "../documents/documents.service.js";
import { runInTransaction } from "../../shared/transaction.js";
import { businessDate } from "../../shared/businessTime.js";

type CurrentUser = {
  userId: string;
  role: string;
  roles?: string[];
  tenantId: string;
  permissions?: string[];
};

/** The column widths of `cases`, which the frontend's form limits must equal. */
export const CASE_LIMITS = {
  reference: 60,
  title: 255,
  description: 4000,
  closureNote: 2000,
} as const;

/** The most documents one request may add; a case can hold any number, one call cannot send them all. */
export const MAX_DOCUMENTS_PER_REQUEST = 200;

const referenceSchema = z
  .string()
  .trim()
  .min(1)
  .max(CASE_LIMITS.reference)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/ -]*$/, "A case reference may use letters, digits, space and . _ / - only");

export const createCaseSchema = z.object({
  reference: referenceSchema.optional(),
  title: z.string().trim().min(1).max(CASE_LIMITS.title),
  description: z.string().trim().max(CASE_LIMITS.description).optional(),
  departmentId: z.string().guid().nullable().optional(),
  documentIds: z.array(z.string().guid()).max(MAX_DOCUMENTS_PER_REQUEST).optional(),
});

export const updateCaseSchema = z
  .object({
    title: z.string().trim().min(1).max(CASE_LIMITS.title).optional(),
    description: z.string().trim().max(CASE_LIMITS.description).nullable().optional(),
    departmentId: z.string().guid().nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "Nothing to change");

export const addDocumentsSchema = z.object({
  documentIds: z.array(z.string().guid()).min(1).max(MAX_DOCUMENTS_PER_REQUEST),
});

export const closeCaseSchema = z.object({
  closureNote: z.string().trim().max(CASE_LIMITS.closureNote).optional(),
});

export type CaseStatus = "OPEN" | "CLOSED";

export type CaseView = {
  id: string;
  reference: string;
  title: string;
  description: string | null;
  departmentId: string | null;
  departmentName: string | null;
  status: CaseStatus;
  openedBy: string;
  openedByName: string | null;
  openedAt: string;
  closedBy: string | null;
  closedByName: string | null;
  closedAt: string | null;
  closureNote: string | null;
  documentCount: number;
};

type CaseRow = {
  id: string;
  reference: string;
  title: string;
  description: string | null;
  department_id: string | null;
  department_name: string | null;
  status: CaseStatus;
  opened_by: string;
  opened_by_name: string | null;
  opened_at: Date;
  closed_by: string | null;
  closed_by_name: string | null;
  closed_at: Date | null;
  closure_note: string | null;
  document_count: string | number;
};

const iso = (d: Date | string | null): string | null => (d ? new Date(d).toISOString() : null);

function toView(row: CaseRow): CaseView {
  return {
    id: row.id,
    reference: row.reference,
    title: row.title,
    description: row.description,
    departmentId: row.department_id,
    departmentName: row.department_name,
    status: row.status,
    openedBy: row.opened_by,
    openedByName: row.opened_by_name,
    openedAt: iso(row.opened_at)!,
    closedBy: row.closed_by,
    closedByName: row.closed_by_name,
    closedAt: iso(row.closed_at),
    closureNote: row.closure_note,
    documentCount: Number(row.document_count),
  };
}

/** One row per case with the names and the document count the screens show. */
const CASE_SELECT = `
  SELECT c.id, c.reference, c.title, c.description, c.department_id, dep.name AS department_name, c.status,
         c.opened_by, COALESCE(NULLIF(TRIM(ou.first_name || ' ' || ou.last_name), ''), ou.email) AS opened_by_name, c.opened_at,
         c.closed_by, COALESCE(NULLIF(TRIM(cu.first_name || ' ' || cu.last_name), ''), cu.email) AS closed_by_name, c.closed_at, c.closure_note,
         (SELECT COUNT(*) FROM documents d WHERE d.case_id = c.id AND d.deleted_at IS NULL) AS document_count
    FROM cases c
    LEFT JOIN departments dep ON dep.id = c.department_id
    LEFT JOIN users ou ON ou.id = c.opened_by
    LEFT JOIN users cu ON cu.id = c.closed_by`;

async function loadCaseRow(tenantId: string, id: string, transaction?: Transaction): Promise<CaseRow> {
  const rows = await sequelize.query<CaseRow>(`${CASE_SELECT} WHERE c.tenant_id = :tenantId AND c.id = :id`, {
    replacements: { tenantId, id },
    type: QueryTypes.SELECT,
    transaction,
  });
  if (!rows[0]) throw new AppError(404, "ERR-CASE-NOT-FOUND", "Case not found");
  return rows[0];
}

/** The reference a new case gets when the caller names none: CASE-<business year>-<running number, 4 digits>. */
export function formatCaseReference(year: string, n: number): string {
  return `CASE-${year}-${String(n).padStart(4, "0")}`;
}

async function nextReference(tenantId: string, transaction?: Transaction): Promise<string> {
  const year = businessDate().slice(0, 4);
  const rows = await sequelize.query<{ n: string }>(
    "SELECT COUNT(*) AS n FROM cases WHERE tenant_id = :tenantId AND reference LIKE :prefix",
    { replacements: { tenantId, prefix: `CASE-${year}-%` }, type: QueryTypes.SELECT, transaction },
  );
  return formatCaseReference(year, Number(rows[0]?.n ?? 0) + 1);
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { name?: string; original?: { code?: string }; parent?: { code?: string } };
  return e?.name === "SequelizeUniqueConstraintError" || e?.original?.code === "23505" || e?.parent?.code === "23505";
}

async function assertDepartment(tenantId: string, departmentId: string | null | undefined, transaction?: Transaction): Promise<void> {
  if (!departmentId) return;
  const rows = await sequelize.query<{ id: string }>("SELECT id FROM departments WHERE id = :departmentId AND tenant_id = :tenantId", {
    replacements: { departmentId, tenantId },
    type: QueryTypes.SELECT,
    transaction,
  });
  if (!rows[0]) throw new AppError(422, "ERR-CASE-DEPARTMENT", "That department does not exist in this organisation");
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------------------------------------------------

export async function listCases(
  user: CurrentUser,
  query: { status?: string; q?: string; page?: number; limit?: number },
): Promise<{ data: CaseView[]; meta: { total: number; page: number; limit: number; totalPages: number } }> {
  const status = query.status === "OPEN" || query.status === "CLOSED" ? query.status : null;
  const q = (query.q ?? "").trim().slice(0, 100);
  const limit = Math.min(100, Math.max(1, Math.trunc(query.limit ?? 25)));
  const page = Math.max(1, Math.trunc(query.page ?? 1));
  const replacements = {
    tenantId: user.tenantId,
    status,
    like: q ? `%${q.replace(/[%_]/g, (m) => "!" + m)}%` : null,
    limit,
    offset: (page - 1) * limit,
  };
  const where = `c.tenant_id = :tenantId AND (:status::text IS NULL OR c.status = :status::text)
     AND (:like::text IS NULL OR c.reference ILIKE :like::text ESCAPE '!' OR c.title ILIKE :like::text ESCAPE '!')`;
  const [{ n }] = await sequelize.query<{ n: string }>(`SELECT COUNT(*) AS n FROM cases c WHERE ${where}`, {
    replacements,
    type: QueryTypes.SELECT,
  });
  const rows = await sequelize.query<CaseRow>(`${CASE_SELECT} WHERE ${where} ORDER BY c.status ASC, c.opened_at DESC LIMIT :limit OFFSET :offset`, {
    replacements,
    type: QueryTypes.SELECT,
  });
  const total = Number(n);
  return { data: rows.map(toView), meta: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) } };
}

export type CaseDocumentView = {
  id: string;
  title: string;
  documentName: string;
  status: string;
  retentionClass: string;
  disposalEligibleDate: string | null;
};

type CaseDocumentRow = {
  id: string;
  title: string;
  document_name: string;
  status: string;
  retention_class: string;
  disposal_eligible_date: Date | null;
};

/** The case with the documents the caller is allowed to read (a document they may not open is counted, not listed). */
export async function getCase(user: CurrentUser, id: string): Promise<CaseView & { documents: CaseDocumentView[] }> {
  const row = await loadCaseRow(user.tenantId, id);
  const docs = await sequelize.query<CaseDocumentRow>(
    `SELECT d.id, d.title, d.document_name, d.status, d.retention_class, d.disposal_eligible_date
       FROM documents d WHERE d.case_id = :id AND d.tenant_id = :tenantId AND d.deleted_at IS NULL ORDER BY d.title ASC`,
    { replacements: { id, tenantId: user.tenantId }, type: QueryTypes.SELECT },
  );
  const readable = await filterDocsByDetailAcl(user as Parameters<typeof filterDocsByDetailAcl>[0], docs);
  return {
    ...toView(row),
    documents: readable.map((d) => ({
      id: d.id,
      title: d.title,
      documentName: d.document_name,
      status: d.status,
      retentionClass: d.retention_class,
      disposalEligibleDate: iso(d.disposal_eligible_date),
    })),
  };
}

/** The case a document is in, for the document page; null when it is in none. The caller must be able to read the document. */
export async function getCaseOfDocument(user: CurrentUser, documentId: string): Promise<CaseView | null> {
  const found = await sequelize.query<{ id: string; case_id: string | null }>(
    "SELECT id, case_id FROM documents WHERE id = :documentId AND tenant_id = :tenantId AND deleted_at IS NULL",
    { replacements: { documentId, tenantId: user.tenantId }, type: QueryTypes.SELECT },
  );
  if (!found[0]) throw new AppError(404, "ERR-DOCUMENT-NOT-FOUND", "Document not found");
  const readable = await filterDocsByDetailAcl(user as Parameters<typeof filterDocsByDetailAcl>[0], found);
  if (readable.length === 0) throw new AppError(404, "ERR-DOCUMENT-NOT-FOUND", "Document not found");
  if (!found[0].case_id) return null;
  return toView(await loadCaseRow(user.tenantId, found[0].case_id));
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------------------------------------------------------------------

/** Check every id exists in the tenant, is not deleted, is readable by the caller and is in no other case; return the ids to link. */
async function assertDocumentsAddable(
  user: CurrentUser,
  caseId: string,
  documentIds: string[],
  transaction: Transaction,
): Promise<string[]> {
  const unique = [...new Set(documentIds)];
  const rows = await sequelize.query<{ id: string; title: string; case_id: string | null; deleted_at: Date | null }>(
    "SELECT id, title, case_id, deleted_at FROM documents WHERE id IN (:ids) AND tenant_id = :tenantId",
    { replacements: { ids: unique, tenantId: user.tenantId }, type: QueryTypes.SELECT, transaction },
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const missing = unique.filter((id) => !byId.has(id) || byId.get(id)!.deleted_at);
  const readable = await filterDocsByDetailAcl(
    user as Parameters<typeof filterDocsByDetailAcl>[0],
    rows.filter((r) => !r.deleted_at),
  );
  const readableIds = new Set(readable.map((r) => r.id));
  // A document the caller may not open is reported exactly like one that does not exist: no hint that it is there.
  const notFound = unique.filter((id) => missing.includes(id) || !readableIds.has(id));
  if (notFound.length > 0) {
    throw new AppError(404, "ERR-CASE-DOCUMENT-NOT-FOUND", `${notFound.length === 1 ? "A document was" : `${notFound.length} documents were`} not found`, {
      documentIds: notFound,
    });
  }
  const elsewhere = rows.filter((r) => r.case_id && r.case_id !== caseId);
  if (elsewhere.length > 0) {
    throw new AppError(
      409,
      "ERR-CASE-DOCUMENT-IN-OTHER-CASE",
      `${elsewhere.map((r) => `"${r.title}"`).join(", ")} ${elsewhere.length === 1 ? "is" : "are"} already in another case. A document belongs to one case at a time.`,
      { documentIds: elsewhere.map((r) => r.id) },
    );
  }
  return unique.filter((id) => byId.get(id)!.case_id !== caseId);
}

export async function createCase(user: CurrentUser, input: unknown): Promise<CaseView> {
  const data = createCaseSchema.parse(input);
  return runInTransaction(async (t) => {
    await assertDepartment(user.tenantId, data.departmentId, t);
    let id: string | null = null;
    let reference = data.reference ?? (await nextReference(user.tenantId, t));
    for (let attempt = 0; attempt < 5 && !id; attempt++) {
      try {
        const rows = await sequelize.query<{ id: string }>(
          `INSERT INTO cases (tenant_id, reference, title, description, department_id, opened_by)
           VALUES (:tenantId, :reference, :title, :description, :departmentId, :userId) RETURNING id`,
          {
            replacements: {
              tenantId: user.tenantId,
              reference,
              title: data.title,
              description: data.description || null,
              departmentId: data.departmentId ?? null,
              userId: user.userId,
            },
            type: QueryTypes.SELECT,
            transaction: t,
          },
        );
        id = rows[0].id;
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        // A reference the caller chose that is taken is theirs to change; a generated one is simply the next free number.
        if (data.reference) throw new AppError(409, "ERR-CASE-REFERENCE-TAKEN", `The reference ${data.reference} is already used by another case`);
        reference = formatCaseReference(businessDate().slice(0, 4), Number(reference.split("-").pop()) + 1);
      }
    }
    if (!id) throw new AppError(409, "ERR-CASE-REFERENCE-TAKEN", "Could not allocate a case reference; try again");
    if (data.documentIds?.length) {
      const toLink = await assertDocumentsAddable(user, id, data.documentIds, t);
      await linkDocuments(user, id, reference, toLink, t);
    }
    await writeAuditLog(
      {
        eventType: AUDIT_EVENTS.CASE_OPENED,
        tenantId: user.tenantId,
        userId: user.userId,
        userRole: user.role,
        actionDetails: { caseId: id, reference, title: data.title, documents: data.documentIds?.length ?? 0 },
      },
      t,
    );
    return toView(await loadCaseRow(user.tenantId, id, t));
  });
}

async function loadOpenCase(tenantId: string, id: string, t: Transaction, action: string): Promise<CaseRow> {
  // FOR UPDATE: two people closing, reopening or adding at once must not interleave.
  await sequelize.query("SELECT id FROM cases WHERE id = :id AND tenant_id = :tenantId FOR UPDATE", {
    replacements: { id, tenantId },
    type: QueryTypes.SELECT,
    transaction: t,
  });
  const row = await loadCaseRow(tenantId, id, t);
  if (row.status !== "OPEN") {
    throw new AppError(409, "ERR-CASE-CLOSED", `This case is closed, so you cannot ${action}. Reopen it first.`);
  }
  return row;
}

async function linkDocuments(user: CurrentUser, caseId: string, reference: string, documentIds: string[], t: Transaction): Promise<void> {
  if (documentIds.length === 0) return;
  await sequelize.query("UPDATE documents SET case_id = :caseId WHERE id IN (:ids) AND tenant_id = :tenantId", {
    replacements: { caseId, ids: documentIds, tenantId: user.tenantId },
    type: QueryTypes.UPDATE,
    transaction: t,
  });
  for (const documentId of documentIds) {
    await writeAuditLog(
      {
        eventType: AUDIT_EVENTS.CASE_DOCUMENT_ADDED,
        tenantId: user.tenantId,
        userId: user.userId,
        userRole: user.role,
        documentId,
        actionDetails: { caseId, reference },
      },
      t,
    );
  }
}

export async function updateCase(user: CurrentUser, id: string, input: unknown): Promise<CaseView> {
  const data = updateCaseSchema.parse(input);
  return runInTransaction(async (t) => {
    const before = await loadOpenCase(user.tenantId, id, t, "edit it");
    if (data.departmentId !== undefined) await assertDepartment(user.tenantId, data.departmentId, t);
    await sequelize.query(
      `UPDATE cases SET title = :title, description = :description, department_id = :departmentId, updated_at = NOW() WHERE id = :id AND tenant_id = :tenantId`,
      {
        replacements: {
          id,
          tenantId: user.tenantId,
          title: data.title ?? before.title,
          description: data.description === undefined ? before.description : data.description || null,
          departmentId: data.departmentId === undefined ? before.department_id : data.departmentId,
        },
        type: QueryTypes.UPDATE,
        transaction: t,
      },
    );
    await writeAuditLog(
      {
        eventType: AUDIT_EVENTS.CASE_UPDATED,
        tenantId: user.tenantId,
        userId: user.userId,
        userRole: user.role,
        actionDetails: { caseId: id, reference: before.reference, changed: Object.keys(data) },
      },
      t,
    );
    return toView(await loadCaseRow(user.tenantId, id, t));
  });
}

export async function addDocumentsToCase(user: CurrentUser, id: string, input: unknown): Promise<CaseView> {
  const { documentIds } = addDocumentsSchema.parse(input);
  return runInTransaction(async (t) => {
    const row = await loadOpenCase(user.tenantId, id, t, "add documents");
    const toLink = await assertDocumentsAddable(user, id, documentIds, t);
    await linkDocuments(user, id, row.reference, toLink, t);
    return toView(await loadCaseRow(user.tenantId, id, t));
  });
}

export async function removeDocumentFromCase(user: CurrentUser, id: string, documentId: string): Promise<CaseView> {
  return runInTransaction(async (t) => {
    const row = await loadOpenCase(user.tenantId, id, t, "remove documents");
    const changed = await sequelize.query<{ id: string }>(
      "UPDATE documents SET case_id = NULL WHERE id = :documentId AND case_id = :id AND tenant_id = :tenantId RETURNING id",
      { replacements: { documentId, id, tenantId: user.tenantId }, type: QueryTypes.SELECT, transaction: t },
    );
    if (changed.length === 0) throw new AppError(404, "ERR-CASE-DOCUMENT-NOT-FOUND", "That document is not in this case");
    await writeAuditLog(
      {
        eventType: AUDIT_EVENTS.CASE_DOCUMENT_REMOVED,
        tenantId: user.tenantId,
        userId: user.userId,
        userRole: user.role,
        documentId,
        actionDetails: { caseId: id, reference: row.reference },
      },
      t,
    );
    return toView(await loadCaseRow(user.tenantId, id, t));
  });
}

/** Re-run the retention engine for every live document of the case, so each one's clock starts (close) or clears (reopen). */
async function recomputeRetention(tenantId: string, caseId: string, t: Transaction): Promise<{ clocksStarted: number }> {
  const docs = await sequelize.query<{ id: string }>(
    "SELECT id FROM documents WHERE case_id = :caseId AND tenant_id = :tenantId AND deleted_at IS NULL ORDER BY id",
    { replacements: { caseId, tenantId }, type: QueryTypes.SELECT, transaction: t },
  );
  for (const d of docs) await applyRetention(d.id, t);
  const [{ n }] = await sequelize.query<{ n: string }>(
    "SELECT COUNT(*) AS n FROM documents WHERE case_id = :caseId AND tenant_id = :tenantId AND deleted_at IS NULL AND disposal_eligible_date IS NOT NULL",
    { replacements: { caseId, tenantId }, type: QueryTypes.SELECT, transaction: t },
  );
  return { clocksStarted: Number(n) };
}

export async function closeCase(user: CurrentUser, id: string, input: unknown): Promise<CaseView & { retentionClocksStarted: number }> {
  const { closureNote } = closeCaseSchema.parse(input ?? {});
  return runInTransaction(async (t) => {
    const row = await loadOpenCase(user.tenantId, id, t, "close it again");
    await sequelize.query(
      `UPDATE cases SET status = 'CLOSED', closed_at = NOW(), closed_by = :userId, closure_note = :note, updated_at = NOW()
        WHERE id = :id AND tenant_id = :tenantId`,
      { replacements: { id, tenantId: user.tenantId, userId: user.userId, note: closureNote || null }, type: QueryTypes.UPDATE, transaction: t },
    );
    const { clocksStarted } = await recomputeRetention(user.tenantId, id, t);
    await writeAuditLog(
      {
        eventType: AUDIT_EVENTS.CASE_CLOSED,
        tenantId: user.tenantId,
        userId: user.userId,
        userRole: user.role,
        previousState: "OPEN",
        newState: "CLOSED",
        actionDetails: { caseId: id, reference: row.reference, documents: Number(row.document_count), retentionClocksStarted: clocksStarted },
      },
      t,
    );
    return { ...toView(await loadCaseRow(user.tenantId, id, t)), retentionClocksStarted: clocksStarted };
  });
}

export async function reopenCase(user: CurrentUser, id: string): Promise<CaseView> {
  return runInTransaction(async (t) => {
    await sequelize.query("SELECT id FROM cases WHERE id = :id AND tenant_id = :tenantId FOR UPDATE", {
      replacements: { id, tenantId: user.tenantId },
      type: QueryTypes.SELECT,
      transaction: t,
    });
    const row = await loadCaseRow(user.tenantId, id, t);
    if (row.status !== "CLOSED") throw new AppError(409, "ERR-CASE-OPEN", "This case is already open");
    const [{ n }] = await sequelize.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM retention_applications ra INNER JOIN documents d ON d.id = ra.document_id
        WHERE d.case_id = :id AND d.tenant_id = :tenantId AND ra.disposal_authorised_at IS NOT NULL`,
      { replacements: { id, tenantId: user.tenantId }, type: QueryTypes.SELECT, transaction: t },
    );
    if (Number(n) > 0) {
      throw new AppError(
        409,
        "ERR-CASE-DISPOSAL-AUTHORISED",
        "Disposal has already been authorised for a document of this case, so the case can no longer be reopened",
      );
    }
    await sequelize.query(
      "UPDATE cases SET status = 'OPEN', closed_at = NULL, closed_by = NULL, closure_note = NULL, updated_at = NOW() WHERE id = :id AND tenant_id = :tenantId",
      { replacements: { id, tenantId: user.tenantId }, type: QueryTypes.UPDATE, transaction: t },
    );
    await recomputeRetention(user.tenantId, id, t);
    await writeAuditLog(
      {
        eventType: AUDIT_EVENTS.CASE_REOPENED,
        tenantId: user.tenantId,
        userId: user.userId,
        userRole: user.role,
        previousState: "CLOSED",
        newState: "OPEN",
        actionDetails: { caseId: id, reference: row.reference, wasClosedAt: iso(row.closed_at) },
      },
      t,
    );
    return toView(await loadCaseRow(user.tenantId, id, t));
  });
}
