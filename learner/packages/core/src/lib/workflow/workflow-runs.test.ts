import { afterAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import type { WorkflowRun, WorkflowRunService, WorkflowService } from '@pikku/core/workflow'
import { PgKyselyWorkflowRunService, PgKyselyWorkflowService } from '@pikku/kysely-postgres'
import { createDatabase } from '../../db/handle.js'
import { ownTestDatabaseUrl } from '../../db/own-test-database.js'
import { cancelRunForUser, isRunActive, isTerminalStatus, listUnsettledRuns, retryInterruptedSteps, settleAbandonedRuns, STALE_RUNNING_RUN_MS, STOPPED_WORKFLOW_STATUSES } from './workflow-runs.js'

// @pikku/core 0.12.156 ends a failed run that unwound its steps `compensated` (or `compensation_failed`): terminal.
describe('the unwind statuses are terminal', () => {
  const run = (status: string): WorkflowRun => ({ id: 'r1', workflow: 'w', status: status as WorkflowRun['status'], input: {}, wire: { type: 'http', pikkuUserId: 'u1' }, createdAt: new Date(), updatedAt: new Date() })

  test('a run stopped without completing is any terminal status but completed', () => {
    expect(STOPPED_WORKFLOW_STATUSES.every(isTerminalStatus)).toBe(true)
    expect([...STOPPED_WORKFLOW_STATUSES, 'completed'].sort()).toEqual(['cancelled', 'compensated', 'compensation_failed', 'completed', 'failed'])
  })

  test.each(['compensated', 'compensation_failed'])('%s: not active, and a cancel leaves it as it ended', async (status) => {
    expect(isRunActive(run(status))).toBe(false)
    const written: string[] = []
    const runs = { getRun: async () => run(status) } as unknown as WorkflowRunService
    const workflows = { updateRunStatus: async (_id: string, s: string) => { written.push(s) } } as unknown as WorkflowService
    expect(await cancelRunForUser(runs, workflows, 'u1', 'r1')).toEqual({ found: true, cancelled: false, status })
    expect(written).toEqual([])
  })
})

/**
 * A singleton sweep's guard: a `running` run whose row AND steps have not moved for STALE_RUNNING_RUN_MS lost its
 * executor and is settled `failed`, so it stops blocking the sweep; one whose step still moves keeps blocking however
 * old the run is (the stuck archive sweeps on 2026-10-27). On the framework's own workflow services, own database.
 */
const url = await ownTestDatabaseUrl('settle')
describe.skipIf(!url)('abandoned runs are settled, live ones block (learner_settle_test_<checkout>)', () => {
  const handle = createDatabase(url!, { max: 2, applicationName: 'learner-settle-test' })
  const runs = new PgKyselyWorkflowRunService(handle.kysely as never), workflows = new PgKyselyWorkflowService(handle.kysely as never, {} as never)
  const WORKFLOW = 'learningWorkerProbeWorkflow', dead = randomUUID(), live = randomUUID()
  afterAll(async () => {
    await handle.query('DELETE FROM workflow_runs WHERE workflow_run_id = ANY($1)', [[dead, live]])
    await handle.close()
  })

  test('a dead run is failed and drops out; a run whose step moved keeps blocking', async () => {
    const old = new Date(Date.now() - STALE_RUNNING_RUN_MS - 60_000)
    await handle.query(`INSERT INTO workflow_runs (workflow_run_id, workflow, status, input, created_at, updated_at)
      VALUES ($1, $3, 'running', '{}', $4, $4), ($2, $3, 'running', '{}', $4, $4)`, [dead, live, WORKFLOW, old])
    await handle.query(`INSERT INTO workflow_step (workflow_step_id, workflow_run_id, step_name, status, created_at, updated_at)
      VALUES (gen_random_uuid()::text, $1, 'one', 'running', $3, $3), (gen_random_uuid()::text, $2, 'one', 'running', $3, now())`, [dead, live, old])
    const found = (await listUnsettledRuns(runs, WORKFLOW)).filter((r) => r.id === dead || r.id === live)
    expect(found).toHaveLength(2)
    expect((await settleAbandonedRuns(runs, workflows, found)).map((r) => r.id)).toEqual([live])
    expect(await runs.getRun(dead)).toMatchObject({ status: 'failed', error: { name: 'AbandonedRunError' } })
    expect((await runs.getRun(live))?.status).toBe('running')
    expect((await listUnsettledRuns(runs, WORKFLOW)).map((r) => r.id)).not.toContain(dead)
  })

  test('a step left failed between its error and its retry write gets its retry; one with no attempts left stays failed (CLEANUP #28)', async () => {
    const run = randomUUID()
    await handle.query(`INSERT INTO workflow_runs (workflow_run_id, workflow, status, input) VALUES ($1, $2, 'running', '{}')`, [run, WORKFLOW])
    await handle.query(`INSERT INTO workflow_step (workflow_step_id, workflow_run_id, step_name, status, retries, current_attempt, error)
      VALUES (gen_random_uuid()::text, $1, 'interrupted', 'failed', 2, 1, '{"message":"synthetic"}'), (gen_random_uuid()::text, $1, 'spent', 'failed', 1, 2, '{"message":"synthetic"}')`, [run])
    // One history row per attempt: `interrupted` failed its first of three, `spent` its second of two.
    await handle.query(`INSERT INTO workflow_step_history(history_id, workflow_step_id, status, attempt)
      SELECT gen_random_uuid()::text, workflow_step_id, 'failed', a FROM workflow_step, generate_series(1, current_attempt) a WHERE workflow_run_id = $1`, [run])
    await retryInterruptedSteps(runs, workflows)
    const steps = (await handle.query<{ name: string; status: string; attempt: number }>(`SELECT step_name AS name, status, current_attempt AS attempt
      FROM workflow_step WHERE workflow_run_id = $1 ORDER BY step_name`, [run])).rows
    expect(steps).toEqual([{ name: 'interrupted', status: 'pending', attempt: 2 }, { name: 'spent', status: 'failed', attempt: 2 }])
    await handle.query(`UPDATE workflow_runs SET status = 'cancelled' WHERE workflow_run_id = $1`, [run])
  })
})
