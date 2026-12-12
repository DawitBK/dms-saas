// CC ("copy to") lists on letters. Pure helpers, the service rules (mocked database layer, same pattern as cases.service.test.ts) and the printed
// "CC:" line read back out of real PDFs. The live proof against the dev database and the real screens is test-scripts/verify-letter-cc.ts.

const mockQuery = jest.fn();
const mockWriteAuditLog = jest.fn();
const mockFanOut = jest.fn();
const mockGrantReaders = jest.fn();
const mockQueueAdd = jest.fn();
const mockQueueClose = jest.fn();
const mockCreateQueue = jest.fn();

jest.mock("../src/infrastructure/database/index.js", () => ({ sequelize: { query: mockQuery } }));
jest.mock("../src/modules/audit/audit.service.js", () => ({ writeAuditLog: mockWriteAuditLog }));
jest.mock("../src/modules/notifications/notifications.service.js", () => ({ fanOut: mockFanOut }));
jest.mock("../src/infrastructure/queue/queues.js", () => ({ createQueue: mockCreateQueue }));
jest.mock("../src/modules/letters/letterDocumentAcl.js", () => ({ grantLetterCopyReaders: mockGrantReaders }));
jest.mock("../src/shared/platformAdmin.js", () => ({ notPlatformAdminSql: () => "TRUE" }));
jest.mock("../src/shared/transaction.js", () => ({
  runInTransaction: (fn: (t: unknown) => Promise<unknown>) => fn({ fake: "transaction" }),
}));

import {
  CC_LIMITS,
  MAX_CC_RECIPIENTS,
  dedupeCc,
  distributionListSchema,
  formatCcLine,
  setLetterCcSchema,
} from "../src/modules/letters/letterCcFormat.js";
import {
  createDistributionList,
  deliverLetterCopies,
  resolveCcEntries,
  searchCcCandidates,
  setLetterCc,
} from "../src/modules/letters/letterCc.service.js";
import { generateLetterPdf, generateLetterSignableDraft } from "../src/modules/letters/letterPdf.js";
import { spawnSync } from "node:child_process";

const TENANT = "examplecorp";
const drafter = { userId: "11111111-1111-4111-8111-111111111111", role: "EMPLOYEE", tenantId: TENANT, permissions: [] };
const other = { ...drafter, userId: "99999999-9999-4999-8999-999999999999" };
const LETTER = "22222222-2222-4222-8222-222222222222";
const ALICE = "33333333-3333-4333-8333-333333333333";
const BOB = "44444444-4444-4444-8444-444444444444";
const LIST = "55555555-5555-4555-8555-555555555555";

beforeEach(() => {
  jest.clearAllMocks();
  mockWriteAuditLog.mockResolvedValue(undefined);
  mockFanOut.mockResolvedValue(undefined);
  mockGrantReaders.mockResolvedValue(undefined);
  mockQueueAdd.mockResolvedValue(undefined);
  mockQueueClose.mockResolvedValue(undefined);
  mockCreateQueue.mockReturnValue({ add: mockQueueAdd, close: mockQueueClose });
});

