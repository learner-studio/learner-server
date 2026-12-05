import { metaDbQuery } from '@learner/core/lib/db-metadata/_shared.js'

/**
 * The earliest run of `workflow` whose `input[key]` matches, unless its status is in `again`: the ONE "start a workflow
 * once per key" check (docs/operations/restart-safety.md, R4). A function starts the run itself when there is none,
 * with a literal `rpc.startWorkflow`, so the inspector sees the edge. A queue job's durable child is started inline
 * (`workflowService.startWorkflow(..., rpc, { inline: true })`) and an unfinished prior run is driven on
 * (`runWorkflowJob`), so a redelivered job resumes its child and never starts a second; the job holds its lock around
 * both.
 */
export const priorRun = async (workflow: string, input: Record<string, unknown>, key: string, again: readonly string[] = []) =>
  (await metaDbQuery<{ workflow_run_id: string; status: string }>(`SELECT workflow_run_id, status FROM learner_workflow_runs WHERE workflow=$1
    AND input::jsonb->>$2=$3 AND NOT (status = ANY($4::text[])) ORDER BY created_at LIMIT 1`, [workflow, key, String(input[key]), [...again]])).rows[0]
