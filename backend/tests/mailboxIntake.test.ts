// Mailbox intake with real RFC 822 messages (built by nodemailer, read by mailparser exactly as in production) against a fake mailbox: what each
// message turns into, which messages are marked read, and what happens when the server or the mailbox misbehaves. The filing core is mocked;
// test-scripts/verify-intake.ts runs the whole path against the dev database, and against a real IMAP server when one is available.

import nodemailer from "nodemailer";
import { simpleParser } from "mailparser";

const mockFile = jest.fn();
const mockReject = jest.fn();

jest.mock("../src/infrastructure/database/index.js", () => ({ sequelize: { query: jest.fn() } }));
jest.mock("../src/modules/documents/documents.service.js", () => ({ createDocument: jest.fn() }));
jest.mock("../src/modules/approvals/delegation.service.js", () => ({ rolesAndPermissions: jest.fn() }));
jest.mock("../src/shared/workerTenantContext.js", () => ({ withWorkerTenantContext: (_t: string, fn: () => Promise<unknown>) => fn() }));
jest.mock("../src/core/logger.js", () => ({ logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() } }));
jest.mock("../src/modules/intake/intakeFiling.js", () => ({
  ...jest.requireActual("../src/modules/intake/intakeFiling.js"),
  fileIntakeFile: mockFile,
  rejectIntakeFile: mockReject,
}));

import {
  describeMailError, messageKey, messageParts, pollMailboxSource, type MailboxSession,
} from "../src/modules/intake/mailboxIntake.js";
import { sha256Hex, type IntakeSource, type IntakeTarget } from "../src/modules/intake/intakeFiling.js";
import type { MailboxConfig } from "../src/modules/intake/intakeConfig.js";

const source: IntakeSource = {
  id: "11111111-1111-4111-8111-111111111111", tenantId: "examplecorp", name: "Invoices mailbox", kind: "MAILBOX", enabled: true,
  departmentId: "d", documentTypeId: "t", folderPath: null, securityClassification: "INTERNAL", ownerUserId: "o", createdBy: "c", config: {},
};
const target = {} as IntakeTarget;
const cfg: MailboxConfig = { host: "mail.example.com", port: 993, secure: true, allowSelfSignedCertificate: false, user: "intake@example.com", authMethod: "PASSWORD", passwordEnv: "INTAKE_MAILBOX_INV", mailbox: "INBOX" };
const MAX = 1_000_000;

const pdf = (text: string) => Buffer.from(`%PDF-1.4 ${text}`);
type Mail = Parameters<ReturnType<typeof nodemailer.createTransport>["sendMail"]>[0];

/** A real message, serialised the way a mail server would hand it over. */
async function build(mail: Mail): Promise<Buffer> {
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "unix" });
  const info = await transport.sendMail({ from: "Acme Supplies <billing@acme.test>", to: "intake@example.com", subject: "Invoice 2231", text: "Please find it attached.", date: new Date("2026-12-01T09:30:00Z"), ...mail });
  return info.message as Buffer;
}
const parts = async (mail: Mail, key = "mid:<k@x>", max = MAX) => {
  const raw = await build(mail);
  return messageParts(await simpleParser(raw), raw, key, max);
};

