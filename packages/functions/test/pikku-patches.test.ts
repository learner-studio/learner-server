import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { rpcService } from '@pikku/core/rpc'
import { PgKyselyWorkflowService } from '@pikku/kysely-postgres'
import { createDatabase } from '@learner/core/db/handle.js'
import { ownTestDatabaseUrl } from '@learner/core/db/own-test-database.js'

/**
 * The regression tests of the framework patches (patches/, docs/upstream/PIKKU-HANDOFF.md section 3). Each case
 * fails on the unpatched package. Only the patched service is built, on a database of this file's own; no app service.
 *
 * @pikku/kysely, fix (c), the claim: a replay re-arms a waiting child step and a fan-out replays on every sibling that
 * settles, so the stock claim started each still-waiting child again. The patched `claimStepForExecution` refuses a
 * step whose child is live and delivers a settled child's result; the stock claim, kept as `claimStepAttempt`, runs on
 * an identical row first to show what the patch removes.
 * @pikku/kysely, fix (b), recovery: a child settles in one write and tells its parent step in another; a kill between
 * them left the parent waiting for good. `findStalledRunIds` now tells the step.
 * @pikku/kysely, CLEANUP #31: a worker killed mid-unwind left the run `compensating` for good; recovery now lists it.
 * @pikku/core: `rpc.startWorkflow` with an explicit wire kept no `parentRunId`. (Its other hunk, one orchestration pass
 * per run, is workflow-orchestration-serial.test.ts.)
 * `resumeWorkflow` (the framework's dispatch of the next pass) is recorded, not run: no workflow is registered here.
 */
