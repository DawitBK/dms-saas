// The code check behind the assistant's rules, the size limits that keep a request under the provider's per-minute token limit, and the
// wait-once-then-say-so behaviour on a rate-limit answer. Every person here is made up.

import { FACT_NOTE, nameCandidates, squash, verifyAnswer, verifyNames } from "../src/modules/rag/nameCheck.js";
import { AppError } from "../src/core/AppError.js";
import { NO_CHAT_ANSWER } from "../src/modules/rag/answer.js";
import { NOT_FOUND_CONFIRM, WITHHELD_REPLY } from "../src/modules/rag/assistantRules.js";

const mockChat = jest.fn();
jest.mock("../src/modules/ai/llmClient.js", () => {
  const actual = jest.requireActual("../src/modules/ai/llmClient.js");
  return { ...actual, llmChat: (...a: unknown[]) => mockChat(...a) };
});

import { runAssistantTurn, trimHistory, CHAT_HISTORY_MESSAGES, CHAT_HISTORY_CHARS } from "../src/modules/rag/assistantChat.js";
import { rateLimitWaitMs, RATE_LIMIT_MAX_WAIT_MS } from "../src/modules/ai/llmClient.js";

const LETTER = 'Hi Sam (Chief Engineer), I want to write down where the pump project stands. Thank you, Rita Okafor';

describe("nameCandidates", () => {
  it("finds full names, drops sentence starters, job titles and dates", () => {
    expect(nameCandidates("Sam is addressed as Chief Engineer in a note from Rita Okafor.")).toEqual(["Rita Okafor"]);
    expect(nameCandidates("The note is dated December 2026 and addresses Chief Technology Officer duties.")).toEqual([]);
    expect(nameCandidates("Tomas Lindqvist stored the file.")).toEqual(["Tomas Lindqvist"]);
  });
  it("keeps an initial inside a name", () => {
    expect(nameCandidates("It is signed Rita B Okafor.")).toEqual(["Rita B Okafor"]);
  });
  it("splits a name from the job title written after it", () => {
    expect(nameCandidates("Rita Okafor Chief Engineer signed it.")).toEqual(["Rita Okafor"]);
  });
});

describe("verifyNames", () => {
  it("leaves an answer alone when every full name is written in what the model was given", () => {
    const answer = "Sam is addressed as Chief Engineer in a note from Rita Okafor. I found nothing else about Sam.";
    expect(verifyNames(answer, ["Where is Sam?", LETTER])).toEqual({ text: answer, removed: [] });
  });

  it("a person with only a first name: a surname made up from an earlier answer is taken out", () => {
    // The earlier answer was about Rita Okafor; the model completed Sam with her surname. The earlier answer is not part of the sources.
    const answer = "Sam Okafor, Chief Engineer, is addressed in the note.\nSam is addressed as Chief Engineer in a note from Rita Okafor.";
    const out = verifyNames(answer, ["what about sam", LETTER]);
    expect(out.removed).toEqual(["Sam Okafor"]);
    expect(out.text).not.toContain("Sam Okafor");
    expect(out.text).toContain("a note from Rita Okafor");
    expect(out.text).toMatch(/left out a name that is not written/i);
  });

  it("a person in no document: a name the model invented leaves only the honest sentence", () => {
    const out = verifyNames("Jonas Peretz is the head of finance.", ["who is jonas", LETTER]);
    // The question says only "jonas": the full name is not in the sources.
    expect(out.removed).toEqual(["Jonas Peretz"]);
    expect(out.text).toBe(NOT_FOUND_CONFIRM);
  });

  it("accepts a name that is only in the question, the title of a document or who stored it", () => {
    expect(verifyNames("Mira Haddad is not mentioned.", ["tell me about Mira Haddad"]).removed).toEqual([]);
    expect(verifyNames("See Pump Review Notes for more.", ["Pump Review Notes", "text"]).removed).toEqual([]);
    expect(verifyNames("Tomas Lindqvist stored it.", ["Tomas Lindqvist"]).removed).toEqual([]);
  });

  it("matches a name across line breaks and punctuation in a scanned text", () => {
    expect(squash("Rita\n Okafor,")).toBe("ritaokafor");
    expect(verifyNames("The note is from Rita Okafor.", ["Thank you,\nRita  Okafor"]).removed).toEqual([]);
  });

  it("a letter from one person to another: neither name is given to the other", () => {
    const out = verifyNames("Sam Lindqvist wrote the note to Rita Okafor.", ["who wrote it", LETTER, "Tomas Lindqvist"]);
    expect(out.removed).toEqual(["Sam Lindqvist"]);
  });
});

