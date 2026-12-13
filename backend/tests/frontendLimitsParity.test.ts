/**
 * Three-layer parity for DMS text limits: frontend/shared/lib/limits.ts (what the form inputs stop at) must equal the backend validator it names.
 *
 * The frontend had maxLength on 27 inputs while the backend enforces over a hundred string limits, so a person typing a long title, comment or letter field was told
 * nothing until the server answered. Every number in DMS_LIMITS is now tied here to the source line of the validator that enforces it; change either side alone
 * and this fails. Also pins the frontend wiring: every `DMS_LIMITS.<key>` used in a form names a real key.
 */
import fs from "node:fs";
import path from "node:path";

const modules = path.resolve(__dirname, "../src/modules");
const frontendRoot = path.resolve(__dirname, "../../frontend");
const frontendText = fs.readFileSync(path.join(frontendRoot, "shared/lib/limits.ts"), "utf8");
const frontend: Record<string, number> = {};
for (const m of frontendText.matchAll(/^\s*([A-Za-z]+):\s*(\d+),/gm)) frontend[m[1] as string] = Number(m[2]);

/** [key, backend file under src/modules, regex whose first capture group is the limit as written there] */
const RULES: Array<[string, string, RegExp]> = [
  ["documentTitle", "documents/documents.service.ts", /^\s*title: z\.string\(\)\.min\(1\)\.max\(([\d_]+)\)/m],
  ["documentChangeSummary", "documents/documents.service.ts", /changeSummary: z\.string\(\)\.max\(([\d_]+)\)/],
  ["classificationReason", "documents/documents.service.ts", /reason: z\.string\(\)\.trim\(\)\.max\(([\d_]+)\)/],
  ["bundleName", "bundles/bundles.service.ts", /name: z\.string\(\)\.trim\(\)\.min\(1, 'Bundle name is required'\)\.max\(([\d_]+)\)/],
  ["bundleDescription", "bundles/bundles.service.ts", /description: z\.string\(\)\.trim\(\)\.max\(([\d_]+)\)/],
  ["departmentName", "departments/departments.service.ts", /name: z\.string\(\)\.min\(1\)\.max\(([\d_]+)\)/],
  ["departmentDescription", "departments/departments.service.ts", /description: z\.string\(\)\.max\(([\d_]+)\)/],
  ["departmentCode", "departments/departments.service.ts", /code: z\.string\(\)\.min\(2\)\.max\(([\d_]+)\)/],
  ["documentTypeName", "document-types/documentTypes.service.ts", /name: z\.string\(\)\.min\(1\)\.max\(([\d_]+)\)/],
  ["documentTypeCode", "document-types/documentTypes.service.ts", /code: z\.string\(\)\.min\(2\)\.max\(([\d_]+)\)/],
  ["signatoryRole", "document-types/documentTypes.service.ts", /signatoryRole: z\.string\(\)\.max\(([\d_]+)\)/],
  ["userFirstName", "users/users.service.ts", /firstName: z\.string\(\)\.min\(1\)\.max\(([\d_]+)\)/],
  ["userLastName", "users/users.service.ts", /lastName: z\.string\(\)\.min\(1\)\.max\(([\d_]+)\)/],
  ["userEmail", "users/users.service.ts", /email: z\.string\(\)\.email\(\)\.max\(([\d_]+)\)/],
  ["roleDescription", "roles/roles.routes.ts", /description: z\.string\(\)\.max\(([\d_]+)\)\.optional\(\)/],
  ["tenantId", "tenants/tenants.service.ts", /id: z\.string\(\)\.min\(2\)\.max\(([\d_]+)\)/],
  ["tenantName", "tenants/tenants.service.ts", /name: z\.string\(\)\.min\(1\)\.max\(([\d_]+)\)/],
  ["orgUnitName", "org-units/orgUnits.routes.ts", /name: z\.string\(\)\.min\(1\)\.max\(([\d_]+)\)/],
  ["folderName", "folders/folders.service.ts", /name: z\.string\(\)\.min\(1\)\.max\(([\d_]+)\)/],
  ["orgUnitCode", "org-units/orgUnits.routes.ts", /code: z\.string\(\)\.min\(2\)\.max\(([\d_]+)\)/],
  ["retentionCode", "retention/retention.service.ts", /code: z\.string\(\)\.min\(2\)\.max\(([\d_]+)\)/],
  ["retentionName", "retention/retention.service.ts", /name: z\.string\(\)\.min\(1\)\.max\(([\d_]+)\)/],
  ["retentionTriggerEvent", "retention/retention.service.ts", /triggerEvent: z\.string\(\)\.min\(1\)\.max\(([\d_]+)\)/],
  ["retentionDisposalAction", "retention/retention.service.ts", /disposalAction: z\.string\(\)\.min\(1\)\.max\(([\d_]+)\)/],
  ["retentionAuthority", "retention/retention.service.ts", /authority: z\.string\(\)\.min\(1\)\.max\(([\d_]+)\)/],
  ["workflowName", "workflow/workflow.service.ts", /name: z\.string\(\)\.min\(1\)\.max\(([\d_]+)\)/],
  ["workflowVersion", "workflow/workflow.service.ts", /version: z\.string\(\)\.min\(1\)\.max\(([\d_]+)\)/],
  ["approvalChainName", "approvals/approvals.service.ts", /name: z\.string\(\)\.min\(1\)\.max\(([\d_]+)\)/],
  ["approvalComment", "approvals/approvals.service.ts", /comment: z\.string\(\)\.max\(([\d_]+)\)/],
  ["approvalReason", "approvals/approvals.service.ts", /reason: z\.string\(\)\.min\(10\)\.max\(([\d_]+)\)/],
  ["approvalFindings", "approvals/auditStage.service.ts", /findings: z\.string\(\)\.max\(([\d_]+)\)/],
  ["delegateReason", "approvals/delegation.service.ts", /reason: z\.string\(\)\.trim\(\)\.max\(([\d_]+)\)/],
  ["auditAckReason", "audit/audit.service.ts", /reason: z\.string\(\)\.trim\(\)\.min\(20, "[^"]*"\)\.max\(([\d_]+)\)/],
  ["letterComment", "letters/letters.service.ts", /comment: z\.string\(\)\.max\(([\d_]+)\)/],
  ["letterReason", "letters/letters.service.ts", /reason: z\.string\(\)\.max\(([\d_]+)\)/],
  ["letterNotes", "letters/letters.service.ts", /notes: z\.string\(\)\.max\(([\d_]+)\)/],
  ["correspondent", "letters/letters.service.ts", /\bcorrespondent: z\.string\(\)\.max\(([\d_]+)\)/],
  ["correspondentOrganization", "letters/letters.service.ts", /correspondentOrganization: z\.string\(\)\.max\(([\d_]+)\)/],
  ["correspondentLocation", "letters/letters.service.ts", /correspondentLocation: z\.string\(\)\.max\(([\d_]+)\)/],
  ["correspondentEmail", "letters/letters.service.ts", /correspondentEmail: z\.string\(\)\.email\(\)\.max\(([\d_]+)\)/],
  ["recipientName", "letters/letters.service.ts", /recipientName: z\.string\(\)\.max\(([\d_]+)\)/],
  ["recipientAddress", "letters/letters.service.ts", /recipientAddress: z\.string\(\)\.max\(([\d_]+)\)/],
  ["trackingReference", "letters/letters.service.ts", /trackingReference: z\.string\(\)\.max\(([\d_]+)\)/],
  ["signerName", "esigning/esigning.routes.ts", /name: z\.string\(\)\.trim\(\)\.min\(1\)\.max\(([\d_]+)\)/],
  ["signerEmail", "esigning/esigning.routes.ts", /email: z\.string\(\)\.trim\(\)\.email\(\)\.max\(([\d_]+)\)/],
  ["signingReason", "esigning/esigning.routes.ts", /reason: z\.string\(\)\.trim\(\)\.max\(([\d_]+)\)/],
  ["commentBody", "comments/comments.service.ts", /MAX_BODY = ([\d_]+)/],
  ["savedSearchName", "search/search.routes.ts", /name: z\.string\(\)\.trim\(\)\.min\(1, "A saved search needs a name"\)\.max\(([\d_]+)\)/],
  ["legalHoldCaseReference", "legal-hold/legal-hold.service.ts", /\{3,(\d+)\}/],
  ["legalHoldDescription", "legal-hold/legal-hold.service.ts", /description: (\d+),/],
  ["legalHoldBasis", "legal-hold/legal-hold.service.ts", /legalBasis: (\d+),/],
  ["legalHoldCustodian", "legal-hold/legal-hold.service.ts", /custodianName: (\d+),/],
  ["legalHoldExpectedDuration", "legal-hold/legal-hold.service.ts", /expectedDuration: (\d+),/],
  ["legalHoldClosureRef", "legal-hold/legal-hold.service.ts", /releaseClosureRef: (\d+),/],
  ["legalHoldReleaseReason", "legal-hold/legal-hold.service.ts", /releaseReason: (\d+),/],
  ["caseReference", "cases/cases.service.ts", /reference: (\d+),/],
  ["caseTitle", "cases/cases.service.ts", /^\s*title: (\d+),/m],
  ["caseDescription", "cases/cases.service.ts", /description: (\d+),/],
  ["caseClosureNote", "cases/cases.service.ts", /closureNote: (\d+),/],
  ["ccName", "letters/letterCcFormat.ts", /ccName: (\d+),/],
  ["ccEmail", "letters/letterCcFormat.ts", /ccEmail: (\d+),/],
  ["ccOrganization", "letters/letterCcFormat.ts", /ccOrganization: (\d+),/],
  ["absenceReason", "absences/absences.service.ts", /ABSENCE_LIMITS = \{ reason: (\d+) \}/],
  ["distributionListName", "letters/letterCcFormat.ts", /listName: (\d+),/],
  ["distributionListDescription", "letters/letterCcFormat.ts", /listDescription: (\d+),/],
  ["intakeSourceName", "intake/intakeConfig.ts", /sourceName: (\d+),/],
  ["intakeFolderName", "intake/intakeConfig.ts", /folderName: (\d+),/],
  ["intakeHost", "intake/intakeConfig.ts", /^\s*host: (\d+),/m],
  ["intakeMailUser", "intake/intakeConfig.ts", /mailUser: (\d+),/],
  ["intakePasswordEnv", "intake/intakeConfig.ts", /passwordEnv: (\d+),/],
  ["intakeOauthTokenUrl", "intake/intakeConfig.ts", /oauthTokenUrl: (\d+),/],
  ["intakeOauthScope", "intake/intakeConfig.ts", /oauthScope: (\d+),/],
  ["intakeMailFolder", "intake/intakeConfig.ts", /mailFolder: (\d+),/],
];

describe("frontend/shared/lib/limits.ts equals the backend validators", () => {
  it("covers every key it declares, and nothing else", () => {
    expect(RULES.map(([k]) => k).sort()).toEqual(Object.keys(frontend).sort());
  });

  it.each(RULES)("%s", (key, file, pattern) => {
    const text = fs.readFileSync(path.join(modules, file), "utf8");
    const m = pattern.exec(text);
    expect(m).not.toBeNull(); // the validator moved or was reworded: update the pattern, then confirm the number
    expect(Number(String(m?.[1]).replace(/_/g, ""))).toBe(frontend[key]);
  });
});

describe("the forms read it", () => {
  it("every DMS_LIMITS.<key> used in the frontend names a key that exists, and the forms really use it", () => {
    const bad: string[] = [];
    let used = 0;
    const walk = (dir: string): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", ".next", ".next-mirror"].includes(e.name)) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name)) {
          for (const m of fs.readFileSync(p, "utf8").matchAll(/DMS_LIMITS\.([A-Za-z]+)/g)) {
            used++;
            if (!((m[1] as string) in frontend)) bad.push(`${path.relative(frontendRoot, p)}: ${m[1]}`);
          }
        }
      }
    };
    walk(frontendRoot);
    expect(bad).toEqual([]);
    expect(used).toBeGreaterThan(40);
  });
});
