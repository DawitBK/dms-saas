// Mailbox intake: mail that arrives in a dedicated mailbox becomes documents.
//
// What a message turns into:
//   * every attachment in a format documents accept becomes its own document (title from the file name; the description records who sent it,
//     the subject and when; the e-mail's Message-ID is the external reference), so "who sent this invoice" is answered from the document;
//   * pictures the message body itself shows (a logo, a signature image) and attachments in formats documents do not accept are left out;
//   * a message with no attachment worth filing (the letter is the body, or the only attachment is an archive) is filed whole as an .eml, so
//     nothing that arrived is lost.
// A message is marked read only when every part of it was dealt with (filed, a duplicate, or rejected with a reason). While anything is waiting
// on the server (the scanner is down, storage is full) it stays unread and the next poll tries again; parts already filed are not filed twice.
//
// Only UNREAD mail is looked at, so the mailbox is a queue: a person who reads a message by hand before the poll takes it out of the queue,
// and nothing is ever deleted or moved on the mail server.

import path from "node:path";
import { ImapFlow, type MailboxObject } from "imapflow";
import { simpleParser, type Attachment, type ParsedMail } from "mailparser";
import { config } from "../../config/env.js";
import { logger } from "../../core/logger.js";
import { extensionForMime, mimeForFileName, safeFileName, titleFromName, type MailboxConfig } from "./intakeConfig.js";
import {
  fileIntakeFile, newPollResult, rejectIntakeFile, sha256Hex, tally,
  type IntakeFile, type IntakeSource, type IntakeTarget, type PollResult,
} from "./intakeFiling.js";

/** The few things the poller needs from a mailbox. The real one is ImapMailboxSession; tests supply a fake. */
export interface MailboxSession {
  /** Changes when the server renumbers the mailbox; part of an identity for a message that has no Message-ID. */
  uidValidity: string;
  listUnseen(limit: number): Promise<Array<{ uid: number; size: number }>>;
  fetchSource(uid: number): Promise<Buffer>;
  markSeen(uid: number): Promise<void>;
  close(): Promise<void>;
}

/** `secret` is the password, or (when cfg.authMethod is OAUTH2) the access token already fetched by resolveMailboxSecret(). */
export type MailboxOpener = (cfg: MailboxConfig, secret: string) => Promise<MailboxSession>;

/** Connect over IMAP and open the mailbox. Throws the library's error; describeMailError() makes it readable. */
export const openImapSession: MailboxOpener = async (cfg, secret) => {
  const client = new ImapFlow({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: cfg.authMethod === "OAUTH2" ? { user: cfg.user, accessToken: secret } : { user: cfg.user, pass: secret },
    logger: false,
    tls: { rejectUnauthorized: !cfg.allowSelfSignedCertificate },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
  });
  // An 'error' event with no listener would crash the process; the failing command also rejects, which is what the caller handles.
  client.on("error", (err: unknown) => logger.warn({ err, host: cfg.host }, "intake: mailbox connection error"));
  await client.connect();
  let lock: { release: () => void };
  try {
    lock = await client.getMailboxLock(cfg.mailbox);
  } catch (err) {
    await client.logout().catch(() => client.close());
    throw err;
  }
  const uidValidity = String((client.mailbox as MailboxObject).uidValidity ?? "0");
  return {
    uidValidity,
    async listUnseen(limit) {
      const found = await client.search({ seen: false }, { uid: true });
      if (!found || found.length === 0) return [];
      const uids = [...found].sort((a, b) => a - b).slice(0, limit);
      const out: Array<{ uid: number; size: number }> = [];
      // Collected first: no other command may run on the connection while a fetch is being read.
      for await (const m of client.fetch(uids.join(","), { uid: true, size: true }, { uid: true })) out.push({ uid: m.uid, size: m.size ?? 0 });
      return out.sort((a, b) => a.uid - b.uid);
    },
    async fetchSource(uid) {
      const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
      if (!msg || !msg.source) throw new Error(`Message ${uid} could not be read from the mailbox`);
      return msg.source;
    },
    async markSeen(uid) {
      await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
    },
    async close() {
      lock.release();
      await client.logout().catch(() => client.close());
    },
  };
};

