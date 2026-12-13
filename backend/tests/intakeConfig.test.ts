// Intake configuration: the two things an administrator types into a source (a folder name, a mailbox host and password variable) are the two
// ways a source could be turned against the server, so the rules that box them in are pinned here. Pure functions: no database, no disk.

import path from "node:path";
import {
  IntakeConfigError,
  PASSWORD_ENV_PATTERN,
  extensionForMime,
  folderConfigSchema,
  hostAllowed,
  isIgnoredFileName,
  mailboxConfigSchema,
  mimeForFileName,
  resolveFolderUnderRoot,
  safeFileName,
  tenantIntakeDir,
  titleFromName,
} from "../src/modules/intake/intakeConfig.js";

// An absolute root on every platform the tests run on.
const ROOT = path.resolve(path.sep, "srv", "intake");
const TENANT = "examplecorp";

describe("resolveFolderUnderRoot", () => {
  it("puts a watched folder under <root>/<tenant>/<name>", () => {
    expect(resolveFolderUnderRoot(ROOT, TENANT, "hr-scans")).toBe(path.resolve(ROOT, TENANT, "hr-scans"));
    expect(resolveFolderUnderRoot(ROOT, TENANT, "scans/hr")).toBe(path.resolve(ROOT, TENANT, "scans", "hr"));
    expect(resolveFolderUnderRoot(ROOT, TENANT, "scans\\hr")).toBe(path.resolve(ROOT, TENANT, "scans", "hr"));
    expect(resolveFolderUnderRoot(ROOT, TENANT, "  Finance Invoices 2026  ")).toBe(path.resolve(ROOT, TENANT, "Finance Invoices 2026"));
  });

  it.each([
    ["..", "parent directory"],
    ["../other", "climbing out"],
    ["hr/../../x", "climbing out in the middle"],
    ["..\\..\\windows", "climbing out with backslashes"],
    ["/etc", "absolute"],
    ["C:\\Windows", "drive letter"],
    ["C:", "drive only"],
    ["\\\\server\\share", "network path"],
    ["hr:scans", "colon"],
    ["hr*", "wildcard"],
    ["", "empty"],
    ["   ", "blank"],
    ["a/b/c/d", "too deep"],
    [".hidden", "starts with a dot"],
    ["scans.", "ends with a dot"],
    ["con\u0000", "control character"],
  ])("refuses %j (%s)", (name) => {
    expect(() => resolveFolderUnderRoot(ROOT, TENANT, name)).toThrow(IntakeConfigError);
  });

  it("reserves the names intake creates for itself, at any level and in any case", () => {
    for (const name of ["processed", "Rejected", "duplicates", "hr/processed", "REJECTED/hr"]) {
      expect(() => resolveFolderUnderRoot(ROOT, TENANT, name)).toThrow(/reserved/);
    }
  });

  it("is unavailable without a root, and refuses a relative root or an unsafe organisation id", () => {
    expect(() => resolveFolderUnderRoot("", TENANT, "hr")).toThrow(/INTAKE_FOLDER_ROOT/);
    expect(() => resolveFolderUnderRoot("relative/root", TENANT, "hr")).toThrow(/absolute/);
    for (const tenant of ["../x", "a/b", "", ".hidden", "t t"]) {
      expect(() => resolveFolderUnderRoot(ROOT, tenant, "hr")).toThrow(IntakeConfigError);
    }
  });

  it("always answers with HTTP 422 and a stable code, so the console can show the reason", () => {
    try {
      resolveFolderUnderRoot(ROOT, TENANT, "../x");
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(IntakeConfigError);
      expect((err as IntakeConfigError).statusCode).toBe(422);
      expect((err as IntakeConfigError).code).toBe("ERR-INTAKE-FOLDER-INVALID");
    }
  });

  it("never resolves outside the organisation's own directory", () => {
    const base = tenantIntakeDir(ROOT, TENANT);
    for (const name of ["a", "a/b", "a b/c-d_e.f", "Z9"]) {
      const rel = path.relative(base, resolveFolderUnderRoot(ROOT, TENANT, name));
      expect(rel.startsWith("..")).toBe(false);
      expect(path.isAbsolute(rel)).toBe(false);
    }
  });
});

describe("hostAllowed", () => {
  it("matches a listed host exactly, ignoring case and spaces", () => {
    expect(hostAllowed("Mail.Example.com", "mail.example.com, imap.example.com")).toBe(true);
    expect(hostAllowed("imap.example.com", "mail.example.com, imap.example.com")).toBe(true);
  });
  it("refuses anything else, including a sub-domain, a suffix trick, or an empty list", () => {
    expect(hostAllowed("evil.mail.example.com", "mail.example.com")).toBe(false);
    expect(hostAllowed("mail.example.com.evil.net", "mail.example.com")).toBe(false);
    expect(hostAllowed("mail.example.com", "")).toBe(false);
    expect(hostAllowed("", "mail.example.com")).toBe(false);
    expect(hostAllowed("127.0.0.1", "mail.example.com")).toBe(false);
  });
});

