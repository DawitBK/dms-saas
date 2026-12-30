# Search inside documents

Added 2026-12-27. Staff can find a document by what is written **inside** it, and get a written answer that names its sources.

## What it does

| Step | Where |
|---|---|
| The text DMS already extracts (PDF text layer, OCR, letters) is split into passages | `backend/src/modules/rag/chunk.ts` |
| Passages are indexed by words (PostgreSQL full text) and, with a local model, by meaning | `indexer.ts`, table `document_chunks` |
| A search ranks by both, then applies the user's permissions document by document | `retrieval.ts` |
| "Answer from these" writes an answer from those passages only and cites them | `answer.ts`, `POST /api/v1/ai/ask` |

Screen: **Search** page, panel "Inside your documents". The compliance assistant can use the same search.

## Rules it keeps

- A passage is returned only if the user can read the document (same ACL ladder as everywhere else, including classified documents).
- Answers need the tenant's AI consent and follow AI Controls. Passages go to the configured AI provider, as summaries already do.
- Indexing sends the full text to the embeddings model, so only a loopback or private address is accepted.
- Deleted and disposed documents are excluded from every search, and their passages removed on the next indexing pass.

## Turning it on (a server)

1. `npm run db:migrate:prod` (adds two tables; changes nothing else).
2. For search by meaning, install [Ollama](https://ollama.com) on the server and run `ollama pull bge-m3` (about 1.2 GB). Then set in
   `.env.production`: `EMBEDDINGS_URL=http://127.0.0.1:11434/v1`. Without it, search inside documents works by words only.
3. Rebuild and restart the API, the worker and the frontend.
4. `npm run rag:index:prod` indexes existing documents at once (otherwise the worker does 50 per organisation per minute).

No PostgreSQL extension is needed.

## How good it is (measured 2026-12-27)

`npm run rag:eval -- --answers`, made-up documents (15 test documents among 125 demo documents), `bge-m3`, `openai/gpt-oss-120b`.

| Search | Right document first (of 33) | In the top 5 (of 33) |
|---|---|---|
| Words only | 24 | 25 |
| Meaning only | 31 | 32 |
| Both (what is used) | 28 | 32 |

- Answers: 32 of 34 correct with a source. 5 of 5 questions with no answer were told "not found".
- A restricted document reached a user without access 0 times in 24 attempts; an authorised user found it.
- Known miss: "What do we do with beans that are too damp?" does not reach the coffee moisture rule.
- Meaning alone ranked first more often than the combination on this set. The combination is kept because both find the same 32 in the
  top 5 and word search does not depend on the model. Measure again on real documents before changing it.

**This is a small, easy test.** Real documents are longer, scanned and messier. Measure with real questions before relying on it.

## Limits

- Only documents with extracted text are searchable. Word and Excel files are not read by DMS today, so they are not searched inside.
- Scans and photos are read with English and Amharic together (`OCR_LANGS`). A PDF is read page by page, so a typed file with a scanned annex is searchable too.
- At most `OCR_MAX_PDF_PAGES` (50) scanned pages of one file are read; the worker logs a warning when pages are left out.
- A noisy or faded scan may still be read badly. The document then shows as low confidence.
- The language files are downloaded into `OCR_DATA_DIR` on first use. A server without internet access needs `eng.traineddata` and `amh.traineddata` copied there.
- Search by meaning compares the question with every passage in the organisation. That is fine for thousands of documents; for hundreds
  of thousands it needs a vector index.
- Amharic was tested on one document only.
- Free AI provider tiers limit requests per minute; a busy organisation needs a paid tier or a local model for answers.