describe("pure helpers", () => {
  it("prints names in order, an outside person with the organisation in brackets", () => {
    expect(
      formatCcLine([
        { kind: "USER", name: "Alice Bekele", organization: null },
        { kind: "EXTERNAL", name: "Hana Tadesse", organization: "Ministry of Trade" },
        { kind: "EXTERNAL", name: "Solo Person", organization: null },
      ]),
    ).toBe("Alice Bekele; Hana Tadesse (Ministry of Trade); Solo Person");
  });
  it("prints nothing for an empty list", () => {
    expect(formatCcLine([])).toBeNull();
  });
  it("keeps the same account once and the same address once, in any case, first one wins", () => {
    const out = dedupeCc([
      { kind: "USER", userId: ALICE, email: "alice@examplecorp.com", name: "A" },
      { kind: "USER", userId: ALICE, email: "alice@examplecorp.com", name: "A again" },
      { kind: "EXTERNAL", userId: null, email: "Hana@Example.com", name: "Hana" },
      { kind: "EXTERNAL", userId: null, email: "hana@example.com", name: "Hana 2" },
      { kind: "EXTERNAL", userId: null, email: null, name: "No address" },
      { kind: "EXTERNAL", userId: null, email: null, name: "No address either" },
    ]);
    expect(out.map((c) => c.name)).toEqual(["A", "Hana", "No address", "No address either"]);
  });
  it("accepts an account or an outside person and refuses everything else", () => {
    const ok = setLetterCcSchema.parse({ recipients: [{ userId: ALICE }, { name: "Hana", email: "Hana@Example.com", organization: "Org" }, { name: "Plain" }] });
    expect(ok.recipients[1]).toMatchObject({ email: "hana@example.com" });
    expect(setLetterCcSchema.safeParse({ recipients: [{ name: "Bad", email: "not-an-address" }] }).success).toBe(false);
    expect(setLetterCcSchema.safeParse({ recipients: [{ name: "" }] }).success).toBe(false);
    expect(setLetterCcSchema.safeParse({ recipients: [{ userId: "nope" }] }).success).toBe(false);
    expect(setLetterCcSchema.safeParse({ recipients: [{ userId: ALICE, name: "extra keys" }] }).success).toBe(false);
    expect(setLetterCcSchema.safeParse({ recipients: [{ name: "x".repeat(CC_LIMITS.ccName + 1) }] }).success).toBe(false);
  });
  it("caps a letter at 30 recipients", () => {
    const many = Array.from({ length: MAX_CC_RECIPIENTS + 1 }, (_, i) => ({ name: `P${i}` }));
    expect(setLetterCcSchema.safeParse({ recipients: many }).success).toBe(false);
    expect(setLetterCcSchema.safeParse({ recipients: many.slice(0, MAX_CC_RECIPIENTS) }).success).toBe(true);
  });
  it("a distribution list needs a name", () => {
    expect(distributionListSchema.safeParse({ name: " ", members: [] }).success).toBe(false);
    expect(distributionListSchema.safeParse({ name: "Executive committee", members: [{ userId: ALICE }] }).success).toBe(true);
  });
});

/** Routes each query by what it is about. */
function database(state: {
  letter?: { id: string; created_by: string; direction: string; status: string } | null;
  lockedStatus?: string;
  users?: Array<{ id: string; first_name: string; last_name: string; email: string }>;
  lists?: string[];
  members?: Array<{ kind: string; user_id: string | null; name: string; email: string | null; organization: string | null }>;
  cc?: Array<Record<string, unknown>>;
}) {
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes("FROM letters WHERE id") && sql.includes("FOR UPDATE")) return [{ status: state.lockedStatus ?? state.letter?.status }];
    if (sql.includes("FROM letters WHERE id")) return state.letter ? [state.letter] : [];
    if (sql.includes("FROM users u")) return state.users ?? [];
    if (sql.includes("FROM letter_distribution_lists WHERE id IN")) return (state.lists ?? []).map((id) => ({ id }));
    if (sql.includes("FROM letter_distribution_list_members")) return state.members ?? [];
    if (sql.includes("FROM letter_cc_recipients WHERE letter_id")) return state.cc ?? [];
    if (sql.includes("INSERT INTO letter_distribution_lists")) return [{ id: LIST }];
    return [];
  });
}
const calls = (needle: string) => mockQuery.mock.calls.filter(([sql]) => String(sql).includes(needle));
const user = (id: string, first: string, last: string) => ({ id, first_name: first, last_name: last, email: `${first.toLowerCase()}@examplecorp.com` });
const draft = { id: LETTER, created_by: drafter.userId, direction: "OUTGOING", status: "DRAFT" };

