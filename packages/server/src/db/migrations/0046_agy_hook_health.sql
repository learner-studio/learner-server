ALTER TABLE public.learning_hook_health_events
  DROP CONSTRAINT learning_hook_health_events_provider_check,
  ADD CONSTRAINT learning_hook_health_events_provider_check CHECK (provider IN ('claude','codex','agy'));
