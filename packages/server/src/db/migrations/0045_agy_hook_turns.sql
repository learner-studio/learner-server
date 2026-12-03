CREATE TABLE public.learning_agy_hook_turns (
  session_id uuid NOT NULL,
  turn_id uuid NOT NULL,
  prompt_step integer NOT NULL CHECK (prompt_step >= 0),
  final_step integer NOT NULL CHECK (final_step > prompt_step),
  prompt_sha256 text NOT NULL CHECK (prompt_sha256 ~ '^[0-9a-f]{64}$'),
  final_sha256 text NOT NULL CHECK (final_sha256 ~ '^[0-9a-f]{64}$'),
  completed_at timestamptz NOT NULL DEFAULT now(),
  projected_at timestamptz,
  PRIMARY KEY (session_id, turn_id)
);

CREATE INDEX learning_agy_hook_turns_unprojected ON public.learning_agy_hook_turns (completed_at)
  WHERE projected_at IS NULL;
