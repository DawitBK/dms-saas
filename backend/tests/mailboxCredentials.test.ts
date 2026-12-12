// How a mailbox source signs in: a password from the environment, or an access token fetched from a token server (Microsoft 365, Gmail) and
// presented to IMAP as XOAUTH2. The token server here is a real HTTP server on loopback and the mail server a real TCP server speaking the IMAP
// part that matters, so what is checked is what goes over the wire, not what a mock was told.

import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";

jest.mock("../src/core/logger.js", () => ({ logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() } }));

import { mailboxConfigSchema, type MailboxConfig } from "../src/modules/intake/intakeConfig.js";
import {
  assertOauthTokenUrl, clearTokenCache, missingVariables, requiredVariables, resolveMailboxSecret,
} from "../src/modules/intake/mailboxCredentials.js";
import { describeMailError, openImapSession } from "../src/modules/intake/mailboxIntake.js";

const base = { host: "outlook.office365.com", user: "intake@example.com" };
const oauth = (over: Record<string, unknown> = {}) =>
  mailboxConfigSchema.parse({
    ...base, authMethod: "OAUTH2", oauthTokenUrl: "https://login.microsoftonline.com/tenant-id/oauth2/v2.0/token",
    oauthClientIdEnv: "INTAKE_MAILBOX_M365_ID", oauthClientSecretEnv: "INTAKE_MAILBOX_M365_SECRET", oauthScope: "https://outlook.office365.com/.default", ...over,
  }) as MailboxConfig;
const ENV = { INTAKE_MAILBOX_M365_ID: "client-id-1", INTAKE_MAILBOX_M365_SECRET: "client-secret-SHH", INTAKE_MAILBOX_M365_REFRESH: "refresh-1" } as NodeJS.ProcessEnv;

describe("the OAUTH2 mailbox settings", () => {
  it("need a token address, a client id variable and a client secret variable, and nothing else is required", () => {
    expect(mailboxConfigSchema.safeParse({ ...base, authMethod: "OAUTH2" }).success).toBe(false);
    expect(mailboxConfigSchema.safeParse({ ...base, authMethod: "OAUTH2", oauthTokenUrl: "https://t.example/token", oauthClientIdEnv: "INTAKE_MAILBOX_A" }).success).toBe(false);
    expect(oauth().authMethod).toBe("OAUTH2");
  });
  it("cannot be mixed with a password variable, and a password source cannot carry token settings", () => {
    expect(mailboxConfigSchema.safeParse({ ...oauth(), passwordEnv: "INTAKE_MAILBOX_X" }).success).toBe(false);
    expect(mailboxConfigSchema.safeParse({ ...base, passwordEnv: "INTAKE_MAILBOX_X", oauthScope: "a" }).success).toBe(false);
    expect(mailboxConfigSchema.safeParse({ ...base }).success).toBe(false); // a password source still needs its variable
  });
  it("only ever name INTAKE_MAILBOX_ variables, so a source cannot be pointed at another secret", () => {
    for (const bad of ["DATABASE_URL", "VAULT_MASTER_KEY", "intake_mailbox_a", "INTAKE_MAILBOX_"]) {
      expect(mailboxConfigSchema.safeParse({ ...oauth(), oauthClientSecretEnv: bad }).success).toBe(false);
      expect(mailboxConfigSchema.safeParse({ ...oauth(), oauthRefreshTokenEnv: bad }).success).toBe(false);
    }
  });
  it("keep the scope to printable words separated by single spaces", () => {
    expect(mailboxConfigSchema.safeParse({ ...oauth(), oauthScope: "https://mail.google.com/ openid" }).success).toBe(true);
    expect(mailboxConfigSchema.safeParse({ ...oauth(), oauthScope: "two  spaces" }).success).toBe(false);
    expect(mailboxConfigSchema.safeParse({ ...oauth(), oauthScope: "new\nline" }).success).toBe(false);
  });
  it("lists the variables the server must hold", () => {
    expect(requiredVariables(oauth())).toEqual(["INTAKE_MAILBOX_M365_ID", "INTAKE_MAILBOX_M365_SECRET"]);
    expect(requiredVariables(oauth({ oauthRefreshTokenEnv: "INTAKE_MAILBOX_M365_REFRESH" }))).toHaveLength(3);
    expect(missingVariables(oauth({ oauthRefreshTokenEnv: "INTAKE_MAILBOX_NOPE" }), ENV)).toEqual(["INTAKE_MAILBOX_NOPE"]);
  });
});

