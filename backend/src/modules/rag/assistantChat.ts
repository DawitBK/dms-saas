/**
 * One assistant turn: the model may call tools until it answers, then every full name in the answer is checked against what the model was
 * given (nameCheck.ts). Kept out of the route so the same code runs in the tests and in the live check against a real model.
 *
 * Size: Groq's free key allows 8,000 tokens a minute and a request counts its prompt plus the answer it may write, so the history is cut to
 * the last few messages and each one is shortened (the passages are cut in retrieval and assistantRules.ts).
 */
import { llmChat, type LlmChatMessage, type LlmChatResult, type LlmToolDef } from '../ai/llmClient.js';
import { AppError } from '../../core/AppError.js';
import { chatReplyText, normaliseCitations } from './answer.js';
import { WITHHELD_REPLY } from './assistantRules.js';
import { verifyAnswer } from './nameCheck.js';

export const CHAT_HISTORY_MESSAGES = 4;
export const CHAT_HISTORY_CHARS = 500;
export const CHAT_MAX_ANSWER_TOKENS = 600;
const CHAT_SYNTHESIS_TOKENS = 1200;
const MAX_ROUNDS = 5;

/** The last few messages, each shortened. Only user and assistant text is kept. */
export function trimHistory(history: unknown): LlmChatMessage[] {
  if (!Array.isArray(history)) return [];
  return history
    .filter((h): h is { role: 'user' | 'assistant'; content: string } => Boolean(h) && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string')
    .slice(-CHAT_HISTORY_MESSAGES)
    .map((h) => ({ role: h.role, content: h.content.length > CHAT_HISTORY_CHARS ? `${h.content.slice(0, CHAT_HISTORY_CHARS)}…` : h.content }));
}

export type AssistantTurn = {
  result: LlmChatResult;
  reply: string;
  removedNames: string[];
  rounds: number;
  inputTokens?: number;
  outputTokens?: number;
};

const add = (a?: number, b?: number) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));

export async function runAssistantTurn(opts: {
  system: string;
  tools: LlmToolDef[];
  history: unknown;
  message: string;
  execute: (name: string, args: Record<string, unknown>) => Promise<string>;
  /** How many matching documents the AI policy kept from the tools of this turn. */
  withheld?: () => number;
}): Promise<AssistantTurn> {
  const messages: LlmChatMessage[] = [...trimHistory(opts.history), { role: 'user', content: opts.message }];
  const given: string[] = []; // what the tools returned this turn; earlier answers are not part of it
  let rounds = 1;
  let result = await llmChat({ system: opts.system, messages, tools: opts.tools, maxTokens: CHAT_MAX_ANSWER_TOKENS });
  let inputTokens = result.usage?.inputTokens;
  let outputTokens = result.usage?.outputTokens;

  while (result.toolCalls.length > 0 && rounds < MAX_ROUNDS) {
    messages.push({ role: 'assistant', content: result.text, toolCalls: result.toolCalls });
    for (const call of result.toolCalls) {
      const text = await opts.execute(call.name, call.arguments);
      given.push(text);
      messages.push({ role: 'tool', toolCallId: call.id, content: text });
    }
    rounds++;
    result = await llmChat({ system: opts.system, messages, tools: opts.tools, maxTokens: CHAT_MAX_ANSWER_TOKENS });
    inputTokens = add(inputTokens, result.usage?.inputTokens);
    outputTokens = add(outputTokens, result.usage?.outputTokens);
  }

  // Reasoning models can exhaust the round cap still asking for tools or exhaust maxTokens before writing visible text;
  // force one final plain-text pass without tool definitions so the user gets an answer or honest not-found instead of blank.
  if (result.toolCalls.length > 0 || !normaliseCitations(result.text ?? '').trim()) {
    rounds++;
    try {
      result = await llmChat({
        system: opts.system,
        messages: [
          ...messages,
          {
            role: 'user',
            content: 'Write your final answer in plain text now using only the tool results already gathered above. If they say nothing about what was asked, say so clearly.',
          },
        ],
        maxTokens: CHAT_SYNTHESIS_TOKENS,
        lowEffort: true,
      });
      inputTokens = add(inputTokens, result.usage?.inputTokens);
      outputTokens = add(outputTokens, result.usage?.outputTokens);
    } catch (err) {
      // A provider refuses this pass when the model reaches for a tool again. The person then gets the plain "no answer" line, not the provider's
      // error. "Busy, try again in a minute" is passed on, because it is something they can act on.
      if (!(err instanceof AppError) || err.code !== 'ERR-AI-PROVIDER') throw err;
    }
  }

  const raw = chatReplyText(result.text);
  const checked = verifyAnswer(raw, given, opts.message);
  const reply = (opts.withheld?.() ?? 0) > 0 ? `${checked.text}\n\n${WITHHELD_REPLY}` : checked.text;
  return { result, reply, removedNames: checked.removed, rounds, inputTokens, outputTokens };
}