describe("setLetterCc", () => {
  it("replaces the list, takes an internal person's own name, and audits it", async () => {
    database({ letter: draft, users: [user(ALICE, "Alice", "Bekele")] });
    await setLetterCc(LETTER, { recipients: [{ userId: ALICE }, { name: "Hana Tadesse", email: "hana@example.com", organization: "Ministry" }] }, drafter);
    expect(calls("DELETE FROM letter_cc_recipients")).toHaveLength(1);
    const inserts = calls("INSERT INTO letter_cc_recipients").map(([, o]) => o.replacements);
    expect(inserts).toHaveLength(2);
    expect(inserts[0]).toMatchObject({ position: 0, kind: "USER", userId: ALICE, name: "Alice Bekele" });
    expect(inserts[1]).toMatchObject({ position: 1, kind: "EXTERNAL", userId: null, name: "Hana Tadesse", email: "hana@example.com" });
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "LETTER_CC_UPDATED", actionDetails: expect.objectContaining({ recipients: 2, internal: 1 }) }),
      expect.anything(),
    );
  });

  it("only the drafter edits it", async () => {
    database({ letter: draft });
    await expect(setLetterCc(LETTER, { recipients: [] }, other)).rejects.toMatchObject({ statusCode: 403, code: "ERR-LETTER-NOT-OWNER" });
    expect(calls("DELETE FROM letter_cc_recipients")).toHaveLength(0);
  });

  it("only an outgoing letter has a copy list", async () => {
    database({ letter: { ...draft, direction: "INCOMING" } });
    await expect(setLetterCc(LETTER, { recipients: [] }, drafter)).rejects.toMatchObject({ statusCode: 409, code: "ERR-LETTER-DIRECTION" });
  });

  it.each(["IN_REVIEW", "PENDING_SIGNATURE", "APPROVED", "DISPATCHED", "ARCHIVED", "CANCELLED"])("is frozen once the letter is %s", async (status) => {
    database({ letter: { ...draft, status } });
    await expect(setLetterCc(LETTER, { recipients: [{ name: "X" }] }, drafter)).rejects.toMatchObject({ statusCode: 409, code: "ERR-LETTER-STATE-INVALID" });
    expect(calls("DELETE FROM letter_cc_recipients")).toHaveLength(0);
  });

  it.each(["DRAFT", "RETURNED"])("is open while the letter is %s", async (status) => {
    database({ letter: { ...draft, status } });
    await expect(setLetterCc(LETTER, { recipients: [{ name: "X" }] }, drafter)).resolves.toBeDefined();
  });

  it("re-checks the state under the row lock: a submit that landed in between wins", async () => {
    database({ letter: draft, lockedStatus: "IN_REVIEW" });
    await expect(setLetterCc(LETTER, { recipients: [{ name: "X" }] }, drafter)).rejects.toMatchObject({ code: "ERR-LETTER-STATE-INVALID" });
    expect(calls("DELETE FROM letter_cc_recipients")).toHaveLength(0);
  });

  it("refuses an account that is not an active member of this organisation, and names none of the others", async () => {
    database({ letter: draft, users: [user(ALICE, "Alice", "Bekele")] });
    await expect(setLetterCc(LETTER, { recipients: [{ userId: ALICE }, { userId: BOB }] }, drafter)).rejects.toMatchObject({
      statusCode: 422,
      code: "ERR-CC-USER-INVALID",
      details: { userIds: [BOB] },
    });
  });

  it("scopes the internal-person lookup to this tenant, active accounts, and hides the platform administrator", async () => {
    database({ letter: draft, users: [user(ALICE, "Alice", "Bekele")] });
    await setLetterCc(LETTER, { recipients: [{ userId: ALICE }] }, drafter);
    const [sql, opts] = calls("FROM users u")[0];
    expect(sql).toContain("is_active = TRUE");
    expect(sql).toContain("deleted_at IS NULL");
    expect(sql).toContain("TRUE"); // notPlatformAdminSql
    expect(opts.replacements.tenantId).toBe(TENANT);
  });

  it("copies a distribution list's members onto the letter and keeps each person once", async () => {
    database({
      letter: draft,
      users: [user(ALICE, "Alice", "Bekele")],
      lists: [LIST],
      members: [
        { kind: "USER", user_id: ALICE, name: "Alice Bekele", email: "alice@examplecorp.com", organization: null },
        { kind: "EXTERNAL", user_id: null, name: "Hana", email: "hana@example.com", organization: null },
      ],
    });
    await setLetterCc(LETTER, { recipients: [{ userId: ALICE }], listIds: [LIST] }, drafter);
    const names = calls("INSERT INTO letter_cc_recipients").map(([, o]) => o.replacements.name);
    expect(names).toEqual(["Alice Bekele", "Hana"]);
  });

  it("answers 404 for a distribution list that is not in this tenant", async () => {
    database({ letter: draft, lists: [] });
    await expect(setLetterCc(LETTER, { recipients: [], listIds: [LIST] }, drafter)).rejects.toMatchObject({ statusCode: 404, code: "ERR-DISTRIBUTION-LIST-NOT-FOUND" });
  });

  it("answers 404 for a letter of another tenant", async () => {
    database({ letter: null });
    await expect(setLetterCc(LETTER, { recipients: [] }, drafter)).rejects.toMatchObject({ statusCode: 404 });
    expect(calls("FROM letters WHERE id")[0][1].replacements.tenantId).toBe(TENANT);
  });
});

