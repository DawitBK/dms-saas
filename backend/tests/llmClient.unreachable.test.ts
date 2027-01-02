import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { config } from '../src/config/env.js';
import { llmChat } from '../src/modules/ai/llmClient.js';

describe('a provider that cannot be reached', () => {
  const before = { provider: config.AI_PROVIDER, key: config.GROQ_API_KEY };
  const realFetch = global.fetch;
  afterEach(() => {
    Object.assign(config, { AI_PROVIDER: before.provider, GROQ_API_KEY: before.key });
    global.fetch = realFetch;
  });

  it('is reported with its own code and a plain message, not as an internal error', async () => {
    Object.assign(config, { AI_PROVIDER: 'groq', GROQ_API_KEY: 'made-up-key' });
    global.fetch = jest.fn(async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    await expect(llmChat({ messages: [{ role: 'user', content: 'hello' }] })).rejects.toMatchObject({
      statusCode: 502,
      code: 'ERR-AI-UNREACHABLE',
      message: 'groq could not be reached. Try again in a minute.',
    });
  });
});
