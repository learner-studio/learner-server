import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { addFunction } from '@pikku/core/function'
import { rpcService } from '@pikku/core/rpc'
import { pikkuState } from '@pikku/core/state'
import { PgKyselyLeaseService, PgKyselyWorkflowService } from '@pikku/kysely-postgres'
import { createDatabase } from '@learner/core/db/handle.js'
import { ownTestDatabaseUrl } from '@learner/core/db/own-test-database.js'

/**
 * What Learner needs from the framework's durable runs and once patched in itself (docs/upstream/PIKKU-HANDOFF.md
 * section 3). Cases marked PATCHED fail on the stock packages and need patches/; the others are upstream's own since
 * core 0.12.175 / kysely 0.13.54, and guard the next upgrade. Only the workflow service is built, on a database of this
 * file's own; no app service. A dispatch of the next pass (`resumeWorkflow`) and of a step (`queueStepWorker`) is
 * recorded, not run.
 */
const url = await ownTestDatabaseUrl('claim')
const STEP = 'Run one child', CHILD = 'childWorkflow'

describe.skipIf(!url)('durable runs (learner_claim_test_<checkout>)', () => {
  const handle = createDatabase(url!, { max: 4, applicationName: 'learner-patch-test' })
  const q = handle.query
  const queued: string[] = [], resumed: string[] = [], childIds: string[] = []
  // The passes, claims and the recovery scan are protected: the test reaches them as the framework does.
  type Open = {
    rpcStep(runId: string, stepName: string, rpcName: string, data: unknown, rpc: unknown, options?: unknown): Promise<unknown>
    executeWorkflowStep(runId: string, stepName: string, rpcName: string, data: unknown, rpc: unknown): Promise<void>
    runWorkflowJob(runId: string, rpc: unknown): Promise<void>
    withReplayUnderRunLease(runId: string, fn: () => Promise<unknown>): Promise<unknown>
    beginReplay(runId: string): Promise<void>
    findStalledRunIds(before: Date, limit: number): Promise<string[]>
  }
  const leaseService = new PgKyselyLeaseService(handle.kysely as never)
  const svc = Object.assign(new PgKyselyWorkflowService(handle.kysely as never, { leaseService, wireQueues: false } as never), {
    resumeWorkflow: async (runId: string) => { resumed.push(runId) },
    queueStepWorker: async (runId: string) => { queued.push(runId) },
    // A child's start: its row, under the id the framework chose for the step.
    startWorkflow: async (name: string, input: unknown, wire: object, _rpc: unknown, options: { runId: string }) => {
      childIds.push(options.runId)
      await q(`INSERT INTO workflow_runs(workflow_run_id, workflow, status, input, wire) VALUES($1, $2, 'running', $3, $4) ON CONFLICT DO NOTHING`,
        [options.runId, name, JSON.stringify(input), JSON.stringify(wire)])
      return { runId: options.runId }
    },
  }) as unknown as Open
  const rpc = {}

  beforeEach(() => {
    for (const list of [queued, resumed, childIds]) list.length = 0
    const logger = { info() {}, warn() {}, error() {}, debug() {} }
    pikkuState(null, 'package', 'singletonServices', { logger, config: {}, queueService: {} } as never)
    pikkuState(null, 'workflows', 'meta')[CHILD] = { name: CHILD, pikkuFuncId: CHILD, source: 'dsl' } as never
    pikkuState(null, 'rpc', 'meta').queuedFunction = 'queuedFunction' as never
    pikkuState(null, 'function', 'meta').queuedFunction = { pikkuFuncId: 'queuedFunction', workflowQueued: true } as never
  })
  const fixtures: string[] = []
  afterEach(async () => {
    // Hand-made parents: cancelled once a case is done, so another case's recovery query leaves them.
    if (fixtures.length) await q(`UPDATE workflow_runs SET status = 'cancelled' WHERE workflow_run_id = ANY($1::text[])`, [fixtures.splice(0)])
  })
  afterAll(() => handle.close())

  /** A parent run with one step, both untouched for two minutes; the step's child run (if any) in `child` status. */
  async function row(step: { status: string; run?: string; rpc?: string; error?: string }, child?: { status: string; output?: unknown }) {
    const parent = randomUUID(), childId = child ? randomUUID() : null, old = new Date(Date.now() - 120_000)
    await q(`INSERT INTO workflow_runs(workflow_run_id, workflow, status, input, created_at, updated_at) VALUES($1, 'parentWorkflow', $2, '{}', $3, $3)`, [parent, step.run ?? 'running', old])
    if (child) await q(`INSERT INTO workflow_runs(workflow_run_id, workflow, status, input, output, created_at, updated_at) VALUES($1, $2, $3, '{}', $4, $5, $5)`,
      [childId, CHILD, child.status, child.output === undefined ? null : JSON.stringify(child.output), old])
    await q(`INSERT INTO workflow_step(workflow_step_id, workflow_run_id, step_name, rpc_name, data, status, error, retries, current_attempt, child_run_id, created_at, updated_at)
      VALUES(gen_random_uuid()::text, $1, $2, $3, '{}', $4, $5, 2, 1, $6, $7, $7)`,
    [parent, STEP, step.rpc ?? CHILD, step.status, step.error ? JSON.stringify({ message: step.error }) : null, childId, old])
    fixtures.push(parent)
    return parent
  }
  const state = async (parent: string) => (await q<{ status: string; run: string; result: string | null; child: string | null }>(
    `SELECT s.status, r.status AS run, s.result, s.child_run_id AS child FROM workflow_step s JOIN workflow_runs r USING (workflow_run_id) WHERE workflow_run_id = $1 AND s.step_name = $2`, [parent, STEP])).rows[0]!
  const replay = (parent: string, rpcName = CHILD) => svc.rpcStep(parent, STEP, rpcName, {}, rpc)
  const recover = () => svc.findStalledRunIds(new Date(), 1_000)

  describe('a fan-out never starts a child twice', () => {
    test('a replay (a sibling settled) leaves a step whose child still runs alone', async () => {
      const parent = await row({ status: 'running' }, { status: 'running' })
      await expect(replay(parent)).rejects.toMatchObject({ name: 'WorkflowAsyncException' })
      expect(queued).toEqual([])
      expect((await state(parent)).status).toBe('running')
    })

    test('killed between starting the child and recording it: the retry gets that child, no second one', async () => {
      const parent = await row({ status: 'scheduled' })
      await svc.executeWorkflowStep(parent, STEP, CHILD, {}, rpc)
      const child = (await state(parent)).child
      expect(child).toBe(childIds[0]!)
      await q(`UPDATE workflow_step SET child_run_id = NULL, lease_expires_at = $2 WHERE workflow_run_id = $1`, [parent, Date.now() - 1_000])
      await svc.executeWorkflowStep(parent, STEP, CHILD, {}, rpc)
      expect(childIds).toEqual([child!, child!])
      expect((await state(parent)).child).toBe(child)
    })
  })

  describe('a child that settled without telling its parent (killed between the two writes)', () => {
    for (const status of ['completed', 'failed', 'cancelled']) {
      test(`child ${status}: recovery lists the parent, and its replay gives the step that outcome`, async () => {
        const parent = await row({ status: 'running' }, { status, output: { ok: true } })
        expect(await recover()).toContain(parent)
        if (status === 'completed') expect(await replay(parent)).toEqual({ ok: true })
        else await expect(replay(parent)).rejects.toThrow('Sub-workflow')
        expect((await state(parent)).status).toBe(status === 'completed' ? 'succeeded' : 'failed')
      })
    }

    test('PATCHED (core, kysely): a compensating parent waiting on it is listed, and its unwind goes on', async () => {
      const parent = await row({ status: 'running', run: 'compensating' }, { status: 'failed' })
      expect(await recover()).toContain(parent)
      await svc.runWorkflowJob(parent, rpc)
      expect(await state(parent)).toMatchObject({ status: 'failed', run: 'failed' })
    })
  })

  test('PATCHED (kysely): a worker killed mid-unwind (a compensate step running, its lease lapsed): the compensating run is listed (#31)', async () => {
    const parent = await row({ status: 'running', run: 'compensating', rpc: 'someFunction' })
    await q(`UPDATE workflow_step SET lease_expires_at = $2 WHERE workflow_run_id = $1`, [parent, Date.now() - 1_000])
    expect(await recover()).toContain(parent)
  })

  test('PATCHED (core): a failed queued step whose retry job is gone fails its run on replay instead of parking it for good', async () => {
    const parent = await row({ status: 'failed', rpc: 'queuedFunction', error: 'boom' })
    expect(await recover()).toContain(parent)
    await expect(replay(parent, 'queuedFunction')).rejects.toThrow('boom')
  })

  // The archive and reactive dispatchers start runs for whichever learner has work, often from a step of another
  // learner's run, so parent and child have different owners.
  test('a step of a run started for another user reads that run\'s owner, never the starter, queued or inline', async () => {
    const name = 'readCaller', starter = { userId: 'starter', scopes: [] }, seen: unknown[] = []
    const services = { logger: { info() {}, warn() {}, error() {}, debug() {} }, config: {}, queueService: {}, workflowService: svc,
      sessionStore: { get: async (userId: string) => ({ userId, scopes: [] }), set: async () => {}, clear: async () => {} } } as never
    pikkuState(null, 'package', 'singletonServices', services)
    pikkuState(null, 'rpc', 'meta')[name] = name as never
    pikkuState(null, 'function', 'meta')[name] = { pikkuFuncId: name, sessionless: true, inputSchemaName: null, outputSchemaName: null } as never
    addFunction(name, { func: async (_services: unknown, _data: unknown, wire: { session?: { userId: string }; getSession?: () => unknown; pikkuUserId?: string }) => {
      seen.push([wire.session?.userId, ((await wire.getSession?.()) as { userId: string } | undefined)?.userId, wire.pikkuUserId])
      return {}
    } } as never)
    const starterRpc = rpcService.getContextRPCService(services, { wireType: 'workflow', session: starter, getSession: () => starter, pikkuUserId: 'starter' } as never, false)
    const parent = await row({ status: 'running' })
    await q(`UPDATE workflow_runs SET wire = $2 WHERE workflow_run_id = $1`, [parent, JSON.stringify({ type: 'http', pikkuUserId: 'starter' })])
    for (const path of ['queued', 'inline']) {
      const run = await row({ status: path === 'queued' ? 'scheduled' : 'pending', rpc: name })
      await q(`UPDATE workflow_runs SET wire = $2 WHERE workflow_run_id = $1`, [run, JSON.stringify({ type: 'scheduled', pikkuUserId: 'owner', parentRunId: parent })])
      if (path === 'queued') await svc.executeWorkflowStep(run, STEP, name, {}, starterRpc)
      else await svc.rpcStep(run, STEP, name, {}, starterRpc)
      expect((await state(run)).status).toBe('succeeded')
    }
    expect(seen).toEqual([['owner', 'owner', 'owner'], ['owner', 'owner', 'owner']])
  })

  test('one pass of a run at a time: a second is turned away before it can renumber the first one\'s looped steps', async () => {
    const run = await row({ status: 'running', rpc: 'someFunction' })
    let begun = 0
    const probe = Object.assign(Object.create(svc) as Open, { beginReplay: async (id: string) => { begun++; await svc.beginReplay(id) } })
    const { promise: release, resolve } = Promise.withResolvers<void>()
    const { promise: held, resolve: holding } = Promise.withResolvers<void>()
    const first = probe.withReplayUnderRunLease(run, async () => { holding(); await release })
    await held
    await expect(probe.withReplayUnderRunLease(run, async () => {})).rejects.toMatchObject({ name: 'LeaseTakenError' })
    expect(begun).toBe(1)
    resolve()
    await first
    await probe.withReplayUnderRunLease(run, async () => {})
    expect(begun).toBe(2)
  })
})