describe("assertOauthTokenUrl", () => {
  const LIST = "login.microsoftonline.com,oauth2.googleapis.com";
  it("accepts an https address on the list", () => {
    expect(assertOauthTokenUrl("https://login.microsoftonline.com/t/oauth2/v2.0/token", LIST, "production").host).toBe("login.microsoftonline.com");
  });
  it("refuses any host not on the list, however it is spelt", () => {
    for (const url of ["https://evil.example/token", "https://login.microsoftonline.com.evil.example/token", "https://evil.example/login.microsoftonline.com", "https://login.microsoftonline.com@evil.example/token"])
      expect(() => assertOauthTokenUrl(url, LIST, "production")).toThrow();
  });
  it("refuses a user name, a password or a fragment in the address", () => {
    expect(() => assertOauthTokenUrl("https://u:p@login.microsoftonline.com/token", LIST, "production")).toThrow(/user name/);
    expect(() => assertOauthTokenUrl("https://login.microsoftonline.com/token#x", LIST, "production")).toThrow(/fragment/);
  });
  it("is unavailable with no list, refuses plain http, and allows loopback http only outside production and the mirror", () => {
    expect(() => assertOauthTokenUrl("https://login.microsoftonline.com/token", "", "development")).toThrow(/INTAKE_OAUTH_TOKEN_HOSTS/);
    expect(() => assertOauthTokenUrl("http://login.microsoftonline.com/token", LIST, "development")).toThrow(/https/);
    expect(() => assertOauthTokenUrl("not a url", LIST, "development")).toThrow(/valid web address/);
    expect(assertOauthTokenUrl("http://127.0.0.1:9999/token", "127.0.0.1:9999", "development").port).toBe("9999");
    for (const env of ["production", "mirror"]) expect(() => assertOauthTokenUrl("http://127.0.0.1:9999/token", "127.0.0.1:9999", env)).toThrow(/https/);
  });
});

