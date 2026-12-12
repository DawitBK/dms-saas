-- Reverses 20261208000050. Documents already filed by intake stay exactly where they are (intake_items.document_id is only a pointer); the
-- sources and the ledger of what was seen are lost, so a folder or mailbox that is still being fed would be filed again if a source is re-created.
DROP TABLE IF EXISTS intake_items;
DROP TABLE IF EXISTS intake_sources;
