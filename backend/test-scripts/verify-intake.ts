/**
 * Verification: mailbox and watched-folder intake, end to end against the dev database (real files on disk, real createDocument with its
 * virus/MIME/PDF checks, the real ledger, notifications and audit rows).
 *
 *   npx tsx test-scripts/verify-intake.ts
 *
 * Needs the dev database with the qa-lab world (npm run db:seed:qa). The mailbox part needs a real IMAP server: it uses GreenMail on
 * 127.0.0.1 (IMAPS 13993, SMTP 13025), started with
 *   docker run -d --name dms-intake-greenmail -p 127.0.0.1:13025:3025 -p 127.0.0.1:13143:3143 -p 127.0.0.1:13993:3993 \
 *     -e GREENMAIL_OPTS="-Dgreenmail.setup.test.smtp -Dgreenmail.setup.test.imap -Dgreenmail.setup.test.imaps -Dgreenmail.hostname=0.0.0.0 \
 *     -Dgreenmail.users=intake:s3cretpw@example.test" greenmail/standalone:2.1.3
 * and is skipped (said so, not passed) when it cannot be reached. Everything the script makes is removed at the end where the database allows.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import nodemailer from "nodemailer";
import { ImapFlow } from "imapflow";
import { PDFDocument } from "pdf-lib";
import { QueryTypes } from "sequelize";
import { config } from "../src/config/env.js";
import { initModels, sequelize } from "../src/infrastructure/database/index.js";
import { withWorkerTenantContext } from "../src/shared/workerTenantContext.js";
import { businessDate } from "../src/shared/businessTime.js";
import {
  createSource, deleteSource, forgetItem, listItems, listSources, pollNow, runIntake, testSource, updateSource,
} from "../src/modules/intake/intake.service.js";

const TENANT = "qa-lab";
const MARK = `verify-intake-${Math.floor(Date.now() / 1000)}`;
const SMTP_PORT = 13025;
const IMAPS_PORT = 13993;

let failures = 0;
const check = (label: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${!ok && detail ? `  (${detail})` : ""}`);
};
const q = <T extends object>(sql: string, replacements: Record<string, unknown> = {}) =>
  withWorkerTenantContext(TENANT, () => sequelize.query<T>(sql, { replacements, type: QueryTypes.SELECT }));

async function pdf(text: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage([300, 200]).drawText(`${MARK} ${text}`, { x: 20, y: 100, size: 12 });
  return Buffer.from(await doc.save());
}
const portOpen = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port, timeout: 1500 });
    s.on("connect", () => (s.destroy(), resolve(true)));
    s.on("error", () => resolve(false));
    s.on("timeout", () => (s.destroy(), resolve(false)));
  });

async function main() {
  await sequelize.authenticate();
  initModels();

  const startedAt = new Date(Date.now() - 2000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "intake-verify-"));
  const cfg = config as unknown as Record<string, unknown>;
  cfg.INTAKE_ENABLED = true;
  cfg.INTAKE_FOLDER_ROOT = root;
  cfg.INTAKE_MAILBOX_HOSTS = "127.0.0.1";
  cfg.INTAKE_STABLE_SECONDS = 2;
  cfg.INTAKE_BATCH = 50;

  // The qa-lab people: a department head who sets sources up, a staff member the documents are filed as, and someone outside the department.
  const people = await q<{ id: string; email: string }>(
    "SELECT id, email FROM users WHERE email IN ('qa.hr.head@qa.local', 'qa.hr.staff@qa.local') ORDER BY email",
  );
  const head = people.find((p) => p.email === "qa.hr.head@qa.local");
  const staff = people.find((p) => p.email === "qa.hr.staff@qa.local");
  const [dept] = await q<{ id: string; code: string }>("SELECT id, code FROM departments WHERE tenant_id = :t AND code = 'HR'", { t: TENANT });
  const [type] = await q<{ id: string; code: string }>("SELECT id, code FROM document_types WHERE tenant_id = :t AND code = 'QA-GEN'", { t: TENANT });
  // An ordinary employee of another department (an auditor or executive may be allowed to file anywhere, so they would prove nothing).
  const [outsider] = await q<{ id: string }>(
    `SELECT u.id FROM users u JOIN user_tenants ut ON ut.user_id = u.id AND ut.tenant_id = :t
      WHERE u.email = 'qa.eng.staff@qa.local' AND u.id NOT IN (SELECT user_id FROM user_departments WHERE department_id = :d)`,
    { t: TENANT, d: dept?.id },
  );
  if (!head || !staff || !dept || !type || !outsider) {
    console.log("The qa-lab world is not seeded (npm run db:seed:qa). Nothing was verified.");
    process.exit(1);
  }
  const admin = { userId: head.id, role: "DEPT_MANAGER", roles: ["DEPT_MANAGER"], tenantId: TENANT, permissions: ["operations:manage"] };
  const madeSources: string[] = [];

  console.log("\n== Watched folder ==");
  const folderName = `${MARK}-scans`;
  const folderSource = await createSource(admin, {
    name: `${MARK} folder`, kind: "FOLDER", departmentId: dept.id, documentTypeId: type.id, securityClassification: "CONFIDENTIAL",
    ownerUserId: staff.id, config: { folder: folderName },
  });
  madeSources.push(folderSource.id);
  const dir = path.join(root, TENANT, folderName);
  check("source saved and its folder made under the intake root", fs.existsSync(dir) && folderSource.serverFolder === dir);

  // A person outside the department cannot be the account documents are filed as.
  let outsiderRefused = false;
  try {
    await createSource(admin, { name: `${MARK} outsider`, kind: "FOLDER", departmentId: dept.id, documentTypeId: type.id, ownerUserId: outsider.id, config: { folder: `${MARK}-x` } });
  } catch (err) {
    outsiderRefused = (err as { statusCode?: number }).statusCode === 403;
  }
  check("an owner outside the department is refused (403)", outsiderRefused);

  // Two sources on the same folder, a path that climbs out, and a reserved name are all refused.
  const refusal = async (config_: Record<string, unknown>) => {
    try {
      await createSource(admin, { name: `${MARK} r${Math.random()}`, kind: "FOLDER", departmentId: dept.id, documentTypeId: type.id, config: config_ });
      return false;
    } catch {
      return true;
    }
  };
  check("a second source on the same folder is refused", await refusal({ folder: folderName.toUpperCase() }));
  check("'../outside' is refused", await refusal({ folder: "../outside" }));
  check("'/etc' is refused", await refusal({ folder: "/etc" }));
  check("'processed' (reserved) is refused", await refusal({ folder: "processed" }));

  const contract = await pdf("contract");
  const drop = (name: string, content: Buffer | string, ageSeconds = 30) => {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    const t = new Date(Date.now() - ageSeconds * 1000);
    fs.utimesSync(full, t, t);
  };
  drop("contract.pdf", contract);
  drop("contract-rescan.pdf", contract); // the same bytes under another name
  drop("minutes.txt", `${MARK} minutes of the meeting\n`);
  drop("setup.exe", "MZ-not-a-document");
  drop("broken.pdf", `%PDF-1.4 ${MARK} this is not really a pdf`);
  drop("empty.pdf", "");
  drop("scan.pdf.tmp", "partial");
  drop("fresh.pdf", await pdf("fresh"), 0); // still being written
  drop("subfolder/inner.pdf", await pdf("inner"));

  const r1 = await runIntake(TENANT);
  check("one pass looked at the source", r1.sources >= 1);

  const items = await listItems(admin, folderSource.id, { limit: 100 });
  const byName = (n: string) => items.data.find((i) => i.name === n);
  // Two files hold the same bytes; whichever the pass reaches first is filed, the other is a duplicate of it (the ledger knows a file by its content).
  const firstCopy = byName("contract.pdf")?.status === "FILED" ? "contract.pdf" : "contract-rescan.pdf";
  const secondCopy = firstCopy === "contract.pdf" ? "contract-rescan.pdf" : "contract.pdf";
  check("one of the two identical files is filed", byName(firstCopy)?.status === "FILED", `${firstCopy}: ${byName(firstCopy)?.status} ${byName(firstCopy)?.reason}`);
  check("minutes.txt filed", byName("minutes.txt")?.status === "FILED", String(byName("minutes.txt")?.status) + " " + String(byName("minutes.txt")?.reason));
  check("the other copy is not filed again: it has no ledger row of its own (same content) and went to duplicates/", !byName(secondCopy) && fs.existsSync(path.join(dir, "duplicates", secondCopy)));
  check("setup.exe rejected with a reason", byName("setup.exe")?.status === "REJECTED" && !!byName("setup.exe")?.reason, String(byName("setup.exe")?.reason));
  check("empty.pdf rejected", byName("empty.pdf")?.status === "REJECTED");
  const broken = byName("broken.pdf");
  check("a damaged PDF is rejected (never filed)", broken?.status === "REJECTED", `${broken?.status} ${broken?.reason}`);
  check("a .tmp file, a file still being written and a sub-folder were not touched", !byName("scan.pdf.tmp") && !byName("fresh.pdf") && !byName("inner.pdf"));

  const docs = await q<{ id: string; title: string; owner_id: string; department_id: string; source: string; security_classification: string; document_type_id: string }>(
    "SELECT id, title, owner_id, department_id, source, security_classification, document_type_id FROM documents WHERE tenant_id = :t AND title LIKE :m AND created_at >= :since ORDER BY title",
    { t: TENANT, m: "%contract%", since: startedAt },
  );
  const contractDocs = docs.filter((d) => d.owner_id === staff.id && d.source === "SCANNER");
  check("exactly one document exists for the contract content", contractDocs.length === 1, `found ${contractDocs.length}`);
  if (contractDocs[0]) {
    const d = contractDocs[0];
    check("it is filed as the source's owner, in its department and type, with its classification and source SCANNER",
      d.owner_id === staff.id && d.department_id === dept.id && d.document_type_id === type.id && d.security_classification === "CONFIDENTIAL" && d.source === "SCANNER");
  }

  const day = businessDate();
  check("originals moved: the filed copy to processed/<date>", fs.existsSync(path.join(dir, "processed", day, firstCopy)));
  check("originals moved: the other copy to duplicates/ with its reason", fs.existsSync(path.join(dir, "duplicates", `${secondCopy}.reason.txt`)));
  check("originals moved: setup.exe to rejected/ with a .reason.txt", fs.existsSync(path.join(dir, "rejected", "setup.exe")) && fs.existsSync(path.join(dir, "rejected", "setup.exe.reason.txt")));
  check("the unfinished file and the sub-folder stayed where they were", fs.existsSync(path.join(dir, "fresh.pdf")) && fs.existsSync(path.join(dir, "subfolder", "inner.pdf")) && fs.existsSync(path.join(dir, "scan.pdf.tmp")));

  const audit = await q<{ event_type: string }>("SELECT event_type FROM audit_logs WHERE tenant_id = :t AND event_type IN ('INTAKE_SOURCE_CREATED', 'INTAKE_ITEM_FILED', 'INTAKE_ITEM_REJECTED') AND timestamp > NOW() - INTERVAL '10 minutes'", { t: TENANT });
  check("source creation, filing and rejection were audited", ["INTAKE_SOURCE_CREATED", "INTAKE_ITEM_FILED", "INTAKE_ITEM_REJECTED"].every((e) => audit.some((a) => a.event_type === e)));
  const notices = await q<{ type: string; user_id: string }>("SELECT type, user_id FROM notifications WHERE tenant_id = :t AND type IN ('INTAKE_FILED', 'INTAKE_FAILED') AND created_at > NOW() - INTERVAL '10 minutes'", { t: TENANT });
  check("the owner and the person who set it up were told what was filed", [staff.id, head.id].every((id) => notices.some((n) => n.type === "INTAKE_FILED" && n.user_id === id)));
  check("they were told what was rejected, and why", notices.some((n) => n.type === "INTAKE_FAILED" && n.user_id === staff.id));

  const countDocs = async () => Number((await q<{ n: string }>("SELECT COUNT(*) n FROM documents WHERE tenant_id = :t AND owner_id = :o AND source = 'SCANNER' AND created_at > NOW() - INTERVAL '30 minutes'", { t: TENANT, o: staff.id }))[0]!.n);
  const before = await countDocs();
  await runIntake(TENANT);
  check("a second pass changes nothing (idempotent)", (await countDocs()) === before);

  // The same finished file dropped again, while a leftover of the first is still there.
  drop("contract.pdf", contract);
  await runIntake(TENANT);
  check("the same file dropped again is not filed again", (await countDocs()) === before);

  // Exactly once under concurrency: two workers poll one new file at the same moment.
  const racing = await pdf("racing");
  drop("racing.pdf", racing);
  await Promise.all([pollNow(admin, folderSource.id), pollNow(admin, folderSource.id), pollNow(admin, folderSource.id)]);
  const racingDocs = await q<{ id: string }>("SELECT id FROM documents WHERE tenant_id = :t AND title LIKE 'racing%' AND owner_id = :o AND created_at >= :since", { t: TENANT, o: staff.id, since: startedAt });
  check("three simultaneous polls of one new file made exactly one document", racingDocs.length === 1, `found ${racingDocs.length}`);

  // A rejected item can be made ready to try again; a filed one cannot.
  const after = await listItems(admin, folderSource.id, { limit: 100 });
  const rejected = after.data.find((i) => i.status === "REJECTED");
  const filed = after.data.find((i) => i.status === "FILED");
  let filedRefused = false;
  try {
    if (filed) await forgetItem(admin, folderSource.id, filed.id);
  } catch (err) {
    filedRefused = (err as { statusCode?: number }).statusCode === 409;
  }
  check("a filed item cannot be forgotten (409)", filedRefused);
  if (rejected) {
    await forgetItem(admin, folderSource.id, rejected.id);
    check("a rejected item can be made ready to try again", !(await listItems(admin, folderSource.id, { limit: 100 })).data.some((i) => i.id === rejected.id));
  }

  const test = await testSource(admin, folderSource.id);
  check("'Test' reports the folder and the filing target healthy", test.ok && test.checks.length === 2, JSON.stringify(test.checks));

  console.log("\n== Mailbox (real IMAP server) ==");
  if (!(await portOpen(IMAPS_PORT)) || !(await portOpen(SMTP_PORT))) {
    console.log(`  SKIPPED  no mail server on 127.0.0.1:${IMAPS_PORT}/${SMTP_PORT} (start GreenMail as described at the top of this file)`);
  } else {
    process.env.INTAKE_MAILBOX_VERIFY = "s3cretpw";
    process.env.INTAKE_MAILBOX_VERIFY_BAD = "wrong-password";
    const mailCfg = { host: "127.0.0.1", port: IMAPS_PORT, secure: true, allowSelfSignedCertificate: true, user: "intake", mailbox: "INBOX" };

    // Empty the mailbox first so a re-run starts clean.
    const imap = new ImapFlow({ host: "127.0.0.1", port: IMAPS_PORT, secure: true, auth: { user: "intake", pass: "s3cretpw" }, tls: { rejectUnauthorized: false }, logger: false });
    await imap.connect();
    const lock = await imap.getMailboxLock("INBOX");
    try {
      await imap.messageDelete("1:*").catch(() => undefined);
    } finally {
      lock.release();
    }

    const mailSource = await createSource(admin, {
      name: `${MARK} mailbox`, kind: "MAILBOX", departmentId: dept.id, documentTypeId: type.id, ownerUserId: staff.id,
      config: { ...mailCfg, passwordEnv: "INTAKE_MAILBOX_VERIFY" },
    });
    madeSources.push(mailSource.id);
    check("a mailbox source is saved; its password variable is recorded by NAME only", JSON.stringify(mailSource.config).includes("INTAKE_MAILBOX_VERIFY") && !JSON.stringify(mailSource.config).includes("s3cretpw") && mailSource.passwordConfigured === true);

    let hostRefused = false;
    try {
      await createSource(admin, { name: `${MARK} evil`, kind: "MAILBOX", departmentId: dept.id, documentTypeId: type.id, config: { ...mailCfg, host: "mail.evil.test", user: "x", passwordEnv: "INTAKE_MAILBOX_VERIFY" } });
    } catch (err) {
      hostRefused = (err as { code?: string }).code === "ERR-INTAKE-HOST-NOT-ALLOWED";
    }
    check("a host that is not on the server's allow-list is refused", hostRefused);
    let envRefused = false;
    try {
      await createSource(admin, { name: `${MARK} env`, kind: "MAILBOX", departmentId: dept.id, documentTypeId: type.id, config: { ...mailCfg, user: "y", passwordEnv: "DATABASE_URL" } });
    } catch {
      envRefused = true;
    }
    check("a password variable outside INTAKE_MAILBOX_ (DATABASE_URL) is refused", envRefused);

    const transport = nodemailer.createTransport({ host: "127.0.0.1", port: SMTP_PORT, secure: false, tls: { rejectUnauthorized: false } });
    const send = (m: nodemailer.SendMailOptions) => transport.sendMail({ from: "Acme Supplies <billing@acme.test>", to: "intake@example.test", ...m });
    const invoice = await pdf("invoice 2231");
    await send({
      subject: `${MARK} Invoice 2231`, text: "Invoice attached", html: '<p>Hi</p><img src="cid:logo@acme">',
      attachments: [
        { filename: `${MARK}-INV-2231.pdf`, content: invoice },
        { filename: "logo.png", content: Buffer.from("89504e470d0a1a0a", "hex"), cid: "logo@acme", contentDisposition: "inline" },
      ],
    });
    await send({ subject: `${MARK} Letter in the body`, text: "Dear all, the meeting moves to Thursday." });
    await send({ subject: `${MARK} Only a zip`, text: "see zip", attachments: [{ filename: "bundle.zip", content: Buffer.from("PK\u0003\u0004zip") }] });
    await send({ subject: `${MARK} Broken pdf`, text: "bad", attachments: [{ filename: `${MARK}-broken.pdf`, content: Buffer.from("%PDF-1.4 definitely not a pdf") }] });
    await new Promise((r) => setTimeout(r, 1500));

    const t = await testSource(admin, mailSource.id);
    check("'Test' signs in over TLS and counts the 4 unread messages", t.ok && t.checks.some((c) => /4 unread/.test(c.detail)), JSON.stringify(t.checks));

    const docsBefore = Number((await q<{ n: string }>("SELECT COUNT(*) n FROM documents WHERE tenant_id = :t AND owner_id = :o AND source = 'EMAIL'", { t: TENANT, o: staff.id }))[0]!.n);
    const result = await pollNow(admin, mailSource.id);
    check("the poll filed the invoice attachment, the body-only letter and the zip-only message (as .eml), and rejected the damaged PDF",
      result.filed === 3 && result.rejected === 1 && result.stopped === null, JSON.stringify(result));
    const docsAfter = Number((await q<{ n: string }>("SELECT COUNT(*) n FROM documents WHERE tenant_id = :t AND owner_id = :o AND source = 'EMAIL'", { t: TENANT, o: staff.id }))[0]!.n);
    check("three documents were made, source EMAIL, as the owner", docsAfter - docsBefore === 3);
    const mailItems = await listItems(admin, mailSource.id, { limit: 50 });
    const inv = mailItems.data.find((i) => i.name === `${MARK}-INV-2231.pdf`);
    check("the invoice is linked to its document, and the inline logo was not filed", inv?.status === "FILED" && !!inv.documentId && !mailItems.data.some((i) => i.name === "logo.png"));
    check("the damaged PDF attachment is rejected with a reason", mailItems.data.some((i) => i.name === `${MARK}-broken.pdf` && i.status === "REJECTED" && !!i.reason));

    await imap.mailboxClose().catch(() => undefined);
    const lock2 = await imap.getMailboxLock("INBOX");
    let unseen = -1;
    try {
      unseen = ((await imap.search({ seen: false })) || []).length;
    } finally {
      lock2.release();
    }
    check("every handled message was marked read on the server", unseen === 0, `${unseen} unread`);

    // A message delivered again (marked unread once more) must not be filed twice: the Message-ID is its identity.
    const lock3 = await imap.getMailboxLock("INBOX");
    try {
      await imap.messageFlagsRemove("1:*", ["\\Seen"]);
    } finally {
      lock3.release();
    }
    const again = await pollNow(admin, mailSource.id);
    const docsAfterAgain = Number((await q<{ n: string }>("SELECT COUNT(*) n FROM documents WHERE tenant_id = :t AND owner_id = :o AND source = 'EMAIL'", { t: TENANT, o: staff.id }))[0]!.n);
    check("messages marked unread again are not filed a second time", docsAfterAgain === docsAfter && again.filed === 0, JSON.stringify(again));

    // A second source on the same mailbox is refused.
    const badSource = await createSource(admin, { name: `${MARK} second`, kind: "MAILBOX", departmentId: dept.id, documentTypeId: type.id, ownerUserId: staff.id, config: { ...mailCfg, passwordEnv: "INTAKE_MAILBOX_VERIFY_BAD" } }).catch((e: { code?: string }) => e.code ?? "refused");
    check("a second source on the same mailbox is refused", badSource === "ERR-INTAKE-ALREADY-WATCHED", String(badSource));

    // A mail server that cannot be trusted stops the source with a clear reason and tells the people responsible, once. (GreenMail started with
    // -Dgreenmail.users refuses a wrong password, proven below against the real IMAP login; a certificate the server's own list does not
    // trust is a refusal it gives too, and so is a port nobody listens on.)
    const wrong = mailSource;
    await updateSource(admin, wrong.id, { config: { ...mailCfg, allowSelfSignedCertificate: false, passwordEnv: "INTAKE_MAILBOX_VERIFY" } });
    const bad = await pollNow(admin, wrong.id);
    check("a certificate that cannot be verified is reported in words, files nothing", bad.stopped?.includes("certificate") === true && bad.filed === 0, String(bad.stopped));
    const view = (await listSources(admin)).find((s) => s.id === wrong.id);
    check("the source shows the problem as its status", !!view?.lastError && !!view?.lastPolledAt);
    const stuckNotices1 = await q<{ id: string }>("SELECT id FROM notifications WHERE tenant_id = :t AND type = 'INTAKE_FAILED' AND body LIKE :b", { t: TENANT, b: `%${MARK} mailbox%` });
    await pollNow(admin, wrong.id);
    const stuckNotices2 = await q<{ id: string }>("SELECT id FROM notifications WHERE tenant_id = :t AND type = 'INTAKE_FAILED' AND body LIKE :b", { t: TENANT, b: `%${MARK} mailbox%` });
    check("the same problem is not announced again on every poll", stuckNotices1.length > 0 && stuckNotices2.length === stuckNotices1.length, `${stuckNotices1.length} then ${stuckNotices2.length}`);
    await updateSource(admin, wrong.id, { config: { ...mailCfg, port: 13999, allowSelfSignedCertificate: true, passwordEnv: "INTAKE_MAILBOX_VERIFY" } });
    const refused = await pollNow(admin, wrong.id);
    check("a port nobody listens on is reported as that", refused.stopped?.includes("Nothing is listening") === true, String(refused.stopped));
    const stuckNotices3 = await q<{ id: string }>("SELECT id FROM notifications WHERE tenant_id = :t AND type = 'INTAKE_FAILED' AND body LIKE :b", { t: TENANT, b: `%${MARK} mailbox%` });
    check("a different problem is announced to both people (the cause changed)", stuckNotices3.length === stuckNotices2.length + 2, `${stuckNotices2.length} then ${stuckNotices3.length}`);
    // A wrong password: the server answers the login with a refusal, and the source says so in words and files nothing.
    await updateSource(admin, wrong.id, { config: { ...mailCfg, passwordEnv: "INTAKE_MAILBOX_VERIFY_BAD" } });
    const badPassword = await pollNow(admin, wrong.id);
    check("a wrong mailbox password is refused by the real server and reported as that, filing nothing", badPassword.stopped?.includes("refused the user name or password for intake") === true && badPassword.filed === 0, String(badPassword.stopped));
    const wrongPwView = (await listSources(admin)).find((s) => s.id === wrong.id);
    check("the wrong password shows as the source's status", /user name or password/.test(wrongPwView?.lastError ?? ""));
    const stuckNotices4 = await q<{ id: string }>("SELECT id FROM notifications WHERE tenant_id = :t AND type = 'INTAKE_FAILED' AND body LIKE :b", { t: TENANT, b: `%${MARK} mailbox%` });
    await pollNow(admin, wrong.id);
    const stuckNotices5 = await q<{ id: string }>("SELECT id FROM notifications WHERE tenant_id = :t AND type = 'INTAKE_FAILED' AND body LIKE :b", { t: TENANT, b: `%${MARK} mailbox%` });
    check("the wrong password is announced to both people once, not on every poll", stuckNotices4.length === stuckNotices3.length + 2 && stuckNotices5.length === stuckNotices4.length, `${stuckNotices3.length} / ${stuckNotices4.length} / ${stuckNotices5.length}`);
    await updateSource(admin, wrong.id, { config: { ...mailCfg, passwordEnv: "INTAKE_MAILBOX_VERIFY" } });
    const healed = await pollNow(admin, wrong.id);
    check("once the cause is fixed the source works again and its error is cleared", healed.stopped === null && !(await listSources(admin)).find((s) => s.id === wrong.id)?.lastError);

    await imap.logout();
  }

  console.log("\n== Clean up ==");
  for (const id of madeSources) await deleteSource(admin, id).catch((e) => console.log("  could not remove a source:", (e as Error).message));
  check("the verifier's sources were removed", !(await listSources(admin)).some((s) => s.name.startsWith(MARK)));
  try {
    await withWorkerTenantContext(TENANT, async () => {
      await sequelize.query("DELETE FROM notifications WHERE tenant_id = :t AND type IN ('INTAKE_FILED', 'INTAKE_FAILED') AND (body LIKE :m OR created_at > NOW() - INTERVAL '30 minutes')", { replacements: { t: TENANT, m: `%${MARK}%` } });
    });
  } catch (e) {
    console.log("  could not remove notifications:", (e as Error).message);
  }
  fs.rmSync(root, { recursive: true, force: true });
  console.log(`  (documents the verifier filed stay in ${TENANT}, titled with ${MARK}; they are QA data)`);

  await sequelize.close();
  console.log(failures === 0 ? "\nINTAKE VERIFIED" : `\nINTAKE FAILED: ${failures} check(s)`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
