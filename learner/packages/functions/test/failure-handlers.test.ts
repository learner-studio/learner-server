import { pikkuServe } from './local-runtime.js'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from 'pg'
import { ownTestDatabaseUrl } from '@learner/core/db/own-test-database.js'
import { type Crashable, until } from '@learner/llm/lib/cli/testing/crash-harness.js'
import { HINDSIGHT_AGY_NATIVE_PILOT_STRATEGY } from '@learner/core/lib/learning/learning-hindsight-native-pilot.js'

/**
 * The two workflow failure handlers (the compensate of each workflow's first step, lib/unwind-error.ts), run by a REAL
 * worker process (`pikku serve`, as `bun run worker`; failure-handler.fixture.ts): a failed run runs its handler once,
 * and a worker killed (SIGKILL, SIGTERM) while the handler is mid-write leaves it to the next worker, which runs it to
 * one effect. The handler is held mid-write by a lock this test holds on what it writes; the dead worker's
 * connection, still waiting on that lock, is terminated as the database would on its own.
 *  - learningCliVectorE2EWorkflow: its model call fails; failAndClean (stubbed by the fixture) writes one fh_effects row.
 *  - learningHindsightNativePilotWorkflow: its preflight fails (input hash drift); failPilot marks the run failed.
 * Own test database (ownTestDatabaseUrl('fhandler')) and queue schema.
 */
const url = await ownTestDatabaseUrl('fhandler')
const TERMINAL = ['completed', 'failed', 'cancelled', 'compensated', 'compensation_failed']

