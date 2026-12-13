import { test, expect, expectPageHealthy, watchConsole } from './fixtures/app';
import { apiLogin, apiGet, apiGetCached, apiPost, createDraftDocument, bearer, type ApiSession } from './fixtures/api';
import { startFakeImap, startTokenServer } from './fixtures/fakeMail';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The five features of 2026-12-08 in a real browser, as the people who use them: cases and the case-closed retention trigger, copy lists on
 * letters, out-of-office, the daily digest, and mailbox and watched-folder intake.
 *
 * Setup goes through the API (the way fixtures do); every assertion about what a person sees is made in the browser, and the database half of
 * each (did it really persist, did the right rows appear) is read back through the API. Screenshots land in e2e/qa-shots/ (gitignored).
 *
 * Needs the dev servers on :7100 and :7101, the qa-lab world (npm run db:seed:qa) and, for the intake test, the API started with
 * INTAKE_FOLDER_ROOT set to the folder named in E2E_INTAKE_ROOT. Without it the intake test says so and skips; it does not pass silently.
 */

const SHOTS = path.join(__dirname, 'qa-shots');
const RUN = `e2e-${Date.now().toString(36)}`;
const shot = (page: import('@playwright/test').Page, name: string) => page.screenshot({ path: path.join(SHOTS, `new-${name}.png`) }).catch(() => undefined);

let api: ApiSession;
test.beforeAll(async () => {
  api = await apiLogin();
});

test.describe.serial('cases and the case-closed retention trigger', () => {
  let caseId = '';
  const title = `${RUN} supplier dispute`;
  const docTitles = [`${RUN} contract`, `${RUN} correspondence`];
  const docIds: string[] = [];

  test('a case is opened with two documents and shows in the Cases panel', async ({ page }) => {
    for (const t of docTitles) docIds.push((await createDraftDocument(api, { title: t })).id);
    caseId = (await apiPost(api, '/cases', { title, description: 'Opened by the browser pass', documentIds: docIds })).data.id;

    const watcher = watchConsole(page);
    await page.goto('/operations?panel=cases');
    await expectPageHealthy(page);
    const row = page.getByTestId('case-row').filter({ hasText: title });
    await expect(row).toBeVisible();
    await shot(page, 'cases-list');
    await row.getByRole('button', { name: /CASE-/ }).click();
    for (const t of docTitles) await expect(page.getByTestId('case-documents').getByText(t)).toBeVisible();
    await shot(page, 'cases-open');
    expect(watcher.errors).toEqual([]);
  });

  test('the document page names its case', async ({ page }) => {
    await page.goto(`/dashboard/documents/${docIds[0]}`);
    await expectPageHealthy(page);
    const reference = ((await apiGet(api, `/cases/${caseId}`)).data as { reference: string }).reference;
    await expect(page.getByTestId('document-case')).toContainText(reference);
    await expect(page.getByTestId('document-case')).toContainText(/open/i);
    await shot(page, 'document-case-row');
  });

  test('closing the case starts the clocks and the panel says it is closed; reopening clears it', async ({ page }) => {
    await page.goto('/operations?panel=cases');
    await page.getByTestId('case-row').filter({ hasText: title }).getByRole('button', { name: /CASE-/ }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: /^close case$/i }).click();
    await shot(page, 'cases-closing');
    await dialog.getByLabel('Closure note').fill('Settled in the browser pass');
    await dialog.getByRole('button', { name: /yes, close the case/i }).click();
    await expect(dialog.getByRole('button', { name: /reopen case/i })).toBeVisible();
    const closed = (await apiGet(api, `/cases/${caseId}`)).data;
    expect(closed.status).toBe('CLOSED');
    expect(closed.closedAt).toBeTruthy();
    await shot(page, 'cases-closed');

    // Documents cannot be added to a closed case; the API says so in words.
    const extra = (await createDraftDocument(api, { title: `${RUN} late addition` })).id;
    const res = await api.ctx.post(`http://localhost:7100/api/v1/cases/${caseId}/documents`, { data: { documentIds: [extra] }, headers: bearer(api) });
    expect(res.status()).toBe(409);

    await dialog.getByRole('button', { name: /reopen case/i }).click();
    await expect(dialog.getByRole('button', { name: /^close case$/i })).toBeVisible();
    expect(((await apiGet(api, `/cases/${caseId}`)).data as { status: string }).status).toBe('OPEN');
  });
});

