import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';
import path from 'node:path';
import pg from 'pg';
import { apiLogin, apiGet, apiGetCached, bearer, createDraftDocument, type ApiSession } from './fixtures/api';

/**
 * The four flows of 2026-12-08 that were only proven with a mocked database until now, run over the real HTTP API and the real services
 * (tenant qa-lab, `npm run db:seed:qa`), with the database half read back with SQL:
 *
 *   1. the case-closed retention clock, with a real policy whose trigger is CASE_CLOSED: not started while the case is open, started on the
 *      day it closes (not from the document's own date), cleared again on reopen, never started for a document outside a case
 *   2. copies of a letter: an inside colleague, someone in a distribution list, an outside address and a printed-only copy, delivered once,
 *      on the real dispatch, and only then does the inside colleague's read access begin
 *   3. out-of-office: a step waiting on the absent person by name is handed to the stand-in the moment the period starts, steps that arrive
 *      later are handed by the sweep (run here as the worker runs it), once only, and nothing moves after the period is cancelled
 *   4. the daily digest: one notice and one outbox e-mail to a person with work waiting, none to someone who turned it off, none outside the
 *      sending window, and a second run on the same day sends nothing more
 *
 * The sweep and the digest are the worker's own functions, run by backend/test-scripts/run-absence-sweep.ts and run-daily-digest.ts (dev only,
 * like the e-signing expiry sweep in lifecycle.spec.ts). The digest is run for a working day about two months ahead so that today's real digest
 * is never claimed; the rows it makes are removed afterwards. Every test provisions its own rows, so the suite can be run any number of times.
 */

const API = 'http://localhost:7100/api/v1';
const RUN = `flow-${Date.now().toString(36)}`;
const BACKEND = path.join(__dirname, '..', 'backend');
const email = (k: string) => `qa.${k}@qa.local`;
const DAY = 86_400_000;

const sessions: Record<string, ApiSession> = {};
const as = async (key: string) => (sessions[key] ??= await apiLogin(email(key)));

async function call<T = any>(method: 'post' | 'put' | 'get', s: ApiSession, p: string, data?: unknown, expectOk = true): Promise<{ status: number; body: T }> {
  const res = await s.ctx[method](`${API}${p}`, { ...(method === 'get' ? {} : { data: data ?? {} }), headers: bearer(s) });
  const text = await res.text();
  const body = text ? JSON.parse(text) : {};
  if (expectOk) expect(res.status(), `${method.toUpperCase()} ${p} -> ${res.status()} ${text.slice(0, 400)}`).toBeLessThan(400);
  return { status: res.status(), body };
}
const post = <T = any>(s: ApiSession, p: string, data?: unknown, expectOk = true) => call<T>('post', s, p, data, expectOk);
const put = <T = any>(s: ApiSession, p: string, data?: unknown, expectOk = true) => call<T>('put', s, p, data, expectOk);
const get = <T = any>(s: ApiSession, p: string, expectOk = true) => call<T>('get', s, p, undefined, expectOk);
const unwrap = <T = any>(r: { body: any }): T => (r.body?.data ?? r.body) as T;

async function sql<T = any>(query: string, params: unknown[] = []): Promise<T[]> {
  const db = new pg.Client({ host: 'localhost', port: 5432, user: 'postgres', password: process.env.PGPASSWORD ?? 'change-me-dev-password', database: 'DMS' });
  await db.connect();
  try {
    await db.query("SELECT set_config('app.current_tenant', 'qa-lab', false)");
    return (await db.query(query, params)).rows as T[];
  } finally {
    await db.end();
  }
}

const runScript = (script: string, ...args: string[]) =>
  execSync(`npx tsx test-scripts/${script} ${args.join(' ')}`, { cwd: BACKEND, encoding: 'utf8', env: { ...process.env, NODE_ENV: 'development' } });
const lastJson = (out: string, tag: string) => JSON.parse(out.split('\n').find((l) => l.startsWith(`${tag} `))!.slice(tag.length + 1));

