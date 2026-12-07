import { test, expect, signIn } from './fixtures/app';

/**
 * "Sign out" must end the session on the server, not only in the browser.
 *
 * It used to clear the in-browser store and navigate to /login, leaving the httpOnly refresh cookie able to mint a new access token and the old
 * access token valid until its natural expiry: on a shared computer the previous user could be signed straight back in by the next 401.
 *
 * This spec makes its OWN session (fresh browser context, no cached login) because signing out revokes the access token it holds, and the cached
 * one belongs to every other spec.
 */
test.use({ storageState: { cookies: [], origins: [] } });

const API = process.env.DMS_E2E_API ?? 'http://localhost:7100/api/v1';

test('signing out revokes the access token and the refresh cookie on the server', async ({ page }) => {
  await signIn(page);

  const accessToken = await page.evaluate(() => {
    const raw = window.localStorage.getItem('edams-auth');
    return raw ? (JSON.parse(raw).state?.accessToken as string | undefined) : undefined;
  });
  expect(accessToken, 'no access token after sign-in').toBeTruthy();

  // before: both halves of the session work
  const meBefore = await page.request.get(`${API}/users/me`, { headers: { Authorization: `Bearer ${accessToken}` } });
  expect(meBefore.status()).toBe(200);

  await page.getByRole('button', { name: /sign out/i }).first().click();
  await page.waitForURL(/\/login/, { timeout: 30_000 });

  // the logout request is fired as the page leaves; give the server a moment to record the revocation
  await expect
    .poll(async () => (await page.request.get(`${API}/users/me`, { headers: { Authorization: `Bearer ${accessToken}` } })).status(), { timeout: 15_000 })
    .toBe(401);

  // the refresh cookie (still in this browser context) no longer mints a session
  const refresh = await page.request.post(`${API}/auth/refresh`, { data: {} });
  expect(refresh.status()).toBe(401);

  // and the browser really is signed out
  const stored = await page.evaluate(() => window.localStorage.getItem('edams-auth'));
  expect(stored ? JSON.parse(stored).state?.accessToken : null).toBeFalsy();
});