describe("trimHistory", () => {
  it("keeps the last few user and assistant messages, shortened", () => {
    const history = Array.from({ length: 9 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `${i}`.repeat(2000) }));
    const out = trimHistory(history);
    expect(out).toHaveLength(CHAT_HISTORY_MESSAGES);
    expect(out.every((m) => (m.content ?? "").length <= CHAT_HISTORY_CHARS + 1)).toBe(true);
    expect((out[out.length - 1]!.content ?? "").startsWith("8")).toBe(true);
  });
  it("drops anything that is not user or assistant text", () => {
    expect(trimHistory([{ role: "system", content: "x" }, { role: "tool", content: "y" }, { role: "user", content: 5 }, null])).toEqual([]);
    expect(trimHistory("nope")).toEqual([]);
  });
});

describe("runAssistantTurn", () => {
  beforeEach(() => mockChat.mockReset());

  it("checks the final answer against the tool results of this turn only, not against the earlier answer in the history", async () => {
    mockChat
      .mockResolvedValueOnce({ text: "", toolCalls: [{ id: "c1", name: "search_document_text", arguments: { query: "Sam" } }], usage: { inputTokens: 100, outputTokens: 5 } })
      .mockResolvedValueOnce({ text: "Sam Okafor is the Chief Engineer.", toolCalls: [], usage: { inputTokens: 200, outputTokens: 10 } });
    const turn = await runAssistantTurn({
      system: "rules",
      tools: [],
      history: [
        { role: "user", content: "who is rita" },
        { role: "assistant", content: "Rita Okafor wrote the pump note." },
      ],
      message: "what about sam",
      execute: async () => JSON.stringify({ passages: [{ title: "Pump note", text: LETTER }] }),
    });
    expect(turn.removedNames).toEqual(["Sam Okafor"]);
    expect(turn.reply).toBe(NOT_FOUND_CONFIRM);
    expect(turn.rounds).toBe(2);
    expect(turn.inputTokens).toBe(300);
    expect(turn.outputTokens).toBe(15);
    // The earlier answer went to the model as it was, in the history, and the question after it.
    const firstMessages = mockChat.mock.calls[0]![0].messages;
    expect(firstMessages.slice(0, 3).map((m: { content: string }) => m.content)).toEqual(["who is rita", "Rita Okafor wrote the pump note.", "what about sam"]);
  });

  it("passes an answer whose names are in the retrieved text", async () => {
    mockChat
      .mockResolvedValueOnce({ text: "", toolCalls: [{ id: "c1", name: "search_document_text", arguments: {} }] })
      .mockResolvedValueOnce({ text: "Sam is addressed as Chief Engineer in a note from Rita Okafor. I found nothing else about Sam, and no last name.", toolCalls: [] });
    const turn = await runAssistantTurn({
      system: "rules",
      tools: [],
      history: [],
      message: "who is sam",
      execute: async () => JSON.stringify({ passages: [{ title: "Pump note", text: LETTER }] }),
    });
    expect(turn.removedNames).toEqual([]);
    expect(turn.reply).toContain("a note from Rita Okafor");
  });

  it("forces one plain-text synthesis call without tools when the model returns empty text or hits the round limit", async () => {
    mockChat
      .mockResolvedValueOnce({ text: "", toolCalls: [{ id: "c1", name: "search_document_text", arguments: { query: "Sam" } }], usage: { inputTokens: 100, outputTokens: 20 } })
      .mockResolvedValueOnce({ text: "", toolCalls: [], usage: { inputTokens: 150, outputTokens: 600 } })
      .mockResolvedValueOnce({ text: "I found nothing about that in the documents you can open.", toolCalls: [], usage: { inputTokens: 160, outputTokens: 15 } });
    const emptyRecovery = await runAssistantTurn({
      system: "rules",
      tools: [{ name: "search_document_text", description: "search", parameters: { type: "object", properties: {} } }],
      history: [],
      message: "who is Zaphod",
      execute: async () => JSON.stringify({ passages: [] }),
    });
    expect(emptyRecovery.reply).toBe("I found nothing about that in the documents you can open.");
    expect(emptyRecovery.rounds).toBe(3);
    expect(emptyRecovery.inputTokens).toBe(410);
    expect(emptyRecovery.outputTokens).toBe(635);
    expect(mockChat.mock.calls[2]![0].tools).toBeUndefined();

    mockChat.mockReset();
    for (let i = 0; i < 5; i++) {
      mockChat.mockResolvedValueOnce({ text: "", toolCalls: [{ id: `r${i}`, name: "search_document_text", arguments: { query: "Sam" } }], usage: { inputTokens: 50, outputTokens: 10 } });
    }
    mockChat.mockResolvedValueOnce({ text: "Sam is addressed as Chief Engineer in a note from Rita Okafor.", toolCalls: [], usage: { inputTokens: 80, outputTokens: 20 } });
    const maxRoundsRecovery = await runAssistantTurn({
      system: "rules",
      tools: [{ name: "search_document_text", description: "search", parameters: { type: "object", properties: {} } }],
      history: [],
      message: "who is sam",
      execute: async () => JSON.stringify({ passages: [{ title: "Pump note", text: LETTER }] }),
    });
    expect(maxRoundsRecovery.reply).toContain("Chief Engineer");
    expect(maxRoundsRecovery.rounds).toBe(6);
    expect(mockChat.mock.calls[5]![0].tools).toBeUndefined();
  });
});