/** Approve a submitted-or-draft letter, sign it and return the id of the letter of record, ready for the registry to dispatch. */
async function signLetterForDispatch(id: string, author: ApiSession): Promise<string> {
  const head = await as('fin.head');
  const submitted = unwrap(await post(author, `/letters/${id}/submit`, { steps: [{ stepType: 'APPROVE', assignedUserId: head.user.id }] }));
  await post(head, `/letters/${id}/steps/${(submitted.approvalSteps as any[]).find((x) => x.status === 'PENDING').id}/decision`, { decision: 'APPROVE', comment: 'approved' });
  const signer = await as('fin.approver');
  await post(author, `/letters/${id}/initiate-signing`, { signatory: { assignedUserId: signer.user.id } });
  const pending = unwrap(await get(author, `/letters/${id}`));
  const request = ((await apiGet(signer, `/documents/${pending.documentId ?? pending.document?.id}/signing`)).data as any[])[0];
  const full = (await apiGet(signer, `/signing/${request.id}`)).data;
  const fieldId = (full.fields ?? [])[0]?.id;
  await post(signer, `/signing/${request.id}/recipients/${full.recipients.find((r: any) => r.dmsUserId === signer.user.id).id}/sign`, {
    fieldValues: fieldId ? [{ fieldId, value: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }] : [],
  });
  return (unwrap(await get(author, `/letters/${id}`)).documentId ?? pending.documentId ?? pending.document?.id) as string;
}