describe("resolveMailboxSecret over a real token server", () => {
  let server: http.Server;
  let hits: Array<{ form: URLSearchParams; headers: http.IncomingHttpHeaders }>;
  let reply: { status: number; body: unknown; location?: string };
  let url: string;
  let allow: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let data = "";
      req.on("data", (c) => (data += c));
      req.on("end", () => {
        hits.push({ form: new URLSearchParams(data), headers: req.headers });
        res.writeHead(reply.status, { "content-type": "application/json", ...(reply.location ? { location: reply.location } : {}) });
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    url = `http://127.0.0.1:${port}/token`;
    allow = `127.0.0.1:${port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  beforeEach(() => {
    hits = [];
    reply = { status: 200, body: { access_token: "tok-A", expires_in: 3600, token_type: "Bearer" } };
    clearTokenCache();
  });
  const deps = (over: Record<string, unknown> = {}) => ({ env: ENV, allowList: allow, nodeEnv: "development", ...over });

  it("asks by client credentials with the scope, and returns the access token", async () => {
    const got = await resolveMailboxSecret(oauth({ oauthTokenUrl: url }), deps());
    expect(got).toMatchObject({ ok: true, secret: "tok-A" });
    expect(hits).toHaveLength(1);
    expect(Object.fromEntries(hits[0]!.form)).toEqual({ grant_type: "client_credentials", client_id: "client-id-1", client_secret: "client-secret-SHH", scope: "https://outlook.office365.com/.default" });
    expect(hits[0]!.headers["content-type"]).toBe("application/x-www-form-urlencoded");
  });

  it("asks by refresh token when the source names one (a mailbox the user consented to)", async () => {
    const got = await resolveMailboxSecret(oauth({ oauthTokenUrl: url, oauthRefreshTokenEnv: "INTAKE_MAILBOX_M365_REFRESH", oauthScope: undefined }), deps());
    expect(got.ok).toBe(true);
    expect(Object.fromEntries(hits[0]!.form)).toEqual({ grant_type: "refresh_token", client_id: "client-id-1", client_secret: "client-secret-SHH", refresh_token: "refresh-1" });
  });

  it("reuses a token until a minute before it expires, then asks again", async () => {
    let t = 1_000_000;
    const d = deps({ now: () => t });
    reply = { status: 200, body: { access_token: "tok-1", expires_in: 300 } };
    expect(await resolveMailboxSecret(oauth({ oauthTokenUrl: url }), d)).toMatchObject({ secret: "tok-1" });
    reply = { status: 200, body: { access_token: "tok-2", expires_in: 300 } };
    t += 200_000; // 100 s left: still used
    expect(await resolveMailboxSecret(oauth({ oauthTokenUrl: url }), d)).toMatchObject({ secret: "tok-1" });
    expect(hits).toHaveLength(1);
    t += 150_000; // 30 s left: inside the margin
    expect(await resolveMailboxSecret(oauth({ oauthTokenUrl: url }), d)).toMatchObject({ secret: "tok-2" });
    expect(hits).toHaveLength(2);
  });

  it("asks again when told to be fresh (Test), so a revoked client shows at once", async () => {
    await resolveMailboxSecret(oauth({ oauthTokenUrl: url }), deps());
    await resolveMailboxSecret(oauth({ oauthTokenUrl: url }), deps());
    expect(hits).toHaveLength(1);
    reply = { status: 400, body: { error: "invalid_client" } };
    expect((await resolveMailboxSecret(oauth({ oauthTokenUrl: url }), deps({ fresh: true }))).ok).toBe(false);
    expect(hits).toHaveLength(2);
  });

  it("says in words what the token server refused, and never repeats a secret", async () => {
    reply = { status: 400, body: { error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret provided." } };
    const got = await resolveMailboxSecret(oauth({ oauthTokenUrl: url }), deps());
    expect(got.ok).toBe(false);
    const problem = (got as { problem: string }).problem;
    expect(problem).toMatch(/refused the request for an access token \(400; invalid_client: AADSTS7000215/);
    for (const secret of ["client-secret-SHH", "client-id-1"]) expect(problem).not.toContain(secret);
  });

  it("treats an answer with no access token as a refusal", async () => {
    reply = { status: 200, body: { token_type: "Bearer" } };
    expect((await resolveMailboxSecret(oauth({ oauthTokenUrl: url }), deps())).ok).toBe(false);
  });

  it("never follows a redirect (the secrets are not forwarded anywhere else)", async () => {
    reply = { status: 302, body: {}, location: `${url}?elsewhere` }; // the same server, so a followed redirect would be a second request carrying the secrets
    const got = await resolveMailboxSecret(oauth({ oauthTokenUrl: url }), deps());
    expect(got).toMatchObject({ ok: false });
    expect(hits).toHaveLength(1);
  });

  it("does not send anything to a host the list does not name", async () => {
    const got = await resolveMailboxSecret(oauth({ oauthTokenUrl: url }), deps({ allowList: "login.microsoftonline.com" }));
    expect(got).toMatchObject({ ok: false });
    expect((got as { problem: string }).problem).toMatch(/not one of the token servers/);
    expect(hits).toHaveLength(0);
  });

  it("names the variables the server lacks, in one sentence, before it asks anybody anything", async () => {
    const got = await resolveMailboxSecret(oauth({ oauthTokenUrl: url }), deps({ env: {} }));
    expect(got).toEqual({ ok: false, problem: "The server has no value for INTAKE_MAILBOX_M365_ID, INTAKE_MAILBOX_M365_SECRET" });
    expect(hits).toHaveLength(0);
  });

  it("reports a token server nobody listens at", async () => {
    const got = await resolveMailboxSecret(oauth({ oauthTokenUrl: "http://127.0.0.1:1/token" }), deps({ allowList: "127.0.0.1:1" }));
    expect(got).toMatchObject({ ok: false });
    expect((got as { problem: string }).problem).toMatch(/could not be reached/);
  });

  it("still reads a password source from the environment", async () => {
    const cfg = mailboxConfigSchema.parse({ ...base, passwordEnv: "INTAKE_MAILBOX_PW" }) as MailboxConfig;
    expect(await resolveMailboxSecret(cfg, { env: { INTAKE_MAILBOX_PW: "pw" } as NodeJS.ProcessEnv })).toMatchObject({ ok: true, secret: "pw" });
    expect(await resolveMailboxSecret(cfg, { env: {} as NodeJS.ProcessEnv })).toEqual({ ok: false, problem: "The server has no value for INTAKE_MAILBOX_PW" });
  });
});

describe("signing in to a real IMAP server with an access token (XOAUTH2)", () => {
  type Fake = { port: number; seen: string[]; auth: string[]; close: () => Promise<void> };
  /** Speaks enough IMAP for a sign-in and an empty INBOX, and accepts only the XOAUTH2 string for (user, token). */
  async function fakeImap(user: string, token: string): Promise<Fake> {
    const seen: string[] = [];
    const auth: string[] = [];
    const sockets = new Set<net.Socket>();
    const server = net.createServer((sock) => {
      sockets.add(sock);
      sock.on("close", () => sockets.delete(sock));
      sock.on("error", () => undefined);
      sock.write("* OK [CAPABILITY IMAP4rev1 AUTH=XOAUTH2 SASL-IR] ready\r\n");
      let buf = "";
      const handle = (line: string) => {
        seen.push(line);
        const [tag, cmd = "", ...rest] = line.split(" ");
        switch (cmd.toUpperCase()) {
          case "CAPABILITY": sock.write(`* CAPABILITY IMAP4rev1 AUTH=XOAUTH2 SASL-IR\r\n${tag} OK done\r\n`); break;
          case "AUTHENTICATE": {
            const payload = Buffer.from(rest[1] ?? "", "base64").toString();
            auth.push(payload);
            sock.write(payload === `user=${user}\x01auth=Bearer ${token}\x01\x01` ? `${tag} OK [CAPABILITY IMAP4rev1] authenticated\r\n` : `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
            break;
          }
          case "SELECT": case "EXAMINE":
            sock.write(`* 0 EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY 42] ok\r\n* OK [UIDNEXT 1] ok\r\n* FLAGS (\\Seen)\r\n${tag} OK [READ-WRITE] selected\r\n`); break;
          case "UID": case "SEARCH": sock.write(`* SEARCH\r\n${tag} OK done\r\n`); break;
          case "LOGOUT": sock.write(`* BYE\r\n${tag} OK bye\r\n`); sock.end(); break;
          default: sock.write(`${tag} OK done\r\n`);
        }
      };
      sock.on("data", (d) => {
        buf += d.toString();
        for (let i = buf.indexOf("\r\n"); i >= 0; i = buf.indexOf("\r\n")) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          handle(line);
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return {
      port: (server.address() as AddressInfo).port, seen, auth,
      close: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
    };
  }
  const imapCfg = (port: number, over: Record<string, unknown> = {}): MailboxConfig =>
    ({ ...oauth(), host: "127.0.0.1", port, secure: false, user: "intake@example.com", ...over }) as MailboxConfig;

  it("presents the access token as XOAUTH2 for the mailbox user, then reads the mailbox", async () => {
    const fake = await fakeImap("intake@example.com", "the-access-token");
    try {
      const session = await openImapSession(imapCfg(fake.port), "the-access-token");
      expect(session.uidValidity).toBe("42");
      expect(await session.listUnseen(10)).toEqual([]);
      await session.close();
      expect(fake.auth).toEqual(["user=intake@example.com\x01auth=Bearer the-access-token\x01\x01"]);
      // a password login is never attempted
      expect(fake.seen.some((l) => /LOGIN/i.test(l.split(" ")[1] ?? ""))).toBe(false);
    } finally {
      await fake.close();
    }
  });

  it("is refused by the server for a wrong token, and the refusal is reported as an access-token problem", async () => {
    const fake = await fakeImap("intake@example.com", "the-access-token");
    try {
      const err = await openImapSession(imapCfg(fake.port), "an-expired-token").then(() => null, (e: unknown) => e);
      expect(err).not.toBeNull();
      expect((err as { authenticationFailed?: boolean }).authenticationFailed).toBe(true);
      const words = describeMailError(err, imapCfg(fake.port));
      expect(words).toMatch(/refused the access token/);
      expect(words).not.toContain("an-expired-token");
    } finally {
      await fake.close();
    }
  });
});
