// Daily digest: once a working day, one in-app notice and one e-mail to each person who has work waiting, saying how much and what has waited
// longest. It is built from the very same aggregate the My Work page shows (approvals/myWork.service.ts), so the digest and the page can never
// disagree about what is waiting.
//
// Rules, each pinned by tests/dailyDigest.test.ts:
//   * Nothing is sent on a day with nothing waiting, to a person who is out of office today (their steps are with the stand-in), to someone
//     who turned the digest off (notification_prefs.dailyDigest = false; absent means on), to an inactive or deleted account, or to the hidden
//     platform administrator.
//   * Once per person per business day: digest_log is claimed in the transaction that sends, so two workers or two ticks cannot double-send,
//     and a failure rolls the claim back so the next tick tries again. A day that was handled with nothing to say is claimed too (item_count 0),
//     so later ticks do not recompute it.
//   * Sent in the DIGEST_WINDOW_HOURS-hour window after DAILY_DIGEST_HOUR on the business clock, on the configured weekdays only.
//   * Each person is handled in their own transaction: one failing person cannot spoil anybody else's digest.

import { QueryTypes } from "sequelize";
import { config } from "../../config/env.js";
import { logger } from "../../core/logger.js";
import { OutboxEvent, sequelize } from "../../infrastructure/database/index.js";
import { withWorkerTenantContext } from "../../shared/workerTenantContext.js";
import { businessDate, businessHour, businessIsoWeekday } from "../../shared/businessTime.js";
import { notPlatformAdminSql } from "../../shared/platformAdmin.js";
import { writeAuditLog } from "../audit/audit.service.js";
import { AUDIT_EVENTS } from "../audit/auditEvents.js";
import { getMyWork } from "../approvals/myWork.service.js";
import { rolesAndPermissions } from "../approvals/delegation.service.js";
import { fanOut } from "./notifications.service.js";

/** How many hours after DAILY_DIGEST_HOUR the digest may still be sent (a worker that was down at the hour sends it when it is back). */
export const DIGEST_WINDOW_HOURS = 10;
/** The items named in the digest: the ones that have waited longest. */
export const DIGEST_TOP_ITEMS = 5;

type Work = Awaited<ReturnType<typeof getMyWork>>;

export type DigestSummary = {
  total: number;
  overdue: number;
  approvals: number;
  approvalsOverdue: number;
  signatures: number;
  audits: number;
  letters: number;
  lettersOverdue: number;
  /** Titles, overdue first and then oldest first, at most DIGEST_TOP_ITEMS. */
  top: string[];
};

/** True when `now` falls in the sending window on a configured weekday, on the business clock. */
export function isDigestWindow(
  now: Date,
  cfg: { hour: number; weekdays: string; timeZone?: string } = { hour: config.DAILY_DIGEST_HOUR, weekdays: config.DAILY_DIGEST_WEEKDAYS },
): boolean {
  const days = cfg.weekdays.split(",").map(Number);
  if (!days.includes(businessIsoWeekday(now, cfg.timeZone))) return false;
  const h = businessHour(now, cfg.timeZone);
  return h >= cfg.hour && h < cfg.hour + DIGEST_WINDOW_HOURS;
}

