/**
 * A chat that uses tools makes several model calls. The usage ledger and the
 * response must carry the sum of all of them, not only the last one.
 */
import express from "express";
import request from "supertest";

const mockChat = jest.fn<Promise<unknown>, unknown[]>();
const mockRecord = jest.fn<Promise<void>, unknown[]>();
const pass = () => (_req: unknown, _res: unknown, next: () => void) => next();

jest.mock("../src/modules/ai/llmClient.js", () => ({ llmChat: (...a: unknown[]) => mockChat(...a) }));
jest.mock("../src/modules/ai/aiPolicy.service.js", () => ({
  AI_CONSENT_FLAG: "ai",
  authorizeAiRequest: jest.fn(),
  getAiPolicy: jest.fn(),
  recordAiUsage: (...a: unknown[]) => mockRecord(...a),
}));
jest.mock("../src/shared/auth.js", () => ({ requirePermission: pass }));
jest.mock("../src/shared/resolveACL.js", () => ({ requireACL: pass, assertACLAllow: jest.fn() }));
jest.mock("../src/shared/platformAdmin.js", () => ({ restrictAuditToVisibleActors: jest.fn() }));
jest.mock("../src/infrastructure/database/index.js", () => ({ Document: {}, AuditLog: {} }));
jest.mock("bullmq", () => ({ Queue: class {} }));
jest.mock("../src/infrastructure/cache/redis.js", () => ({ getRedis: () => ({}) }));
jest.mock("../src/infrastructure/queue/queues.js", () => ({ attachErrorLogger: jest.fn() }));
jest.mock("../src/infrastructure/metrics.js", () => ({ hasAiOperationEverFailed: jest.fn() }));
jest.mock("../src/modules/feature-flags/featureFlags.service.js", () => ({ isEnabled: jest.fn() }));
jest.mock("../src/modules/documents/documents.service.js", () => ({ filterDocsByDetailAcl: jest.fn() }));

const reply = (inputTokens: number, outputTokens: number, toolCall = false) => ({
  text: toolCall ? "" : "done",
  toolCalls: toolCall ? [{ id: "1", name: "no_such_tool", arguments: {} }] : [],
  usage: { inputTokens, outputTokens },
});

async function chat() {
  const { aiRoutes } = await import("../src/modules/ai/ai.routes.js");
  const app = express();
  app.use((req, _res, next) => {
    Object.assign(req, { user: { userId: "u-1", tenantId: "t1" }, body: { message: "who opened it?" } });
    next();
  });
  app.use(aiRoutes);
  return request(app).post("/chat");
}

beforeEach(() => {
  mockChat.mockReset();
  mockRecord.mockReset();
});

describe("POST /chat token accounting", () => {
  it("adds up every model call of a tool-using chat", async () => {
    mockChat.mockResolvedValueOnce(reply(100, 10, true)).mockResolvedValueOnce(reply(250, 40));

    const res = await chat();

    expect(res.status).toBe(200);
    expect(res.body.usage).toMatchObject({ inputTokens: 350, outputTokens: 50 });
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 350, outputTokens: 50 }));
  });

  it("records null, not zero, when the provider reports no usage", async () => {
    mockChat.mockResolvedValueOnce({ text: "done", toolCalls: [] });

    await chat();

    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: null, outputTokens: null }));
  });
});
