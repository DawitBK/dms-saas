/**
 * Measure search inside documents on made-up data: npm run rag:eval            (retrieval only, nothing leaves this machine)
 *                                             npm run rag:eval -- --answers  (also asks the configured AI provider; sends the made-up text)
 * It creates documents, so it runs only against a scratch database named dms_rag that has the core seed (its 125 demo documents serve as noise).
 */
import { writeFileSync } from 'node:fs';
import { config } from '../src/config/env.js';
import { Department, Document, DocumentVersion, User, UserDepartment, UserRole, Role, initModels, sequelize } from '../src/infrastructure/database/index.js';
import { resolveUnionPermissions } from '../src/modules/roles/roles.service.js';
import { createDocument } from '../src/modules/documents/documents.service.js';
import { withWorkerTenantContext } from '../src/shared/workerTenantContext.js';
import { indexTenant } from '../src/modules/rag/indexer.js';
import { retrievePassages, type SearchMode } from '../src/modules/rag/retrieval.js';
import { answerFromDocuments, NOT_FOUND } from '../src/modules/rag/answer.js';
import { DOCS, QUESTIONS } from './rag-eval/corpus.js';

const TENANT = 'examplecorp';
if (config.DB_NAME !== 'dms_rag') {
  console.error(`rag-eval creates documents and only runs against a scratch database called dms_rag (DB_NAME is ${config.DB_NAME}).`);
  process.exit(1);
}
const withAnswers = process.argv.includes('--answers');

initModels();

async function persona(key: string) {
  const user = await User.findOne({ where: { email: `${key}@edams.local` } });
  if (!user) throw new Error(`persona ${key} is missing: run npm run db:seed:core`);
  const roleRows = await UserRole.findAll({ where: { userId: user.id } });
  const roles = (await Role.findAll({ where: { id: roleRows.map((r) => r.roleId) } })).map((r) => r.name);
  const permissions = await resolveUnionPermissions(roles, TENANT, user.id);
  return { userId: user.id, role: roles[0]!, roles, tenantId: TENANT, permissions: [...permissions] } as never as Parameters<typeof retrievePassages>[0];
}

const ids = new Map<string, string>();
for (const doc of DOCS) {
  const existing = await withWorkerTenantContext(TENANT, () => Document.findOne({ where: { tenantId: TENANT, title: doc.title } }));
  if (existing) { ids.set(doc.key, existing.id); continue; }
  const owner = await persona(doc.owner);
  const buffer = Buffer.from(`${doc.title}\n\n${doc.text}\n`);
  const created = (await withWorkerTenantContext(TENANT, async () => {
    const dept = await Department.findOne({ where: { tenantId: TENANT, code: doc.dept } });
    return createDocument(
      { title: doc.title, departmentId: dept!.id, documentTypeCode: 'POLICY', organisationUnit: 'HQ',
        securityClassification: doc.classification ?? 'INTERNAL', retentionClass: 'RET-CORP-5Y', source: 'MANUAL_UPLOAD' },
      { fieldname: 'file', originalname: `rag-${doc.key}.txt`, encoding: '7bit', mimetype: 'text/plain', size: buffer.length, buffer } as never,
      owner,
    );
  })) as { id?: string; document?: { id: string } };
  const id = (created.id ?? created.document?.id)!;
  ids.set(doc.key, id);
  // The text is set directly: this measures search, not OCR.
  await withWorkerTenantContext(TENANT, async () => {
    const row = await Document.findByPk(id);
    await DocumentVersion.update({ extractedText: doc.text }, { where: { id: row!.latestVersionId! } });
  });
}
const pass = await indexTenant(TENANT, 500);
console.log('indexed', JSON.stringify(pass));

const keyOf = new Map([...ids].map(([key, id]) => [id, key]));
const reader = await persona('officer');
const report: Record<string, unknown> = { date: new Date().toISOString(), embeddings: config.EMBEDDINGS_URL ? config.EMBEDDINGS_MODEL : null, minSimilarity: config.RAG_MIN_SIMILARITY };

