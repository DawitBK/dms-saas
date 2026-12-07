import { useAuthStore } from '../../state/auth.store';
import { API_BASE_URL } from './apiConfig';

/**
 * Sign out: end the session on the SERVER, then forget it in the browser.
 *
 * "Sign out" used to only clear the in-browser store. The server kept both halves of the session alive: the httpOnly refresh cookie could still mint
 * a new access token (POST /auth/refresh answered 200) and the old access token still worked, until each one's natural expiry. On a shared computer
 * the next person's first 401 would silently sign the previous user straight back in. POST /auth/logout is what revokes both and clears the cookie
 * (found by comparing the backend routes with the screens, 2026-11-29: the route had no caller).
 *
 * The request is fired before the token is dropped and is never awaited by the screen: signing out must be instant, and must still work when the
 * server is unreachable (the browser is signed out either way). `keepalive` lets it finish if the page navigates away.
 */
export function signOut(): void {
  const token = useAuthStore.getState().accessToken;
  if (token) {
    try {
      void fetch(`${API_BASE_URL}/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        credentials: 'include',
        keepalive: true,
      }).catch(() => undefined);
    } catch {
      /* never block a sign-out on the network */
    }
  }
  useAuthStore.getState().clearSession();
}
