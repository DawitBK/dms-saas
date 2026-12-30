-- Removes the search index. The documents and their extracted text are untouched; the index can be rebuilt from them.
DROP TABLE IF EXISTS document_index_state;
DROP TABLE IF EXISTS document_chunks;
