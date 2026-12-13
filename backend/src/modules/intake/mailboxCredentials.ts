// What a mailbox source signs in with. Two ways, both kept out of the database:
//   * PASSWORD: the NAME of an INTAKE_MAILBOX_* environment variable holds the password;
//   * OAUTH2: Microsoft 365 and Gmail no longer accept a plain password for IMAP. The source names three INTAKE_MAILBOX_* variables (client id,
//     client secret and, for a user-consent grant such as Gmail's, a refresh token) and a token address; the server exchanges them for a short-lived
//     access token and signs in with IMAP's XOAUTH2. The token address must be one the server's INTAKE_OAUTH_TOKEN_HOSTS list names, because it
//     is a URL this server will POST secrets to.
// Nothing here ever returns, logs or stores a secret in an error message.

import { config } from "../../config/env.js";
import { IntakeConfigError, hostAllowed, type MailboxConfig } from "./intakeConfig.js";

export type MailSecret = { ok: true; secret: string; summary: string } | { ok: false; problem: string };

const TOKEN_TIMEOUT_MS = 15_000;
/** A cached access token is reused until this long before it expires. */
const REFRESH_MARGIN_MS = 60_000;
const DEFAULT_LIFETIME_S = 300;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Throws unless `raw` is a token address this server may send secrets to: https and on the allow-list (plain http only for loopback outside production). */
export function assertOauthTokenUrl(raw: string, allowList: string = config.INTAKE_OAUTH_TOKEN_HOSTS, nodeEnv: string = config.NODE_ENV): URL {
  if (!allowList.trim())
    throw new IntakeConfigError("ERR-INTAKE-OAUTH-UNAVAILABLE", "Sign-in by access token is not available: the server has no INTAKE_OAUTH_TOKEN_HOSTS list");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new IntakeConfigError("ERR-INTAKE-OAUTH-URL", "The token address is not a valid web address");
  }
  const loopbackDev = url.protocol === "http:" && LOOPBACK.has(url.hostname) && nodeEnv !== "production" && nodeEnv !== "mirror";
  if (url.protocol !== "https:" && !loopbackDev)
    throw new IntakeConfigError("ERR-INTAKE-OAUTH-URL", "The token address must start with https://");
  if (url.username || url.password || url.hash)
    throw new IntakeConfigError("ERR-INTAKE-OAUTH-URL", "The token address must not carry a user name, password or fragment");
  if (!hostAllowed(url.host, allowList))
    throw new IntakeConfigError("ERR-INTAKE-OAUTH-HOST-NOT-ALLOWED", `${url.host} is not one of the token servers this system may send sign-in details to`);
  return url;
}

/** The environment variables a source needs on the server, in the order a person should be told about them. */
export function requiredVariables(cfg: MailboxConfig): string[] {
  if (cfg.authMethod === "OAUTH2") return [cfg.oauthClientIdEnv, cfg.oauthClientSecretEnv, cfg.oauthRefreshTokenEnv].filter((v): v is string => Boolean(v));
  return cfg.passwordEnv ? [cfg.passwordEnv] : [];
}

/** Names of the required variables the server has no value for. */
export function missingVariables(cfg: MailboxConfig, env: NodeJS.ProcessEnv = process.env): string[] {
  return requiredVariables(cfg).filter((name) => !env[name]);
}

type Cached = { token: string; expiresAt: number };
const tokenCache = new Map<string, Cached>();
export const clearTokenCache = (): void => tokenCache.clear();

/** `fresh` skips a held token and asks the token server again: what "Test" does, so a changed secret or a revoked client shows at once. */
export type SecretDeps = { env?: NodeJS.ProcessEnv; fetchFn?: typeof fetch; now?: () => number; allowList?: string; nodeEnv?: string; fresh?: boolean };

/** The password, or a fresh access token, for this source; or the plain-words reason it cannot be had. */
export async function resolveMailboxSecret(cfg: MailboxConfig, deps: SecretDeps = {}): Promise<MailSecret> {
  const env = deps.env ?? process.env;
  const missing = missingVariables(cfg, env);
  if (missing.length > 0) return { ok: false, problem: `The server has no value for ${missing.join(", ")}` };

  if (cfg.authMethod !== "OAUTH2") {
    return { ok: true, secret: env[cfg.passwordEnv as string] as string, summary: `${cfg.passwordEnv} is set on the server` };
  }

  let tokenUrl: URL;
  try {
    tokenUrl = assertOauthTokenUrl(cfg.oauthTokenUrl as string, deps.allowList, deps.nodeEnv);
  } catch (err) {
    return { ok: false, problem: err instanceof Error ? err.message : String(err) };
  }
  const clientId = env[cfg.oauthClientIdEnv as string] as string;
  const clientSecret = env[cfg.oauthClientSecretEnv as string] as string;
  const refreshToken = cfg.oauthRefreshTokenEnv ? (env[cfg.oauthRefreshTokenEnv] as string) : undefined;
  const now = deps.now ?? Date.now;

  const key = [tokenUrl.href, clientId, cfg.oauthScope ?? "", refreshToken ?? "", cfg.user].join("\n");
  const hit = tokenCache.get(key);
  if (!deps.fresh && hit && hit.expiresAt - REFRESH_MARGIN_MS > now()) return { ok: true, secret: hit.token, summary: "A current access token is held" };

  const form = new URLSearchParams(
    refreshToken
      ? { grant_type: "refresh_token", client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken }
      : { grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret },
  );
  if (cfg.oauthScope) form.set("scope", cfg.oauthScope);

  let res: Response;
  try {
    res = await (deps.fetchFn ?? fetch)(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form,
      redirect: "error",
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
  } catch (err) {
    const name = (err as { name?: string }).name;
    return { ok: false, problem: name === "TimeoutError" || name === "AbortError" ? `${tokenUrl.host} did not answer within ${TOKEN_TIMEOUT_MS / 1000} seconds` : `${tokenUrl.host} could not be reached` };
  }

  let body: { access_token?: unknown; expires_in?: unknown; error?: unknown; error_description?: unknown } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    // not JSON: reported below by status
  }
  if (!res.ok || typeof body.access_token !== "string" || !body.access_token) {
    const why = [body.error, body.error_description].filter((x): x is string => typeof x === "string" && x.length > 0).join(": ").slice(0, 300);
    return { ok: false, problem: `${tokenUrl.host} refused the request for an access token (${res.status}${why ? `; ${why}` : ""})` };
  }
  const lifetimeS = Number(body.expires_in) > 0 ? Number(body.expires_in) : DEFAULT_LIFETIME_S;
  tokenCache.set(key, { token: body.access_token, expiresAt: now() + lifetimeS * 1000 });
  return { ok: true, secret: body.access_token, summary: `${tokenUrl.host} issued an access token` };
}