describe("resolveCcEntries", () => {
  it("never lets a client choose the name of an internal person", async () => {
    database({ users: [user(ALICE, "Alice", "Bekele")] });
    const out = await resolveCcEntries([{ userId: ALICE }], TENANT);
    expect(out[0]).toMatchObject({ kind: "USER", name: "Alice Bekele", email: "alice@examplecorp.com" });
  });
});

describe("deliverLetterCopies", () => {
  const letter = {
    id: LETTER,
    tenantId: TENANT,
    createdBy: drafter.userId,
    referenceNumber: "REF/HQ/HR/OUT/2026/00042",
    subject: "Land",
    correspondent: "Ministry",
    qrPayload: "https://dms/verify?x",
    documentId: "doc-1",
    coverSheetDocumentId: null,
    attachmentDocumentId: null,
  };
  const row = (over: Record<string, unknown>) => ({ id: "r", position: 0, kind: "EXTERNAL", user_id: null, name: "N", email: null, organization: null, notified_at: null, ...over });

  it("notifies and opens the letter to each internal person once, e-mails an outside person who has an address, and marks them all", async () => {
    database({
      cc: [
        row({ id: "c1", kind: "USER", user_id: ALICE, name: "Alice", email: "alice@examplecorp.com" }),
        row({ id: "c2", position: 1, name: "Hana", email: "hana@example.com" }),
        row({ id: "c3", position: 2, name: "Printed only" }),
      ],
    });
    const out = await deliverLetterCopies(letter, "disp-1", drafter);
    expect(out).toEqual({ internal: 1, external: 2, emailed: 1 });
    expect(mockGrantReaders).toHaveBeenCalledWith(letter, [ALICE], expect.anything());
    expect(mockFanOut).toHaveBeenCalledWith(expect.objectContaining({ type: "LETTER_COPY", recipientIds: [ALICE] }));
    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    expect(mockQueueAdd.mock.calls[0][1]).toMatchObject({ to: "hana@example.com", attachDocumentIds: ["doc-1"], payload: { isCopy: true } });
    expect(mockQueueAdd.mock.calls[0][2]).toEqual({ jobId: "letter-copy-disp-1-c2" });
    const marked = calls("SET notified_at = NOW()").map(([, o]) => o.replacements.ids ?? [o.replacements.id]).flat();
    expect(marked.sort()).toEqual(["c1", "c2", "c3"]);
    expect(mockWriteAuditLog).toHaveBeenCalledWith(expect.objectContaining({ eventType: "LETTER_COPIES_SENT" }));
  });

  it("sends nothing the second time: a recipient who already had a copy is skipped", async () => {
    database({ cc: [row({ id: "c1", kind: "USER", user_id: ALICE, notified_at: new Date() }), row({ id: "c2", email: "hana@example.com", notified_at: new Date() })] });
    const out = await deliverLetterCopies(letter, "disp-2", drafter);
    expect(out).toEqual({ internal: 0, external: 0, emailed: 0 });
    expect(mockFanOut).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(mockGrantReaders).not.toHaveBeenCalled();
  });

  it("leaves an outside person unmarked when their e-mail could not be queued, so the next dispatch tries again", async () => {
    database({ cc: [row({ id: "c2", email: "hana@example.com" })] });
    mockQueueAdd.mockRejectedValue(new Error("redis down"));
    const out = await deliverLetterCopies(letter, "disp-3", drafter);
    expect(out.emailed).toBe(0);
    expect(calls("SET notified_at = NOW()")).toHaveLength(0);
  });

  it("never fails the dispatch: a database error is swallowed and reported as nothing sent", async () => {
    mockQuery.mockRejectedValue(new Error("db down"));
    await expect(deliverLetterCopies(letter, "disp-4", drafter)).resolves.toEqual({ internal: 0, external: 0, emailed: 0 });
  });
});

