import { expect, mock, test } from 'bun:test'
import { ForbiddenError } from '@learner/core/runtime/errors.js'
import { call } from '../../../test/fixtures/call.js'

let db = 'learner'
// The workflow runs started so far, by their input's runId: priorRun's lookup (start-once.ts) reads params[2].
const runs = new Map<string, string>()
mock.module('@learner/core/lib/db-metadata/_shared.js', () => ({ metaDbQuery: async (sql: string, params: unknown[] = []) => ({
  rows: sql.includes('current_database') ? [{ db }] : runs.has(String(params[2])) ? [{ workflow_run_id: runs.get(String(params[2])) }] : [] }) }))
const { startSpacedRepetitionExperiment } = await import('./learning-spaced-repetition-experiment.function.js')

test('the experiment starts only on a test database, once per runId', async () => {
  const rpc = { startWorkflow: async (_w: string, input: { runId: string }) => { const id = `wf-${runs.size + 1}`; runs.set(input.runId, id); return { runId: id } } }
  const locks = { withLock: (_scope: string, _key: string, fn: () => Promise<unknown>) => fn() }
  const run = (runId: string) => call(startSpacedRepetitionExperiment, { locks } as never, { runId, export: false }, { session: { userId: 'u' }, rpc } as never)
  for (const name of ['learner', 'learner_sim', 'latest', 'contest']) {
    db = name
    await expect(run(crypto.randomUUID())).rejects.toBeInstanceOf(ForbiddenError)
  }
  for (const name of ['learner_test', 'learner_sr_test_0a1b2c3d']) {
    db = name
    const runId = crypto.randomUUID()
    const first = await run(runId)
    // A retried call with the same runId finds the run it started and starts no second one; another runId starts one.
    expect(await run(runId)).toEqual(first)
    expect(await run(crypto.randomUUID())).not.toEqual(first)
  }
  expect(runs.size).toBe(4)
})
