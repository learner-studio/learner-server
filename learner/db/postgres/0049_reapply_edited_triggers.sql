-- Two migrations were edited after some databases had applied them (0040 in 617e5bf, 0044 in 7fe86e6; 0039's edit
-- was a comment). The old runner never re-ran an applied file, and the ledger adoption (learner/scripts/migrate.ts)
-- records today's hash, so such a database kept the earlier objects with a ledger that says otherwise. This
-- re-applies the final definitions, idempotently: on a database that already has them nothing changes.

-- 0040 (final): a test-device purge may delete only the runs of the device's OWN user.
CREATE OR REPLACE FUNCTION public.learning_assessment_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  purge text := current_setting('learner.curriculum_purge', true);
  concept text;
  run_user text;
BEGIN
  IF TG_OP = 'DELETE' AND purge IS NOT NULL AND purge <> '' THEN
    IF TG_TABLE_NAME = 'learning_concept_assessment_runs' THEN
      concept := OLD.concept_id;
    ELSE
      SELECT r.concept_id INTO concept FROM public.learning_concept_assessment_runs r WHERE r.run_id = OLD.run_id;
    END IF;
    IF EXISTS (SELECT 1 FROM public.learning_curriculum_purge_concepts c
               WHERE c.purge_id = purge::uuid AND c.concept_id = concept) THEN
      RETURN OLD;
    END IF;
  END IF;
  IF TG_OP = 'DELETE' AND current_setting('learner.test_device_purge', true) = 'on'
     AND TG_TABLE_NAME IN ('learning_concept_assessment_runs', 'learning_concept_assessment_receipts') THEN
    IF TG_TABLE_NAME = 'learning_concept_assessment_runs' THEN
      run_user := OLD.user_id;
    ELSE
      SELECT r.user_id INTO run_user FROM public.learning_concept_assessment_runs r WHERE r.run_id = OLD.run_id;
    END IF;
    IF EXISTS (SELECT 1 FROM public.learner_test_devices t JOIN public."user" u ON u.id = t.user_id
               WHERE t.user_id = run_user AND t.revoked_at IS NOT NULL AND u.email = t.client_id || '@devices.learner.invalid') THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'Learning assessment evidence and receipts are immutable';
END $$;

-- 0044 (final): every column the prompt is rebuilt from is immutable, not only source_text and raw_version_id.
CREATE OR REPLACE FUNCTION public.learning_semantic_message_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.message_id, NEW.conversation_id, NEW.role, NEW.source_text, NEW.observed_at, NEW.logical_message_key, NEW.payload, NEW.raw_version_id)
      IS NOT DISTINCT FROM (OLD.message_id, OLD.conversation_id, OLD.role, OLD.source_text, OLD.observed_at, OLD.logical_message_key, OLD.payload, OLD.raw_version_id) THEN
      RETURN NEW;
    END IF;
  ELSIF EXISTS (SELECT 1 FROM public.learning_cli_vector_e2e_runs f WHERE OLD.message_id = ANY (f.message_ids)) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'learning_semantic_index_messages % is immutable: assessment runs rebuild their prompts from it', OLD.message_id;
END $$;

DROP TRIGGER IF EXISTS learning_semantic_message_immutable ON public.learning_semantic_index_messages;
CREATE TRIGGER learning_semantic_message_immutable BEFORE UPDATE OR DELETE ON public.learning_semantic_index_messages
  FOR EACH ROW EXECUTE FUNCTION public.learning_semantic_message_immutable();