describe("mailboxConfigSchema", () => {
  const ok = { host: "mail.example.com", user: "intake@example.com", passwordEnv: "INTAKE_MAILBOX_HR" };

  it("fills in the usual defaults: TLS on 993, INBOX, certificates verified", () => {
    expect(mailboxConfigSchema.parse(ok)).toEqual({ ...ok, port: 993, secure: true, allowSelfSignedCertificate: false, authMethod: "PASSWORD", mailbox: "INBOX" });
  });

  it("accepts only the name of an INTAKE_MAILBOX_ variable as the password source", () => {
    for (const passwordEnv of ["DATABASE_URL", "VAULT_MASTER_KEY", "intake_mailbox_hr", "INTAKE_MAILBOX_", "INTAKE_MAILBOX_HR PASS", "INTAKE_MAILBOX_" + "X".repeat(81), "PATH", ""]) {
      expect(mailboxConfigSchema.safeParse({ ...ok, passwordEnv }).success).toBe(false);
    }
    expect(PASSWORD_ENV_PATTERN.test("INTAKE_MAILBOX_HR_2")).toBe(true);
    expect(mailboxConfigSchema.safeParse({ ...ok, passwordEnv: "INTAKE_MAILBOX_HR_2" }).success).toBe(true);
  });

  it("refuses a password written into the configuration, and any unknown key", () => {
    expect(mailboxConfigSchema.safeParse({ ...ok, password: "hunter2" }).success).toBe(false);
    expect(mailboxConfigSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
  });

  it("refuses host names that are not host names", () => {
    for (const host of ["", "mail example.com", "mail.example.com/path", "http://mail.example.com", "mail..example.com", "-mail.example.com", "a".repeat(256)]) {
      expect(mailboxConfigSchema.safeParse({ ...ok, host }).success).toBe(false);
    }
  });

  it("bounds the port, and keeps the column widths", () => {
    expect(mailboxConfigSchema.safeParse({ ...ok, port: 0 }).success).toBe(false);
    expect(mailboxConfigSchema.safeParse({ ...ok, port: 65536 }).success).toBe(false);
    expect(mailboxConfigSchema.parse({ ...ok, port: "143", secure: false }).port).toBe(143);
    expect(mailboxConfigSchema.safeParse({ ...ok, user: "u".repeat(256) }).success).toBe(false);
    expect(mailboxConfigSchema.safeParse({ ...ok, mailbox: "m".repeat(201) }).success).toBe(false);
  });
});

describe("folderConfigSchema", () => {
  it("takes just a folder name", () => {
    expect(folderConfigSchema.parse({ folder: " hr-scans " })).toEqual({ folder: "hr-scans" });
    expect(folderConfigSchema.safeParse({ folder: "" }).success).toBe(false);
    expect(folderConfigSchema.safeParse({ folder: "a".repeat(201) }).success).toBe(false);
    expect(folderConfigSchema.safeParse({ folder: "x", path: "/etc" }).success).toBe(false);
  });
});

describe("file names", () => {
  it("maps the extensions documents accept to a MIME type, case-insensitively, and nothing else", () => {
    expect(mimeForFileName("Invoice.PDF")).toBe("application/pdf");
    expect(mimeForFileName("scan.tif")).toBe("image/tiff");
    expect(mimeForFileName("scan.TIFF")).toBe("image/tiff");
    expect(mimeForFileName("photo.jpeg")).toBe("image/jpeg");
    expect(mimeForFileName("mail.eml")).toBe("message/rfc822");
    for (const bad of ["setup.exe", "run.bat", "page.html", "archive.zip", "noextension", "script.js", "macro.docm"]) expect(mimeForFileName(bad)).toBeNull();
  });

  it("knows the extension for a MIME type, for an attachment that arrives without a name", () => {
    expect(extensionForMime("application/pdf")).toBe(".pdf");
    expect(extensionForMime("IMAGE/PNG; name=x")).toBe(".png");
    expect(extensionForMime("text/xml")).toBe(".xml");
    expect(extensionForMime("application/zip")).toBeNull();
    expect(extensionForMime("")).toBeNull();
  });

  it("ignores hidden files, Office lock files and the partial names scanners and browsers use while writing", () => {
    for (const name of [".DS_Store", "~$report.docx", "Thumbs.db", "desktop.ini", "scan.pdf.tmp", "big.pdf.part", "x.crdownload", "x.PARTIAL", "x.lock", "x.pdf.filepart", "x.bak"])
      expect(isIgnoredFileName(name)).toBe(true);
    for (const name of ["scan.pdf", "Letter 1.docx", "a.tmp.pdf"]) expect(isIgnoredFileName(name)).toBe(false);
  });

  it("makes a title from a name: no extension, underscores as spaces, never empty, at most 255", () => {
    expect(titleFromName("INV_2231_final.pdf", "x")).toBe("INV 2231 final");
    expect(titleFromName("___.pdf", "Received item")).toBe("Received item");
    expect(titleFromName("", "Received item")).toBe("Received item");
    expect(titleFromName("a".repeat(400) + ".pdf", "x")).toHaveLength(255);
  });

  it("makes a stored name safe: no path parts, no control or reserved characters, never empty, at most 200", () => {
    expect(safeFileName("../../etc/passwd")).toBe("passwd");
    expect(safeFileName("C:\\Users\\x\\scan.pdf")).toBe("scan.pdf");
    expect(safeFileName('a<b>c:"d|e?f*.pdf')).toBe("a_b_c__d_e_f_.pdf");
    expect(safeFileName("bad\u0000name\u001f.pdf")).toBe("bad_name_.pdf");
    expect(safeFileName("   ", "attachment")).toBe("attachment");
    expect(safeFileName("n".repeat(300) + ".pdf")).toHaveLength(200);
  });
});