// ---- the mail catcher. The legs below the queue (the worker's mail job and the API's outbox poll) are only provable against a real SMTP
// server, so these tests use MailHog (the dev compose file's `mailhog`, SMTP 1025, API 8025; the same server DMS/backend/.env.development
// points at) and skip themselves when it is not there. They search by "containing" so they hold with or without EMAIL_REDIRECT_TO.
const MAILHOG = process.env.E2E_MAILHOG_URL ?? 'http://localhost:8025';
type Caught = { ID: string; Content: { Headers: Record<string, string[]> }; Raw: { Data: string } };
async function mailCatcherUp(): Promise<boolean> {
  try { return (await fetch(`${MAILHOG}/api/v2/messages?limit=1`)).ok; } catch { return false; }
}
async function mailContaining(text: string): Promise<Caught[]> {
  const res = await fetch(`${MAILHOG}/api/v2/search?kind=containing&query=${encodeURIComponent(text)}&limit=50`);
  return ((await res.json()) as { items: Caught[] }).items ?? [];
}
/** Poll until a message containing `text` that also satisfies `accept` has arrived; throws with what did arrive. */
async function waitForMail(text: string, accept: (m: Caught) => boolean = () => true, timeoutMs = 60_000): Promise<Caught> {
  const until = Date.now() + timeoutMs;
  let seen: Caught[] = [];
  while (Date.now() < until) {
    seen = await mailContaining(text);
    const hit = seen.find(accept);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`no matching e-mail containing "${text}" arrived in ${timeoutMs / 1000}s; subjects seen: ${JSON.stringify(seen.map((m) => m.Content.Headers.Subject?.[0]))}`);
}
/** A header as a person reads it: MailHog returns non-ASCII headers as MIME encoded words (RFC 2047). */
function decodeHeader(value: string): string {
  const word = /=\?utf-8\?([qb])\?([^?]*)\?=/gi;
  return value.replace(/\?=\s+(?==\?)/g, '?=').replace(/(?:=\?utf-8\?[qb]\?[^?]*\?=)+/gi, (run) =>
    Buffer.concat([...run.matchAll(word)].map(([, kind, text]) => kind.toLowerCase() === 'b'
      ? Buffer.from(text, 'base64')
      : Buffer.from(text.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1'))).toString('utf8'));
}
/** The subject the product wrote. With EMAIL_REDIRECT_TO set the mailer puts "[dev → who]" in front, which also forces the encoding. */
const subjectOf = (m: Caught) => decodeHeader(m.Content.Headers.Subject?.[0] ?? '').replace(/^\[dev → [^\]]*\]\s*/, '');
/** The raw message with quoted-printable undone, so wording can be searched whatever the line breaks did to it. */
const readable = (m: Caught) => m.Raw.Data.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
let mailUp = false;

async function hqFinance(s: ApiSession) {
  const orgUnits = (await apiGet(s, '/org-units')).data as { id: string; code: string }[];
  const departments = (await apiGet(s, '/departments')).data as { id: string; code: string; orgUnitId: string }[];
  const orgUnit = orgUnits.find((o) => o.code === 'HQ')!;
  return { orgUnit, department: departments.find((d) => d.code === 'FIN' && d.orgUnitId === orgUnit.id)! };
}

/** A draft outgoing letter by `authorKey`; with `approverKey` it is also submitted, so a step waits on that person by name. */
async function letter(authorKey: string, subject: string, approverKey?: string) {
  const author = await as(authorKey);
  const { orgUnit, department } = await hqFinance(author);
  const created = unwrap(await post(author, '/letters', {
    orgUnitId: orgUnit.id, departmentId: department.id, subject, bodyHtml: `<p>${subject}</p>`, letterType: 'OUT',
    correspondent: 'Flow Correspondent', correspondentEmail: 'flow@example.com',
  }));
  if (!approverKey) return { id: created.id as string, author, stepId: '' };
  const approver = await as(approverKey);
  const submitted = unwrap(await post(author, `/letters/${created.id}/submit`, { steps: [{ stepType: 'APPROVE', assignedUserId: approver.user.id }] }));
  const step = (submitted.approvalSteps as any[]).find((x) => x.status === 'PENDING');
  return { id: created.id as string, author, stepId: step.id as string };
}
const pendingStep = async (s: ApiSession, letterId: string) =>
  (unwrap(await get(s, `/letters/${letterId}`)).approvalSteps as any[]).find((x) => x.status === 'PENDING');
const notificationsOf = async (s: ApiSession) => unwrap<any[]>(await get(s, '/notifications'));
const businessDay = (offsetDays: number) => new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);

// ------------------------------------------------------------------------------------------------------------------------------------------
test.describe.serial('the case-closed retention clock, with a real CASE_CLOSED policy', () => {
  const code = `RET-E2E-${RUN}`.toUpperCase().slice(0, 50);
  let admin: ApiSession;
  let caseId = '';
  const docs: Record<'old' | 'plain' | 'outside', string> = { old: '', plain: '', outside: '' };

  test.afterAll(async () => {
    await sql('UPDATE retention_policies SET is_active = FALSE WHERE code = $1', [code]);
  });

  test('a policy triggered by "case closed" is created; its documents have no clock while the case is open', async () => {
    admin = await as('sysadmin');
    await post(admin, '/retention', { code, name: `E2E case-closed ${RUN}`, retentionYears: 3, triggerEvent: 'CASE_CLOSED', disposalAction: 'REVIEW', authority: 'e2e flow' });
    const twoYearsAgo = new Date(Date.now() - 2 * 365 * DAY).toISOString().slice(0, 10);
    // `old` carries a trigger date two years back: if the clock ran from the document instead of the case it would end a year from now.
    docs.old = (await createDraftDocument(admin, { title: `${RUN} old record`, retentionClass: code, retentionTriggerDate: twoYearsAgo })).id;
    docs.plain = (await createDraftDocument(admin, { title: `${RUN} plain record`, retentionClass: code })).id;
    docs.outside = (await createDraftDocument(admin, { title: `${RUN} record outside any case`, retentionClass: code })).id;
    caseId = unwrap(await post(admin, '/cases', { title: `${RUN} dispute`, documentIds: [docs.old, docs.plain] })).id;

    const open = unwrap(await get(admin, `/cases/${caseId}`));
    expect(open.status).toBe('OPEN');
    expect((open.documents as any[]).map((d) => d.disposalEligibleDate)).toEqual([null, null]);
  });

  test('closing the case starts the clock on the day it closes, for the case\'s documents only', async () => {
    const closed = unwrap(await post(admin, `/cases/${caseId}/close`, { closureNote: 'settled' }));
    expect(closed.retentionClocksStarted).toBe(2);
    const view = unwrap(await get(admin, `/cases/${caseId}`));
    expect(view.status).toBe('CLOSED');
    const expected = new Date(view.closedAt);
    expected.setUTCFullYear(expected.getUTCFullYear() + 3);
    for (const d of view.documents as any[]) {
      expect(d.disposalEligibleDate, `${d.title} has no clock after the case closed`).toBeTruthy();
      expect(Math.abs(new Date(d.disposalEligibleDate).getTime() - expected.getTime()), `${d.title}: eligible ${d.disposalEligibleDate}, expected about ${expected.toISOString()}`).toBeLessThan(2 * DAY);
    }
    const [outside] = await sql('SELECT disposal_eligible_date FROM documents WHERE id = $1', [docs.outside]);
    expect(outside.disposal_eligible_date, 'a document in no case must not get a clock').toBeNull();
  });

  test('a closed case takes no more documents; reopening clears the clocks; closing again starts them again', async () => {
    const late = await post(admin, `/cases/${caseId}/documents`, { documentIds: [docs.outside] }, false);
    expect(late.status).toBe(409);

    const reopened = unwrap(await post(admin, `/cases/${caseId}/reopen`));
    expect(reopened.status).toBe('OPEN');
    const view = unwrap(await get(admin, `/cases/${caseId}`));
    expect((view.documents as any[]).map((d) => d.disposalEligibleDate)).toEqual([null, null]);

    const again = unwrap(await post(admin, `/cases/${caseId}/close`, { closureNote: 'settled again' }));
    expect(again.retentionClocksStarted).toBe(2);
    const audit = await sql("SELECT count(*)::int AS n FROM audit_logs WHERE event_type IN ('CASE_CLOSED', 'CASE_REOPENED') AND action_details LIKE $1", [`%${caseId}%`]);
    expect(audit[0].n, 'close, reopen and close again are three audit rows').toBe(3);
  });

  test('once disposal is authorised for one of its documents the case can no longer be reopened', async () => {
    await sql("UPDATE retention_applications SET disposal_authorised_at = NOW() WHERE document_id = $1", [docs.old]);
    const refused = await post(admin, `/cases/${caseId}/reopen`, undefined, false);
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toMatch(/disposal/i);
    await sql("UPDATE retention_applications SET disposal_authorised_at = NULL WHERE document_id = $1", [docs.old]);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------
test.describe.serial('copies of a letter are delivered once, on dispatch', () => {
  test('inside, listed, outside and printed-only copies; the inside reader gets access only when it is dispatched', async () => {
    const subject = `${RUN} letter with copies`;
    const { id, author } = await letter('fin.staff1', subject);
    const insider = await as('hr.staff');
    const listed = await as('eng.head');
    const stranger = await as('ops.staff');

    // The registry keeps the distribution lists (letter:register); the drafter only picks one.
    const list = unwrap(await post(await as('records'), '/letters/distribution-lists', { name: `${RUN} list`, members: [{ userId: listed.user.id }] }));
    const stored = unwrap<any[]>(await put(author, `/letters/${id}/cc`, {
      recipients: [{ userId: insider.user.id }, { name: 'Outside Auditor', email: 'auditor@example.com' }, { name: 'Printed Copy Only' }],
      listIds: [list.id],
    }));
    expect(stored).toHaveLength(4);
    expect(stored.every((c) => c.notifiedAt === null)).toBe(true);

    // Before dispatch nobody named only in the copy list can read the letter.
    for (const who of [insider, listed, stranger]) expect((await get(who, `/letters/${id}`, false)).status).toBeGreaterThanOrEqual(400);

    // approve -> sign -> dispatch, as lifecycle.spec.ts does it
    const recordDocId = await signLetterForDispatch(id, author);
    // The letter of record exists now, and the two inside readers still cannot open it: a copy is sent on dispatch, not before.
    expect(recordDocId).toBeTruthy();
    for (const who of [insider, listed]) expect((await get(who, `/documents/${recordDocId}`, false)).status).toBeGreaterThanOrEqual(400);
    const records = await as('records');
    const dispatch = await post(records, `/letters/${id}/dispatches`, { channel: 'EMAIL', recipientName: 'Flow Correspondent', recipientAddress: 'flow@example.com' });
    expect(dispatch.status).toBeLessThan(400);

    // Every copy is marked delivered, and the two inside readers can now open the letter; the stranger still cannot.
    const after = unwrap(await get(author, `/letters/${id}`));
    expect(after.ccRecipients).toHaveLength(4);
    expect((after.ccRecipients as any[]).every((c) => Boolean(c.notifiedAt)), 'every copy is marked delivered').toBe(true);
    for (const who of [insider, listed]) {
      expect((await get(who, `/letters/${id}`, false)).status, 'a copied inside reader can open the letter after dispatch').toBe(200);
      const copies = (await notificationsOf(who)).filter((n) => n.type === 'LETTER_COPY' && n.letterId === id);
      expect(copies, 'exactly one copy notice').toHaveLength(1);
    }
    expect((await get(stranger, `/letters/${id}`, false)).status).toBeGreaterThanOrEqual(400);
    // ...and can open the letter of record itself (the PDF that went out); the stranger still cannot.
    for (const who of [insider, listed]) expect((await get(who, `/documents/${recordDocId}`, false)).status, 'a copied reader can open the letter of record').toBe(200);
    expect((await get(stranger, `/documents/${recordDocId}`, false)).status).toBeGreaterThanOrEqual(400);

    const audit = await sql("SELECT action_details FROM audit_logs WHERE event_type = 'LETTER_COPIES_SENT' AND action_details LIKE $1", [`%${id}%`]);
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0].action_details)).toMatchObject({ internal: 2, external: 2, emailed: 1 });

    // A second dispatch of the same letter does not send the copies again.
    await post(records, `/letters/${id}/dispatches`, { channel: 'EMAIL', recipientName: 'Flow Correspondent', recipientAddress: 'flow@example.com' }, false);
    for (const who of [insider, listed]) {
      expect((await notificationsOf(who)).filter((n) => n.type === 'LETTER_COPY' && n.letterId === id)).toHaveLength(1);
    }
    const rows = await sql("SELECT count(*)::int AS n FROM audit_logs WHERE event_type = 'LETTER_COPIES_SENT' AND action_details LIKE $1", [`%${id}%`]);
    expect(rows[0].n, 'a repeat dispatch has nothing left to send, so it writes no second copy-sent row').toBe(1);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------
test.describe.serial('the e-mails of a dispatched letter really arrive (needs MailHog, the API outbox poll and the worker)', () => {
  test.beforeAll(async () => { mailUp = await mailCatcherUp(); });
  test.beforeEach(() => { test.skip(!mailUp, `no mail catcher at ${MAILHOG} (docker compose -f docker-compose.dev.yml up -d mailhog)`); });

  test('the correspondent, the outside copy (with the letter attached) and the inside copy each get their mail', async () => {
    const subject = `${RUN} letter by mail`;
    const outsideCopy = `copy-${RUN}@example.com`;
    const correspondent = `corr-${RUN}@example.com`;
    const { id, author } = await letter('fin.staff1', subject);
    const insider = await as('hr.staff');
    await put(author, `/letters/${id}/cc`, { recipients: [{ userId: insider.user.id }, { name: 'Outside Copy', email: outsideCopy }] });
    await signLetterForDispatch(id, author);
    const dispatch = await post(await as('records'), `/letters/${id}/dispatches`, { channel: 'EMAIL', recipientName: 'Flow Correspondent', recipientAddress: correspondent });
    expect(dispatch.status).toBeLessThan(400);

    const main = await waitForMail(correspondent);
    expect(readable(main)).toMatch(/received official correspondence/);
    expect(readable(main), 'the letter itself is attached').toMatch(/Content-Disposition: attachment;[^]*?\.pdf/i);

    const copy = await waitForMail(outsideCopy);
    expect(subjectOf(copy)).toContain(subject);
    expect(readable(copy), 'says it is a copy, and to whom the letter was addressed').toMatch(/copied on official correspondence[^]*Flow Correspondent|a copy of the letter below, addressed to Flow Correspondent/);
    expect(readable(copy), 'the outside copy carries the letter').toMatch(/Content-Disposition: attachment;[^]*?\.pdf/i);

    const inside = await waitForMail(email('hr.staff'), (m) => readable(m).includes(RUN));
    expect(subjectOf(inside)).toMatch(/^\[DMS\]/);
    // Once each: a second dispatch of the same letter mails no copy again.
    await post(await as('records'), `/letters/${id}/dispatches`, { channel: 'EMAIL', recipientName: 'Flow Correspondent', recipientAddress: correspondent }, false);
    await new Promise((r) => setTimeout(r, 8000));
    expect((await mailContaining(outsideCopy)).filter((m) => subjectOf(m).includes(subject)), 'the outside copy is mailed once').toHaveLength(1);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------
test.describe.serial('out-of-office hands waiting steps to the stand-in', () => {
  let absenceId = '';
  let approver: ApiSession;
  let standIn: ApiSession;

  const cancelOpenPeriods = async () => {
    for (const s of [await as('fin.approver'), await as('fin.head')]) {
      const mine = unwrap<{ mine: Array<{ id: string; status: string }> }>(await get(s, '/absences/mine'));
      for (const a of mine.mine.filter((x) => x.status === 'ACTIVE')) await post(s, `/absences/${a.id}/cancel`, undefined, false);
    }
  };
  test.beforeAll(async () => {
    approver = await as('fin.approver');
    standIn = await as('fin.head');
    await cancelOpenPeriods();
  });
  test.afterAll(cancelOpenPeriods);

  test('a step already waiting on the absent person is handed over the moment the period starts', async () => {
    const first = await letter('fin.staff1', `${RUN} waiting before leave`, 'fin.approver');
    expect((await pendingStep(first.author, first.id)).assignedUserId).toBe(approver.user.id);

    const created = unwrap(await post(approver, '/absences', {
      standInUserId: standIn.user.id, startsOn: businessDay(-1), endsOn: businessDay(3), reason: `${RUN} annual leave`,
    }));
    absenceId = created.id;
    expect(created.phase).toBe('ACTIVE');
    expect(created.redirectedCount, 'handed over at creation, not at the next sweep').toBeGreaterThanOrEqual(1);

    expect((await pendingStep(first.author, first.id)).assignedUserId, 'the step now waits on the stand-in').toBe(standIn.user.id);
    const redirects = unwrap<any[]>(await get(approver, `/absences/${absenceId}/redirects`));
    expect(redirects.find((r) => r.itemId === first.id)).toMatchObject({ kind: 'LETTER', stepId: first.stepId });
    expect((await notificationsOf(standIn)).some((n) => n.type === 'ABSENCE_STAND_IN'), 'the stand-in is told').toBe(true);

    // The stand-in can decide it; the absent person no longer can.
    expect((await post(approver, `/letters/${first.id}/steps/${first.stepId}/decision`, { decision: 'APPROVE' }, false)).status).toBeGreaterThanOrEqual(400);
    await post(standIn, `/letters/${first.id}/steps/${first.stepId}/decision`, { decision: 'APPROVE', comment: 'covering' });

    const audit = await sql("SELECT count(*)::int AS n FROM audit_logs WHERE event_type = 'ABSENCE_STEPS_REDIRECTED' AND action_details LIKE $1", [`%${absenceId}%`]);
    expect(audit[0].n).toBeGreaterThanOrEqual(1);
  });

  test('a step that arrives later waits until the sweep, which hands it over once and only once', async () => {
    const later = await letter('fin.staff1', `${RUN} arrives during leave`, 'fin.approver');
    expect((await pendingStep(later.author, later.id)).assignedUserId, 'not moved until the sweep runs').toBe(approver.user.id);

    const sweep = lastJson(runScript('run-absence-sweep.ts', 'qa-lab'), 'SWEEP');
    expect(sweep.handed).toBeGreaterThanOrEqual(1);
    expect((await pendingStep(later.author, later.id)).assignedUserId).toBe(standIn.user.id);
    expect(unwrap<any[]>(await get(approver, `/absences/${absenceId}/redirects`)).some((r) => r.itemId === later.id)).toBe(true);

    expect(lastJson(runScript('run-absence-sweep.ts', 'qa-lab'), 'SWEEP').handed, 'a second sweep finds nothing left to hand over').toBe(0);
    const rows = await sql('SELECT count(*)::int AS n FROM absence_redirects WHERE absence_id = $1 AND step_id = $2', [absenceId, later.stepId]);
    expect(rows[0].n).toBe(1);
    await post(standIn, `/letters/${later.id}/steps/${later.stepId}/decision`, { decision: 'APPROVE', comment: 'covering' });
  });

  test('a period cannot overlap another of the same person, and cancelling it ends the hand-over', async () => {
    const overlap = await post(approver, '/absences', { standInUserId: standIn.user.id, startsOn: businessDay(0), endsOn: businessDay(1) }, false);
    expect(overlap.status).toBe(409);
    // The stand-in is covering for the absent person on these dates, so they cannot be away themselves: their own cover would hold nothing.
    const whileCovering = await post(standIn, '/absences', { standInUserId: (await as('records')).user.id, startsOn: businessDay(0), endsOn: businessDay(1) }, false);
    expect(whileCovering.status).toBe(409);
    expect(JSON.stringify(whileCovering.body)).toContain('ERR-ABSENT-IS-STAND-IN');

    expect(unwrap(await post(approver, `/absences/${absenceId}/cancel`)).status).toBe('CANCELLED');
    const after = await letter('fin.staff1', `${RUN} after leave`, 'fin.approver');
    lastJson(runScript('run-absence-sweep.ts', 'qa-lab'), 'SWEEP');
    expect((await pendingStep(after.author, after.id)).assignedUserId, 'nothing is handed over once the period is cancelled').toBe(approver.user.id);
    await post(approver, `/letters/${after.id}/steps/${after.stepId}/decision`, { decision: 'APPROVE' });
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------
test.describe.serial('the daily digest', () => {
  // About two months ahead, a Monday-to-Friday, 09:00 on the business clock (Etc/GMT-3, UTC+3, no daylight saving).
  const offset = 40 + (Date.now() % 300);
  let day = businessDay(offset);
  while ([0, 6].includes(new Date(`${day}T12:00:00Z`).getUTCDay())) day = businessDay(offset + (new Date(`${day}T12:00:00Z`).getUTCDay() === 6 ? 2 : 1));
  const inWindow = `${day}T09:00:00+03:00`;
  const atNight = `${day}T03:00:00+03:00`;
  let startedAt = '';
  let waiting: ApiSession;
  let optedOut: ApiSession;

  test.afterAll(async () => {
    await sql('DELETE FROM digest_log WHERE digest_date = $1::date', [day]);
    if (startedAt) {
      await sql("DELETE FROM notifications WHERE type = 'DAILY_DIGEST' AND created_at >= $1", [startedAt]);
      await sql("DELETE FROM outbox_events WHERE type = 'DIGEST.DAILY' AND created_at >= $1", [startedAt]);
    }
    if (optedOut) await put(optedOut, '/users/me/notification-prefs', { dailyDigest: true }, false);
  });

  test('a person with work waiting gets one notice and one e-mail; a person who turned it off gets none', async () => {
    startedAt = new Date(Date.now() - 2000).toISOString(); // only what this run makes is removed afterwards
    waiting = await as('fin.approver');
    optedOut = await as('fin.head');
    await letter('fin.staff1', `${RUN} digest item A`, 'fin.approver');
    await letter('fin.staff1', `${RUN} digest item B`, 'fin.head');
    await put(optedOut, '/users/me/notification-prefs', { dailyDigest: false });
    expect((unwrap(await get(optedOut, '/users/me/notification-prefs')) as { dailyDigest: boolean }).dailyDigest).toBe(false);

    const outside = lastJson(runScript('run-daily-digest.ts', 'qa-lab', atNight), 'DIGEST');
    expect(outside, 'nothing is sent at 03:00').toEqual({ considered: 0, sent: 0, empty: 0, failed: 0 });

    const run = lastJson(runScript('run-daily-digest.ts', 'qa-lab', inWindow), 'DIGEST');
    expect(run.failed).toBe(0);
    expect(run.sent).toBeGreaterThanOrEqual(1);
    expect(run.considered).toBe(run.sent + run.empty);

    const mine = (await notificationsOf(waiting)).filter((n) => n.type === 'DAILY_DIGEST' && n.createdAt >= startedAt);
    expect(mine).toHaveLength(1);
    expect(mine[0].title).toMatch(/waiting on you/);
    expect(mine[0].body).toMatch(/^You have \d+ items? waiting/);
    expect((await notificationsOf(optedOut)).filter((n) => n.type === 'DAILY_DIGEST' && n.createdAt >= startedAt)).toHaveLength(0);

    const mail = await sql("SELECT payload FROM outbox_events WHERE type = 'DIGEST.DAILY' AND created_at >= $1", [startedAt]);
    const recipients = mail.map((m) => JSON.parse(m.payload).recipientUserId);
    expect(recipients.filter((r) => r === waiting.user.id)).toHaveLength(1);
    expect(recipients).not.toContain(optedOut.user.id);
    const log = await sql('SELECT user_id, item_count FROM digest_log WHERE digest_date = $1::date', [day]);
    expect(log.find((l) => l.user_id === waiting.user.id)?.item_count).toBeGreaterThanOrEqual(1);
    expect(log.some((l) => l.user_id === optedOut.user.id), 'a person who opted out is not even counted as handled').toBe(false);
  });

  test('a second run on the same day sends nothing more', async () => {
    const again = lastJson(runScript('run-daily-digest.ts', 'qa-lab', inWindow), 'DIGEST');
    expect(again.sent).toBe(0);
    expect((await notificationsOf(waiting)).filter((n) => n.type === 'DAILY_DIGEST' && n.createdAt >= startedAt)).toHaveLength(1);
  });

  test('the digest e-mail really arrives for the person with work waiting, and never for the one who turned it off', async () => {
    mailUp = await mailCatcherUp();
    test.skip(!mailUp, `no mail catcher at ${MAILHOG}`);
    const sent = await waitForMail(waiting.user.email ?? email('fin.approver'), (m) => /waiting on you\b/.test(readable(m)) && /^\[DMS\]/.test(subjectOf(m)));
    expect(readable(sent)).toMatch(/Open My Work/);
    expect(readable(sent)).toMatch(/You can turn this summary off under Settings, Notifications/);
    const toOptedOut = (await mailContaining(optedOut.user.email ?? email('fin.head'))).filter((m) => /waiting on you\b/.test(readable(m)) && new Date(m.Content.Headers.Date?.[0] ?? 0).toISOString() >= startedAt);
    expect(toOptedOut, 'no digest mail for a person who turned it off').toHaveLength(0);
  });
});
