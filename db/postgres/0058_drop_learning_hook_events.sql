-- The unauthenticated provider-hook ingress (POST /api/learning/hooks/:provider and its
-- learning.hook-ingest queue) is removed: nothing read this table.
DROP TABLE IF EXISTS public.learning_hook_events;