describe.skipIf(!url)('workflow failure handlers, real worker process (learner_fhandler_test_<checkout>)', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'failure-handlers-'))
  const bossSchema = `lp_boss_fhandler_${Math.floor(Date.now() / 1000)}_${randomUUID().slice(0, 8)}`
  Object.assign(process.env, { DATABASE_URL: url!, LEARNER_PIKKU_PGBOSS_SCHEMA: bossSchema, LEARNER_POOL_MAX: '4', LEARNER_BOSS_POOL_MAX: '2' })
  delete process.env.LEARNER_SCHEDULES_ENABLED
  let db: Client
  const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query(sql, params)) as unknown as { rows: T[] }

  const workers: Crashable[] = []
  const startWorker = (start: { workflow: string; input: Record<string, unknown> }, env: Record<string, string> = {}) => {
    const worker = pikkuServe({ LEARNER_RUNTIME_ROLE: 'learning-worker', LEARNER_RUNTIME_DIRECTORY: join(scratch, 'runtime'), FH_START: JSON.stringify(start), ...env },
      [`--platform-services=${fileURLToPath(new URL('./failure-handler.fixture.ts', import.meta.url))}`])
    workers.push(worker)
    return worker
  }
  const terminal = async (workflow: string, runId: string, worker: Crashable) => {
    let status = ''
    await until(async () => {
      status = (await q<{ status: string }>(`SELECT status FROM workflow_runs WHERE workflow=$1 AND input::jsonb->>'runId'=$2`, [workflow, runId])).rows[0]?.status ?? ''
      return TERMINAL.includes(status)
    }, 180_000, `${workflow} ${runId}`, worker)
    return status
  }
  /** Start a worker with `write` blocked by a lock the test holds, kill it while the handler waits, then let a new worker finish. */
  const killMidHandler = async (signal: 'SIGKILL' | 'SIGTERM', lock: string, write: string, start: { workflow: string; input: Record<string, unknown> }, env: Record<string, string> = {}) => {
    const holder = new Client({ connectionString: url! })
    await holder.connect()
    try {
      await holder.query('BEGIN')
      await holder.query(lock)
      const first = startWorker(start, env)
      let waiting: number[] = []
      await until(async () => {
        waiting = (await q<{ pid: number }>(`SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE $1`, [`${write}%`])).rows.map((r) => r.pid)
        return waiting.length > 0
      }, 120_000, 'the handler waiting on the test lock', first)
      await first.stop(signal)
      for (const pid of waiting) await q('SELECT pg_terminate_backend($1)', [pid])
    } finally {
      await holder.query('COMMIT').catch(() => undefined)
      await holder.end()
    }
    return terminal(start.workflow, String(start.input.runId), startWorker(start, env))
  }

  beforeAll(async () => {
    db = new Client({ connectionString: url! })
    await db.connect()
    await q('DROP TABLE IF EXISTS fh_effects; CREATE TABLE fh_effects (run_id text PRIMARY KEY, message text NOT NULL)')
  })
  beforeEach(async () => { for (const w of workers.splice(0)) { w.proc.kill('SIGKILL'); await w.proc.exited } })
  afterAll(async () => {
    for (const w of workers) { try { w.proc.kill('SIGKILL') } catch { /* gone */ } }
    await q(`DROP SCHEMA IF EXISTS "${bossSchema}" CASCADE`).catch(() => undefined)
    await db.end()
    rmSync(scratch, { recursive: true, force: true })
  }, 60_000)

  const cliVector = () => {
    const runId = randomUUID()
    return { workflow: 'learningCliVectorE2EWorkflow', input: { runId, sessionId: randomUUID(), marker: `cli-vector-e2e-${randomUUID()}` } }
  }
  const effects = async (runId: string) => (await q<{ message: string }>('SELECT message FROM fh_effects WHERE run_id=$1', [runId])).rows.map((r) => r.message)
  const STUB = { FH_STUB_CLI_VECTOR: 'true' }

  test('learningCliVectorE2EWorkflow: a later step fails, its failure handler runs once with that step\'s error', async () => {
    const start = cliVector()
    expect(await terminal(start.workflow, start.input.runId, startWorker(start, STUB))).toBe('compensated')
    expect(await effects(start.input.runId)).toEqual(['the fake model call failed'])
  }, 240_000)

  for (const signal of ['SIGKILL', 'SIGTERM'] as const) {
    test(`learningCliVectorE2EWorkflow: a worker ${signal}ed mid-handler leaves it to the next, one effect`, async () => {
      const start = cliVector()
      const status = await killMidHandler(signal, 'LOCK TABLE fh_effects IN EXCLUSIVE MODE', 'INSERT INTO fh_effects', start, STUB)
      expect(status).toBe('compensated')
      expect(await effects(start.input.runId)).toEqual(['the fake model call failed'])
    }, 300_000)
  }

  /** A pilot run whose frozen input no longer matches its hash: preflight fails, failPilot marks the run failed. */
  const pilot = async () => {
    const runId = randomUUID()
    const input = join(scratch, `${runId}.json`)
    writeFileSync(input, '{}')
    const config = { contextStrategy: HINDSIGHT_AGY_NATIVE_PILOT_STRATEGY, privateInputPath: input, inputSha256: createHash('sha256').update('other').digest('hex'),
      preflightPath: '', rawOutputPath: '', preflightSha256: '', bankId: 'fh-bank', experimentTag: 'fh-tag', dataset: { membershipDigest: 'a'.repeat(64) } }
    await q(`INSERT INTO learning_extraction_benchmark_runs(run_id,status,sample_size,config) VALUES($1,'queued',3,$2::text::jsonb)`, [runId, JSON.stringify(config)])
    await q(`INSERT INTO learning_extraction_benchmark_cases(run_id,case_id,ordinal,provider,agent,thread_id,turn_id,occurred_at,input_hash,input_snapshot)
      VALUES($1,'c1',1,'google','agy','t','u',now(),'h','{}'::jsonb)`, [runId])
    return { workflow: 'learningHindsightNativePilotWorkflow', input: { runId } }
  }
  const pilotOutcome = async (runId: string) => ({
    run: (await q(`SELECT status, error, summary->>'terminalState' AS terminal FROM learning_extraction_benchmark_runs WHERE run_id=$1`, [runId])).rows[0],
    cases: (await q<{ status: string }>('SELECT status FROM learning_extraction_benchmark_cases WHERE run_id=$1', [runId])).rows.map((r) => r.status),
  })
  const FAILED = { run: { status: 'failed', error: 'Frozen pilot input hash drift', terminal: 'failed' }, cases: ['failed'] }

  test('learningHindsightNativePilotWorkflow: a failed run runs failPilot, which fails the run visibly', async () => {
    const start = await pilot()
    expect(await terminal(start.workflow, start.input.runId, startWorker(start))).toBe('compensated')
    expect(await pilotOutcome(start.input.runId)).toEqual(FAILED)
  }, 240_000)

  for (const signal of ['SIGKILL', 'SIGTERM'] as const) {
    test(`learningHindsightNativePilotWorkflow: a worker ${signal}ed mid-failPilot leaves it to the next`, async () => {
      const start = await pilot()
      const status = await killMidHandler(signal, `SELECT 1 FROM learning_extraction_benchmark_runs WHERE run_id='${start.input.runId}' FOR UPDATE`,
        'UPDATE learning_extraction_benchmark_runs', start)
      expect(status).toBe('compensated')
      expect(await pilotOutcome(start.input.runId)).toEqual(FAILED)
    }, 300_000)
  }
})
