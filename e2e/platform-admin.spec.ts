import { test, expect, request, type Page, type Response } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import pg from 'pg';
import { apiLogin, apiGet, bearer, type ApiSession } from './fixtures/api';
import { signIn } from './fixtures/app';

/**
 * The platform administrator, in a real browser and over the real HTTP API (dev database, tenant qa-lab).
 *
 *   1. Invisible: an ordinary administrator walks the pages and the API; nothing that comes back (any JSON body) contains
 *      the platform administrator's id or address, or the name of its permission or role.
 *   2. Omnipotent over business safeguards: the platform administrator approves a document it submitted itself (an ordinary
 *      author is refused the same step with ERR-SELF-APPROVAL), and the audit trail and the approval chain show an
 *      ordinary viewer nothing of it afterwards.
 *   3. The screen agrees with the server: signed in as the platform administrator, the document page offers Approve on a
 *      step assigned to somebody else, and clicking it works.
 *
 * The address of the platform administrator is read from the database at run time and never printed.
 */

const API = 'http://localhost:7100/api/v1';
const email = (k: string) => `qa.${k}@qa.local`;

type Hidden = { ids: string[]; emails: string[] };
let hidden: Hidden;
let paEmail: string;
const sessions: Record<string, ApiSession> = {};
async function as(key: string) { return (sessions[key] ??= await apiLogin(email(key))); }

/** Sign the platform administrator in over the API, whatever shape its login takes (one role or several, one tenant or several), and land in the QA tenant (it may enter any tenant). */
async function paApiLogin(): Promise<ApiSession> {
  const ctx = await request.newContext();
  const post = async (path: string, data: unknown, token?: string) =>
    (await ctx.post(`${API}${path}`, { data, headers: token ? { Authorization: `Bearer ${token}` } : {} })).json();
  let step = await post('/auth/login', { email: paEmail });
  if (step.roleSelectionRequired) step = await post('/auth/select-role', { roleName: 'PLATFORM_ADMIN' }, step.preRoleToken);
  if (step.tenantSelectionRequired) {
    const tenantId: string = step.availableTenants?.includes('qa-lab') ? 'qa-lab' : step.availableTenants?.[0];
    step = await post('/auth/select-tenant', { tenantId }, step.preTenantToken);
    if (step.roleSelectionRequired) step = await post('/auth/select-role', { roleName: 'PLATFORM_ADMIN' }, step.preRoleToken);
  }
  let token: string = step.token ?? step.accessToken;
  expect(token, 'signing in returned no token').toBeTruthy();
  let user = step.user;
  if (user?.tenantId !== 'qa-lab') {
    const switched = await post('/auth/switch-tenant', { tenantId: 'qa-lab' }, token);
    token = switched.token ?? switched.accessToken;
    expect(token, 'switching to the QA tenant returned no token').toBeTruthy();
    user = switched.user ?? user;
  }
  expect(user?.permissions ?? [], 'the session does not carry the platform administrator permission').toContain('platform:admin');
  return { ctx, token, user };
}

/** The same through the real screens: login form, then the role picker (PLATFORM_ADMIN). */
async function paBrowserSignIn(page: Page): Promise<void> {
  await page.goto('/login');
  await page.getByRole('textbox', { name: /email/i }).fill(paEmail);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await page.waitForURL(/\/(dashboard|select-tenant|select-role)/, { timeout: 60_000 });
  if (page.url().includes('/select-role')) {
    await page.getByRole('button', { name: /platform.?admin/i }).first().click();
    await page.waitForURL(/\/dashboard/, { timeout: 60_000 });
  }
  await expect(page).toHaveURL(/\/dashboard/);
  // The screens sign this account in as its everyday role; the profile page offers the other role it holds. Switch to it.
  const acting = async () => JSON.parse((await page.evaluate(() => window.localStorage.getItem('edams-auth'))) ?? '{}').state?.permissions as string[] | undefined;
  if (!(await acting())?.includes('platform:admin')) {
    await page.goto('/settings');
    const open = page.getByText(/profile|your account|my account/i).first();
    const switchButton = page.getByRole('button', { name: /^platform admin$/i });
    if (!(await switchButton.isVisible().catch(() => false))) await open.click().catch(() => undefined);
    await expect(switchButton).toBeVisible({ timeout: 30_000 });
    await switchButton.click();
    await expect.poll(async () => (await acting())?.includes('platform:admin'), { timeout: 30_000 }).toBe(true);
  }
  // The account lives in the home tenant; the workspace switcher (shown to this account only) moves it to the QA tenant.
  await page.goto('/dashboard');
  const switcher = page.getByRole('button', { name: /examplecorp|qa lab/i }).first();
  await expect(switcher).toBeVisible({ timeout: 30_000 });
  if (!/qa lab/i.test(await switcher.innerText())) {
    await switcher.click();
    await page.getByRole('menuitem', { name: /qa lab/i }).first().click();
    await expect(page.getByRole('button', { name: /qa lab/i }).first()).toBeVisible({ timeout: 30_000 });
  }
}

