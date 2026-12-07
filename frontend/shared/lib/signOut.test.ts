import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../state/auth.store';
import { signOut } from './signOut';

/**
 * Sign-out must end the session on the server (POST /auth/logout revokes the access token and the refresh cookie) and then clear the browser.
 * It used to clear the browser only, which left the refresh cookie able to sign the previous user straight back in.
 */
describe('signOut', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true, status: 204 });
    vi.stubGlobal('fetch', fetchMock);
    useAuthStore.setState({ accessToken: 'tok-123', userId: 'u1', email: 'a@b.c' });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('calls POST /auth/logout with the bearer token and the cookie, then clears the session', () => {
    signOut();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/auth\/logout$/);
    expect(init).toMatchObject({ method: 'POST', credentials: 'include', keepalive: true });
    expect(init.headers).toMatchObject({ Authorization: 'Bearer tok-123' });
    expect(useAuthStore.getState().accessToken).toBeNull();
    expect(useAuthStore.getState().userId).toBeNull();
  });

  it('still signs the browser out when the server cannot be reached', () => {
    fetchMock.mockRejectedValue(new TypeError('network down'));
    expect(() => signOut()).not.toThrow();
    expect(useAuthStore.getState().accessToken).toBeNull();
  });

  it('still signs the browser out when fetch itself throws synchronously', () => {
    fetchMock.mockImplementation(() => { throw new Error('boom'); });
    expect(() => signOut()).not.toThrow();
    expect(useAuthStore.getState().accessToken).toBeNull();
  });

  it('makes no request when there is no session to end', () => {
    useAuthStore.setState({ accessToken: null });
    signOut();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