test('rpc.startWorkflow from inside a step names that step\'s run as the parent, even with an explicit wire; a wire naming its own parent keeps it', async () => {
  const wires: Record<string, unknown>[] = []
  const workflowService = { startWorkflow: async (_name: string, _input: unknown, wire: Record<string, unknown>) => { wires.push(wire); return { runId: 'child' } } }
  const rpc = rpcService.getContextRPCService({ workflowService } as never, { wireType: 'workflow', workflowStep: { runId: 'parent' } } as never, false)
  await rpc.startWorkflow('childWorkflow' as never, {} as never, { wire: { type: 'http', pikkuUserId: 'u1' } } as never)
  await rpc.startWorkflow('childWorkflow' as never, {} as never, { wire: { type: 'http', parentRunId: 'other' } } as never)
  expect(wires).toEqual([{ type: 'http', pikkuUserId: 'u1', parentRunId: 'parent' }, { type: 'http', parentRunId: 'other' }])
})

test('PATCHED (core): a step\'s lease is 60 s unless the process names another in PIKKU_WORKFLOW_STEP_LEASE_MS (the scenario run does)', () => {
  const lease = (env: Record<string, string>) => Bun.spawnSync(['bun', '-e', `import { DEFAULT_STEP_LEASE_MS } from '@pikku/core/workflow'; console.log(DEFAULT_STEP_LEASE_MS)`],
    { cwd: import.meta.dir, env: { PATH: process.env.PATH, ...env } }).stdout.toString().trim()
  expect(lease({})).toBe('60000')
  expect(lease({ PIKKU_WORKFLOW_STEP_LEASE_MS: '15000' })).toBe('15000')
})
