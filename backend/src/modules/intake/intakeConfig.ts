// Mailbox and watched-folder intake: the parts that need no database, shared by the service, the two pollers and the tests.
//
// The two things an administrator types into a source are the two ways a source could be turned against the server, so both are boxed in here:
//   * a folder is a NAME resolved under the server's INTAKE_FOLDER_ROOT, inside a directory of its own organisation, never a path;
//   * a mailbox host must be in the server's INTAKE_MAILBOX_HOSTS list, and the password is the NAME of an environment variable that starts
//     with INTAKE_MAILBOX_ (so a source can never be pointed at DATABASE_URL or a signing key), never the password itself.

import path from "node:path";
import { z } from "zod";
import { AppError } from "../../core/AppError.js";

/** Column widths of intake_sources, which the frontend's DMS_LIMITS must equal (tests/frontendLimitsParity.test.ts). */
export const INTAKE_LIMITS = {
  sourceName: 120,
  folderName: 200,
  host: 255,
  mailUser: 255,
  passwordEnv: 100,
  mailFolder: 200,
  oauthTokenUrl: 300,
  oauthScope: 300,
} as const;

/** Extension to MIME type for the formats documents accept (documentValidation.ts's permittedMimeTypes), for a file that arrives with a name only. */
const MIME_BY_EXTENSION: Record<string, string> = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".eml": "message/rfc822",
  ".txt": "text/plain",
  ".xml": "application/xml",
  ".csv": "text/csv",
};

/** The MIME type a file name implies, or null when documents do not accept that format. */
export function mimeForFileName(name: string): string | null {
  return MIME_BY_EXTENSION[path.extname(name).toLowerCase()] ?? null;
}

/** The extension a MIME type implies (the first listed above), for an attachment that arrives without a file name. */
export function extensionForMime(mime: string): string | null {
  const wanted = mime.toLowerCase().split(";")[0]!.trim();
  const found = Object.entries(MIME_BY_EXTENSION).find(([, m]) => m === wanted);
  if (found) return found[0];
  return wanted === "text/xml" ? ".xml" : null;
}

/**
 * Files a drop folder holds that are not finished or not meant to be filed: hidden files, an Office lock file, and the partial-download and
 * temporary names scanners, browsers and copy tools use while they are still writing.
 */
export function isIgnoredFileName(name: string): boolean {
  const lower = name.toLowerCase();
  if (name.startsWith(".") || name.startsWith("~$")) return true;
  if (lower === "thumbs.db" || lower === "desktop.ini") return true;
  return [".tmp", ".temp", ".part", ".partial", ".crdownload", ".download", ".filepart", ".lock", ".swp", ".bak"].some((ext) => lower.endsWith(ext));
}

/** The names the folder poller creates beside the files; never read as input. */
export const INTAKE_SUBFOLDERS = { processed: "processed", rejected: "rejected", duplicates: "duplicates" } as const;

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,99}$/;
const MAX_SEGMENTS = 3;
const SAFE_TENANT = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const RESERVED = new Set<string>(Object.values(INTAKE_SUBFOLDERS));

/** A configuration problem the administrator can fix; surfaced as 422 with the reason. */
export class IntakeConfigError extends AppError {
  constructor(code: string, message: string) {
    super(422, code, message);
  }
}

/** The directory that holds one organisation's watched folders: <root>/<tenant>. */
export function tenantIntakeDir(root: string, tenantId: string): string {
  if (!root) throw new IntakeConfigError("ERR-INTAKE-FOLDER-ROOT-UNSET", "Watched folders are not available: the server has no INTAKE_FOLDER_ROOT set");
  if (!path.isAbsolute(root)) throw new IntakeConfigError("ERR-INTAKE-FOLDER-ROOT-INVALID", "INTAKE_FOLDER_ROOT must be an absolute path");
  if (!SAFE_TENANT.test(tenantId)) throw new IntakeConfigError("ERR-INTAKE-FOLDER-INVALID", "This organisation's identifier cannot be used as a folder name");
  return path.resolve(root, tenantId);
}

/**
 * The folder a FOLDER source watches: INTAKE_FOLDER_ROOT/<tenant>/<name>. The name is one to three plain segments (letters, digits, space, dot,
 * dash, underscore; no "..", no drive letters, no separators other than "/" or "\", nothing absolute), so the result is always inside the
 * organisation's own directory. A symlink inside the tree is handled where files are read (folderIntake.ts), not here.
 */
