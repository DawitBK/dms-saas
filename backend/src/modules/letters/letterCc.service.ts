// CC ("copy to") lists on letters, and the registry's distribution lists.
//
// Rules, each pinned by a test:
//   * only an OUTGOING letter has a copy list, and only its drafter (or the platform administrator acting as one) edits it, and only while the
//     letter is a draft or returned: the approvers decide on the letter including its copy list, and the signatory signs a draft that already
//     prints it, so it is frozen on submit;
//   * an internal recipient must be an active member of this organisation (never the hidden platform administrator); the name is the account's
//     own, never what the client typed; an external recipient is a name with an optional, validated address;
//   * the same person twice (same account, or same address in any case) is kept once; at most 30 recipients;
//   * choosing a distribution list copies its members onto the letter at that moment (a snapshot);
//   * copies are sent when the letter is dispatched, once per recipient: internal people get an in-app notice and read access to the letter's
//     documents (and, through the letter scope, to the letter itself), external people with an address get the letter by e-mail. A recipient
//     who already had a copy (notified_at) is never sent another, so dispatching twice does not repeat anything;
//   * a person with only an internal copy never gains any right to change the letter: the read scope is widened, the write scope is not.

import { QueryTypes, type Transaction } from 'sequelize';
import { sequelize } from '../../infrastructure/database/index.js';
import { AppError } from '../../core/AppError.js';
import { logger } from '../../core/logger.js';
import { AUDIT_EVENTS } from '../audit/auditEvents.js';
import { writeAuditLog } from '../audit/audit.service.js';
import { fanOut } from '../notifications/notifications.service.js';
import { createQueue } from '../../infrastructure/queue/queues.js';
import { runInTransaction } from '../../shared/transaction.js';
import { notPlatformAdminSql } from '../../shared/platformAdmin.js';
import { actsAsPlatformAdmin } from '../../shared/platformAdminActs.js';
import { businessDate } from '../../shared/businessTime.js';
import { EDITABLE_STATES } from './LetterStateMachine.js';
import { grantLetterCopyReaders } from './letterDocumentAcl.js';
import {
  MAX_CC_RECIPIENTS,
  dedupeCc,
  distributionListSchema,
  formatCcLine,
  setLetterCcSchema,
  type CcEntryInput,
  type ResolvedCc,
} from './letterCcFormat.js';

type CurrentUser = { userId: string; role: string; roles?: string[]; tenantId: string; permissions?: string[] };

export type CcView = ResolvedCc & { id: string; position: number; notifiedAt: string | null };

type CcRow = {
  id: string;
  position: number;
  kind: 'USER' | 'EXTERNAL';
  user_id: string | null;
  name: string;
  email: string | null;
  organization: string | null;
  notified_at: Date | null;
};

const toView = (r: CcRow): CcView => ({
  id: r.id,
  position: r.position,
  kind: r.kind,
  userId: r.user_id,
  name: r.name,
  email: r.email,
  organization: r.organization,
  notifiedAt: r.notified_at ? new Date(r.notified_at).toISOString() : null,
});

const isInternal = (e: CcEntryInput): e is { userId: string } => 'userId' in e;