/** A mail-server failure in words an administrator can act on. */
export function describeMailError(err: unknown, cfg: Pick<MailboxConfig, "host" | "port" | "user"> & { authMethod?: "PASSWORD" | "OAUTH2" }): string {
  const e = err as { code?: string; authenticationFailed?: boolean; responseText?: string; message?: string };
  if (e?.authenticationFailed) {
    const what = cfg.authMethod === "OAUTH2" ? "access token (the mailbox may not be allowed for this application, or the user name is wrong)" : "user name or password";
    return `The mailbox refused the ${what} for ${cfg.user}${e.responseText ? ` (${e.responseText})` : ""}`;
  }
  switch (e?.code) {
    case "ECONNREFUSED": return `Nothing is listening at ${cfg.host}:${cfg.port}`;
    case "ENOTFOUND": case "EAI_AGAIN": return `The host name ${cfg.host} cannot be found`;
    case "ETIMEDOUT": case "ETIMEOUT": case "ECONNRESET": return `The connection to ${cfg.host}:${cfg.port} timed out or was cut`;
    case "DEPTH_ZERO_SELF_SIGNED_CERT": case "SELF_SIGNED_CERT_IN_CHAIN": case "UNABLE_TO_VERIFY_LEAF_SIGNATURE": case "CERT_HAS_EXPIRED": case "ERR_TLS_CERT_ALTNAME_INVALID":
      return `The certificate of ${cfg.host} cannot be verified (${e.code}). Switch on "accept a self-signed certificate" only if this is your own trusted server`;
    default: return e?.responseText || e?.message || "The mailbox could not be read";
  }
}

const MAX_KEY_ID = 300;

/** What identifies a message for ever: its Message-ID when it has one (so a redelivered copy is recognised), else its place in the mailbox. */
export function messageKey(messageId: string | undefined, uidValidity: string, uid: number): string {
  if (messageId) {
    const id = messageId.trim();
    return id.length <= MAX_KEY_ID ? `mid:${id}` : `mid-sha256:${sha256Hex(Buffer.from(id))}`;
  }
  return `uid:${uidValidity}:${uid}`;
}

const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export type MessageParts = {
  files: IntakeFile[];
  /** Attachments over the size limit, to be recorded as rejected. */
  tooBig: Array<{ originKey: string; name: string; size: number }>;
  /** Attachments left out on purpose (inline pictures, formats documents do not accept, empty). */
  ignored: string[];
};

/** Decide what a parsed message files as. Pure: no database, no mail server. */
export function messageParts(parsed: ParsedMail, raw: Buffer, key: string, maxBytes: number): MessageParts {
  const sender = parsed.from?.value?.[0];
  const from = (sender?.address ? (sender.name ? `${sender.name} <${sender.address}>` : sender.address) : parsed.from?.text?.trim()) || "unknown sender";
  const subject = parsed.subject?.trim() || "(no subject)";
  const received = parsed.date && !Number.isNaN(parsed.date.getTime()) ? parsed.date : undefined;
  const description = short(`From: ${from} · Subject: ${subject}${received ? ` · Sent: ${received.toISOString().slice(0, 16).replace("T", " ")} UTC` : ""}`, 500);
  const externalReference = parsed.messageId?.replace(/^<|>$/g, "").slice(0, 200) || undefined;

  const out: MessageParts = { files: [], tooBig: [], ignored: [] };
  const seen = new Set<string>();
  (parsed.attachments ?? []).forEach((att: Attachment, index) => {
    const label = att.filename || `attachment ${index + 1}`;
    // A picture the body shows (logo, signature image) is part of the message, not a document.
    if (att.related || (att.contentId && att.contentDisposition === "inline")) return void out.ignored.push(label);
    let name = safeFileName(att.filename ?? "", "");
    if (!name || !mimeForFileName(name)) {
      const ext = extensionForMime(att.contentType ?? "");
      if (!ext || (name && path.extname(name))) return void out.ignored.push(label); // a named file in a format documents do not accept
      name = `${name || `attachment-${index + 1}`}${ext}`;
    }
    const content = att.content as Buffer;
    if (!content || content.length === 0) return void out.ignored.push(label);
    const sha = sha256Hex(content);
    if (seen.has(sha)) return; // the same file twice in one message: filed once
    seen.add(sha);
    const originKey = `${key}#${index}:${sha.slice(0, 16)}`;
    if (content.length > maxBytes) return void out.tooBig.push({ originKey, name, size: content.length });
    out.files.push({
      originKey, name, buffer: content, mimeType: mimeForFileName(name)!,
      title: titleFromName(name, subject), description, externalReference, documentDate: received,
    });
  });

  if (out.files.length === 0 && out.tooBig.length === 0) {
    // Nothing worth filing on its own: keep the message itself.
    const name = `${safeFileName(subject.replace(/[\\/]+/g, "_"), "message").replace(/\.eml$/i, "")}.eml`;
    out.files.push({
      originKey: `${key}#eml`, name, buffer: raw, mimeType: "message/rfc822",
      title: short(subject, 255), description, externalReference, documentDate: received,
    });
  }
  return out;
}

