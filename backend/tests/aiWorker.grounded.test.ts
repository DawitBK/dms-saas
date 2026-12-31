// The AI worker stores only what the document backs, and a model that says nothing usable is a failed job, not a finished one.
let handler: (job: { data: Record<string, unknown> }) => Promise<void>;
jest.mock("bullmq", () => ({ Worker: jest.fn((_q: string, h: typeof handler) => { handler = h; return { on: jest.fn() }; }) }));
jest.mock("../src/infrastructure/cache/redis.js", () => ({ getRedis: () => ({}) }));
const TEXT = "Date: 12 March 2026. To: Biruk, Records Office. The new filing room in Adama opens next month. This memo is for internal use only.";
const mockUpdate = jest.fn();
const mockVersion = jest.fn();
jest.mock("../src/infrastructure/database/index.js", () => ({
  Document: { update: (...a: unknown[]) => mockUpdate(...a), findByPk: async () => ({ tenantId: "t1", departmentId: "d1", title: "Memo" }) },
  DocumentVersion: { findOne: () => mockVersion() },
}));
jest.mock("../src/core/logger.js", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock("../src/infrastructure/queue/outbox.js", () => ({ enqueueWebsocketEvent: jest.fn(async () => undefined) }));
const mockAudit = jest.fn(async (_e: unknown) => undefined);
jest.mock("../src/modules/audit/audit.service.js", () => ({ writeAuditLog: (e: unknown) => mockAudit(e) }));
jest.mock("../src/modules/ai/aiPolicy.service.js", () => ({
  AI_CONSENT_FLAG: "ai_processing", checkAiRequest: async () => ({ allowed: true }), loadAiDocumentFacts: async () => ({}), recordAiUsage: async () => undefined,
}));
const mockChat = jest.fn();
jest.mock("../src/modules/ai/llmClient.js", () => ({ isAiConfigured: () => true, llmChat: (...a: unknown[]) => mockChat(...a) }));
jest.mock("../src/shared/workerTenantContext.js", () => ({ withWorkerTenantContext: (_t: string, fn: () => unknown) => fn() }));
jest.mock("../src/infrastructure/queue/queues.js", () => ({ attachErrorLogger: jest.fn(), reportJobFailure: jest.fn() }));
jest.mock("../src/modules/notifications/notifications.service.js", () => ({ fanOut: async () => undefined }));
jest.mock("../src/infrastructure/metrics.js", () => ({ aiProcessingDuration: { startTimer: () => () => undefined }, recordAiOutcome: async () => undefined }));

beforeAll(async () => {
  const { createAIWorker } = await import("../src/infrastructure/queue/workers/AIWorker.js");
  await createAIWorker();
});
beforeEach(() => {
  jest.clearAllMocks();
  mockVersion.mockResolvedValue({ extractedText: TEXT });
});
const run = (operation: string) => handler({ data: { documentId: "doc-1", tenantId: "t1", operation } });

it("a summary with an invented surname loses that sentence", async () => {
  mockChat.mockResolvedValue({ text: "The memo went to Biruk Tessema. A new filing room opens in Adama.", toolCalls: [] });
  await run("AI_SUMMARIZE");
  const stored = (mockUpdate.mock.calls[0]![0] as { aiSummary: string }).aiSummary;
  expect(stored).toContain("A new filing room opens in Adama.");
  expect(stored).not.toContain("Tessema");
  expect(mockAudit.mock.calls[0]![0]).toMatchObject({ actionDetails: { aiOperation: "summarize", sentencesLeftOut: 1 } });
});

it("suggested details the document doesn't give are stored empty", async () => {
  mockChat.mockResolvedValue({ text: JSON.stringify({ suggestedClassification: "SECRET", suggestedKeywords: ["filing room", "tender"], suggestedDocumentDate: "2026-04-12", suggestedLanguage: "en", summary: "A memo by Samuel Girma." }), toolCalls: [] });
  await run("AI_EXTRACT_METADATA");
  expect((mockUpdate.mock.calls[0]![0] as { aiSuggestedMetadata: unknown }).aiSuggestedMetadata).toEqual({
    suggestedClassification: null, classificationEvidence: null, suggestedKeywords: ["filing room"], suggestedDocumentDate: null, suggestedLanguage: "en", summary: null,
  });
});

it.each([["AI_SUMMARIZE", ""], ["AI_EXTRACT_METADATA", "Sorry, I can't."]])("%s: an unusable reply fails the job and stores nothing", async (operation, text) => {
  mockChat.mockResolvedValue({ text, toolCalls: [] });
  await expect(run(operation)).rejects.toThrow(/AI model/);
  expect(mockUpdate).not.toHaveBeenCalled();
});
