-- The derived learner profile (docs/specs/memory-upgrade-plan.md, upgrade 4): a few evidence-cited sentences about one
-- learner, rewritten at most once a day after a reactive grading pass settles (learningLearnerProfileWorkflow).
--
-- learning_learner_profiles is append-only: the row with the highest revision is the current profile, and every
-- sentence in `profile` cites ids from `evidence_ids` (concept ids and source message ids of the inputs).
CREATE TABLE learning_learner_profiles (
  user_id text NOT NULL,
  revision integer NOT NULL,
  profile jsonb NOT NULL,
  evidence_ids text[] NOT NULL,
  inputs_sha256 text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT learning_learner_profiles_pkey PRIMARY KEY (user_id, revision)
);
-- A revision is never rewritten. Deleting a user's rows stays possible (the user-data purge).
CREATE FUNCTION learning_learner_profiles_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'learning_learner_profiles is append-only: insert a new revision';
END $$;
CREATE TRIGGER learning_learner_profiles_append_only BEFORE UPDATE ON learning_learner_profiles
  FOR EACH ROW EXECUTE FUNCTION learning_learner_profiles_append_only();

-- One model call per (user, inputs): reserved before the call, its outcome written once (the accepted profile, or why
-- the validator rejected it). Identical inputs never pay for a second call.
CREATE TABLE learning_learner_profile_calls (
  user_id text NOT NULL,
  inputs_sha256 text NOT NULL,
  reserved_at timestamptz NOT NULL DEFAULT now(),
  receipt jsonb,
  completed_at timestamptz,
  CONSTRAINT learning_learner_profile_calls_pkey PRIMARY KEY (user_id, inputs_sha256)
);

-- The coalescer's lane for it (learning-archive-coordinator.ts, lane 'profile'): one row per user, one run at a time.
CREATE TABLE learning_learner_profile_admission (
  user_id text NOT NULL,
  session_id uuid NOT NULL,
  requested_generation bigint NOT NULL DEFAULT 0,
  captured_generation bigint NOT NULL DEFAULT 0,
  dispatch_id uuid,
  run_id uuid,
  active_slot integer,
  attempts integer NOT NULL DEFAULT 0,
  last_notified_at timestamptz NOT NULL DEFAULT now(),
  last_finished_at timestamptz,
  last_run_id uuid,
  last_failure text,
  CONSTRAINT learning_learner_profile_admission_pkey PRIMARY KEY (user_id, session_id),
  CONSTRAINT learning_learner_profile_admission_active_slot_key UNIQUE (active_slot),
  CONSTRAINT learning_learner_profile_admission_active_slot_check CHECK (active_slot = 1),
  CONSTRAINT learning_learner_profile_admission_attempts_check CHECK (attempts >= 0 AND attempts <= 3),
  CONSTRAINT learning_learner_profile_admission_generation_check CHECK (captured_generation <= requested_generation)
);
CREATE TABLE learning_learner_profile_notifications (
  invocation_id uuid NOT NULL,
  user_id text NOT NULL,
  session_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT learning_learner_profile_notifications_pkey PRIMARY KEY (invocation_id)
);
