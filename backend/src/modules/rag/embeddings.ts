/**
 * Embeddings from a model that runs on this machine or this network (Ollama, LM Studio, or any OpenAI-compatible /v1/embeddings).
 * Indexing sends the full text of every document to this address, so it is refused unless it is a private one: see isPrivateUrl and the
 * boot check in config/env.ts. Without EMBEDDINGS_URL there is no search by meaning; search by words still works.
 */
import { config } from '../../config/env.js';

export function embeddingsModel(): string | null {
  return config.EMBEDDINGS_URL ? config.EMBEDDINGS_MODEL : null;
}

/** Unit-length, so that a dot product is the cosine similarity. */
function normalise(v: number[]): number[] {
  let sum = 0;
  for (const x of v) sum += x * x;
  const length = Math.sqrt(sum) || 1;
  return v.map((x) => x / length);
}

const BATCH = 16;

export async function embed(texts: string[], kind: 'query' | 'document'): Promise<number[][]> {
  const base = config.EMBEDDINGS_URL;
  if (!base) throw new Error('EMBEDDINGS_URL is not configured');
  const prefix = kind === 'query' ? config.EMBEDDINGS_QUERY_PREFIX : config.EMBEDDINGS_DOCUMENT_PREFIX;
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const input = texts.slice(i, i + BATCH).map((t) => `${prefix}${t}`);
    const res = await fetch(`${base.replace(/\/+$/, '')}/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: config.EMBEDDINGS_MODEL, input }),
      // The first call after the model has been unloaded includes loading it.
      signal: AbortSignal.timeout(kind === 'query' ? 20_000 : 180_000),
      redirect: 'error',
    });
    if (!res.ok) throw new Error(`embeddings request failed: HTTP ${res.status}`);
    const body = (await res.json()) as { data?: Array<{ embedding: number[]; index?: number }> };
    const data = [...(body.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (data.length !== input.length) throw new Error(`embeddings returned ${data.length} vectors for ${input.length} texts`);
    out.push(...data.map((d) => normalise(d.embedding)));
  }
  return out;
}