export function resolveFolderUnderRoot(root: string, tenantId: string, name: string): string {
  const base = tenantIntakeDir(root, tenantId);
  // A path is not a name: "/etc" or "\\server\share" would silently become a folder of that name under the root, which is not what was typed.
  if (/^[\\/]/.test(name.trim())) throw new IntakeConfigError("ERR-INTAKE-FOLDER-INVALID", 'Give a folder name such as "hr-scans", not a path');
  const segments = name.trim().split(/[\\/]+/).filter((s) => s.length > 0);
  if (segments.length === 0 || segments.length > MAX_SEGMENTS)
    throw new IntakeConfigError("ERR-INTAKE-FOLDER-INVALID", `The folder name is one to ${MAX_SEGMENTS} parts such as "hr-scans" or "scans/hr"`);
  for (const s of segments) {
    if (!SEGMENT.test(s) || s === "." || s === ".." || s.endsWith(".") || s.endsWith(" "))
      throw new IntakeConfigError("ERR-INTAKE-FOLDER-INVALID", `"${s}" is not allowed in a folder name (letters, digits, spaces, dots, dashes and underscores only)`);
    if (RESERVED.has(s.toLowerCase()))
      throw new IntakeConfigError("ERR-INTAKE-FOLDER-INVALID", `"${s}" is reserved for the folders intake creates itself`);
  }
  const resolved = path.resolve(base, ...segments);
  const rel = path.relative(base, resolved);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) throw new IntakeConfigError("ERR-INTAKE-FOLDER-INVALID", "The folder must be inside the intake root");
  return resolved;
}

/** True when `host` is one of the comma-separated hosts the server allows (exact, case-insensitive match). */
export function hostAllowed(host: string, allowList: string): boolean {
  const wanted = host.trim().toLowerCase();
  return allowList
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
    .includes(wanted);
}

/** The environment-variable names a mailbox password may be read from. */
export const PASSWORD_ENV_PATTERN = /^INTAKE_MAILBOX_[A-Z0-9_]{1,80}$/;

const HOSTNAME = /^(?=.{1,255}$)[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

export const folderConfigSchema = z
  .object({ folder: z.string().trim().min(1).max(INTAKE_LIMITS.folderName) })
  .strict();

const envName = (what: string) =>
  z.string().trim().max(INTAKE_LIMITS.passwordEnv).regex(PASSWORD_ENV_PATTERN, `${what} must be the name of an environment variable starting INTAKE_MAILBOX_`);

export const mailboxConfigSchema = z
  .object({
    host: z.string().trim().min(1).max(INTAKE_LIMITS.host).regex(HOSTNAME, "Not a valid host name"),
    port: z.coerce.number().int().min(1).max(65535).default(993),
    secure: z.boolean().default(true),
    /** Accept a certificate the server cannot verify (a private CA or a self-signed one). Off unless the administrator turns it on. */
    allowSelfSignedCertificate: z.boolean().default(false),
    user: z.string().trim().min(1).max(INTAKE_LIMITS.mailUser),
    /** PASSWORD: a password held in the variable `passwordEnv`. OAUTH2: an access token fetched with the three oauth* variables (Microsoft 365, Gmail). */
    authMethod: z.enum(["PASSWORD", "OAUTH2"]).default("PASSWORD"),
    passwordEnv: envName("The password variable").optional(),
    oauthTokenUrl: z.string().trim().max(INTAKE_LIMITS.oauthTokenUrl).optional(),
    oauthClientIdEnv: envName("The client id variable").optional(),
    oauthClientSecretEnv: envName("The client secret variable").optional(),
    /** With one, the token is asked for by refresh token (a mailbox the user consented to); without, by client credentials (a service identity). */
    oauthRefreshTokenEnv: envName("The refresh token variable").optional(),
    oauthScope: z.string().trim().max(INTAKE_LIMITS.oauthScope).regex(/^[\x21-\x7e]+( [\x21-\x7e]+)*$/, "Scopes are separated by single spaces").optional(),
    mailbox: z.string().trim().min(1).max(INTAKE_LIMITS.mailFolder).default("INBOX"),
  })
  .strict()
  .superRefine((c, ctx) => {
    const need = (field: string, ok: boolean, message: string) => {
      if (!ok) ctx.addIssue({ code: "custom", path: [field], message });
    };
    if (c.authMethod === "OAUTH2") {
      need("oauthTokenUrl", Boolean(c.oauthTokenUrl), "The token address is required to sign in by access token");
      need("oauthClientIdEnv", Boolean(c.oauthClientIdEnv), "The client id variable is required to sign in by access token");
      need("oauthClientSecretEnv", Boolean(c.oauthClientSecretEnv), "The client secret variable is required to sign in by access token");
      need("passwordEnv", c.passwordEnv === undefined, "A password variable cannot be combined with signing in by access token");
    } else {
      need("passwordEnv", Boolean(c.passwordEnv), "The password variable is required");
      for (const f of ["oauthTokenUrl", "oauthClientIdEnv", "oauthClientSecretEnv", "oauthRefreshTokenEnv", "oauthScope"] as const)
        need(f, c[f] === undefined, "Only used when signing in by access token");
    }
  });

export type FolderConfig = z.infer<typeof folderConfigSchema>;
export type MailboxConfig = z.infer<typeof mailboxConfigSchema>;

/** The title a document gets from a file name: the name without its extension, shortened to the column width. */
export function titleFromName(name: string, fallback: string): string {
  const base = path.basename(name, path.extname(name)).replace(/[_]+/g, " ").trim();
  return (base || fallback).slice(0, 255);
}

/** A file name safe to use as a stored name (no path parts, no control characters), shortened. */
export function safeFileName(name: string, fallback = "attachment"): string {
  const cleaned = path.basename(name.replace(/\\/g, "/")).replace(/[\u0000-\u001f<>:"|?*]/g, "_").trim();
  return (cleaned || fallback).slice(0, 200);
}