test.describe.serial('copy lists on letters', () => {
  let letterId = '';
  const subject = `${RUN} letter with copies`;

  test('the drafter copies an inside colleague and an outside address, and the editor shows both', async ({ page }) => {
    const orgUnits = (await apiGetCached(api, '/org-units')).data;
    const departments = (await apiGetCached(api, '/departments')).data;
    const orgUnit = orgUnits.find((o: { code: string }) => o.code === 'HQ') ?? orgUnits[0];
    const department = departments.find((d: { orgUnitId: string }) => d.orgUnitId === orgUnit.id) ?? departments[0];
    letterId = (
      await apiPost(api, '/letters', {
        orgUnitId: orgUnit.id, departmentId: department.id, subject, bodyHtml: '<p>Body</p>', letterType: 'OUT',
        correspondent: 'Acme Supplies', correspondentEmail: 'billing@acme.test',
      })
    ).data.id;
    const colleague = (await apiGet(api, '/letters/cc-candidates?q=qa.fin')).data as Array<{ id: string; name: string }>;
    expect(colleague.length).toBeGreaterThan(0);
    await apiPost(api, '/letters/distribution-lists', { name: `${RUN} list`, members: [{ userId: colleague[0]!.id }] });
    const put = await api.ctx.put(`http://localhost:7100/api/v1/letters/${letterId}/cc`, {
      data: { recipients: [{ userId: colleague[0]!.id }, { name: 'Outside Auditor', email: 'auditor@outside.test' }], listIds: [] },
      headers: bearer(api),
    });
    expect(put.ok(), await put.text()).toBeTruthy();

    const watcher = watchConsole(page);
    await page.goto(`/dashboard/letters/${letterId}`);
    await expectPageHealthy(page);
    await expect(page.getByText(/copy to/i).first()).toBeVisible();
    await expect(page.getByText('Outside Auditor').first()).toBeVisible();
    await expect(page.getByText(colleague[0]!.name).first()).toBeVisible();
    await shot(page, 'letter-cc');
    expect(watcher.errors).toEqual([]);
  });

  test('the new-letter page offers the Copy to card and the distribution lists dialog opens', async ({ page }) => {
    await page.goto('/dashboard/letters/new');
    await expectPageHealthy(page);
    await expect(page.getByText(/copy to \(cc\)/i).first()).toBeVisible();
    await page.getByRole('button', { name: /manage distribution lists/i }).first().click();
    await expect(page.getByRole('dialog', { name: 'Distribution lists' }).getByText(`${RUN} list`).first()).toBeVisible();
    await shot(page, 'letter-distribution-lists');
  });
});

test.describe.serial('out-of-office and the daily digest', () => {
  test('a person sets a period, sees it listed, and cancels it', async ({ page }) => {
    const people = (await apiGet(api, '/users?limit=100')).data as Array<{ id: string; email: string; firstName: string }>;
    const stand = people.find((p) => p.email === 'qa.fin.head@qa.local') ?? people.find((p) => p.id !== api.user.id)!;
    expect(stand).toBeTruthy();

    const watcher = watchConsole(page);
    await page.goto('/settings?tab=out-of-office');
    await expectPageHealthy(page);
    await expect(page.getByText('Set an out-of-office period')).toBeVisible();
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    await page.locator('#ooo-start').fill(day(20));
    await page.locator('#ooo-end').fill(day(22));
    await page.locator('#ooo-standin').selectOption(stand.id);
    await page.locator('#ooo-reason').fill(`${RUN} annual leave`);
    await shot(page, 'out-of-office-form');
    await page.getByRole('button', { name: /save out-of-office/i }).click();
    await expect(page.getByText(`${RUN} annual leave`).first()).toBeVisible();
    await shot(page, 'out-of-office-listed');

    const mine = ((await apiGet(api, '/absences/mine')).data ?? {}) as { mine?: Array<{ id: string; reason?: string; status: string }> };
    const row = (mine.mine ?? []).find((a) => a.reason === `${RUN} annual leave`);
    expect(row?.status).not.toBe('CANCELLED');

    await page.getByRole('button', { name: /cancel/i }).first().click();
    await expect(page.getByText(/cancelled/i).first()).toBeVisible();
    expect(watcher.errors).toEqual([]);
  });

  test('the digest switch is in Notification settings and is saved', async ({ page }) => {
    await page.goto('/settings?tab=notifications');
    await expectPageHealthy(page);
    const toggle = page.getByRole('switch', { name: /daily summary/i });
    await expect(toggle).toBeVisible();
    const state = async () => ((await apiGet(api, '/users/me/notification-prefs')).data ?? (await apiGet(api, '/users/me/notification-prefs'))) as { dailyDigest?: boolean };
    const before = (await state()).dailyDigest !== false; // absent means on
    await expect(toggle).toHaveAttribute('aria-checked', String(before));
    await shot(page, 'digest-switch');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', String(!before));
    await expect.poll(async () => (await state()).dailyDigest !== false).toBe(!before);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', String(before));
    await expect.poll(async () => (await state()).dailyDigest !== false).toBe(before);
  });
});

