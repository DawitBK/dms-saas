// Out-of-office: a person names a stand-in and a period; while it runs, the approval and letter steps that wait on that person BY NAME are
// handed to the stand-in, so work does not sit for weeks because its approver is on leave.
//
// How it is built, and why:
//   * It is a delegation, not a new kind of access. The hand-over of an approval step is delegation.service.ts's (delegateStepForAbsence) and
//     of a letter step letters.service.ts's (handLetterStepToStandIn): the stand-in is held to exactly the rules of a delegation by hand (not
//     the item's author or submitter, able to decide such a step, inside the item's department, never the hidden administrator, mandatory
//     recipe steps and already-delegated steps are never handed over). A step the stand-in may not take stays with the person and is counted,
//     so nobody assumes everything was covered.
//   * Dates are calendar dates in the organisation's business time zone (BUSINESS_TIMEZONE), first day to last day inclusive: "away 12 to 16
//     December" means all five days whatever the server's own clock says.
//   * The hand-over runs when the period is created (if it has already started) and then on every ApprovalSlaWorker sweep (every 15 minutes),
//     which also catches steps that reach the person after the period began. absence_redirects makes it idempotent: a step is handed over once.
//   * Steps are not taken back when the person returns: a step the stand-in already holds is theirs, like any delegated step. The person sees,
//     on the period itself, exactly what was handed over.
//   * Roles that cannot chain: the stand-in may not be away for any overlapping date, and a person who is someone's stand-in for a date may not
//     be away for it (their cover would be left holding nothing). One active period per person at a time.
//   * Behind OUT_OF_OFFICE_ENABLED and APPROVAL_DELEGATION_ENABLED (config/env.ts).

import { z } from "zod";
import { Op, QueryTypes } from "sequelize";
import {
  ApprovalChain,
  ApprovalStep,
  Letter,
  LetterApprovalStep,
  User,
  UserTenant,
  sequelize,
} from "../../infrastructure/database/index.js";
import { AppError } from "../../core/AppError.js";
import { config } from "../../config/env.js";
import { PERMISSIONS } from "../../config/permissions.js";
import { logger } from "../../core/logger.js";
import { writeAuditLog } from "../audit/audit.service.js";
import { AUDIT_EVENTS } from "../audit/auditEvents.js";
import { fanOut } from "../notifications/notifications.service.js";
import { runInTransaction } from "../../shared/transaction.js";
import { businessDate } from "../../shared/businessTime.js";
import { assertNotHiddenUser, notPlatformAdminSql } from "../../shared/platformAdmin.js";
import { delegateStepForAbsence } from "../approvals/delegation.service.js";
import { ENGINE_STEP_RULES, assertStepIsActionable, type CurrentUser } from "../approvals/stepRules.js";
import { handLetterStepToStandIn } from "../letters/letters.service.js";

/** user_absences.reason is VARCHAR(500); the frontend's DMS_LIMITS.absenceReason must equal this (tests/frontendLimitsParity.test.ts). */
export const ABSENCE_LIMITS = { reason: 500 } as const;
/** The longest period one entry may cover. Longer leave is entered as two periods, which also gives a natural moment to re-check the stand-in. */
export const MAX_ABSENCE_DAYS = 366;
/** The most steps one sweep hands over per person and kind, so a single sweep stays short. The next sweep takes the rest. */
const SWEEP_BATCH = 500;

const dateOnly = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD")
  .refine((v) => isRealDate(v), "Not a real calendar date");

export const createAbsenceSchema = z
  .object({
    /** Only an approval administrator may set this (an absence entered on someone's behalf); everyone else is always themselves. */
    userId: z.string().guid().optional(),
    standInUserId: z.string().guid(),
    startsOn: dateOnly,
    endsOn: dateOnly,
    reason: z.string().trim().max(ABSENCE_LIMITS.reason).optional().or(z.literal("").transform(() => undefined)),
  })
  .strict();