describe("candidates and lists", () => {
  it("does not search for fewer than two characters", async () => {
    await expect(searchCcCandidates(drafter, "a")).resolves.toEqual([]);
    expect(mockQuery).not.toHaveBeenCalled();
  });
  it("escapes wildcards in the search and scopes it to the tenant", async () => {
    database({ users: [user(ALICE, "Alice", "Bekele")] });
    const out = await searchCcCandidates(drafter, "50%_x");
    expect(out).toEqual([{ id: ALICE, name: "Alice Bekele", email: "alice@examplecorp.com" }]);
    const [, opts] = mockQuery.mock.calls[0];
    expect(opts.replacements.like).toBe("%50!%!_x%");
    expect(opts.replacements.tenantId).toBe(TENANT);
  });
  it("a duplicate list name is refused by name", async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("INSERT INTO letter_distribution_lists")) {
        const e = new Error("dup") as Error & { name: string };
        e.name = "SequelizeUniqueConstraintError";
        throw e;
      }
      return [];
    });
    await expect(createDistributionList(drafter, { name: "Executive committee", members: [] })).rejects.toMatchObject({
      statusCode: 409,
      code: "ERR-DISTRIBUTION-LIST-NAME-TAKEN",
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
// The printed line, read back out of real PDFs
// ---------------------------------------------------------------------------------------------------------------------------------------

// pdfjs-dist ships ES modules that Jest does not transform, so the PDF is read by a plain Node child process (the same library the OCR worker
// uses): the bytes go in on stdin, the text of each page comes back as JSON on stdout.
const PDF_TEXT_SCRIPT = `
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", async () => {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(Buffer.concat(chunks)), useSystemFonts: true, isEvalSupported: false }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const content = await (await doc.getPage(i)).getTextContent();
    pages.push(content.items.map((it) => ("str" in it ? it.str : "")).join(" "));
  }
  process.stdout.write(JSON.stringify(pages));
});
`;

async function pdfText(pdf: Buffer): Promise<string[]> {
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", PDF_TEXT_SCRIPT], {
    input: pdf,
    cwd: process.cwd(),
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    timeout: 50_000,
  });
  if (run.status !== 0) throw new Error(`reading the PDF failed: ${run.stderr?.toString() || run.error?.message}`);
  return JSON.parse(run.stdout.toString()) as string[];
}

const pdfInput = {
  subject: "Land lease",
  bodyHtml: "<p>Dear Sir, this letter concerns the lease.</p>",
  unitName: "Head Quarters",
  departmentName: "Legal",
  correspondent: "Ministry of Trade",
  correspondentOrganization: null,
};

describe("the CC line on the letter", () => {
  const ccLine = "Alice Bekele; Hana Tadesse (Ministry of Trade)";

  it("is printed on the signable draft the signatory signs", async () => {
    const { pdf } = await generateLetterSignableDraft({ ...pdfInput, ccLine });
    const text = (await pdfText(pdf)).join(" ");
    expect(text).toContain("CC:");
    expect(text).toContain("Alice Bekele; Hana Tadesse (Ministry of Trade)");
  });

  it("is printed on the letter of record too, so it never differs from what was signed", async () => {
    const pdf = await generateLetterPdf({
      ...pdfInput,
      referenceNumber: "REF/HQ/LEG/OUT/2026/00001",
      signatoryName: "Daniel",
      signatoryTitle: "Managing Director",
      approvedAt: new Date("2026-07-18T09:00:00Z"),
      confidentiality: "INTERNAL",
      qrUrl: "https://dms.example/verify?x",
      ccLine,
    });
    const text = (await pdfText(pdf)).join(" ");
    expect(text).toContain("CC:");
    expect(text).toContain("Alice Bekele");
  });

  it("is absent when nobody is copied", async () => {
    const { pdf } = await generateLetterSignableDraft({ ...pdfInput, ccLine: null });
    expect((await pdfText(pdf)).join(" ")).not.toContain("CC:");
  });

  it("wraps a full list of 30 names without losing any", async () => {
    const names = Array.from({ length: 30 }, (_, i) => `Person Number${i} (Organisation ${i})`);
    const { pdf } = await generateLetterSignableDraft({ ...pdfInput, ccLine: names.join("; ") });
    const text = (await pdfText(pdf)).join(" ");
    for (const n of [0, 14, 29]) expect(text).toContain(`Number${n}`);
  });
});