describe("runAssistantTurn, when the last plain-text pass is refused", () => {
  const ask = () => runAssistantTurn({ system: "rules", tools: [], history: [], message: "who is sam", execute: async () => "{}" });
  beforeEach(() => mockChat.mockReset());

  it("shows the plain no-answer line, not the provider's error", async () => {
    mockChat
      .mockResolvedValueOnce({ text: "", toolCalls: [] })
      .mockRejectedValueOnce(new AppError(502, "ERR-AI-PROVIDER", "groq API error (400): Tool choice is none, but model called a tool"));
    expect((await ask()).reply).toBe(NO_CHAT_ANSWER);
    expect(mockChat.mock.calls[1]![0].lowEffort).toBe(true);
  });

  it("still says so when the provider is busy", async () => {
    mockChat.mockResolvedValueOnce({ text: "", toolCalls: [] }).mockRejectedValueOnce(new AppError(429, "ERR-AI-BUSY", "busy"));
    await expect(ask()).rejects.toMatchObject({ code: "ERR-AI-BUSY" });
  });
});

describe("rateLimitWaitMs", () => {
  it("reads Retry-After, then the provider's wording, and clamps", () => {
    expect(rateLimitWaitMs("3", "")).toBe(3000);
    expect(rateLimitWaitMs(null, "Please try again in 7.5s. Need more tokens?")).toBe(7500);
    expect(rateLimitWaitMs(null, "try again in 1m3.2s")).toBe(RATE_LIMIT_MAX_WAIT_MS);
    expect(rateLimitWaitMs(null, "try again in 450ms")).toBe(1000);
    expect(rateLimitWaitMs(null, "something else")).toBe(5000);
    expect(rateLimitWaitMs("9999", "")).toBe(RATE_LIMIT_MAX_WAIT_MS);
  });
});

describe("verifyAnswer: facts that are not full names", () => {
  const records = [JSON.stringify({ passages: [{ title: "Pump note", text: "Hi Sam (Chief Engineer),\nthe pump costs 4,200.\nThank you,\nRita Okafor" }] })];

  it("takes out a job title given to a first name, which the full-name check lets through", () => {
    expect(verifyNames("Sam is the CTO.", records).removed).toEqual([]);
    const out = verifyAnswer("Sam is the CTO.", records, "who is sam");
    expect(out.removed).toEqual(["CTO"]);
    expect(out.text).toBe(NOT_FOUND_CONFIRM);
  });

  it("does not let the question vouch for a claim, only for a denial", () => {
    expect(verifyAnswer("Yes, Sam is the CTO.", records, "is Sam the CTO?").text).toBe(NOT_FOUND_CONFIRM);
    const denial = "I found nothing that says Sam is the CTO.";
    expect(verifyAnswer(denial, records, "is Sam the CTO?")).toEqual({ text: denial, removed: [] });
  });

  it("keeps the supported lines as written, citations and list markers included, and drops an invented figure", () => {
    const out = verifyAnswer("- Sam is addressed as **Chief Engineer** in a note from Rita Okafor [1].\n- The pump costs 9,900.", records, "what about the pump");
    expect(out.removed).toEqual(["9,900"]);
    expect(out.text).toBe(`- Sam is addressed as **Chief Engineer** in a note from Rita Okafor [1].\n\n${FACT_NOTE}`);
  });

  it("reads a record's escaped line breaks as breaks", () => {
    const answer = "The note is signed by Rita Okafor and says the pump costs 4,200.";
    expect(verifyAnswer(answer, records, "what does the note say")).toEqual({ text: answer, removed: [] });
  });
});

describe("runAssistantTurn and the AI policy", () => {
  beforeEach(() => mockChat.mockReset());
  const turn = (withheld: number) =>
    runAssistantTurn({ system: "rules", tools: [], history: [], message: "who is sam", execute: async () => "{}", withheld: () => withheld });

  it("writes into the answer itself that documents were hidden", async () => {
    mockChat.mockResolvedValue({ text: "I found nothing about that.", toolCalls: [] });
    expect((await turn(2)).reply).toBe(`I found nothing about that.\n\n${WITHHELD_REPLY}`);
    expect((await turn(0)).reply).toBe("I found nothing about that.");
  });
});