export type MailboxPollOptions = { batch?: number; maxFileBytes?: number };

/**
 * One pass over one mailbox. `password` is already read from the environment by the caller; it is never logged or stored.
 * `open` is injectable so tests run the whole path against a fake mailbox with real RFC 822 messages.
 */
export async function pollMailboxSource(
  source: IntakeSource,
  target: IntakeTarget,
  cfg: MailboxConfig,
  password: string,
  open: MailboxOpener = openImapSession,
  options: MailboxPollOptions = {},
): Promise<PollResult> {
  const result = newPollResult();
  const batch = options.batch ?? config.INTAKE_BATCH;
  const maxBytes = options.maxFileBytes ?? config.INTAKE_MAX_FILE_MB * 1024 * 1024;
  // Attachments are base64 in the message (about a third bigger), plus the headers and the body.
  const maxMessageBytes = Math.ceil(maxBytes * 1.4) + 1_048_576;

  let session: MailboxSession;
  try {
    session = await open(cfg, password);
  } catch (err) {
    result.stopped = describeMailError(err, cfg);
    return result;
  }

  try {
    const queue = await session.listUnseen(batch);
    for (const message of queue) {
      const key = `uid:${session.uidValidity}:${message.uid}`;
      if (message.size > maxMessageBytes) {
        const outcome = await rejectIntakeFile(source, { originKey: `${key}#message`, name: `Message ${message.uid}`, size: message.size },
          `The message is ${(message.size / 1048576).toFixed(1)} MB, over the ${Math.floor(maxBytes / 1048576)} MB a file may be`);
        tally(result, `Message ${message.uid}`, outcome);
        await session.markSeen(message.uid);
        continue;
      }
      const raw = await session.fetchSource(message.uid);
      let parsed: ParsedMail;
      try {
        parsed = await simpleParser(raw);
      } catch (err) {
        // A message the parser cannot read is kept as it came.
        logger.warn({ err, uid: message.uid }, "intake: could not parse a message; filing it whole");
        parsed = { attachments: [], subject: "Unreadable message", headers: new Map(), headerLines: [] } as unknown as ParsedMail;
      }
      const parts = messageParts(parsed, raw, messageKey(parsed.messageId, session.uidValidity, message.uid), maxBytes);

      let waiting = false;
      for (const big of parts.tooBig) {
        const outcome = await rejectIntakeFile(source, { originKey: big.originKey, name: big.name, size: big.size },
          `The attachment is ${(big.size / 1048576).toFixed(1)} MB; intake accepts files up to ${Math.floor(maxBytes / 1048576)} MB`);
        tally(result, big.name, outcome);
      }
      for (const file of parts.files) {
        const outcome = await fileIntakeFile(source, target, file, "BY_ORIGIN");
        tally(result, file.name, outcome);
        if (outcome.status === "RETRY") {
          waiting = true;
          if (outcome.sourceLevel) break;
        }
      }
      if (result.stopped) break; // the cause is not this message: leave it unread, stop, report
      if (!waiting) await session.markSeen(message.uid);
    }
  } catch (err) {
    result.stopped = describeMailError(err, cfg);
  } finally {
    await session.close().catch((err) => logger.warn({ err }, "intake: could not close the mailbox session cleanly"));
  }
  return result;
}
