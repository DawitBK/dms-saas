/**
 * One command that shows search inside documents working on a RUNNING system: npm run rag:smoke
 * It uploads two real PDFs through the API, waits for the worker to read and index them, searches, asks a question and checks that a
 * person without access gets nothing. It uploads documents, so it refuses anything but a scratch database named dms_rag.
 */
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { config } from '../src/config/env.js';

if (config.DB_NAME !== 'dms_rag') {
  console.error(`rag-smoke uploads documents and only runs against a scratch database called dms_rag (DB_NAME is ${config.DB_NAME}).`);
  process.exit(1);
}
const BASE = `http://127.0.0.1:${config.PORT}/api/v1`;

async function call(token: string | null, method: string, path: string, body?: unknown) {
  const form = body instanceof FormData;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body && !form ? { 'content-type': 'application/json' } : {}) },
    body: form ? body : body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
async function signIn(email: string): Promise<string> {
  const res = await call(null, 'POST', '/auth/login', { email });
  // A person who belongs to more than one organisation chooses one first.
  const pre = res.body?.preTenantToken ?? res.body?.data?.preTenantToken;
  const chosen = pre ? await call(pre, 'POST', '/auth/select-tenant', { tenantId: 'examplecorp' }) : res;
  const token = chosen.body?.accessToken ?? chosen.body?.data?.accessToken ?? chosen.body?.token;
  if (!token) throw new Error(`sign-in failed for ${email}: ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
  return token;
}
async function pdf(lines: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage();
  lines.forEach((line, i) => page.drawText(line, { x: 40, y: 780 - i * 18, size: 11, font }));
  return doc.save();
}

const run = Date.now().toString(36);
const admin = await signIn('admin@edams.local');
const outsider = await signIn('ops.employee@edams.local');
const departments = await call(admin, 'GET', '/departments?limit=200');
const list: any[] = departments.body?.data ?? departments.body ?? [];
const fin = list.find((d) => d.code === 'FIN');

async function upload(title: string, classification: string, lines: string[]) {
  const form = new FormData();
  form.set('title', title);
  form.set('departmentId', fin.id);
  form.set('documentTypeCode', 'POLICY');
  form.set('organisationUnit', 'HQ');
  form.set('securityClassification', classification);
  form.set('retentionClass', 'RET-CORP-5Y');
  form.set('source', 'MANUAL_UPLOAD');
  form.set('file', new Blob([Buffer.from(await pdf(lines))], { type: 'application/pdf' }), `${title.replace(/\W+/g, '-')}.pdf`);
  const res = await call(admin, 'POST', '/documents', form);
  console.log(`upload "${title}": HTTP ${res.status}`, res.status >= 300 ? JSON.stringify(res.body).slice(0, 300) : '');
  if (res.status >= 300) process.exit(1);
}

await upload(`Generator service agreement ${run}`, 'INTERNAL', [
  'Generator service agreement between the company and Rift Power Services.',
  'The diesel generator is serviced every 250 running hours by the contractor.',
  'The yearly service fee is 74,500 birr, paid in two equal parts.',
  'A breakdown is attended within four hours of the call, including weekends.',
]);
await upload(`Board salary resolution ${run}`, 'RESTRICTED', [
  'Board resolution on the chief executive package.',
  'The chief executive receives a housing allowance of 95,000 birr per month.',
  'This resolution is restricted to the board.',
]);

let found: any = null;
for (let i = 0; i < 60 && !found; i++) {
  await new Promise((r) => setTimeout(r, 3000));
  const res = await call(admin, 'GET', `/search/content?q=${encodeURIComponent('how fast will they come if the generator breaks')}`);
  if (res.body?.hits?.some((h: any) => h.title.includes(run))) found = res.body;
}
if (!found) {
  console.error('FAIL: the uploaded PDF never became searchable');
  process.exit(1);
}
console.log('\nsearch "how fast will they come if the generator breaks" -> meaning used:', found.meaningUsed);
for (const h of found.hits.slice(0, 3)) console.log('  ', h.title, JSON.stringify(h.matched));

// The tenant's consent switch for AI (off by default). This is a scratch database.
const consent = await call(admin, 'PATCH', '/tenants/examplecorp/feature-flags', { flag: 'ai_processing', enabled: true });
if (consent.status >= 300) console.log('could not switch AI consent on:', consent.status, JSON.stringify(consent.body).slice(0, 200));
const asked = await call(admin, 'POST', '/ai/ask', { question: 'How quickly is a generator breakdown attended, and what is the yearly fee?' });
console.log('\nask -> HTTP', asked.status);
console.log('  answer:', asked.body?.data?.answer ?? JSON.stringify(asked.body).slice(0, 300));
for (const s of asked.body?.data?.sources?.filter((x: any) => x.cited) ?? []) console.log(`  source [${s.number}] ${s.title}`);

const mine = await call(admin, 'GET', `/search/content?q=${encodeURIComponent('chief executive housing allowance')}`);
const theirs = await call(outsider, 'GET', `/search/content?q=${encodeURIComponent('chief executive housing allowance')}`);
const sees = (r: any) => Boolean(r.body?.hits?.some((h: any) => h.title === `Board salary resolution ${run}`));
console.log('\nrestricted resolution: admin sees it:', sees(mine), '| other department employee sees it:', sees(theirs), `(HTTP ${theirs.status})`);
const theirAnswer = await call(outsider, 'POST', '/ai/ask', { question: 'What is the chief executive housing allowance?' });
const text = String(theirAnswer.body?.data?.answer ?? theirAnswer.body?.error?.message ?? '');
console.log('  their question -> HTTP', theirAnswer.status, ':', text.slice(0, 160));
const ok = asked.status === 200 && sees(mine) && !sees(theirs) && !text.includes('95,000');
console.log(ok ? '\nPASS' : '\nFAIL');
process.exit(ok ? 0 : 1);
