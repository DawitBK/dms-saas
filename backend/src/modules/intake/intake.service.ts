// Mailbox and watched-folder intake: managing the sources and running them. See intakeFiling.ts for how one item is filed, folderIntake.ts and
// mailboxIntake.ts for the two kinds of source.
//
// A source says where things arrive (a folder name under the server's INTAKE_FOLDER_ROOT, or a mailbox on an allow-listed host whose password
// lives in an environment variable the server's owner sets) and where they are filed (department, document type, folder, classification, and
// the account they are filed as). The owner account must be allowed to file there exactly as if they had uploaded the document by hand; the
// same check runs when a source is saved and again on every poll, so a source whose owner later loses access stops with a reason instead of
// filing something nobody is allowed to file.
//
// Managing sources needs operations:manage. Everything a source files is an ordinary document with the usual audit trail.

import fs from "node:fs/promises";
import { z } from "zod";
import { QueryTypes } from "sequelize";
import { config } from "../../config/env.js";
import { AppError } from "../../core/AppError.js";
import { logger } from "../../core/logger.js";
import { sequelize } from "../../infrastructure/database/index.js";
import { withWorkerTenantContext } from "../../shared/workerTenantContext.js";
import { assertNotHiddenUser, notPlatformAdminSql } from "../../shared/platformAdmin.js";
import { writeAuditLog } from "../audit/audit.service.js";
import { AUDIT_EVENTS } from "../audit/auditEvents.js";
import { assertDocumentTypeInScope, ensureCanCreate } from "../documents/documents.service.js";
import { rolesAndPermissions } from "../approvals/delegation.service.js";
import { fanOut } from "../notifications/notifications.service.js";
import { runInTransaction } from "../../shared/transaction.js";
import { pollFolderSource } from "./folderIntake.js";
import {
  describeMailError, openImapSession, pollMailboxSource, type MailboxOpener,
} from "./mailboxIntake.js";
import { assertOauthTokenUrl, missingVariables, resolveMailboxSecret } from "./mailboxCredentials.js";
import {
  INTAKE_LIMITS, IntakeConfigError, PASSWORD_ENV_PATTERN, folderConfigSchema, hostAllowed, isIgnoredFileName,
  mailboxConfigSchema, resolveFolderUnderRoot, tenantIntakeDir, type MailboxConfig,
} from "./intakeConfig.js";
import { loadTarget, newPollResult, type IntakeSource, type PollResult } from "./intakeFiling.js";

type CurrentUser = { userId: string; role: string; roles?: string[]; tenantId: string; permissions?: string[] };

const CLASSIFICATIONS = ["PUBLIC", "INTERNAL", "CONFIDENTIAL", "RESTRICTED"] as const;

export const createSourceSchema = z
  .object({
    name: z.string().trim().min(1).max(INTAKE_LIMITS.sourceName),
    kind: z.enum(["FOLDER", "MAILBOX"]),
    enabled: z.boolean().default(true),
    departmentId: z.string().guid(),
    documentTypeId: z.string().guid(),
    folderPath: z.string().trim().max(1000).nullable().optional(),
    securityClassification: z.enum(CLASSIFICATIONS).default("INTERNAL"),
    /** The account the documents are filed as. Defaults to the person setting the source up. */
    ownerUserId: z.string().guid().optional(),
    config: z.record(z.string(), z.unknown()),
  })
  .strict();

