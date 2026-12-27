-- Upgrade 3 of docs/specs/memory-upgrade-plan.md: a lexical leg for evidence routing (learning-evidence-routing.ts).
--
-- The text of a canonical message never changes (0044), so its search vector is indexed as an expression: a query
-- matches the index only when it repeats this expression exactly (EVIDENCE_TSV). It is an expression index and not a
-- stored generated column because db/tables.ts has no word for tsvector, and a column it cannot declare is drift.
-- Only the first 100,000 characters are indexed: a tsvector holds at most 1 MiB and to_tsvector raises past it,
-- which here would refuse the insert of a long paste and stall the index lane behind it.
-- Hyphens are read as spaces: the parser keeps 'write-ahead' as a word of its own, so a title written with a hyphen
-- would never match the same words written without one.
CREATE INDEX learning_semantic_index_messages_source_tsv ON public.learning_semantic_index_messages
  USING gin (to_tsvector('english'::regconfig, translate(left(source_text, 100000), '-', ' ')));
-- A live tag submitted after its message was routed finds that route receipt by message.
CREATE INDEX learning_reactive_routes_message ON public.learning_reactive_routes (user_id, message_id);
