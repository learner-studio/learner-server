-- The @pikku/kysely patch's child adoption (adoptChildRun, docs/upstream/pikku-workflow-fanout-double-child.md) finds
-- the run started for a step by `workflow = $1 AND wire::jsonb->>'parentStepId' = $2`. This index serves it, so the
-- lookup stays an index probe as the runs table grows. `wire` is JSON text Pikku writes (or NULL); the cast is
-- immutable, so the expression can be indexed. Upstream would store the parent step id in its own column instead.
CREATE INDEX IF NOT EXISTS idx_workflow_runs_workflow_parent_step ON workflow_runs (workflow, ((wire::jsonb ->> 'parentStepId')));
