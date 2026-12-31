import { AppError } from "../../core/AppError.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AuditListQuery = {
  skip: number;
  take: number;
  eventType?: string;
  documentId?: string;
  q?: string;
};

/**
 * Parse and validate GET /audit query filters. Ensures `documentId` on
 * per-document audit tabs narrows results to that document instead of
 * returning the whole tenant's log.
 */
export function parseAuditListQuery(query: Record<string, unknown>): AuditListQuery {
  const skip = query.skip !== undefined ? Number(query.skip) : 0;
  const take = query.take !== undefined ? Math.min(Number(query.take), 100) : 100;
  const eventType = query.eventType ? String(query.eventType) : undefined;
  const rawDocId = query.documentId !== undefined ? String(query.documentId).trim() : "";
  if (rawDocId && !UUID_RE.test(rawDocId)) {
    throw new AppError(400, "ERR-INVALID-INPUT", "documentId must be a valid UUID");
  }
  const documentId = rawDocId || undefined;
  const rawQ = query.q ? String(query.q).trim() : "";
  const q = rawQ || undefined;
  return { skip, take, eventType, documentId, q };
}
