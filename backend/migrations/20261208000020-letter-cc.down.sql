-- Reverses 20261208000020. Letters keep existing; their copy-to lists and the registry's distribution lists are lost.
-- A letter already dispatched has had its copies sent; only the record of who received them goes.
DROP TABLE IF EXISTS letter_distribution_list_members;
DROP TABLE IF EXISTS letter_distribution_lists;
DROP TABLE IF EXISTS letter_cc_recipients;
