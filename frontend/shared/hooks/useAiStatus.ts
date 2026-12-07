'use client';

import { useQuery } from '@tanstack/react-query';
import { apiClient } from '../lib/apiClient';

/** What GET /ai/status answers: can this person use AI now, and which features the organisation switched on. */
export type AiStatus = {
  enabledForTenant: boolean;
  canUse: boolean;
  canChat: boolean;
  canManage: boolean;
  features: { chat: boolean; summarize: boolean; extract: boolean; form_extraction: boolean };
};

export type AiFeature = keyof AiStatus['features'];

/**
 * A plain reason AI cannot be used right now, or null when it can. The server stays the authority (it refuses with
 * 403 anyway); this only stops a button from being offered that will fail, and says why.
 * While the status is still loading (or failed to load) it returns null: never block on a lookup that did not answer.
 */
export function aiUnavailableReason(status: AiStatus | undefined, feature: AiFeature): string | null {
  if (!status) return null;
  if (!status.enabledForTenant) return 'AI is switched off for your organisation. An administrator can turn it on under Operations, AI controls.';
  if (feature === 'chat' ? !status.canChat : !status.canUse) return 'Your role does not include AI.';
  if (!status.features[feature]) return 'This AI feature is switched off in your organisation\'s AI policy.';
  return null;
}

export function useAiStatus() {
  return useQuery({
    queryKey: ['ai', 'status'],
    queryFn: async () => (await apiClient<{ data: AiStatus }>('/ai/status')).data,
    staleTime: 60_000,
    retry: 1,
  });
}