const url = await ownTestDatabaseUrl('claim')
describe.skipIf(!url)('patched @pikku/kysely workflow service (learner_claim_test_<checkout>)', () => {
  const handle = createDatabase(url!, { max: 2, applicationName: 'learner-patch-test' })
  const svc = new PgKyselyWorkflowService(handle.kysely as never, {} as never)
  const resumed: string[] = []
  Object.assign(svc, { resumeWorkflow: async (runId: string) => { resumed.push(runId) } })
  const q = handle.query
  const STEP = 'Run one child', CHILD = 'childWorkflow'
  const fixtures: string[] = []
  afterEach(async () => {
    // Hand-made parents: cancelled once a case is done, so another case's recovery query leaves them.
    if (fixtures.length) await q(`UPDATE workflow_runs SET status = 'cancelled' WHERE workflow_run_id = ANY($1::text[])`, [fixtures.splice(0)])
  })
  afterAll(() => handle.close())

  /** A parent run with one step; the step's child run (if any) in `child` status, settled a minute ago. */
  async function row(step: { status: string; leaseMs?: number; retry?: boolean; run?: string }, child?: { status: string; output?: unknown; unrecorded?: boolean; wireless?: boolean }) {
    const parent = randomUUID(), childId = child ? randomUUID() : null
    const old = new Date(Date.now() - 120_000)
    await q(`INSERT INTO workflow_runs(workflow_run_id, workflow, status, input, created_at, updated_at) VALUES($1, 'parentWorkflow', $2, '{}', $3, $3)`, [parent, step.run ?? 'running', old])
    if (child) await q(`INSERT INTO workflow_runs(workflow_run_id, workflow, status, input, output, created_at, updated_at) VALUES($1, $2, $3, '{}', $4, now() - interval '1 minute', now() - interval '1 minute')`,
      [childId, CHILD, child.status, child.output === undefined ? null : JSON.stringify(child.output)])
    const { stepId } = (await q<{ stepId: string }>(`INSERT INTO workflow_step(workflow_step_id, workflow_run_id, step_name, rpc_name, data, status, retries, current_attempt, child_run_id, lease_expires_at, created_at, updated_at)
      VALUES(gen_random_uuid()::text, $1, $2, $3, '{}', $4, 2, $5, $6, $7, $8, $8) RETURNING workflow_step_id AS "stepId"`,
    [parent, STEP, childId ? CHILD : 'someFunction', step.status, step.retry ? 2 : 1, child?.unrecorded ? null : childId, step.leaseMs !== undefined ? Date.now() + step.leaseMs : null, old])).rows[0]!
    // A retry is a new attempt, begun after its predecessor's child (one history row per attempt).
    if (step.retry) await q(`INSERT INTO workflow_step_history(history_id, workflow_step_id, status, attempt, created_at) VALUES($1, $2, $3, 2, now() - interval '30 seconds')`, [randomUUID(), stepId, step.status])
    // A child names its parent step in its wire, as the framework's child step writes it.
    if (child && !child.wireless) await q(`UPDATE workflow_runs SET wire = $2 WHERE workflow_run_id = $1`, [childId, JSON.stringify({ type: 'workflow', parentRunId: parent, parentStepId: stepId })])
    fixtures.push(parent)
    return parent
  }
  const state = async (parent: string) => (await q<{ status: string; attempt: number; result: string | null; child: string | null }>(
    `SELECT status, current_attempt AS attempt, result, child_run_id AS child FROM workflow_step WHERE workflow_run_id = $1`, [parent])).rows[0]!
  type Claim = (runId: string, stepName: string, rpcName: string, leaseMs: number) => Promise<unknown>
  // The claims and the recovery scan are protected: the test reaches them as the framework does.
  const open = svc as unknown as { claimStepForExecution: Claim; claimStepAttempt: Claim; findStalledRunIds: (before: Date, limit: number) => Promise<string[]> }
  const ours = (parent: string, rpc = CHILD) => open.claimStepForExecution(parent, STEP, rpc, 60_000)
  const stock = (parent: string, rpc = CHILD) => open.claimStepAttempt(parent, STEP, rpc, 60_000)

  describe('the claim never starts a second child (fix c)', () => {
    test('a step re-armed while its child runs is not claimed', async () => {
      expect(await stock(await row({ status: 'scheduled' }, { status: 'running' }))).not.toBeNull()
      const parent = await row({ status: 'scheduled' }, { status: 'running' })
      expect(await ours(parent)).toBeNull()
      expect(await state(parent)).toMatchObject({ status: 'scheduled', attempt: 1 })
    })

    test('a child that completed before its step was written: the claim delivers its result, no second child', async () => {
      expect(await stock(await row({ status: 'scheduled' }, { status: 'completed', output: { learner: 'l1' } }))).not.toBeNull()
      const parent = await row({ status: 'scheduled' }, { status: 'completed', output: { learner: 'l1' } })
      expect(await ours(parent)).toBeNull()
      const after = await state(parent)
      expect({ status: after.status, result: JSON.parse(after.result!) }).toEqual({ status: 'succeeded', result: { learner: 'l1' } })
      expect(resumed).toContain(parent)
    })

    test('killed between starting the child and recording it: the step adopts that child, no second one', async () => {
      const parent = await row({ status: 'running', leaseMs: -1_000 }, { status: 'running', unrecorded: true })
      expect(await ours(parent)).toBeNull()
      expect((await state(parent)).child).not.toBeNull()
    })

    for (const status of ['failed', 'cancelled']) {
      test(`a ${status} child of an earlier attempt (a retry kept childRunId) goes to the framework's retry`, async () => {
        const parent = await row({ status: 'scheduled', retry: true }, { status })
        expect(await ours(parent)).not.toBeNull()
        expect((await state(parent)).status).toBe('running')
      })
    }

    test('a failed child of the current attempt that never told its step: the claim fails the step, one attempt spent', async () => {
      const parent = await row({ status: 'scheduled' }, { status: 'failed' })
      expect(await ours(parent)).toBeNull()
      expect(await state(parent)).toMatchObject({ status: 'failed', attempt: 1 })
    })

    test('a function step (no child) is the framework\'s: claimed when free, refused while its lease is held', async () => {
      expect(await ours(await row({ status: 'scheduled' }), 'someFunction')).not.toBeNull()
      expect(await ours(await row({ status: 'running', leaseMs: 60_000 }), 'someFunction')).toBeNull()
    })
  })

  describe('recovery tells a parent whose child settled without telling it (fix b, #31)', () => {
    const recover = () => open.findStalledRunIds(new Date(), 1_000)

    for (const [stepStatus, child, wireless] of [['running', 'completed'], ['scheduled', 'completed'], ['pending', 'completed'], ['running', 'completed', true],
      ['running', 'failed'], ['running', 'cancelled']] as const) {
      test(`child ${child}, step ${stepStatus}${wireless ? ', no parentStepId in the child\'s wire' : ''}: the step gets the child's outcome and the run is resumed`, async () => {
        const parent = await row({ status: stepStatus }, { status: child, output: { ok: true }, wireless })
        await recover()
        const after = await state(parent)
        expect(after.status).toBe(child === 'completed' ? 'succeeded' : 'failed')
        if (child === 'completed') expect(JSON.parse(after.result!)).toEqual({ ok: true })
        expect(resumed).toContain(parent)
      })
    }

    test('a compensating parent waiting on its settled child is told too', async () => {
      const parent = await row({ status: 'running', run: 'compensating' }, { status: 'completed', output: { ok: true } })
      await recover()
      expect((await state(parent)).status).toBe('succeeded')
    })

    test('a child of an earlier attempt on a running step whose lease lapsed: the run is listed for its claim, the step untouched', async () => {
      const parent = await row({ status: 'running', retry: true, leaseMs: -1_000 }, { status: 'failed' })
      expect(await recover()).toContain(parent)
      expect((await state(parent)).status).toBe('running')
    })

    test('a worker killed mid-unwind (a compensate step running, no lease): the compensating run is listed (#31)', async () => {
      const parent = await row({ status: 'running', run: 'compensating' })
      expect(await recover()).toContain(parent)
    })
  })
})

describe('patched @pikku/core', () => {
  test('rpc.startWorkflow from inside a step names that step\'s run as the parent, even with an explicit wire; a wire naming its own parent keeps it', async () => {
    const wires: Record<string, unknown>[] = []
    const workflowService = { startWorkflow: async (_name: string, _input: unknown, wire: Record<string, unknown>) => { wires.push(wire); return { runId: 'child' } } }
    const rpc = rpcService.getContextRPCService({ workflowService } as never, { wireType: 'workflow', workflowStep: { runId: 'parent' } } as never, false)
    await rpc.startWorkflow('childWorkflow' as never, {} as never, { wire: { type: 'http', pikkuUserId: 'u1' } } as never)
    await rpc.startWorkflow('childWorkflow' as never, {} as never, { wire: { type: 'http', parentRunId: 'other' } } as never)
    expect(wires).toEqual([{ type: 'http', pikkuUserId: 'u1', parentRunId: 'parent' }, { type: 'http', parentRunId: 'other' }])
  })
})
