// Mailbox and watched-folder intake: see intake.service.ts. Everything here needs operations:manage.
import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../../shared/asyncHandler.js";
import { requirePermission } from "../../shared/auth.js";
import { PERMISSIONS } from "../../config/permissions.js";
import { AppError } from "../../core/AppError.js";
import {
  createSource, deleteSource, forgetItem, intakeCapabilities, listItems, listOwnerCandidates, listSources, pollNow, testSource, updateSource,
} from "./intake.service.js";

export const intakeRoutes = Router();
intakeRoutes.use(requirePermission(PERMISSIONS.OPERATIONS_MANAGE));

/** A malformed id is a 400 here, not a database "invalid input syntax for type uuid" 500. */
function idParam(value: unknown, what = "source"): string {
  const parsed = z.string().guid().safeParse(value);
  if (!parsed.success) throw new AppError(400, "ERR-VALIDATION", `Invalid ${what} id`);
  return parsed.data;
}

intakeRoutes.get("/", asyncHandler(async (req, res) => {
  res.json({ data: await listSources(req.user!), capabilities: intakeCapabilities() });
}));

intakeRoutes.get("/owner-candidates", asyncHandler(async (req, res) => {
  res.json({ data: await listOwnerCandidates(req.user!) });
}));

intakeRoutes.post("/", asyncHandler(async (req, res) => {
  res.status(201).json({ data: await createSource(req.user!, req.body) });
}));

intakeRoutes.patch("/:id", asyncHandler(async (req, res) => {
  res.json({ data: await updateSource(req.user!, idParam(req.params.id), req.body) });
}));

intakeRoutes.delete("/:id", asyncHandler(async (req, res) => {
  await deleteSource(req.user!, idParam(req.params.id));
  res.status(204).end();
}));

intakeRoutes.post("/:id/test", asyncHandler(async (req, res) => {
  res.json({ data: await testSource(req.user!, idParam(req.params.id)) });
}));

intakeRoutes.post("/:id/poll", asyncHandler(async (req, res) => {
  res.json({ data: await pollNow(req.user!, idParam(req.params.id)) });
}));

intakeRoutes.get("/:id/items", asyncHandler(async (req, res) => {
  res.json(await listItems(req.user!, idParam(req.params.id), {
    status: typeof req.query.status === "string" ? req.query.status : undefined,
    page: Number(req.query.page) || undefined,
    limit: Number(req.query.limit) || undefined,
  }));
}));

intakeRoutes.delete("/:id/items/:itemId", asyncHandler(async (req, res) => {
  await forgetItem(req.user!, idParam(req.params.id), idParam(req.params.itemId, "item"));
  res.status(204).end();
}));
