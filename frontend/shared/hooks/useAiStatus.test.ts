import { describe, expect, it } from 'vitest';
import { aiUnavailableReason, type AiStatus } from './useAiStatus';

const on: AiStatus = {
  enabledForTenant: true, canUse: true, canChat: true, canManage: false,
  features: { chat: true, summarize: true, extract: true, form_extraction: true },
};

describe('aiUnavailableReason', () => {
  it('is null when AI is on, allowed and the feature is enabled', () => {
    expect(aiUnavailableReason(on, 'summarize')).toBeNull();
    expect(aiUnavailableReason(on, 'chat')).toBeNull();
  });
  it('never blocks while the status has not loaded', () => {
    expect(aiUnavailableReason(undefined, 'summarize')).toBeNull();
  });
  it('names the organisation switch first', () => {
    expect(aiUnavailableReason({ ...on, enabledForTenant: false }, 'summarize')).toMatch(/switched off for your organisation/);
  });
  it('names the role when the person may not use AI (chat needs its own permission)', () => {
    expect(aiUnavailableReason({ ...on, canUse: false }, 'extract')).toMatch(/role/);
    expect(aiUnavailableReason({ ...on, canChat: false }, 'chat')).toMatch(/role/);
    expect(aiUnavailableReason({ ...on, canChat: false }, 'summarize')).toBeNull();
  });
  it('names the policy when one feature is switched off', () => {
    const s = { ...on, features: { ...on.features, extract: false } };
    expect(aiUnavailableReason(s, 'extract')).toMatch(/policy/);
    expect(aiUnavailableReason(s, 'summarize')).toBeNull();
  });
});
