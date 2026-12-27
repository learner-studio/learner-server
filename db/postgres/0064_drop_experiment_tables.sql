-- The experiments that ran against the removed external vector store are deleted (ALL-508), and these three tables
-- were theirs alone: the model bridge's request receipts, the consolidation trigger's watermark rows, and the file
-- cursors of the transcript sweep that fed that store. Nothing reads or writes them.
DROP TABLE learning_hindsight_agy_bridge_requests;
DROP TABLE learning_hindsight_consolidation_triggers;
DROP TABLE learning_transcript_archive_checkpoints;