async function pdfBytes(title: string) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  page.drawText(title, { x: 50, y: 760, size: 16, font: await pdf.embedFont(StandardFonts.Helvetica) });
  return Buffer.from(await pdf.save());
}

async function post(s: ApiSession, path: string, data?: unknown) {
  const res = await s.ctx.post(`${API}${path}`, { data: data ?? {}, headers: bearer(s) });
  const text = await res.text();
  return { status: res.status(), text, body: text ? JSON.parse(text) : {} };
}

async function uploadDoc(s: ApiSession, title: string) {
  const orgUnits = (await apiGet(s, '/org-units')).data as { id: string; code: string; name: string }[];
  const departments = (await apiGet(s, '/departments')).data as { id: string; code: string; orgUnitId: string }[];
  const orgUnit = orgUnits.find((o) => o.code === 'HQ')!;
  const department = departments.find((d) => d.code === 'FIN' && d.orgUnitId === orgUnit.id)!;
  const res = await s.ctx.post(`${API}/documents`, {
    headers: bearer(s),
    multipart: {
      title, departmentId: department.id, documentTypeCode: 'QA-APSG', organisationUnit: orgUnit.name, securityClassification: 'INTERNAL',
      retentionClass: 'RET-CORP-5Y', source: 'MANUAL_UPLOAD', file: { name: 'pa.pdf', mimeType: 'application/pdf', buffer: await pdfBytes(title) },
    },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  const body = await res.json();
  return (body.data ?? body) as { id: string };
}

async function chainOf(s: ApiSession, docId: string) {
  const c = (await apiGet(s, `/approvals/DOCUMENT/${docId}/chain`)) as any;
  return c.data ?? c;
}

function leaks(text: string): string[] {
  const found: string[] = [];
  for (const id of hidden.ids) if (text.includes(id)) found.push('the platform administrator id');
  for (const e of hidden.emails) if (text.toLowerCase().includes(e.toLowerCase())) found.push('the platform administrator address');
  if (/platform:admin/i.test(text)) found.push('the permission name platform:admin');
  if (/PLATFORM_ADMIN/.test(text)) found.push('the role name PLATFORM_ADMIN');
  return found;
}

test.beforeAll(async () => {
  const db = new pg.Client({ host: 'localhost', port: 5432, user: 'postgres', password: process.env.PGPASSWORD ?? 'change-me-dev-password', database: 'DMS' });
  await db.connect();
  const { rows } = await db.query(
    `SELECT DISTINCT u.id, u.email FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id WHERE r.name = 'PLATFORM_ADMIN'`,
  );
  await db.end();
  expect(rows.length, 'the dev database has no platform administrator to test with').toBeGreaterThan(0);
  hidden = { ids: rows.map((r) => r.id), emails: rows.map((r) => r.email) };
  paEmail = rows[0].email;
});

test.describe.configure({ mode: 'serial' });
// Every test signs in for itself: the cached administrator session the other specs share would answer /login before a different person could.
test.use({ storageState: { cookies: [], origins: [] } });

test('1. an ordinary administrator, walking the pages in a browser, is never shown the platform administrator', async ({ page }) => {
  const bodies: { url: string; text: string }[] = [];
  page.on('response', async (res: Response) => {
    const url = res.url();
    if (!url.includes('/api/v1/')) return;
    const type = res.headers()['content-type'] ?? '';
    if (!type.includes('json')) return;
    try { bodies.push({ url, text: await res.text() }); } catch { /* a navigation cancelled the body */ }
  });

  await signIn(page, email('sysadmin'));
  const routes = [
    '/dashboard', '/dashboard/documents', '/dashboard/mywork', '/dashboard/letters', '/dashboard/forms/submissions', '/dashboard/signing',
    '/dashboard/notifications', '/dashboard/reports', '/dashboard/trash', '/settings',
    '/operations', '/operations?panel=users', '/operations?panel=roles', '/operations?panel=audit', '/operations?panel=legalHold',
  ];
  for (const route of routes) {
    await page.goto(route);
    await page.waitForLoadState('networkidle', { timeout: 45_000 }).catch(() => undefined);
    await expect(page.locator('text=/Unhandled Runtime Error|Application error: a client-side exception/i')).toHaveCount(0);
    const pageText = await page.locator('body').innerText();
    expect(leaks(pageText), `visible text of ${route}`).toEqual([]);
  }

  // The API reads an administrator's screens are built on, read directly as well.
  const admin = await as('sysadmin');
  for (const path of ['/users?limit=200', '/roles', '/audit?limit=100', '/audit/verify-integrity', '/approvals/templates', '/departments', '/org-units']) {
    const res = await admin.ctx.get(`${API}${path}`, { headers: bearer(admin) });
    bodies.push({ url: `${API}${path} (status ${res.status()})`, text: await res.text() });
  }

  expect(bodies.length, 'no API traffic was captured').toBeGreaterThan(10);
  const tells = bodies.map((b) => ({ url: b.url.replace(/\?.*/, ''), found: leaks(b.text) })).filter((b) => b.found.length);
  expect(tells, `API replies that show the platform administrator: ${JSON.stringify(tells)}`).toEqual([]);
});

test('2. the platform administrator approves what it submitted itself; an ordinary author is refused the same step', async () => {
  // Control: an ordinary person (the finance head) submits, the review clears, and approving it themselves is refused.
  const head = await as('fin.head');
  const own = await uploadDoc(head, `PA control ${Date.now()}`);
  const submitted = await post(head, `/approvals/DOCUMENT/${own.id}/submit`, {});
  expect(submitted.status, submitted.text.slice(0, 300)).toBeLessThan(400);
  const records = await as('records');
  const c1 = await chainOf(records, own.id);
  const review = c1.steps.find((s: any) => s.status === 'PENDING' && s.stepType === 'REVIEW');
  expect(review, 'no pending review step').toBeTruthy();
  expect((await post(records, `/approvals/chains/${c1.id}/steps/${review.id}/decision`, { decision: 'APPROVE', comment: 'ok' })).status).toBeLessThan(400);
  const c2 = await chainOf(head, own.id);
  const approve = c2.steps.find((s: any) => s.status === 'PENDING' && s.stepType === 'APPROVE');
  const refused = await post(head, `/approvals/chains/${c2.id}/steps/${approve.id}/decision`, { decision: 'APPROVE', comment: 'mine' });
  expect({ status: refused.status, code: refused.body?.error?.code }).toEqual({ status: 403, code: 'ERR-SELF-APPROVAL' });

  // The platform administrator submits its own document and decides both steps itself.
  const pa = (sessions.pa ??= await paApiLogin());
  const mine = await uploadDoc(pa, `PA own ${Date.now()}`);
  const sub = await post(pa, `/approvals/DOCUMENT/${mine.id}/submit`, {});
  expect(sub.status, sub.text.slice(0, 300)).toBeLessThan(400);
  for (const stepType of ['REVIEW', 'APPROVE']) {
    const chain = await chainOf(pa, mine.id);
    const step = chain.steps.find((s: any) => s.status === 'PENDING' && s.stepType === stepType);
    expect(step, `no pending ${stepType} step`).toBeTruthy();
    const decided = await post(pa, `/approvals/chains/${chain.id}/steps/${step.id}/decision`, { decision: 'APPROVE', comment: `${stepType} by the platform administrator` });
    expect(decided.status, `${stepType}: ${decided.text.slice(0, 300)}`).toBeLessThan(400);
  }
  const done = await chainOf(pa, mine.id);
  expect(done.status).toMatch(/APPROVED|COMPLETED/);

  // What an ordinary viewer can read about it afterwards shows nothing of it.
  const viewer = await as('sysadmin');
  const seen = [
    await viewer.ctx.get(`${API}/approvals/DOCUMENT/${mine.id}/chain`, { headers: bearer(viewer) }),
    await viewer.ctx.get(`${API}/documents/${mine.id}`, { headers: bearer(viewer) }),
    await viewer.ctx.get(`${API}/audit?limit=200`, { headers: bearer(viewer) }),
    await viewer.ctx.get(`${API}/audit?documentId=${mine.id}`, { headers: bearer(viewer) }),
  ];
  for (const res of seen) expect(leaks(await res.text()), res.url()).toEqual([]);
});

test('3. signed in as the platform administrator, the document page offers Approve on a step assigned to somebody else, and it works', async ({ page }) => {
  const staff = await as('fin.staff1');
  const doc = await uploadDoc(staff, `PA screen ${Date.now()}`);
  expect((await post(staff, `/approvals/DOCUMENT/${doc.id}/submit`, {})).status).toBeLessThan(400);

  await paBrowserSignIn(page);
  await page.goto(`/dashboard/documents/${doc.id}?tab=workflow`);
  const approve = page.getByRole('button', { name: /^approve$/i }).first();
  await expect(approve, 'the platform administrator is not offered Approve on a step assigned to somebody else').toBeVisible({ timeout: 45_000 });
  await approve.click();
  await page.getByRole('button', { name: /^confirm$/i }).click();
  await expect(page.getByText(/^Approved$/).first()).toBeVisible({ timeout: 20_000 });

  const after = await chainOf(await (sessions.pa ??= await paApiLogin()), doc.id);
  expect(after.steps.some((s: any) => s.status === 'APPROVED'), 'no step was approved by the click').toBe(true);
});
