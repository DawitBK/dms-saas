// Cases (matters): see cases.service.ts. Reading needs retention:read, every change needs retention:manage.
import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../../shared/asyncHandler.js";
import { requirePermission } from "../../shared/auth.js";
import { PERMISSIONS } from "../../config/permissions.js";
import { AppError } from "../../core/AppError.js";
import {
  addDocumentsToCase,
  closeCase,
  createCase,
  getCase,
  getCaseOfDocument,
  listCases,
  removeDocumentFromCase,
  reopenCase,
  updateCase,
} from "./cases.service.js";

export const caseRoutes = Router();

/** A malformed id is a 400 here, not a database "invalid input syntax for type uuid" 500. */
function idParam(value: unknown, what = "case"): string {
  const parsed = z.string().guid().safeParse(value);
  if (!parsed.success) throw new AppError(400, "ERR-VALIDATION", `Invalid ${what} id`);
  return parsed.data;
}

caseRoutes.get(
  "/",
  requirePermission(PERMISSIONS.RETENTION_READ),
  asyncHandler(async (req, res) => {
    const result = await listCases(req.user!, {
      status: typeof req.query.status === "string" ? req.query.status : undefined,
      q: typeof req.query.q === "string" ? req.query.q : undefined,
      page: Number(req.query.page) || undefined,
      limit: Number(req.query.limit) || undefined,
    });
    res.json(result);
  }),
);

caseRoutes.post(
  "/",
  requirePermission(PERMISSIONS.RETENTION_MANAGE),
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await createCase(req.user!, req.body) });
  }),
);

// Declared before /:id so "by-document" is not read as a case id. Anyone who can open the document may ask which case it is in.
caseRoutes.get(
  "/by-document/:documentId",
  requirePermission(PERMISSIONS.DOCUMENT_READ),
  asyncHandler(async (req, res) => {
    res.json({ data: await getCaseOfDocument(req.user!, idParam(req.params.documentId, "document")) });
  }),
);

caseRoutes.get(
  "/:id",
  requirePermission(PERMISSIONS.RETENTION_READ),
  asyncHandler(async (req, res) => {
    res.json({ data: await getCase(req.user!, idParam(req.params.id)) });
  }),
);

caseRoutes.patch(
  "/:id",
  requirePermission(PERMISSIONS.RETENTION_MANAGE),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateCase(req.user!, idParam(req.params.id), req.body) });
  }),
);

caseRoutes.post(
  "/:id/documents",
  requirePermission(PERMISSIONS.RETENTION_MANAGE),
  asyncHandler(async (req, res) => {
    res.json({ data: await addDocumentsToCase(req.user!, idParam(req.params.id), req.body) });
  }),
);

caseRoutes.delete(
  "/:id/documents/:documentId",
  requirePermission(PERMISSIONS.RETENTION_MANAGE),
  asyncHandler(async (req, res) => {
    res.json({ data: await removeDocumentFromCase(req.user!, idParam(req.params.id), idParam(req.params.documentId, "document")) });
  }),
);

caseRoutes.post(
  "/:id/close",
  requirePermission(PERMISSIONS.RETENTION_MANAGE),
  asyncHandler(async (req, res) => {
    res.json({ data: await closeCase(req.user!, idParam(req.params.id), req.body) });
  }),
);

caseRoutes.post(
  "/:id/reopen",
  requirePermission(PERMISSIONS.RETENTION_MANAGE),
  asyncHandler(async (req, res) => {
    res.json({ data: await reopenCase(req.user!, idParam(req.params.id)) });
  }),
);
