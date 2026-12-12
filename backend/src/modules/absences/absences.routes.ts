// Out-of-office periods: see absences.service.ts. Every signed-in member manages their own; entering or ending one for somebody else needs
// approval:admin.
import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../../shared/asyncHandler.js";
import { AppError } from "../../core/AppError.js";
import { listAssignableUsers } from "../approvals/approvals.service.js";
import { awayToday, cancelAbsence, createAbsence, listCurrentAbsences, listMyAbsences, listRedirects } from "./absences.service.js";

export const absenceRoutes = Router();

function idParam(value: unknown): string {
  const parsed = z.string().guid().safeParse(value);
  if (!parsed.success) throw new AppError(400, "ERR-VALIDATION", "Invalid out-of-office id");
  return parsed.data;
}

absenceRoutes.get(
  "/mine",
  asyncHandler(async (req, res) => {
    res.json({ data: await listMyAbsences(req.user!) });
  }),
);

// Who is away now or will be (approval administrators).
absenceRoutes.get(
  "/",
  asyncHandler(async (req, res) => {
    res.json({ data: await listCurrentAbsences(req.user!) });
  }),
);

// Who among the listed people is away today (a picker shows "away" beside a name).
absenceRoutes.get(
  "/away",
  asyncHandler(async (req, res) => {
    const ids = String(req.query.userIds ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => z.string().guid().safeParse(s).success);
    res.json({ data: await awayToday(req.user!.tenantId, ids) });
  }),
);

// People who could be named as a stand-in: active members who may decide approval steps (the same list the delegation picker uses).
absenceRoutes.get(
  "/stand-in-candidates",
  asyncHandler(async (req, res) => {
    const all = await listAssignableUsers(req.user!, "decide");
    res.json({ data: all.filter((u) => u.id !== req.user!.userId) });
  }),
);

absenceRoutes.post(
  "/",
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await createAbsence(req.user!, req.body) });
  }),
);

absenceRoutes.get(
  "/:id/redirects",
  asyncHandler(async (req, res) => {
    res.json({ data: await listRedirects(req.user!, idParam(req.params.id)) });
  }),
);

absenceRoutes.post(
  "/:id/cancel",
  asyncHandler(async (req, res) => {
    res.json({ data: await cancelAbsence(req.user!, idParam(req.params.id)) });
  }),
);