test.describe.serial('mailbox and watched-folder intake', () => {
  const root = process.env.E2E_INTAKE_ROOT;
  const folder = `${RUN}-scans`;
  let sourceId = '';

  test('the panel opens; a folder source files a dropped PDF and shows it under Received items', async ({ page }) => {
    test.skip(!root, 'set E2E_INTAKE_ROOT to the folder the API was started with as INTAKE_FOLDER_ROOT');
    const departments = (await apiGetCached(api, '/departments')).data;
    const docTypes = (await apiGetCached(api, '/document-types')).data;
    const dept = departments[0];
    const type = docTypes.find((t: { code: string }) => t.code === 'POLICY') ?? docTypes[0];
    sourceId = (await apiPost(api, '/intake', { name: `${RUN} scanner`, kind: 'FOLDER', departmentId: dept.id, documentTypeId: type.id, config: { folder } })).data.id;

    const watcher = watchConsole(page);
    await page.goto('/operations?panel=intake');
    await expectPageHealthy(page);
    const card = page.getByTestId('intake-source').filter({ hasText: `${RUN} scanner` });
    await expect(card).toBeVisible();
    await shot(page, 'intake-list');

    // Drop a real PDF (the fixture's tiny one) into the watched folder, aged so it counts as finished.
    const dir = path.join(root!, api.user.tenantId ?? 'qa-lab', folder);
    const { TINY_PDF } = await import('./fixtures/api');
    const file = path.join(dir, `${RUN}-invoice.pdf`);
    fs.writeFileSync(file, Buffer.concat([TINY_PDF, Buffer.from(`\n% ${RUN}\n`)]));
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(file, old, old);

    await card.getByRole('button', { name: /check now/i }).click();
    await card.getByRole('button', { name: /received|items/i }).first().click();
    await expect(page.getByTestId('intake-items').getByText(`${RUN}-invoice.pdf`)).toBeVisible();
    await shot(page, 'intake-received');
    expect(fs.existsSync(path.join(dir, 'processed'))).toBe(true);
    expect(watcher.errors).toEqual([]);
  });

  // Microsoft 365 and Gmail do not take a password over IMAP any more: the source names variables, the server fetches an access token and
  // signs in with XOAUTH2. Needs the API started with INTAKE_MAILBOX_HOSTS=127.0.0.1, INTAKE_OAUTH_TOKEN_HOSTS=127.0.0.1:<E2E_OAUTH_PORT>,
  // INTAKE_MAILBOX_E2E_ID=e2e-client and INTAKE_MAILBOX_E2E_SECRET=e2e-secret; the token server and the mail server are started here.
  test('a mailbox that signs in by access token is set up in the form, and Test signs in over XOAUTH2', async ({ page }) => {
    const tokenPort = Number(process.env.E2E_OAUTH_PORT ?? 14555);
    const imapPort = Number(process.env.E2E_OAUTH_IMAP_PORT ?? 14556);
    const caps = (await apiGet(api, '/intake')).capabilities as { mailboxHosts: string[]; oauthTokenHosts: string[] };
    test.skip(!caps.oauthTokenHosts.includes(`127.0.0.1:${tokenPort}`) || !caps.mailboxHosts.includes('127.0.0.1'), `start the API with INTAKE_OAUTH_TOKEN_HOSTS=127.0.0.1:${tokenPort} and INTAKE_MAILBOX_HOSTS=127.0.0.1`);
    const user = 'intake@e2e.test';
    const token = `tok-${RUN}`;
    const tokens = await startTokenServer(tokenPort, token);
    const imap = await startFakeImap(imapPort, user, token);
    try {
      const watcher = watchConsole(page);
      await page.goto('/operations?panel=intake');
      await expectPageHealthy(page);
      await page.getByRole('button', { name: /add mailbox/i }).click();
      const dialog = page.getByRole('dialog').first();
      await dialog.getByLabel('Name').first().fill(`${RUN} token mailbox`);
      await expect(dialog.locator('select#intake-host')).toBeVisible(); // the server's list of mail hosts has loaded
      await dialog.getByLabel('Mail server *').selectOption('127.0.0.1');
      await dialog.getByLabel('Port').fill(String(imapPort));
      await dialog.getByLabel('Mailbox user *').fill(user);
      await dialog.getByLabel('How the system signs in').selectOption('OAUTH2');
      await expect(dialog.getByLabel('Password variable *')).toHaveCount(0);
      await dialog.getByLabel('Token address *').fill(`http://127.0.0.1:${tokenPort}/token`);
      await dialog.getByLabel('Client id variable *').fill('INTAKE_MAILBOX_E2E_ID');
      await dialog.getByLabel('Client secret variable *').fill('INTAKE_MAILBOX_E2E_SECRET');
      await dialog.getByLabel('Scope').fill('https://outlook.office365.com/.default');
      await dialog.getByLabel('Encrypted connection (TLS)').uncheck();
      const departments = (await apiGetCached(api, '/departments')).data;
      await dialog.getByLabel('Department *').selectOption(departments[0].id);
      await dialog.getByLabel('Document type *').selectOption({ index: 1 });
      await shot(page, 'intake-token-form');
      await dialog.getByRole('button', { name: 'Add source' }).click();

      const card = page.getByTestId('intake-source').filter({ hasText: `${RUN} token mailbox` });
      await expect(card).toBeVisible();
      sourceId = ((await apiGet(api, '/intake')).data as { id: string; name: string }[]).find((x) => x.name === `${RUN} token mailbox`)!.id;
      const stored = ((await apiGet(api, '/intake')).data as { id: string; config: Record<string, unknown>; passwordConfigured: boolean }[]).find((x) => x.id === sourceId)!;
      expect(stored.config).toMatchObject({ authMethod: 'OAUTH2', oauthClientIdEnv: 'INTAKE_MAILBOX_E2E_ID', oauthClientSecretEnv: 'INTAKE_MAILBOX_E2E_SECRET' });
      expect(JSON.stringify(stored.config), 'only variable NAMES are stored, never a secret').not.toContain('e2e-secret');
      expect(stored.passwordConfigured).toBe(true);

      await card.getByRole('button', { name: 'Test' }).click();
      const result = page.getByRole('dialog', { name: 'Test result' });
      await expect(result.getByText('Access token')).toBeVisible();
      await expect(result.getByText(/Signed in to 127\.0\.0\.1 as intake@e2e\.test/)).toBeVisible();
      await shot(page, 'intake-token-test-ok');
      expect(tokens.requests.at(-1)).toMatchObject({ grant_type: 'client_credentials', client_id: 'e2e-client', client_secret: 'e2e-secret', scope: 'https://outlook.office365.com/.default' });
      expect(imap.auth).toContain(`user=${user}\x01auth=Bearer ${token}\x01\x01`);
      await result.getByRole('button', { name: /close/i }).click();

      // The token server refusing the client is said in words, and the secret is not in them.
      tokens.refuse = true;
      await card.getByRole('button', { name: 'Test' }).click();
      await expect(result.getByText(/refused the request for an access token \(400; invalid_client/)).toBeVisible();
      await expect(result.getByText('e2e-secret')).toHaveCount(0);
      await shot(page, 'intake-token-test-refused');
      expect(watcher.errors).toEqual([]);
    } finally {
      await tokens.close();
      await imap.close();
    }
  });

  test.afterAll(async () => {
    if (sourceId) await api.ctx.delete(`http://localhost:7100/api/v1/intake/${sourceId}`, { headers: bearer(api) }).catch(() => undefined);
  });
});
