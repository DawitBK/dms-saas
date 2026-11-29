/**
 * The 4xx answers Express and body-parser raise themselves must come out as 4xx, not as the 500 "the team has been notified" catch-all.
 *
 * Found by the chaos-engine DMS fuzzer (chaos-engine/dms-fuzz.mjs) on the dev API: `GET /users/%` (a path parameter with a malformed percent-escape)
 * returned 500 ERR-INTERNAL on every route with an `:id` (13 of 13 probed on /users alone), and `Content-Encoding: br` returned 500 as well. Each of
 * those also raised an admin alert. A bare Express app with the REAL error handler and the real body parsers, driven over HTTP. No database.
 */
import express from "express";
import request from "supertest";

const mockAlert = jest.fn();
jest.mock("../src/infrastructure/database/sequelize.js", () => ({ sequelize: { query: jest.fn() } }));
jest.mock("../src/infrastructure/alerting/adminAlerts.js", () => ({ recordSystemError: (...a: unknown[]) => mockAlert(...a) }));

import { clientHttpError, errorHandler } from "../src/shared/middleware.js";

let app: express.Express;

beforeAll(() => {
  const a: any = express();
  a.use(express.json());
  a.use(express.urlencoded({ extended: false }));
  a.get("/things/:id", (req: any, res: any) => res.json({ id: req.params.id }));
  a.post("/things", (req: any, res: any) => res.json({ ok: true, body: req.body }));
  // an UPSTREAM failure must never become this server's own answer, whatever status the other service used
  a.get("/upstream-401", () => { const e: any = new Error("Request failed with status code 401"); e.status = 401; e.response = { status: 401 }; throw e; });
  a.get("/boom", () => { throw new Error("a real fault"); });
  a.use(errorHandler);
  app = a;
});
beforeEach(() => mockAlert.mockClear());

describe("malformed path parameter", () => {
  it.each(["%", "%E0%A4%A", "%zz", "ok%"])("GET /things/%s is 400 ERR-INVALID-PARAMETER, not 500, and raises no alert", async (bad) => {
    const res = await request(app).get(`/things/${bad}`);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("ERR-INVALID-PARAMETER");
    expect(JSON.stringify(res.body)).not.toMatch(/decode|URIError|stack/i);
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it("a well-formed escaped parameter still reaches the handler", async () => {
    const res = await request(app).get("/things/a%20b");
    expect(res.status).toBe(200);
    expect(res.body.id).toBe("a b");
  });
});

describe("request bodies the parser cannot read", () => {
  it("an unsupported content-encoding is 415", async () => {
    const res = await request(app).post("/things").set("content-type", "application/json").set("content-encoding", "x-not-a-real-encoding").send("{}");
    expect(res.status).toBe(415);
    expect(res.body.error.code).toBe("ERR-UNSUPPORTED-MEDIA-TYPE");
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it.each(["br", "gzip", "deflate"])("a body that claims content-encoding %s but is not is 400 ERR-BAD-REQUEST, not 500 (found live: 500 on `br`)", async (enc) => {
    const res = await request(app).post("/things").set("content-type", "application/json").set("content-encoding", enc).send("{}");
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("ERR-BAD-REQUEST");
    expect(JSON.stringify(res.body)).not.toMatch(/header check|Decompression/i);
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it("malformed JSON stays 400 ERR-INVALID-JSON (the existing branch is untouched)", async () => {
    const res = await request(app).post("/things").set("content-type", "application/json").send('{"a":');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("ERR-INVALID-JSON");
  });
});

describe("what must still be a 500", () => {
  it("a genuine fault is 500 ERR-INTERNAL and does raise the alert", async () => {
    const res = await request(app).get("/boom");
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe("ERR-INTERNAL");
    expect(mockAlert).toHaveBeenCalledTimes(1);
  });

  it("an upstream service's 401 is NOT passed through as this server's answer (no `expose` flag)", async () => {
    const res = await request(app).get("/upstream-401");
    expect(res.status).toBe(500);
  });
});

describe("clientHttpError", () => {
  it("passes only exposed 4xx http-errors, with fixed text", () => {
    expect(clientHttpError(null)).toBeNull();
    expect(clientHttpError("x")).toBeNull();
    expect(clientHttpError({ status: 400 })).toBeNull();
    expect(clientHttpError({ status: 500, expose: true })).toBeNull();
    expect(clientHttpError({ status: 399, expose: true })).toBeNull();
    expect(clientHttpError({ status: 404, expose: true, message: "secret internal path C:\\x" })).toEqual({
      status: 404, code: "ERR-BAD-REQUEST", message: "The request could not be processed",
    });
    expect(clientHttpError({ statusCode: 413, expose: true, type: "parameters.too.many" })?.status).toBe(413);
    expect(clientHttpError({ status: 400, expose: true, type: "request.aborted" })?.code).toBe("ERR-REQUEST-ABORTED");
    expect(clientHttpError({ status: 403, expose: true, type: "entity.verify.failed" })?.status).toBe(403);
  });
});
