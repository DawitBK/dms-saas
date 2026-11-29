import { Router } from "express";
import { z } from "zod";
import { AppError } from "../../core/AppError.js";
import { asyncHandler } from "../../shared/asyncHandler.js";
import { requirePermission } from "../../shared/auth.js";
import { PERMISSIONS } from "../../config/permissions.js";
import { searchDocuments, saveSearch, getSavedSearches, deleteSavedSearch } from "./search.service.js";

export const searchRoutes = Router();

searchRoutes.get("/", requirePermission(PERMISSIONS.SEARCH_READ), asyncHandler(async (req, res) => {
  const user = (req as any).user;
  const {
    q = "", departmentId, departmentCode, documentTypeCode, status, securityClassification,
    isOnLegalHold, dateFrom, dateTo, retentionClass, facets,
  } = req.query;

  const filters: any = {};
  // departmentId is the precise, collision-free filter; departmentCode is
  // accepted only for saved searches serialized before it existed (see
  // search.service.ts's SearchFilters comment). Prefer departmentId when both
  // are present — a caller that has already resolved to an id has more
  // precise intent than a stale code.
  if (typeof departmentId === "string") filters.departmentId = departmentId;
  else if (typeof departmentCode === "string") filters.departmentCode = departmentCode;
  if (typeof documentTypeCode === "string") filters.documentTypeCode = documentTypeCode;
  if (typeof status === "string") filters.status = status;
  if (typeof securityClassification === "string") filters.securityClassification = securityClassification;
  if (isOnLegalHold === "true") filters.isOnLegalHold = true;
  if (isOnLegalHold === "false") filters.isOnLegalHold = false;
  if (typeof dateFrom === "string") filters.dateFrom = dateFrom;
  if (typeof dateTo === "string") filters.dateTo = dateTo;
  if (typeof retentionClass === "string") filters.retentionClass = retentionClass;
  if (facets === "true") filters.facets = true;

  const result = await searchDocuments(user, String(q), filters);
  res.json(result);
}));

searchRoutes.post("/saved", requirePermission(PERMISSIONS.SEARCH_READ), asyncHandler(async (req, res) => {
  const user = (req as any).user;
  // Limits are the columns' (saved_searches.name 255, query 1000, filters 2000 as stored JSON). A bare `throw new Error` here was a 500, and an object `query`
  // was a 500 from the model; both are now a 400 that names the field (central errorHandler, ZodError).
  const parsed = z.object({
    name: z.string().trim().min(1, "A saved search needs a name").max(255),
    query: z.string().max(1000).optional().default(""),
    filters: z.record(z.string(), z.unknown()).optional(),
  }).parse(req.body);
  const storedFilters = parsed.filters ? JSON.stringify(parsed.filters) : undefined;
  if (storedFilters && storedFilters.length > 2000) {
    throw new AppError(400, "ERR-VALIDATION", "The filters of a saved search can be at most 2000 characters once stored");
  }

  const saved = await saveSearch(user.userId, parsed.name, parsed.query, storedFilters);
  res.status(201).json(saved);
}));

searchRoutes.get("/saved", requirePermission(PERMISSIONS.SEARCH_READ), asyncHandler(async (req, res) => {
  const user = (req as any).user;
  const list = await getSavedSearches(user.userId);
  res.json({ data: list });
}));

searchRoutes.delete("/saved/:id", requirePermission(PERMISSIONS.SEARCH_READ), asyncHandler(async (req, res) => {
  const user = (req as any).user;
  const id = String(req.params.id);
  const result = await deleteSavedSearch(id, user.userId);
  res.json(result);
}));
