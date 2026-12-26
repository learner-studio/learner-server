import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { PgBoss, getRollbackPlans } from 'pg-boss'
import { Client } from 'pg'
import { ownTestDatabaseUrl } from '@learner/core/db/own-test-database.js'
import { RECURRING_TASK_PREFIX, drain } from './drain.js'

/**
 * The deploy's drain (scripts/deploy.ts) on its own database and queue schema, with no runtime: a recurring schedule,
 * a run in flight and a job due. A drain that times out pauses the schedule and names what is still busy; once the
 * run settles and the job is gone, the drain finishes. It does so on the queue schema the installed pg-boss writes and
 * on the one before it: an upgrade drains with the new release's code while the old release's schema is still there
 * (scripts/server-install.ts, `quiesce`), and only the new version's boot migrates it. That a worker boot schedules the tasks again is
 * @pikku/queue-pg-boss's `PgBossSchedulerService.start()`, not this library's.
 */
const url = await ownTestDatabaseUrl('drain')
describe.skipIf(!url)('deploy drain (learner_drain_test_<checkout>)', () => {
  const db = new Client({ connectionString: url! })
  beforeAll(() => db.connect())
  afterAll(() => db.end())

  test.each(['this release', 'the previous release'])('on the queue schema of %s: pauses the schedules, names the runs in flight and the jobs due on a timeout, and finishes once they are done', async (release) => {
    const bossSchema = `lp_boss_drain_${Math.floor(Date.now() / 1000)}_${randomUUID().slice(0, 8)}`
    await using boss = Object.assign(new PgBoss({ connectionString: url!, schema: bossSchema, max: 2, supervise: false, schedule: false }), {
      async [Symbol.asyncDispose]() {
        await boss.stop({ graceful: false, close: true })
        await db.query(`DROP SCHEMA IF EXISTS "${bossSchema}" CASCADE`)
      },
    })
    boss.on('error', () => {})
    await boss.start()
    const version = async () => Number((await db.query(`SELECT version FROM "${bossSchema}".version`)).rows[0].version)
    const installed = await version()
    if (release === 'the previous release') await db.query(getRollbackPlans(bossSchema, installed))
    const before = await version()
    expect(before).toBe(release === 'this release' ? installed : installed - 1)
    // This database outlives a run of this file: only this case's run may be in flight.
    await db.query(`UPDATE workflow_runs SET status = 'cancelled' WHERE status IN ('running', 'suspended', 'compensating')`)
    const tick = `${RECURRING_TASK_PREFIX}drainTestTick`, pending = 'drain-test-pending', runId = randomUUID()
    await boss.createQueue(tick)
    await boss.schedule(tick, '0 0 1 1 *')
    await boss.createQueue(pending)
    await boss.send(pending, {})
    await db.query(`INSERT INTO workflow_runs(workflow_run_id, workflow, status, input) VALUES($1, 'learningWorkerProbeWorkflow', 'running', '{}')`, [runId])

    const timedOut = await drain({ connectionString: url!, bossSchema, timeoutMs: 0 })
    expect(timedOut.drained).toBe(false)
    expect(timedOut.paused).toEqual([tick])
    expect(timedOut.left.runs.map((r) => [r.runId, r.workflow])).toEqual([[runId, 'learningWorkerProbeWorkflow']])
    expect(timedOut.left.jobs).toEqual([{ queue: pending, count: 1 }])
    expect((await boss.getSchedules()).map((s) => s.name)).not.toContain(tick)

    await boss.deleteQueuedJobs(pending)
    setTimeout(() => void db.query(`UPDATE workflow_runs SET status = 'completed' WHERE workflow_run_id = $1`, [runId]), 500)
    const drained = await drain({ connectionString: url!, bossSchema, timeoutMs: 30_000, pollMs: 200 })
    expect(drained.drained).toBe(true)
    expect(drained.left).toEqual({ runs: [], jobs: [] })
    expect(await version()).toBe(before) // the old version may have to run on it again
  }, 60_000)
})
