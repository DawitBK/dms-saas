/**
 * Which passages are shown for quoted words and for one shared word. The database is a stand-in here (the SQL itself runs in npm run rag:eval);
 * what is pinned is what retrievePassages does with its answers.
 */
const mockQuery = jest.fn();
const mockModel = jest.fn<string | null, []>();
jest.mock("../src/infrastructure/database/index.js", () => ({
  sequelize: { query: (...a: unknown[]) => mockQuery(...a) },
  Document: { findAll: async ({ where }: { where: { id: string[] } }) => where.id.map((id) => ({ id, title: id, documentName: id, ownerId: null })) },
}));
jest.mock("../src/modules/rag/embeddings.js", () => ({ embed: async () => [[1, 0]], embeddingsModel: () => mockModel() }));
jest.mock("../src/modules/documents/documents.service.js", () => ({ filterDocsByDetailAcl: async (_u: unknown, d: unknown[]) => d }));
jest.mock("../src/modules/search/search.service.js", () => ({ isUserAllowedToReadDocument: async () => true }));
jest.mock("../src/modules/ai/aiPolicy.service.js", () => ({ aiMayHandleDocument: () => true, getAiPolicy: async () => ({}) }));

import { quotedPhrases, retrievePassages } from "../src/modules/rag/retrieval.js";

const user = { userId: "u", tenantId: "t", role: "ADMIN", roles: ["ADMIN"], permissions: [] } as never as Parameters<typeof retrievePassages>[0];
type Fixture = { words: Array<{ id: string; weak?: boolean }>; meaning?: string[]; exact?: string[] };
function database({ words, meaning = [], exact = [] }: Fixture) {
  mockModel.mockReturnValue(meaning.length ? "m" : null);
  mockQuery.mockImplementation(async (sql: string, options: { replacements: { ids?: string[] } }) => {
    if (sql.includes("phraseto_tsquery")) return exact.map((id) => ({ id }));
    if (sql.includes("plainto_tsquery")) return words.map((w) => ({ id: w.id, documentId: w.id, weak: Boolean(w.weak) }));
    if (sql.includes("c.embedding")) return meaning.map((id) => ({ id, documentId: id, embedding: [1, 0] }));
    return (options.replacements.ids ?? []).map((id) => ({ id, content: id, ordinal: 0 }));
  });
}
const found = async (q: string) => (await retrievePassages(user, q)).passages.map((p) => p.documentId);

beforeEach(() => jest.clearAllMocks());

describe("quoted words", () => {
  it("are read from straight and curly quotes, and a single quoted word is left to the ordinary search", () => {
    expect(quotedPhrases('"60 days notice" please')).toEqual(["60 days notice"]);
    expect(quotedPhrases("\u201C60 days notice\u201D")).toEqual(["60 days notice"]);
    expect(quotedPhrases('"notice" 60 days')).toEqual([]);
  });
  it("show only the passages that hold them", async () => {
    database({ words: [{ id: "incident" }, { id: "agreement" }], exact: ["agreement"] });
    expect(await found('"60 days notice"')).toEqual(["agreement"]);
  });
  it("still show near matches when no passage holds them", async () => {
    database({ words: [{ id: "incident" }, { id: "agreement" }] });
    expect(await found('"60 days notice"')).toEqual(["incident", "agreement"]);
  });
});

describe("one shared word out of three or more", () => {
  it("is not a match when search by meaning does not agree", async () => {
    database({ words: [{ id: "invoice", weak: true }, { id: "policy" }, { id: "close", weak: true }], meaning: ["close"] });
    expect((await found("employee maternity leave allowance")).sort()).toEqual(["close", "policy"]);
  });
  it("is kept when there is no search by meaning to ask", async () => {
    database({ words: [{ id: "invoice", weak: true }] });
    expect(await found("employee maternity leave allowance")).toEqual(["invoice"]);
  });
});
