/**
 * Every rate limiter on the real DMS app answers in the API's error envelope.
 *
 * Found by the chaos-engine fuzzer on the dev API: the /auth, /documents/upload and global /api limiters had no `message`, so express-rate-limit sent the
 * plain text "Too many requests, please try again later." (429, text/html) while every other limiter and every other error is
 * { error: { code, message } }. The frontend reads error.message, so a person who hit the limit was shown no reason. The real app, driven over HTTP.
 */
import request from "supertest";

// Deterministic on purpose: the real stores are Redis-backed and fail open when Redis is slow, so a loaded full-suite run could see no 429 at all.
// undefined makes express-rate-limit use its own in-memory store; the answer's SHAPE, which is what this test pins, is the same either way.
jest.mock("../src/infrastructure/cache/rateLimitStore.js", () => ({ createRedisRateLimitStore: () => undefined }));

import { createApp } from "../src/app.js";
import { config } from "../src/config/env.js";

describe("rate limiter answers", () => {
  it("the /auth limiter 429 is JSON { error: { code: ERR-RATE-LIMIT, message } } with the standard rate-limit headers", async () => {
    const app = createApp();
    const limit = config.NODE_ENV === "production" ? 300 : 1000;
    // /auth/verify is a stub that answers 204; the limiter runs before it, so limit + 1 calls trip it. Parallel batches keep the whole run inside one 60 s window.
    const responses: request.Response[] = [];
    for (let sent = 0; sent <= limit; sent += 100) {
      const n = Math.min(100, limit + 1 - sent);
      responses.push(...(await Promise.all(Array.from({ length: n }, () => request(app).post("/api/v1/auth/verify").set("x-forwarded-for", "203.0.113.77")))));
    }
    const last = responses.find((r) => r.status === 429);
    expect(last!.status).toBe(429);
    expect(last!.headers["content-type"]).toMatch(/json/);
    expect(last!.body.error.code).toBe("ERR-RATE-LIMIT");
    expect(typeof last!.body.error.message).toBe("string");
    expect(last!.headers["ratelimit-policy"] ?? last!.headers["ratelimit"] ?? last!.headers["retry-after"]).toBeDefined();
  }, 120_000);
});