const truncate = (s: string, n = 80) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Count what is waiting, from the My Work aggregate. */
export function summarizeWork(work: Work, now: Date): DigestSummary {
  const approvals = (work.approvals ?? []) as Array<Record<string, unknown>>;
  const letters = (work.letters ?? []) as Array<Record<string, unknown>>;
  const approvalOverdue = (a: Record<string, unknown>) =>
    a.overdue === true || Boolean(a.slaBreachedAt) || Boolean(a.dueAt && new Date(String(a.dueAt)).getTime() < now.getTime());
  const waiting: Array<{ title: string; overdue: boolean; since: number }> = [];
  for (const a of approvals) {
    waiting.push({
      title: String(a.title ?? "An approval"),
      overdue: approvalOverdue(a),
      since: a.createdAt ? new Date(String(a.createdAt)).getTime() : now.getTime(),
    });
  }
  for (const l of letters) {
    waiting.push({
      title: String(l.subject ?? "A letter"),
      overdue: l.isOverdue === true,
      since: l.createdAt ? new Date(String(l.createdAt)).getTime() : l.receivedDate ? new Date(String(l.receivedDate)).getTime() : now.getTime(),
    });
  }
  const approvalsOverdue = approvals.filter(approvalOverdue).length;
  const lettersOverdue = letters.filter((l) => l.isOverdue === true).length;
  const signatures = (work.signatures ?? []).length;
  const audits = (work.audits ?? []).length;
  const top = waiting
    .sort((a, b) => Number(b.overdue) - Number(a.overdue) || a.since - b.since)
    .slice(0, DIGEST_TOP_ITEMS)
    .map((w) => truncate(w.title));
  return {
    total: approvals.length + signatures + audits + letters.length,
    overdue: approvalsOverdue + lettersOverdue,
    approvals: approvals.length,
    approvalsOverdue,
    signatures,
    audits,
    letters: letters.length,
    lettersOverdue,
    top,
  };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The wording. Null when nothing is waiting: no digest is sent that day. */
export function composeDigest(s: DigestSummary): { title: string; summary: string } | null {
  if (s.total === 0) return null;
  const parts: string[] = [];
  if (s.approvals > 0) parts.push(`${plural(s.approvals, "approval", "approvals")}${s.approvalsOverdue > 0 ? ` (${s.approvalsOverdue} overdue)` : ""}`);
  if (s.signatures > 0) parts.push(plural(s.signatures, "signature", "signatures"));
  if (s.audits > 0) parts.push(plural(s.audits, "audit review", "audit reviews"));
  if (s.letters > 0) parts.push(`${plural(s.letters, "letter", "letters")} assigned to you${s.lettersOverdue > 0 ? ` (${s.lettersOverdue} overdue)` : ""}`);
  const title = `${plural(s.total, "item", "items")} waiting on you${s.overdue > 0 ? `, ${s.overdue} overdue` : ""}`;
  const longest = s.top.length > 0 ? ` ${s.overdue > 0 ? "Most urgent" : "Waiting longest"}: ${s.top.join("; ")}.` : "";
  return { title, summary: `You have ${plural(s.total, "item", "items")} waiting: ${parts.join(", ")}.${longest}` };
}

type Candidate = { id: string; first_name: string | null; email: string };

/** Who has not been handled today and may be sent a digest at all. */
async function listCandidates(tenantId: string, today: string): Promise<Candidate[]> {
  return sequelize.query<Candidate>(
    `SELECT u.id, u.first_name, u.email
       FROM users u
       JOIN user_tenants ut ON ut.user_id = u.id AND ut.tenant_id = :tenantId
      WHERE u.is_active = TRUE AND u.deleted_at IS NULL AND ${notPlatformAdminSql("u.id")}
        AND COALESCE(u.notification_prefs ->> 'dailyDigest', 'true') <> 'false'
        AND NOT EXISTS (SELECT 1 FROM digest_log d WHERE d.tenant_id = :tenantId AND d.user_id = u.id AND d.digest_date = (:today)::date)
        AND NOT EXISTS (
          SELECT 1 FROM user_absences a
           WHERE a.tenant_id = :tenantId AND a.user_id = u.id AND a.status = 'ACTIVE'
             AND a.starts_on <= (:today)::date AND a.ends_on >= (:today)::date)
      ORDER BY u.id
      LIMIT 5000`,
    { replacements: { tenantId, today }, type: QueryTypes.SELECT },
  );
}

export type DigestRunResult = { considered: number; sent: number; empty: number; failed: number };

/**
 * One pass for one organisation. Called by DailyDigestWorker on every tick; a tick outside the window, or with everyone already handled,
 * does almost nothing.
 */
export async function runDailyDigest(tenantId: string, now: Date = new Date()): Promise<DigestRunResult> {
  const out: DigestRunResult = { considered: 0, sent: 0, empty: 0, failed: 0 };
  if (!config.DAILY_DIGEST_ENABLED || !isDigestWindow(now)) return out;
  const today = businessDate(now);
  const candidates = await withWorkerTenantContext(tenantId, () => listCandidates(tenantId, today));
  out.considered = candidates.length;

  for (const person of candidates) {
    try {
      const result = await withWorkerTenantContext(tenantId, async () => {
        // Claim the day for this person first. No row back means another process already handled them: do nothing.
        const claimed = await sequelize.query<{ user_id: string }>(
          `INSERT INTO digest_log (tenant_id, user_id, digest_date) VALUES (:tenantId, :userId, (:today)::date)
           ON CONFLICT (tenant_id, user_id, digest_date) DO NOTHING RETURNING user_id`,
          { replacements: { tenantId, userId: person.id, today }, type: QueryTypes.SELECT },
        );
        if (claimed.length === 0) return "skipped" as const;

        const { roles, permissions } = await rolesAndPermissions(person.id, tenantId);
        const work = await getMyWork({ userId: person.id, role: roles[0] ?? "EMPLOYEE", roles, tenantId, permissions: [...permissions] });
        const summary = summarizeWork(work, now);
        const text = composeDigest(summary);
        if (!text) return "empty" as const; // handled: nothing waiting, nothing sent

        await sequelize.query(
          "UPDATE digest_log SET item_count = :total, overdue_count = :overdue WHERE tenant_id = :tenantId AND user_id = :userId AND digest_date = (:today)::date",
          { replacements: { total: summary.total, overdue: summary.overdue, tenantId, userId: person.id, today }, type: QueryTypes.UPDATE },
        );
        await fanOut({
          type: "DAILY_DIGEST",
          tenantId,
          recipientIds: [person.id],
          severity: summary.overdue > 0 ? "WARNING" : "INFO",
          payload: { title: text.title, summary: text.summary, total: summary.total, overdue: summary.overdue },
        });
        // The e-mail has its own outbox type so the digest has its own opt-out (notification_prefs.dailyDigest), separate from
        // "approval & letter reminders".
        await OutboxEvent.create({
          type: "DIGEST.DAILY",
          channel: "EMAIL",
          payload: JSON.stringify({
            tenantId,
            recipientUserId: person.id,
            firstName: person.first_name,
            title: text.title,
            summary: text.summary,
            total: summary.total,
            overdue: summary.overdue,
            top: summary.top,
          }),
        });
        return "sent" as const;
      });
      if (result === "sent") out.sent++;
      else if (result === "empty") out.empty++;
    } catch (err) {
      out.failed++;
      logger.error({ err, tenantId, userId: person.id }, "daily digest failed for one person; the next tick retries");
    }
  }

  if (out.sent > 0 || out.failed > 0) {
    await writeAuditLog({
      eventType: AUDIT_EVENTS.DAILY_DIGEST_SENT,
      tenantId,
      actionDetails: { date: today, sent: out.sent, empty: out.empty, failed: out.failed },
    }).catch((err) => logger.warn({ err, tenantId }, "could not write the daily digest audit row"));
  }
  return out;
}
