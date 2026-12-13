// The pure part of the case-closed retention trigger: which trigger texts mean "case closed", and which date each trigger counts from.
// (The database part, applyRetention reading the closed case, is in retentionEngine.test.ts; the service is in cases.service.test.ts.)
import { isCaseTrigger, retentionBaseDate } from "../src/modules/retention/retentionEngine.js";

const doc = {
  archivedAt: new Date("2026-02-01T00:00:00.000Z"),
  documentDate: new Date("2026-01-15T00:00:00.000Z"),
  retentionTriggerDate: null,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
};
const closedAt = new Date("2026-06-30T00:00:00.000Z");

describe("isCaseTrigger", () => {
  it.each(["CASE_CLOSED", "case_closed", "Case closed", "Matter closure", "MATTER_CLOSED", "CASE"])("%s means case closed", (t) => {
    expect(isCaseTrigger(t)).toBe(true);
  });
  it.each(["CREATION", "ARCHIVE_DATE", "DOCUMENT_DATE", "TRANSACTION_DATE", "CONTRACT_COMPLETION", "SHOWCASE", "STAKEHOLDER", "", null, undefined])(
    "%s does not",
    (t) => {
      expect(isCaseTrigger(t as string | null | undefined)).toBe(false);
    },
  );
});

describe("retentionBaseDate for the case trigger", () => {
  it("is the day the case closed", () => {
    expect(retentionBaseDate({ triggerEvent: "CASE_CLOSED" }, doc, closedAt)).toEqual(closedAt);
  });
  it("is null (clock unstarted) when there is no closed case, even though the document has other dates", () => {
    expect(retentionBaseDate({ triggerEvent: "CASE_CLOSED" }, doc, null)).toBeNull();
    expect(retentionBaseDate({ triggerEvent: "CASE_CLOSED" }, doc)).toBeNull();
  });
  it("does not change the other triggers", () => {
    expect(retentionBaseDate({ triggerEvent: "ARCHIVE_DATE" }, doc, closedAt)).toEqual(doc.archivedAt);
    expect(retentionBaseDate({ triggerEvent: "DOCUMENT_DATE" }, doc, closedAt)).toEqual(doc.documentDate);
    expect(retentionBaseDate({ triggerEvent: "CREATION" }, doc, closedAt)).toEqual(doc.createdAt);
  });
});
