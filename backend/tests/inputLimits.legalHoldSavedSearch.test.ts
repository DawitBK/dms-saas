/**
 * Three gaps found by typing over-long and wrong-shaped values into the live dev API (chaos-engine/dms-limits-probe.mjs):
 *
 *  1. Legal hold had no upper bound on any free-text field, so a 300-character custodian name or a 2100-character description reached the database
 *     (columns 255 / 2000) and came back as a vague "value too long" naming no field. The checks now name the field and run before any write.
 *  2. POST /search/saved: a non-string `query` was a 500 (the model's "query cannot be an array or an object") and a missing name was a bare `throw new Error`,
 *     also a 500; nothing checked a length. It now has a real validator (400 naming the field).
 *  3. Centrally: a Sequelize model-validation failure is the caller's bad input, like a ZodError: 400 ERR-VALIDATION with the field, never a 500 and an alert.
 */
import express from "express";
import request from "supertest";

const mockLegalHold = { create: jest.fn(), findOne: jest.fn() };
jest.mock("../src/infrastructure/database/index.js", () => ({
  Document: { findAll: jest.fn(), findByPk: jest.fn(), update: jest.fn() },
  DocumentLegalHold: { findAll: jest.fn(), count: jest.fn(), create: jest.fn() },
  LegalHold: mockLegalHold,
  OutboxEvent: { create: jest.fn() },
  User: {},
}));
jest.mock("../src/infrastructure/database/sequelize.js", () => ({ sequelize: { query: jest.fn() } }));
jest.mock("../src/modules/audit/audit.service.js", () => ({ writeAuditLog: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../src/modules/retention/retentionEngine.js", () => ({ applyRetention: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../src/shared/transaction.js", () => ({ runInTransaction: jest.fn((fn: (t: unknown) => unknown) => fn({})) }));
jest.mock("../src/infrastructure/alerting/adminAlerts.js", () => ({ recordSystemError: jest.fn() }));

const mockSaveSearch = jest.fn();
jest.mock("../src/modules/search/search.service.js", () => ({
  searchDocuments: jest.fn(),
  saveSearch: (...a: unknown[]) => mockSaveSearch(...a),
  getSavedSearches: jest.fn(),
  deleteSavedSearch: jest.fn(),
}));
jest.mock("../src/shared/auth.js", () => ({ requirePermission: () => (_q: unknown, _s: unknown, n: () => void) => n(), authenticate: (_q: unknown, _s: unknown, n: () => void) => n() }));

import { createLegalHold, releaseLegalHold, LEGAL_HOLD_LIMITS } from "../src/modules/legal-hold/legal-hold.service.js";
import { searchRoutes } from "../src/modules/search/search.routes.js";
import { errorHandler } from "../src/shared/middleware.js";

const user = { userId: "u1", role: "ADMIN", tenantId: "t1" } as never;
const base = { caseReference: "CASE-001", description: "d".repeat(30), custodianName: "Custodian", legalBasis: "b".repeat(30) };
const refused = async (fn: () => Promise<unknown>) => fn().then(() => null, (e: { code?: string; message?: string }) => e);

beforeEach(() => { jest.clearAllMocks(); mockLegalHold.create.mockResolvedValue({ id: "h1", ...base }); });

describe("legal hold names the field and refuses before any write", () => {
  it.each([
    ["description", { description: "d".repeat(LEGAL_HOLD_LIMITS.description + 1) }, "Description can be at most 2000 characters"],
    ["legalBasis", { legalBasis: "b".repeat(LEGAL_HOLD_LIMITS.legalBasis + 1) }, "Legal basis can be at most 1000 characters"],
    ["custodianName", { custodianName: "c".repeat(LEGAL_HOLD_LIMITS.custodianName + 1) }, "Custodian name can be at most 255 characters"],
    ["expectedDuration", { expectedDuration: "e".repeat(LEGAL_HOLD_LIMITS.expectedDuration + 1) }, "Expected duration can be at most 255 characters"],
  ])("%s one over its column is refused with its own name", async (_k, over, message) => {
    const err = await refused(() => createLegalHold(user, { ...base, ...over }));
    expect(err?.code).toBe("ERR-LEGAL-HOLD-VALIDATION");
    expect(err?.message).toBe(message);
    expect(mockLegalHold.create).not.toHaveBeenCalled();
  });

  it("values exactly at the limit are accepted", async () => {
    await createLegalHold(user, { ...base, description: "d".repeat(2000), legalBasis: "b".repeat(1000), custodianName: "c".repeat(255), expectedDuration: "e".repeat(255) });
    expect(mockLegalHold.create).toHaveBeenCalledTimes(1);
  });

  it("release: an over-long closure reference or reason is refused with its name, before the hold is even loaded", async () => {
    const a = await refused(() => releaseLegalHold("h1", "u1", "ADMIN", "c".repeat(101), "reason", "t1"));
    expect(a?.message).toBe("Closure reference can be at most 100 characters");
    const b = await refused(() => releaseLegalHold("h1", "u1", "ADMIN", "CLOSE-1", "r".repeat(1001), "t1"));
    expect(b?.message).toBe("Reason can be at most 1000 characters");
    expect(mockLegalHold.findOne).not.toHaveBeenCalled();
  });
});

describe("POST /search/saved", () => {
  const app: any = express();
  app.use(express.json());
  app.use((req: any, _res: any, next: any) => { req.user = { userId: "u1" }; next(); });
  app.use("/search", searchRoutes);
  app.use(errorHandler);
  const post = (body: unknown) => request(app).post("/search/saved").send(body as object);

  it("a valid search is saved", async () => {
    mockSaveSearch.mockResolvedValue({ id: "s1" });
    const res = await post({ name: "Invoices", query: "invoice", filters: { status: "ACTIVE" } });
    expect(res.status).toBe(201);
    expect(mockSaveSearch).toHaveBeenCalledWith("u1", "Invoices", "invoice", JSON.stringify({ status: "ACTIVE" }));
  });

  it.each([
    ["no name (was a bare Error -> 500)", {}, "name"],
    ["an object query (was the model's error -> 500)", { name: "x", query: { a: 1 } }, "query"],
    ["a name over 255", { name: "n".repeat(256) }, "name"],
    ["a query over 1000", { name: "x", query: "q".repeat(1001) }, "query"],
    ["filters that are not an object", { name: "x", filters: "nope" }, "filters"],
  ])("%s is 400 naming the field", async (_label, body, field) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("ERR-VALIDATION");
    expect(Object.keys(res.body.error.details.fieldErrors)).toContain(field);
    expect(mockSaveSearch).not.toHaveBeenCalled();
  });

  it("filters that serialise to more than the column holds are refused", async () => {
    const res = await post({ name: "x", filters: { a: "z".repeat(2100) } });
    expect(res.status).toBe(400);
  });
});

describe("central handler: a Sequelize validation error is a 400", () => {
  it("maps the failing attribute to fieldErrors", async () => {
    const app: any = express();
    app.get("/boom", () => {
      const e: any = new Error("Validation error: query cannot be an array or an object");
      e.name = "SequelizeValidationError";
      e.errors = [{ path: "query", message: "query cannot be an array or an object" }];
      throw e;
    });
    app.use(errorHandler);
    const res = await request(app).get("/boom");
    expect(res.status).toBe(400);
    expect(res.body.error.details.fieldErrors.query).toEqual(["query cannot be an array or an object"]);
  });
});
