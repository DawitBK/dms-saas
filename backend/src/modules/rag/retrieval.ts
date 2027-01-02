/**
 * Find the passages that answer a question, among the documents THIS user may read. Words and meaning are ranked separately and merged
 * (reciprocal rank fusion), then permissions are applied document by document before any passage text is returned. When the passages are
 * going to a language model (forAi), the tenant's AI Controls apply as well.
 */
import { QueryTypes } from 'sequelize';
import { Document, sequelize } from '../../infrastructure/database/index.js';
import { config } from '../../config/env.js';
import { logger } from '../../core/logger.js';
import type { AuthenticatedUser } from '../../shared/auth.js';
import { filterDocsByDetailAcl } from '../documents/documents.service.js';
import { isUserAllowedToReadDocument } from '../search/search.service.js';
import { aiMayHandleDocument, getAiPolicy, type ChatPolicyFacts } from '../ai/aiPolicy.service.js';
import { embed, embeddingsModel } from './embeddings.js';

export type SearchMode = 'words' | 'meaning' | 'both';

export type Passage = {
  chunkId: string;
  documentId: string;
  title: string;
  documentName: string;
  /** Who put the document into DMS (the user record's name). It says nothing about who wrote the text or who it is addressed to. */
  addedBy: string | null;
  ordinal: number;
  content: string;
  matched: Array<'words' | 'meaning'>;
};

export type Retrieval = { passages: Passage[]; meaningUsed: boolean; withheldByAiPolicy: number };

type Ranked = { id: string; documentId: string };

/** Only the latest version of a live document. Used by every query here. */
const SEARCHABLE = `
  FROM document_chunks c
  JOIN documents d ON d.id = c.document_id AND d.latest_version_id = c.version_id
 WHERE c.tenant_id = :tenantId AND d.tenant_id = :tenantId AND d.deleted_at IS NULL AND d.status <> 'DISPOSED'`;

const CANDIDATES = 200;
/** At most this many passages from one document, so one long file cannot crowd out the rest. */
const PER_DOCUMENT = 2;
const RRF_K = 60;
/** A match by meaning counts for more than a match by shared words, which common words produce easily. Measured with rag:eval. */
const WEIGHT = { words: 1, meaning: 2 } as const;