function isRealDate(v: string): boolean {
  const [y, m, d] = v.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Whole days from a to b, both YYYY-MM-DD (b - a). */
export function daysBetween(a: string, b: string): number {
  const [ya, ma, da] = a.split("-").map(Number);
  const [yb, mb, db] = b.split("-").map(Number);
  return Math.round((Date.UTC(yb, mb - 1, db) - Date.UTC(ya, ma - 1, da)) / 86_400_000);
}

export type AbsencePhase = "UPCOMING" | "ACTIVE" | "ENDED" | "CANCELLED";

/** Where a period stands on a given business date. */
export function absencePhase(a: { status: string; startsOn: string; endsOn: string }, today: string): AbsencePhase {
  if (a.status === "CANCELLED") return "CANCELLED";
  if (today < a.startsOn) return "UPCOMING";
  if (today > a.endsOn) return "ENDED";
  return "ACTIVE";
}

export type AbsenceView = {
  id: string;
  userId: string;
  userName: string;
  standInUserId: string;
  standInName: string;
  startsOn: string;
  endsOn: string;
  reason: string | null;
  status: "ACTIVE" | "CANCELLED";
  phase: AbsencePhase;
  /** Steps handed to the stand-in so far. */
  redirectedCount: number;
  /** Steps that waited on the person at the last sweep but could not be handed over. */
  skippedCount: number;
  createdAt: string;
};

type AbsenceRow = {
  id: string;
  tenant_id: string;
  user_id: string;
  stand_in_user_id: string;
  starts_on: string;
  ends_on: string;
  reason: string | null;
  status: "ACTIVE" | "CANCELLED";
  skipped_count: number;
  created_at: Date;
  user_first: string | null;
  user_last: string | null;
  si_first: string | null;
  si_last: string | null;
  redirected_count: number;
};

const SELECT_VIEW = `
  SELECT a.id, a.tenant_id, a.user_id, a.stand_in_user_id,
         to_char(a.starts_on, 'YYYY-MM-DD') AS starts_on, to_char(a.ends_on, 'YYYY-MM-DD') AS ends_on,
         a.reason, a.status, a.skipped_count, a.created_at,
         ua.first_name AS user_first, ua.last_name AS user_last, sb.first_name AS si_first, sb.last_name AS si_last,
         (SELECT COUNT(*)::int FROM absence_redirects r WHERE r.absence_id = a.id) AS redirected_count
    FROM user_absences a
    JOIN users ua ON ua.id = a.user_id
    JOIN users sb ON sb.id = a.stand_in_user_id`;

const fullName = (first: string | null, last: string | null) => `${first ?? ""} ${last ?? ""}`.trim() || "Unknown";

function toView(r: AbsenceRow, today: string): AbsenceView {
  const base = { status: r.status, startsOn: r.starts_on, endsOn: r.ends_on };
  return {
    id: r.id,
    userId: r.user_id,
    userName: fullName(r.user_first, r.user_last),
    standInUserId: r.stand_in_user_id,
    standInName: fullName(r.si_first, r.si_last),
    startsOn: r.starts_on,
    endsOn: r.ends_on,
    reason: r.reason,
    status: r.status,
    phase: absencePhase(base, today),
    redirectedCount: r.redirected_count,
    skippedCount: r.skipped_count,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

function assertEnabled(): void {
  if (!config.OUT_OF_OFFICE_ENABLED) throw new AppError(409, "ERR-OUT-OF-OFFICE-DISABLED", "Out-of-office is turned off for this installation");
  if (!config.APPROVAL_DELEGATION_ENABLED)
    throw new AppError(409, "ERR-DELEGATION-DISABLED", "Out-of-office hands work over by delegation, which is turned off for this installation");
}

const isApprovalAdmin = (user: CurrentUser) => (user.permissions ?? []).includes(PERMISSIONS.APPROVAL_ADMIN);

async function loadView(id: string, tenantId: string): Promise<AbsenceView | null> {
  const rows = await sequelize.query<AbsenceRow>(`${SELECT_VIEW} WHERE a.id = :id AND a.tenant_id = :tenantId`, {
    replacements: { id, tenantId },
    type: QueryTypes.SELECT,
  });
  return rows[0] ? toView(rows[0], businessDate()) : null;
}

/** The caller's own periods, and the periods in which the caller is somebody's stand-in (newest first). */
export async function listMyAbsences(user: CurrentUser): Promise<{ mine: AbsenceView[]; covering: AbsenceView[] }> {
  const today = businessDate();
  const rows = await sequelize.query<AbsenceRow>(
    `${SELECT_VIEW}
      WHERE a.tenant_id = :tenantId AND (a.user_id = :userId OR a.stand_in_user_id = :userId)
        AND (a.ends_on >= (:today)::date - 60)
      ORDER BY a.starts_on DESC, a.created_at DESC
      LIMIT 100`,
    { replacements: { tenantId: user.tenantId, userId: user.userId, today }, type: QueryTypes.SELECT },
  );
  const views = rows.map((r) => toView(r, today));
  return {
    mine: views.filter((v) => v.userId === user.userId),
    covering: views.filter((v) => v.standInUserId === user.userId && v.userId !== user.userId && v.status === "ACTIVE" && v.phase !== "ENDED"),
  };
}

/** Everyone who is away now or will be (approval administrators; the page that shows who is covering whom). */
export async function listCurrentAbsences(user: CurrentUser): Promise<AbsenceView[]> {
  if (!isApprovalAdmin(user)) throw new AppError(403, "ERR-PERMISSION-DENIED", `Missing permission: ${PERMISSIONS.APPROVAL_ADMIN}`);
  const today = businessDate();
  const rows = await sequelize.query<AbsenceRow>(
    `${SELECT_VIEW}
      WHERE a.tenant_id = :tenantId AND a.status = 'ACTIVE' AND a.ends_on >= (:today)::date AND ${notPlatformAdminSql("a.user_id")}
      ORDER BY a.starts_on ASC, ua.last_name ASC
      LIMIT 500`,
    { replacements: { tenantId: user.tenantId, today }, type: QueryTypes.SELECT },
  );
  return rows.map((r) => toView(r, today));
}

/** Who among these people is away today, and who covers them. Any signed-in member may ask (a picker shows "away" next to a name). */
export async function awayToday(
  tenantId: string,
  userIds: string[],
): Promise<Record<string, { endsOn: string; standInUserId: string; standInName: string }>> {
  const ids = [...new Set(userIds)].slice(0, 200);
  if (ids.length === 0) return {};
  const today = businessDate();
  const rows = await sequelize.query<AbsenceRow>(
    `${SELECT_VIEW}
      WHERE a.tenant_id = :tenantId AND a.status = 'ACTIVE' AND a.user_id IN (:ids)
        AND a.starts_on <= (:today)::date AND a.ends_on >= (:today)::date`,
    { replacements: { tenantId, ids, today }, type: QueryTypes.SELECT },
  );
  const out: Record<string, { endsOn: string; standInUserId: string; standInName: string }> = {};
  for (const r of rows) out[r.user_id] = { endsOn: r.ends_on, standInUserId: r.stand_in_user_id, standInName: fullName(r.si_first, r.si_last) };
  return out;
}

async function assertActiveMember(userId: string, tenantId: string, what: string): Promise<void> {
  await assertNotHiddenUser(userId);
  const member = await UserTenant.findOne({ where: { userId, tenantId } });
  const account = member ? await User.findOne({ where: { id: userId, isActive: true, deletedAt: null }, attributes: ["id"] }) : null;
  if (!account) throw new AppError(422, "ERR-ASSIGNEE-INVALID", `${what} is not an active member of this organisation`);
}

/** The rows of an ACTIVE period of `column` person that overlap [startsOn, endsOn]. */
async function overlapping(column: "user_id" | "stand_in_user_id", personId: string, tenantId: string, startsOn: string, endsOn: string, excludeId?: string) {
  return sequelize.query<{ id: string }>(
    `SELECT id FROM user_absences
      WHERE tenant_id = :tenantId AND ${column} = :personId AND status = 'ACTIVE'
        AND starts_on <= (:endsOn)::date AND ends_on >= (:startsOn)::date
        ${excludeId ? "AND id <> :excludeId" : ""}
      LIMIT 1`,
    { replacements: { tenantId, personId, startsOn, endsOn, excludeId: excludeId ?? null }, type: QueryTypes.SELECT },
  );
}

export async function createAbsence(user: CurrentUser, input: unknown): Promise<AbsenceView> {
  assertEnabled();
  const data = createAbsenceSchema.parse(input);
  const tenantId = user.tenantId;
  const absentId = data.userId ?? user.userId;
  if (absentId !== user.userId && !isApprovalAdmin(user))
    throw new AppError(403, "ERR-PERMISSION-DENIED", "Only an approval administrator can enter an absence for someone else");
  if (data.standInUserId === absentId) throw new AppError(422, "ERR-STAND-IN-SELF", "A person cannot be their own stand-in");
  if (data.endsOn < data.startsOn) throw new AppError(422, "ERR-ABSENCE-DATES", "The last day cannot be before the first day");
  const today = businessDate();
  if (data.endsOn < today) throw new AppError(422, "ERR-ABSENCE-DATES", "The period has already ended");
  if (daysBetween(data.startsOn, data.endsOn) + 1 > MAX_ABSENCE_DAYS)
    throw new AppError(422, "ERR-ABSENCE-DATES", `One period can cover at most ${MAX_ABSENCE_DAYS} days; enter longer leave as two periods`);

  await assertActiveMember(absentId, tenantId, "The person who will be away");
  await assertActiveMember(data.standInUserId, tenantId, "The stand-in");
  // The stand-in must be someone a step could have been given to directly (an approver; per-item rules are applied when each step moves).
  await assertStepIsActionable({ stepType: "APPROVE", assignedUserId: data.standInUserId }, tenantId, null, ENGINE_STEP_RULES);

  const id = await runInTransaction(async (tx) => {
    // One writer at a time per organisation, so two overlapping periods entered together cannot both pass the checks below.
    await sequelize.query("SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))", {
      replacements: { key: `${tenantId}:user_absences` },
      type: QueryTypes.SELECT,
      transaction: tx,
    });
    if ((await overlapping("user_id", absentId, tenantId, data.startsOn, data.endsOn)).length > 0)
      throw new AppError(409, "ERR-ABSENCE-OVERLAP", "This person already has an out-of-office period that overlaps these dates");
    if ((await overlapping("user_id", data.standInUserId, tenantId, data.startsOn, data.endsOn)).length > 0)
      throw new AppError(409, "ERR-STAND-IN-ABSENT", "The stand-in is away for some of these dates; choose someone who will be in");
    if ((await overlapping("stand_in_user_id", absentId, tenantId, data.startsOn, data.endsOn)).length > 0)
      throw new AppError(409, "ERR-ABSENT-IS-STAND-IN", "This person is covering for a colleague on some of these dates, so their own cover would be left holding nothing");
    const rows = await sequelize.query<{ id: string }>(
      `INSERT INTO user_absences (tenant_id, user_id, stand_in_user_id, starts_on, ends_on, reason, created_by)
       VALUES (:tenantId, :absentId, :standInId, (:startsOn)::date, (:endsOn)::date, :reason, :createdBy)
       RETURNING id`,
      {
        replacements: {
          tenantId, absentId, standInId: data.standInUserId, startsOn: data.startsOn, endsOn: data.endsOn,
          reason: data.reason ?? null, createdBy: user.userId,
        },
        type: QueryTypes.SELECT,
        transaction: tx,
      },
    );
    return rows[0].id;
  });

  await writeAuditLog({
    eventType: AUDIT_EVENTS.ABSENCE_CREATED,
    userId: user.userId,
    userRole: user.role,
    actionDetails: { absenceId: id, userId: absentId, standInUserId: data.standInUserId, startsOn: data.startsOn, endsOn: data.endsOn, reason: data.reason ?? null, onBehalf: absentId !== user.userId },
  });

  const absent = await User.findByPk(absentId, { attributes: ["firstName", "lastName"] });
  await fanOut({
    type: "ABSENCE_STAND_IN",
    tenantId,
    recipientIds: [data.standInUserId],
    severity: "INFO",
    payload: {
      absenceId: id,
      fromName: absent ? fullName(absent.firstName, absent.lastName) : undefined,
      startsOn: data.startsOn,
      endsOn: data.endsOn,
      reason: data.reason ?? null,
    },
  }).catch((err) => logger.warn({ err, absenceId: id }, "could not notify the stand-in of an out-of-office period"));

  // A period that starts today (or already did) takes effect now, not at the next sweep.
  if (data.startsOn <= today) {
    await applyAbsence(id, tenantId).catch((err) => logger.warn({ err, absenceId: id }, "out-of-office hand-over at creation failed; the next sweep retries"));
  }
  return (await loadView(id, tenantId)) as AbsenceView;
}

/** End a period early or withdraw a future one. The person themself or an approval administrator. Steps already handed over stay with the stand-in. */
export async function cancelAbsence(user: CurrentUser, absenceId: string): Promise<AbsenceView> {
  const tenantId = user.tenantId;
  const rows = await sequelize.query<{ id: string; user_id: string; status: string }>(
    "SELECT id, user_id, status FROM user_absences WHERE id = :absenceId AND tenant_id = :tenantId",
    { replacements: { absenceId, tenantId }, type: QueryTypes.SELECT },
  );
  const row = rows[0];
  if (!row) throw new AppError(404, "ERR-ABSENCE-NOT-FOUND", "Out-of-office period not found");
  if (row.user_id !== user.userId && !isApprovalAdmin(user))
    throw new AppError(404, "ERR-ABSENCE-NOT-FOUND", "Out-of-office period not found"); // someone else's period is not revealed
  if (row.status !== "ACTIVE") throw new AppError(409, "ERR-ABSENCE-STATE-INVALID", "This period is already cancelled");
  const [, meta] = (await sequelize.query(
    `UPDATE user_absences SET status = 'CANCELLED', cancelled_by = :by, cancelled_at = NOW(), updated_at = NOW()
      WHERE id = :absenceId AND tenant_id = :tenantId AND status = 'ACTIVE'`,
    { replacements: { by: user.userId, absenceId, tenantId }, type: QueryTypes.UPDATE },
  )) as [unknown, number];
  if (!meta) throw new AppError(409, "ERR-ABSENCE-STATE-INVALID", "This period was cancelled in the meantime");
  await writeAuditLog({
    eventType: AUDIT_EVENTS.ABSENCE_CANCELLED,
    userId: user.userId,
    userRole: user.role,
    actionDetails: { absenceId, userId: row.user_id, onBehalf: row.user_id !== user.userId },
  });
  return (await loadView(absenceId, tenantId)) as AbsenceView;
}

export type AbsenceRedirectView = {
  id: string;
  kind: "APPROVAL" | "LETTER";
  stepId: string;
  itemType: string | null;
  itemId: string | null;
  title: string | null;
  handedAt: string;
};

/** What was handed over during a period. The person, their stand-in and approval administrators may read it. */
export async function listRedirects(user: CurrentUser, absenceId: string): Promise<AbsenceRedirectView[]> {
  const rows = await sequelize.query<{ user_id: string; stand_in_user_id: string }>(
    "SELECT user_id, stand_in_user_id FROM user_absences WHERE id = :absenceId AND tenant_id = :tenantId",
    { replacements: { absenceId, tenantId: user.tenantId }, type: QueryTypes.SELECT },
  );
  const a = rows[0];
  if (!a || (a.user_id !== user.userId && a.stand_in_user_id !== user.userId && !isApprovalAdmin(user)))
    throw new AppError(404, "ERR-ABSENCE-NOT-FOUND", "Out-of-office period not found");
  const items = await sequelize.query<{ id: string; item_kind: "APPROVAL" | "LETTER"; step_id: string; item_type: string | null; item_id: string | null; item_title: string | null; created_at: Date }>(
    `SELECT id, item_kind, step_id, item_type, item_id, item_title, created_at
       FROM absence_redirects WHERE absence_id = :absenceId AND tenant_id = :tenantId ORDER BY created_at DESC LIMIT 200`,
    { replacements: { absenceId, tenantId: user.tenantId }, type: QueryTypes.SELECT },
  );
  return items.map((i) => ({
    id: i.id, kind: i.item_kind, stepId: i.step_id, itemType: i.item_type, itemId: i.item_id, title: i.item_title, handedAt: new Date(i.created_at).toISOString(),
  }));
}

type ActiveAbsence = { id: string; tenantId: string; userId: string; standInUserId: string; startsOn: string; endsOn: string; reason: string | null };

async function loadActiveAbsence(id: string, tenantId: string): Promise<ActiveAbsence | null> {
  const rows = await sequelize.query<{ id: string; tenant_id: string; user_id: string; stand_in_user_id: string; starts_on: string; ends_on: string; reason: string | null }>(
    `SELECT id, tenant_id, user_id, stand_in_user_id, to_char(starts_on, 'YYYY-MM-DD') AS starts_on, to_char(ends_on, 'YYYY-MM-DD') AS ends_on, reason
       FROM user_absences WHERE id = :id AND tenant_id = :tenantId AND status = 'ACTIVE'`,
    { replacements: { id, tenantId }, type: QueryTypes.SELECT },
  );
  const r = rows[0];
  return r ? { id: r.id, tenantId: r.tenant_id, userId: r.user_id, standInUserId: r.stand_in_user_id, startsOn: r.starts_on, endsOn: r.ends_on, reason: r.reason } : null;
}

export type ApplyResult = { handed: number; skipped: number; skippedReasons: string[] };

/**
 * Hand over what waits on the absent person, if the period is running today. Safe to call any number of times: a step already handed over is
 * no longer assigned to the person, and absence_redirects refuses a second row for the same step.
 */
export async function applyAbsence(absenceId: string, tenantId: string, now: Date = new Date()): Promise<ApplyResult> {
  const result: ApplyResult = { handed: 0, skipped: 0, skippedReasons: [] };
  if (!config.OUT_OF_OFFICE_ENABLED || !config.APPROVAL_DELEGATION_ENABLED) return result;
  const absence = await loadActiveAbsence(absenceId, tenantId);
  if (!absence) return result;
  const today = businessDate(now);
  if (today < absence.startsOn || today > absence.endsOn) return result;

  // The audit rows name the absent person as the one who handed the step on, with their own (first) role.
  const roleRows = await sequelize.query<{ name: string }>(
    "SELECT r.name FROM roles r JOIN user_roles ur ON ur.role_id = r.id WHERE ur.user_id = :userId ORDER BY r.name LIMIT 1",
    { replacements: { userId: absence.userId }, type: QueryTypes.SELECT },
  );
  const actor = { userId: absence.userId, role: roleRows[0]?.name ?? "EMPLOYEE" };
  const reason = `Out of office ${absence.startsOn} to ${absence.endsOn}${absence.reason ? `: ${absence.reason}` : ""}`;

  // The stand-in must still be usable today: active, a member, and not themselves away (a period they entered after this one began).
  let standInProblem: string | null = null;
  try {
    await assertActiveMember(absence.standInUserId, tenantId, "The stand-in");
    const standInAway = await overlapping("user_id", absence.standInUserId, tenantId, today, today, absence.id);
    if (standInAway.length > 0) standInProblem = "The stand-in is away today";
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    standInProblem = err.message;
  }

  const record = async (kind: "APPROVAL" | "LETTER", stepId: string, itemType: string | null, itemId: string | null, title: string | null) => {
    await sequelize.query(
      `INSERT INTO absence_redirects (tenant_id, absence_id, item_kind, step_id, item_type, item_id, item_title, from_user_id, to_user_id)
       VALUES (:tenantId, :absenceId, :kind, :stepId, :itemType, :itemId, :title, :fromUserId, :toUserId)
       ON CONFLICT (absence_id, item_kind, step_id) DO NOTHING`,
      {
        replacements: {
          tenantId, absenceId: absence.id, kind, stepId, itemType, itemId, title: title ? title.slice(0, 500) : null,
          fromUserId: absence.userId, toUserId: absence.standInUserId,
        },
        type: QueryTypes.INSERT,
      },
    );
    result.handed++;
  };
  const skip = (why: string) => {
    result.skipped++;
    if (!result.skippedReasons.includes(why) && result.skippedReasons.length < 5) result.skippedReasons.push(why);
  };

  // Engine approvals (documents, forms, form templates).
  const steps = await ApprovalStep.findAll({
    where: { tenantId, assignedUserId: absence.userId, assignedRole: { [Op.is]: null }, status: "PENDING", locked: false, delegatedAt: { [Op.is]: null } },
    limit: SWEEP_BATCH,
  });
  if (steps.length > 0) {
    const chains = await ApprovalChain.findAll({ where: { id: { [Op.in]: [...new Set(steps.map((s) => s.chainId))] }, tenantId, status: "IN_REVIEW" } });
    const chainById = new Map(chains.map((c) => [c.id, c]));
    for (const step of steps) {
      const chain = chainById.get(step.chainId);
      if (!chain) continue; // not in review any more: nothing waits on the person here
      if (standInProblem) { skip(standInProblem); continue; }
      const out = await delegateStepForAbsence({ chain, step, absentUser: actor, standInUserId: absence.standInUserId, absenceId: absence.id, reason });
      if (out.handed) await record("APPROVAL", step.id, out.item.itemType, out.item.itemId, out.item.title);
      else skip(out.reason);
    }
  }

  // Letters keep their own chain.
  const letterSteps = await LetterApprovalStep.findAll({
    where: { assignedUserId: absence.userId, assignedRole: { [Op.is]: null }, status: "PENDING" },
    limit: SWEEP_BATCH,
  });
  if (letterSteps.length > 0) {
    const letters = await Letter.findAll({ where: { id: { [Op.in]: [...new Set(letterSteps.map((s) => s.letterId))] }, tenantId, status: "IN_REVIEW" }, attributes: ["id"] });
    const inReview = new Set(letters.map((l) => l.id));
    for (const step of letterSteps) {
      if (!inReview.has(step.letterId)) continue;
      if (standInProblem) { skip(standInProblem); continue; }
      const out = await handLetterStepToStandIn({
        tenantId, letterId: step.letterId, stepId: step.id, absentUser: actor, standInUserId: absence.standInUserId, absenceId: absence.id, reason,
      });
      if (out.handed) await record("LETTER", step.id, "LETTER", out.letterId, out.subject);
      else skip(out.reason);
    }
  }

  await sequelize.query("UPDATE user_absences SET last_swept_at = NOW(), skipped_count = :skipped, updated_at = NOW() WHERE id = :id AND tenant_id = :tenantId", {
    replacements: { skipped: result.skipped, id: absence.id, tenantId },
    type: QueryTypes.UPDATE,
  });
  if (result.handed > 0) {
    await writeAuditLog({
      eventType: AUDIT_EVENTS.ABSENCE_STEPS_REDIRECTED,
      userId: absence.userId,
      userRole: actor.role,
      actionDetails: { absenceId: absence.id, standInUserId: absence.standInUserId, handed: result.handed, skipped: result.skipped, skippedReasons: result.skippedReasons },
    });
  }
  return result;
}

/** One sweep for one organisation: every period that is running today. Called by ApprovalSlaWorker inside the tenant's context. */
export async function sweepAbsences(tenantId: string, now: Date = new Date()): Promise<{ periods: number; handed: number; skipped: number }> {
  const out = { periods: 0, handed: 0, skipped: 0 };
  if (!config.OUT_OF_OFFICE_ENABLED || !config.APPROVAL_DELEGATION_ENABLED) return out;
  const today = businessDate(now);
  const due = await sequelize.query<{ id: string }>(
    `SELECT id FROM user_absences
      WHERE tenant_id = :tenantId AND status = 'ACTIVE' AND starts_on <= (:today)::date AND ends_on >= (:today)::date
      ORDER BY starts_on LIMIT 1000`,
    { replacements: { tenantId, today }, type: QueryTypes.SELECT },
  );
  for (const { id } of due) {
    out.periods++;
    // One period failing must not stop the others; the next sweep retries it.
    try {
      const r = await applyAbsence(id, tenantId, now);
      out.handed += r.handed;
      out.skipped += r.skipped;
    } catch (err) {
      logger.error({ err, absenceId: id, tenantId }, "out-of-office hand-over failed for one period");
    }
  }
  return out;
}
