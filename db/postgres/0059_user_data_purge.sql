-- Purging one person's learning data: their live turns, hook traces, and every grading record made for
-- them. One row per purge is the audit record (who, when, what was removed) and what a resumed purge works
-- from. At most one purge of a user is open at a time, so a repeated request resumes it.
CREATE TABLE public.learning_user_data_purges (
  purge_id uuid PRIMARY KEY,
  user_id text NOT NULL,
  requested_by text NOT NULL,
  status text NOT NULL DEFAULT 'frozen' CHECK (status IN ('frozen','completed')),
  counts jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE UNIQUE INDEX learning_user_data_purges_open_idx ON public.learning_user_data_purges (user_id) WHERE status = 'frozen';

-- Assessment runs, receipts and attempts stay immutable: UPDATE is always refused. A third scoped DELETE
-- joins the curriculum purge (0007) and the test-device purge (0040): inside a transaction that names an
-- open user-data purge (SET LOCAL learner.user_data_purge), and only for a run of that purge's user.
CREATE OR REPLACE FUNCTION public.learning_assessment_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  purge text := current_setting('learner.curriculum_purge', true);
  user_purge text := current_setting('learner.user_data_purge', true);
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
  IF TG_OP = 'DELETE' AND TG_TABLE_NAME IN ('learning_concept_assessment_runs', 'learning_concept_assessment_receipts', 'learning_concept_assessment_attempts') THEN
    IF TG_TABLE_NAME = 'learning_concept_assessment_runs' THEN
      run_user := OLD.user_id;
    ELSE
      SELECT r.user_id INTO run_user FROM public.learning_concept_assessment_runs r WHERE r.run_id = OLD.run_id;
    END IF;
    IF current_setting('learner.test_device_purge', true) = 'on' AND TG_TABLE_NAME <> 'learning_concept_assessment_attempts'
       AND EXISTS (SELECT 1 FROM public.learner_test_devices t JOIN public."user" u ON u.id = t.user_id
                   WHERE t.user_id = run_user AND t.revoked_at IS NOT NULL AND u.email = t.client_id || '@devices.learner.invalid') THEN
      RETURN OLD;
    END IF;
    IF user_purge IS NOT NULL AND user_purge <> ''
       AND EXISTS (SELECT 1 FROM public.learning_user_data_purges p
                   WHERE p.purge_id = user_purge::uuid AND p.status = 'frozen' AND p.user_id = run_user) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'Learning assessment evidence and receipts are immutable';
END $$;