/** What the person put in double quotes, straight or curly: "60 days notice". */
export function quotedPhrases(query: string): string[] {
  return [...query.matchAll(/["“”]([^"“”]{3,})["“”]/g)].map((m) => m[1]!.trim()).filter((p) => /\s/.test(p)).slice(0, 5);
}

/** Document and reference numbers typed in a question (PROC-PO-20261211-0001, KG/HQ/FIN/IN/2026/00001), or the end of one. */
export function documentNumbers(query: string): string[] {
  const tokens = query.replace(/[\u2010-\u2015\u2212]/g, '-').match(/[A-Za-z0-9]+(?:[-/][A-Za-z0-9]+){2,}/g) ?? [];
  return [...new Set(tokens.filter((t) => /[A-Za-z]/.test(t) && /\d{3}/.test(t)))].slice(0, 5);
}

/** The passages of documents that carry one of the numbers, as their own number or title or in their text. Their own comes first. */
async function holdingNumbers(tenantId: string, numbers: string[]): Promise<Array<Ranked & { named: boolean }>> {
  // The numbers hold only letters, digits, "-" and "/", none of which means anything to a regular expression. "-0001" is not "-00012".
  const patterns = Object.fromEntries(numbers.map((n, i) => [`number${i}`, `(^|[^A-Za-z0-9])${n}($|[^0-9])`]));
  const any = (column: string) => numbers.map((_, i) => `${column} ~* :number${i}`).join(' OR ');
  const named = `(${any("coalesce(d.document_name, '')")} OR ${any("coalesce(d.title, '')")})`;
  return sequelize.query<Ranked & { named: boolean }>(
    `SELECT c.id, c.document_id AS "documentId", ${named} AS named ${SEARCHABLE}
       AND (${named} OR ${any('c.content')})
     ORDER BY named DESC, c.ordinal, c.id
     LIMIT ${CANDIDATES}`,
    { replacements: { tenantId, ...patterns }, type: QueryTypes.SELECT },
  );
}

/** Which of these passages hold every quoted phrase, word for word (capitals and punctuation do not count). */
async function holdingPhrases(tenantId: string, ids: string[], phrases: string[]): Promise<Set<string>> {
  const rows = await sequelize.query<{ id: string }>(
    `SELECT id FROM document_chunks WHERE tenant_id = :tenantId AND id IN (:ids)
       ${phrases.map((_, i) => `AND to_tsvector('simple', content) @@ phraseto_tsquery('simple', :phrase${i})`).join(' ')}`,
    { replacements: { tenantId, ids, ...Object.fromEntries(phrases.map((p, i) => [`phrase${i}`, p])) }, type: QueryTypes.SELECT },
  );
  return new Set(rows.map((r) => r.id));
}

/**
 * Any of the words may match (a question is not a list of required words); passages with more of them rank higher. `weak` marks a passage
 * that shares only one word with a question of three or more: see where retrievePassages uses it.
 */
async function byWords(tenantId: string, query: string): Promise<Array<Ranked & { weak: boolean }>> {
  return sequelize.query<Ranked & { weak: boolean }>(
    `WITH q AS (
       SELECT COALESCE(NULLIF(tsvector_to_array(to_tsvector('english', :query)), '{}'), tsvector_to_array(to_tsvector('simple', :query))) AS lexemes,
              CAST(NULLIF(replace(CAST(plainto_tsquery('english', :query) AS text), '&', '|'), '') AS tsquery) AS en,
              CAST(NULLIF(replace(CAST(plainto_tsquery('simple',  :query) AS text), '&', '|'), '') AS tsquery) AS raw
     )
     SELECT c.id, c.document_id AS "documentId",
            (cardinality(q.lexemes) >= 3
             AND (SELECT count(*) FROM unnest(q.lexemes) AS l(word) WHERE l.word = ANY (tsvector_to_array(c.tsv))) < 2) AS weak
     ${SEARCHABLE.replace('FROM document_chunks c', 'FROM q, document_chunks c')}
       AND (c.tsv @@ COALESCE(q.en, q.raw))
     ORDER BY ts_rank_cd(c.tsv, COALESCE(q.en, q.raw), 1) DESC, c.id
     LIMIT ${CANDIDATES}`,
    { replacements: { tenantId, query }, type: QueryTypes.SELECT },
  );
}

/** Compares the question with every passage of the tenant. Exact, and linear: see the note in Documentations/DOCUMENT-SEARCH.md. */
async function byMeaning(tenantId: string, query: string, model: string): Promise<Ranked[]> {
  const [vector] = await embed([query], 'query');
  if (!vector) return [];
  const rows = await sequelize.query<Ranked & { embedding: number[] }>(
    `SELECT c.id, c.document_id AS "documentId", c.embedding ${SEARCHABLE} AND c.embedding_model = :model`,
    { replacements: { tenantId, model }, type: QueryTypes.SELECT },
  );
  const scored: Array<Ranked & { score: number }> = [];
  for (const row of rows) {
    if (row.embedding.length !== vector.length) continue;
    let score = 0;
    for (let i = 0; i < vector.length; i++) score += vector[i]! * row.embedding[i]!;
    if (score >= config.RAG_MIN_SIMILARITY) scored.push({ id: row.id, documentId: row.documentId, score });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, CANDIDATES);
}

function fuse(lists: Array<{ name: 'words' | 'meaning'; hits: Ranked[] }>) {
  const merged = new Map<string, Ranked & { score: number; matched: Array<'words' | 'meaning'> }>();
  for (const { name, hits } of lists) {
    hits.forEach((hit, rank) => {
      const entry = merged.get(hit.id) ?? { id: hit.id, documentId: hit.documentId, score: 0, matched: [] };
      entry.score += WEIGHT[name] / (RRF_K + rank + 1);
      entry.matched.push(name);
      merged.set(hit.id, entry);
    });
  }
  return [...merged.values()].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

export async function retrievePassages(
  user: AuthenticatedUser,
  query: string,
  options: { limit?: number; mode?: SearchMode; forAi?: boolean } = {},
): Promise<Retrieval> {
  const { limit = 6, mode = 'both', forAi = false } = options;
  const tenantId = user.tenantId;
  const q = query.trim();
  const empty: Retrieval = { passages: [], meaningUsed: false, withheldByAiPolicy: 0 };
  if (!q) return empty;

  const lists: Array<{ name: 'words' | 'meaning'; hits: Ranked[] }> = [];
  const words = mode === 'meaning' ? [] : await byWords(tenantId, q);
  if (mode !== 'meaning') lists.push({ name: 'words', hits: words });
  let meaningUsed = false;
  const model = embeddingsModel();
  if (mode !== 'words' && model) {
    try {
      lists.push({ name: 'meaning', hits: await byMeaning(tenantId, q, model) });
      meaningUsed = true;
    } catch (err) {
      logger.warn({ err }, 'search by meaning unavailable, using words only');
    }
  }

  let ranked = fuse(lists);
  if (meaningUsed) {
    // One shared word, and the meaning is not close either: "maternity leave allowance" is not about every invoice with an allowance on it.
    // Without search by meaning such a passage stays, because a reworded question often shares only one word with its answer (rag:eval).
    const weak = new Set(words.filter((w) => w.weak).map((w) => w.id));
    ranked = ranked.filter((r) => r.matched.includes('meaning') || !weak.has(r.id));
  }
  const phrases = quotedPhrases(q);
  if (phrases.length && ranked.length) {
    // Quotes ask for these exact words. When some passages hold them, only those are shown; when none do, the near matches still are.
    const exact = await holdingPhrases(tenantId, ranked.map((r) => r.id), phrases);
    if (exact.size) ranked = ranked.filter((r) => exact.has(r.id));
  }
  const numbers = documentNumbers(q);
  if (numbers.length) {
    // A number names one thing. Passages that only share part of it (every purchase order shares "PO") are not about it, so when nothing
    // carries the number, nothing is returned.
    const held = await holdingNumbers(tenantId, numbers);
    const known = new Map(ranked.map((r) => [r.id, r]));
    ranked = held
      .map((h) => ({ named: h.named, hit: known.get(h.id) ?? { id: h.id, documentId: h.documentId, score: 0, matched: ['words' as const] } }))
      .sort((a, b) => Number(b.named) - Number(a.named) || b.hit.score - a.hit.score)
      .map((h) => h.hit);
  }
  const policy = forAi ? await getAiPolicy(tenantId) : null;
  const verdicts = new Map<string, boolean>();
  const facts = new Map<string, { title: string; documentName: string; ownerId: string | null }>();
  const chosen: typeof ranked = [];
  const perDocument = new Map<string, number>();
  let withheld = 0;

  // Walk down the ranking and check permissions a batch of documents at a time, until enough passages are allowed.
  for (let from = 0; from < ranked.length && chosen.length < limit; from += 20) {
    const slice = ranked.slice(from, from + 20);
    const unknown = [...new Set(slice.map((r) => r.documentId))].filter((id) => !verdicts.has(id));
    if (unknown.length) {
      const docs = (await Document.findAll({
        where: { id: unknown, tenantId },
        attributes: ['id', 'title', 'documentName', 'ownerId', 'securityClassification', 'sensitivityLabel', 'documentTypeId', 'departmentId'],
        raw: true,
      })) as unknown as Array<ChatPolicyFacts & { id: string; title: string; documentName: string; ownerId: string | null; sensitivityLabel: string | null }>;
      const readable = new Set((await filterDocsByDetailAcl(user, docs)).map((d) => d.id));
      for (const id of unknown) verdicts.set(id, false);
      for (const doc of docs) {
        if (!readable.has(doc.id) || !(await isUserAllowedToReadDocument(user, doc))) continue;
        if (policy && !aiMayHandleDocument(policy, doc)) {
          withheld += 1;
          continue;
        }
        verdicts.set(doc.id, true);
        facts.set(doc.id, { title: doc.title, documentName: doc.documentName, ownerId: doc.ownerId ?? null });
      }
    }
    for (const hit of slice) {
      const count = perDocument.get(hit.documentId) ?? 0;
      if (!verdicts.get(hit.documentId) || count >= PER_DOCUMENT || chosen.length >= limit) continue;
      perDocument.set(hit.documentId, count + 1);
      chosen.push(hit);
    }
  }

  if (!chosen.length) return { passages: [], meaningUsed, withheldByAiPolicy: withheld };
  const contents = await sequelize.query<{ id: string; content: string; ordinal: number }>(
    'SELECT id, content, ordinal FROM document_chunks WHERE tenant_id = :tenantId AND id IN (:ids)',
    { replacements: { tenantId, ids: chosen.map((c) => c.id) }, type: QueryTypes.SELECT },
  );
  const byId = new Map(contents.map((c) => [c.id, c]));
  const ownerIds = [...new Set([...facts.values()].map((f) => f.ownerId).filter((id): id is string => Boolean(id)))];
  const owners = new Map<string, string>();
  if (ownerIds.length) {
    const rows = await sequelize.query<{ id: string; first_name: string | null; last_name: string | null }>(
      'SELECT id, first_name, last_name FROM users WHERE id IN (:ids)',
      { replacements: { ids: ownerIds }, type: QueryTypes.SELECT },
    );
    for (const row of rows) owners.set(row.id, [row.first_name, row.last_name].filter(Boolean).join(' ').trim());
  }
  const passages = chosen.flatMap((hit): Passage[] => {
    const row = byId.get(hit.id);
    const doc = facts.get(hit.documentId);
    if (!row || !doc) return [];
    return [{ chunkId: hit.id, documentId: hit.documentId, title: doc.title, documentName: doc.documentName, addedBy: (doc.ownerId && owners.get(doc.ownerId)) || null, ordinal: row.ordinal, content: row.content, matched: hit.matched }];
  });
  return { passages, meaningUsed, withheldByAiPolicy: withheld };
}
