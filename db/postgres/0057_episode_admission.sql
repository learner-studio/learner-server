-- Conversation episodes and steering judgments (docs/specs/memory-upgrade-plan.md, upgrade 5, first stage).
--
-- An episode is one canonical conversation, closed by an idle gap. A closed conversation is admitted through the
-- shared coalescer (learning-archive-coordinator.ts, lane 'episode'): these two tables are that lane's state and
-- receipts, shaped like learning_index_admission / learning_index_notifications. One judge call at a time (slot 1).
CREATE TABLE public.learning_episode_admission (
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
  -- Written right after the coalescer's own insert (which knows only user and session): the conversation this
  -- session id stands for, and the newest message of the closure that was admitted last.
  conversation_id text,
  closed_at timestamptz,
  CONSTRAINT learning_episode_admission_pkey PRIMARY KEY (user_id, session_id),
  CONSTRAINT learning_episode_admission_active_slot_key UNIQUE (active_slot),
  CONSTRAINT learning_episode_admission_active_slot_check CHECK (active_slot = 1),
  CONSTRAINT learning_episode_admission_attempts_check CHECK (attempts >= 0 AND attempts <= 3),
  CONSTRAINT learning_episode_admission_generation_check CHECK (captured_generation <= requested_generation)
);
CREATE INDEX learning_episode_admission_conversation_id_idx ON public.learning_episode_admission (conversation_id);

CREATE TABLE public.learning_episode_notifications (
  invocation_id uuid PRIMARY KEY,
  user_id text NOT NULL,
  session_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Admission looks only at conversations whose newest message is recent.
CREATE INDEX learning_semantic_index_messages_observed_at_idx ON public.learning_semantic_index_messages (observed_at);

-- The episode artifact holds references to immutable messages (learning_semantic_index_messages), never their text,
-- and belongs to one learner. What only the caller-supplied bundles of the retired admin path filled is dropped
-- (every dropped value was a copy of something in `artifact`).
ALTER TABLE public.learning_episode_artifacts
  ADD COLUMN user_id text,
  DROP COLUMN provider_thread_ids,
  DROP COLUMN harness_task_ids,
  DROP COLUMN domain_metadata,
  DROP COLUMN input_snapshot,
  DROP COLUMN status,
  DROP COLUMN error;

-- A judgment is reserved insert-once and executed under the shared attempt lease (learning_llm_attempt_leases, key
-- 'steering:<evaluation_id>'), so the table's own claim token and lease go. `replicate` 0 is the episode's judgment;
-- 1.. are the stability check's independent repeats of it on the fixed panel below, never a reading.
ALTER TABLE public.learning_outcome_steering_evaluations
  ADD COLUMN replicate integer NOT NULL DEFAULT 0,
  DROP COLUMN claim_token,
  DROP COLUMN lease_expires_at,
  DROP COLUMN summary,
  DROP COLUMN limitations,
  DROP CONSTRAINT learning_outcome_steering_eva_artifact_id_evaluator_version_key,
  ADD CONSTRAINT learning_outcome_steering_evaluations_replicate_key UNIQUE (artifact_id, evaluator_version, config_hash, replicate);
ALTER TABLE public.learning_outcome_steering_dimensions DROP COLUMN observed_domains;
-- The verbatim words of the cited message that support the dimension's judgment.
ALTER TABLE public.learning_outcome_steering_evidence ADD COLUMN quote text;

-- The stability check's fixed panel (the drift panel's design, 0035): episodes chosen once per learner, each judged
-- again `replicate` 1.. times by the same judge. Judge noise is the spread of those judgments within an episode.
CREATE TABLE public.learning_steering_panel_items (
  user_id text NOT NULL,
  item integer NOT NULL,
  artifact_id uuid NOT NULL REFERENCES public.learning_episode_artifacts(artifact_id) ON DELETE CASCADE,
  selected_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT learning_steering_panel_items_pkey PRIMARY KEY (user_id, item),
  CONSTRAINT learning_steering_panel_items_artifact_key UNIQUE (user_id, artifact_id)
);
