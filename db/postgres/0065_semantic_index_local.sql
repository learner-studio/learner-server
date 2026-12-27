-- The semantic index embeds in this database (ALL-505): there is no remote retain operation to submit, poll and
-- reconcile, so the operations ledger, a chunk's link to it and its submit attempts go, and with them the `submitted`
-- state. A chunk caught there by the cutover is pending again; the next index run embeds it.
-- (0064 is the migration that drops the Hindsight experiments' tables.)
UPDATE learning_semantic_index_chunks SET status = 'pending' WHERE status = 'submitted';
ALTER TABLE learning_semantic_index_chunks DROP CONSTRAINT learning_semantic_index_chunks_status_check;
ALTER TABLE learning_semantic_index_chunks ADD CONSTRAINT learning_semantic_index_chunks_status_check
  CHECK (status = ANY (ARRAY['pending'::text, 'indexed'::text, 'empty'::text, 'error'::text]));
ALTER TABLE learning_semantic_index_chunks DROP COLUMN operation_id, DROP COLUMN attempts;
DROP TABLE learning_semantic_index_operations;
