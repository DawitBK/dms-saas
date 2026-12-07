/**
 * Every authenticated JSON reply is a place the platform administrator could show up: a document's owner, a comment's author, a bundle's creator, a version's
 * uploader. Only letters masked for themselves. maskHiddenUsersInResponses (mounted once on the authenticated v1 router) blanks its id in whatever any module
 * returns, for everyone but the platform administrator. Real express app, real middleware, the platform-admin lookup answered from a fixture.
 */
const mockQuery = jest.fn();
jest.mock("../src/infrastructure/database/sequelize.js", () => ({ sequelize: { query: (...a: unknown[]) => mockQuery(...a) } }));

import express from "express";
import request from "supertest";
import { invalidatePlatformAdminCache, maskHiddenUsersIn, maskHiddenUsersInResponses } from "../src/shared/platformAdmin.js";

const PA = "00000000-0000-4000-8000-0000000000fa";
const MANAGER = "00000000-0000-4000-8000-0000000000a1";

const payload = () => ({
  data: [
    { id: "d1", title: "Budget", ownerId: PA, createdBy: MANAGER, owner: { id: PA, firstName: "Real", lastName: "Name", email: "pa@example.test" }, comments: [{ authorId: PA, text: "hi" }] },
    { id: "d2", title: "Plan", ownerId: MANAGER, owner: { id: MANAGER, firstName: "Mina", lastName: "Manager", email: "m@example.test" }, comments: [] },
  ],
});

function appFor(viewer: string | null) {
  const app = express();
  app.use((req, _res, next) => {
    if (viewer) (req as unknown as { user: unknown }).user = { userId: viewer, tenantId: "t1", role: "X", roles: ["X"], permissions: [] };
    next();
  });
  app.use(maskHiddenUsersInResponses());
  app.get("/docs", (_req, res) => res.json(payload()));
  app.get("/boom", (_req, res) => res.status(404).json({ error: { code: "ERR-DOCUMENT-NOT-FOUND", message: "Document not found", details: { userId: PA } } }));
  return app;
}

beforeEach(() => {
  mockQuery.mockReset();
  invalidatePlatformAdminCache();
});

describe("the reply mask", () => {
  it("blanks the platform administrator's id and replaces its record, wherever it is, for an ordinary viewer", async () => {
    mockQuery.mockResolvedValue([{ user_id: PA }]);
    const res = await request(appFor(MANAGER)).get("/docs");
    expect(res.status).toBe(200);
    const [first, second] = res.body.data;
    expect(first.ownerId).toBeNull();
    expect(first.owner).toEqual({ id: null, firstName: "Former", lastName: "user", email: null });
    expect(first.comments[0].authorId).toBeNull();
    expect(JSON.stringify(res.body)).not.toContain(PA);
    expect(JSON.stringify(res.body)).not.toContain("pa@example.test");
    // Everybody else is untouched.
    expect(first.createdBy).toBe(MANAGER);
    expect(second).toEqual(payload().data[1]);
  });

  it("also recognises a user record that was selected without its id, by its address (found live: the dashboard's recent documents)", async () => {
    mockQuery.mockResolvedValue([{ user_id: PA, email: "pa@example.test" }]);
    const app = express();
    app.use((req, _res, next) => {
      (req as unknown as { user: unknown }).user = { userId: MANAGER, tenantId: "t1", role: "X", roles: ["X"], permissions: [] };
      next();
    });
    app.use(maskHiddenUsersInResponses());
    app.get("/stats", (_req, res) =>
      res.json({
        recent: [
          { id: "d1", owner: { firstName: "Real", lastName: "Name", email: "PA@Example.test" } },
          { id: "d2", owner: { firstName: "Mina", lastName: "Manager", email: "m@example.test" }, note: "pa@example.test" },
        ],
      }),
    );
    const res = await request(app).get("/stats");
    expect(res.body.recent[0].owner).toEqual({ id: null, firstName: "Former", lastName: "user", email: null });
    expect(res.body.recent[1].owner.email).toBe("m@example.test");
    expect(res.body.recent[1].note).toBeNull();
    expect(JSON.stringify(res.body).toLowerCase()).not.toContain("pa@example.test");
  });

  it("does not touch what the platform administrator itself receives", async () => {
    mockQuery.mockResolvedValue([{ user_id: PA }]);
    const res = await request(appFor(PA)).get("/docs");
    expect(res.body).toEqual(payload());
  });

  it("masks error bodies too", async () => {
    mockQuery.mockResolvedValue([{ user_id: PA }]);
    const res = await request(appFor(MANAGER)).get("/boom");
    expect(res.status).toBe(404);
    expect(res.body.error.details.userId).toBeNull();
  });

  it("changes nothing when there is no platform administrator", async () => {
    mockQuery.mockResolvedValue([]);
    const res = await request(appFor(MANAGER)).get("/docs");
    expect(res.body).toEqual(payload());
  });

  it("lets the request through unmasked when the lookup itself fails (a database that cannot answer this cannot answer the request)", async () => {
    mockQuery.mockRejectedValue(new Error("db down"));
    const res = await request(appFor(MANAGER)).get("/docs");
    expect(res.status).toBe(200);
  });
});

describe("maskHiddenUsersIn", () => {
  it("handles model-like objects (dataValues) and leaves dates alone", () => {
    const when = new Date("2026-12-03T10:00:00Z");
    const row = { dataValues: { id: "x", uploadedBy: PA, at: when, uploader: { dataValues: { id: PA, firstName: "A", lastName: "B", email: "e" } } } };
    maskHiddenUsersIn(row, new Set([PA]));
    expect(row.dataValues.uploadedBy).toBeNull();
    expect(row.dataValues.at).toBe(when);
    expect(row.dataValues.uploader).toEqual({ id: null, firstName: "Former", lastName: "user", email: null });
  });
});