/** Turn what a client sent into resolved recipients: internal ids become the account's own name and address, external ones are normalised. */
export async function resolveCcEntries(entries: CcEntryInput[], tenantId: string, tx?: Transaction): Promise<ResolvedCc[]> {
  const ids = [...new Set(entries.filter(isInternal).map((e) => e.userId))];
  const byId = new Map<string, { name: string; email: string }>();
  if (ids.length > 0) {
    const rows = await sequelize.query<{ id: string; first_name: string; last_name: string; email: string }>(
      `SELECT u.id, u.first_name, u.last_name, u.email
         FROM users u INNER JOIN user_tenants ut ON ut.user_id = u.id AND ut.tenant_id = :tenantId
        WHERE u.id IN (:ids) AND u.is_active = TRUE AND u.deleted_at IS NULL AND ${notPlatformAdminSql('u.id')}`,
      { replacements: { tenantId, ids }, type: QueryTypes.SELECT, transaction: tx },
    );
    for (const r of rows ?? []) byId.set(r.id, { name: `${r.first_name} ${r.last_name}`.trim() || r.email, email: r.email });
  }
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length > 0) {
    throw new AppError(422, 'ERR-CC-USER-INVALID', 'A copy recipient is not an active member of this organisation', { userIds: missing });
  }
  return entries.map((e): ResolvedCc => {
    if (isInternal(e)) {
      const who = byId.get(e.userId)!;
      return { kind: 'USER', userId: e.userId, name: who.name, email: who.email, organization: null };
    }
    return { kind: 'EXTERNAL', userId: null, name: e.name, email: e.email ?? null, organization: e.organization ?? null };
  });
}

export async function listLetterCc(letterId: string, tenantId: string, tx?: Transaction): Promise<CcView[]> {
  const rows = await sequelize.query<CcRow>(
    `SELECT id, position, kind, user_id, name, email, organization, notified_at
       FROM letter_cc_recipients WHERE letter_id = :letterId AND tenant_id = :tenantId ORDER BY position`,
    { replacements: { letterId, tenantId }, type: QueryTypes.SELECT, transaction: tx },
  );
  return (rows ?? []).map(toView);
}

/** The "CC:" line for a letter, read from its stored list (used when the signable draft and the letter of record are rendered). */
export async function ccLineForLetter(letterId: string, tenantId: string, tx?: Transaction): Promise<string | null> {
  return formatCcLine(await listLetterCc(letterId, tenantId, tx));
}

/** The "CC:" line for a preview of a letter that has no row yet, from the same entries the compose form would save. */
export async function ccLineForEntries(entries: CcEntryInput[] | undefined, tenantId: string): Promise<string | null> {
  if (!entries || entries.length === 0) return null;
  return formatCcLine(dedupeCc(await resolveCcEntries(entries.slice(0, MAX_CC_RECIPIENTS), tenantId)));
}

async function loadListMembers(listIds: string[], tenantId: string, tx?: Transaction): Promise<CcEntryInput[]> {
  if (listIds.length === 0) return [];
  const lists = await sequelize.query<{ id: string }>(
    'SELECT id FROM letter_distribution_lists WHERE id IN (:listIds) AND tenant_id = :tenantId',
    { replacements: { listIds, tenantId }, type: QueryTypes.SELECT, transaction: tx },
  );
  if ((lists ?? []).length !== new Set(listIds).size) throw new AppError(404, 'ERR-DISTRIBUTION-LIST-NOT-FOUND', 'Distribution list not found');
  const rows = await sequelize.query<CcRow>(
    `SELECT id, position, kind, user_id, name, email, organization, NULL AS notified_at
       FROM letter_distribution_list_members WHERE list_id IN (:listIds) AND tenant_id = :tenantId ORDER BY list_id, position`,
    { replacements: { listIds, tenantId }, type: QueryTypes.SELECT, transaction: tx },
  );
  return (rows ?? []).map((r): CcEntryInput =>
    r.kind === 'USER'
      ? { userId: r.user_id as string }
      : { name: r.name, email: r.email ?? undefined, organization: r.organization ?? undefined },
  );
}

