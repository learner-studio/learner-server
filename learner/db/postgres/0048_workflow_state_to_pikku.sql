-- Workflow state moves onto Pikku's own tables (0047-pikku-runtime.sql: workflow_runs, workflow_step,
-- workflow_step_history, workflow_versions). Until now a Kysely plugin renamed Pikku's tables onto
-- learner_workflow_* (0002, 0004); the rows move over unchanged and the old tables go.
--
-- Idempotent: it does nothing once the old tables are gone, and a row already present is kept.
-- A run recorded before the framework runtime names its owner `userId` in its wire; it gains the
-- `pikkuUserId` the code reads now. lease_owner / lease_until belonged to the removed standalone engine.
DO $$
BEGIN
  IF to_regclass('public.learner_workflow_runs') IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO workflow_runs (workflow_run_id, workflow, status, input, output, error, state, inline, graph_hash,
                             deterministic, planned_steps, wire, created_at, updated_at)
  SELECT workflow_run_id, workflow, status, input, output, error, state, inline, graph_hash,
         deterministic, planned_steps,
         CASE WHEN wire::jsonb ? 'userId' AND NOT wire::jsonb ? 'pikkuUserId'
              THEN (wire::jsonb || jsonb_build_object('pikkuUserId', wire::jsonb -> 'userId'))::text
              ELSE wire END,
         created_at, updated_at
  FROM learner_workflow_runs
  ON CONFLICT (workflow_run_id) DO NOTHING;

  INSERT INTO workflow_step (workflow_step_id, workflow_run_id, step_name, rpc_name, data, status, result, error,
                             child_run_id, branch_taken, retries, retry_delay, from_step_name, current_attempt,
                             lease_expires_at, created_at, updated_at)
  SELECT workflow_step_id, workflow_run_id, step_name, rpc_name, data, status, result, error,
         child_run_id, branch_taken, retries, retry_delay, from_step_name, current_attempt,
         lease_expires_at, created_at, updated_at
  FROM learner_workflow_steps
  ON CONFLICT (workflow_step_id) DO NOTHING;

  INSERT INTO workflow_step_history (history_id, workflow_step_id, status, result, error, attempt, created_at,
                                     running_at, scheduled_at, succeeded_at, failed_at)
  SELECT history_id, workflow_step_id, status, result, error, attempt, created_at,
         running_at, scheduled_at, succeeded_at, failed_at
  FROM learner_workflow_step_history
  ON CONFLICT (history_id) DO NOTHING;

  INSERT INTO workflow_versions (workflow_name, graph_hash, graph, source, status, created_at)
  SELECT workflow_name, graph_hash, graph, source, status, created_at
  FROM learner_workflow_versions
  ON CONFLICT (workflow_name, graph_hash) DO NOTHING;

  DROP TABLE learner_workflow_step_history, learner_workflow_steps, learner_workflow_runs, learner_workflow_versions;
END $$;

-- The two lookups learner makes that Pikku's own indexes do not serve (0002): a workflow's runs by status (the
-- singleton guards, listUnsettledRuns) and by input runId (priorRun and the experiment idempotency checks).
CREATE INDEX IF NOT EXISTS workflow_runs_workflow_status ON workflow_runs (workflow, status);
CREATE INDEX IF NOT EXISTS workflow_runs_input_run_id ON workflow_runs (workflow, ((input::jsonb ->> 'runId')));
