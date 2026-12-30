'use client';

import Link from 'next/link';
import { useMutation, useQuery } from '@tanstack/react-query';
import { FileText, Sparkles } from 'lucide-react';
import { apiClient } from '../../shared/lib/apiClient';
import { useAiStatus } from '../../shared/hooks/useAiStatus';
import { MarkdownLite } from '../../shared/components/MarkdownLite';

type Hit = { documentId: string; title: string; documentName: string; excerpt: string; matched: Array<'words' | 'meaning'> };
type Source = { number: number; documentId: string; title: string; excerpt: string; cited: boolean };
type Answer = { answer: string; found: boolean; sources: Source[]; withheldByAiPolicy: number };

/** The same limits as the backend (modules/rag/rag.routes.ts). */
const MIN_QUESTION = 2;
const MAX_QUESTION = 1000;

/**
 * Passages from inside the documents this person may read, and on request an answer written from them with its sources. The parent keys
 * this on the query, so a new search starts without the previous answer.
 */
export function InsideDocuments({ query }: { query: string }) {
  const q = query.trim().slice(0, MAX_QUESTION);
  const status = useAiStatus().data;
  const canAsk = Boolean(status?.enabledForTenant && status.canUse && status.features.chat);

  const passages = useQuery({
    queryKey: ['search', 'content', q],
    queryFn: () => apiClient<{ hits: Hit[]; meaningUsed: boolean }>(`/search/content?q=${encodeURIComponent(q)}`),
    enabled: q.length >= MIN_QUESTION,
    staleTime: 30_000,
    retry: false,
  });
  const ask = useMutation({
    mutationFn: () => apiClient<{ data: Answer }>('/ai/ask', { method: 'POST', body: JSON.stringify({ question: q }) }),
  });

  if (q.length < MIN_QUESTION) return null;
  const hits = passages.data?.hits ?? [];
  const answer = ask.data?.data;

  return (
    <section aria-label="Inside your documents" className="ui-card space-y-3">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h2 className="text-sm font-bold text-text-primary">Inside your documents</h2>
        {canAsk && hits.length > 0 && !answer && (
          <button type="button" className="ui-btn ui-btn-primary" disabled={ask.isPending} onClick={() => ask.mutate()}>
            <Sparkles className="h-4 w-4" /> {ask.isPending ? 'Reading the passages...' : 'Answer from these'}
          </button>
        )}
      </div>

      {passages.isLoading && <p className="text-xs text-text-muted">Looking inside documents...</p>}
      {passages.isError && <p role="alert" className="text-xs text-text-muted">{(passages.error as Error).message}</p>}
      {passages.isSuccess && hits.length === 0 && <p className="text-xs text-text-muted">Nothing inside the documents you can open matches this.</p>}
      {ask.isError && <p role="alert" className="text-xs text-text-muted">{(ask.error as Error).message}</p>}

      {answer && (
        <div role="status" className="rounded-xl px-4 py-3 text-sm" style={{ background: 'var(--surface-raised)' }}>
          <MarkdownLite text={answer.answer} />
          {answer.found && (
            <ul className="mt-2 space-y-1 text-xs">
              {answer.sources.filter((s) => s.cited).map((s) => (
                <li key={s.number}>
                  [{s.number}]{' '}
                  <Link className="underline" href={`/dashboard/documents/${s.documentId}`}>{s.title}</Link>
                </li>
              ))}
            </ul>
          )}
          {answer.withheldByAiPolicy > 0 && (
            <p className="mt-2 text-xs text-text-muted">Some matching documents were not used because your AI policy keeps them away from AI.</p>
          )}
          <p className="mt-2 text-xs text-text-muted">Written by AI. Open the source and check before relying on it.</p>
        </div>
      )}

      <ul className="space-y-2">
        {hits.map((hit, i) => (
          <li key={`${hit.documentId}-${i}`} className="text-sm">
            <Link href={`/dashboard/documents/${hit.documentId}`} className="inline-flex items-center gap-1.5 font-semibold text-text-primary underline">
              <FileText className="h-3.5 w-3.5" /> {hit.title || hit.documentName}
            </Link>
            <p className="text-xs text-text-muted line-clamp-3">{hit.excerpt}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