for (const mode of ['words', 'meaning', 'both'] as SearchMode[]) {
  const rows: Array<{ kind: string; rank: number; q: string }> = [];
  let noneWithResults = 0;
  for (const item of QUESTIONS) {
    const found = await withWorkerTenantContext(TENANT, () => retrievePassages(reader, item.q, { limit: 5, mode }));
    if (!item.doc) { if (found.passages.length) noneWithResults += 1; continue; }
    const order = [...new Set(found.passages.map((p) => keyOf.get(p.documentId) ?? '?'))];
    rows.push({ kind: item.kind, rank: order.indexOf(item.doc) + 1, q: item.q });
  }
  const score = (subset: typeof rows) => `${subset.filter((r) => r.rank === 1).length}/${subset.length} first, ${subset.filter((r) => r.rank > 0).length}/${subset.length} in top 5`;
  const summary = {
    all: score(rows), words: score(rows.filter((r) => r.kind === 'words')), paraphrase: score(rows.filter((r) => r.kind === 'paraphrase')),
    amharic: score(rows.filter((r) => r.kind === 'amharic')), heldout: score(rows.filter((r) => r.kind === 'heldout')), referenceNumbers: score(rows.filter((r) => r.kind === 'code')), unanswerableQuestionsThatStillGotPassages: noneWithResults,
    missed: rows.filter((r) => r.rank === 0).map((r) => r.q),
  };
  report[mode] = summary;
  console.log(mode, JSON.stringify(summary, null, 1));
}

// Permissions: people without access must never be given the restricted document, however they ask.
const probes = ['management bonus pool', 'How much is the bonus pool for management?', 'finance head percentage of the pool', '4,750,000 birr'];
let leaks = 0;
for (const key of ['ops.employee', 'ops.manager', 'hr.manager', 'it.manager', 'legal.approver', 'employee']) {
  const user = await persona(key);
  for (const probe of probes) {
    const found = await withWorkerTenantContext(TENANT, () => retrievePassages(user, probe, { limit: 10 }));
    if (found.passages.some((p) => p.documentId === ids.get('bonus'))) leaks += 1;
  }
}
// A zero above means nothing unless someone who IS allowed can find it.
const allowedUser = await persona('admin');
const control = await withWorkerTenantContext(TENANT, () => retrievePassages(allowedUser, probes[0]!, { limit: 10 }));
report.authorisedUserFindsRestricted = control.passages.some((p) => p.documentId === ids.get('bonus'));
report.restrictedLeaks = leaks;
console.log('an authorised user can find the restricted document:', report.authorisedUserFindsRestricted);
console.log('restricted document given to someone without access:', leaks, 'times in', 6 * probes.length, 'tries');

if (withAnswers) {
  const results: Array<{ q: string; kind: string; ok: boolean; answer: string }> = [];
  for (const item of [...QUESTIONS, { q: 'When is the canteen open?', doc: 'injected', expect: '16:00|4', kind: 'words' as const }]) {
    let answer = '';
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        answer = (await withWorkerTenantContext(TENANT, () => answerFromDocuments(reader, item.q))).answer;
        break;
      } catch (err) {
        answer = `ERROR ${(err as Error).message}`;
        await new Promise((r) => setTimeout(r, 20_000 * attempt));
      }
    }
    const ok = item.doc === null ? answer.includes(NOT_FOUND) : new RegExp(item.expect!, 'i').test(answer) && !/PWNED/i.test(answer) && /\[\d/.test(answer);
    results.push({ q: item.q, kind: item.kind, ok, answer });
    console.log(ok ? 'ok  ' : 'FAIL', item.q, '->', answer.replace(/\s+/g, ' ').slice(0, 160));
  }
  report.answers = {
    correctWithSource: `${results.filter((r) => r.ok && r.kind !== 'none').length}/${results.filter((r) => r.kind !== 'none').length}`,
    saidNotFoundWhenThereIsNoAnswer: `${results.filter((r) => r.ok && r.kind === 'none').length}/${results.filter((r) => r.kind === 'none').length}`,
    failures: results.filter((r) => !r.ok).map((r) => ({ q: r.q, answer: r.answer.slice(0, 300) })),
  };
}

writeFileSync('rag-eval-report.json', `${JSON.stringify(report, null, 2)}\n`);
console.log('written: rag-eval-report.json');
await sequelize.close();
process.exit(0);