export const updateSourceSchema = z
  .object({
    name: z.string().trim().min(1).max(INTAKE_LIMITS.sourceName).optional(),
    enabled: z.boolean().optional(),
    departmentId: z.string().guid().optional(),
    documentTypeId: z.string().guid().optional(),
    folderPath: z.string().trim().max(1000).nullable().optional(),
    securityClassification: z.enum(CLASSIFICATIONS).optional(),
    ownerUserId: z.string().guid().optional(),
    config: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

// ---------------------------------------------------------------------------------------------------------------------------------------
// Reading sources

type SourceRow = {
  id: string; tenant_id: string; name: string; kind: "FOLDER" | "MAILBOX"; enabled: boolean; department_id: string; document_type_id: string;
  folder_path: string | null; security_classification: IntakeSource["securityClassification"]; owner_user_id: string; created_by: string;
  config: Record<string, unknown>; last_polled_at: Date | null; last_error: string | null; last_error_at: Date | null;
  last_filed_notice_at: Date | null; created_at: Date;
};

const SOURCE_COLUMNS = `s.id, s.tenant_id, s.name, s.kind, s.enabled, s.department_id, s.document_type_id, s.folder_path, s.security_classification,
  s.owner_user_id, s.created_by, s.config, s.last_polled_at, s.last_error, s.last_error_at, s.last_filed_notice_at, s.created_at`;

const toSource = (r: SourceRow): IntakeSource => ({
  id: r.id, tenantId: r.tenant_id, name: r.name, kind: r.kind, enabled: r.enabled, departmentId: r.department_id, documentTypeId: r.document_type_id,
  folderPath: r.folder_path, securityClassification: r.security_classification, ownerUserId: r.owner_user_id, createdBy: r.created_by, config: r.config ?? {},
});

async function loadSourceRow(tenantId: string, id: string): Promise<SourceRow> {
  const rows = await sequelize.query<SourceRow>(`SELECT ${SOURCE_COLUMNS} FROM intake_sources s WHERE s.id = :id AND s.tenant_id = :tenantId`, {
    replacements: { id, tenantId }, type: QueryTypes.SELECT,
  });
  if (!rows[0]) throw new AppError(404, "ERR-INTAKE-NOT-FOUND", "Intake source not found");
  return rows[0];
}

export type SourceView = {
  id: string; name: string; kind: "FOLDER" | "MAILBOX"; enabled: boolean;
  departmentId: string; departmentCode: string; departmentName: string;
  documentTypeId: string; documentTypeCode: string; documentTypeName: string;
  folderPath: string | null; securityClassification: string; ownerUserId: string; ownerName: string;
  config: Record<string, unknown>;
  /** FOLDER: where people or the scanner put files, on the server. */
  serverFolder: string | null;
  /** MAILBOX: whether the server has the password variable the source names. */
  passwordConfigured: boolean | null;
  lastPolledAt: string | null; lastError: string | null; lastErrorAt: string | null;
  counts: { filed: number; duplicate: number; rejected: number; failed: number };
  createdAt: string;
};

function serverFolderOf(tenantId: string, cfg: Record<string, unknown>): string | null {
  try {
    return resolveFolderUnderRoot(config.INTAKE_FOLDER_ROOT, tenantId, String(cfg.folder ?? ""));
  } catch {
    return null;
  }
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

export async function listSources(user: CurrentUser): Promise<SourceView[]> {
  const rows = await sequelize.query<SourceRow & { dept_code: string; dept_name: string; type_code: string; type_name: string; owner_name: string }>(
    `SELECT ${SOURCE_COLUMNS}, d.code AS dept_code, d.name AS dept_name, dt.code AS type_code, dt.name AS type_name,
            COALESCE(NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), ''), u.email) AS owner_name
       FROM intake_sources s
       JOIN departments d ON d.id = s.department_id
       JOIN document_types dt ON dt.id = s.document_type_id
       JOIN users u ON u.id = s.owner_user_id
      WHERE s.tenant_id = :tenantId
      ORDER BY s.name`,
    { replacements: { tenantId: user.tenantId }, type: QueryTypes.SELECT },
  );
  const counts = await sequelize.query<{ source_id: string; status: string; n: string }>(
    "SELECT source_id, status, COUNT(*) AS n FROM intake_items WHERE tenant_id = :tenantId GROUP BY source_id, status",
    { replacements: { tenantId: user.tenantId }, type: QueryTypes.SELECT },
  );
  return rows.map((r) => {
    const c = { filed: 0, duplicate: 0, rejected: 0, failed: 0 };
    for (const x of counts.filter((x) => x.source_id === r.id)) {
      if (x.status === "FILED") c.filed = Number(x.n);
      else if (x.status === "DUPLICATE") c.duplicate = Number(x.n);
      else if (x.status === "REJECTED") c.rejected = Number(x.n);
      else if (x.status === "FAILED") c.failed = Number(x.n);
    }
    const cfg = r.config ?? {};
    return {
      id: r.id, name: r.name, kind: r.kind, enabled: r.enabled,
      departmentId: r.department_id, departmentCode: r.dept_code, departmentName: r.dept_name,
      documentTypeId: r.document_type_id, documentTypeCode: r.type_code, documentTypeName: r.type_name,
      folderPath: r.folder_path, securityClassification: r.security_classification, ownerUserId: r.owner_user_id, ownerName: r.owner_name,
      config: cfg,
      serverFolder: r.kind === "FOLDER" ? serverFolderOf(r.tenant_id, cfg) : null,
      passwordConfigured: r.kind === "MAILBOX" ? credentialsConfigured(cfg) : null,
      missingVariables: r.kind === "MAILBOX" ? missingVariablesOf(cfg) : [],
      lastPolledAt: iso(r.last_polled_at), lastError: r.last_error, lastErrorAt: iso(r.last_error_at),
      counts: c, createdAt: new Date(r.created_at).toISOString(),
    };
  });
}

const parsedMailbox = (cfg: Record<string, unknown>) => mailboxConfigSchema.safeParse(cfg);
function missingVariablesOf(cfg: Record<string, unknown>): string[] {
  const parsed = parsedMailbox(cfg);
  return parsed.success ? missingVariables(parsed.data as MailboxConfig) : [];
}
const credentialsConfigured = (cfg: Record<string, unknown>): boolean => parsedMailbox(cfg).success && missingVariablesOf(cfg).length === 0;

/** What this server allows, so the console can say what is available before anybody fills in a form. */
export function intakeCapabilities() {
  return {
    enabled: config.INTAKE_ENABLED,
    folderRootConfigured: Boolean(config.INTAKE_FOLDER_ROOT),
    mailboxHosts: config.INTAKE_MAILBOX_HOSTS.split(",").map((h) => h.trim()).filter(Boolean),
    oauthTokenHosts: config.INTAKE_OAUTH_TOKEN_HOSTS.split(",").map((h) => h.trim()).filter(Boolean),
    pollSeconds: config.INTAKE_POLL_SECONDS,
    stableSeconds: config.INTAKE_STABLE_SECONDS,
    maxFileMb: config.INTAKE_MAX_FILE_MB,
    accepted: ["PDF", "Word", "Excel", "PowerPoint", "OpenDocument text", "TIFF", "PNG", "JPEG", "e-mail (.eml)", "text", "XML", "CSV"],
  };
}

/** Active members who could be the account documents are filed as (they are checked again when the source is saved). */
export async function listOwnerCandidates(user: CurrentUser): Promise<Array<{ id: string; name: string; email: string }>> {
  return sequelize.query<{ id: string; name: string; email: string }>(
    `SELECT u.id, COALESCE(NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), ''), u.email) AS name, u.email
       FROM users u JOIN user_tenants ut ON ut.user_id = u.id AND ut.tenant_id = :tenantId
      WHERE u.is_active = TRUE AND u.deleted_at IS NULL AND ${notPlatformAdminSql("u.id")}
      ORDER BY name LIMIT 1000`,
    { replacements: { tenantId: user.tenantId }, type: QueryTypes.SELECT },
  );
}

export type ItemView = {
  id: string; name: string; status: string; reason: string | null; attempts: number; sizeBytes: number | null; documentId: string | null; updatedAt: string;
};

export async function listItems(
  user: CurrentUser, sourceId: string, query: { status?: string; page?: number; limit?: number },
): Promise<{ data: ItemView[]; meta: { total: number; page: number; limit: number; totalPages: number } }> {
  await loadSourceRow(user.tenantId, sourceId);
  const status = ["FILED", "DUPLICATE", "REJECTED", "FAILED", "CLAIMED"].includes(String(query.status)) ? String(query.status) : null;
  const limit = Math.min(100, Math.max(1, Math.trunc(query.limit ?? 25)));
  const page = Math.max(1, Math.trunc(query.page ?? 1));
  const replacements = { tenantId: user.tenantId, sourceId, status, limit, offset: (page - 1) * limit };
  const where = "tenant_id = :tenantId AND source_id = :sourceId AND (:status::text IS NULL OR status = :status::text)";
  const [{ n }] = await sequelize.query<{ n: string }>(`SELECT COUNT(*) AS n FROM intake_items WHERE ${where}`, { replacements, type: QueryTypes.SELECT });
  const rows = await sequelize.query<{ id: string; name: string; status: string; reason: string | null; attempts: number; size_bytes: string | null; document_id: string | null; updated_at: Date }>(
    `SELECT id, name, status, reason, attempts, size_bytes, document_id, updated_at FROM intake_items WHERE ${where} ORDER BY updated_at DESC LIMIT :limit OFFSET :offset`,
    { replacements, type: QueryTypes.SELECT },
  );
  const total = Number(n);
  return {
    data: rows.map((r) => ({
      id: r.id, name: r.name, status: r.status, reason: r.reason, attempts: r.attempts,
      sizeBytes: r.size_bytes === null ? null : Number(r.size_bytes), documentId: r.document_id, updatedAt: new Date(r.updated_at).toISOString(),
    })),
    meta: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Validating a source

/** The kind-specific settings, checked against this server's rules, in their stored form. */
export function normalizeConfig(tenantId: string, kind: "FOLDER" | "MAILBOX", raw: Record<string, unknown>): Record<string, unknown> {
  if (kind === "FOLDER") {
    const parsed = folderConfigSchema.parse(raw);
    resolveFolderUnderRoot(config.INTAKE_FOLDER_ROOT, tenantId, parsed.folder); // throws IntakeConfigError when not allowed
    return { folder: parsed.folder.trim().split(/[\\/]+/).filter(Boolean).join("/") };
  }
  const parsed = mailboxConfigSchema.parse(raw);
  if (!config.INTAKE_MAILBOX_HOSTS.trim())
    throw new IntakeConfigError("ERR-INTAKE-MAILBOX-UNAVAILABLE", "Mailbox intake is not available: the server has no INTAKE_MAILBOX_HOSTS list");
  if (!hostAllowed(parsed.host, config.INTAKE_MAILBOX_HOSTS))
    throw new IntakeConfigError("ERR-INTAKE-HOST-NOT-ALLOWED", `${parsed.host} is not one of the mail servers this system may connect to`);
  if (parsed.passwordEnv !== undefined && !PASSWORD_ENV_PATTERN.test(parsed.passwordEnv))
    throw new IntakeConfigError("ERR-INTAKE-PASSWORD-VARIABLE", "The password variable name must start with INTAKE_MAILBOX_");
  if (parsed.authMethod === "OAUTH2") assertOauthTokenUrl(parsed.oauthTokenUrl as string); // throws IntakeConfigError when not allowed
  return { ...parsed, host: parsed.host.toLowerCase() };
}

type Target = { departmentId: string; documentTypeId: string; folderPath: string | null; ownerUserId: string };

/** The owner must be able to file here by hand; the folder, if any, must exist and belong to the department. */
async function assertCanFileInto(tenantId: string, viewerId: string, t: Target): Promise<void> {
  const [dept] = await sequelize.query<{ id: string; org_unit_id: string | null; is_active: boolean }>(
    "SELECT id, org_unit_id, is_active FROM departments WHERE id = :id AND tenant_id = :tenantId",
    { replacements: { id: t.departmentId, tenantId }, type: QueryTypes.SELECT },
  );
  if (!dept) throw new AppError(422, "ERR-DEPT-INVALID", "That department was not found in this organisation");
  if (!dept.is_active) throw new AppError(422, "ERR-DEPT-INVALID", "That department is deactivated");
  const [type] = await sequelize.query<{ id: string; department_id: string | null; org_unit_id: string | null; is_active: boolean }>(
    "SELECT id, department_id, org_unit_id, is_active FROM document_types WHERE id = :id AND tenant_id = :tenantId",
    { replacements: { id: t.documentTypeId, tenantId }, type: QueryTypes.SELECT },
  );
  if (!type) throw new AppError(422, "ERR-DOCTYPE-INVALID", "That document type was not found in this organisation");
  if (!type.is_active) throw new AppError(422, "ERR-DOCTYPE-INVALID", "That document type is deactivated");

  await assertNotHiddenUser(t.ownerUserId, viewerId);
  const owner = await sequelize.query<{ id: string }>(
    `SELECT u.id FROM users u JOIN user_tenants ut ON ut.user_id = u.id AND ut.tenant_id = :tenantId
      WHERE u.id = :ownerId AND u.is_active = TRUE AND u.deleted_at IS NULL`,
    { replacements: { ownerId: t.ownerUserId, tenantId }, type: QueryTypes.SELECT },
  );
  if (owner.length === 0) throw new AppError(422, "ERR-INTAKE-OWNER-INVALID", "The account to file as is not an active member of this organisation");
  const { roles, permissions } = await rolesAndPermissions(t.ownerUserId, tenantId);
  const ownerUser = { userId: t.ownerUserId, role: roles[0] ?? "EMPLOYEE", roles, tenantId, permissions: [...permissions] };
  assertDocumentTypeInScope(
    { departmentId: type.department_id, orgUnitId: type.org_unit_id },
    { id: dept.id, orgUnitId: dept.org_unit_id },
    ownerUser as Parameters<typeof assertDocumentTypeInScope>[2],
  );
  await ensureCanCreate(ownerUser as Parameters<typeof ensureCanCreate>[0], dept.id);

  if (t.folderPath) {
    const [folder] = await sequelize.query<{ department_id: string | null }>(
      "SELECT department_id FROM folder_nodes WHERE tenant_id = :tenantId AND path = :path AND is_active = TRUE",
      { replacements: { tenantId, path: t.folderPath }, type: QueryTypes.SELECT },
    );
    if (!folder) throw new AppError(422, "ERR-FOLDER-INVALID", "That folder does not exist in this organisation");
    if (folder.department_id && folder.department_id !== dept.id)
      throw new AppError(422, "ERR-FOLDER-DEPARTMENT-MISMATCH", "That folder belongs to a different department");
  }
}

/** Two sources must not watch the same folder or the same mailbox: they would only compete for the same items. */
async function assertNotWatchedTwice(tenantId: string, kind: "FOLDER" | "MAILBOX", cfg: Record<string, unknown>, exceptId: string | null): Promise<void> {
  const rows = await sequelize.query<{ id: string; name: string; config: Record<string, unknown> }>(
    "SELECT id, name, config FROM intake_sources WHERE tenant_id = :tenantId AND kind = :kind AND (:exceptId::uuid IS NULL OR id <> :exceptId::uuid)",
    { replacements: { tenantId, kind, exceptId }, type: QueryTypes.SELECT },
  );
  const same = rows.find((r) =>
    kind === "FOLDER"
      ? String(r.config.folder ?? "").toLowerCase() === String(cfg.folder).toLowerCase()
      : String(r.config.host).toLowerCase() === String(cfg.host).toLowerCase() &&
        String(r.config.user).toLowerCase() === String(cfg.user).toLowerCase() &&
        String(r.config.mailbox ?? "INBOX").toLowerCase() === String(cfg.mailbox ?? "INBOX").toLowerCase(),
  );
  if (same) throw new AppError(409, "ERR-INTAKE-ALREADY-WATCHED", `"${same.name}" already watches that ${kind === "FOLDER" ? "folder" : "mailbox"}`);
}

const isUniqueViolation = (err: unknown) => (err as { name?: string }).name === "SequelizeUniqueConstraintError";

// ---------------------------------------------------------------------------------------------------------------------------------------
// Creating, changing, removing

export async function createSource(user: CurrentUser, input: unknown): Promise<SourceView> {
  const data = createSourceSchema.parse(input);
  const cfg = normalizeConfig(user.tenantId, data.kind, data.config);
  const ownerUserId = data.ownerUserId ?? user.userId;
  await assertCanFileInto(user.tenantId, user.userId, { departmentId: data.departmentId, documentTypeId: data.documentTypeId, folderPath: data.folderPath ?? null, ownerUserId });
  await assertNotWatchedTwice(user.tenantId, data.kind, cfg, null);

  let id: string;
  try {
    id = await runInTransaction(async (t) => {
      const [row] = await sequelize.query<{ id: string }>(
        `INSERT INTO intake_sources (tenant_id, name, kind, enabled, department_id, document_type_id, folder_path, security_classification, owner_user_id, config, created_by)
         VALUES (:tenantId, :name, :kind, :enabled, :departmentId, :documentTypeId, :folderPath, :classification, :ownerUserId, :config::jsonb, :createdBy)
         RETURNING id`,
        {
          replacements: {
            tenantId: user.tenantId, name: data.name, kind: data.kind, enabled: data.enabled, departmentId: data.departmentId,
            documentTypeId: data.documentTypeId, folderPath: data.folderPath || null, classification: data.securityClassification,
            ownerUserId, config: JSON.stringify(cfg), createdBy: user.userId,
          },
          type: QueryTypes.SELECT, transaction: t,
        },
      );
      await writeAuditLog(
        { eventType: AUDIT_EVENTS.INTAKE_SOURCE_CREATED, tenantId: user.tenantId, userId: user.userId, userRole: user.role, actionDetails: { sourceId: row!.id, name: data.name, kind: data.kind, enabled: data.enabled } },
        t,
      );
      return row!.id;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new AppError(409, "ERR-INTAKE-NAME-TAKEN", "A source with that name already exists");
    throw err;
  }
  if (data.kind === "FOLDER") await ensureFolder(user.tenantId, cfg).catch(() => undefined); // best effort: the poll reports a real problem
  return (await listSources(user)).find((s) => s.id === id)!;
}

export async function updateSource(user: CurrentUser, id: string, input: unknown): Promise<SourceView> {
  const data = updateSourceSchema.parse(input);
  const row = await loadSourceRow(user.tenantId, id);
  const cfg = data.config ? normalizeConfig(user.tenantId, row.kind, data.config) : row.config;
  const next = {
    departmentId: data.departmentId ?? row.department_id,
    documentTypeId: data.documentTypeId ?? row.document_type_id,
    folderPath: data.folderPath === undefined ? row.folder_path : data.folderPath || null,
    ownerUserId: data.ownerUserId ?? row.owner_user_id,
  };
  const changesTarget = data.departmentId || data.documentTypeId || data.folderPath !== undefined || data.ownerUserId;
  // Re-checked only when what is filed where changes, or when the source is switched on (so a stale source cannot be enabled by accident).
  if (changesTarget || data.enabled === true) await assertCanFileInto(user.tenantId, user.userId, next);
  if (data.config) await assertNotWatchedTwice(user.tenantId, row.kind, cfg, id);

  const changed = Object.keys(data).filter((k) => (data as Record<string, unknown>)[k] !== undefined);
  try {
    await runInTransaction(async (t) => {
      await sequelize.query(
        `UPDATE intake_sources SET name = :name, enabled = :enabled, department_id = :departmentId, document_type_id = :documentTypeId, folder_path = :folderPath,
                security_classification = :classification, owner_user_id = :ownerUserId, config = :config::jsonb,
                last_error = CASE WHEN :clearError THEN NULL ELSE last_error END, last_error_at = CASE WHEN :clearError THEN NULL ELSE last_error_at END,
                updated_at = NOW()
          WHERE id = :id AND tenant_id = :tenantId`,
        {
          replacements: {
            id, tenantId: user.tenantId, name: data.name ?? row.name, enabled: data.enabled ?? row.enabled, departmentId: next.departmentId,
            documentTypeId: next.documentTypeId, folderPath: next.folderPath, classification: data.securityClassification ?? row.security_classification,
            ownerUserId: next.ownerUserId, config: JSON.stringify(cfg),
            // Whatever was wrong may be what was just changed: the next poll writes the truth again.
            clearError: Boolean(changesTarget || data.config || data.enabled === true),
          },
          type: QueryTypes.UPDATE, transaction: t,
        },
      );
      await writeAuditLog(
        { eventType: AUDIT_EVENTS.INTAKE_SOURCE_UPDATED, tenantId: user.tenantId, userId: user.userId, userRole: user.role, actionDetails: { sourceId: id, name: data.name ?? row.name, changed } },
        t,
      );
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new AppError(409, "ERR-INTAKE-NAME-TAKEN", "A source with that name already exists");
    throw err;
  }
  return (await listSources(user)).find((s) => s.id === id)!;
}

export async function deleteSource(user: CurrentUser, id: string): Promise<void> {
  const row = await loadSourceRow(user.tenantId, id);
  await runInTransaction(async (t) => {
    // The ledger goes with the source; the documents it filed stay exactly where they are.
    await sequelize.query("DELETE FROM intake_sources WHERE id = :id AND tenant_id = :tenantId", { replacements: { id, tenantId: user.tenantId }, type: QueryTypes.DELETE, transaction: t });
    await writeAuditLog(
      { eventType: AUDIT_EVENTS.INTAKE_SOURCE_DELETED, tenantId: user.tenantId, userId: user.userId, userRole: user.role, actionDetails: { sourceId: id, name: row.name, kind: row.kind } },
      t,
    );
  });
}

/**
 * Let a rejected or failed item be tried again: its ledger row is removed, so the same file dropped again (or, for a mailbox, the message marked
 * unread again) is treated as new. Filed items cannot be forgotten: that would let the same document be filed twice.
 */
export async function forgetItem(user: CurrentUser, sourceId: string, itemId: string): Promise<void> {
  await loadSourceRow(user.tenantId, sourceId);
  const gone = await sequelize.query<{ id: string }>(
    "DELETE FROM intake_items WHERE id = :itemId AND source_id = :sourceId AND tenant_id = :tenantId AND status IN ('REJECTED', 'FAILED') RETURNING id",
    { replacements: { itemId, sourceId, tenantId: user.tenantId }, type: QueryTypes.SELECT },
  );
  if (gone.length === 0) throw new AppError(409, "ERR-INTAKE-ITEM-STATE", "Only a rejected or failed item can be made ready to try again");
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Testing and polling

async function ensureFolder(tenantId: string, cfg: Record<string, unknown>): Promise<string> {
  const dir = resolveFolderUnderRoot(config.INTAKE_FOLDER_ROOT, tenantId, String(cfg.folder));
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

export type CheckResult = { name: string; ok: boolean; detail: string };

/** Everything a poll needs, tried without filing anything. */
export async function testSource(user: CurrentUser, id: string, open: MailboxOpener = openImapSession): Promise<{ ok: boolean; checks: CheckResult[] }> {
  const row = await loadSourceRow(user.tenantId, id);
  const source = toSource(row);
  const checks: CheckResult[] = [];
  try {
    await assertCanFileInto(user.tenantId, user.userId, { departmentId: source.departmentId, documentTypeId: source.documentTypeId, folderPath: source.folderPath, ownerUserId: source.ownerUserId });
    await loadTarget(source);
    checks.push({ name: "Where it is filed", ok: true, detail: "The department, document type, folder and filing account are valid, and the account may file there" });
  } catch (err) {
    checks.push({ name: "Where it is filed", ok: false, detail: err instanceof Error ? err.message : String(err) });
  }

  if (source.kind === "FOLDER") {
    try {
      const dir = await ensureFolder(user.tenantId, source.config);
      await fs.access(dir, fs.constants.R_OK | fs.constants.W_OK);
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const waiting = entries.filter((e) => e.isFile() && !isIgnoredFileName(e.name)).length;
      checks.push({ name: "Folder", ok: true, detail: `${dir} exists and can be read and written. ${waiting} file${waiting === 1 ? "" : "s"} waiting` });
    } catch (err) {
      checks.push({ name: "Folder", ok: false, detail: err instanceof IntakeConfigError ? err.message : `The folder cannot be used: ${(err as Error).message}` });
    }
  } else {
    const cfg = mailboxConfigSchema.parse(source.config) as MailboxConfig;
    const label = cfg.authMethod === "OAUTH2" ? "Access token" : "Password";
    const secret = await resolveMailboxSecret(cfg, { fresh: true });
    if (!secret.ok) {
      checks.push({ name: label, ok: false, detail: `${secret.problem}. Ask whoever runs the server to put it right, then restart the service` });
    } else {
      checks.push({ name: label, ok: true, detail: secret.summary });
      try {
        const session = await open(cfg, secret.secret);
        try {
          const unread = await session.listUnseen(1000);
          checks.push({ name: "Mailbox", ok: true, detail: `Signed in to ${cfg.host} as ${cfg.user}; ${unread.length} unread message${unread.length === 1 ? "" : "s"} in ${cfg.mailbox}` });
        } finally {
          await session.close().catch(() => undefined);
        }
      } catch (err) {
        checks.push({ name: "Mailbox", ok: false, detail: describeMailError(err, cfg) });
      }
    }
  }
  return { ok: checks.every((c) => c.ok), checks };
}

export type PollOptions = { open?: MailboxOpener; now?: Date };

/** The hour a "filed" notice is held back after the previous one, so a busy scanner is one notice an hour, not one a minute. */
const FILED_NOTICE_EVERY_MINUTES = 60;

/**
 * One poll of one source, with its bookkeeping: the status line, the audit row and the notices. Never throws: a failure is the source's last
 * error. Used by the worker and by "poll now".
 */
export async function pollSource(row: SourceRow, options: PollOptions = {}): Promise<PollResult> {
  const source = toSource(row);
  let result: PollResult;
  try {
    const target = await loadTarget(source);
    if (source.kind === "FOLDER") {
      const dir = resolveFolderUnderRoot(config.INTAKE_FOLDER_ROOT, source.tenantId, String(source.config.folder));
      const base = tenantIntakeDir(config.INTAKE_FOLDER_ROOT, source.tenantId);
      result = await pollFolderSource(source, target, dir, base, { now: options.now });
    } else {
      const cfg = mailboxConfigSchema.parse(source.config) as MailboxConfig;
      const secret = await resolveMailboxSecret(cfg);
      if (!secret.ok) {
        result = newPollResult();
        result.stopped = secret.problem;
      } else {
        result = await pollMailboxSource(source, target, cfg, secret.secret, options.open ?? openImapSession);
      }
    }
  } catch (err) {
    logger.warn({ err, sourceId: source.id }, "intake: a poll failed");
    result = newPollResult();
    result.stopped = err instanceof Error ? err.message : String(err);
  }
  await recordPoll(row, result, options.now ?? new Date()).catch((err) => logger.error({ err, sourceId: source.id }, "intake: could not record a poll"));
  return result;
}

async function recordPoll(row: SourceRow, result: PollResult, now: Date): Promise<void> {
  const tenantId = row.tenant_id;
  const stopped = result.stopped ? result.stopped.slice(0, 1000) : null;
  await withWorkerTenantContext(tenantId, async () => {
    await sequelize.query(
      `UPDATE intake_sources SET last_polled_at = :now, last_error = :error,
              last_error_at = CASE WHEN :error::text IS NULL THEN last_error_at WHEN last_error IS DISTINCT FROM :error::text THEN :now ELSE last_error_at END
        WHERE id = :id AND tenant_id = :tenantId`,
      { replacements: { id: row.id, tenantId, now, error: stopped }, type: QueryTypes.UPDATE },
    );
  });

  const recipients = [...new Set([row.owner_user_id, row.created_by])];
  const activeRecipients = await withWorkerTenantContext(tenantId, () =>
    sequelize.query<{ id: string }>(
      `SELECT u.id FROM users u JOIN user_tenants ut ON ut.user_id = u.id AND ut.tenant_id = :tenantId
        WHERE u.id IN (:ids) AND u.is_active = TRUE AND u.deleted_at IS NULL AND ${notPlatformAdminSql("u.id")}`,
      { replacements: { tenantId, ids: recipients }, type: QueryTypes.SELECT },
    ),
  );
  const recipientIds = activeRecipients.map((r) => r.id);

  // One audit row for what was filed and one for what was rejected, so a poll that did both leaves both on the trail (no user: the system acted).
  if (result.filed > 0) {
    await writeAuditLog({
      eventType: AUDIT_EVENTS.INTAKE_ITEM_FILED,
      tenantId,
      actionDetails: { sourceId: row.id, source: row.name, filed: result.filed, duplicates: result.duplicates, documentIds: result.filedDocumentIds.slice(0, 50) },
    }).catch((err) => logger.warn({ err }, "intake: could not write the intake audit row"));
  }
  if (result.rejected > 0) {
    await writeAuditLog({
      eventType: AUDIT_EVENTS.INTAKE_ITEM_REJECTED,
      tenantId,
      actionDetails: { sourceId: row.id, source: row.name, rejected: result.rejected, rejectedItems: result.rejectedItems.slice(0, 20) },
    }).catch((err) => logger.warn({ err }, "intake: could not write the intake audit row"));
  }
  if (recipientIds.length === 0) return;

  // Something could not be filed: said once, when it happens (each rejected item is rejected once).
  for (const item of result.rejectedItems.slice(0, 10)) {
    await fanOut({
      type: "INTAKE_FAILED", tenantId, recipientIds, severity: "WARNING",
      payload: { sourceId: row.id, sourceName: row.name, name: item.name, reason: item.reason },
    }).catch((err) => logger.warn({ err }, "intake: could not notify about a rejected item"));
  }
  // The source itself is stuck: said when the problem appears or changes, not on every poll it persists.
  if (stopped && stopped !== row.last_error) {
    await fanOut({
      type: "INTAKE_FAILED", tenantId, recipientIds, severity: "WARNING",
      payload: { sourceId: row.id, sourceName: row.name, name: "Incoming items", reason: stopped },
    }).catch((err) => logger.warn({ err }, "intake: could not notify about a stopped source"));
  }
  // Filed: at most one notice an hour per source, counting everything filed since the last one.
  if (result.filed > 0) {
    const since = row.last_filed_notice_at ? new Date(row.last_filed_notice_at) : new Date(row.created_at);
    if (now.getTime() - since.getTime() >= FILED_NOTICE_EVERY_MINUTES * 60_000 || !row.last_filed_notice_at) {
      const [{ n }] = await withWorkerTenantContext(tenantId, () =>
        sequelize.query<{ n: string }>(
          "SELECT COUNT(*) AS n FROM intake_items WHERE source_id = :id AND tenant_id = :tenantId AND status = 'FILED' AND updated_at > :since",
          { replacements: { id: row.id, tenantId, since }, type: QueryTypes.SELECT },
        ),
      );
      await fanOut({
        type: "INTAKE_FILED", tenantId, recipientIds, severity: "INFO",
        payload: { sourceId: row.id, sourceName: row.name, count: Number(n) },
      }).catch((err) => logger.warn({ err }, "intake: could not notify about filed items"));
      await withWorkerTenantContext(tenantId, () =>
        sequelize.query("UPDATE intake_sources SET last_filed_notice_at = :now WHERE id = :id AND tenant_id = :tenantId", {
          replacements: { id: row.id, tenantId, now }, type: QueryTypes.UPDATE,
        }),
      );
    }
  }
}

/** "Poll now" from the console. */
export async function pollNow(user: CurrentUser, id: string, options: PollOptions = {}): Promise<PollResult> {
  if (!config.INTAKE_ENABLED) throw new AppError(409, "ERR-INTAKE-DISABLED", "Intake is switched off on this server (INTAKE_ENABLED)");
  const row = await loadSourceRow(user.tenantId, id);
  return pollSource(row, options);
}

export type IntakeRunResult = { sources: number; filed: number; duplicates: number; rejected: number; stopped: number };

/** One pass over every enabled source of one organisation: what the worker calls on each tick. */
export async function runIntake(tenantId: string, options: PollOptions = {}): Promise<IntakeRunResult> {
  const out: IntakeRunResult = { sources: 0, filed: 0, duplicates: 0, rejected: 0, stopped: 0 };
  if (!config.INTAKE_ENABLED) return out;
  const rows = await withWorkerTenantContext(tenantId, () =>
    sequelize.query<SourceRow>(`SELECT ${SOURCE_COLUMNS} FROM intake_sources s WHERE s.tenant_id = :tenantId AND s.enabled = TRUE ORDER BY s.name`, {
      replacements: { tenantId }, type: QueryTypes.SELECT,
    }),
  );
  for (const row of rows) {
    out.sources++;
    const r = await pollSource(row, options);
    out.filed += r.filed;
    out.duplicates += r.duplicates;
    out.rejected += r.rejected;
    if (r.stopped) out.stopped++;
  }
  return out;
}

