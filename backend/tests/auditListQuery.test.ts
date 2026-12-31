import { parseAuditListQuery } from "../src/modules/audit/auditListQuery.js";
import { AppError } from "../src/core/AppError.js";

describe("parseAuditListQuery", () => {
  it("keeps defaults when no parameters are provided", () => {
    expect(parseAuditListQuery({})).toEqual({
      skip: 0,
      take: 100,
      eventType: undefined,
      documentId: undefined,
      q: undefined,
    });
  });

  it("preserves a valid documentId filter so document pages do not receive company-wide logs", () => {
    const id = "11111111-2222-4333-8444-555555555555";
    expect(parseAuditListQuery({ documentId: ` ${id} ` }).documentId).toBe(id);
  });

  it("rejects malformed documentId strings with 400", () => {
    expect(() => parseAuditListQuery({ documentId: "not-a-uuid" })).toThrow(AppError);
    try {
      parseAuditListQuery({ documentId: "not-a-uuid" });
    } catch (e) {
      expect((e as AppError).statusCode).toBe(400);
    }
  });
});