describe("messageParts: what a message turns into", () => {
  it("files an attachment as its own document, recording who sent it, the subject, when, and the Message-ID", async () => {
    const raw = await build({ messageId: "<inv-2231@acme.test>", attachments: [{ filename: "INV_2231.pdf", content: pdf("a"), contentType: "application/pdf" }] });
    const p = messageParts(await simpleParser(raw), raw, "mid:<inv-2231@acme.test>", MAX);
    expect(p.files).toHaveLength(1);
    expect(p.files[0]).toMatchObject({
      name: "INV_2231.pdf", mimeType: "application/pdf", title: "INV 2231", externalReference: "inv-2231@acme.test",
      description: "From: Acme Supplies <billing@acme.test> · Subject: Invoice 2231 · Sent: 2026-12-01 09:30 UTC",
    });
    expect(p.files[0].documentDate).toEqual(new Date("2026-12-01T09:30:00Z"));
    expect(p.files[0].originKey).toBe(`mid:<inv-2231@acme.test>#0:${sha256Hex(pdf("a")).slice(0, 16)}`);
    expect(p.files[0].buffer.equals(pdf("a"))).toBe(true);
  });

  it("files every supported attachment separately, and a file attached twice only once", async () => {
    const p = await parts({
      attachments: [
        { filename: "a.pdf", content: pdf("a") },
        { filename: "terms.docx", content: Buffer.from("PK docx") },
        { filename: "photo.PNG", content: Buffer.from("png") },
        { filename: "a-again.pdf", content: pdf("a") },
      ],
    });
    expect(p.files.map((f) => f.name)).toEqual(["a.pdf", "terms.docx", "photo.PNG"]);
    expect(p.files.map((f) => f.mimeType)).toEqual(["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "image/png"]);
    expect(new Set(p.files.map((f) => f.originKey)).size).toBe(3);
  });

  it("leaves out the pictures the message body shows (a logo, a signature image)", async () => {
    const p = await parts({
      html: '<p>Regards</p><img src="cid:logo@acme">',
      attachments: [
        { filename: "logo.png", content: Buffer.from("logo"), cid: "logo@acme", contentDisposition: "inline" },
        { filename: "INV.pdf", content: pdf("i") },
      ],
    });
    expect(p.files.map((f) => f.name)).toEqual(["INV.pdf"]);
    expect(p.ignored).toContain("logo.png");
  });

  it("leaves out formats documents do not accept, and files the whole message instead when nothing else is left", async () => {
    const p = await parts({ subject: "Docs", attachments: [{ filename: "bundle.zip", content: Buffer.from("PK zip") }, { filename: "tool.exe", content: Buffer.from("MZ") }] });
    expect(p.ignored).toEqual(["bundle.zip", "tool.exe"]);
    expect(p.files).toHaveLength(1);
    expect(p.files[0]).toMatchObject({ name: "Docs.eml", mimeType: "message/rfc822", title: "Docs", originKey: "mid:<k@x>#eml" });
    expect(p.files[0].buffer.toString()).toContain("bundle.zip"); // the attachment travels inside the kept message: nothing is lost
  });

  it("keeps a message that is itself the letter (no attachments) as an .eml named from its subject", async () => {
    const p = await parts({ subject: "Re: Q4/2026 budget: urgent?", text: "Approved." });
    expect(p.files).toHaveLength(1);
    expect(p.files[0].name).toBe("Re_ Q4_2026 budget_ urgent_.eml");
    expect(p.files[0].mimeType).toBe("message/rfc822");
    expect(p.files[0].description).toContain("From: Acme Supplies <billing@acme.test>");
    // a subject is text, not a path: neither kind of slash may be read as a folder separator
    const backslashes = await parts({ subject: "Scan C:\\temp\\x", text: "see file" });
    expect(backslashes.files[0].name).toBe("Scan C__temp_x.eml");
  });

  it("names an attachment that arrives without a file name from its type, and ignores one it cannot name", async () => {
    const p = await parts({
      attachments: [
        { content: pdf("n"), contentType: "application/pdf" },
        { content: Buffer.from("zz"), contentType: "application/zip" },
      ],
    });
    expect(p.files.map((f) => f.name)).toEqual(["attachment-1.pdf"]);
    expect(p.ignored).toHaveLength(1);
  });

  it("records an over-size attachment as too big and does not file the message instead", async () => {
    const p = await parts({ attachments: [{ filename: "huge.pdf", content: pdf("x".repeat(500)) }] }, "mid:<k@x>", 100);
    expect(p.files).toHaveLength(0);
    expect(p.tooBig).toEqual([{ originKey: expect.stringContaining("mid:<k@x>#0:"), name: "huge.pdf", size: expect.any(Number) }]);
  });

  it("copes with a message that has no subject, no sender name and no date", async () => {
    const p = await parts({ subject: "", from: "billing@acme.test", date: undefined, attachments: [{ filename: "a.pdf", content: pdf("a") }] });
    expect(p.files[0].description).toContain("Subject: (no subject)");
    expect(p.files[0].description).toContain("From: billing@acme.test");
  });
});

describe("messageKey", () => {
  it("is the Message-ID when there is one, so a redelivered copy is recognised", () => {
    expect(messageKey("<a@b>", "5", 9)).toBe("mid:<a@b>");
    expect(messageKey(`<${"x".repeat(400)}@b>`, "5", 9)).toMatch(/^mid-sha256:[0-9a-f]{64}$/);
  });
  it("is the place in the mailbox when there is none, and that includes the mailbox's validity number", () => {
    expect(messageKey(undefined, "5", 9)).toBe("uid:5:9");
    expect(messageKey(undefined, "6", 9)).not.toBe(messageKey(undefined, "5", 9));
  });
});

type Msg = { uid: number; raw: Buffer; size?: number };
function fakeSession(messages: Msg[], over: Partial<MailboxSession> = {}) {
  const seen: number[] = [];
  const fetched: number[] = [];
  let closed = 0;
  const session: MailboxSession = {
    uidValidity: "7",
    listUnseen: jest.fn(async (limit: number) => messages.slice(0, limit).map((m) => ({ uid: m.uid, size: m.size ?? m.raw.length }))),
    fetchSource: jest.fn(async (uid: number) => {
      fetched.push(uid);
      return messages.find((m) => m.uid === uid)!.raw;
    }),
    markSeen: jest.fn(async (uid: number) => void seen.push(uid)),
    close: jest.fn(async () => void closed++),
    ...over,
  };
  return { session, seen, fetched, closes: () => closed, opener: jest.fn(async () => session) };
}
const mail = (n: number, attachments: Mail["attachments"]) => build({ messageId: `<m${n}@acme.test>`, attachments });

beforeEach(() => {
  jest.clearAllMocks();
  let n = 0;
  mockFile.mockImplementation(async () => ({ status: "FILED", documentId: `doc-${++n}` }));
  mockReject.mockImplementation(async (_s: unknown, _f: unknown, reason: string) => ({ status: "REJECTED", reason }));
});

describe("pollMailboxSource", () => {
  it("files every part of every unread message by origin, marks each message read, and closes the mailbox", async () => {
    const fake = fakeSession([
      { uid: 1, raw: await mail(1, [{ filename: "a.pdf", content: pdf("a") }, { filename: "b.pdf", content: pdf("b") }]) },
      { uid: 2, raw: await mail(2, [{ filename: "c.pdf", content: pdf("c") }]) },
    ]);
    const result = await pollMailboxSource(source, target, cfg, "s3cret", fake.opener, { maxFileBytes: MAX });
    expect(fake.opener).toHaveBeenCalledWith(cfg, "s3cret");
    expect(mockFile).toHaveBeenCalledTimes(3);
    expect(mockFile.mock.calls.every((c) => c[3] === "BY_ORIGIN")).toBe(true);
    expect(result).toMatchObject({ seen: 3, filed: 3, stopped: null });
    expect(fake.seen).toEqual([1, 2]);
    expect(fake.closes()).toBe(1);
  });

  it("asks the mailbox for no more than one batch of messages", async () => {
    const fake = fakeSession([{ uid: 1, raw: await mail(1, [{ filename: "a.pdf", content: pdf("a") }]) }, { uid: 2, raw: await mail(2, [{ filename: "b.pdf", content: pdf("b") }]) }]);
    await pollMailboxSource(source, target, cfg, "p", fake.opener, { batch: 1, maxFileBytes: MAX });
    expect(fake.session.listUnseen).toHaveBeenCalledWith(1);
    expect(fake.fetched).toEqual([1]);
  });

  it("keeps a message UNREAD while any part of it is waiting on the server, stops, and does not touch the messages after it", async () => {
    const fake = fakeSession([
      { uid: 1, raw: await mail(1, [{ filename: "a.pdf", content: pdf("a") }]) },
      { uid: 2, raw: await mail(2, [{ filename: "b.pdf", content: pdf("b") }]) },
    ]);
    mockFile.mockResolvedValueOnce({ status: "RETRY", reason: "Virus scanning is unavailable right now", sourceLevel: true });
    const result = await pollMailboxSource(source, target, cfg, "p", fake.opener, { maxFileBytes: MAX });
    expect(result).toMatchObject({ retried: 1, filed: 0, stopped: "Virus scanning is unavailable right now" });
    expect(fake.seen).toEqual([]);
    expect(fake.fetched).toEqual([1]);
    expect(fake.closes()).toBe(1);
  });

  it("keeps a message unread when one of its parts must be tried again, but carries on with the other messages", async () => {
    const fake = fakeSession([
      { uid: 1, raw: await mail(1, [{ filename: "a.pdf", content: pdf("a") }]) },
      { uid: 2, raw: await mail(2, [{ filename: "b.pdf", content: pdf("b") }]) },
    ]);
    mockFile.mockResolvedValueOnce({ status: "RETRY", reason: "try later", sourceLevel: false });
    const result = await pollMailboxSource(source, target, cfg, "p", fake.opener, { maxFileBytes: MAX });
    expect(result).toMatchObject({ retried: 1, filed: 1, stopped: null });
    expect(fake.seen).toEqual([2]);
  });

  it("marks a message read once every part is handled, including a part that was rejected or already filed", async () => {
    const fake = fakeSession([{ uid: 1, raw: await mail(1, [{ filename: "a.pdf", content: pdf("a") }, { filename: "b.pdf", content: pdf("b") }, { filename: "c.pdf", content: pdf("c") }]) }]);
    mockFile.mockResolvedValueOnce({ status: "FILED", documentId: "d1" }).mockResolvedValueOnce({ status: "REJECTED", reason: "damaged PDF" }).mockResolvedValueOnce({ status: "SKIPPED" });
    const result = await pollMailboxSource(source, target, cfg, "p", fake.opener, { maxFileBytes: MAX });
    expect(result).toMatchObject({ filed: 1, rejected: 1, skipped: 1, rejectedItems: [{ name: "b.pdf", reason: "damaged PDF" }] });
    expect(fake.seen).toEqual([1]);
  });

  it("rejects an over-size attachment with its reason, and still files the message's other parts", async () => {
    const fake = fakeSession([{ uid: 1, raw: await mail(1, [{ filename: "small.pdf", content: pdf("s") }, { filename: "huge.pdf", content: pdf("x".repeat(5000)) }]) }]);
    const result = await pollMailboxSource(source, target, cfg, "p", fake.opener, { maxFileBytes: 1000 });
    expect(mockReject).toHaveBeenCalledTimes(1);
    expect(mockReject.mock.calls[0][1]).toMatchObject({ name: "huge.pdf" });
    expect(mockReject.mock.calls[0][2]).toContain("intake accepts files up to");
    expect(result).toMatchObject({ filed: 1, rejected: 1 });
    expect(fake.seen).toEqual([1]);
  });

  it("rejects a message far over the size limit without downloading it, and marks it read", async () => {
    const fake = fakeSession([{ uid: 5, raw: Buffer.from("never read"), size: 900_000_000 }]);
    const result = await pollMailboxSource(source, target, cfg, "p", fake.opener, { maxFileBytes: MAX });
    expect(fake.fetched).toEqual([]);
    expect(mockReject.mock.calls[0][1]).toMatchObject({ originKey: "uid:7:5#message" });
    expect(result.rejected).toBe(1);
    expect(fake.seen).toEqual([5]);
  });

  it("files a message the parser cannot make sense of, whole, instead of losing it", async () => {
    const fake = fakeSession([{ uid: 3, raw: Buffer.from("\u0000\u0001 not an email at all") }]);
    const result = await pollMailboxSource(source, target, cfg, "p", fake.opener, { maxFileBytes: MAX });
    expect(result.seen).toBe(1);
    expect(mockFile.mock.calls[0][2]).toMatchObject({ mimeType: "message/rfc822" });
  });

  it("reports a sign-in or connection failure in words, files nothing, and never includes the password", async () => {
    const opener = jest.fn(async () => {
      throw Object.assign(new Error("Command failed"), { authenticationFailed: true, responseText: "Invalid credentials" });
    });
    const result = await pollMailboxSource(source, target, cfg, "s3cret-value", opener, { maxFileBytes: MAX });
    expect(result.stopped).toBe("The mailbox refused the user name or password for intake@example.com (Invalid credentials)");
    expect(result.stopped).not.toContain("s3cret-value");
    expect(mockFile).not.toHaveBeenCalled();
  });

  it("reports a failure part-way through, and still closes the mailbox", async () => {
    const fake = fakeSession([{ uid: 1, raw: await mail(1, [{ filename: "a.pdf", content: pdf("a") }]) }], {
      fetchSource: jest.fn(async () => {
        throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
      }),
    });
    const result = await pollMailboxSource(source, target, cfg, "p", fake.opener, { maxFileBytes: MAX });
    expect(result.stopped).toBe("The connection to mail.example.com:993 timed out or was cut");
    expect(fake.closes()).toBe(1);
  });

  it("does nothing when the mailbox has no unread mail", async () => {
    const fake = fakeSession([]);
    const result = await pollMailboxSource(source, target, cfg, "p", fake.opener, { maxFileBytes: MAX });
    expect(result).toMatchObject({ seen: 0, stopped: null });
    expect(fake.closes()).toBe(1);
  });
});

describe("describeMailError", () => {
  const where = { host: "mail.example.com", port: 993, user: "intake@example.com" };
  it("turns the usual failures into something an administrator can act on", () => {
    expect(describeMailError({ code: "ECONNREFUSED" }, where)).toBe("Nothing is listening at mail.example.com:993");
    expect(describeMailError({ code: "ENOTFOUND" }, where)).toBe("The host name mail.example.com cannot be found");
    expect(describeMailError({ code: "ETIMEDOUT" }, where)).toContain("timed out");
    expect(describeMailError({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" }, where)).toContain("accept a self-signed certificate");
    expect(describeMailError({ authenticationFailed: true }, where)).toContain("refused the user name or password");
    expect(describeMailError({ responseText: "Mailbox does not exist" }, where)).toBe("Mailbox does not exist");
    expect(describeMailError(new Error("odd"), where)).toBe("odd");
    expect(describeMailError(null, where)).toBe("The mailbox could not be read");
  });
});