/** Replace a letter's copy list. Returns the stored list. */
export async function setLetterCc(letterId: string, input: unknown, user: CurrentUser): Promise<CcView[]> {
  const data = setLetterCcSchema.parse(input);
  const found = await sequelize.query<{ id: string; created_by: string; direction: string; status: string; reference_number: string | null }>(
    'SELECT id, created_by, direction, status, reference_number FROM letters WHERE id = :letterId AND tenant_id = :tenantId',
    { replacements: { letterId, tenantId: user.tenantId }, type: QueryTypes.SELECT },
  );
  const letter = found?.[0];
  if (!letter) throw new AppError(404, 'ERR-LETTER-NOT-FOUND', 'Letter not found');
  if (letter.created_by !== user.userId && !actsAsPlatformAdmin(user)) {
    throw new AppError(403, 'ERR-LETTER-NOT-OWNER', 'Only the drafter can change who is copied');
  }
  if (letter.direction !== 'OUTGOING') throw new AppError(409, 'ERR-LETTER-DIRECTION', 'Only an outgoing letter has a copy list');

  return runInTransaction(async (tx) => {
    // Re-assert the state under the row lock: a submit that committed in between must win.
    const locked = await sequelize.query<{ status: string }>(
      'SELECT status FROM letters WHERE id = :letterId AND tenant_id = :tenantId FOR UPDATE',
      { replacements: { letterId, tenantId: user.tenantId }, type: QueryTypes.SELECT, transaction: tx },
    );
    const status = locked?.[0]?.status ?? letter.status;
    if (!EDITABLE_STATES.includes(status as (typeof EDITABLE_STATES)[number])) {
      throw new AppError(409, 'ERR-LETTER-STATE-INVALID', `The copy list cannot be changed while the letter is ${status}`);
    }
    const fromLists = await loadListMembers(data.listIds, user.tenantId, tx);
    const resolved = dedupeCc(await resolveCcEntries([...data.recipients, ...fromLists], user.tenantId, tx));
    if (resolved.length > MAX_CC_RECIPIENTS) {
      throw new AppError(422, 'ERR-CC-TOO-MANY', `A letter can be copied to at most ${MAX_CC_RECIPIENTS} recipients`);
    }
    await sequelize.query('DELETE FROM letter_cc_recipients WHERE letter_id = :letterId AND tenant_id = :tenantId', {
      replacements: { letterId, tenantId: user.tenantId },
      type: QueryTypes.DELETE,
      transaction: tx,
    });
    for (let i = 0; i < resolved.length; i++) {
      const c = resolved[i];
      await sequelize.query(
        `INSERT INTO letter_cc_recipients (tenant_id, letter_id, position, kind, user_id, name, email, organization, added_by)
         VALUES (:tenantId, :letterId, :position, :kind, :userId, :name, :email, :organization, :addedBy)`,
        {
          replacements: { tenantId: user.tenantId, letterId, position: i, kind: c.kind, userId: c.userId, name: c.name, email: c.email, organization: c.organization, addedBy: user.userId },
          type: QueryTypes.INSERT,
          transaction: tx,
        },
      );
    }
    await writeAuditLog(
      {
        eventType: AUDIT_EVENTS.LETTER_CC_UPDATED,
        tenantId: user.tenantId,
        userId: user.userId,
        userRole: user.role,
        actionDetails: { letterId, recipients: resolved.length, internal: resolved.filter((c) => c.kind === 'USER').length },
      },
      tx,
    );
    return listLetterCc(letterId, user.tenantId, tx);
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Sending the copies (called by recordDispatch)
// ---------------------------------------------------------------------------------------------------------------------------------------

type DispatchedLetter = {
  id: string;
  tenantId: string;
  createdBy: string;
  referenceNumber: string | null;
  subject: string;
  correspondent: string | null;
  qrPayload: string | null;
  documentId: string | null;
  coverSheetDocumentId: string | null;
  attachmentDocumentId: string | null;
};

/**
 * Send the copy to every recipient who has not had one yet. Best effort in the same way the main dispatch e-mail is: a failure is logged and
 * the recipient keeps no "copy sent" mark, so the next dispatch (or a retry) sends it; it never fails the dispatch itself.
 */
export async function deliverLetterCopies(
  letter: DispatchedLetter,
  dispatchId: string,
  actor: CurrentUser,
): Promise<{ internal: number; external: number; emailed: number }> {
  const none = { internal: 0, external: 0, emailed: 0 };
  try {
    const pending = (await listLetterCc(letter.id, letter.tenantId)).filter((c) => !c.notifiedAt);
    if (pending.length === 0) return none;

    const internal = pending.filter((c) => c.kind === 'USER' && c.userId);
    const external = pending.filter((c) => c.kind === 'EXTERNAL');
    const externalMarkedNow = external.filter((c) => !c.email).map((c) => c.id);

    await runInTransaction(async (tx) => {
      if (internal.length > 0) await grantLetterCopyReaders(letter, internal.map((c) => c.userId as string), tx);
      const markNow = [...internal.map((c) => c.id), ...externalMarkedNow];
      if (markNow.length > 0) {
        await sequelize.query('UPDATE letter_cc_recipients SET notified_at = NOW() WHERE id IN (:ids) AND tenant_id = :tenantId', {
          replacements: { ids: markNow, tenantId: letter.tenantId },
          type: QueryTypes.UPDATE,
          transaction: tx,
        });
      }
    });

    if (internal.length > 0) {
      await fanOut({
        type: 'LETTER_COPY',
        tenantId: letter.tenantId,
        recipientIds: internal.map((c) => c.userId as string),
        severity: 'INFO',
        payload: { letterId: letter.id, referenceNumber: letter.referenceNumber, subject: letter.subject },
      });
    }

    let emailed = 0;
    const withAddress = external.filter((c) => c.email);
    if (withAddress.length > 0) {
      const queue = createQueue('EMAILS');
      if (!queue) {
        logger.warn({ letterId: letter.id }, 'EMAILS queue unavailable (Redis not configured): copies by e-mail not sent');
      } else {
        const attachDocumentIds = [letter.documentId, letter.coverSheetDocumentId].filter((id): id is string => Boolean(id));
        for (const c of withAddress) {
          try {
            await queue.add(
              'LETTER.DISPATCH_EMAIL',
              {
                to: c.email,
                type: 'LETTER.DISPATCH_EMAIL',
                tenantId: letter.tenantId,
                payload: {
                  referenceNumber: letter.referenceNumber,
                  subject: letter.subject,
                  dateStr: businessDate(),
                  verifyUrl: letter.qrPayload,
                  hasCoverSheet: Boolean(letter.coverSheetDocumentId),
                  isCopy: true,
                  copyAddressee: letter.correspondent,
                },
                attachDocumentIds,
              },
              { jobId: `letter-copy-${dispatchId}-${c.id}` },
            );
            await sequelize.query('UPDATE letter_cc_recipients SET notified_at = NOW() WHERE id = :id AND tenant_id = :tenantId', {
              replacements: { id: c.id, tenantId: letter.tenantId },
              type: QueryTypes.UPDATE,
            });
            emailed++;
          } catch (err) {
            logger.warn({ err, letterId: letter.id, ccId: c.id }, 'Failed to queue a copy e-mail');
          }
        }
        await queue.close();
      }
    }

    await writeAuditLog({
      eventType: AUDIT_EVENTS.LETTER_COPIES_SENT,
      tenantId: letter.tenantId,
      userId: actor.userId,
      userRole: actor.role,
      actionDetails: { letterId: letter.id, dispatchId, internal: internal.length, external: external.length, emailed },
    });
    return { internal: internal.length, external: external.length, emailed };
  } catch (err) {
    logger.warn({ err, letterId: letter.id }, 'Sending letter copies failed; the dispatch itself is recorded');
    return none;
  }
}

/** Letters this person was sent a copy of (their own read grant in the letter scope). */
export async function copiedLetterIds(userId: string, tenantId: string): Promise<string[]> {
  const rows = await sequelize.query<{ letter_id: string }>(
    'SELECT DISTINCT letter_id FROM letter_cc_recipients WHERE user_id = :userId AND tenant_id = :tenantId AND notified_at IS NOT NULL',
    { replacements: { userId, tenantId }, type: QueryTypes.SELECT },
  );
  return (rows ?? []).map((r) => r.letter_id);
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Who can be copied
// ---------------------------------------------------------------------------------------------------------------------------------------

export type CcCandidate = { id: string; name: string; email: string };

/** Active members of this organisation matching a name or address, for the compose form's picker. The hidden platform administrator never appears. */
export async function searchCcCandidates(user: CurrentUser, q: string): Promise<CcCandidate[]> {
  const term = q.trim().slice(0, 100);
  if (term.length < 2) return [];
  const rows = await sequelize.query<{ id: string; first_name: string; last_name: string; email: string }>(
    `SELECT u.id, u.first_name, u.last_name, u.email
       FROM users u INNER JOIN user_tenants ut ON ut.user_id = u.id AND ut.tenant_id = :tenantId
      WHERE u.is_active = TRUE AND u.deleted_at IS NULL AND ${notPlatformAdminSql('u.id')}
        AND (u.email ILIKE :like ESCAPE '!' OR (u.first_name || ' ' || u.last_name) ILIKE :like ESCAPE '!')
      ORDER BY u.first_name, u.last_name LIMIT 15`,
    { replacements: { tenantId: user.tenantId, like: `%${term.replace(/[%_!]/g, (m) => '!' + m)}%` }, type: QueryTypes.SELECT },
  );
  return (rows ?? []).map((r) => ({ id: r.id, name: `${r.first_name} ${r.last_name}`.trim() || r.email, email: r.email }));
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Distribution lists
// ---------------------------------------------------------------------------------------------------------------------------------------

export type DistributionListView = {
  id: string;
  name: string;
  description: string | null;
  members: Array<ResolvedCc & { id: string }>;
};

async function loadLists(tenantId: string, id?: string): Promise<DistributionListView[]> {
  const lists = await sequelize.query<{ id: string; name: string; description: string | null }>(
    `SELECT id, name, description FROM letter_distribution_lists WHERE tenant_id = :tenantId ${id ? 'AND id = :id' : ''} ORDER BY lower(name)`,
    { replacements: { tenantId, id }, type: QueryTypes.SELECT },
  );
  if (!lists || lists.length === 0) return [];
  const members = await sequelize.query<CcRow & { list_id: string }>(
    `SELECT id, list_id, position, kind, user_id, name, email, organization, NULL AS notified_at
       FROM letter_distribution_list_members WHERE tenant_id = :tenantId AND list_id IN (:ids) ORDER BY list_id, position`,
    { replacements: { tenantId, ids: lists.map((l) => l.id) }, type: QueryTypes.SELECT },
  );
  return lists.map((l) => ({
    id: l.id,
    name: l.name,
    description: l.description,
    members: (members ?? [])
      .filter((m) => m.list_id === l.id)
      .map((m) => ({ id: m.id, kind: m.kind, userId: m.user_id, name: m.name, email: m.email, organization: m.organization })),
  }));
}

export const listDistributionLists = (tenantId: string) => loadLists(tenantId);

function uniqueNameViolation(err: unknown): boolean {
  const e = err as { name?: string; original?: { code?: string }; parent?: { code?: string } };
  return e?.name === 'SequelizeUniqueConstraintError' || e?.original?.code === '23505' || e?.parent?.code === '23505';
}

async function writeMembers(listId: string, members: ResolvedCc[], tenantId: string, tx: Transaction): Promise<void> {
  await sequelize.query('DELETE FROM letter_distribution_list_members WHERE list_id = :listId AND tenant_id = :tenantId', {
    replacements: { listId, tenantId },
    type: QueryTypes.DELETE,
    transaction: tx,
  });
  for (let i = 0; i < members.length; i++) {
    const m = members[i];
    await sequelize.query(
      `INSERT INTO letter_distribution_list_members (tenant_id, list_id, position, kind, user_id, name, email, organization)
       VALUES (:tenantId, :listId, :position, :kind, :userId, :name, :email, :organization)`,
      {
        replacements: { tenantId, listId, position: i, kind: m.kind, userId: m.userId, name: m.name, email: m.email, organization: m.organization },
        type: QueryTypes.INSERT,
        transaction: tx,
      },
    );
  }
}

export async function createDistributionList(user: CurrentUser, input: unknown): Promise<DistributionListView> {
  const data = distributionListSchema.parse(input);
  return runInTransaction(async (tx) => {
    const members = dedupeCc(await resolveCcEntries(data.members, user.tenantId, tx));
    let id: string;
    try {
      const rows = await sequelize.query<{ id: string }>(
        `INSERT INTO letter_distribution_lists (tenant_id, name, description, created_by) VALUES (:tenantId, :name, :description, :userId) RETURNING id`,
        { replacements: { tenantId: user.tenantId, name: data.name, description: data.description ?? null, userId: user.userId }, type: QueryTypes.SELECT, transaction: tx },
      );
      id = rows[0].id;
    } catch (err) {
      if (uniqueNameViolation(err)) throw new AppError(409, 'ERR-DISTRIBUTION-LIST-NAME-TAKEN', `A distribution list named "${data.name}" already exists`);
      throw err;
    }
    await writeMembers(id, members, user.tenantId, tx);
    await writeAuditLog(
      { eventType: AUDIT_EVENTS.DISTRIBUTION_LIST_CREATED, tenantId: user.tenantId, userId: user.userId, userRole: user.role, actionDetails: { listId: id, name: data.name, members: members.length } },
      tx,
    );
    return (await loadLists(user.tenantId, id))[0];
  });
}

export async function updateDistributionList(user: CurrentUser, id: string, input: unknown): Promise<DistributionListView> {
  const data = distributionListSchema.parse(input);
  return runInTransaction(async (tx) => {
    const members = dedupeCc(await resolveCcEntries(data.members, user.tenantId, tx));
    let updated: Array<{ id: string }>;
    try {
      updated = await sequelize.query<{ id: string }>(
        `UPDATE letter_distribution_lists SET name = :name, description = :description, updated_at = NOW()
          WHERE id = :id AND tenant_id = :tenantId RETURNING id`,
        { replacements: { id, tenantId: user.tenantId, name: data.name, description: data.description ?? null }, type: QueryTypes.SELECT, transaction: tx },
      );
    } catch (err) {
      if (uniqueNameViolation(err)) throw new AppError(409, 'ERR-DISTRIBUTION-LIST-NAME-TAKEN', `A distribution list named "${data.name}" already exists`);
      throw err;
    }
    if (!updated?.[0]) throw new AppError(404, 'ERR-DISTRIBUTION-LIST-NOT-FOUND', 'Distribution list not found');
    await writeMembers(id, members, user.tenantId, tx);
    await writeAuditLog(
      { eventType: AUDIT_EVENTS.DISTRIBUTION_LIST_UPDATED, tenantId: user.tenantId, userId: user.userId, userRole: user.role, actionDetails: { listId: id, name: data.name, members: members.length } },
      tx,
    );
    return (await loadLists(user.tenantId, id))[0];
  });
}

export async function deleteDistributionList(user: CurrentUser, id: string): Promise<void> {
  await runInTransaction(async (tx) => {
    const gone = await sequelize.query<{ id: string; name: string }>(
      'DELETE FROM letter_distribution_lists WHERE id = :id AND tenant_id = :tenantId RETURNING id, name',
      { replacements: { id, tenantId: user.tenantId }, type: QueryTypes.SELECT, transaction: tx },
    );
    if (!gone?.[0]) throw new AppError(404, 'ERR-DISTRIBUTION-LIST-NOT-FOUND', 'Distribution list not found');
    await writeAuditLog(
      { eventType: AUDIT_EVENTS.DISTRIBUTION_LIST_DELETED, tenantId: user.tenantId, userId: user.userId, userRole: user.role, actionDetails: { listId: id, name: gone[0].name } },
      tx,
    );
  });
}
